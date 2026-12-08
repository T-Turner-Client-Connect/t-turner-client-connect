import "server-only";
import { prisma } from "@/lib/prisma";
import { audit } from "@/lib/audit";
import type { Actor } from "@/lib/auth/actor";
import { assertCanApproveCoethaWork, canApproveCoethaWork } from "@/lib/auth/permissions";
import { ValidationError } from "./clients";
import { assertLedger, categorizeBankTransaction, clearBankFlag, normDesc, ymdOf } from "./ledger";
import { postingGate } from "./coetha-daily";
import { classifyWaiting, type ClassifiedRow } from "./bookkeeping-ops";

/**
 * Exceptions Review: the transactions that need Tabitha's judgment, one client at a time, with
 * Coetha's proposal, confidence and reason, supporting documents and the verified-history
 * suggestion for each. She can select rows, correct categories, approve one or many, save a
 * vendor rule Coetha then applies on her own, and ask the client — without leaving the page.
 *
 * Every approval goes through postingGate (the same safeguards as Coetha's own posting) and then
 * the ledger's own rules: bulk approval never bypasses holds, duplicate protection, payroll
 * exceptions, account verification, closed periods or the audit trail. Rows dated before this year
 * while the books have no opening balance are part of the opening-balance decision, shown apart
 * and never offered as individual decisions.
 */

const MAX_BATCH = 200;

export type ReviewRow = ClassifiedRow & {
  bankAccount: string;
  suggestion: { accountId: string; source: string; why: string } | null;
  documents: { id: string; title: string }[];
};

export async function reviewQueue(actor: Actor, clientId: string, now = new Date()) {
  await assertLedger(actor, clientId);
  const rows = await classifyWaiting(clientId, now);
  const accounts = await prisma.ledgerAccount.findMany({ where: { clientId, active: true, OR: [{ subtype: null }, { subtype: { notIn: ["OPENING_BALANCE"] } }] }, orderBy: { code: "asc" }, select: { id: true, code: true, name: true, type: true, subtype: true } });
  const names = new Map((await prisma.ledgerAccount.findMany({ where: { clientId }, select: { id: true, code: true, name: true } })).map((a) => [a.id, `${a.code} ${a.name}`]));
  const { suggestCategories } = await import("./ledger-review");
  const suggestions = await suggestCategories(actor, clientId).catch(() => new Map());
  // Supporting documents whose period covers the row's date (statements, payroll reports, receipts, exports).
  const current = rows.filter((r) => r.period === "CURRENT");
  const from = current.length ? current[0].date : now;
  const docs = await prisma.document.findMany({
    where: { clientId, deletedAt: null, scanStatus: { not: "INFECTED" }, OR: [{ periodEnd: { gte: from } }, { year: { gte: from.getUTCFullYear() } }] },
    select: { id: true, title: true, year: true, month: true, periodStart: true, periodEnd: true, docType: true },
    orderBy: { createdAt: "desc" },
    take: 500,
  });
  const covering = (d: Date) => docs.filter((x) => (x.periodStart && x.periodEnd ? x.periodStart <= d && d <= x.periodEnd : x.year === d.getUTCFullYear() && x.month === d.getUTCMonth() + 1)).slice(0, 4).map((x) => ({ id: x.id, title: x.title }));
  const enrich = (r: ClassifiedRow): ReviewRow => {
    const s = suggestions.get(r.id) as { accountId: string; source: string; why: string } | undefined;
    return { ...r, bankAccount: names.get(r.accountId) ?? "", suggestion: s ?? null, documents: covering(r.date) };
  };
  const historical = rows.filter((r) => r.period === "HISTORICAL");
  return {
    // Only what needs judgment or records; Coetha's ready rows and her queue are counted, not listed as decisions.
    decisions: current.filter((r) => r.bucket === "DECISION").map(enrich),
    records: current.filter((r) => r.bucket === "RECORDS").map(enrich),
    held: current.filter((r) => r.bucket === "HELD").map(enrich),
    awaiting: current.filter((r) => r.bucket === "AWAITING").map(enrich),
    ready: current.filter((r) => r.bucket === "READY").length,
    historical: { count: historical.length, cents: historical.reduce((n, r) => n + r.amountCents, 0), first: historical[0] ? ymdOf(historical[0].date) : null, last: historical.length ? ymdOf(historical[historical.length - 1].date) : null },
    // Payroll reports Coetha couldn't import cleanly and pay runs held from posting (one item each).
    payroll: await (await import("./payroll-auto")).payrollExceptions(clientId),
    accounts,
    canApprove: await canApproveCoethaWork(actor),
  };
}

export type ApproveResult = { txnId: string; ok: boolean; message: string };

/**
 * Approves and posts the chosen rows (Tabitha only), each with its chosen category (Coetha's
 * proposal when none is chosen). Each row is checked on its own: a refused row is reported with the
 * reason and never stops the others.
 */
export async function approveRows(actor: Actor, clientId: string, items: { txnId: string; accountId?: string | null }[], opts: { now?: Date; note?: string } = {}): Promise<ApproveResult[]> {
  await assertCanApproveCoethaWork(actor);
  await assertLedger(actor, clientId, "ledger", "edit");
  if (!items.length) throw new ValidationError("Select at least one transaction.");
  if (items.length > MAX_BATCH) throw new ValidationError(`Select at most ${MAX_BATCH} at a time.`);
  const props = await prisma.coethaProposal.findMany({ where: { clientId, kind: "CATEGORY", status: "PROPOSED", bankTransactionId: { in: items.map((i) => i.txnId) } }, orderBy: { createdAt: "desc" }, select: { id: true, bankTransactionId: true, payload: true } });
  const propOf = new Map<string, (typeof props)[number]>();
  for (const p of props) if (!propOf.has(p.bankTransactionId!)) propOf.set(p.bankTransactionId!, p);
  const chosen = items.map((i) => ({ txnId: i.txnId, accountId: i.accountId || ((propOf.get(i.txnId)?.payload as { accountId?: string } | undefined)?.accountId ?? null) }));
  const gate = await postingGate(clientId, chosen.map((c) => ({ rowId: c.txnId, accountId: c.accountId })), opts.now);
  const out: ApproveResult[] = [];
  const note = (opts.note?.trim() || "Approved in Exceptions Review.").slice(0, 300);
  for (const c of chosen) {
    const blocked = gate.get(c.txnId);
    if (blocked) { out.push({ txnId: c.txnId, ok: false, message: blocked }); continue; }
    try {
      const p = propOf.get(c.txnId);
      if (p) {
        const { approveCoethaProposal } = await import("./coetha");
        await approveCoethaProposal(actor, clientId, p.id, { accountId: c.accountId, note });
      } else {
        await categorizeBankTransaction(actor, clientId, c.txnId, { accountId: c.accountId! });
      }
      await audit(prisma, { actorId: actor.id, action: "exceptions.approved", entityType: "BankTransaction", entityId: c.txnId, clientId, details: { accountId: c.accountId, proposalId: p?.id ?? null, note } });
      out.push({ txnId: c.txnId, ok: true, message: "Posted" });
    } catch (err) {
      out.push({ txnId: c.txnId, ok: false, message: err instanceof Error ? err.message : "Failed" });
    }
  }
  return out;
}

/** Tabitha confirms a flagged possible duplicate isn't one (with what she checked); it can then be approved. */
export async function confirmNotDuplicate(actor: Actor, clientId: string, txnId: string, note: string) {
  await assertCanApproveCoethaWork(actor);
  const t = await prisma.bankTransaction.findFirst({ where: { id: txnId, clientId, status: "UNREVIEWED", flag: "POSSIBLE_DUPLICATE" } });
  if (!t) throw new ValidationError("That transaction isn't flagged as a possible duplicate.");
  await clearBankFlag(actor, clientId, txnId, note);
}

/** The words that identify a vendor in a bank description (reference numbers and dates left out). */
export function vendorText(description: string) {
  const words = normDesc(description).split(" ").filter((w) => w.length > 1 && !/\d/.test(w) && !/^(POS|ACH|DEBIT|CREDIT|PURCHASE|CARD|CHECKCARD|ONLINE|PAYMENT|PMT|WEB|ID|REF|PPD|CCD|TRN|DES|INDN|CO|ENTRY)$/.test(w));
  return words.slice(0, 3).join(" ");
}

/**
 * Saves a vendor rule from a reviewed transaction (Tabitha only: her rules are verified, so Coetha
 * applies them on her own from then on) and applies it now to the matching waiting rows of this
 * year — each through the same safeguards.
 */
export async function saveVendorRule(actor: Actor, clientId: string, input: { txnId: string; accountId: string; matchText?: string | null; direction?: "IN" | "OUT" | "ANY" }, now = new Date()) {
  await assertCanApproveCoethaWork(actor);
  const t = await prisma.bankTransaction.findFirst({ where: { id: input.txnId, clientId } });
  if (!t) throw new ValidationError("Transaction not found.");
  const matchText = normDesc(input.matchText?.trim() || vendorText(t.description));
  const direction = input.direction ?? (t.amountCents > 0 ? "IN" : "OUT");
  const { addRule } = await import("./ledger-review");
  const existing = await prisma.categorizationRule.findFirst({ where: { clientId, matchText, direction } });
  const rule = existing
    ? await prisma.categorizationRule.update({ where: { id: existing.id }, data: { accountId: input.accountId, active: true } })
    : await addRule(actor, clientId, { matchText, direction, accountId: input.accountId });
  if (existing) await audit(prisma, { actorId: actor.id, action: "ledger.rule_updated", entityType: "CategorizationRule", entityId: rule.id, clientId, details: { matchText, direction, accountId: input.accountId } });
  const applied = await applyVerifiedRules(actor, clientId, { ruleIds: [rule.id], now });
  return { rule, ...applied };
}

/**
 * Applies Tabitha's verified vendor rules to this year's waiting rows that match (longest match
 * wins; a row matching rules that disagree is left for review). Used when she saves a rule and by
 * Coetha's posting pass under her standing authorization. Every posting goes through the safeguards.
 */
export async function applyVerifiedRules(actor: Actor, clientId: string, opts: { ruleIds?: string[]; now?: Date } = {}) {
  const rules = await prisma.categorizationRule.findMany({ where: { clientId, active: true, ...(opts.ruleIds ? { id: { in: opts.ruleIds } } : {}) } });
  const verified = [];
  for (const r of rules) if (await canApproveCoethaWork({ id: r.createdById })) verified.push(r);
  if (!verified.length) return { matched: 0, posted: 0, refused: [] as ApproveResult[] };
  const now = opts.now ?? new Date();
  const year = now.toLocaleDateString("en-CA", { timeZone: "America/Chicago" }).slice(0, 4);
  const book = await prisma.ledgerBook.findUnique({ where: { clientId }, select: { openingDate: true } });
  const rows = await prisma.bankTransaction.findMany({ where: { clientId, status: "UNREVIEWED", flag: null, ...(book?.openingDate ? {} : { date: { gte: new Date(`${year}-01-01T00:00:00Z`) } }) }, select: { id: true, description: true, amountCents: true, accountId: true } });
  const allRules = opts.ruleIds ? await prisma.categorizationRule.findMany({ where: { clientId, active: true } }) : rules;
  const items: { txnId: string; accountId: string }[] = [];
  for (const row of rows) {
    const desc = normDesc(row.description);
    const dir = row.amountCents > 0 ? "IN" : "OUT";
    const hits = allRules.filter((x) => (x.direction === "ANY" || x.direction === dir) && desc.includes(x.matchText) && x.accountId !== row.accountId).sort((a, b) => b.matchText.length - a.matchText.length);
    const best = hits[0];
    if (!best || !verified.some((v) => v.id === best.id)) continue;
    // Rules of the same length that disagree: not certain, left for review.
    if (hits.some((h) => h.matchText.length === best.matchText.length && h.accountId !== best.accountId)) continue;
    items.push({ txnId: row.id, accountId: best.accountId });
  }
  let posted = 0;
  const refused: ApproveResult[] = [];
  for (let i = 0; i < items.length; i += MAX_BATCH) {
    const res = await approveRows(actor, clientId, items.slice(i, i + MAX_BATCH), { now, note: "Posted by Tabitha's verified vendor rule." });
    posted += res.filter((r) => r.ok).length;
    refused.push(...res.filter((r) => !r.ok));
  }
  return { matched: items.length, posted, refused };
}

/**
 * Asks the client about the selected transactions (one Ask Client item listing them). It is a
 * draft unless Tabitha sends it now; sending still needs the client opened for bookkeeping questions.
 */
export async function askClientAbout(actor: Actor, clientId: string, input: { txnIds: string[]; question: string; send: boolean }) {
  if (!input.txnIds.length) throw new ValidationError("Select at least one transaction.");
  const question = input.question.trim();
  if (question.length < 5) throw new ValidationError("Write what you need from the client.");
  const rows = await prisma.bankTransaction.findMany({ where: { clientId, id: { in: input.txnIds } }, orderBy: { date: "asc" }, select: { date: true, amountCents: true, description: true } });
  const usd = (c: number) => `${c < 0 ? "-" : ""}$${(Math.abs(c) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const list = rows.map((r) => `${ymdOf(r.date)} · ${r.description} · ${usd(r.amountCents)}`).join("\n");
  const { addAskItem, sendAskItems } = await import("./ask-client");
  const title = rows.length === 1 ? `About ${rows[0].description} (${usd(rows[0].amountCents)}) on ${ymdOf(rows[0].date)}` : `About ${rows.length} transactions from ${ymdOf(rows[0].date)} to ${ymdOf(rows[rows.length - 1].date)}`;
  const r = await addAskItem(actor, clientId, { title: title.slice(0, 200), reason: question.slice(0, 500), instructions: list.slice(0, 1000), start: ymdOf(rows[0].date), end: ymdOf(rows[rows.length - 1].date) });
  const id = r.request?.id;
  if (input.send && id) {
    try {
      await sendAskItems(actor, clientId, [id]);
      return { id, sent: true, notSent: null };
    } catch (err) {
      // The draft stays on Ask Client; the reason (e.g. the client isn't open for questions yet) is shown.
      return { id, sent: false, notSent: err instanceof Error ? err.message : "Couldn't send." };
    }
  }
  return { id: id ?? null, sent: false, notSent: null };
}
