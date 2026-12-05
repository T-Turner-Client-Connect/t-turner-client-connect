import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { makeUser, prisma, resetDb } from "./db";
import { createClient } from "@/lib/services/clients";
import { saveProfile } from "@/lib/services/bookkeeping-clients";
import { categorizeBankTransaction, setupLedger } from "@/lib/services/ledger";
import { completeBankLink } from "@/lib/services/banking";
import { monitorConnectionAccount, registerAccount } from "@/lib/services/bank-accounts";
import { staffUploadDocument } from "@/lib/services/documents";
import { processNewStatements } from "@/lib/services/statement-intake";
import { verifyAccount } from "@/lib/services/account-ownership";
import { approveOpeningFromBankRecords, bankRecordsEvidence, openingQueue } from "@/lib/services/bank-records";
import { reconcileAccounts } from "@/lib/services/coetha-bookkeeping";
import { setOwnerSwitch } from "@/lib/services/owner-switches";
import { exportBalanceAt, parseExportCsv, parseExportLines } from "@/lib/bank-export";
import { parseCsv } from "@/lib/services/ledger";

/**
 * Bank records for a bank that supplies no statement (fictional data throughout): the bank's
 * transaction-history export is supporting documentation, ownership comes from the authenticated
 * connection, December 31 is derived from the bank-reported balance and confirmed by what the
 * bank printed, Tabitha approves the opening once, and a month reconciles only to a balance the
 * bank itself reported.
 */

beforeEach(async () => {
  await resetDb();
  process.env.PLAID_CLIENT_ID = "fictional-client-id";
  process.env.PLAID_SECRET = "fictional-sandbox-secret";
  process.env.PLAID_ENV = "sandbox";
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const u = new URL(url);
    const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
    switch (u.pathname) {
      case "/item/public_token/exchange": return json({ access_token: "access-sandbox-fictional", item_id: "item-fictional" });
      case "/accounts/get": return json({ accounts: [{ account_id: "p-chk", name: "Business Checking", mask: "0042", type: "depository", subtype: "checking" }], item: {} });
      case "/item/get": return json({ item: { institution_id: "ins_fictional", products: ["transactions"], consented_products: ["transactions"] } });
      case "/transactions/sync": return json({ added: [], modified: [], removed: [], next_cursor: "c-1", has_more: false });
      default: return json({});
    }
  }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  for (const k of ["PLAID_CLIENT_ID", "PLAID_SECRET", "PLAID_ENV"]) delete process.env[k];
});

async function world(opts: { production?: boolean } = {}) {
  const tabitha = await makeUser("ADMIN", "Tabitha");
  await prisma.ownerAccess.create({ data: { userId: tabitha.id, isPrimary: true } });
  const daria = await makeUser("STAFF", "Daria");
  const biz = await createClient(tabitha, { businessName: "Lakeside Pretend Bakery LLC", clientType: "BUSINESS", status: "ACTIVE", assignedToId: daria.id });
  await saveProfile(tabitha, biz.id, { active: true, frequency: "MONTHLY", payroll: false });
  await setupLedger(daria, biz.id, { basis: "CASH" });
  const chk = await registerAccount(daria, biz.id, { institution: "Pretend National Bank", accountType: "CHECKING", last4: "0042" });
  const conn = await completeBankLink(daria, biz.id, { publicToken: "tok", authorizedByName: "Pat Pretend", authorizationMethod: "CLIENT_PRESENT", institutionName: "Pretend National Bank", confirmed: true });
  const feed = conn.accounts.find((a) => a.mask === "0042")!;
  await monitorConnectionAccount(daria, biz.id, feed.id, chk.id);
  // The real bank (production) and a successful retrieval, as on a live connection.
  await prisma.bankConnection.update({ where: { id: conn.id }, data: { environment: opts.production === false ? "SANDBOX" : "PRODUCTION", lastSuccessAt: new Date("2026-12-04T18:00:00Z") } });
  const gl = (await prisma.bookkeepingAccount.findUniqueOrThrow({ where: { id: chk.id } })).ledgerAccountId!;
  // The feed: December 2025 and 2026 activity. December 31, 2025 was $2,512.29.
  const rows: [string, number, string][] = [["2025-12-02", -5000, "SUPPLY STORE"], ["2025-12-05", 50000, "CUSTOMER A DEPOSIT"], ["2025-12-20", -10000, "UTILITY PAYMENT"], ["2026-01-10", 30000, "CUSTOMER B DEPOSIT"], ["2026-11-10", -5000, "BANK FEE"], ["2026-11-25", 20000, "CUSTOMER C DEPOSIT"], ["2026-12-02", -1500, "CARD FEE"]];
  for (const [i, [d, c, desc]] of rows.entries()) await prisma.bankTransaction.create({ data: { clientId: biz.id, accountId: gl, date: new Date(`${d}T00:00:00Z`), amountCents: c, description: desc, fingerprint: `fictional-${i}`, source: "PLAID", providerId: `fx-${i}`, providerAccountId: "p-chk" } });
  // The bank-reported balance (Plaid) now and on December 1 (= November 30 + nothing on December 1).
  await prisma.bankConnectionAccount.update({ where: { id: feed.id }, data: { currentBalanceCents: 294729, balanceAsOf: new Date("2026-12-04T18:00:00Z") } });
  await prisma.bankBalanceDaily.create({ data: { accountId: feed.id, clientId: biz.id, day: new Date("2026-12-01T00:00:00Z"), currentBalanceCents: 296229, recordedAt: new Date("2026-12-01T15:00:00Z") } });
  await prisma.bankBalanceDaily.create({ data: { accountId: feed.id, clientId: biz.id, day: new Date("2026-12-04T00:00:00Z"), currentBalanceCents: 294729, recordedAt: new Date("2026-12-04T18:00:00Z") } });
  return { tabitha, daria, biz, chk, conn, feed, gl };
}

async function linesPdf(lines: string[]) {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const page = pdf.addPage([612, 700]);
  let y = 680;
  for (const l of lines) { page.drawText(l, { x: 40, y, size: 9, font }); y -= 14; }
  return pdf.save();
}

// Premier-style "download transactions": newest first, amounts unsigned, a running balance, no account number, no statement summary.
const EXPORT_LINES = (lastBalance = "2,512.29") => ["Pretend National Bank", "Transaction History", "LAKESIDE PRETEND BAKERY LLC", "12/01/2025 - 12/31/2025", "Date Description Amount Balance", `12/20/2025 UTILITY PAYMENT 100.00 ${lastBalance}`, "12/05/2025 CUSTOMER A DEPOSIT 500.00 2,612.29", "12/02/2025 SUPPLY STORE 50.00 2,112.29"];

const upload = async (w: Awaited<ReturnType<typeof world>>, lines: string[], name: string, docType?: string) =>
  staffUploadDocument(w.tabitha, { clientId: w.biz.id, category: "BOOKKEEPING", visibility: "STAFF_ONLY", bytes: await linesPdf(lines), originalName: name, ...(docType ? { docType } : {}) });

describe("reading a bank's transaction export", () => {
  it("puts newest-first rows in order, takes each sign from the running balance, and gives the balance at a date only where the export reaches it", () => {
    const p = parseExportLines(EXPORT_LINES());
    expect(p.rows.map((r) => [r.date, r.amountCents, r.balanceCents])).toEqual([["2025-12-02", 5000, 211229], ["2025-12-05", 50000, 261229], ["2025-12-20", -10000, 251229]]);
    expect([p.rangeStart, p.rangeEnd, p.withBalance, p.balanceBreaks]).toEqual(["2025-12-01", "2025-12-31", 3, 0]);
    expect(p.rows[0].signed).toBe(false); // the first row's direction isn't shown by anything before it
    expect(exportBalanceAt(p, "2025-12-31")?.cents).toBe(251229);
    expect(exportBalanceAt(p, "2026-01-31")).toBeNull();
    // A running balance that doesn't follow from the amounts is never used.
    expect(exportBalanceAt(parseExportLines(EXPORT_LINES("2,999.99")), "2025-12-31")).toBeNull();
  });

  it("reads a CSV export with debit and credit columns", () => {
    const p = parseExportCsv(parseCsv("Posted Date,Description,Debit,Credit,Balance\n12/02/2025,SUPPLY STORE,50.00,,2112.29\n12/05/2025,CUSTOMER A DEPOSIT,,500.00,2612.29\n"));
    expect(p.rows.map((r) => [r.date, r.amountCents, r.balanceCents])).toEqual([["2025-12-02", -5000, 211229], ["2025-12-05", 50000, 261229]]);
  });
});

describe("a bank that supplies no statement (bank records)", () => {
  it("recognizes the uploaded transaction history as supporting bank documentation (never a statement), matches it by its transactions, and verifies the account from the authenticated connection", async () => {
    const w = await world();
    const doc = await upload(w, EXPORT_LINES(), "premier-history.pdf", "BANK_STATEMENT");
    const r = await processNewStatements({ clientIds: [w.biz.id] });
    expect(r.results.map((x) => [x.outcome, x.export, x.month])).toEqual([["RECOGNIZED", true, "2025-12"]]);
    expect(r.results[0].reason).toMatch(/supporting bank documentation, not a statement\): 3 transactions, 2025-12-02 to 2025-12-20, a running balance that holds together.*3 of its 3 transactions match ••0042's bank feed/);
    expect(await prisma.document.findUniqueOrThrow({ where: { id: doc.id } })).toMatchObject({ docType: "BANK_ACTIVITY_EXPORT", bookkeepingAccountId: w.chk.id, year: 2025, month: 12 });
    expect(await prisma.auditLog.count({ where: { action: "coetha.bank_export_recognized", entityId: doc.id } })).toBe(1);
    // No December statement was read or recorded from it.
    expect(await prisma.auditLog.count({ where: { action: "coetha.year_end_balance" } })).toBe(0);
    const a = await prisma.bookkeepingAccount.findUniqueOrThrow({ where: { id: w.chk.id } });
    expect(a.ownershipStatus).toBe("VERIFIED");
    expect(a.ownershipNote).toMatch(/^Verified from bank records \(no statement on file\): client-authorized Plaid connection \(Pat Pretend, .*\) to Pretend National Bank returns ••0042 into this account's GL; the bank's export “.*” prints the business's name\.$/);
    expect(await prisma.journalEntry.count({ where: { clientId: w.biz.id } })).toBe(0);
  });

  it("doesn't verify from test data, or without anything tying the account to the business, and says which check failed", async () => {
    const w = await world({ production: false });
    const v = await verifyAccount(null, w.chk.id);
    expect(v.status).toBe("NOT_CHECKED");
    expect(v.note).toMatch(/Plaid test data \(sandbox\).*Nothing on file ties ••0042 to the business's name/);
  });

  it("a voided business check already on file (any category) verifies the account by itself: no statement for any month is needed", async () => {
    const w = await world();
    await staffUploadDocument(w.tabitha, { clientId: w.biz.id, category: "CLIENT_UPLOADS", visibility: "STAFF_ONLY", bytes: await linesPdf(["LAKESIDE PRETEND BAKERY LLC", "Pretend National Bank", "VOID", "Account Number 000123450042"]), originalName: "voided-check.pdf" });
    const v = await verifyAccount(null, w.chk.id);
    expect(v.status).toBe("VERIFIED");
    expect(v.note).toMatch(/^Verified from a bank document on file: “voided-check(\.pdf)?” \(voided business check\) prints Pretend National Bank, ••0042 and the business's name\.$/);
  });

  it("reads the account number from a check's MICR line, searches every file for Coetha's tool, and names what each near miss lacks", async () => {
    const { runOwnershipEvidenceTool } = await import("@/lib/services/account-ownership");
    const w = await world();
    // A bank letter without the business's name is only a near miss.
    await staffUploadDocument(w.tabitha, { clientId: w.biz.id, category: "CLIENT_UPLOADS", visibility: "STAFF_ONLY", bytes: await linesPdf(["Pretend National Bank", "Account Verification", "To whom it may concern", "Account ending in 0042 is open and in good standing."]), originalName: "bank-letter.pdf" });
    const miss = await runOwnershipEvidenceTool(w.daria, w.biz.id);
    expect(miss.accounts[0]).toMatchObject({ status: "Not verified yet", nearMisses: [{ title: expect.stringMatching(/bank-letter/), kind: "bank account verification letter", lacks: "the business's name" }] });
    expect(String(miss.accounts[0].stillNeeded)).toMatch(/voided business check, a bank account verification letter, or any statement\. A December statement is not required\./);
    // A voided check: the account number only on the MICR line (routing, account, check number).
    await staffUploadDocument(w.tabitha, { clientId: w.biz.id, category: "OTHER", visibility: "STAFF_ONLY", bytes: await linesPdf(["LAKESIDE PRETEND BAKERY LLC", "Pretend National Bank", "VOID", "A123456789A 7700120042C 1001"]), originalName: "scan-0193.pdf" });
    const hit = await runOwnershipEvidenceTool(w.daria, w.biz.id);
    expect(hit.accounts[0]).toMatchObject({ status: "Verified (statement or bank records)", changedFrom: "Not verified yet" });
    expect(String(hit.accounts[0].note)).toMatch(/“scan-0193(\.pdf)?” \(voided business check\) prints Pretend National Bank, ••0042/);
  });

  it("an unverified account: the page re-checks ownership itself and lists each check, reports what the books actually hold for each month, and confirms no opening entry exists", async () => {
    const w = await world();
    // A stale earlier check left it NOT_CHECKED.
    await prisma.bookkeepingAccount.update({ where: { id: w.chk.id }, data: { ownershipStatus: "NOT_CHECKED", ownershipNote: "No readable statement for this account is on file yet.", ownershipCheckedAt: new Date() } });
    const [c] = await openingQueue(w.tabitha, 2025);
    const e = c.accounts[0];
    expect(e.ownership.status).toBe("NOT_CHECKED");
    expect(e.ownershipChecks?.filter((x) => !x.ok).map((x) => x.text)).toEqual([expect.stringMatching(/^Nothing on file ties ••0042 to the business's name/)]);
    expect(e.ownershipChecks?.filter((x) => x.ok)).toHaveLength(5);
    expect(e.months.find((m) => m.month === "2026-11")?.posting).toEqual({ rows: 2, posted: 0, waiting: 2, text: "0 of 2 transactions posted to the books; 2 waiting: Coetha posts only a verified account's transactions, and this account isn't verified yet." });
    expect(e.months.find((m) => m.month === "2026-03")?.posting.text).toBe("No transactions in the feed.");
    expect(e.opening).toMatchObject({ posted: false, entries: 0 });
    expect(e.yearEnd.basis).toBe("DERIVED");
  });

  it("Coetha's daily run checks an unverified account again before posting, so new evidence takes effect without anyone pressing anything", async () => {
    const w = await world();
    await setOwnerSwitch(w.tabitha, "coetha", true);
    await setOwnerSwitch(w.tabitha, "coethaAutoPost", true);
    await prisma.bookkeepingAccount.update({ where: { id: w.chk.id }, data: { ownershipStatus: "NOT_CHECKED", ownershipCheckedAt: new Date() } });
    await prisma.bookkeepingProfile.update({ where: { clientId: w.biz.id }, data: { bankingReference: [{ institution: "Pretend National Bank", ending: "0042", note: "" }] } });
    const { runDailyCoethaBookkeeping } = await import("@/lib/services/coetha-daily");
    await runDailyCoethaBookkeeping(new Date(), { clientIds: [w.biz.id], force: true });
    expect((await prisma.bookkeepingAccount.findUniqueOrThrow({ where: { id: w.chk.id } })).ownershipStatus).toBe("VERIFIED");
  });

  it("derives December 31 from the bank-reported balance, confirms it against the export's running balance, and says exactly what is still necessary", async () => {
    const w = await world();
    await upload(w, EXPORT_LINES(), "premier-history.pdf");
    await processNewStatements({ clientIds: [w.biz.id] });
    const e = await bankRecordsEvidence(w.biz.id, w.chk.id, 2025);
    expect([e.yearEnd.derivedCents, e.yearEnd.rowsAfter, e.yearEnd.proposal?.cents, e.yearEnd.basis]).toEqual([251229, 4, 251229, "CONFIRMED"]);
    expect(e.yearEnd.printed).toEqual([expect.objectContaining({ cents: 251229, agrees: true })]);
    expect(e.exports[0]).toMatchObject({ matched: 3, onlyInExportCount: 0, onlyInFeedCount: 0, reachesYearEnd: true });
    expect(e.daily).toMatchObject({ days: 2, breaks: [] });
    expect(e.history).toMatchObject({ rows: 7, first: "2025-12-02", gapMonths: expect.arrayContaining(["2026-02", "2026-10"]) });
    // November has a bank-reported month-end (Plaid's December 1 balance); January–October don't.
    expect(e.months.find((m) => m.month === "2026-11")?.bankReported?.cents).toBe(296229);
    expect(e.months.find((m) => m.month === "2026-10")?.why).toMatch(/nothing from the bank reports the 2026-10-31 balance/);
    expect(e.remaining.some((r) => /December 31/.test(r))).toBe(false);
    expect(e.remaining.find((r) => r.startsWith("To mark"))).toMatch(/2026-01, .*2026-10 reconciled, a balance the bank reports for each month-end is necessary/);
  });

  it("without a bank-printed figure the proposal is labelled derived and names the one document that would confirm it; a conflicting printed figure is shown, not hidden", async () => {
    const w = await world();
    await verifyAccount(null, w.chk.id); // no export: nothing ties the account to the business yet
    const e = await bankRecordsEvidence(w.biz.id, w.chk.id, 2025);
    expect([e.yearEnd.proposal?.cents, e.yearEnd.basis]).toEqual([251229, "DERIVED"]);
    expect(e.remaining.join(" ")).toMatch(/December 31: \$2,512\.29 is derived from Plaid's reported balance and the 4 transactions after it.*no transaction export is filed under this account.*running-balance column reaches December 31.*January 2026 statement/);

    const w2 = w;
    // The bank's own running balance says December 31 was $100.00 more than the feed implies.
    await upload(w2, EXPORT_LINES("2,612.29").map((l) => l.replace("2,612.29\u0000", "").replace("CUSTOMER A DEPOSIT 500.00 2,612.29", "CUSTOMER A DEPOSIT 500.00 2,712.29").replace("SUPPLY STORE 50.00 2,112.29", "SUPPLY STORE 50.00 2,212.29")), "other.pdf");
    await processNewStatements({ clientIds: [w.biz.id] });
    const c = await bankRecordsEvidence(w.biz.id, w.chk.id, 2025);
    expect(c.yearEnd.basis).toBe("CONFLICT");
    expect(c.remaining.join(" ")).toMatch(/differs from Plaid's balance rolled back through the feed/);
  });

  it("Tabitha's one-time Approve posts the opening as of January 1 from the figure she saw, sets the earlier rows aside (kept) and records the evidence; anyone else, or a changed figure, is refused", async () => {
    const w = await world();
    await upload(w, EXPORT_LINES(), "premier-history.pdf");
    await processNewStatements({ clientIds: [w.biz.id] });
    const q = await openingQueue(w.tabitha, 2025);
    expect(q.map((c) => [c.client, c.accounts[0].yearEnd.proposal?.cents])).toEqual([["Lakeside Pretend Bakery LLC", 251229]]);
    await expect(approveOpeningFromBankRecords(w.daria, w.biz.id, 2025, [{ registryId: w.chk.id, cents: 251229 }])).rejects.toThrow(/Only Tabitha/);
    await expect(approveOpeningFromBankRecords(w.tabitha, w.biz.id, 2025, [{ registryId: w.chk.id, cents: 250000 }])).rejects.toThrow(/changed since the page was opened/);
    const r = await approveOpeningFromBankRecords(w.tabitha, w.biz.id, 2025, [{ registryId: w.chk.id, cents: 251229 }]);
    expect(r).toMatchObject({ date: "2026-01-01", accounts: 1, priorRowsSetAside: 3 });
    expect((await prisma.ledgerBook.findUniqueOrThrow({ where: { clientId: w.biz.id } })).openingDate?.toISOString().slice(0, 10)).toBe("2026-01-01");
    expect(await prisma.bankTransaction.count({ where: { clientId: w.biz.id } })).toBe(7); // nothing deleted
    const log = await prisma.auditLog.findFirstOrThrow({ where: { action: "ledger.opening_from_bank_records" } });
    expect(log.details).toMatchObject({ date: "2026-01-01", accounts: [expect.objectContaining({ cents: 251229, basis: "CONFIRMED" })] });
    expect(await openingQueue(w.tabitha, 2025)).toEqual([]);
    await expect(approveOpeningFromBankRecords(w.tabitha, w.biz.id, 2025, [{ registryId: w.chk.id, cents: 251229 }])).rejects.toThrow(/already posted/);
  });

  it("a month reconciles to a balance the bank reported for its month-end (labelled bank records); a month with nothing reported stays open with the reason", async () => {
    const w = await world();
    await setOwnerSwitch(w.tabitha, "coetha", true);
    await setOwnerSwitch(w.tabitha, "coethaAutoPost", true);
    await upload(w, EXPORT_LINES(), "premier-history.pdf");
    await processNewStatements({ clientIds: [w.biz.id] });
    await approveOpeningFromBankRecords(w.tabitha, w.biz.id, 2025, [{ registryId: w.chk.id, cents: 251229 }]);
    const income = await prisma.ledgerAccount.findFirstOrThrow({ where: { clientId: w.biz.id, type: "INCOME" } });
    const expense = await prisma.ledgerAccount.findFirstOrThrow({ where: { clientId: w.biz.id, type: "EXPENSE" } });
    for (const t of await prisma.bankTransaction.findMany({ where: { clientId: w.biz.id, status: "UNREVIEWED" } })) await categorizeBankTransaction(w.tabitha, w.biz.id, t.id, { accountId: t.amountCents > 0 ? income.id : expense.id });

    const oct = await reconcileAccounts(w.tabitha, w.biz.id, { month: "2026-10" });
    expect(oct.accounts[0].statement).toMatch(/nothing from the bank reports the 2026-10-31 balance/);
    expect(oct.accounts[0].completed).toBeNull();
    const nov = await reconcileAccounts(w.tabitha, w.biz.id, { month: "2026-11" });
    expect(nov.accounts[0].completed).toMatch(/^Reconciled to bank records \(no statement\): the books agree to the cent with the balance the bank reported \(Plaid reported \$2,962\.29 on 2026-12-01/);
    const rec = await prisma.accountReconciliation.findUniqueOrThrow({ where: { bookkeepingAccountId_year_month: { bookkeepingAccountId: w.chk.id, year: 2026, month: 11 } } });
    expect([rec.status, rec.balanceSource, rec.endingBalanceCents]).toEqual(["APPROVED", "BANK_RECORDS", 296229]);
    expect((await prisma.accountReconciliation.findUniqueOrThrow({ where: { bookkeepingAccountId_year_month: { bookkeepingAccountId: w.chk.id, year: 2026, month: 10 } } })).status).not.toBe("APPROVED");
    const e = await bankRecordsEvidence(w.biz.id, w.chk.id, 2025);
    expect(e.months.find((m) => m.month === "2026-11")?.basis).toBe("Reconciled to bank records (no statement)");
  });

  it("the books don't agree with the bank-reported balance: the month isn't marked reconciled", async () => {
    const w = await world();
    await setOwnerSwitch(w.tabitha, "coetha", true);
    await setOwnerSwitch(w.tabitha, "coethaAutoPost", true);
    await upload(w, EXPORT_LINES(), "premier-history.pdf");
    await processNewStatements({ clientIds: [w.biz.id] });
    await approveOpeningFromBankRecords(w.tabitha, w.biz.id, 2025, [{ registryId: w.chk.id, cents: 251229 }]);
    // November's deposit isn't posted yet.
    const nov = await reconcileAccounts(w.tabitha, w.biz.id, { month: "2026-11" });
    expect(nov.accounts[0].completed).toBeNull();
    expect((await prisma.accountReconciliation.findUniqueOrThrow({ where: { bookkeepingAccountId_year_month: { bookkeepingAccountId: w.chk.id, year: 2026, month: 11 } } })).status).toBe("IN_PROGRESS");
  });
});

describe("what Coetha sees and does for an account without statements", () => {
  it("bank_records_status separates ownership, the opening balance and month-end evidence, quotes the dated bank balance, and tells duplicate registrations from duplicate records", async () => {
    const { runBankRecordsTool } = await import("@/lib/services/bank-records");
    const w = await world();
    // A second registration for ••0042 on another GL (inactive), with no rows of its own: a duplicate REGISTRATION.
    const { addAccount } = await import("@/lib/services/ledger");
    const other = await addAccount(w.daria, w.biz.id, { code: "1019", name: "Checking (old)", type: "ASSET", subtype: "BANK" });
    await prisma.bookkeepingAccount.create({ data: { clientId: w.biz.id, institution: "Pretend National Bank", accountType: "CHECKING", last4: "0042", ledgerAccountId: other.id, active: false } });
    let r = await runBankRecordsTool(w.biz.id);
    const a = r.accounts[0];
    expect(a.ownership.status).toBe("NOT_CHECKED");
    expect(a.ownership.missing).toEqual([expect.stringMatching(/^Nothing on file ties ••0042 to the business's name/)]);
    expect(a.latestBankBalance).toEqual({ amount: "$2,947.29", asOf: "2026-12-04", source: "Plaid (bank-reported)" });
    expect(a.openingBalance).toMatchObject({ december31: "$2,512.29", basis: "DERIVED", independentlyConfirmed: false, openingEntryInJournal: null });
    expect(a.months.find((m) => m.month === "2026-11")).toMatchObject({ reconciliationEvidence: "available" });
    expect(a.months.find((m) => m.month === "2026-10")?.reconciliationEvidence).toBe("missing (doesn't block posting)");
    expect(a.glDuplicates?.verdict).toMatch(/^Duplicate REGISTRATION only/);
    expect(r.rule).toMatch(/Three separate problems/);
    // The same Plaid transaction also stored under 1010: duplicate RECORDS.
    const t = await prisma.bankTransaction.findFirstOrThrow({ where: { clientId: w.biz.id, providerId: "fx-4" } });
    await prisma.bankTransaction.create({ data: { clientId: w.biz.id, accountId: other.id, date: t.date, amountCents: t.amountCents, description: t.description, fingerprint: "fictional-copy", source: "PLAID", providerId: "fx-4", providerAccountId: "p-chk" } });
    r = await runBankRecordsTool(w.biz.id);
    expect(r.accounts[0].glDuplicates).toMatchObject({ sameTransactionUnderTwoGls: 1, verdict: expect.stringMatching(/^Duplicate transaction RECORDS/) });
    // Nothing was deactivated or deleted.
    expect(await prisma.ledgerAccount.count({ where: { clientId: w.biz.id, code: { in: ["1019"] }, active: true } })).toBe(1);
  });

  it("Tabitha's hold is on the row itself: held rows survive renumbering, can't be posted, and are released only by her", async () => {
    const { runHoldRowsTool } = await import("@/lib/services/coetha-decisions");
    const w = await world();
    const r = await runHoldRowsTool(w.tabitha, w.biz.id, { refs: ["W2", "W5"], reason: "Keep as exceptions until identified." });
    expect(r).toMatchObject({ held: true, rows: [{ ref: "W2", done: true, date: "2025-12-05", amount: "$500.00" }, { ref: "W5", done: true, date: "2026-11-10" }] });
    expect(await runHoldRowsTool(w.daria, w.biz.id, { refs: ["W1"] })).toEqual({ error: "Only Tabitha holds or releases rows." });
    const held = await prisma.bankTransaction.findFirstOrThrow({ where: { clientId: w.biz.id, providerId: "fx-4" } });
    expect(held.flag).toBe("HELD");
    // Earlier rows post: the numbers shift, the hold stays on the same transaction.
    const income = await prisma.ledgerAccount.findFirstOrThrow({ where: { clientId: w.biz.id, type: "INCOME" } });
    const first = await prisma.bankTransaction.findFirstOrThrow({ where: { clientId: w.biz.id, providerId: "fx-0" } });
    await categorizeBankTransaction(w.tabitha, w.biz.id, first.id, { accountId: income.id });
    expect((await prisma.bankTransaction.findUniqueOrThrow({ where: { id: held.id } })).flag).toBe("HELD");
    await expect(categorizeBankTransaction(w.tabitha, w.biz.id, held.id, { accountId: income.id })).rejects.toThrow(/holding this transaction/);
  });

  it("payroll posts automatically only with the month's payroll report on file and the tax classification set", async () => {
    const { postingException } = await import("@/lib/services/coetha-daily");
    const w = await world();
    const row = { id: "r", date: new Date("2026-11-14T00:00:00Z"), amountCents: -250000, description: "ADP WAGE PAY", providerId: null, accountId: w.gl };
    const target = { id: "t", code: "6600", name: "Payroll Wages", type: "EXPENSE", subtype: null };
    const ctx = { twins: new Map(), classified: true };
    expect((await postingException(w.biz.id, row, target, { ...ctx, payrollReport: async () => false }))?.reason).toMatch(/no payroll report \(ADP register or journal\) for 2026-11 is on file/);
    expect(await postingException(w.biz.id, row, target, { ...ctx, payrollReport: async () => true })).toBeNull();
    expect((await postingException(w.biz.id, row, target, { ...ctx, classified: false, payrollReport: async () => true }))?.reason).toMatch(/tax classification isn't set/);
    // The owner isn't assumed to be on W-2 payroll: officer wages only for an S corporation.
    const officer = { ...target, code: "6610", name: "Officer Compensation" };
    expect((await postingException(w.biz.id, row, officer, { ...ctx, classification: "SCHEDULE_C", payrollReport: async () => true }))?.reason).toMatch(/owner isn't paid W-2 wages; the owner's pay is an owner draw/);
    expect((await postingException(w.biz.id, row, officer, { ...ctx, classification: "FORM_1065", payrollReport: async () => true }))?.reason).toMatch(/partner draw or guaranteed payment/);
    expect(await postingException(w.biz.id, row, officer, { ...ctx, classification: "FORM_1120S", payrollReport: async () => true })).toBeNull();
    expect(await postingException(w.biz.id, row, { ...target, name: "Owner Draws", type: "EQUITY" }, { ...ctx, classification: "SCHEDULE_C", payrollReport: async () => true })).toBeNull();
  });

  it("compare_bank_rows confirms an exact duplicate only by the same permanent bank transaction ID, holds the copy durably for Tabitha, and deletes nothing", async () => {
    const { runCompareRowsTool } = await import("@/lib/services/coetha-decisions");
    const w = await world();
    // The same Plaid transaction stored again under a second GL (a duplicate registration), and a look-alike with its own ID.
    const second = await prisma.ledgerAccount.create({ data: { clientId: w.biz.id, code: "1019", name: "Checking (second registration)", type: "ASSET", subtype: "BANK" } });
    const orig = await prisma.bankTransaction.findFirstOrThrow({ where: { clientId: w.biz.id, providerId: "fx-4" } });
    await prisma.bankTransaction.create({ data: { clientId: w.biz.id, accountId: second.id, date: orig.date, amountCents: orig.amountCents, description: orig.description, fingerprint: "copy-1", source: "PLAID", providerId: "fx-4", providerAccountId: "p-chk" } });
    await prisma.bankTransaction.create({ data: { clientId: w.biz.id, accountId: w.gl, date: orig.date, amountCents: orig.amountCents, description: orig.description, fingerprint: "lookalike", source: "PLAID", providerId: "fx-other", providerAccountId: "p-chk" } });
    const waiting = await prisma.bankTransaction.findMany({ where: { clientId: w.biz.id, status: "UNREVIEWED" }, orderBy: [{ date: "asc" }, { id: "asc" }] });
    const ref = (pred: (t: (typeof waiting)[number]) => boolean) => `W${waiting.findIndex(pred) + 1}`;
    const W = { orig: ref((t) => t.id === orig.id), copy: ref((t) => t.fingerprint === "copy-1"), look: ref((t) => t.fingerprint === "lookalike") };
    expect(await runCompareRowsTool(w.daria, w.biz.id, { pairs: [{ ref: W.copy, of: W.orig }], hold: true })).toEqual({ error: "Only Tabitha holds rows. Run it without hold to compare." });
    const r = await runCompareRowsTool(w.tabitha, w.biz.id, { pairs: [{ ref: W.copy, of: W.orig }, { ref: W.look, of: W.orig }], hold: true });
    expect(r).toMatchObject({ pairs: [{ verdict: "EXACT_DUPLICATE", held: true, copy: { gl: "1019 Checking (second registration)", bankTransactionId: "…fx-4" } }, { verdict: "SAME_DETAILS_DIFFERENT_ID", held: false }] });
    const copy = await prisma.bankTransaction.findFirstOrThrow({ where: { fingerprint: "copy-1" } });
    expect(copy).toMatchObject({ flag: "HELD", status: "UNREVIEWED" });
    expect(copy.flagNote).toMatch(/^Exact duplicate copy of 2026-11-10 \$50\.00 under \d+ \(same bank transaction ID …fx-4\)\. Held by Tabitha; not deleted\./);
    expect((await prisma.bankTransaction.findFirstOrThrow({ where: { fingerprint: "lookalike" } })).flag).toBeNull();
    expect(await prisma.bankTransaction.count({ where: { clientId: w.biz.id } })).toBe(9);
    // Asking again: already held, nothing changes.
    const again = await runCompareRowsTool(w.tabitha, w.biz.id, { pairs: [{ ref: W.copy, of: W.orig }], hold: true });
    expect(again).toMatchObject({ pairs: [{ verdict: "EXACT_DUPLICATE", held: "already held" }] });
  });
});
