import "server-only";
import { prisma } from "@/lib/prisma";
import { audit } from "@/lib/audit";
import type { Actor } from "@/lib/auth/actor";
import { ForbiddenError } from "@/lib/auth/actor";
import { exportBalanceAt, parseExportCsv, parseExportLines, type ExportParse } from "@/lib/bank-export";
import { pdfLines, parseStatementLines } from "@/lib/statement-pdf";
import { ValidationError } from "./clients";
import { readDocumentBytes } from "./documents";
import { toDate, usd, ymdOf } from "./ledger";

/**
 * Bank records, for banks that won't supply a statement (a closed period, an older month, a bank
 * that only offers "download transactions"). Coetha works from what the bank itself reports:
 *   - the authenticated Plaid connection the client authorized (the bank, the account, its feed);
 *   - the bank-reported balance Plaid returns on every retrieval, kept once per day;
 *   - the bank's transaction-history export (a BANK_ACTIVITY_EXPORT document: supporting bank
 *     documentation, never treated as or turned into a statement), with its running balance;
 *   - a later statement's beginning balance (January's beginning balance is December 31's).
 * From these she proves what can be proved (ownership, completeness, a month-end balance), says
 * exactly what is not proved, and never fabricates a statement or a balance. A month is labelled
 * reconciled only to a balance the bank itself reported for that month-end; the books must agree
 * with it to the cent (the same ledger check as a statement). The December 31 balance becomes the
 * opening balance only on Tabitha's one-time approval.
 */

export const EXPORT_DOC_TYPE = "BANK_ACTIVITY_EXPORT";
const day = 86_400_000;
const shift = (ymd: string, n: number) => ymdOf(new Date(toDate(ymd).getTime() + n * day));
const centralDay = (d: Date) => d.toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
const LIABILITY = ["CREDIT_CARD", "LINE_OF_CREDIT", "LOAN"];

type Registry = { id: string; clientId: string; institution: string; nickname: string | null; last4: string | null; accountType: string; ledgerAccountId: string | null; ownershipStatus: string; ownershipNote: string | null };
const labelOf = (a: Registry) => `${a.nickname || a.institution}${a.last4 ? ` ••${a.last4}` : ""}`;

// --- The authenticated feed ---------------------------------------------------------------------

/** The Plaid account that feeds this registry account: same last 4, same GL, on a live connection. */
export async function feedFor(a: Pick<Registry, "clientId" | "last4" | "ledgerAccountId">) {
  if (!a.last4) return null;
  const feeds = await prisma.bankConnectionAccount.findMany({ where: { mask: a.last4, connection: { clientId: a.clientId, status: { not: "DISCONNECTED" } } }, include: { connection: true }, orderBy: { balanceAsOf: { sort: "desc", nulls: "last" } } });
  return feeds.find((f) => f.ledgerAccountId && f.ledgerAccountId === a.ledgerAccountId) ?? null;
}

export type Check = { ok: boolean; text: string };

/**
 * Ownership without a statement: the client authorized a read-only connection to this bank, the
 * bank's own login returned this account (its last 4) and Plaid retrieves its activity into this
 * account's GL; and something from the bank, or Tabitha's own banking list, ties it to the
 * business by name. Each check is listed, met or not.
 */
export async function bankRecordsOwnership(a: Registry, ctx: { names: { own: string[] }; listed: boolean; nameDoc: { title: string; kind: "export" | "document" } | null }) {
  const { norm } = await import("./account-ownership");
  const f = await feedFor(a);
  const checks: Check[] = [];
  checks.push({ ok: !!f, text: f ? `Plaid connection to ${f.connection.institutionName ?? "the bank"} returns account ••${f.mask} (“${f.name}”), and its transactions are stored in this account's GL.` : `No live Plaid connection returns an account ending ••${a.last4 ?? "?"} into this account's GL.` });
  if (f) {
    checks.push({ ok: f.connection.environment === "PRODUCTION", text: f.connection.environment === "PRODUCTION" ? "The connection is to the real bank (production), not test data." : "The connection is Plaid test data (sandbox), not the real bank." });
    checks.push({ ok: !!f.connection.lastSuccessAt, text: f.connection.lastSuccessAt ? `The bank answered with the client's credentials (last successful retrieval ${centralDay(f.connection.lastSuccessAt)}).` : "The bank hasn't answered a retrieval yet." });
    checks.push({ ok: !!f.connection.authorizedByName?.trim(), text: f.connection.authorizedByName?.trim() ? `Read-only access was authorized by ${f.connection.authorizedByName} (${f.connection.authorizationMethod}) on ${centralDay(f.connection.createdAt)}.` : "No authorization is recorded for the connection." });
    const ci = norm(f.connection.institutionName ?? ""), ri = norm(a.institution);
    const sameBank = !!ci && !!ri && (ci.includes(ri) || ri.includes(ci));
    checks.push({ ok: sameBank, text: sameBank ? `The bank matches the registration (${a.institution}).` : `Registered as ${a.institution}, but the connection is to ${f.connection.institutionName ?? "an unnamed bank"}.` });
  }
  const plaidName = f ? ctx.names.own.find((n) => ` ${norm(f.name)} `.includes(` ${n} `)) : null;
  const nameOk = !!ctx.nameDoc || ctx.listed || !!plaidName;
  checks.push({
    ok: nameOk,
    text: ctx.nameDoc ? (ctx.nameDoc.kind === "export" ? `The bank's transaction export “${ctx.nameDoc.title}” prints the business's name and this account.` : `“${ctx.nameDoc.title}” on file prints ${a.institution}, ••${a.last4} and the business's name.`)
      : plaidName ? "The bank's own name for the account (from Plaid) includes the business's name."
      : ctx.listed ? "The account is on your banking list for this business."
      : `Nothing on file ties ••${a.last4 ?? "?"} to the business's name: the transaction export doesn't print the name, no other document on file prints ${a.institution}, ••${a.last4 ?? "?"} and the name together, Plaid's name for the account (“${f?.name ?? "—"}”) doesn't include it, and the account isn't on your banking list.`,
  });
  const nameBy = ctx.nameDoc ? `${ctx.nameDoc.kind === "export" ? "the bank's export " : ""}“${ctx.nameDoc.title.slice(0, 60)}” prints the business's name` : plaidName ? "the bank's name for the account includes the business's name" : "the account is on your banking list";
  const summary = f ? `client-authorized Plaid connection (${f.connection.authorizedByName}, ${centralDay(f.connection.createdAt)}) to ${f.connection.institutionName ?? a.institution} returns ••${f.mask} into this account's GL; ${nameBy}.` : "";
  return { ok: checks.every((c) => c.ok), checks, feed: f, summary };
}

// --- The bank's transaction export ----------------------------------------------------------------

/** Reads an export document (PDF text or CSV). */
export async function readExport(doc: { file: { mimeType: string | null; storageKey: string; encrypted: boolean } | null }): Promise<{ parse: ExportParse; lines: string[] } | null> {
  if (!doc.file) return null;
  const bytes = await readDocumentBytes(doc.file).catch(() => null);
  if (!bytes) return null;
  if (/csv|text\/plain/i.test(doc.file.mimeType ?? "")) {
    const { parseCsv } = await import("./ledger");
    const text = new TextDecoder().decode(bytes);
    return { parse: parseExportCsv(parseCsv(text)), lines: text.split(/\r?\n/).slice(0, 200) };
  }
  if (!/pdf/i.test(doc.file.mimeType ?? "")) return null;
  const lines = await pdfLines(bytes).catch(() => null);
  return lines?.length ? { parse: parseExportLines(lines), lines } : null;
}

export async function exportsFor(clientId: string, registryId: string) {
  const docs = await prisma.document.findMany({ where: { clientId, deletedAt: null, bookkeepingAccountId: registryId, docType: EXPORT_DOC_TYPE }, orderBy: { createdAt: "desc" }, take: 12, include: { file: true } });
  const out = [];
  for (const d of docs) {
    const r = await readExport(d).catch(() => null);
    if (r) out.push({ id: d.id, title: d.title, ...r });
  }
  return out;
}

type FeedRow = { id: string; date: Date; amountCents: number; description: string; providerId: string | null; status: string; flag: string | null };

/** Export rows against the feed's rows in the export's own date range: date within 3 days, same amount. */
export function crossCheck(parse: ExportParse, feed: FeedRow[]) {
  if (!parse.first || !parse.last) return { matched: 0, onlyInExport: [] as ExportParse["rows"], onlyInFeed: [] as FeedRow[] };
  const inRange = feed.filter((r) => { const d = ymdOf(r.date); return d >= parse.first! && d <= parse.last!; });
  const used = new Set<string>();
  const onlyInExport: ExportParse["rows"] = [];
  let matched = 0;
  for (const e of parse.rows) {
    if (e.amountCents == null) continue;
    const t = toDate(e.date).getTime();
    const amountFits = (c: number) => c === e.amountCents || (!e.signed && Math.abs(c) === Math.abs(e.amountCents!));
    const hit = inRange.filter((r) => !used.has(r.id) && amountFits(r.amountCents) && Math.abs(r.date.getTime() - t) <= 3 * day).sort((x, y) => Math.abs(x.date.getTime() - t) - Math.abs(y.date.getTime() - t))[0];
    if (hit) { used.add(hit.id); matched++; } else onlyInExport.push(e);
  }
  return { matched, onlyInExport, onlyInFeed: inRange.filter((r) => !used.has(r.id)) };
}

// --- Bank-reported balances -----------------------------------------------------------------------

async function feedRows(clientId: string, ledgerAccountId: string) {
  return prisma.bankTransaction.findMany({ where: { clientId, accountId: ledgerAccountId, status: { not: "EXCLUDED" } }, orderBy: [{ date: "asc" }, { id: "asc" }], select: { id: true, date: true, amountCents: true, description: true, providerId: true, status: true, flag: true } });
}

const sumBetween = (rows: FeedRow[], after: string, through: string) => rows.reduce((n, r) => { const d = ymdOf(r.date); return d > after && d <= through ? n + r.amountCents : n; }, 0);

/**
 * The balance at the end of a day, rolled back from the latest bank-reported balance through the
 * feed's rows after that day. Exact only if the feed holds every transaction since then; the
 * daily balances and the export say whether it does.
 */
function rollback(liability: boolean, anchorCents: number, anchorDay: string, rows: FeedRow[], ymd: string) {
  const s = sumBetween(rows, ymd, anchorDay);
  return liability ? anchorCents + s : anchorCents - s;
}

/**
 * A balance the bank itself reported for the end of a day, if there is one: the running balance in
 * a transaction export that reaches that day, or a daily Plaid balance taken within three days
 * after it that agrees, through the few rows in between, with the latest balance. Null when
 * nothing from the bank shows it.
 */
export async function bankReportedBalanceAt(a: Registry, ymd: string, ctx?: { rows?: FeedRow[]; exports?: Awaited<ReturnType<typeof exportsFor>> }) {
  if (!a.ledgerAccountId) return null;
  const liability = LIABILITY.includes(a.accountType);
  const exports = ctx?.exports ?? (await exportsFor(a.clientId, a.id));
  for (const x of exports) {
    const b = exportBalanceAt(x.parse, ymd);
    if (b) return { cents: liability ? Math.abs(b.cents) : b.cents, source: "BANK_EXPORT" as const, detail: `the bank's transaction export “${x.title}” shows a running balance of ${usd(b.cents)} after its last ${b.row.date} row`, documentId: x.id };
  }
  const f = await feedFor(a);
  if (!f || f.currentBalanceCents == null || !f.balanceAsOf) return null;
  const rows = ctx?.rows ?? (await feedRows(a.clientId, a.ledgerAccountId));
  const asOf = centralDay(f.balanceAsOf);
  if (ymd > asOf) return null;
  const derived = rollback(liability, f.currentBalanceCents, asOf, rows, ymd);
  if (ymd === asOf) return { cents: derived, source: "PLAID_BALANCE" as const, detail: `Plaid reported ${usd(f.currentBalanceCents)} on ${asOf}`, documentId: null };
  const snaps = await prisma.bankBalanceDaily.findMany({ where: { accountId: f.id, day: { gte: toDate(ymd), lte: toDate(shift(ymd, 3)) } }, orderBy: { day: "asc" } });
  for (const s of snaps) {
    const d = ymdOf(s.day);
    // The day's own rows may or may not be in that day's balance yet (it depends on the hour it was taken).
    for (const through of [d, shift(d, -1)]) {
      if (through < ymd) continue;
      const c = liability ? s.currentBalanceCents + sumBetween(rows, ymd, through) : s.currentBalanceCents - sumBetween(rows, ymd, through);
      if (c === derived) return { cents: derived, source: "PLAID_BALANCE" as const, detail: `Plaid reported ${usd(s.currentBalanceCents)} on ${d}, which agrees with the latest balance (${usd(f.currentBalanceCents)} on ${asOf}) through every transaction in between`, documentId: null };
    }
  }
  return null;
}

/** Each pair of consecutive daily balances against the rows between them (a missing row shows as a break). */
async function dailyConsistency(feedId: string, liability: boolean, rows: FeedRow[]) {
  const snaps = await prisma.bankBalanceDaily.findMany({ where: { accountId: feedId }, orderBy: { day: "asc" }, select: { day: true, currentBalanceCents: true } });
  const breaks: { from: string; to: string; differenceCents: number }[] = [];
  for (let i = 1; i < snaps.length; i++) {
    const a = ymdOf(snaps[i - 1].day), b = ymdOf(snaps[i].day);
    const change = snaps[i].currentBalanceCents - snaps[i - 1].currentBalanceCents;
    const options = [[a, b], [shift(a, -1), shift(b, -1)], [a, shift(b, -1)], [shift(a, -1), b]].map(([x, y]) => (liability ? -1 : 1) * sumBetween(rows, x, y));
    if (!options.includes(change)) breaks.push({ from: a, to: b, differenceCents: change - options[0] });
  }
  return { days: snaps.length, first: snaps[0] ? ymdOf(snaps[0].day) : null, last: snaps.length ? ymdOf(snaps[snaps.length - 1].day) : null, pairs: Math.max(0, snaps.length - 1), breaks };
}

// --- Evidence for one account -----------------------------------------------------------------------

async function januaryBeginning(a: Registry, year: number) {
  const doc = await prisma.document.findFirst({ where: { clientId: a.clientId, deletedAt: null, bookkeepingAccountId: a.id, docType: { in: ["BANK_STATEMENT", "CARD_STATEMENT"] }, year: year + 1, month: 1 }, orderBy: { createdAt: "desc" }, include: { file: true } });
  if (!doc?.file || !/pdf/i.test(doc.file.mimeType ?? "")) return null;
  const bytes = await readDocumentBytes(doc.file).catch(() => null);
  const lines = bytes ? await pdfLines(bytes).catch(() => null) : null;
  if (!lines?.length) return null;
  const p = parseStatementLines(lines, { liability: LIABILITY.includes(a.accountType) });
  if (p.summary.beginningCents == null) return null;
  const start = p.summary.periodStart;
  if (start && start !== `${year + 1}-01-01` && start > `${year + 1}-01-05`) return null;
  return { cents: p.summary.beginningCents, documentId: doc.id, title: doc.title };
}

export type Evidence = Awaited<ReturnType<typeof bankRecordsEvidence>>;

/**
 * Everything the bank records establish for one account and year-end, and what they don't:
 * ownership, the history's coverage and gaps, the bank-reported balances, the export against the
 * feed, the December 31 balance (derived, and confirmed where a bank-printed figure exists), each
 * month of the following year, and exactly what evidence, if any, is still necessary.
 */
export async function bankRecordsEvidence(clientId: string, registryId: string, year: number) {
  const a = await prisma.bookkeepingAccount.findFirstOrThrow({ where: { id: registryId, clientId } });
  const liability = LIABILITY.includes(a.accountType);
  const yearEnd = `${year}-12-31`;
  const f = await feedFor(a);
  const rows = a.ledgerAccountId ? await feedRows(clientId, a.ledgerAccountId) : [];
  const exports = await exportsFor(clientId, a.id);

  // Ownership, as the account stands now (the automatic check sets it).
  const ownership = { status: a.ownershipStatus, note: a.ownershipNote };

  // Coverage and gaps.
  const months = new Map<string, number>();
  for (const r of rows) months.set(ymdOf(r.date).slice(0, 7), (months.get(ymdOf(r.date).slice(0, 7)) ?? 0) + 1);
  const first = rows[0] ? ymdOf(rows[0].date) : null, last = rows.length ? ymdOf(rows[rows.length - 1].date) : null;
  const gapMonths: string[] = [];
  if (first && last) for (let d = new Date(`${first.slice(0, 7)}-01T00:00:00Z`); ymdOf(d).slice(0, 7) <= last.slice(0, 7); d = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1))) if (!months.get(ymdOf(d).slice(0, 7))) gapMonths.push(ymdOf(d).slice(0, 7));
  let longestGap = { days: 0, from: null as string | null, to: null as string | null };
  for (let i = 1; i < rows.length; i++) { const g = Math.round((rows[i].date.getTime() - rows[i - 1].date.getTime()) / day); if (g > longestGap.days) longestGap = { days: g, from: ymdOf(rows[i - 1].date), to: ymdOf(rows[i].date) }; }
  const flagged = rows.filter((r) => r.flag).length;
  const seen = new Map<string, number>();
  for (const r of rows) { const k = `${ymdOf(r.date)}|${r.amountCents}|${r.description.toLowerCase()}`; seen.set(k, (seen.get(k) ?? 0) + 1); }
  const sameDayRepeats = [...seen.values()].filter((n) => n > 1).reduce((n, c) => n + c - 1, 0);
  const ids = rows.map((r) => r.providerId).filter((x): x is string => !!x);
  const elsewhere = ids.length && a.ledgerAccountId ? await prisma.bankTransaction.count({ where: { clientId, providerId: { in: ids }, accountId: { not: a.ledgerAccountId }, status: { not: "EXCLUDED" } } }) : 0;

  // Bank-reported balances.
  const asOf = f?.balanceAsOf ? centralDay(f.balanceAsOf) : null;
  const bank = f && f.currentBalanceCents != null && asOf ? { cents: f.currentBalanceCents, asOf } : null;
  const daily = f ? await dailyConsistency(f.id, liability, rows) : null;
  const total = rows.reduce((n, r) => n + r.amountCents, 0);
  const fromZero = !!bank && (liability ? -total === bank.cents : total === bank.cents);

  // December 31.
  const derived = bank ? rollback(liability, bank.cents, bank.asOf, rows, yearEnd) : null;
  const after = rows.filter((r) => ymdOf(r.date) > yearEnd && (!bank || ymdOf(r.date) <= bank.asOf));
  const printed: { source: string; cents: number; agrees: boolean | null; documentId: string | null }[] = [];
  const { yearEndBalance } = await import("./coetha-year-end");
  const stmt = await yearEndBalance(a.id, year);
  if (stmt) printed.push({ source: `The December ${year} statement's ending balance`, cents: stmt.endingCents, agrees: derived == null ? null : derived === stmt.endingCents, documentId: stmt.documentId ?? null });
  const jan = await januaryBeginning(a, year);
  if (jan) printed.push({ source: `The January ${year + 1} statement's beginning balance (“${jan.title}”)`, cents: jan.cents, agrees: derived == null ? null : derived === jan.cents, documentId: jan.documentId });
  const exportChecks = exports.map((x) => {
    const at = exportBalanceAt(x.parse, yearEnd);
    const cc = crossCheck(x.parse, rows);
    if (at) printed.push({ source: `The bank's transaction export “${x.title}”: running balance after its last ${at.row.date} row`, cents: liability ? Math.abs(at.cents) : at.cents, agrees: derived == null ? null : derived === (liability ? Math.abs(at.cents) : at.cents), documentId: x.id });
    return {
      id: x.id, title: x.title, rows: x.parse.rows.length, first: x.parse.first, last: x.parse.last, range: x.parse.rangeStart ? `${x.parse.rangeStart} to ${x.parse.rangeEnd}` : null,
      runningBalance: x.parse.withBalance > 0, balanceHoldsTogether: x.parse.withBalance > 0 && x.parse.balanceBreaks === 0, reachesYearEnd: !!at,
      matched: cc.matched, onlyInExport: cc.onlyInExport.slice(0, 25), onlyInFeed: cc.onlyInFeed.slice(0, 25).map((r) => ({ date: ymdOf(r.date), amountCents: r.amountCents, description: r.description })),
      onlyInExportCount: cc.onlyInExport.length, onlyInFeedCount: cc.onlyInFeed.length,
    };
  });
  const confirmations = printed.filter((p) => p.agrees);
  const conflicts = printed.filter((p) => p.agrees === false);
  // The proposal: a figure the bank printed for that date when there is one (a statement first),
  // otherwise the figure derived from the bank-reported balance.
  const proposal = printed[0] ? { cents: printed[0].cents, source: printed[0].source } : derived != null ? { cents: derived, source: `Plaid's reported balance (${usd(bank!.cents)} on ${bank!.asOf}) less the ${after.length} transactions after December 31` } : null;
  const basis: "CONFIRMED" | "CONFLICT" | "COMPLETE_HISTORY" | "DERIVED" | "NONE" = !proposal ? "NONE" : conflicts.length ? "CONFLICT" : confirmations.length || (printed.length && derived == null) ? "CONFIRMED" : fromZero && !gapMonths.length ? "COMPLETE_HISTORY" : "DERIVED";

  // The following year's months.
  const today = centralDay(new Date());
  const recs = await prisma.accountReconciliation.findMany({ where: { bookkeepingAccountId: a.id, year: year + 1 }, select: { month: true, status: true, balanceSource: true, endingBalanceCents: true, statementDocumentId: true, exceptions: true } });
  const monthRows = [];
  const book0 = await prisma.ledgerBook.findUnique({ where: { clientId }, select: { openingDate: true } });
  const allRows = a.ledgerAccountId ? await prisma.bankTransaction.findMany({ where: { clientId, accountId: a.ledgerAccountId }, select: { date: true, status: true, journalEntryId: true, flag: true } }) : [];
  for (let m = 1; m <= 12; m++) {
    const end = ymdOf(new Date(Date.UTC(year + 1, m, 0)));
    if (end >= today) break;
    const r = recs.find((x) => x.month === m);
    // What the books actually hold for the month: rows with a journal entry, and rows still waiting.
    const ym = end.slice(0, 7);
    const inMonth = allRows.filter((x) => ymdOf(x.date).slice(0, 7) === ym && x.status !== "EXCLUDED");
    const posted = inMonth.filter((x) => x.status === "POSTED" && x.journalEntryId).length;
    const waitingRows = inMonth.length - posted;
    const waitingWhy = !waitingRows ? null
      : a.ownershipStatus !== "VERIFIED" ? "Coetha posts only a verified account's transactions, and this account isn't verified yet"
      : inMonth.some((x) => x.flag) ? "some are flagged (possible duplicates or changed by the bank) and wait for a decision"
      : !book0?.openingDate && ym < `${today.slice(0, 4)}-01` ? "they're before this year and wait for the opening balance"
      : "they wait for Coetha's next run, or their category isn't certain enough to post on her own (see Coetha's proposals)";
    const posting = { rows: inMonth.length, posted, waiting: waitingRows, text: !inMonth.length ? "No transactions in the feed." : waitingRows ? `${posted} of ${inMonth.length} transactions posted to the books; ${waitingRows} waiting: ${waitingWhy}.` : `All ${inMonth.length} transactions posted to the books.` };
    const reported = r?.status === "APPROVED" ? null : await bankReportedBalanceAt(a, end, { rows, exports });
    monthRows.push({
      month: `${year + 1}-${String(m).padStart(2, "0")}`, status: r?.status ?? "NOT_STARTED", posting,
      basis: r?.status === "APPROVED" ? (r.balanceSource === "BANK_RECORDS" ? "Reconciled to bank records (no statement)" : "Reconciled to the bank's statement") : null,
      bankReported: reported ? { cents: reported.cents, detail: reported.detail } : null,
      why: r?.status === "APPROVED" ? null : reported ? (r?.exceptions?.[0] ?? "A bank-reported balance exists for this month-end; Coetha reconciles it on her next run once the opening balance is posted and every transaction through the month is posted.") : `No statement, and nothing from the bank reports the ${end} balance (Plaid's daily balances ${daily?.first ? `start ${daily.first}` : "aren't recorded yet"}; no transaction export with a running balance reaches it). The month isn't marked reconciled.`,
    });
  }

  // Exactly what is still necessary.
  const remaining: string[] = [];
  if (a.ownershipStatus !== "VERIFIED") remaining.push(`Ownership: ${a.ownershipNote ?? "not verified yet"}`);
  if (!f) remaining.push(`No live Plaid connection feeds ••${a.last4}. Nothing can be derived from bank-reported balances until it is connected.`);
  if (conflicts.length && derived != null) {
    const x = exportChecks.find((e) => e.onlyInExportCount || e.onlyInFeedCount);
    remaining.push(`The bank's printed December 31 figure (${usd(conflicts[0].cents)}) differs from Plaid's balance rolled back through the feed (${usd(derived)}) by ${usd(conflicts[0].cents - derived)}: the feed after December 31 is missing or duplicating transactions${x ? ` (the export has ${x.onlyInExportCount} row(s) the feed doesn't, and the feed ${x.onlyInFeedCount} the export doesn't)` : ""}. The opening uses the bank's printed figure; the 2026 months reconcile once the feed's missing transactions are added.`);
  }
  if (basis === "DERIVED") {
    const why = [];
    if (!exports.length) why.push("no transaction export is filed under this account");
    for (const e of exportChecks) {
      if (!e.runningBalance) why.push(`“${e.title}” has no running-balance column`);
      else if (!e.balanceHoldsTogether) why.push(`“${e.title}”'s running balance couldn't be read consistently`);
      else if (!e.reachesYearEnd) why.push(`“${e.title}” ends ${e.last}, before December 31`);
    }
    remaining.push(`December 31: ${usd(derived!)} is derived from Plaid's reported balance and the ${after.length} transactions after it. Nothing the bank printed shows the December 31 figure (${why.join("; ") || "no bank-printed balance for that date"}). One of these confirms it: a transaction-history download from the bank whose running-balance column reaches December 31 (any range that includes the last days of December), or the January ${year + 1} statement (its beginning balance). Without it, your one-time approval accepts the derived figure, and the approval records that it was derived.`);
  }
  if (gapMonths.length) remaining.push(`No transactions at all in ${gapMonths.join(", ")}: if the account had activity then, the feed is missing it.`);
  if (daily?.breaks.length) remaining.push(`${daily.breaks.length} day(s) where Plaid's daily balance moved by a different amount than the transactions retrieved (first: ${daily.breaks[0].from} → ${daily.breaks[0].to}, ${usd(daily.breaks[0].differenceCents)}): the feed may be missing a transaction there.`);
  if (flagged) remaining.push(`${flagged} transaction(s) flagged (possible duplicates or changed by the bank) need a decision.`);
  if (elsewhere) remaining.push(`${elsewhere} of this account's transactions are also stored under another GL account.`);
  const unreconciled = monthRows.filter((m) => !m.basis && !m.bankReported);
  if (unreconciled.length) remaining.push(`To mark ${unreconciled.map((m) => m.month).join(", ")} reconciled, a balance the bank reports for each month-end is necessary: that month's statement, or a transaction-history download with a running balance through it. Until then the months stay open (not reconciled); their transactions still post once the account is verified.`);

  const book = book0;
  const openingEntries = await prisma.journalEntry.findMany({ where: { clientId, OR: [{ sourceKey: "opening" }, { source: "OPENING" }] }, select: { id: true, date: true, createdAt: true, lines: { select: { accountId: true, debitCents: true, creditCents: true } } } });
  const opening = await prisma.auditLog.findFirst({ where: { clientId, action: { in: ["ledger.opening_from_bank_records", "ledger.opening_from_year_end_statement"] } }, orderBy: { createdAt: "desc" }, select: { action: true, createdAt: true, details: true } });

  return {
    account: { id: a.id, label: labelOf(a), type: a.accountType, liability },
    ownership,
    feed: f ? { id: f.id, name: f.name, mask: f.mask, institution: f.connection.institutionName, environment: f.connection.environment, status: f.connection.status, authorizedBy: f.connection.authorizedByName, connectedOn: centralDay(f.connection.createdAt), lastSuccess: f.connection.lastSuccessAt ? centralDay(f.connection.lastSuccessAt) : null } : null,
    history: { rows: rows.length, first, last, months: Object.fromEntries(months), gapMonths, longestGap, flagged, sameDayRepeats, storedUnderAnotherGl: elsewhere, fromZero, totalCents: total },
    bank, daily, exports: exportChecks,
    yearEnd: { year, date: yearEnd, derivedCents: derived, rowsAfter: after.length, rowsAfterCents: after.reduce((n, r) => n + r.amountCents, 0), printed, proposal, basis },
    months: monthRows,
    remaining,
    opening: {
      posted: !!book?.openingDate || openingEntries.length > 0, date: book?.openingDate ? ymdOf(book.openingDate) : null, entries: openingEntries.length,
      thisAccountCents: openingEntries.flatMap((e) => e.lines).filter((l) => l.accountId === a.ledgerAccountId).reduce((n, l) => n + (l.debitCents ?? 0) - (l.creditCents ?? 0), 0) || null,
      how: opening ? { action: opening.action, at: opening.createdAt, details: opening.details } : null,
    },
  };
}

// --- Tabitha's one-time opening approval ------------------------------------------------------------

async function assertTabitha(actor: Actor) {
  const { isReportApprover } = await import("./bookkeeping-clients");
  if (!(await isReportApprover(actor))) throw new ForbiddenError("Only Tabitha approves an opening balance from bank records.");
}

const priorYear = () => Number(centralDay(new Date()).slice(0, 4)) - 1;

/** Businesses whose books have no opening balance yet, with each bank and card account's evidence. */
export async function openingQueue(actor: Actor, year = priorYear()) {
  await assertTabitha(actor);
  const { officeBookClientIds } = await import("./ledger");
  const ids = await officeBookClientIds();
  const books = await prisma.ledgerBook.findMany({ where: { clientId: { in: ids }, openingDate: null }, select: { clientId: true, client: { select: { displayName: true, businessName: true } } } });
  const out = [];
  for (const b of books) {
    const accts = await prisma.bookkeepingAccount.findMany({ where: { clientId: b.clientId, active: true, parentAccountId: null, ledgerAccountId: { not: null } }, orderBy: { createdAt: "asc" }, select: { id: true } });
    if (!accts.length) continue;
    const evidence = [];
    const { verifyAccount } = await import("./account-ownership");
    for (const a of accts) {
      // Ownership is checked again now (not read from an earlier check), so the page always shows today's result and each check.
      const v = await verifyAccount(null, a.id).catch(() => null);
      evidence.push({ ...(await bankRecordsEvidence(b.clientId, a.id, year)), ownershipChecks: v?.bankChecks ?? null });
    }
    // Only businesses with something from the bank to go on.
    if (!evidence.some((e) => e.feed || e.yearEnd.printed.length)) continue;
    out.push({ clientId: b.clientId, client: b.client.businessName || b.client.displayName, year, accounts: evidence });
  }
  return out.sort((x, y) => x.client.localeCompare(y.client));
}

/**
 * Tabitha's one-time Approve: posts the opening balances as of January 1 from the December 31
 * figures shown to her (refused if any figure changed since she looked), sets the transactions
 * before that date aside as included in the opening balance (kept, not deleted), and records the
 * evidence she approved, account by account, in the audit trail.
 */
export async function approveOpeningFromBankRecords(actor: Actor, clientId: string, year: number, shown: { registryId: string; cents: number }[]) {
  await assertTabitha(actor);
  if (!shown.length) throw new ValidationError("No balances to approve.");
  const book = await prisma.ledgerBook.findUnique({ where: { clientId }, select: { openingDate: true } });
  if (book?.openingDate) throw new ValidationError(`Opening balances were already posted as of ${ymdOf(book.openingDate)}.`);
  const balances: { accountId: string; amount: string }[] = [];
  const snapshot = [];
  for (const s of shown) {
    const e = await bankRecordsEvidence(clientId, s.registryId, year);
    const a = await prisma.bookkeepingAccount.findFirstOrThrow({ where: { id: s.registryId, clientId }, select: { ledgerAccountId: true, ownershipStatus: true } });
    if (a.ownershipStatus !== "VERIFIED") throw new ValidationError(`${e.account.label} isn't verified yet: ${e.ownership.note ?? ""}`);
    if (!e.yearEnd.proposal || e.yearEnd.proposal.cents !== s.cents) throw new ValidationError(`${e.account.label}'s December 31 figure changed since the page was opened (now ${e.yearEnd.proposal ? usd(e.yearEnd.proposal.cents) : "none"}). Reload and review it again.`);
    balances.push({ accountId: a.ledgerAccountId!, amount: (s.cents / 100).toFixed(2) });
    snapshot.push({ registryId: s.registryId, account: e.account.label, cents: s.cents, source: e.yearEnd.proposal.source, basis: e.yearEnd.basis, derivedCents: e.yearEnd.derivedCents, printed: e.yearEnd.printed, bank: e.bank, rowsAfter: e.yearEnd.rowsAfter, history: { rows: e.history.rows, first: e.history.first, last: e.history.last, gapMonths: e.history.gapMonths, fromZero: e.history.fromZero }, dailyBreaks: e.daily?.breaks.length ?? null, remaining: e.remaining });
  }
  const { postOpeningBalances } = await import("./ledger");
  const date = `${year + 1}-01-01`;
  const entry = await postOpeningBalances(actor, clientId, { date, balances });
  // The transactions before the opening date are in the opening balance: set aside, kept.
  const set = await prisma.bankTransaction.updateMany({ where: { clientId, accountId: { in: balances.map((b) => b.accountId) }, status: "UNREVIEWED", journalEntryId: null, date: { lt: toDate(date) } }, data: { status: "EXCLUDED", excludedReason: "Before the opening balances date (already included in the opening balance)" } });
  await audit(prisma, { actorId: actor.id, action: "ledger.opening_from_bank_records", entityType: "JournalEntry", entityId: entry.id, clientId, details: { date, year, accounts: snapshot, priorRowsSetAside: set.count } });
  return { date, entryId: entry.id, accounts: snapshot.length, priorRowsSetAside: set.count };
}

// --- A month reconciled to bank records -------------------------------------------------------------

/**
 * When no statement is on file for an account's month: the month-end balance the bank reported
 * (see bankReportedBalanceAt) becomes the month's ending balance, marked BANK_RECORDS, and the
 * beginning is the previous month's ending (or the approved opening). The usual preparation and
 * ledger check then decide whether it reconciles. Nothing is set when the bank reported nothing
 * for that month-end; the reason is returned.
 */
export async function prepareFromBankRecords(actor: Actor, clientId: string, registryId: string, year: number, month: number) {
  const a = await prisma.bookkeepingAccount.findFirstOrThrow({ where: { id: registryId, clientId } });
  const { statementWindow, prepareReconciliation } = await import("./bank-accounts");
  const w = statementWindow(year, month, a.statementDay);
  const existing = await prisma.accountReconciliation.findUnique({ where: { bookkeepingAccountId_year_month: { bookkeepingAccountId: a.id, year, month } } });
  if (existing?.status === "APPROVED") return { rec: existing, detail: null, reason: null };
  if (existing?.endingBalanceCents != null && existing.balanceSource && existing.balanceSource !== "BANK_RECORDS") return { rec: null, detail: null, reason: "This month already has balances from another source." };
  const ending = await bankReportedBalanceAt(a, w.end);
  if (!ending) return { rec: null, detail: null, reason: `No statement, and nothing from the bank reports the ${w.end} balance; its transactions are posted, but the month isn't marked reconciled.` };
  const prevEnd = shift(w.start, -1);
  const prev = await prisma.accountReconciliation.findFirst({ where: { bookkeepingAccountId: a.id, statementClosingDate: toDate(prevEnd) }, select: { endingBalanceCents: true } });
  let beginning = prev?.endingBalanceCents ?? null;
  if (beginning == null) {
    const op = await prisma.auditLog.findFirst({ where: { clientId, action: { in: ["ledger.opening_from_bank_records", "ledger.opening_from_year_end_statement"] } }, orderBy: { createdAt: "desc" }, select: { action: true, details: true } });
    const d = op?.details as { date?: string; year?: number; cents?: number; registryId?: string; accounts?: { registryId: string; cents: number }[] } | undefined;
    const opDate = d?.date ?? (d?.year ? `${d.year + 1}-01-01` : null);
    if (opDate === w.start) beginning = d?.accounts?.find((x) => x.registryId === a.id)?.cents ?? (d?.registryId === a.id ? d?.cents ?? null : null);
  }
  let beginningFrom = beginning != null ? "previous month or opening" : null;
  if (beginning == null) { beginning = (await bankReportedBalanceAt(a, prevEnd))?.cents ?? null; if (beginning != null) beginningFrom = "bank-reported"; }
  if (beginning == null && a.ledgerAccountId) {
    // Nothing reports the previous month-end: the beginning follows from the reported ending and the
    // month's transactions. The month still reconciles only if the books agree with the reported ending.
    const net = (await prisma.bankTransaction.aggregate({ where: { clientId, accountId: a.ledgerAccountId, status: { not: "EXCLUDED" }, date: { gte: toDate(w.start), lte: toDate(w.end) } }, _sum: { amountCents: true } }))._sum.amountCents ?? 0;
    beginning = LIABILITY.includes(a.accountType) ? ending.cents + net : ending.cents - net;
    beginningFrom = "the reported ending less the month's transactions";
  }
  const data = { clientId, statementClosingDate: toDate(w.end), endingBalanceCents: ending.cents, beginningBalanceCents: beginning, balanceSource: "BANK_RECORDS" };
  await prisma.accountReconciliation.upsert({ where: { bookkeepingAccountId_year_month: { bookkeepingAccountId: a.id, year, month } }, create: { bookkeepingAccountId: a.id, year, month, ...data }, update: data });
  if (existing?.endingBalanceCents !== ending.cents) await audit(prisma, { actorId: actor.id, action: "coetha.bank_records_balance", entityType: "BookkeepingAccount", entityId: a.id, clientId, details: { month: `${year}-${String(month).padStart(2, "0")}`, endingCents: ending.cents, beginningCents: beginning, beginningFrom, source: ending.source, detail: ending.detail, documentId: ending.documentId } });
  const rec = await prepareReconciliation(clientId, a.id, year, month, { preparedById: actor.id });
  return { rec, detail: ending.detail, reason: null };
}

// --- Coetha's view: three separate questions, each with its own evidence ----------------------------

export const BANK_RECORDS_TOOL = {
  name: "bank_records_status",
  description: "For each of this client's bank and card accounts, today's evidence from bank records, as three SEPARATE questions that never block each other: (1) ownership: verified or not, and each check met or missing (a statement is NOT required: the client-authorized Plaid connection plus a document or the banking list tying the account to the business verifies it); (2) the opening balance: the December 31 figure, whether a bank-printed figure independently confirms it, and whether an opening entry already exists in the journal; (3) monthly reconciliation evidence: for each month of this year, what the books actually hold (posted vs waiting) and whether a bank-reported month-end balance exists. Also: the latest bank-reported balance WITH ITS DATE, and whether the bank account's transactions are duplicated under two GL accounts or only registered twice. Re-checks ownership first. Use these figures, never figures from earlier messages.",
  input_schema: { type: "object" as const, properties: {} },
};

export async function runBankRecordsTool(clientId: string) {
  const year = priorYear();
  const { verifyAccount } = await import("./account-ownership");
  const accts = await prisma.bookkeepingAccount.findMany({ where: { clientId, active: true, parentAccountId: null }, orderBy: { createdAt: "asc" } });
  const glName = new Map((await prisma.ledgerAccount.findMany({ where: { clientId }, select: { id: true, code: true, name: true } })).map((g) => [g.id, `${g.code} ${g.name}`]));
  const out = [];
  for (const a of accts) {
    const v = await verifyAccount(null, a.id).catch(() => null);
    const e = await bankRecordsEvidence(clientId, a.id, year);
    // The same bank account under two GL accounts: duplicate RECORDS (one Plaid transaction stored twice) vs duplicate REGISTRATIONS (two registry/GL entries, one set of rows).
    const f = await feedFor(a);
    let gl: Record<string, unknown> | null = null;
    if (a.last4) {
      const feeds = await prisma.bankConnectionAccount.findMany({ where: { mask: a.last4, connection: { clientId, status: { not: "DISCONNECTED" } } }, select: { providerAccountId: true } });
      const pids = feeds.map((x) => x.providerAccountId);
      const byGl = pids.length ? await prisma.bankTransaction.groupBy({ by: ["accountId", "status"], where: { clientId, providerAccountId: { in: pids } }, _count: true }) : [];
      const twins = pids.length ? await prisma.$queryRaw<{ n: bigint }[]>`SELECT count(*)::bigint AS n FROM (SELECT "providerId" FROM "BankTransaction" WHERE "clientId" = ${clientId} AND "providerAccountId" = ANY(${pids}) AND "providerId" IS NOT NULL AND "status" <> 'EXCLUDED' GROUP BY "providerId" HAVING count(DISTINCT "accountId") > 1) d` : [{ n: BigInt(0) }];
      const regs = await prisma.bookkeepingAccount.findMany({ where: { clientId, last4: a.last4 }, select: { id: true, active: true, ledgerAccountId: true } });
      const glIds = [...new Set([...byGl.map((g) => g.accountId), ...regs.map((r) => r.ledgerAccountId).filter((x): x is string => !!x)])];
      gl = {
        feedStoresUnder: f?.ledgerAccountId ? glName.get(f.ledgerAccountId) : null,
        perGl: await Promise.all(glIds.map(async (id) => ({ gl: glName.get(id) ?? id, rowsByStatus: Object.fromEntries(byGl.filter((g) => g.accountId === id).map((g) => [g.status, g._count])), journalLines: await prisma.journalLine.count({ where: { accountId: id, entry: { clientId } } }), registryAccounts: regs.filter((r) => r.ledgerAccountId === id).map((r) => (r.active ? "active" : "inactive")) }))),
        sameTransactionUnderTwoGls: Number(twins[0]?.n ?? 0),
        tabithaConfirmedOneAccount: (await prisma.auditLog.findFirst({ where: { clientId, action: "banking.single_account_confirmed", details: { path: ["last4"], equals: a.last4 } }, orderBy: { createdAt: "desc" }, select: { createdAt: true } }))?.createdAt.toISOString().slice(0, 10) ?? null,
        verdict: Number(twins[0]?.n ?? 0) ? "Duplicate transaction RECORDS: the same Plaid transactions are stored under more than one GL (not posted twice unless journal lines show it). Coetha's GL alignment sets aside only exact, unposted copies; nothing is deleted." : glIds.length > 1 ? "Duplicate REGISTRATION only: more than one GL/registry entry for this account, but each transaction is stored once. Neither GL is deactivated or deleted automatically." : "One GL; no duplicates.",
      };
    }
    out.push({
      account: e.account.label,
      ownership: { status: v?.status ?? e.ownership.status, note: v?.note ?? e.ownership.note, checks: v?.bankChecks ?? null, missing: (v?.bankChecks ?? []).filter((c) => !c.ok).map((c) => c.text) },
      latestBankBalance: e.bank ? { amount: usd(e.bank.cents), asOf: e.bank.asOf, source: "Plaid (bank-reported)" } : null,
      openingBalance: {
        december31: e.yearEnd.proposal ? usd(e.yearEnd.proposal.cents) : null, from: e.yearEnd.proposal?.source ?? null, basis: e.yearEnd.basis,
        independentlyConfirmed: e.yearEnd.basis === "CONFIRMED", printedFigures: e.yearEnd.printed.map((p) => ({ source: p.source, amount: usd(p.cents), agrees: p.agrees })),
        openingEntryInJournal: e.opening.posted ? { date: e.opening.date, thisAccount: e.opening.thisAccountCents != null ? usd(e.opening.thisAccountCents) : null } : null,
        approval: e.opening.posted ? "Already posted." : "Waits for Tabitha's one-time Approve on Owner's Office → Bank records & opening. It does NOT block posting this year's transactions.",
      },
      months: e.months.map((m) => ({ month: m.month, posting: m.posting.text, reconciled: m.basis ?? null, bankReportedMonthEnd: m.bankReported ? usd(m.bankReported.cents) : null, reconciliationEvidence: m.basis ? "done" : m.bankReported ? "available" : "missing (doesn't block posting)" })),
      glDuplicates: gl,
      stillNecessary: e.remaining,
    });
  }
  // The same figures the client's dashboard shows (bank-reported balance, books cash, the month's
  // transaction counts and completeness), so Coetha and the dashboard always agree.
  const { dashboardFigures } = await import("./dashboard-figures");
  const now = centralDay(new Date()).slice(0, 7);
  const dashboard = await dashboardFigures(clientId, now).catch(() => null);
  return { asOf: centralDay(new Date()), dashboard, accounts: out, rule: "Three separate problems: missing ownership evidence blocks only automatic posting for that account; an unconfirmed opening balance blocks only the opening entry; missing month-end evidence blocks only marking that month reconciled. Everything else that is supported is done." };
}
