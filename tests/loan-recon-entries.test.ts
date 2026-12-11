import { beforeEach, describe, expect, it } from "vitest";
import { makeUser, prisma, resetDb } from "./db";
import { createClient } from "@/lib/services/clients";
import { saveProfile } from "@/lib/services/bookkeeping-clients";
import { postJournalEntry, reverseEntry, setupLedger } from "@/lib/services/ledger";
import { enterStatementBalances, prepareReconciliation, registerAccount } from "@/lib/services/bank-accounts";

/**
 * A loan's month reconciles when its interest is posted by a journal entry rather than a bank row.
 * Fictional business, lender and amounts only.
 */

beforeEach(async () => { await resetDb(); });

async function world() {
  const tabitha = await makeUser("ADMIN", "Tabitha");
  const daria = await makeUser("STAFF", "Daria");
  const biz = await createClient(tabitha, { businessName: "Pretend Fabrication LLC", clientType: "BUSINESS", status: "ACTIVE", assignedToId: daria.id });
  await saveProfile(tabitha, biz.id, { active: true, frequency: "MONTHLY", payroll: false });
  await setupLedger(daria, biz.id, { basis: "CASH" });
  const loan = await registerAccount(daria, biz.id, { institution: "Pretend Equipment Lending", accountType: "LOAN", last4: "0101", openingBalance: "10000.00", openingBalanceDate: "2026-09-30" });
  const reg = await prisma.bookkeepingAccount.findUniqueOrThrow({ where: { id: loan.id } });
  const interest = await prisma.ledgerAccount.create({ data: { clientId: biz.id, code: "7190", name: "Interest expense (fictional)", type: "EXPENSE" } });
  // October: the month the loan's November reconciliation starts from.
  await enterStatementBalances(daria, biz.id, loan.id, 2026, 10, { beginning: "10000.00", ending: "10000.00" });
  // November: a $1,000.00 payment arrives through the feed (reduces the loan) …
  await prisma.bankTransaction.create({ data: { clientId: biz.id, accountId: reg.ledgerAccountId!, date: new Date("2026-11-12"), amountCents: 100_000, description: "PAYMENT THANK YOU (fictional)", fingerprint: "fict-loan-pay-1", status: "REVIEWED" } });
  return { tabitha, daria, biz, loan, ledgerId: reg.ledgerAccountId!, interestId: interest.id };
}

describe("loan reconciliation with interest posted by journal entry", () => {
  it("the interest entry is counted: lender ending = beginning − payment + interest gives no difference", async () => {
    const w = await world();
    // … and the lender charged $45.67 interest, posted by Coetha as Dr interest / Cr loan.
    await postJournalEntry(w.daria, w.biz.id, { date: "2026-11-12", memo: "Interest portion of loan payment (fictional)", lines: [{ accountId: w.interestId, debit: "45.67" }, { accountId: w.ledgerId, credit: "45.67" }] });
    const rec = await enterStatementBalances(w.daria, w.biz.id, w.loan.id, 2026, 11, { ending: "9045.67" });
    expect(rec!.beginningBalanceCents).toBe(1_000_000);
    expect(rec!.differenceCents).toBe(0);
    expect(rec!.exceptions.join(" ")).not.toMatch(/Difference/);
  });

  it("without the interest entry the $45.67 still shows (nothing is forced to zero)", async () => {
    const w = await world();
    const rec = await enterStatementBalances(w.daria, w.biz.id, w.loan.id, 2026, 11, { ending: "9045.67" });
    expect(rec!.differenceCents).toBe(4_567);
    expect(rec!.status).toBe("EXCEPTION");
  });

  it("a duplicate interest entry that was reversed counts once; one left in place shows as a difference", async () => {
    const w = await world();
    const post = () => postJournalEntry(w.daria, w.biz.id, { date: "2026-11-12", memo: "Interest portion of loan payment (fictional)", lines: [{ accountId: w.interestId, debit: "45.67" }, { accountId: w.ledgerId, credit: "45.67" }] });
    await post();
    const dup = await post();
    let rec = await enterStatementBalances(w.daria, w.biz.id, w.loan.id, 2026, 11, { ending: "9045.67" });
    expect(rec!.differenceCents).toBe(-4_567);
    await reverseEntry(w.daria, w.biz.id, dup.id, { date: "2026-11-12", reason: "Posted twice (fictional)" });
    rec = await prepareReconciliation(w.biz.id, w.loan.id, 2026, 11);
    expect(rec!.differenceCents).toBe(0);
  });

  it("an entry outside the statement window or accrual-only is not counted", async () => {
    const w = await world();
    await postJournalEntry(w.daria, w.biz.id, { date: "2026-12-02", memo: "December interest (fictional)", lines: [{ accountId: w.interestId, debit: "45.67" }, { accountId: w.ledgerId, credit: "45.67" }] });
    await postJournalEntry(w.daria, w.biz.id, { date: "2026-11-30", memo: "Accrued interest (fictional)", basis: "ACCRUAL_ONLY", lines: [{ accountId: w.interestId, debit: "9.99" }, { accountId: w.ledgerId, credit: "9.99" }] });
    const rec = await enterStatementBalances(w.daria, w.biz.id, w.loan.id, 2026, 11, { ending: "9000.00" });
    expect(rec!.differenceCents).toBe(0);
  });
});
