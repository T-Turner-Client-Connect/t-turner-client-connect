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
 *      possible duplicates and flagged rows are never posted;
 *   2. reconciles each ended month of the year that isn't reconciled yet: a month is completed only
 *      when the bank's statement on file, read to the cent, agrees with the books (the existing rule).
 * Questions and exceptions stay as drafts for Tabitha. Everything is audited.
 */

export const DAILY_CONFIDENCE = 0.9;
/** Tabitha's auto-post limit: larger rows always wait for her. */
export const AUTO_POST_LIMIT_CENTS = 250_000;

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
    if (verified.length) {
      const props = await prisma.coethaProposal.findMany({
        where: { clientId, status: "PROPOSED", kind: "CATEGORY", confidence: { gte: DAILY_CONFIDENCE }, bankTransactionId: { not: null } },
        select: { id: true, bankTransactionId: true },
        orderBy: { createdAt: "asc" },
        take: 400,
      });
      // Never on her own: a row above the auto-post limit (Tabitha's decision: $2,500), or a bank
      // transaction also stored under another GL account (a duplicate feed, for Tabitha to resolve).
      const rows = await prisma.bankTransaction.findMany({ where: { id: { in: props.map((p) => p.bankTransactionId!) }, status: "UNREVIEWED", flag: null, accountId: { in: verified }, amountCents: { gte: -AUTO_POST_LIMIT_CENTS, lte: AUTO_POST_LIMIT_CENTS } }, select: { id: true, providerId: true, accountId: true } });
      const ids = rows.map((r) => r.providerId).filter((x): x is string => !!x);
      const twins = ids.length ? await prisma.bankTransaction.findMany({ where: { clientId, providerId: { in: ids } }, select: { providerId: true, accountId: true } }) : [];
      const homes = new Map<string, Set<string>>();
      for (const t of twins) homes.set(t.providerId!, (homes.get(t.providerId!) ?? new Set()).add(t.accountId));
      const ok = new Set(rows.filter((r) => !r.providerId || (homes.get(r.providerId)?.size ?? 1) === 1).map((r) => r.id));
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
    await audit(prisma, { actorId: owner.id, action: "coetha.daily_bookkeeping", entityType: "LedgerBook", entityId: clientId, clientId, details: { posted, reconciled, verifiedAccounts: verified.length } });
    out.push({ clientId, posted, reconciled });
  }
  return { ran: out.length, posted: out.reduce((n, o) => n + o.posted, 0), reconciled: out.flatMap((o) => o.reconciled.map((m) => `${o.clientId}:${m}`)) };
}
