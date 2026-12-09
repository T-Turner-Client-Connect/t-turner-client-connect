import "server-only";
import { normDesc } from "./ledger";
import { prisma } from "@/lib/prisma";
import { audit } from "@/lib/audit";
import { optedOutClientIds } from "./coetha-opt-out";
import { officeBookClientIds } from "./ledger";
import { noteFailure } from "./technical-reports";

/**
 * Coetha's daily bookkeeping, on her own, under Tabitha's standing authorization (Owner's Office →
 * Coetha & bank feeds → standing authorization). Without the switch nothing is posted or reconciled.
 * For each business the office keeps books for, once a day:
 *   1. posts her own high-confidence category proposals (the same Approve & Post path, so closed and
 *      finalized months, accounts in question and every other check still apply), only for rows of
 *      accounts whose ownership is VERIFIED (a statement shows the bank, the ending and the business);
 *      possible duplicates, flagged rows and rows Tabitha holds are never posted. There is no dollar limit: Tabitha's
 *      operating policy is exceptions-based. A row is held for her only when it is an exception
 *      (see postingException): a duplicate, or payroll while the business's tax classification
 *      isn't set or the month's payroll report isn't on file. Rows Coetha can't classify with confidence stay proposals for Tabitha. No dollar
 *      thresholds or other approval steps may be added without Tabitha's authorization;
 *   2. reconciles each ended month of the year that isn't reconciled yet: a month is completed only
 *      when the books agree to the cent with the bank's statement on file (read to the cent) or, for a
 *      bank that supplies no statement, with a month-end balance the bank itself reported (bank
 *      records: its transaction export's running balance or Plaid's daily balance), labelled as such.
 * Questions and exceptions stay as drafts for Tabitha. Everything is audited.
 */

export const DAILY_CONFIDENCE = 0.9;

export const PAYROLL_DESC = /\b(ADP|PAYCHEX|GUSTO|PAYROLL|WAGE|WAGES|SALARY|EFTPS|USATAXPYMT|IRS\s*TAX|941|940|FUTA|SUTA|DEPT\s*OF\s*LABOR|UNEMPLOYMENT\s*COMP)\b/i;
const PAYROLL_GL = /payroll|wage|salar|officer\s*comp|employer\s*tax|unemployment/i;
/** A GL account for the owner's own wages (officer/owner/shareholder/member compensation). */
export const OWNER_WAGE_GL = /^(?=.*\b(officer|owner|shareholder|member|principal)s?\b)(?=.*(wage|salar|comp|payroll)).*/i;

type Row = { id: string; date: Date; amountCents: number; description: string; providerId: string | null; providerAccountId?: string | null; accountId: string };
type Target = { id: string; code: string; name: string; type: string; subtype: string | null } | null;

export type PostingException = { reason: string; checked: string[] };

/**
 * Why a high-confidence, verified-account row is an exception for Tabitha rather than routine
 * (null: routine, posted under her standing authorization whatever the amount), and what Coetha
 * checked in the client's records before deciding it is one.
 */
export async function postingException(clientId: string, row: Row, target: Target, ctx: { twins: Map<string, Set<string>>; classified: boolean; classification?: string | null; payrollReport?: (ym: string) => Promise<boolean>; payrollBooked?: (ym: string) => Promise<boolean>; payrollRuns?: (ym: string) => Promise<boolean>; connectedTwice?: (row: Row) => Promise<boolean>; classificationOn?: (d: Date) => string | null }): Promise<PostingException | null> {
  const checked = ["The bank account is verified (from its statement, or from bank records when the bank supplies none).", `Coetha's classification is ${target ? `${target.code} ${target.name}` : "missing"} at high confidence.`];
  const copies = row.providerId ? ctx.twins.get(row.providerId)?.size ?? 1 : 1;
  checked.push(copies > 1 ? `The bank's transaction ID appears under ${copies} GL accounts.` : "Not a duplicate: the bank's transaction ID is stored once.");
  if (copies > 1) return { reason: "Duplicate: the same bank transaction is stored under more than one GL account.", checked };
  // The same bank account connected twice: the other connection stored this transaction too (new IDs).
  if (ctx.connectedTwice && (await ctx.connectedTwice(row))) return { reason: "Duplicate: the same bank account is connected twice and this transaction is stored from both connections. Consolidate the account (one GL) first.", checked };
  if (!target) return { reason: "Uncertain classification: no GL account proposed.", checked };
  // Payroll: the owner's compensation is recorded by the business's tax classification (wages for an
  // S corporation, a draw otherwise), so payroll waits only while that classification isn't set.
  // A payroll provider's processing fee is an ordinary expense: it pays no one, so it needs neither
  // the payroll report nor the tax classification (owner compensation isn't involved).
  const processingFee = /\b(fees?|service\s*charge)\b/i.test(row.description) && !/wage|salar|officer|employer\s*tax|payroll\s*tax/i.test(target.name);
  // A combined "Payroll & Contract Labor" account also takes payments to contractors (a Zelle, a
  // check), which no payroll report covers: posted there, a row is payroll only when the bank's
  // description says so. A wage-only account is payroll whatever the description.
  const wageAccount = PAYROLL_GL.test(target.name) && !/contract\s*labou?r|contractor/i.test(target.name);
  // Money coming in pays no one: a customer's or insurer's deposit whose description happens to say
  // "Payroll" (e.g. "Alfa Insurance C Payroll") is income, not wages. Only a withdrawal is payroll by
  // its description; anything posted to a wage account is still payroll whichever way it moved.
  const payrollWithdrawal = row.amountCents < 0 && PAYROLL_DESC.test(row.description);
  if ((payrollWithdrawal || wageAccount) && !processingFee) {
    // The classification in force on the row's date: a dated election (e.g. S corporation from
    // 2027-01-01) never applies to earlier activity.
    const cls = ctx.classificationOn ? ctx.classificationOn(row.date) : ctx.classification ?? null;
    const classified = ctx.classificationOn ? !!cls && cls !== "OTHER_REVIEW" : ctx.classified;
    checked.push(classified ? `The business's tax classification on ${row.date.toISOString().slice(0, 10)} is ${cls}.` : "The business's tax classification (entity type) isn't set.");
    if (!classified) return { reason: "Payroll: the business's tax classification isn't set, so the owner's pay can't be recorded as wages or a draw yet.", checked };
    // The actual payroll report (ADP register/journal) for the month must be on file to verify what the withdrawal paid.
    const ym = row.date.toISOString().slice(0, 7);
    const report = ctx.payrollReport ? await ctx.payrollReport(ym) : true;
    checked.push(report ? `A payroll report for ${ym} is on file.` : `No payroll report for ${ym} is on file.`);
    if (!report) return { reason: `Payroll: no payroll report (ADP register or journal) for ${ym} is on file to verify the wages, taxes and owner compensation in this withdrawal.`, checked };
    // With the report on file, the payroll is recorded from the register: gross wages and employer
    // taxes to expense, withholdings and employer taxes to Payroll Taxes Payable, net pay to Net Pay
    // Clearing. The bank's withdrawals then clear those liabilities (Coetha matches them to the pay
    // runs automatically). Expensing a withdrawal straight from the bank (an ADP tax debit to Officer
    // Compensation, say) would misclassify it and count the payroll twice.
    const fromRegister = ctx.payrollRuns ? await ctx.payrollRuns(ym) : false;
    if (row.amountCents < 0 && target.type === "EXPENSE" && !fromRegister && /\b(TAX|EFTPS|USATAXPYMT|IRS|941|940|FUTA|SUTA)\b/i.test(row.description) && OWNER_WAGE_GL.test(target.name)) {
      // A payroll-tax withdrawal pays taxes, not the owner: never officer compensation.
      checked.push("The withdrawal is a payroll tax payment.");
      return { reason: `Payroll: ${row.date.toISOString().slice(0, 10)} is a payroll tax payment, not the owner's pay, so it doesn't go to ${target.code} ${target.name}; it belongs to payroll tax expense or Payroll Taxes Payable, as the payroll report splits it.`, checked };
    }
    if (row.amountCents < 0 && target.type === "EXPENSE" && fromRegister) {
      const booked = ctx.payrollBooked ? await ctx.payrollBooked(ym) : false;
      checked.push(booked ? `The payroll report for ${ym} is already posted (wages and taxes recorded from the report).` : `The ${ym} payroll is recorded from the report, not from the bank.`);
      return { reason: booked ? `Payroll: the ${ym} payroll is recorded from the report, so this withdrawal clears 2205 Net Pay Clearing or 2200 Payroll Taxes Payable, not ${target.code} ${target.name} (posting it there would count the payroll twice); its amount doesn't match a pay run on the report exactly.` : `Payroll: the ${ym} payroll is recorded from the report (wages, withholdings, employer taxes and net pay), so this withdrawal clears against it rather than posting to ${target.code} ${target.name}; Coetha records it once the pay run is posted.`, checked };
    }
    // Report on file as a document only: the report's payroll already posted (net pay through Net
    // Pay Clearing) means expensing the withdrawal too would count the payroll twice.
    const { WAGE_EXPENSE } = await import("./payroll");
    if (WAGE_EXPENSE(target) && ctx.payrollBooked && (await ctx.payrollBooked(ym))) {
      checked.push(`The payroll report for ${ym} is already posted (wages and taxes recorded from the report).`);
      return { reason: `Payroll: the ${ym} payroll report is already posted, so expensing this withdrawal to ${target.code} ${target.name} would count the payroll twice. It should clear 2205 Net Pay Clearing or 2200 Payroll Taxes Payable; its amount doesn't match the report exactly.`, checked };
    }
    // The owner is never assumed to be on W-2 payroll: only an S corporation pays its owner wages.
    // For a sole proprietor, single-member LLC or partnership, owner pay is a draw (or a guaranteed payment).
    if (OWNER_WAGE_GL.test(target.name) && cls && cls !== "FORM_1120S") {
      checked.push(`The business's tax classification on that date is ${cls}, whose owners are not paid W-2 wages.`);
      return { reason: `Payroll: Coetha proposed ${target.code} ${target.name}, but under ${cls === "SCHEDULE_C" ? "Schedule C (sole proprietor / single-member LLC)" : "Form 1065 (partnership)"} the owner isn't paid W-2 wages; the owner's pay is ${cls === "SCHEDULE_C" ? "an owner draw" : "a partner draw or guaranteed payment"}. Check the payroll report for who was paid.`, checked };
    }
  }
  return null;
}

/**
 * What postingException needs for a set of rows (the same context the posting pass uses): copies
 * of each bank transaction ID across GLs, the tax classification, payroll reports on file, and the
 * same bank account connected twice.
 */
export async function postingContext(clientId: string, rows: Row[]) {
  const ids = rows.map((r) => r.providerId).filter((x): x is string => !!x);
  const copies = ids.length ? await prisma.bankTransaction.findMany({ where: { clientId, providerId: { in: ids }, status: { not: "EXCLUDED" } }, select: { providerId: true, accountId: true } }) : [];
  const twins = new Map<string, Set<string>>();
  for (const t of copies) twins.set(t.providerId!, (twins.get(t.providerId!) ?? new Set()).add(t.accountId));
  const profile = await prisma.bookkeepingProfile.findUnique({ where: { clientId }, select: { taxClassification: true } });
  const classified = !!profile?.taxClassification && profile.taxClassification !== "OTHER_REVIEW";
  const { classificationTimeline } = await import("./tax-classification");
  const classificationOn = await classificationTimeline(clientId);
  // The same payroll evidence the import, the checklist and Coetha's conversation use: a register
  // covering several months covers each of its pay dates' months, wherever it was filed.
  const { payrollMonthsOnFile } = await import("./payroll-evidence");
  let onFile: Set<string> | null = null;
  const payrollReport = async (ym: string) => (onFile ??= await payrollMonthsOnFile(clientId)).has(ym);
  // Months whose pay runs are in the system (imported from the register): payroll is recorded from them.
  let runMonths: Set<string> | null = null;
  const payrollRuns = async (ym: string) => (runMonths ??= new Set((await prisma.payrollRun.findMany({ where: { clientId, status: { not: "DISCARDED" } }, select: { checkDate: true } })).map((r) => r.checkDate.toISOString().slice(0, 7)))).has(ym);
  const booked = new Map<string, boolean>();
  const payrollBooked = async (ym: string) => {
    if (!booked.has(ym)) {
      const from = new Date(`${ym}-01T00:00:00Z`), to = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + 1, 1));
      const n = await prisma.journalLine.count({ where: { account: { clientId, code: "2205" }, creditCents: { gt: 0 }, entry: { source: "PAYROLL", date: { gte: from, lt: to } } } });
      booked.set(ym, n > 0);
    }
    return booked.get(ym)!;
  };
  // Each bank account connected through more than one connection (same last 4 and type).
  const feedAccts = await prisma.bankConnectionAccount.findMany({ where: { connection: { clientId }, mask: { not: null } }, select: { providerAccountId: true, mask: true, type: true, connectionId: true } });
  const otherConnections = (pid: string | null) => {
    const me = feedAccts.find((f) => f.providerAccountId === pid);
    return me ? feedAccts.filter((f) => f.mask === me.mask && f.type === me.type && f.connectionId !== me.connectionId).map((f) => f.providerAccountId) : [];
  };
  const connectedTwice = async (row: { date: Date; amountCents: number; description: string; providerAccountId?: string | null }) => {
    const others = otherConnections(row.providerAccountId ?? null);
    if (!others.length) return false;
    const same = await prisma.bankTransaction.findMany({ where: { clientId, providerAccountId: { in: others }, date: row.date, amountCents: row.amountCents, status: { not: "EXCLUDED" } }, select: { description: true } });
    return same.some((x) => normDesc(x.description) === normDesc(row.description));
  };
  return { twins, classified, classification: profile?.taxClassification ?? null, classificationOn, payrollReport, payrollBooked, payrollRuns, connectedTwice };
}

/**
 * The safeguards every posting of a bank row to a category goes through — Coetha's own posting,
 * Tabitha's approval of a proposal (one or in bulk) and the Exceptions Review workspace alike —
 * so no path (bulk included) bypasses them. Returns, per row id, the reason it can't be posted
 * now (null: it may be posted). Held rows, flagged possible duplicates, the same bank transaction
 * under two GLs or connected twice, payroll exceptions, and prior-year rows before the opening
 * balance exists are refused here; the ledger itself still refuses held rows, accounts in question,
 * closed periods and double posting.
 */
export async function postingGate(clientId: string, items: { rowId: string; accountId: string | null }[], now = new Date()) {
  const out = new Map<string, string | null>();
  if (!items.length) return out;
  const rows = await prisma.bankTransaction.findMany({ where: { clientId, id: { in: items.map((i) => i.rowId) } }, select: { id: true, date: true, amountCents: true, description: true, providerId: true, providerAccountId: true, accountId: true, flag: true, flagNote: true, status: true } });
  const byId = new Map(rows.map((r) => [r.id, r]));
  const ctx = await postingContext(clientId, rows);
  const accts = new Map((await prisma.ledgerAccount.findMany({ where: { clientId }, select: { id: true, code: true, name: true, type: true, subtype: true } })).map((a) => [a.id, a]));
  const book = await prisma.ledgerBook.findUnique({ where: { clientId }, select: { openingDate: true } });
  const year = now.toLocaleDateString("en-CA", { timeZone: "America/Chicago" }).slice(0, 4);
  const yearStart = new Date(`${year}-01-01T00:00:00Z`);
  for (const it of items) {
    const r = byId.get(it.rowId);
    if (!r) { out.set(it.rowId, "Transaction not found."); continue; }
    if (r.status !== "UNREVIEWED") { out.set(it.rowId, r.status === "POSTED" ? "Already posted." : "Excluded."); continue; }
    if (r.flag === "HELD") { out.set(it.rowId, `Held${r.flagNote ? `: ${r.flagNote}` : ""}. Release the hold first.`); continue; }
    if (r.flag) { out.set(it.rowId, r.flag === "POSSIBLE_DUPLICATE" ? "Possible duplicate: confirm it isn't already in the books (Not a duplicate) before posting it." : `Flagged (${r.flag}): review it first.`); continue; }
    if (!book?.openingDate && r.date < yearStart) { out.set(it.rowId, `Dated before ${year}: waits for the opening-balance decision.`); continue; }
    const target = it.accountId ? accts.get(it.accountId) ?? null : null;
    if (!target) { out.set(it.rowId, it.accountId ? "Choose one of this client's active accounts." : "Choose a category."); continue; }
    const ex = await postingException(clientId, r, target, ctx);
    out.set(it.rowId, ex ? ex.reason : null);
  }
  return out;
}

/** Whether anything that can let a transaction post arrived since `since`. */
export async function newWorkSince(clientId: string, since: Date) {
  const [props, owned, docs, rows] = await Promise.all([
    prisma.coethaProposal.count({ where: { clientId, kind: "CATEGORY", status: "PROPOSED", createdAt: { gt: since } } }),
    prisma.auditLog.count({ where: { clientId, action: { startsWith: "banking.account_ownership" }, createdAt: { gt: since } } }),
    prisma.document.count({ where: { clientId, createdAt: { gt: since }, deletedAt: null } }),
    prisma.bankTransaction.count({ where: { clientId, createdAt: { gt: since } } }),
  ]);
  // Tabitha's answers in her conversation with Coetha (a classification, an owner, a release): the work picks up on its own.
  const { DECISION_ACTIONS } = await import("./coetha-briefing");
  const decided = await prisma.auditLog.count({ where: { clientId, action: { in: DECISION_ACTIONS }, createdAt: { gt: since } } });
  return props + owned + docs + rows + decided > 0;
}

export async function runDailyCoethaBookkeeping(now = new Date(), opts: { budgetMs?: number; clientIds?: string[]; force?: boolean } = {}) {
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
  const ids = (opts.clientIds ?? (await officeBookClientIds())).filter((id) => !optedOut.has(id));
  const dayAgo = new Date(now.getTime() - 20 * 3600_000);
  const out: { clientId: string; posted: number; reconciled: string[] }[] = [];
  // Continuous: the client served longest ago goes first, so no client waits behind another.
  const lastRuns = new Map((await prisma.auditLog.groupBy({ by: ["clientId"], where: { clientId: { in: ids }, action: "coetha.daily_bookkeeping" }, _max: { createdAt: true } })).map((g) => [g.clientId, g._max.createdAt]));
  ids.sort((a, b) => (lastRuns.get(a)?.getTime() ?? 0) - (lastRuns.get(b)?.getTime() ?? 0));
  for (const clientId of ids) {
    if (Date.now() - started > budget) break;
    // One business's failure is recorded for IT and never stops the others.
    try {
    // A full pass at least daily; in between, whenever there is new work since the last pass (new
    // categories from Coetha, an account verified, a document such as a payroll report).
    const last = lastRuns.get(clientId) ?? null;
    if (!opts.force && last && last > dayAgo && !(await newWorkSince(clientId, last))) continue;
    if (!(await prisma.ledgerBook.count({ where: { clientId } }))) continue;
    // A bank account recorded twice (registered twice, or connected twice with mirrored transactions) is consolidated to one GL first.
    const { autoConsolidateMirrored } = await import("./bank-consolidation");
    await autoConsolidateMirrored(owner, clientId).catch(noteFailure(clientId, "daily bookkeeping: consolidate mirrored accounts"));
    // Line each bank account's registry record up with the GL its Plaid feed uses, when the records prove it safe.
    const { alignRegistryWithFeeds } = await import("./bank-gl-alignment");
    await alignRegistryWithFeeds(owner, clientId).catch(noteFailure(clientId, "daily bookkeeping: align bank registry"));
    // Accounts not verified yet with a live bank feed are checked again first (a statement, an
    // export or other evidence may have arrived; for a bank without statements, its bank records).
    const pending = await prisma.bookkeepingAccount.findMany({ where: { clientId, active: true, parentAccountId: null, ownershipStatus: "NOT_CHECKED", last4: { not: null } }, select: { id: true } });
    if (pending.length) {
      const { verifyAccount } = await import("./account-ownership");
      for (const p of pending) await verifyAccount(null, p.id).catch(noteFailure(clientId, "daily bookkeeping: verify account"));
    }
    const verified = (await prisma.bookkeepingAccount.findMany({ where: { clientId, active: true, ownershipStatus: "VERIFIED", ledgerAccountId: { not: null } }, select: { ledgerAccountId: true } })).map((a) => a.ledgerAccountId!);
    // 0. Payroll: import the reports on file, post supported pay runs from them, and clear the bank's
    // matching payroll withdrawals — before step 1, so a net-pay withdrawal clears the report's
    // liability instead of being expensed a second time.
    let posted = 0;
    const held: Record<string, number> = {};
    if (Date.now() - started < budget) {
      const { runPayrollForClient } = await import("./payroll-auto");
      const p = await runPayrollForClient(owner, clientId, { now }).catch(noteFailure(clientId, "daily bookkeeping: payroll"));
      if (p) { posted += p.rowsCleared; if (p.runsHeld || p.reportIssues) held.Payroll = (held.Payroll ?? 0) + p.runsHeld + p.reportIssues; }
    }
    // 1. Her own high-confidence categories, verified accounts only.
    if (verified.length) {
      const props = await prisma.coethaProposal.findMany({
        where: { clientId, status: "PROPOSED", kind: "CATEGORY", confidence: { gte: DAILY_CONFIDENCE }, bankTransactionId: { not: null } },
        select: { id: true, bankTransactionId: true },
        orderBy: { createdAt: "asc" },
        take: 2000,
      });
      // Until the books have an opening balance, only this year's rows post: earlier rows wait for
      // the opening decision (posting them would start the books from zero, which is never assumed).
      const book = await prisma.ledgerBook.findUnique({ where: { clientId }, select: { openingDate: true } });
      const yearStart = new Date(`${now.toLocaleDateString("en-CA", { timeZone: "America/Chicago" }).slice(0, 4)}-01-01T00:00:00Z`);
      const rows = await prisma.bankTransaction.findMany({ where: { id: { in: props.map((p) => p.bankTransactionId!) }, status: "UNREVIEWED", flag: null, accountId: { in: verified }, ...(book?.openingDate ? {} : { date: { gte: yearStart } }) }, select: { id: true, date: true, amountCents: true, description: true, providerId: true, providerAccountId: true, accountId: true } });
      const ctx = await postingContext(clientId, rows);
      const full = await prisma.coethaProposal.findMany({ where: { id: { in: props.map((p) => p.id) } }, select: { id: true, payload: true } });
      const targetId = new Map(full.map((p) => [p.id, (p.payload as { accountId?: string }).accountId ?? null]));
      const accts = new Map((await prisma.ledgerAccount.findMany({ where: { clientId }, select: { id: true, code: true, name: true, type: true, subtype: true } })).map((a) => [a.id, a]));
      const byRow = new Map(rows.map((r) => [r.id, r]));
      const ok = new Set<string>();
      for (const p of props) {
        const r = byRow.get(p.bankTransactionId!);
        if (!r) continue;
        const ex = await postingException(clientId, r, accts.get(targetId.get(p.id) ?? "") ?? null, ctx);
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
    // 1b. Tabitha's verified vendor rules (saved in Exceptions Review), through the same safeguards.
    if (verified.length && Date.now() - started < budget) {
      const { applyVerifiedRules } = await import("./exception-review");
      const r = await applyVerifiedRules(owner, clientId, { now }).catch(noteFailure(clientId, "daily bookkeeping: verified vendor rules"));
      if (r) { posted += r.posted; if (r.refused.length) held.Rule = (held.Rule ?? 0) + r.refused.length; }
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
        // Coetha's own requests the records now answer are closed first (audited), so the month
        // never waits on something already on file.
        const { closeSatisfiedRequests } = await import("./monthly-workflow");
        await closeSatisfiedRequests(clientId, y, month).catch(() => null);
        if (any && !open) continue;
        const r = await reconcileAccounts(owner, clientId, { month: ym }).catch(noteFailure(clientId, "daily bookkeeping: reconcile"));
        if (r?.accounts.some((a) => a.completed?.startsWith("Reconciled"))) reconciled.push(ym);
      }
    }
    await audit(prisma, { actorId: owner.id, action: "coetha.daily_bookkeeping", entityType: "LedgerBook", entityId: clientId, clientId, details: { posted, held, reconciled, verifiedAccounts: verified.length } });
    out.push({ clientId, posted, reconciled });
    } catch (err) {
      await noteFailure(clientId, "daily bookkeeping")(err);
    }
  }
  return { ran: out.length, posted: out.reduce((n, o) => n + o.posted, 0), reconciled: out.flatMap((o) => o.reconciled.map((m) => `${o.clientId}:${m}`)) };
}
