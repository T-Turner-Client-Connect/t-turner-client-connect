import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeUser, managed, prisma, resetDb } from "./db";
import { createClient } from "@/lib/services/clients";
import { saveProfile } from "@/lib/services/bookkeeping-clients";
import { categorizeBankTransaction, setupLedger } from "@/lib/services/ledger";
import { registerAccount } from "@/lib/services/bank-accounts";
import { dashboardFigures } from "@/lib/services/dashboard-figures";
import { prepareStatementsFromBooks } from "@/lib/services/coetha-statements";
import { monthlyChecklist } from "@/lib/services/monthly-workflow";

// Fictional business, bank feed and transactions only.
beforeEach(async () => {
  await resetDb();
  vi.stubEnv("MALWARE_SCAN_URL", "https://scanner.test/scan");
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ clean: true }), { status: 200 }));
});

async function world() {
  const tabitha = await makeUser("ADMIN", "Tabitha");
  await prisma.ownerAccess.create({ data: { userId: tabitha.id, isPrimary: true } });
  const biz = await createClient(tabitha, { businessName: "Maple Pretend Agency LLC", clientType: "BUSINESS", status: "ACTIVE" });
  await managed(biz.id);
  await saveProfile(tabitha, biz.id, { active: true, frequency: "MONTHLY", payroll: false });
  await setupLedger(tabitha, biz.id, { basis: "CASH" });
  const cash = await prisma.ledgerAccount.findFirstOrThrow({ where: { clientId: biz.id, code: "1000" } });
  const income = await prisma.ledgerAccount.findFirstOrThrow({ where: { clientId: biz.id, type: "INCOME" } });
  const expense = await prisma.ledgerAccount.findFirstOrThrow({ where: { clientId: biz.id, type: "EXPENSE" } });
  await registerAccount(tabitha, biz.id, { institution: "Pretend Bank", accountType: "CHECKING", last4: "5502", gl: cash.id } as never);
  const conn = (itemId: string, status: string, accounts: Record<string, unknown>[]) => prisma.bankConnection.create({ data: { clientId: biz.id, itemId, accessTokenEnc: "", environment: "PRODUCTION", status, institutionName: "Pretend Bank", authorizedByName: "Pat", authorizationMethod: "CLIENT_PRESENT", consentVersion: "1", connectedById: tabitha.id, lastSuccessAt: new Date("2026-12-07T15:00:00Z"), accounts: { create: accounts as never } } });
  // The account in use: the bank reports $23,209.04 posted, $23,000.00 available.
  await conn("item-live", "ACTIVE", [{ providerAccountId: "chk-live", name: "Business Checking", mask: "5502", type: "depository", subtype: "checking", ledgerAccountId: cash.id, currentBalanceCents: 2_320_904, availableBalanceCents: 2_300_000, balanceAsOf: new Date("2026-12-07T15:00:00Z") },
    // Seen on the bank login but not used by the books: not counted.
    { providerAccountId: "sav-unused", name: "Savings", mask: "7788", type: "depository", subtype: "savings", ledgerAccountId: null, currentBalanceCents: 9_999_999 }]);
  // The same account on an old, disconnected login: not counted.
  await conn("item-old", "DISCONNECTED", [{ providerAccountId: "chk-old", name: "CHECKING", mask: "5502", type: "depository", subtype: "checking", ledgerAccountId: null, currentBalanceCents: 25_958_766 }]);
  const run = await prisma.coethaRun.create({ data: { clientId: biz.id, trigger: "DAILY", model: "test", status: "OK", inputHash: "x" } });
  let i = 0;
  const row = async (date: string, cents: number, desc: string, extra: Record<string, unknown> = {}) =>
    prisma.bankTransaction.create({ data: { clientId: biz.id, accountId: cash.id, date: new Date(`${date}T00:00:00Z`), amountCents: cents, description: desc, fingerprint: `fp-${i++}`, source: "PLAID", ...extra } as never });
  // November: a deposit posted; expenses not posted yet (one categorized, one not), one held, one flagged, one excluded copy.
  const dep = await row("2026-11-05", 2_740_281, "CUSTOMER DEPOSIT");
  await categorizeBankTransaction(tabitha, biz.id, dep.id, { accountId: income.id });
  const exp1 = await row("2026-11-10", -150_000, "RENT");
  await prisma.coethaProposal.create({ data: { clientId: biz.id, runId: run.id, kind: "CATEGORY", status: "PROPOSED", bankTransactionId: exp1.id, confidence: 0.6, reason: "fictional", model: "test", inputHash: "x", payload: { accountId: expense.id } as never } });
  await row("2026-11-12", -42_000, "SUPPLY STORE");
  await row("2026-11-14", -90_000, "TRANSFER W849", { flag: "HELD", flagNote: "Keep as exception." });
  await row("2026-11-15", -8_000, "COFFEE", { flag: "POSSIBLE_DUPLICATE" });
  await row("2026-11-15", -8_000, "COFFEE (copy)", { status: "EXCLUDED", excludedReason: "Duplicate copy" });
  // October: one posted expense.
  const oct = await row("2026-10-03", -106_768, "SOFTWARE");
  await categorizeBankTransaction(tabitha, biz.id, oct.id, { accountId: expense.id });
  return { tabitha, biz, cash };
}

describe("the dashboard's figures come from their real sources, with their completeness", () => {
  it("bank balance is the bank-reported balance of the account in use (date, available, pending), never the books' cash; unused and disconnected feeds aren't counted", async () => {
    const w = await world();
    const f = await dashboardFigures(w.biz.id, "2026-11");
    expect(f.bank).toMatchObject({ currentCents: 2_320_904, availableCents: 2_300_000, pendingCents: -20_904, asOf: "2026-12-07T15:00:00.000Z", sandbox: false });
    expect(f.bank.accounts).toHaveLength(1);
    // Books cash: posted entries only (the deposit less October's expense), shown separately and marked incomplete.
    expect(f.books).toMatchObject({ cents: 2_740_281 - 106_768, complete: false });
    expect(f.books!.why.join("; ")).toMatch(/4 bank transactions through 2026-11 not posted yet/);
    expect(f.books!.why.join("; ")).toMatch(/0 of 1 account reconciled/);
  });

  it("the month's P&L is marked incomplete while transactions are unposted or an account is unreconciled", async () => {
    const w = await world();
    const f = await dashboardFigures(w.biz.id, "2026-11");
    expect(f.pnl.complete).toBe(false);
    expect(f.pnl.why[0]).toBe("1 of 5 bank transactions for 2026-11 posted; 4 not yet");
  });

  it("every transaction is counted once, in one bucket", async () => {
    const w = await world();
    const f = await dashboardFigures(w.biz.id, "2026-11");
    expect(f.rows.month).toEqual({ total: 6, posted: 1, excluded: 1, held: 1, flagged: 1, classified: 1, unclassified: 1 });
    const m = f.rows.month;
    expect(m.posted + m.excluded + m.held + m.flagged + m.classified + m.unclassified).toBe(m.total);
    expect(f.rows.all).toMatchObject({ total: 7, posted: 2 });
    // Coetha reads the same figures.
    const { runBankRecordsTool } = await import("@/lib/services/bank-records");
    const c = await runBankRecordsTool(w.biz.id);
    expect(c.dashboard?.bank.currentCents).toBe(2_320_904);
    expect(c.dashboard?.rows.all).toEqual(f.rows.all);
  });

  it("statements for an unreconciled month are drafts: never 'Prepared' or ready for approval", async () => {
    const w = await world();
    await prepareStatementsFromBooks(w.tabitha, w.biz.id, "2026-11");
    const c = await monthlyChecklist(w.biz.id, 2026, 11, { today: "2026-12-07" });
    expect(c.items.find((x) => x.key === "PREPARED")).toMatchObject({ state: "IN_PROGRESS", pill: "Draft — unreconciled" });
    expect(c.items.find((x) => x.key === "APPROVAL")).toMatchObject({ state: "NOT_DUE", pill: "Not ready — draft" });
  });
});
