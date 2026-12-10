import { beforeEach, describe, expect, it } from "vitest";
import { makeUser, managed, prisma, resetDb } from "./db";
import { createClient } from "@/lib/services/clients";
import { postOpeningBalances, setupLedger } from "@/lib/services/ledger";
import { enterStatementBalances, registerAccount } from "@/lib/services/bank-accounts";
import { addBankActivity } from "@/lib/services/coetha-bank-activity";
import { prepareDecisions } from "@/lib/services/coetha-decisions";
import { listWaitingRows, recordsSnapshot, runRecordsTool, searchBankTransactions } from "@/lib/services/coetha-records-view";
import { idsForRefs } from "@/lib/services/waiting-rows";

// Fictional business, banks and figures only.
beforeEach(async () => {
  await resetDb();
});

const PRIOR_YEAR_ROWS = 1050;

async function setup() {
  const tabitha = await makeUser("ADMIN", "Tabitha");
  await prisma.ownerAccess.create({ data: { userId: tabitha.id, isPrimary: true } });
  const biz = await createClient(tabitha, { businessName: "Pretend Falafel Corner LLC", clientType: "BUSINESS", status: "ACTIVE" });
  await managed(biz.id);
  await setupLedger(tabitha, biz.id, { basis: "CASH" });
  const checking = await prisma.ledgerAccount.findFirstOrThrow({ where: { clientId: biz.id, code: "1000" } });
  // A second bank GL holding the prior year's rows (the opening is posted on 1000 only).
  const older = await prisma.ledgerAccount.create({ data: { clientId: biz.id, code: "1010", name: "Example Harbor Bank Checking (old feed)", type: "ASSET", subtype: "BANK" } });
  const day = (i: number) => new Date(Date.UTC(2025, 0, 1) + (i % 365) * 86_400_000);
  await prisma.bankTransaction.createMany({
    data: Array.from({ length: PRIOR_YEAR_ROWS }, (_, i) => ({ clientId: biz.id, accountId: older.id, date: day(i), amountCents: -(1000 + i), description: `PRIOR YEAR VENDOR ${i + 1}`, fingerprint: `py-${i}` })),
  });
  const jan = [
    { date: "2026-01-02", description: "CHECK 501", amountCents: -25000 },
    { date: "2026-01-02", description: "CHECK 502", amountCents: -25000 },
    { date: "2026-01-02", description: "CARD SALES DEPOSIT", amountCents: 40000 },
    { date: "2026-01-15", description: "SPICE SUPPLIER", amountCents: -12345 },
    { date: "2026-01-31", description: "BANK SERVICE FEE", amountCents: -1500 },
  ];
  await prisma.bankTransaction.createMany({ data: [...jan, { date: "2026-02-03", description: "FEBRUARY RENT", amountCents: -90000 }].map((r, i) => ({ clientId: biz.id, accountId: checking.id, date: new Date(`${r.date}T00:00:00Z`), amountCents: r.amountCents, description: r.description, fingerprint: `cur-${i}` })) });
  const row = (description: string) => prisma.bankTransaction.findFirstOrThrow({ where: { clientId: biz.id, description } });
  return { tabitha, biz, checking, older, row };
}

describe("Coetha's waiting list past 1,000 rows", () => {
  it("lists a page of only January 2026 rows, with the total, ids and W-references that resolve past row 1,000", async () => {
    const s = await setup();
    const page = await listWaitingRows(s.biz.id, { from: "2026-01-01", to: "2026-01-31" });
    expect(page.total).toBe(5);
    expect(page.rows.map((r) => r.date)).toEqual(["2026-01-02", "2026-01-02", "2026-01-02", "2026-01-15", "2026-01-31"]);
    expect(page.rows.every((r) => r.id && r.ref)).toBe(true);
    // The January rows come after the 1,050 prior-year rows, so their references are past W1000.
    const first = page.rows[0];
    expect(first.ref).toBe(`W${PRIOR_YEAR_ROWS + 1}`);
    expect((await idsForRefs(s.biz.id, [first.ref!])).get(first.ref!)).toBe(first.id);

    // Paging and the account filter, with the total on every page.
    const p1 = await listWaitingRows(s.biz.id, { account: "1000", limit: 2 });
    const p2 = await listWaitingRows(s.biz.id, { account: "1000", limit: 2, offset: 2 });
    expect([p1.total, p2.total]).toEqual([6, 6]);
    expect((p1 as { next?: string }).next).toMatch(/offset 2/);
    expect(new Set([...p1.rows, ...p2.rows].map((r) => r.id)).size).toBe(4);
    expect((await listWaitingRows(s.biz.id, { account: "8888" })).note).toMatch(/No account/);
    // The same tool through Coetha's dispatcher.
    expect(await runRecordsTool(s.biz.id, "list_waiting_rows", { from: "2026-01-01", to: "2026-01-31" })).toMatchObject({ total: 5 });

    // The snapshot names each row's id and points to the paged list for the rest.
    const snap = await recordsSnapshot(s.tabitha, s.biz.id);
    expect(snap.waitingRows).toHaveLength(1000);
    expect(snap.waitingRows[0]).toHaveProperty("id");
    expect(snap.counts.note).toMatch(/list_waiting_rows/);
  });

  it("search returns each match's id and W-reference", async () => {
    const s = await setup();
    const res = await searchBankTransactions(s.biz.id, { text: "CHECK 50" } as never);
    expect(res.total).toBe(2);
    const check501 = await s.row("CHECK 501");
    expect(res.rows.find((r) => r.id === check501.id)?.ref).toBe(`W${PRIOR_YEAR_ROWS + 1}`);
  });

  it("posts by id or by a W-reference past 1,000; by date, amount and check number only when exactly one row matches", async () => {
    const s = await setup();
    const fee = await s.row("BANK SERVICE FEE");
    const spice = await s.row("SPICE SUPPLIER");
    const r = await prepareDecisions(s.tabitha, s.biz.id, [
      { type: "post_bank_row", bankTransactionId: fee.id, accountCode: "6300" },
      { type: "post_bank_row", ref: `W${PRIOR_YEAR_ROWS + 4}`, date: "2026-01-15", amount: -123.45, accountCode: "6300" },
      { type: "post_bank_row", date: "2026-01-02", amount: -250, checkNumber: "502", accountCode: "6300" },
      { type: "post_bank_row", date: "2026-01-02", amount: -250, accountCode: "6300" },
      { type: "post_bank_row", date: "2026-01-02", amount: -250, checkNumber: "777", accountCode: "6300" },
    ], "chat");
    expect(r.map((x) => x.ok)).toEqual([true, true, true, false, false]);
    expect(r[3].message).toMatch(/2 waiting bank rows match/);
    expect(r[4].message).toMatch(/No waiting bank row matches/);
    const drafted = await prisma.coethaProposal.findMany({ where: { clientId: s.biz.id, status: "PROPOSED" }, select: { bankTransactionId: true } });
    const check502 = await s.row("CHECK 502");
    expect(drafted.map((d) => d.bankTransactionId).sort()).toEqual([fee.id, spice.id, check502.id].sort());
  });

  it("once the opening balance is approved, earlier rows on every account leave the waiting list, stay in history as prior period, and the status reads approved", async () => {
    const s = await setup();
    expect((await recordsSnapshot(s.tabitha, s.biz.id)).openingBalance).toMatchObject({ approved: false });
    await postOpeningBalances(s.tabitha, s.biz.id, { date: "2026-01-01", balances: [{ accountId: s.checking.id, amount: "1538.07" }] }, { priorBankRows: "setAside" });
    // The prior-year rows on the other GL are still UNREVIEWED in the database: nothing was changed or deleted.
    expect(await prisma.bankTransaction.count({ where: { accountId: s.older.id, status: "UNREVIEWED" } })).toBe(PRIOR_YEAR_ROWS);

    const snap = await recordsSnapshot(s.tabitha, s.biz.id);
    expect(snap.counts.waitingTotal).toBe(6);
    expect(snap.waitingRows.map((w) => w.ref)).toEqual(["W1", "W2", "W3", "W4", "W5", "W6"]);
    expect(snap.counts.priorPeriodUnposted).toBe(PRIOR_YEAR_ROWS);
    expect(snap.openingBalance).toMatchObject({ approved: true, openingDate: "2026-01-01", balanceAsOf: "2025-12-31" });
    expect(snap.openingBalance.status).toMatch(/Never report it as awaiting approval/);

    const page = await listWaitingRows(s.biz.id, {});
    expect(page.total).toBe(6);
    const prior = await searchBankTransactions(s.biz.id, { text: "PRIOR YEAR VENDOR 1" } as never);
    expect(prior.rows[0].status).toMatch(/prior period/);
    expect(prior.rows[0].ref).toBeUndefined();
    // A prior-period row can't be posted, by id or otherwise.
    const old = await s.row("PRIOR YEAR VENDOR 1");
    const r = await prepareDecisions(s.tabitha, s.biz.id, [{ type: "post_bank_row", bankTransactionId: old.id, accountCode: "6300" }], "chat");
    expect(r[0].ok).toBe(false);
  });
});

describe("Coetha's duplicate check names the row already on file", () => {
  it("returns the existing row's id when bank activity repeats rows already in the books", async () => {
    const tabitha = await makeUser("ADMIN", "Tabitha");
    await prisma.ownerAccess.create({ data: { userId: tabitha.id, isPrimary: true } });
    const biz = await createClient(tabitha, { businessName: "Pretend Lakeside Supply LLC", clientType: "BUSINESS", status: "ACTIVE" });
    await managed(biz.id);
    await setupLedger(tabitha, biz.id, { basis: "CASH" });
    const chk = await registerAccount(tabitha, biz.id, { institution: "Example Community Bank", accountType: "CHECKING", nickname: "Operating", last4: "4321", gl: "NEW" });
    await enterStatementBalances(tabitha, biz.id, chk.id, 2026, 10, { beginning: "900.00", ending: "1000.00" });
    const WEEK = [
      { date: "2026-11-02", description: "DEPOSIT MOBILE", amount: 500 },
      { date: "2026-11-03", description: "OFFICE SUPPLY STORE", amount: -42.15 },
    ];
    const first = await addBankActivity(tabitha, biz.id, { account: "4321", starting_balance: 1000, ending_balance: 1457.85, transactions: WEEK });
    expect(first).toMatchObject({ entered: true, added: 2 });
    const ids = (first as { newRows: { bankTransactionId: string; description: string }[] }).newRows;
    const again = await addBankActivity(tabitha, biz.id, { account: "4321", starting_balance: 1000, ending_balance: 1457.85, transactions: WEEK });
    expect(again).toMatchObject({ entered: true, added: 0, alreadyInBooks: 2 });
    const already = (again as { alreadyInBooksRows: { bankTransactionId: string; description: string }[] }).alreadyInBooksRows;
    expect(already.map((a) => a.bankTransactionId).sort()).toEqual(ids.map((n) => n.bankTransactionId).sort());
    expect(await prisma.bankTransaction.count({ where: { clientId: biz.id } })).toBe(2);
  });
});
