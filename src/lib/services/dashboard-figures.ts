import "server-only";
import { prisma } from "@/lib/prisma";

/**
 * The figures a bookkeeping dashboard shows, from the sources that actually hold them, kept apart:
 *
 *  - Bank balance: what the bank feed reports (Plaid's current, i.e. posted, balance and its
 *    available balance, with the time the bank reported it), for each account in use: a feed account
 *    that feeds a GL. A duplicate or unmapped feed account is not counted twice.
 *  - Books cash: the posted GL balance of the bank accounts. Incomplete while bank rows are unposted
 *    (waiting, held or flagged) or a month isn't reconciled; never shown as the bank balance.
 *  - The month's P&L: posted entries only, marked incomplete while any of the month's bank rows is
 *    unposted or an account isn't reconciled.
 *  - Bank rows, each counted once in one bucket: posted, excluded, held, flagged, classified
 *    (waiting to post) and unclassified.
 *
 * Coetha's bank_records_status reads the same function, so she and the dashboard agree.
 */

export type RowCounts = { total: number; posted: number; excluded: number; held: number; flagged: number; classified: number; unclassified: number };

export type BankBalance = {
  accounts: { id: string; name: string; mask: string | null; institution: string | null; currentCents: number | null; availableCents: number | null; pendingCents: number | null; asOf: string | null; sandbox: boolean; status: string }[];
  /** Sum of the bank-reported current (posted) balances; null when no account has one. */
  currentCents: number | null;
  availableCents: number | null;
  /** Available less current: activity the bank shows as pending (holds, uncleared items). */
  pendingCents: number | null;
  /** The oldest of the accounts' report times (the total is only as fresh as its oldest part). */
  asOf: string | null;
  sandbox: boolean;
};

const lastDay = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();

/** Bank-reported balances of the cash accounts in use (checking and savings that feed a GL). */
export async function bankReportedBalance(clientId: string): Promise<BankBalance> {
  const rows = await prisma.bankConnectionAccount.findMany({
    where: { type: "depository", ledgerAccountId: { not: null }, connection: { clientId, status: { not: "DISCONNECTED" } } },
    select: { id: true, name: true, mask: true, subtype: true, ledgerAccountId: true, currentBalanceCents: true, availableBalanceCents: true, balanceAsOf: true, connection: { select: { institutionName: true, environment: true, status: true } } },
  });
  // One per bank account: the same account (mask and kind) seen on two connections counts once, the newest report.
  const best = new Map<string, (typeof rows)[number]>();
  for (const r of rows) {
    const k = r.mask ? `${r.mask}|${r.subtype ?? ""}` : r.id;
    const b = best.get(k);
    if (!b || (r.balanceAsOf?.getTime() ?? 0) > (b.balanceAsOf?.getTime() ?? 0)) best.set(k, r);
  }
  const accounts = [...best.values()].map((r) => ({
    id: r.id, name: r.name, mask: r.mask, institution: r.connection.institutionName,
    currentCents: r.currentBalanceCents, availableCents: r.availableBalanceCents,
    pendingCents: r.currentBalanceCents != null && r.availableBalanceCents != null ? r.availableBalanceCents - r.currentBalanceCents : null,
    asOf: r.balanceAsOf?.toISOString() ?? null, sandbox: r.connection.environment === "SANDBOX", status: r.connection.status,
  }));
  const withCur = accounts.filter((a) => a.currentCents != null);
  const withAvail = accounts.filter((a) => a.availableCents != null);
  const times = accounts.map((a) => a.asOf).filter((x): x is string => !!x).sort();
  return {
    accounts,
    currentCents: withCur.length ? withCur.reduce((t, a) => t + a.currentCents!, 0) : null,
    availableCents: withAvail.length ? withAvail.reduce((t, a) => t + a.availableCents!, 0) : null,
    pendingCents: accounts.some((a) => a.pendingCents != null) ? accounts.reduce((t, a) => t + (a.pendingCents ?? 0), 0) : null,
    asOf: times[0] ?? null,
    sandbox: accounts.some((a) => a.sandbox),
  };
}

/** Each bank row once, in one bucket. `range` limits to rows dated within it. */
export async function bankRowCounts(clientId: string, range?: { from: Date; to: Date }): Promise<RowCounts> {
  const where = { clientId, ...(range ? { date: { gte: range.from, lte: range.to } } : {}) };
  const [byStatus, held, flagged, unposted] = await Promise.all([
    prisma.bankTransaction.groupBy({ by: ["status"], where, _count: { _all: true } }),
    prisma.bankTransaction.count({ where: { ...where, status: "UNREVIEWED", flag: "HELD" } }),
    prisma.bankTransaction.count({ where: { ...where, status: "UNREVIEWED", flag: { not: null }, NOT: { flag: "HELD" } } }),
    prisma.bankTransaction.findMany({ where: { ...where, status: "UNREVIEWED", flag: null }, select: { id: true } }),
  ]);
  const n = (s: string) => byStatus.find((b) => b.status === s)?._count._all ?? 0;
  const proposed = unposted.length
    ? new Set((await prisma.coethaProposal.findMany({ where: { clientId, kind: "CATEGORY", status: "PROPOSED", bankTransactionId: { in: unposted.map((u) => u.id) } }, select: { bankTransactionId: true } })).map((p) => p.bankTransactionId))
    : new Set<string | null>();
  const classified = unposted.filter((u) => proposed.has(u.id)).length;
  const total = byStatus.reduce((t, b) => t + b._count._all, 0);
  return { total, posted: n("POSTED"), excluded: n("EXCLUDED"), held, flagged, classified, unclassified: unposted.length - classified };
}

export type DashboardFigures = Awaited<ReturnType<typeof dashboardFigures>>;

/** Everything the Financial Overview shows for one month (YYYY-MM), with its completeness. */
export async function dashboardFigures(clientId: string, ym: string) {
  const [y, m] = ym.split("-").map(Number);
  const from = new Date(Date.UTC(y, m - 1, 1));
  const to = new Date(Date.UTC(y, m - 1, lastDay(y, m)));
  const book = await prisma.ledgerBook.findUnique({ where: { clientId }, select: { basis: true, openingDate: true } });
  const [bank, month, allRows] = await Promise.all([bankReportedBalance(clientId), bankRowCounts(clientId, { from, to }), bankRowCounts(clientId)]);

  // Books cash: posted GL balance of the bank accounts through the month's end, and what isn't in it yet.
  let books: null | { cents: number; accounts: { code: string; name: string; cents: number }[]; unpostedThroughMonth: number; complete: boolean; why: string[] } = null;
  if (book) {
    const banks = await prisma.ledgerAccount.findMany({ where: { clientId, subtype: "BANK", active: true }, select: { id: true, code: true, name: true }, orderBy: { code: "asc" } });
    const sums = banks.length
      ? await prisma.journalLine.groupBy({ by: ["accountId"], where: { accountId: { in: banks.map((b) => b.id) }, entry: { clientId, date: { lte: to }, basis: { in: ["BOTH", book.basis === "CASH" ? "CASH_ONLY" : "ACCRUAL_ONLY"] } } }, _sum: { debitCents: true, creditCents: true } })
      : [];
    const bal = (id: string) => { const s = sums.find((x) => x.accountId === id); return s ? (s._sum.debitCents ?? 0) - (s._sum.creditCents ?? 0) : 0; };
    const accounts = banks.filter((b) => sums.some((x) => x.accountId === b.id)).map((b) => ({ code: b.code, name: b.name, cents: bal(b.id) }));
    const unpostedThroughMonth = banks.length ? await prisma.bankTransaction.count({ where: { clientId, accountId: { in: banks.map((b) => b.id) }, status: "UNREVIEWED", date: { lte: to } } }) : 0;
    const why: string[] = [];
    if (unpostedThroughMonth) why.push(`${unpostedThroughMonth.toLocaleString("en-US")} bank transaction${unpostedThroughMonth === 1 ? "" : "s"} through ${ym} not posted yet`);
    if (!book.openingDate) why.push("no opening balance posted yet");
    books = { cents: accounts.reduce((t, a) => t + a.cents, 0), accounts, unpostedThroughMonth, complete: false, why };
  }

  // Reconciliation of the month (every active account approved).
  const regs = await prisma.bookkeepingAccount.findMany({ where: { clientId, active: true, parentAccountId: null }, select: { id: true, reconciliations: { where: { year: y, month: m }, select: { status: true } } } });
  const reconciled = regs.filter((r) => r.reconciliations[0]?.status === "APPROVED").length;
  const monthReconciled = regs.length > 0 && reconciled === regs.length;
  if (books) {
    if (!monthReconciled) books.why.push(`${reconciled} of ${regs.length} account${regs.length === 1 ? "" : "s"} reconciled for ${ym}`);
    books.complete = books.why.length === 0;
  }
  const unpostedInMonth = month.held + month.flagged + month.classified + month.unclassified;
  const pnlWhy: string[] = [];
  if (unpostedInMonth) pnlWhy.push(`${month.posted.toLocaleString("en-US")} of ${(month.total - month.excluded).toLocaleString("en-US")} bank transactions for ${ym} posted; ${unpostedInMonth.toLocaleString("en-US")} not yet`);
  if (!monthReconciled) pnlWhy.push(`${reconciled} of ${regs.length} account${regs.length === 1 ? "" : "s"} reconciled`);
  return {
    month: ym,
    bank,
    books,
    rows: { month, all: allRows },
    reconciled: { done: reconciled, total: regs.length, complete: monthReconciled },
    pnl: { complete: pnlWhy.length === 0, why: pnlWhy },
  };
}
