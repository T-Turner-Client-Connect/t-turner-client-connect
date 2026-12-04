import "server-only";
import { prisma } from "@/lib/prisma";
import { audit } from "@/lib/audit";
import { optedOutClientIds } from "./coetha-opt-out";
import { officeBookClientIds } from "./ledger";

/**
 * Coetha's daily bookkeeping, on her own, under Tabitha's standing authorization (Owner's Office →
 * Coetha & bank feeds → standing authorization). Without the switch nothing is posted or reconciled.
 * For each business the office keeps books for, once a day:
 *   1. posts her own high-confidence category proposals (the same Approve & Post path, so closed and
 *      finalized months, accounts in question and every other check still apply), only for rows of
 *      accounts whose ownership is VERIFIED (a statement shows the bank, the ending and the business);
 *      possible duplicates and flagged rows are never posted. There is no dollar limit: Tabitha's
 *      operating policy is exceptions-based. A row is held for her only when it is an exception
 *      (see postingException): a duplicate, an unidentified transfer or owner item, or payroll
 *      without its verified payroll report or with the owner's compensation unclassified. Rows
 *      below her confidence (an uncertain account classification) stay proposals. No dollar
 *      thresholds: none may be added without Tabitha's authorization;
 *   2. reconciles each ended month of the year that isn't reconciled yet: a month is completed only
 *      when the bank's statement on file, read to the cent, agrees with the books (the existing rule).
 * Questions and exceptions stay as drafts for Tabitha. Everything is audited.
 */

export const DAILY_CONFIDENCE = 0.9;

const PAYROLL_DESC = /\b(ADP|PAYCHEX|GUSTO|PAYROLL|WAGE|WAGES|SALARY|EFTPS|USATAXPYMT|IRS\s*TAX|941|940|FUTA|SUTA|DEPT\s*OF\s*LABOR|UNEMPLOYMENT\s*COMP)\b/i;
const PAYROLL_GL = /payroll|wage|salar|officer\s*comp|employer\s*tax|unemployment/i;

type Row = { id: string; date: Date; amountCents: number; description: string; providerId: string | null; accountId: string };
type Target = { id: string; code: string; name: string; type: string; subtype: string | null } | null;

export type PostingException = { reason: string; checked: string[] };

/**
 * Why a high-confidence, verified-account row is an exception for Tabitha rather than routine
 * (null: routine, posted under her standing authorization whatever the amount), and what Coetha
 * checked in the client's records before deciding it is one.
 */
export async function postingException(clientId: string, row: Row, target: Target, ctx: { twins: Map<string, Set<string>>; ownFeedGls: Set<string>; classified: boolean }): Promise<PostingException | null> {
  const checked = ["The bank account is verified from its statement.", `Coetha's classification is ${target ? `${target.code} ${target.name}` : "missing"} at high confidence.`];
  const copies = row.providerId ? ctx.twins.get(row.providerId)?.size ?? 1 : 1;
  checked.push(copies > 1 ? `The bank's transaction ID appears under ${copies} GL accounts.` : "Not a duplicate: the bank's transaction ID is stored once.");
  if (copies > 1) return { reason: "Duplicate: the same bank transaction is stored under more than one GL account.", checked };
  if (!target) return { reason: "Uncertain classification: no GL account proposed.", checked };
  // Transfers, loans and owner items: routine only between the business's own connected accounts
  // (e.g. a credit-card payment to a card whose own feed is in the books).
  if (["ASSET", "LIABILITY", "EQUITY"].includes(target.type)) {
    const own = ctx.ownFeedGls.has(target.id);
    checked.push(own ? `${target.code} is one of the business's connected accounts.` : `${target.code} ${target.name} isn't one of the business's connected bank or card accounts.`);
    if (!own) return { reason: target.type === "EQUITY" ? "Professional judgment: owner item (draw, contribution or distribution)." : "Unidentified transfer: the other side isn't one of the business's connected accounts.", checked };
  }
  // Payroll: posted from verified payroll reports, with the owner's compensation classified.
  if (PAYROLL_DESC.test(row.description) || PAYROLL_GL.test(target.name)) {
    checked.push(ctx.classified ? "The business's tax classification is set." : "The business's tax classification (entity type) isn't set.");
    if (!ctx.classified) return { reason: "Professional judgment: payroll with the owner's compensation unclassified (tax classification not set).", checked };
    const y = row.date.getUTCFullYear(), m = row.date.getUTCMonth() + 1;
    const report = await prisma.document.findFirst({ where: { clientId, deletedAt: null, scanStatus: { not: "INFECTED" }, OR: [{ docType: "PAYROLL_REPORT" }, { category: "PAYROLL" }], AND: [{ OR: [{ year: y, month: m }, { periodStart: { lte: row.date }, periodEnd: { gte: row.date } }, { year: y, month: null }] }] }, select: { title: true } });
    const ym = `${y}-${String(m).padStart(2, "0")}`;
    checked.push(report ? `Payroll report on file: ${report.title}.` : `Searched the client's documents: no payroll report covering ${ym}.`);
    if (!report) return { reason: `Missing documentation: no payroll report on file covering ${ym}.`, checked };
  }
  return null;
}

export async function runDailyCoethaBookkeeping(now = new Date(), opts: { budgetMs?: number } = {}) {
  const started = Date.now();
  const budget = opts.budgetMs ?? 20_000;
  const { coethaAutoPostOn } = await import("./owner-switches");
  if (!(await coethaAutoPostOn())) return { skipped: "standing authorization is off" };
  const { coethaStatus } = await import("./coetha");
  if (!(await coethaStatus()).enabled) return { skipped: "Coetha is off" };
  const { ownerActor } = await import("./coetha-decisions");
  const owner = await ownerActor();
  if (!owner) return { skipped: "no owner" };
  const optedOut = await optedOutClientIds();
  const ids = (await officeBookClientIds()).filter((id) => !optedOut.has(id));
  const dayAgo = new Date(now.getTime() - 20 * 3600_000);
  const out: { clientId: string; posted: number; reconciled: string[] }[] = [];
  for (const clientId of ids) {
    if (Date.now() - started > budget) break;
    if (await prisma.auditLog.count({ where: { clientId, action: "coetha.daily_bookkeeping", createdAt: { gt: dayAgo } } })) continue;
    if (!(await prisma.ledgerBook.count({ where: { clientId } }))) continue;
    const verified = (await prisma.bookkeepingAccount.findMany({ where: { clientId, active: true, ownershipStatus: "VERIFIED", ledgerAccountId: { not: null } }, select: { ledgerAccountId: true } })).map((a) => a.ledgerAccountId!);
    // 1. Her own high-confidence categories, verified accounts only.
    let posted = 0;
    const held: Record<string, number> = {};
    if (verified.length) {
      const props = await prisma.coethaProposal.findMany({
        where: { clientId, status: "PROPOSED", kind: "CATEGORY", confidence: { gte: DAILY_CONFIDENCE }, bankTransactionId: { not: null } },
        select: { id: true, bankTransactionId: true },
        orderBy: { createdAt: "asc" },
        take: 2000,
      });
      const rows = await prisma.bankTransaction.findMany({ where: { id: { in: props.map((p) => p.bankTransactionId!) }, status: "UNREVIEWED", flag: null, accountId: { in: verified } }, select: { id: true, date: true, amountCents: true, description: true, providerId: true, accountId: true } });
      const ids = rows.map((r) => r.providerId).filter((x): x is string => !!x);
      const copies = ids.length ? await prisma.bankTransaction.findMany({ where: { clientId, providerId: { in: ids } }, select: { providerId: true, accountId: true } }) : [];
      const twins = new Map<string, Set<string>>();
      for (const t of copies) twins.set(t.providerId!, (twins.get(t.providerId!) ?? new Set()).add(t.accountId));
      const ownFeedGls = new Set((await prisma.bankConnectionAccount.findMany({ where: { connection: { clientId, status: { not: "DISCONNECTED" } }, ledgerAccountId: { not: null } }, select: { ledgerAccountId: true } })).map((a) => a.ledgerAccountId!));
      const profile = await prisma.bookkeepingProfile.findUnique({ where: { clientId }, select: { taxClassification: true } });
      const classified = !!profile?.taxClassification && profile.taxClassification !== "OTHER_REVIEW";
      const full = await prisma.coethaProposal.findMany({ where: { id: { in: props.map((p) => p.id) } }, select: { id: true, payload: true } });
      const targetId = new Map(full.map((p) => [p.id, (p.payload as { accountId?: string }).accountId ?? null]));
      const accts = new Map((await prisma.ledgerAccount.findMany({ where: { clientId }, select: { id: true, code: true, name: true, type: true, subtype: true } })).map((a) => [a.id, a]));
      const byRow = new Map(rows.map((r) => [r.id, r]));
      const ok = new Set<string>();
      for (const p of props) {
        const r = byRow.get(p.bankTransactionId!);
        if (!r) continue;
        const ex = await postingException(clientId, r, accts.get(targetId.get(p.id) ?? "") ?? null, { twins, ownFeedGls, classified });
        if (!ex) { ok.add(r.id); continue; }
        const kind = ex.reason.split(":")[0];
        held[kind] = (held[kind] ?? 0) + 1;
        const payload = full.find((f) => f.id === p.id)!.payload as Record<string, unknown>;
        if ((payload.exception as { reason?: string } | undefined)?.reason !== ex.reason) await prisma.coethaProposal.update({ where: { id: p.id }, data: { payload: { ...payload, exception: { ...ex, at: new Date().toISOString() } } } });
      }
      const items = props.filter((p) => ok.has(p.bankTransactionId!)).map((p) => ({ id: p.id }));
      if (items.length) {
        const { decideCoethaProposals } = await import("./coetha");
        for (let i = 0; i < items.length && Date.now() - started < budget; i += 100) {
          const res = await decideCoethaProposals(owner, clientId, "APPROVE", items.slice(i, i + 100), "Posted under Tabitha's standing authorization (daily bookkeeping, high confidence, verified account).");
          posted += res.filter((r) => r.result === "APPROVED").length;
        }
      }
    }
    // 2. Ended months of the year not reconciled yet, oldest first (completes only on a matching statement).
    const reconciled: string[] = [];
    if (verified.length) {
      const { reconcileAccounts } = await import("./coetha-bookkeeping");
      const today = now.toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
      const [y, m] = today.split("-").map(Number);
      for (let month = 1; month < m && Date.now() - started < budget; month++) {
        const ym = `${y}-${String(month).padStart(2, "0")}`;
        const open = await prisma.accountReconciliation.count({ where: { clientId, year: y, month, status: { not: "APPROVED" } } });
        const any = await prisma.accountReconciliation.count({ where: { clientId, year: y, month } });
        if (any && !open) continue;
        const r = await reconcileAccounts(owner, clientId, { month: ym }).catch(() => null);
        if (r?.accounts.some((a) => a.completed?.startsWith("Reconciled"))) reconciled.push(ym);
      }
    }
    await audit(prisma, { actorId: owner.id, action: "coetha.daily_bookkeeping", entityType: "LedgerBook", entityId: clientId, clientId, details: { posted, held, reconciled, verifiedAccounts: verified.length } });
    out.push({ clientId, posted, reconciled });
  }
  return { ran: out.length, posted: out.reduce((n, o) => n + o.posted, 0), reconciled: out.flatMap((o) => o.reconciled.map((m) => `${o.clientId}:${m}`)) };
}
