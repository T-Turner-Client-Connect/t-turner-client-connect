import "server-only";
import { prisma } from "@/lib/prisma";
import { audit } from "@/lib/audit";
import type { Actor } from "@/lib/auth/actor";
import { ValidationError } from "./clients";
import { assertLedger, postJournalEntryTx, postOpeningBalances, ymdOf } from "./ledger";

const OPENING_TO_BANK = "opening:to-bank";

/**
 * Cash proof: how a bank account's statement balance becomes its balance in the books, line by
 * line, from the business's own records. Nothing is forced or adjusted:
 *
 *   statement ending balance (latest statement on file)
 *   − bank activity on the statements not yet posted (waiting for review)
 *   − bank activity excluded from the books
 *   − the opening balance, when it isn't posted
 *   + entries on the cash account that don't come from a bank row (manual or adjusting entries)
 *   = the books' balance for that account on the statement date
 *
 * Any remaining difference means statements are missing or overlap, and is shown as such.
 * Duplicate postings are checked too: a bank row is posted by at most one live entry.
 */
export async function cashProof(actor: Actor, clientId: string) {
  await assertLedger(actor, clientId);
  const registry = await prisma.bookkeepingAccount.findMany({ where: { clientId, active: true, parentAccountId: null, ledgerAccountId: { not: null } }, include: { ledgerAccount: true } });
  const out = [];
  for (const r of registry) {
    const acct = r.ledgerAccount!;
    if (acct.subtype !== "BANK") continue;
    const recs = await prisma.accountReconciliation.findMany({ where: { bookkeepingAccountId: r.id, endingBalanceCents: { not: null }, statementClosingDate: { not: null } }, orderBy: [{ year: "asc" }, { month: "asc" }] });
    if (!recs.length) continue;
    const last = recs[recs.length - 1];
    const book = await prisma.ledgerBook.findUnique({ where: { clientId }, select: { openingDate: true } });
    // The first statement month the proof starts from. Once an opening is posted in the books, a
    // statement for a month that starts before the opening date (e.g. a prior-year December kept on
    // file for reference) is history the opening already includes: its beginning balance is not the
    // opening, and using it would show the whole prior-period change as a false difference.
    const withBeginning = await prisma.accountReconciliation.findMany({ where: { bookkeepingAccountId: r.id, beginningBalanceCents: { not: null } }, orderBy: [{ year: "asc" }, { month: "asc" }] });
    const first = withBeginning.find((x) => !book?.openingDate || new Date(Date.UTC(x.year, x.month - 1, 1)) >= book.openingDate) ?? null;
    const asOf = last.statementClosingDate!;
    const dateTo = { lte: asOf };
    // Which opening the proof starts from — the balance at the START of this account's activity:
    //  1. the opening posted in the books (from its date);
    //  2. the beginning balance of the first statement month on file, only when no bank activity
    //     comes before that month (a later month's beginning balance is NOT an opening balance);
    //  3. otherwise Coetha's proposed December 31 balance (bank records), awaiting Tabitha's approval:
    //     provisional, never posted from here.
    const earliestRow = await prisma.bankTransaction.findFirst({ where: { clientId, accountId: acct.id, status: { not: "EXCLUDED" } }, orderBy: { date: "asc" }, select: { date: true } });
    const firstStart = first ? new Date(Date.UTC(first.year, first.month - 1, 1)) : null;
    const statementIsOpening = !!firstStart && (!earliestRow || earliestRow.date >= firstStart);
    let proposed: { cents: number; date: string; source: string } | null = null;
    if (!book?.openingDate && !statementIsOpening && earliestRow) {
      const year = earliestRow.date.getUTCFullYear() - 1;
      const { bankRecordsEvidence } = await import("./bank-records");
      const e = await bankRecordsEvidence(clientId, r.id, year).catch(() => null);
      if (e?.yearEnd.proposal) proposed = { cents: e.yearEnd.proposal.cents, date: `${year}-12-31`, source: e.yearEnd.proposal.source };
    }
    const from = book?.openingDate ?? (statementIsOpening ? firstStart : proposed ? new Date(`${Number(proposed.date.slice(0, 4)) + 1}-01-01T00:00:00Z`) : null);
    const rowDates = from ? { gte: from, lte: asOf } : dateTo;

    const sumRows = async (status: string) => (await prisma.bankTransaction.aggregate({ where: { clientId, accountId: acct.id, status, date: rowDates }, _sum: { amountCents: true }, _count: true }));
    const [waiting, excluded, postedRows] = await Promise.all([sumRows("UNREVIEWED"), sumRows("EXCLUDED"), sumRows("POSTED")]);
    const lines = await prisma.journalLine.findMany({ where: { accountId: acct.id, entry: { clientId, date: dateTo } }, select: { debitCents: true, creditCents: true, entry: { select: { id: true, source: true, sourceKey: true } } } });
    const ledger = lines.reduce((t, l) => t + l.debitCents - l.creditCents, 0);
    const openingPosted = lines.filter((l) => l.entry.source === "OPENING" || l.entry.sourceKey === OPENING_TO_BANK).reduce((t, l) => t + l.debitCents - l.creditCents, 0);
    // Entries that post a bank row vs. everything else on the cash account (manual or adjusting
    // entries). A reversed posting and its reversal cancel out, so they need no special handling.
    const rowEntryIds = new Set((await prisma.bankTransaction.findMany({ where: { clientId, accountId: acct.id, journalEntryId: { not: null } }, select: { journalEntryId: true } })).map((t) => t.journalEntryId!));
    const fromRows = lines.filter((l) => rowEntryIds.has(l.entry.id)).reduce((t, l) => t + l.debitCents - l.creditCents, 0);
    const other = ledger - openingPosted - fromRows;
    const openingPostedAny = !!book?.openingDate || openingPosted !== 0;
    const openingSource: "posted" | "statement" | "proposed" | null = openingPostedAny ? "posted" : statementIsOpening && first?.beginningBalanceCents != null ? "statement" : proposed ? "proposed" : null;
    const openingNeeded = openingSource === "posted" ? (statementIsOpening ? first?.beginningBalanceCents ?? openingPosted : openingPosted) : openingSource === "statement" ? first!.beginningBalanceCents! : openingSource === "proposed" ? proposed!.cents : null;
    const openingBlocked = !openingPostedAny && !statementIsOpening && first && earliestRow
      ? `The ${first.year}-${String(first.month).padStart(2, "0")} beginning balance on file isn't an opening balance: bank activity on this account starts ${ymdOf(earliestRow.date)}, earlier. The opening is the balance before the first transaction${proposed ? ` — Coetha's proposed ${proposed.date} balance, awaiting Tabitha's approval` : " (the December 31 balance)"}.`
      : null;
    const statement = last.endingBalanceCents!;
    const allRows = (waiting._sum.amountCents ?? 0) + (excluded._sum.amountCents ?? 0) + (postedRows._sum.amountCents ?? 0);
    // Statements on file should run from the first beginning balance to the last ending balance.
    const coverageGap = openingNeeded == null ? null : statement - (openingNeeded + allRows);
    // A bank row posted by more than one live (not reversed) entry would be a duplicate.
    const live = await prisma.journalEntry.findMany({ where: { clientId, source: "BANK", reversalOfId: null, reversedBy: null, sourceKey: { startsWith: "bank:" } }, select: { sourceKey: true } });
    const perRow = new Map<string, number>();
    for (const e of live) { const id = e.sourceKey!.split(":")[1]; perRow.set(id, (perRow.get(id) ?? 0) + 1); }
    const duplicateRows = [...perRow.values()].filter((n) => n > 1).length;
    // The opening entry on file (if any): which accounts it was recorded on.
    const openingEntry = await prisma.journalEntry.findFirst({ where: { clientId, source: "OPENING" }, orderBy: { createdAt: "desc" }, include: { lines: { include: { account: { select: { code: true, name: true } } } } } });
    const openingOnFile = openingEntry ? { id: openingEntry.id, date: ymdOf(openingEntry.date), lines: openingEntry.lines.map((l) => ({ account: `${l.account.code} ${l.account.name}`, debitCents: l.debitCents, creditCents: l.creditCents })) } : null;
    const expected = statement - (waiting._sum.amountCents ?? 0) - (excluded._sum.amountCents ?? 0) - ((openingNeeded ?? 0) - openingPosted) + other;
    out.push({
      ledgerAccountId: acct.id,
      account: `${acct.code} ${acct.name}`,
      asOf: ymdOf(asOf),
      statementEnding: statement,
      waiting: { cents: waiting._sum.amountCents ?? 0, count: waiting._count },
      excluded: { cents: excluded._sum.amountCents ?? 0, count: excluded._count },
      openingNeeded,
      openingPosted,
      // Offered only when the first statement month's beginning balance really is the opening.
      openingMissing: openingSource === "statement" && openingPosted === 0 && !openingOnFile && !book?.openingDate,
      openingMonth: first ? `${first.year}-${String(first.month).padStart(2, "0")}` : null,
      openingSource,
      openingProposed: proposed,
      openingBlocked,
      // A proof is reliable only from an opening in the books or a statement that is the opening.
      reliable: openingSource === "posted" || openingSource === "statement",
      other,
      expected,
      ledger,
      difference: ledger - expected,
      coverageGap,
      duplicateRows,
      postedRows: { cents: postedRows._sum.amountCents ?? 0, count: postedRows._count },
      openingOnFile,
      openingElsewhere: !!openingOnFile && openingPosted === 0 && statementIsOpening,
    });
  }
  return out;
}

/**
 * Records the opening balance on the bank account from the beginning balance already on file for
 * the earliest statement month (what was entered on the reconciliation page or read from the
 * statement) — nothing is typed again. Tabitha or an Admin only, with her confirmation.
 * - No opening entry yet: it is posted, dated the first day of that month.
 * - An opening entry exists but never reached the bank account (recorded on other accounts): an
 *   adjusting entry records the beginning cash on the bank account (the original stays unchanged).
 * - The opening already reached the bank account: nothing is done.
 */
export async function postOpeningFromStatement(actor: Actor, clientId: string, ledgerAccountId: string) {
  if (actor.role !== "ADMIN") {
    const { isReportApprover } = await import("./bookkeeping-clients");
    if (!(await isReportApprover(actor))) throw new ValidationError("Only Tabitha or an Admin posts opening balances.");
  }
  const proof = (await cashProof(actor, clientId)).find((p) => p.ledgerAccountId === ledgerAccountId);
  // Never an opening from a month that isn't the start of the account's activity, nor from a proposal.
  if (proof?.openingBlocked) throw new ValidationError(proof.openingBlocked);
  if (!proof || proof.openingNeeded == null || !proof.openingMonth) throw new ValidationError("No beginning balance is on file for this account's first statement month.");
  if (proof.openingSource !== "statement" && !proof.openingElsewhere) throw new ValidationError("The opening balance is already on the bank account. Correct it with an adjusting entry if needed.");
  const date = `${proof.openingMonth}-01`;
  if (proof.openingMissing) {
    const e = await postOpeningBalances(actor, clientId, { date, balances: [{ accountId: ledgerAccountId, amount: (proof.openingNeeded / 100).toFixed(2) }] });
    await audit(prisma, { actorId: actor.id, action: "ledger.opening_from_statement", entityType: "JournalEntry", entityId: e.id, clientId, details: { ledgerAccountId, month: proof.openingMonth, cents: proof.openingNeeded } });
    return { date, cents: proof.openingNeeded, corrected: false };
  }
  if (proof.openingElsewhere && proof.openingOnFile) {
    // The ledger never reverses an opening entry; it is corrected with an adjusting entry. This one
    // records the beginning cash on the bank account and offsets Opening Balance Equity, which the
    // original entry used for the difference. The original stays as it was, in the history.
    const obe = await prisma.ledgerAccount.findFirst({ where: { clientId, subtype: "OPENING_BALANCE" } });
    if (!obe) throw new ValidationError("Add an Opening Balance Equity account first.");
    const amount = (proof.openingNeeded / 100).toFixed(2);
    const e = await prisma.$transaction((tx) => postJournalEntryTx(tx, actor, clientId, {
      date: proof.openingOnFile!.date, memo: "Opening balance recorded on the bank account (from the beginning balance on file)", adjusting: true, sourceKey: OPENING_TO_BANK,
      reason: "The opening entry did not include the bank account.",
      lines: [{ accountId: ledgerAccountId, debit: amount }, { accountId: obe.id, credit: amount }],
    }));
    await audit(prisma, { actorId: actor.id, action: "ledger.opening_corrected", entityType: "JournalEntry", entityId: e.id, clientId, details: { originalEntryId: proof.openingOnFile.id, ledgerAccountId, month: proof.openingMonth, cents: proof.openingNeeded, originalLines: proof.openingOnFile.lines } });
    return { date: proof.openingOnFile.date, cents: proof.openingNeeded, corrected: true };
  }
  throw new ValidationError("The opening balance is already on the bank account. Correct it with an adjusting entry if needed.");
}
