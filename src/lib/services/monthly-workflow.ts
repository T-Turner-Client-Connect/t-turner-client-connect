import "server-only";
import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { ValidationError } from "./clients";
import { audit } from "@/lib/audit";
import type { Actor } from "@/lib/auth/actor";
import { MONTH_NAMES } from "@/lib/bk-uploads";
import { activeStatementSource } from "./plaid-products";
import { assertLedger, normDesc, officeBookClientIds, todayCentral, toDate, usd, ymdOf } from "./ledger";
import { cardPaymentTarget, cardRefs, monthlyAccountProgress, prepareReconciliation, registryLabel, statementWindow, type Light } from "./bank-accounts";
import { createClientRequest, rangeText, sendClientRequest, YEAR_END_FORMS, yearEndWindow } from "./client-requests";
import { coethaAutoSendOn } from "./owner-switches";
import { assertCoethaAllowed, optedOutClientIds } from "./coetha-opt-out";
import { reportsDue, workMonth } from "./bookkeeping-clients";
import { CLASSIFICATION_RULES, classificationForEntity, TAX_CLASSIFICATIONS, taxProfile, type TaxClassification } from "./tax-classification";
import { retentionDate, storeDocumentFile } from "./documents";

/**
 * The monthly bookkeeping workflow, derived AUTOMATICALLY from real data — no manual check-offs
 * for routine prep. Annual tax documents (W-2, 1099, 1098, K-1…) are never part of it: they
 * live in the separate Year-End Tax Documents section, from January.
 *
 * Coetha (rules, no AI call) monitors each month: prepares every account's reconciliation,
 * drafts targeted document requests (exact document, account, period and reason) and
 * recommendations with full rationale for Tabitha. Nothing posts, finalizes or releases
 * without Tabitha.
 */

export type ItemState = "DONE" | "MISSING" | "IN_PROGRESS" | "NOT_DUE" | "NA";
export type WorkflowItem = { key: string; label: string; state: ItemState; detail: string; href?: string; /** Short status for a pill, e.g. "8 of 8 accounts". */ pill?: string; /** Share of this line's work done (0–1), for lines made of many pieces (transactions, accounts); DONE is 1. */ progress?: number };

const pad = (n: number) => String(n).padStart(2, "0");
const monthEnd = (y: number, m: number) => `${y}-${pad(m)}-${pad(new Date(Date.UTC(y, m, 0)).getUTCDate())}`;
const BANK_TYPES = ["CHECKING", "SAVINGS"];
const CARD_TYPES = ["CREDIT_CARD", "LINE_OF_CREDIT", "LOAN"];

type SyncState = { state: ItemState; detail: string };

/** Whether one account's transactions for the month are in: a working bank feed counts, with no "statement missing". */
export async function accountSynced(clientId: string, a: { id: string; ledgerAccountId: string | null; accountType: string }, y: number, m: number, today: string): Promise<SyncState> {
  const end = monthEnd(y, m);
  if (today <= end) return { state: "NOT_DUE", detail: "Month in progress" };
  if (!a.ledgerAccountId) return { state: "MISSING", detail: "No GL account assigned" };
  const feeds = await prisma.bankConnectionAccount.findMany({ where: { ledgerAccountId: a.ledgerAccountId, connection: { clientId, status: { not: "DISCONNECTED" } } }, include: { connection: { select: { status: true, lastSuccessAt: true } } } });
  if (feeds.length) {
    const ok = feeds.some((f) => f.connection.status === "ACTIVE" && f.connection.lastSuccessAt && ymdOf(f.connection.lastSuccessAt) > end);
    if (ok) return { state: "DONE", detail: "Bank feed synced through month end" };
    const reauth = feeds.some((f) => f.connection.status === "NEEDS_REAUTH");
    return { state: "MISSING", detail: reauth ? "Client must sign in to the bank again" : "Bank feed hasn't synced past month end" };
  }
  // Not connected: an imported statement or uploaded statement covering the month.
  const imp = await prisma.bankImport.findFirst({ where: { clientId, accountId: a.ledgerAccountId, lastDate: { gte: toDate(ymdOf(new Date(toDate(end).getTime() - 3 * 86_400_000))) } }, select: { id: true } });
  if (imp) return { state: "DONE", detail: "Statement imported" };
  // Or the month is reconciled against the bank's statement (rows entered from the statement itself).
  const [approved, ledgerRec] = await Promise.all([
    prisma.accountReconciliation.count({ where: { clientId, bookkeepingAccountId: a.id, year: y, month: m, status: "APPROVED" } }),
    prisma.bankReconciliation.count({ where: { clientId, accountId: a.ledgerAccountId, statementDate: { gte: toDate(`${y}-${pad(m)}-01`), lte: toDate(ymdOf(new Date(toDate(end).getTime() + 5 * 86_400_000))) } } }),
  ]);
  if (approved || ledgerRec) return { state: "DONE", detail: "Reconciled to the statement" };
  return { state: "MISSING", detail: "No feed or statement for the month" };
}

/**
 * The month's checklist, every line from data:
 * Plaid sync status per account · outstanding receipt requests / unsupported amounts ·
 * payroll reports received · uncategorized count · per-account reconciliations · report
 * review status (prepared → awaiting Tabitha → released).
 */
export async function monthlyChecklist(clientId: string, year: number, month: number, opts: { today?: string } = {}) {
  const today = opts.today ?? todayCentral();
  const end = monthEnd(year, month);
  const due = today > end;
  const from = toDate(`${year}-${pad(month)}-01`), to = toDate(end);
  const [profile, accounts, period] = await Promise.all([
    prisma.bookkeepingProfile.findUnique({ where: { clientId } }),
    prisma.bookkeepingAccount.findMany({ where: { clientId, active: true, parentAccountId: null, monitored: true } }),
    prisma.bookkeepingPeriod.findUnique({ where: { clientId_year_month: { clientId, year, month } }, select: { id: true, status: true, staffNote: true } }),
  ]);
  const items: WorkflowItem[] = [];
  const syncLine = async (key: string, label: string, list: typeof accounts, none: ItemState, unit: string): Promise<WorkflowItem> => {
    if (!list.length) return { key, label, state: none, pill: `0 ${unit}`, detail: none === "MISSING" ? "Register the business's accounts in Banking & Reconciliation" : "No accounts of this kind" };
    const s = await Promise.all(list.map((a) => accountSynced(clientId, a, year, month, today)));
    const missing = s.filter((x) => x.state === "MISSING");
    if (!due) return { key, label, state: "NOT_DUE", pill: `${list.length} ${unit}`, detail: `${list.length} account${list.length === 1 ? "" : "s"} · month in progress` };
    if (!missing.length) return { key, label, state: "DONE", pill: `${list.length} of ${list.length} ${unit}`, detail: `${list.length} of ${list.length} account${list.length === 1 ? "" : "s"} synced` };
    return { key, label, state: "MISSING", pill: `${list.length - missing.length} of ${list.length} ${unit}`, detail: `${list.length - missing.length} of ${list.length} synced · ${missing.map((x, i) => `${registryLabel(list[s.indexOf(x)] ?? list[i])}: ${x.detail}`).slice(0, 3).join("; ")}` };
  };
  items.push(await syncLine("BANK_SYNC", "Bank transactions synchronized", accounts.filter((a) => BANK_TYPES.includes(a.accountType)), "MISSING", "accounts"));
  items.push(await syncLine("CARD_SYNC", "Credit card transactions synchronized", accounts.filter((a) => CARD_TYPES.includes(a.accountType)), "NA", "cards"));

  // Receipts / supporting documents: outstanding requests for the month, and amounts parked in Ask My Accountant.
  const receiptList = await prisma.documentRequest.findMany({ where: { clientId, kind: { in: ["SUPPORTING", "MONTHLY", "GENERAL"] }, status: { in: ["DRAFT", "OPEN"] }, OR: [{ periodId: period?.id ?? "-" }, { periodStart: { gte: from, lte: to } }] }, select: { title: true, status: true }, orderBy: { createdAt: "asc" } });
  const receiptReqs = receiptList.length;
  const parked = await prisma.journalLine.aggregate({ where: { entry: { clientId, date: { gte: from, lte: to } }, account: { subtype: "SUSPENSE" } }, _sum: { debitCents: true, creditCents: true } });
  const parkedCents = (parked._sum.debitCents ?? 0) - (parked._sum.creditCents ?? 0);
  items.push({
    key: "RECEIPTS", label: "Missing receipts or supporting documents",
    pill: receiptReqs ? `${receiptReqs} outstanding` : parkedCents ? "Support needed" : "None outstanding",
    state: receiptReqs || parkedCents ? "MISSING" : due ? "DONE" : "NOT_DUE",
    detail: receiptReqs ? `${receiptReqs} request${receiptReqs === 1 ? "" : "s"} outstanding: ${receiptList.map((r) => `${r.title} (${r.status === "DRAFT" ? "draft, not sent" : "sent, waiting on the client"})`).join("; ")}` : parkedCents ? `${usd(parkedCents)} in Ask My Accountant needs support` : "Nothing outstanding",
  });

  if (profile?.payroll) {
    const prDocs = await prisma.document.findMany({ where: { clientId, deletedAt: null, docType: "PAYROLL_REPORT", OR: [{ periodId: period?.id ?? "-" }, { year, month }, { periodStart: { lte: to }, periodEnd: { gte: from } }] }, select: { createdAt: true }, orderBy: { createdAt: "desc" } });
    // The same payroll evidence the posting safeguards use (an annual register covers every month in it).
    const { payrollReportOnFile } = await import("./payroll-evidence");
    const pr = prDocs.length || ((await payrollReportOnFile(clientId, `${year}-${String(month).padStart(2, "0")}`)) ? 1 : 0);
    // Payroll already in the books for the month also counts: a pay run (imported register) or
    // posted payroll entries (wages / payroll taxes accounts).
    const [runs, posted] = pr ? [0, 0] : await Promise.all([
      prisma.payrollRun.count({ where: { clientId, checkDate: { gte: from, lte: to }, status: { notIn: ["VOID", "VOIDED", "DELETED"] } } }),
      prisma.journalLine.count({ where: { entry: { clientId, date: { gte: from, lte: to }, reversedBy: null, reversalOfId: null }, account: { type: "EXPENSE", name: { contains: "payroll", mode: "insensitive" } } } }).then(async (n) => n || prisma.journalLine.count({ where: { entry: { clientId, date: { gte: from, lte: to }, reversedBy: null, reversalOfId: null }, account: { type: "EXPENSE", name: { contains: "wages", mode: "insensitive" } } } })),
    ]);
    const inBooks = runs > 0 || posted > 0;
    // Received isn't enough: the report has to be used. Its pay runs imported and posted (or, before
    // pay runs, the month's payroll posted in the books).
    const monthRuns = pr ? await prisma.payrollRun.findMany({ where: { clientId, checkDate: { gte: from, lte: to }, status: { not: "DISCARDED" } }, select: { journalEntryId: true, status: true } }) : [];
    const unposted = monthRuns.filter((r) => !r.journalEntryId).length;
    const postedLines = pr && !monthRuns.length ? await prisma.journalLine.count({ where: { entry: { clientId, date: { gte: from, lte: to }, reversedBy: null, reversalOfId: null }, account: { type: "EXPENSE", OR: [{ name: { contains: "payroll", mode: "insensitive" } }, { name: { contains: "wages", mode: "insensitive" } }, { name: { contains: "officer", mode: "insensitive" } }] } } }) : 0;
    const used = pr ? (monthRuns.length ? unposted === 0 : postedLines > 0) : inBooks;
    // A month covered by a register filed under another month (an annual register) has no document
    // of its own to date: it says the register covers it.
    const recvd = !pr ? "" : prDocs[0] ? `Received ${prDocs[0].createdAt.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "America/Chicago" })}` : "Covered by the payroll register on file";
    items.push({
      key: "PAYROLL", label: `Payroll recorded from the reports${profile.payrollProvider ? ` (${profile.payrollProvider})` : ""}`,
      state: used ? "DONE" : pr ? "IN_PROGRESS" : due ? "MISSING" : "NOT_DUE",
      pill: used ? (pr ? "Recorded" : "Entered") : pr ? recvd : due ? "Not received" : "Not due",
      progress: used ? 1 : pr && monthRuns.length ? (monthRuns.length - unposted) / monthRuns.length : 0,
      detail: used
        ? (pr ? `${pr} payroll report${pr === 1 ? "" : "s"} on file; ${monthRuns.length ? `${monthRuns.length} pay run${monthRuns.length === 1 ? "" : "s"} posted from ${pr === 1 ? "it" : "them"}` : "payroll posted in the books"}` : runs ? `${runs} pay run${runs === 1 ? "" : "s"} in the books` : "Payroll is posted in the books for the month")
        : pr ? (monthRuns.length ? `${pr} report${pr === 1 ? "" : "s"} on file; ${unposted} of ${monthRuns.length} pay run${monthRuns.length === 1 ? "" : "s"} not posted yet (see Exceptions Review for why)` : `${pr} report${pr === 1 ? "" : "s"} on file but not used yet: no pay runs imported from ${pr === 1 ? "it" : "them"} and no payroll posted for the month`)
        : "Payroll reports not received",
    });
  }

  const [rows, open] = await Promise.all([
    prisma.bankTransaction.count({ where: { clientId, date: { gte: from, lte: to }, status: { not: "EXCLUDED" } } }),
    prisma.bankTransaction.count({ where: { clientId, date: { gte: from, lte: to }, status: "UNREVIEWED" } }),
  ]);
  items.push({ key: "CATEGORIZED", label: "Transactions categorized", progress: rows ? (rows - open) / rows : 0, state: !rows ? (due ? "MISSING" : "NOT_DUE") : open ? "IN_PROGRESS" : "DONE", pill: open ? `${open.toLocaleString("en-US")} to categorize` : `${rows.toLocaleString("en-US")} transactions`, detail: !rows ? "No transactions for the month yet" : open ? `${open} of ${rows} still to categorize` : `All ${rows} categorized` });

  const recon = await monthlyAccountProgress({ id: "system:workflow", role: "ADMIN", name: "Coetha", email: "" }, clientId, year, month, { today });
  const reds = recon.rows.filter((r) => r.light === "RED").length;
  items.push({
    key: "RECONCILED", label: "Accounts reconciled", progress: recon.total ? recon.reconciled / recon.total : 0,
    pill: `${recon.reconciled} of ${recon.total} complete`,
    state: !recon.total ? (due ? "MISSING" : "NOT_DUE") : !due ? "NOT_DUE" : recon.reconciled === recon.total ? "DONE" : reds ? "MISSING" : "IN_PROGRESS",
    detail: recon.total ? `${recon.reconciled} of ${recon.total} accounts reconciled and approved${recon.awaitingApproval ? ` · ${recon.awaitingApproval} balanced, awaiting Tabitha` : ""}${reds ? ` · ${reds} with an issue or missing statement` : ""}` : "No accounts to reconcile",
  });

  const reportMonth = reportsDue(profile?.frequency ?? "MONTHLY", month);
  const reports = period ? await prisma.document.findMany({ where: { periodId: period.id, deletedAt: null, supersededAt: null, category: "BOOKKEEPING", reportType: { in: ["FINANCIAL_PACKET", "PROFIT_AND_LOSS", "BALANCE_SHEET"] } }, select: { reviewStatus: true, visibility: true } }) : [];
  if (!reportMonth) {
    items.push({ key: "PREPARED", label: "Financial statements prepared", state: "NA", detail: "Quarterly client: statements at quarter end" });
  } else {
    // Statements for a month with unposted transactions or an unreconciled account are drafts: never "Prepared" or ready for approval.
    const incomplete = open > 0 || (recon.total > 0 && recon.reconciled < recon.total);
    const why = [open ? `${open} transaction${open === 1 ? "" : "s"} not posted` : "", recon.total > recon.reconciled ? `${recon.reconciled} of ${recon.total} accounts reconciled` : ""].filter(Boolean).join("; ");
    if (reports.length && incomplete && period?.status !== "COMPLETE") items.push({ key: "PREPARED", label: "Financial statements prepared (P&L / BS)", state: "IN_PROGRESS", pill: "Draft — unreconciled", detail: `${reports.length} draft statement${reports.length === 1 ? "" : "s"}; not final until the month is complete (${why})` });
    else items.push({ key: "PREPARED", label: "Financial statements prepared (P&L / BS)", state: reports.length ? "DONE" : due ? "IN_PROGRESS" : "NOT_DUE", pill: reports.length ? "Prepared" : due ? "In Progress" : "Not Started", detail: reports.length ? `${reports.length} statement${reports.length === 1 ? "" : "s"} prepared` : "Not prepared yet" });
    const waiting = reports.filter((r) => r.reviewStatus === "AWAITING_REVIEW").length;
    const approved = reports.length > 0 && reports.every((r) => r.reviewStatus === "APPROVED" || r.visibility === "PUBLISHED");
    if (!approved && incomplete && period?.status !== "COMPLETE") items.push({ key: "APPROVAL", label: "Awaiting Tabitha's approval", state: "NOT_DUE", pill: "Not ready — draft", detail: `Not ready for approval: ${why}` });
    else items.push({ key: "APPROVAL", label: "Awaiting Tabitha's approval", state: approved ? "DONE" : waiting ? "IN_PROGRESS" : "NOT_DUE", pill: approved ? "Approved" : "Pending Approval", detail: approved ? "Approved by Tabitha" : waiting ? `${waiting} statement${waiting === 1 ? "" : "s"} waiting for Tabitha` : "After statements are prepared" });
    const released = reports.length > 0 && reports.every((r) => r.visibility === "PUBLISHED");
    items.push({ key: "RELEASED", label: "Statements released to client", state: released ? "DONE" : approved ? "IN_PROGRESS" : "NOT_DUE", pill: released ? "Released" : "Not Released", detail: released ? "Released to the client portal" : approved ? "Approved — ready to release" : "After Tabitha approves" });
  }
  // A month Tabitha marked complete (books done before Client Connect): every line is done.
  if (period?.status === "COMPLETE") for (const i of items) if (i.state !== "NA" && i.state !== "DONE") { i.state = "DONE"; i.pill = "Done"; i.detail = period.staffNote || "Completed before Client Connect"; }
  const shown = items.filter((i) => i.state !== "NA");
  const done = shown.filter((i) => i.state === "DONE").length;
  // Each line counts for what is actually done in it: a month with 95% of its transactions posted
  // isn't scored the same as one with none. A finished line counts in full; a line that is waiting
  // (not due, missing) counts nothing.
  const share = (i: WorkflowItem) => (i.state === "DONE" ? 1 : i.state === "IN_PROGRESS" || i.state === "MISSING" ? Math.min(1, Math.max(0, i.progress ?? 0)) : 0);
  const percent = shown.length ? Math.floor((shown.reduce((n, i) => n + share(i), 0) / shown.length) * 100) : 0;
  return { year, month, items: shown, done, total: shown.length, percent, missing: shown.filter((i) => i.state === "MISSING").length, recon };
}

// --- Coetha's monitor ---------------------------------------------------------------------------

const monthLabel = (y: number, m: number) => `${MONTH_NAMES[m - 1]} ${y}`;
const PROCESSORS = /\b(STRIPE|SQUARE|SQ |PAYPAL|SHOPIFY|CLOVER|TOAST|VENMO BUSINESS)\b/;
const TRANSFER_WORDS = /\b(TRANSFER|XFER|ZELLE|WIRE|ACH TRANSFER|ONLINE TRANSFER)\b/;
const LOAN_WORDS = /\b(LOAN|SBA|EIDL|LINE OF CREDIT|LOC)\b/;
const DRAW_WORDS = /\b(OWNER DRAW|DRAW|TRANSFER TO .*(SAVINGS|PERSONAL)|ZELLE TO|VENMO|CASH APP|ATM WITHDRAWAL)\b/;

type Rec = {
  key: string; category: string; title: string; found: string; why: string; correction: string; impact: string;
  accounts: { id: string; code: string; name: string }[]; transactions: { id: string; date: string; amountCents: number; description: string }[]; documents: { id: string; title: string }[];
  entry?: { date: string; memo: string; lines: { accountId: string; accountCode: string; accountName: string; debitCents: number; creditCents: number; description: string }[] } | null;
};

/** Recommendations with full rationale, from the books and the tax classification (rules; nothing is posted). */
async function buildRecommendations(clientId: string, y: number, m: number): Promise<Rec[]> {
  const out: Rec[] = [];
  const book = await prisma.ledgerBook.findUnique({ where: { clientId } });
  if (!book) return out;
  // The classification in force for this month (a dated election applies from its effective date only).
  const tp = await taxProfile(clientId, monthEnd(y, m));
  const accounts = await prisma.ledgerAccount.findMany({ where: { clientId, active: true } });
  const acct = (id: string) => accounts.find((a) => a.id === id);
  const ref = (a: { id: string; code: string; name: string } | undefined) => (a ? [{ id: a.id, code: a.code, name: a.name }] : []);
  const from = toDate(`${y}-${pad(m)}-01`), to = toDate(monthEnd(y, m));
  const posted = await prisma.bankTransaction.findMany({
    where: { clientId, status: "POSTED", date: { gte: from, lte: to } },
    include: { journalEntry: { include: { lines: true, reversedBy: { select: { id: true } } } }, account: true },
  });
  const cards = await cardRefs(clientId);
  const expenseLine = (t: (typeof posted)[number]) => (t.journalEntry && !t.journalEntry.reversedBy ? t.journalEntry.lines.find((l) => l.accountId !== t.accountId && acct(l.accountId)?.type === "EXPENSE" && acct(l.accountId)?.subtype !== "SUSPENSE") : undefined);

  // Card / loan payments booked as an expense (double counts the card's charges, or books loan principal as expense).
  for (const t of posted) {
    if (t.account.subtype !== "BANK" || t.amountCents >= 0) continue;
    const line = expenseLine(t);
    if (!line) continue;
    const card = cardPaymentTarget(t.description, t.amountCents, cards);
    const loanish = !card && LOAN_WORDS.test(normDesc(t.description));
    if (!card && !loanish) continue;
    const exp = acct(line.accountId)!;
    const liab = card ? acct(card.ledgerAccountId) : accounts.find((a) => a.subtype === "LOAN") ?? accounts.find((a) => a.type === "LIABILITY" && /loan/i.test(a.name));
    const amt = -t.amountCents;
    out.push({
      key: `pay-as-expense:${t.id}`, category: card?.accountType === "CREDIT_CARD" ? "CARD_PAYMENT_DOUBLE_COUNTED" : "LOAN_PAYMENT_AS_EXPENSE",
      title: card?.accountType === "CREDIT_CARD" ? "Credit card payment booked as an expense" : "Loan payment booked as an expense",
      found: `${ymdOf(t.date)} “${t.description}” (${usd(amt)}) from ${t.account.name} was posted to ${exp.code} ${exp.name}.`,
      why: card?.accountType === "CREDIT_CARD" ? "The purchases on the card were already expensed when the card charges were categorized. Expensing the payment counts them twice." : "Loan principal is a reduction of the loan liability, not an expense. Only the interest portion is an expense.",
      correction: liab ? `Reclassify ${usd(amt)} from ${exp.code} ${exp.name} to ${liab.code} ${liab.name}${loanish ? " (then move the interest portion back to interest expense from the loan statement)" : ""}.` : "Reclassify the payment to the liability account it paid (add the account in Banking & Reconciliation first).",
      impact: `Expenses and net income are ${card ? "overstated" : "overstated"} by ${usd(amt)} for ${monthLabel(y, m)}; the ${card ? "card" : "loan"} liability is overstated by ${usd(amt)} on the Balance Sheet.`,
      accounts: [...ref(exp), ...ref(liab)], transactions: [{ id: t.id, date: ymdOf(t.date), amountCents: t.amountCents, description: t.description }], documents: [],
      entry: liab ? { date: ymdOf(t.date), memo: `Reclassify ${card ? "card" : "loan"} payment ${ymdOf(t.date)} from expense to liability`, lines: [{ accountId: liab.id, accountCode: liab.code, accountName: liab.name, debitCents: amt, creditCents: 0, description: t.description.slice(0, 120) }, { accountId: exp.id, accountCode: exp.code, accountName: exp.name, debitCents: 0, creditCents: amt, description: "Reclassification" }] } : null,
    });
  }

  // Owner withdrawals posted as expenses, judged by the tax classification.
  const cls = tp.classification as TaxClassification | null;
  const equityFor = cls === "FORM_1120S" ? accounts.find((a) => a.type === "EQUITY" && /distribution/i.test(a.name)) : cls === "FORM_1065" ? accounts.find((a) => a.type === "EQUITY" && /partner/i.test(a.name)) : accounts.find((a) => a.subtype === "OWNER_DRAW");
  const word = cls === "FORM_1120S" ? "shareholder distribution" : cls === "FORM_1065" ? "partner draw" : "owner draw";
  for (const t of posted) {
    if (t.amountCents >= 0 || !DRAW_WORDS.test(normDesc(t.description))) continue;
    const line = expenseLine(t);
    if (!line) continue;
    const exp = acct(line.accountId)!;
    const amt = -t.amountCents;
    out.push({
      key: `draw-as-expense:${t.id}`, category: cls === "FORM_1120S" ? "SHAREHOLDER_DISTRIBUTION" : cls === "FORM_1065" ? "PARTNER_DRAW" : "OWNER_DRAW",
      title: `Possible ${word} recorded as an expense`,
      found: `${ymdOf(t.date)} “${t.description}” (${usd(amt)}) was posted to ${exp.code} ${exp.name}.`,
      why: cls ? CLASSIFICATION_RULES[cls] : "Money the owner takes out of the business is equity, not an expense.",
      correction: equityFor ? `If it was a personal withdrawal, reclassify ${usd(amt)} to ${equityFor.code} ${equityFor.name}.` : `If it was a personal withdrawal, reclassify ${usd(amt)} to a ${word}s equity account (add one to the chart of accounts first).`,
      impact: `Expenses overstated and net income understated by ${usd(amt)}; equity ${word}s understated by the same amount.`,
      accounts: [...ref(exp), ...ref(equityFor)], transactions: [{ id: t.id, date: ymdOf(t.date), amountCents: t.amountCents, description: t.description }], documents: [],
      entry: equityFor ? { date: ymdOf(t.date), memo: `Reclassify ${word} ${ymdOf(t.date)}`, lines: [{ accountId: equityFor.id, accountCode: equityFor.code, accountName: equityFor.name, debitCents: amt, creditCents: 0, description: t.description.slice(0, 120) }, { accountId: exp.id, accountCode: exp.code, accountName: exp.name, debitCents: 0, creditCents: amt, description: "Reclassification" }] } : null,
    });
  }

  // S corporation reasonable compensation; partner capital accounts.
  const profile = await prisma.bookkeepingProfile.findUnique({ where: { clientId }, select: { payroll: true } });
  if (cls === "FORM_1120S" && !profile?.payroll) {
    const dist = await prisma.journalLine.aggregate({ where: { entry: { clientId, date: { gte: toDate(`${y}-01-01`), lte: to } }, account: { type: "EQUITY", OR: [{ subtype: "OWNER_DRAW" }, { name: { contains: "istribution", mode: "insensitive" } }] } }, _sum: { debitCents: true } });
    const total = dist._sum.debitCents ?? 0;
    if (total > 0) out.push({ key: `scorp-comp:${y}`, category: "SCORP_REASONABLE_COMP", title: "S corporation distributions with no officer payroll", found: `${usd(total)} in owner withdrawals / distributions so far in ${y}, and this business doesn't run payroll.`, why: CLASSIFICATION_RULES.FORM_1120S, correction: "Review officer compensation with the owner; set up payroll for reasonable compensation if the owner works in the business.", impact: "No change to the statements until payroll is set up; a tax-compliance risk for the S corporation.", accounts: [], transactions: [], documents: [], entry: null });
  }
  if (cls === "FORM_1065" && !accounts.some((a) => a.type === "EQUITY" && /partner/i.test(a.name))) {
    out.push({ key: "partner-capital", category: "PARTNER_CAPITAL", title: "Partner capital accounts not set up", found: "The chart of accounts has no partner capital or partner draw accounts.", why: CLASSIFICATION_RULES.FORM_1065, correction: "Add a capital account and a draws account for each partner, and move owner equity balances to them.", impact: "Equity is presented as one owner balance instead of by partner.", accounts: accounts.filter((a) => a.type === "EQUITY" && a.subtype !== "RETAINED_EARNINGS").map((a) => ({ id: a.id, code: a.code, name: a.name })), transactions: [], documents: [], entry: null });
  }
  if (cls === "SCHEDULE_C" && accounts.some((a) => a.type === "EQUITY" && /distribution|partner/i.test(a.name))) {
    out.push({ key: "schc-equity", category: "CLASSIFICATION_INCONSISTENCY", title: "Equity accounts don't match a Schedule C business", found: "The chart has distribution or partner equity accounts, but the business is classified as Schedule C.", why: CLASSIFICATION_RULES.SCHEDULE_C, correction: "Use Owner's Capital / Contributions and Owner's Draws; move balances from the other equity accounts.", impact: "Equity presentation only.", accounts: accounts.filter((a) => a.type === "EQUITY" && /distribution|partner/i.test(a.name)).map((a) => ({ id: a.id, code: a.code, name: a.name })), transactions: [], documents: [], entry: null });
  }

  // Unreconciled accounts and possible duplicates.
  const recs = await prisma.accountReconciliation.findMany({ where: { clientId, year: y, month: m, status: "EXCEPTION" }, include: { bookkeepingAccount: { include: { ledgerAccount: true } } } });
  for (const r of recs) {
    out.push({ key: `unreconciled:${r.bookkeepingAccountId}:${y}-${pad(m)}`, category: "UNRECONCILED", title: `${registryLabel(r.bookkeepingAccount)} doesn't reconcile for ${monthLabel(y, m)}`, found: r.exceptions.join(" ") || "The statement and the imported activity don't agree.", why: "An account that doesn't reconcile means a transaction is missing, duplicated or recorded in the wrong period, so the Balance Sheet cash or card balance may be wrong.", correction: "Compare the statement line by line with the imported transactions; import or add what's missing and exclude duplicates.", impact: r.differenceCents ? `${usd(Math.abs(r.differenceCents))} unexplained difference in the account balance.` : "Account balance unverified.", accounts: ref(r.bookkeepingAccount.ledgerAccount ?? undefined), transactions: [], documents: r.statementDocumentId ? [{ id: r.statementDocumentId, title: "Statement" }] : [], entry: null });
  }
  const dupes = await prisma.bankTransaction.findMany({ where: { clientId, flag: "POSSIBLE_DUPLICATE", status: { not: "EXCLUDED" }, date: { gte: from, lte: to } }, take: 20 });
  if (dupes.length) out.push({ key: `dupes:${y}-${pad(m)}:${dupes.length}`, category: "DUPLICATE", title: `${dupes.length} possible duplicate transaction${dupes.length === 1 ? "" : "s"}`, found: dupes.slice(0, 5).map((d) => `${ymdOf(d.date)} ${usd(d.amountCents)} “${d.description}”`).join("; "), why: "The same transaction may have come in from both the bank feed and a statement import.", correction: "Exclude the duplicate row (keep one) before posting.", impact: `Up to ${usd(dupes.reduce((n, d) => n + Math.abs(d.amountCents), 0))} could be counted twice.`, accounts: [], transactions: dupes.map((d) => ({ id: d.id, date: ymdOf(d.date), amountCents: d.amountCents, description: d.description })), documents: [], entry: null });
  return out;
}

/** Classification consistency: the recorded entity type implies a different (or missing) classification. */
async function classificationRecommendation(clientId: string) {
  const tp = await taxProfile(clientId);
  const implied = classificationForEntity(tp.entityType);
  if (!implied || implied === tp.recorded) return null;
  return {
    key: `classification:${tp.recorded ?? "none"}->${implied}`,
    current: tp.recorded, recommended: implied,
    found: tp.recorded ? `The business is classified as ${TAX_CLASSIFICATIONS[tp.recorded].label}, but its recorded entity type is ${tp.entityType}.` : `No tax classification is set; the recorded entity type is ${tp.entityType}.`,
    why: "Coetha applies different equity and compensation rules for each classification (owner draws, shareholder distributions, partner draws, guaranteed payments, payroll).",
    correction: `Set the classification to ${TAX_CLASSIFICATIONS[implied].label} if that is how the business files.`,
    impact: "No change to the numbers; equity and compensation are reviewed under the right rules.",
  };
}

/** The month's waiting rows that would need the client's help: large purchases, deposits and transfers not explained by the books. */
async function monthTriggers(clientId: string, from: Date, to: Date) {
  const rows = await prisma.bankTransaction.findMany({ where: { clientId, status: "UNREVIEWED", date: { gte: from, lte: to } }, include: { account: true } });
  const own = new Set(rows.map((r) => r.accountId));
  const isPair = (r: (typeof rows)[number]) => rows.some((o) => o.id !== r.id && o.accountId !== r.accountId && own.has(o.accountId) && o.amountCents === -r.amountCents && Math.abs(o.date.getTime() - r.date.getTime()) <= 5 * 86_400_000);
  const cards = await cardRefs(clientId);
  return {
    big: rows.filter((r) => r.amountCents <= -50_000 && !isPair(r) && !cardPaymentTarget(r.description, r.amountCents, cards) && !TRANSFER_WORDS.test(normDesc(r.description))),
    deposits: rows.filter((r) => r.amountCents >= 50_000 && r.account.subtype === "BANK" && !isPair(r) && !PROCESSORS.test(normDesc(r.description))),
    transfers: rows.filter((r) => r.amountCents < 0 && TRANSFER_WORDS.test(normDesc(r.description)) && !isPair(r)),
  };
}

/**
 * Closes Coetha's own requests for a month once the records answer them, so a month is never
 * shown waiting on something already on file: the payroll report (or merchant statement) is on
 * file → received; none of the purchases, deposits or transfers a request asked about is still
 * waiting (each was posted from the records) → no longer needed. Only Coetha's keyed requests,
 * still a draft or still open; each closing is audited with its reason. Requests staff wrote,
 * and anything the client already answered, are left as they are.
 */
export async function closeSatisfiedRequests(clientId: string, year: number, month: number) {
  const ym = `${year}-${pad(month)}`;
  const from = toDate(`${ym}-01`), to = toDate(monthEnd(year, month));
  const keys = ["payroll", "merchant", "receipts", "deposits", "transfers"].map((k) => `${k}:${ym}`);
  const open = await prisma.documentRequest.findMany({ where: { clientId, source: "COETHA", draftKey: { in: keys }, status: { in: ["DRAFT", "OPEN"] } }, select: { id: true, draftKey: true, title: true, status: true } });
  if (!open.length) return [] as { id: string; title: string; outcome: string; reason: string }[];
  const onFile = (docType: string) => prisma.document.count({ where: { clientId, deletedAt: null, docType, OR: [{ year, month }, { periodStart: { lte: to }, periodEnd: { gte: from } }] } });
  const t = await monthTriggers(clientId, from, to);
  const closed: { id: string; title: string; outcome: string; reason: string }[] = [];
  for (const r of open) {
    const kind = r.draftKey!.split(":")[0];
    let outcome: "ACCEPTED" | "CANCELLED" | null = null, reason = "";
    if (kind === "payroll" && (await (await import("./payroll-evidence")).payrollReportOnFile(clientId, ym))) { outcome = "ACCEPTED"; reason = `The ${ym} payroll report is on file.`; }
    else if (kind === "merchant" && (await onFile("MERCHANT_STATEMENT"))) { outcome = "ACCEPTED"; reason = `The ${ym} merchant statement is on file.`; }
    else if (kind === "receipts" && !t.big.length) { outcome = "CANCELLED"; reason = "None of the purchases it asked about is still waiting: each was posted from the records."; }
    else if (kind === "deposits" && !t.deposits.length) { outcome = "CANCELLED"; reason = "None of the deposits it asked about is still waiting: each was posted from the records."; }
    else if (kind === "transfers" && !t.transfers.length) { outcome = "CANCELLED"; reason = "None of the transfers it asked about is still waiting: each was posted from the records."; }
    if (!outcome) continue;
    const done = await prisma.documentRequest.updateMany({ where: { id: r.id, status: { in: ["DRAFT", "OPEN"] } }, data: { status: outcome } });
    if (!done.count) continue;
    await audit(prisma, { actorId: null, action: "coetha.request_closed_from_records", entityType: "DocumentRequest", entityId: r.id, clientId, details: { month: ym, title: r.title, was: r.status, outcome, reason } });
    closed.push({ id: r.id, title: r.title, outcome, reason });
  }
  return closed;
}

/**
 * Coetha's monthly monitor for ONE business. Safe to run repeatedly (everything is keyed):
 * 1. prepares every account's reconciliation;
 * 2. retrieves statements where an adapter can, otherwise drafts a targeted request;
 * 3. drafts targeted requests for missing payroll reports, unsupported large expenses,
 *    unexplained deposits, unidentified transfers, merchant statements, loan agreements and
 *    prior records; sends them only if Tabitha's auto-send setting is on;
 * 4. records recommendations (with full rationale) and classification suggestions for Tabitha.
 */
export async function runWorkflowMonitor(actor: Actor | null, clientId: string, year: number, month: number, opts: { today?: string } = {}) {
  if (actor) await assertLedger(actor, clientId);
  // "Client prefers no Coetha": no monitor, drafts, requests or recommendations for this client.
  await assertCoethaAllowed(clientId);
  const today = opts.today ?? todayCentral();
  const ended = today > monthEnd(year, month);
  const ml = monthLabel(year, month);
  const ym = `${year}-${pad(month)}`;
  const drafted: string[] = [];
  const draft = async (input: Parameters<typeof createClientRequest>[2]) => {
    const r = await createClientRequest(null, clientId, input, { send: false, source: "COETHA" });
    if (r.created && r.request) drafted.push(r.request.id);
  };
  let officeTasks = 0;
  const accounts = await prisma.bookkeepingAccount.findMany({ where: { clientId, active: true, parentAccountId: null, monitored: true } });
  // 1–2. Reconciliations and statements.
  for (const a of accounts) {
    const rec = await prepareReconciliation(clientId, a.id, year, month, { today });
    if (!rec || !ended || rec.statementStatus !== "MISSING" || rec.endingBalanceCents != null) continue;
    const w = statementWindow(year, month, a.statementDay);
    // A statement already filed for this account and month is never downloaded (or paid for) again.
    const onFile = await prisma.document.count({ where: { clientId, deletedAt: null, bookkeepingAccountId: a.id, docType: { in: ["BANK_STATEMENT", "CARD_STATEMENT"] }, year, month } });
    if (onFile) continue;
    const feed = a.ledgerAccountId ? await prisma.bankConnectionAccount.findFirst({ where: { ledgerAccountId: a.ledgerAccountId, connection: { clientId, status: "ACTIVE" } }, select: { connectionId: true, providerAccountId: true } }) : null;
    const got = feed ? await activeStatementSource().fetchMonthly({ connectionId: feed.connectionId, providerAccountId: feed.providerAccountId, year, month }) : { available: false as const, reason: "Not connected" };
    if (got.available) {
      const stored = await storeDocumentFile(got.pdf, `statement-${ym}.pdf`, { system: "statement-retrieval" }, clientId).catch(() => null);
      if (stored) {
        const isCard = a.accountType !== "CHECKING" && a.accountType !== "SAVINGS";
        await prisma.$transaction(async (tx) => {
          const file = await tx.storedFile.create({ data: stored.fileData });
          await tx.document.create({ data: { clientId, category: "BOOKKEEPING", title: `${registryLabel(a)} statement — ${ml}`, year, month, visibility: "STAFF_ONLY", fileId: file.id, scanStatus: stored.scan, ...stored.scanMeta, docType: isCard ? "CARD_STATEMENT" : "BANK_STATEMENT", bookkeepingAccountId: a.id, periodStart: toDate(w.start), periodEnd: toDate(w.end), reportPeriodType: "MONTH", retainUntil: await retentionDate("BOOKKEEPING") } });
        });
        if (got.endingBalanceCents != null) await prisma.accountReconciliation.update({ where: { id: rec.id }, data: { endingBalanceCents: got.endingBalanceCents, balanceSource: "PLAID_STATEMENT" } });
        await audit(prisma, { actorId: null, action: "coetha.statement_retrieved", entityType: "BookkeepingAccount", entityId: a.id, clientId, details: { month: ym, source: activeStatementSource().name } });
        await prepareReconciliation(clientId, a.id, year, month, { today });
        continue;
      }
    }
    // Why the bank's statement couldn't be retrieved, for the owner's report (once a day per account and month).
    if (feed && !got.available) {
      const seen = await prisma.auditLog.count({ where: { action: "coetha.statement_unavailable", entityId: a.id, createdAt: { gt: new Date(Date.now() - 20 * 3600_000) }, details: { path: ["month"], equals: ym } } });
      if (!seen) await audit(prisma, { actorId: null, action: "coetha.statement_unavailable", entityType: "BookkeepingAccount", entityId: a.id, clientId, details: { month: ym, reason: got.reason.slice(0, 300), source: activeStatementSource().name } });
    }
    // Our office retrieves statements itself (authorized access): never a client request, an internal task.
    const isCard = a.accountType !== "CHECKING" && a.accountType !== "SAVINGS";
    if (await officeStatementTask(clientId, `Retrieve ${isCard ? "credit card" : "bank"} statement — ${registryLabel(a)} — ${ml}`, `Needed to reconcile ${registryLabel(a)} for ${ml}: ${feed ? "the bank feed has the transactions, but not the statement's ending balance" : "this account isn't connected, so the statement is the only record"}. File it for the account and month (Banking & Reconciliation → upload statement).`)) officeTasks++;
  }
  if (ended) {
    await closeSatisfiedRequests(clientId, year, month);
    const from = toDate(`${ym}-01`), to = toDate(monthEnd(year, month));
    const profile = await prisma.bookkeepingProfile.findUnique({ where: { clientId } });
    // Payroll reports.
    if (profile?.payroll) {
      const { payrollReportOnFile } = await import("./payroll-evidence");
      if (!(await payrollReportOnFile(clientId, ym))) await draft({ kind: "MONTHLY", docType: "PAYROLL_REPORT", start: `${ym}-01`, end: monthEnd(year, month), draftKey: `payroll:${ym}`, title: `Payroll reports${profile.payrollProvider ? ` (${profile.payrollProvider})` : ""} — ${ml}`, reason: `Needed to record ${ml} payroll: the payroll register and tax liability reports for each pay date.` });
    }
    const { big, deposits, transfers } = await monthTriggers(clientId, from, to);
    const list = (xs: typeof big) => xs.slice(0, 10).map((x) => `${ymdOf(x.date)} ${usd(x.amountCents)} “${x.description}” (${x.account.name})`).join("; ");
    if (big.length) await draft({ kind: "SUPPORTING", docType: "RECEIPTS", routingHints: { evidence: big.map((d) => d.description).join(" ") }, start: `${ym}-01`, end: monthEnd(year, month), draftKey: `receipts:${ym}`, title: `Receipts for ${big.length} purchase${big.length === 1 ? "" : "s"} — ${ml}`, reason: `We need a receipt or invoice for these to categorize them correctly: ${list(big)}.` });
    if (deposits.length) await draft({ kind: "SUPPORTING", docType: "BK_OTHER", routingHints: { topic: "DEPOSITS", amountCents: deposits.reduce((n, d) => n + d.amountCents, 0), evidence: deposits.map((d) => d.description).join(" ") }, start: `${ym}-01`, end: monthEnd(year, month), draftKey: `deposits:${ym}`, title: `Explain ${deposits.length} deposit${deposits.length === 1 ? "" : "s"} — ${ml}`, reason: `Please tell us what these deposits were (sale, loan, owner money, refund…) and send any supporting document: ${list(deposits)}.` });
    if (transfers.length) await draft({ kind: "SUPPORTING", docType: "BK_OTHER", routingHints: { topic: "TRANSFERS", evidence: transfers.map((d) => d.description).join(" ") }, start: `${ym}-01`, end: monthEnd(year, month), draftKey: `transfers:${ym}`, title: `Identify ${transfers.length} transfer${transfers.length === 1 ? "" : "s"} — ${ml}`, reason: `These went to an account we don't have on file. Tell us where they went (another business account, a loan, the owner…): ${list(transfers)}.` });
    const proc = await prisma.bankTransaction.count({ where: { clientId, date: { gte: from, lte: to }, amountCents: { gt: 0 }, OR: ["STRIPE", "SQUARE", "PAYPAL", "SHOPIFY", "CLOVER", "TOAST"].map((w) => ({ description: { contains: w, mode: "insensitive" as const } })) } });
    if (proc) await draft({ kind: "SUPPORTING", docType: "MERCHANT_STATEMENT", start: `${ym}-01`, end: monthEnd(year, month), draftKey: `merchant:${ym}`, title: `Merchant processing statement — ${ml}`, reason: `${proc} card-processor payout${proc === 1 ? "" : "s"} arrived in ${ml}. The processor's monthly statement shows gross sales, fees and refunds, so sales are recorded at the full amount.` });
    for (const a of accounts.filter((x) => x.accountType === "LOAN" || x.accountType === "LINE_OF_CREDIT")) {
      const has = await prisma.document.count({ where: { clientId, deletedAt: null, bookkeepingAccountId: a.id, docType: "LOAN_AGREEMENT" } });
      if (!has) await draft({ kind: "SUPPORTING", docType: "LOAN_AGREEMENT", bookkeepingAccountId: a.id, draftKey: `loan:${a.id}`, title: `Loan agreement — ${registryLabel(a)}`, reason: "Needed to record the loan correctly: the original amount, interest rate and payment schedule (to split each payment into principal and interest)." });
    }
    // Prior records: months between the books' opening date and the first transaction of each account.
    const book = await prisma.ledgerBook.findUnique({ where: { clientId } });
    if (book?.openingDate) {
      for (const a of accounts.filter((x) => x.ledgerAccountId)) {
        const first = await prisma.bankTransaction.findFirst({ where: { accountId: a.ledgerAccountId! }, orderBy: { date: "asc" }, select: { date: true } });
        if (!first) continue;
        // Books open with balances AS OF the opening date: activity starts the next day.
        const start = ymdOf(new Date(book.openingDate.getTime() + 86_400_000));
        const firstMonth = ymdOf(first.date).slice(0, 7);
        if (firstMonth <= start.slice(0, 7)) continue;
        const endPrev = ymdOf(new Date(toDate(`${firstMonth}-01`).getTime() - 86_400_000));
        const isCard = a.accountType !== "CHECKING" && a.accountType !== "SAVINGS";
        const range = rangeText({ periodStart: toDate(start), periodEnd: toDate(endPrev) });
        if (await officeStatementTask(clientId, `Retrieve prior ${isCard ? "credit card" : "bank"} statements — ${registryLabel(a)} — ${range}`, `The bank feed starts in ${MONTH_NAMES[Number(firstMonth.slice(5)) - 1]} ${firstMonth.slice(0, 4)}, but the books open on ${start}. These statements fill the gap.`)) officeTasks++;
      }
    }
    // Year-end tax documents: drafted in January only, in their own section.
    const w = yearEndWindow(new Date(`${today}T18:00:00Z`));
    if (w.open && today.slice(5, 7) === "01") {
      const forms = ["NEC_1099", "K_1099", ...(profile?.payroll ? ["W2_W3"] : [])];
      for (const f of forms) {
        await draft({ kind: "YEAR_END", docType: f, taxYear: w.taxYear, draftKey: `ye:${w.taxYear}:${f}`, title: `${w.taxYear} ${YEAR_END_FORMS[f as keyof typeof YEAR_END_FORMS]}`, reason: `Needed for the ${w.taxYear} year-end tax filings.` });
      }
    }
  }
  // Auto-send only when Tabitha turned it on.
  let sent = 0;
  // Routine requests go out automatically (Tabitha's setting, on by default); the rest wait for her.
  if (drafted.length && (await coethaAutoSendOn())) {
    const routine = await prisma.documentRequest.findMany({ where: { id: { in: drafted }, status: "DRAFT", routing: "ROUTINE" }, select: { id: true } });
    for (const r of routine) {
      try { await sendClientRequest(null, clientId, r.id, { today }); sent++; } catch { /* not due or already received: stays a draft */ }
    }
  }
  // Requests answered since last time: Coetha notes the arrival and resumes the review.
  const arrived = await prisma.documentRequest.findMany({ where: { clientId, source: "COETHA", status: "SUBMITTED" }, select: { id: true } });
  for (const r of arrived) {
    const seen = await prisma.auditLog.count({ where: { entityType: "DocumentRequest", entityId: r.id, action: "coetha.request_received" } });
    if (!seen) await audit(prisma, { actorId: null, action: "coetha.request_received", entityType: "DocumentRequest", entityId: r.id, clientId });
  }
  // 4. Recommendations for Tabitha.
  const recs = await recordRecommendations(clientId, year, month);
  await audit(prisma, { actorId: actor?.id ?? null, action: "coetha.workflow_checked", entityType: "Client", entityId: clientId, clientId, details: { month: ym, drafted: drafted.length, sent, recommendations: recs, officeTasks } });
  return { drafted: drafted.length, sent, recommendations: recs, officeTasks };
}

/**
 * A statement our office still has to retrieve: an internal task for the assigned staff member (or
 * Tabitha), one per title, never repeated, never visible to the client. Returns true when created.
 */
async function officeStatementTask(clientId: string, title: string, details: string) {
  if (await prisma.task.count({ where: { clientId, title } })) return false;
  const client = await prisma.client.findUnique({ where: { id: clientId }, select: { assignedToId: true } });
  const owner = await prisma.ownerAccess.findFirst({ where: { isPrimary: true, revokedAt: null }, select: { userId: true } });
  const assignee = client?.assignedToId ?? owner?.userId ?? (await prisma.user.findFirst({ where: { role: "ADMIN", active: true }, select: { id: true } }))?.id;
  if (!assignee) return false;
  const task = await prisma.task.create({ data: { title, details, clientId, assigneeId: assignee, createdById: assignee, dueAt: new Date() } });
  await audit(prisma, { actorId: null, action: "coetha.office_statement_task", entityType: "Task", entityId: task.id, clientId, details: { title } });
  return true;
}

/** Writes new recommendations as proposals (kind RECOMMENDATION / CLASSIFICATION). Never repeats one already decided. */
async function recordRecommendations(clientId: string, y: number, m: number) {
  if (!(await prisma.ledgerBook.count({ where: { clientId } }))) return 0;
  const recs = await buildRecommendations(clientId, y, m);
  const cls = await classificationRecommendation(clientId);
  const items: { kind: string; key: string; payload: Prisma.InputJsonValue; reason: string; bankTransactionId?: string | null }[] = [
    ...recs.map((r) => ({ kind: "RECOMMENDATION", key: r.key, payload: r as unknown as Prisma.InputJsonValue, reason: r.why.slice(0, 600), bankTransactionId: r.transactions.length === 1 ? r.transactions[0].id : null })),
    ...(cls ? [{ kind: "CLASSIFICATION", key: cls.key, payload: cls as unknown as Prisma.InputJsonValue, reason: cls.why }] : []),
  ];
  const fresh = [];
  for (const it of items) {
    const exists = await prisma.coethaProposal.count({ where: { clientId, kind: it.kind, status: { in: ["PROPOSED", "APPROVED", "REJECTED"] }, payload: { path: ["key"], equals: it.key } } });
    if (!exists) fresh.push(it);
  }
  if (!fresh.length) return 0;
  const hash = createHash("sha256").update(JSON.stringify(fresh.map((f) => f.key))).digest("hex");
  const run = await prisma.coethaRun.create({ data: { clientId, trigger: "MONITOR", model: "rules", status: "OK", finishedAt: new Date(), inputHash: hash, proposals: fresh.length } });
  await prisma.coethaProposal.createMany({ data: fresh.map((f) => ({ clientId, runId: run.id, kind: f.kind, payload: f.payload, reason: f.reason, model: "rules", inputHash: hash, bankTransactionId: f.bankTransactionId ?? null })) });
  return fresh.length;
}

/**
 * Hourly cron: every business the office keeps books for, its current work month once a day, AND
 * the earlier months of that year that aren't reconciled yet (oldest first), so statements are
 * retrieved and questions drafted for the whole year, not only the latest month. Each business and
 * month is checked at most once a day; everything the monitor does is keyed, so nothing repeats.
 */
export async function runDailyWorkflowMonitor(now = new Date(), opts: { budgetMs?: number; perClient?: number } = {}) {
  const started = Date.now();
  const budget = opts.budgetMs ?? 20_000;
  const optedOut = await optedOutClientIds();
  const ids = (await officeBookClientIds()).filter((id) => !optedOut.has(id));
  let ran = 0, failed = 0;
  const dayAgo = new Date(now.getTime() - 20 * 3600_000);
  for (const clientId of ids) {
    if (Date.now() - started > budget || ran + failed >= 25) break;
    const p = await prisma.bookkeepingProfile.findUnique({ where: { clientId }, select: { frequency: true } });
    const work = workMonth(p?.frequency ?? "MONTHLY", now);
    const book = await prisma.ledgerBook.findUnique({ where: { clientId }, select: { openingDate: true } });
    const firstMonth = book?.openingDate && ymdOf(book.openingDate).slice(0, 4) === String(work.year) ? Number(ymdOf(book.openingDate).slice(5, 7)) : 1;
    const months: { year: number; month: number }[] = [work];
    for (let m = firstMonth; m < work.month; m++) months.push({ year: work.year, month: m });
    const accounts = await prisma.bookkeepingAccount.findMany({ where: { clientId, active: true, parentAccountId: null, monitored: true }, select: { id: true } });
    let done = 0;
    for (const mo of months) {
      if (done >= (opts.perClient ?? 4) || Date.now() - started > budget) break;
      const ym = `${mo.year}-${pad(mo.month)}`;
      // Earlier months: only while some account isn't reconciled for it.
      if (mo !== work) {
        const approved = await prisma.accountReconciliation.count({ where: { clientId, year: mo.year, month: mo.month, status: "APPROVED", bookkeepingAccountId: { in: accounts.map((a) => a.id) } } });
        if (accounts.length && approved >= accounts.length) continue;
      }
      const recent = await prisma.auditLog.count({ where: { clientId, action: "coetha.workflow_checked", createdAt: { gt: dayAgo }, details: { path: ["month"], equals: ym } } });
      if (recent) continue;
      try { await runWorkflowMonitor(null, clientId, mo.year, mo.month); ran++; } catch { failed++; }
      done++;
    }
  }
  return { ran, failed };
}

/** What Coetha is working on right now, for the Overview and the management screen. */
export async function coethaCurrentWork(clientId: string) {
  const [proposals, drafts, outstanding, recsWaiting, lastCheck, lastRun] = await Promise.all([
    prisma.coethaProposal.groupBy({ by: ["kind"], where: { clientId, status: "PROPOSED" }, _count: true }),
    prisma.documentRequest.count({ where: { clientId, status: "DRAFT" } }),
    prisma.documentRequest.count({ where: { clientId, status: "OPEN", kind: { not: "YEAR_END" } } }),
    prisma.accountReconciliation.count({ where: { clientId, status: "READY" } }),
    prisma.auditLog.findFirst({ where: { clientId, action: "coetha.workflow_checked" }, orderBy: { createdAt: "desc" }, select: { createdAt: true } }),
    prisma.coethaRun.findFirst({ where: { clientId }, orderBy: { startedAt: "desc" }, select: { startedAt: true, trigger: true, status: true } }),
  ]);
  const by = Object.fromEntries(proposals.map((p) => [p.kind, p._count])) as Record<string, number>;
  return { proposals: by, proposalTotal: proposals.reduce((n, p) => n + p._count, 0), drafts, outstanding, recsWaiting, lastCheck: lastCheck?.createdAt ?? null, lastRun };
}

export const LIGHT_CLASS: Record<Light, string> = { GREEN: "bg-emerald-600", RED: "bg-red-600", YELLOW: "bg-amber-400", GRAY: "bg-slate-300" };

/**
 * Tabitha marks months whose books were finished before Client Connect (outside the app) as
 * complete, so their progress shows Complete. Owner / Admin approvers only; audited per month.
 * Months from `from` through `through` (YYYY-MM, same year or across years).
 */
export async function markMonthsCompletePrior(actor: Actor, clientId: string, from: string, through: string) {
  const { canApproveCoethaWork } = await import("@/lib/auth/permissions");
  if (!(await canApproveCoethaWork(actor))) throw new ValidationError("Only Tabitha can mark months complete.");
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(from) || !/^\d{4}-(0[1-9]|1[0-2])$/.test(through) || from > through) throw new ValidationError("Choose the first and last month.");
  const done: string[] = [];
  let [y, m] = from.split("-").map(Number);
  for (let guard = 0; guard < 60; guard++) {
    const ym = `${y}-${pad(m)}`;
    if (ym > through) break;
    await prisma.bookkeepingPeriod.upsert({
      where: { clientId_year_month: { clientId, year: y, month: m } },
      create: { clientId, year: y, month: m, status: "COMPLETE", staffNote: "Completed before Client Connect", updatedById: actor.id },
      update: { status: "COMPLETE", staffNote: "Completed before Client Connect", updatedById: actor.id },
    });
    await audit(prisma, { actorId: actor.id, action: "bookkeeping.month_marked_complete", entityType: "Client", entityId: clientId, clientId, details: { month: ym, reason: "completed before Client Connect" } });
    done.push(ym);
    m++; if (m > 12) { m = 1; y++; }
  }
  return done;
}
