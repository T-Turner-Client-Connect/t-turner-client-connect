import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeUser, prisma, resetDb } from "./db";
import { createClient } from "@/lib/services/clients";
import { saveProfile } from "@/lib/services/bookkeeping-clients";
import { categorizeBankTransaction, setupLedger } from "@/lib/services/ledger";
import { completeBankLink, mapBankAccount, syncConnection } from "@/lib/services/banking";
import { monitorConnectionAccount, registerAccount } from "@/lib/services/bank-accounts";
import { consolidateBankAccount } from "@/lib/services/bank-consolidation";

/**
 * One bank account is entered once (fictional data throughout): a new sign-in to an account already
 * connected reconnects that connection, an account can't be registered twice or fed into two GLs,
 * and an account already recorded twice is consolidated to one GL without deleting anything.
 */

// What the fictional bank returns: each sign-in is a new Plaid login with new account IDs.
let signIn = 0;
let history: { transaction_id: string; account_id: string; date: string; amount: number; name: string; pending: boolean }[] = [];
const removed: string[] = [];
beforeEach(async () => {
  await resetDb();
  signIn = 0; history = []; removed.length = 0;
  process.env.PLAID_CLIENT_ID = "fictional-client-id";
  process.env.PLAID_SECRET = "fictional-sandbox-secret";
  process.env.PLAID_ENV = "sandbox";
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: { body?: string }) => {
    const u = new URL(url);
    const body = init?.body ? JSON.parse(init.body) : {};
    const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
    switch (u.pathname) {
      case "/item/public_token/exchange": signIn++; return json({ access_token: `access-sandbox-${signIn}`, item_id: `item-${signIn}` });
      case "/accounts/get": return json({ accounts: [{ account_id: `chk-${body.access_token.split("-").pop()}`, name: "Business Checking", mask: "5502", type: "depository", subtype: "checking", balances: { current: 1000 } }], item: {} });
      case "/item/get": return json({ item: { institution_id: "ins_fictional", products: ["transactions"], consented_products: ["transactions"] } });
      case "/item/remove": removed.push(body.access_token); return json({ request_id: "r" });
      case "/transactions/sync": {
        const n = body.access_token.split("-").pop();
        return json({ added: history.filter((t) => t.account_id === `chk-${n}`), modified: [], removed: [], next_cursor: `c-${n}`, has_more: false, accounts: [] });
      }
      default: return json({});
    }
  }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  for (const k of ["PLAID_CLIENT_ID", "PLAID_SECRET", "PLAID_ENV"]) delete process.env[k];
});

async function world() {
  const tabitha = await makeUser("ADMIN", "Tabitha");
  await prisma.ownerAccess.create({ data: { userId: tabitha.id, isPrimary: true } });
  const daria = await makeUser("STAFF", "Daria");
  const biz = await createClient(tabitha, { businessName: "Riverbend Pretend Agency LLC", clientType: "BUSINESS", status: "ACTIVE", assignedToId: daria.id });
  await saveProfile(tabitha, biz.id, { active: true, frequency: "MONTHLY", payroll: false });
  await setupLedger(daria, biz.id, { basis: "CASH" });
  const chk = await registerAccount(daria, biz.id, { institution: "Pretend Bank of the South", accountType: "CHECKING", last4: "5502" });
  const link = () => completeBankLink(daria, biz.id, { publicToken: "tok", authorizedByName: "Pat Pretend", authorizationMethod: "CLIENT_PRESENT", institutionName: "Pretend Bank of the South", confirmed: true });
  const conn = await link();
  await monitorConnectionAccount(daria, biz.id, conn.accounts[0].id, chk.id);
  const gl = (await prisma.bookkeepingAccount.findUniqueOrThrow({ where: { id: chk.id } })).ledgerAccountId!;
  return { tabitha, daria, biz, chk, conn, gl, link };
}

const txn = (n: number, id: string, date: string, amount: number, name: string) => ({ transaction_id: `t${n}-${id}`, account_id: `chk-${n}`, date, amount, name, pending: false });

describe("an account is entered only once", () => {
  it("a new sign-in to an account already connected reconnects that connection: no second connection, and the history the bank sends again links to the rows already stored", async () => {
    const w = await world();
    history = [txn(1, "a", "2026-11-03", 12.5, "CARD FEE"), txn(1, "b", "2026-11-03", 12.5, "CARD FEE"), txn(1, "c", "2026-11-09", -400, "CUSTOMER DEPOSIT")];
    await syncConnection(w.conn.id, "MANUAL");
    expect(await prisma.bankTransaction.count({ where: { clientId: w.biz.id } })).toBe(3);

    // The client signs in again through "Connect a bank" instead of Reconnect.
    history.push(txn(2, "a", "2026-11-03", 12.5, "CARD FEE"), txn(2, "b", "2026-11-03", 12.5, "CARD FEE"), txn(2, "c", "2026-11-09", -400, "CUSTOMER DEPOSIT"), txn(2, "d", "2026-12-01", 30, "SUPPLIES"));
    const again = await w.link();
    expect(again.id).toBe(w.conn.id);
    expect(await prisma.bankConnection.count({ where: { clientId: w.biz.id } })).toBe(1);
    expect(again).toMatchObject({ itemId: "item-2", status: "ACTIVE" });
    expect(again.accounts).toHaveLength(1);
    expect(again.accounts[0]).toMatchObject({ providerAccountId: "chk-2", ledgerAccountId: w.gl });
    expect(removed).toEqual(["access-sandbox-1"]); // the superseded login is removed at the bank
    await syncConnection(w.conn.id, "MANUAL");
    const rows = await prisma.bankTransaction.findMany({ where: { clientId: w.biz.id }, orderBy: { date: "asc" } });
    expect(rows).toHaveLength(4); // the three already stored + the one new transaction; both identical fees kept
    expect(rows.filter((r) => r.providerId?.startsWith("t2-")).length).toBe(4);
    expect(new Set(rows.map((r) => r.accountId))).toEqual(new Set([w.gl]));
    expect(await prisma.auditLog.count({ where: { action: "banking.reconnected", entityId: w.conn.id } })).toBe(1);
  });

  it("the same account can't be registered twice or fed into a second GL", async () => {
    const w = await world();
    await expect(registerAccount(w.daria, w.biz.id, { institution: "PRETEND BANK OF THE SOUTH", accountType: "CHECKING", last4: "5502" })).rejects.toThrow(/already registered .*An account is entered only once/);
    // A second connection already in the books from before this change (fictional): it can't feed another GL.
    const other = await prisma.ledgerAccount.create({ data: { clientId: w.biz.id, code: "1019", name: "Checking 2", type: "ASSET", subtype: "BANK" } });
    const c2 = await prisma.bankConnection.create({ data: { clientId: w.biz.id, itemId: "item-old", accessTokenEnc: "", environment: "SANDBOX", institutionName: "Pretend Bank of the South", authorizedByName: "Pat", authorizationMethod: "CLIENT_PRESENT", consentVersion: "1", connectedById: w.daria.id, accounts: { create: [{ providerAccountId: "chk-old", name: "Checking", mask: "5502", type: "depository", subtype: "checking" }] } }, include: { accounts: true } });
    await expect(mapBankAccount(w.daria, w.biz.id, c2.accounts[0].id, other.id)).rejects.toThrow(/ending 5502 already feeds .*One bank account is recorded under one GL only/);
  });
});

describe("an account already recorded under two GLs (connected twice before this change)", () => {
  async function twice() {
    const w = await world();
    // The first connection's history under the registry's GL, the earliest rows posted.
    history = [txn(1, "a", "2026-01-05", -500, "CUSTOMER DEPOSIT"), txn(1, "b", "2026-01-20", 25, "BANK FEE"), txn(1, "c", "2026-02-10", 40, "SUPPLY STORE"), txn(1, "e", "2026-02-11", 7, "PARKING")];
    await syncConnection(w.conn.id, "MANUAL");
    // The second connection (the same account): created as it was before this change, mapped to a second GL.
    const gl2 = await prisma.ledgerAccount.create({ data: { clientId: w.biz.id, code: "1019", name: "Premier Checking (again)", type: "ASSET", subtype: "BANK" } });
    await prisma.bookkeepingAccount.create({ data: { clientId: w.biz.id, institution: "Pretend Bank of the South", accountType: "CHECKING", last4: "5502", nickname: "Checking again", ledgerAccountId: gl2.id } });
    const c2 = await prisma.bankConnection.create({ data: { clientId: w.biz.id, itemId: "item-9", accessTokenEnc: "", environment: "SANDBOX", institutionName: "Pretend Bank of the South", authorizedByName: "Pat", authorizationMethod: "CLIENT_PRESENT", consentVersion: "1", connectedById: w.daria.id, lastSuccessAt: new Date(), accounts: { create: [{ providerAccountId: "chk-9", name: "Checking", mask: "5502", type: "depository", subtype: "checking", ledgerAccountId: gl2.id }] } } });
    // The first connection's login broke; the second retrieves.
    await prisma.bankConnection.update({ where: { id: w.conn.id }, data: { status: "NEEDS_REAUTH", lastSuccessAt: new Date("2026-03-01T00:00:00Z") } });
    let i = 0;
    for (const [d, c, desc] of [["2026-01-05", 50000, "CUSTOMER DEPOSIT"], ["2026-01-20", -2500, "BANK FEE"], ["2026-02-10", -4000, "SUPPLY STORE"], ["2026-02-11", -700, "PARKING"], ["2026-03-02", -1500, "CARD FEE"]] as const)
      await prisma.bankTransaction.create({ data: { clientId: w.biz.id, accountId: gl2.id, date: new Date(`${d}T00:00:00Z`), amountCents: c, description: desc, fingerprint: `plaid:x9-${i}`, source: "PLAID", providerId: `x9-${i++}`, providerAccountId: "chk-9" } });
    const income = await prisma.ledgerAccount.findFirstOrThrow({ where: { clientId: w.biz.id, type: "INCOME" } });
    const expense = await prisma.ledgerAccount.findFirstOrThrow({ where: { clientId: w.biz.id, type: "EXPENSE" } });
    const row = (accountId: string, desc: string) => prisma.bankTransaction.findFirstOrThrow({ where: { accountId, description: desc } });
    await categorizeBankTransaction(w.tabitha, w.biz.id, (await row(w.gl, "CUSTOMER DEPOSIT")).id, { accountId: income.id });
    await categorizeBankTransaction(w.tabitha, w.biz.id, (await row(w.gl, "BANK FEE")).id, { accountId: expense.id });
    // Posted twice: the fee was also posted from the second GL.
    await categorizeBankTransaction(w.tabitha, w.biz.id, (await row(gl2.id, "BANK FEE")).id, { accountId: expense.id });
    // A hold Tabitha put on the second copy of the parking charge stays with the transaction.
    await prisma.bankTransaction.update({ where: { id: (await row(gl2.id, "PARKING")).id }, data: { flag: "HELD", flagNote: "Keep as exception until identified." } });
    return { ...w, gl2, c2, income, expense };
  }

  it("the account entry kept is never the one put in question by a mislabeled statement; it takes the authoritative GL", async () => {
    const w = await twice();
    await prisma.bookkeepingAccount.update({ where: { id: w.chk.id }, data: { ownershipStatus: "IN_QUESTION", ownershipNote: "“Bank statement — CHECKING ••5502 — December 2025” doesn't show ••5502." } });
    const r = await consolidateBankAccount(w.tabitha, w.biz.id, { last4: "5502" });
    expect(r).toMatchObject({ registry: { kept: "Checking again ••5502" } });
    const active = await prisma.bookkeepingAccount.findMany({ where: { clientId: w.biz.id, last4: "5502", active: true } });
    expect(active).toHaveLength(1);
    expect(active[0]).toMatchObject({ nickname: "Checking again", ledgerAccountId: w.gl });
    expect((await prisma.bookkeepingAccount.findUniqueOrThrow({ where: { id: w.chk.id } })).active).toBe(false);
  });

  it("Coetha's daily run never posts a transaction stored from both connections", async () => {
    const { postingException } = await import("@/lib/services/coetha-daily");
    const w = await twice();
    const r = await prisma.bankTransaction.findFirstOrThrow({ where: { accountId: w.gl2.id, description: "SUPPLY STORE" } });
    const ex = await postingException(w.biz.id, r, { id: "t", code: "6000", name: "Supplies", type: "EXPENSE", subtype: null }, { twins: new Map(), classified: true, connectedTwice: async () => true });
    expect(ex?.reason).toMatch(/^Duplicate: the same bank account is connected twice/);
  });

  it("consolidates to the GL with the posted history: copies set aside, the double posting reversed, the hold kept, one registry entry and one connection; nothing deleted, and running it again changes nothing", async () => {
    const w = await twice();
    const before = await prisma.bankTransaction.count({ where: { clientId: w.biz.id } });
    expect(await consolidateBankAccount(w.daria, w.biz.id, { last4: "5502" })).toEqual({ error: "Only Tabitha confirms one account and consolidates it." });
    const r = await consolidateBankAccount(w.tabitha, w.biz.id, { last4: "5502", glCodes: ["1019"] });
    expect(r).toMatchObject({ authoritativeGl: expect.stringMatching(/^\d+ /), copiesSetAside: 4, postedTwiceReversed: 1, movedToAuthoritative: 1, holdsMoved: 1, duplicateConnectionsRemoved: 1, couldNotDo: [] });
    if ("error" in r) throw new Error(r.error);
    expect(r.authoritativeGl!.startsWith((await prisma.ledgerAccount.findUniqueOrThrow({ where: { id: w.gl } })).code)).toBe(true);
    expect(r.why).toMatch(/holds the posted history/);
    expect(await prisma.bankTransaction.count({ where: { clientId: w.biz.id } })).toBe(before); // nothing deleted
    // One copy of each transaction remains, all under the authoritative GL.
    const live = await prisma.bankTransaction.findMany({ where: { clientId: w.biz.id, status: { not: "EXCLUDED" } } });
    expect(live.map((x) => x.description).sort()).toEqual(["BANK FEE", "CARD FEE", "CUSTOMER DEPOSIT", "PARKING", "SUPPLY STORE"]);
    expect(new Set(live.map((x) => x.accountId))).toEqual(new Set([w.gl]));
    expect(live.find((x) => x.description === "PARKING")).toMatchObject({ flag: "HELD", flagNote: "Keep as exception until identified." });
    const copies = await prisma.bankTransaction.findMany({ where: { clientId: w.biz.id, status: "EXCLUDED" } });
    expect(copies.every((c) => /^Duplicate copy of the same bank transaction \(account ••5502 recorded twice\): kept /.test(c.flagNote ?? ""))).toBe(true);
    // The double posting is reversed (the original entry stays); the second GL nets to zero; GLs stay active.
    expect(await prisma.journalEntry.count({ where: { clientId: w.biz.id, source: "REVERSAL" } })).toBe(1);
    const bal = await prisma.journalLine.aggregate({ where: { accountId: w.gl2.id }, _sum: { debitCents: true, creditCents: true } });
    expect((bal._sum.debitCents ?? 0) - (bal._sum.creditCents ?? 0)).toBe(0);
    expect((await prisma.ledgerAccount.findUniqueOrThrow({ where: { id: w.gl2.id } })).active).toBe(true);
    // One active registry entry on the authoritative GL; the working connection feeds it; the duplicate connection is gone.
    expect(await prisma.bookkeepingAccount.findMany({ where: { clientId: w.biz.id, last4: "5502", active: true }, select: { ledgerAccountId: true } })).toEqual([{ ledgerAccountId: w.gl }]);
    expect((await prisma.bankConnectionAccount.findFirstOrThrow({ where: { providerAccountId: "chk-9" } })).ledgerAccountId).toBe(w.gl);
    expect((await prisma.bankConnection.findUniqueOrThrow({ where: { id: w.conn.id } })).status).toBe("DISCONNECTED");
    expect(await prisma.auditLog.count({ where: { action: { in: ["banking.single_account_confirmed", "banking.account_consolidated"] } } })).toBe(2);
    // Again: nothing more to do.
    const again = await consolidateBankAccount(w.tabitha, w.biz.id, { last4: "5502" });
    expect(again).toMatchObject({ copiesSetAside: 0, postedTwiceReversed: 0, movedToAuthoritative: 0, reclassEntries: [], duplicateConnectionsRemoved: 0 });
  });
});

describe("found automatically, for every client", () => {
  it("the daily check consolidates an account whose transactions mirror each other under two GLs, even with different Plaid IDs; too little overlap changes nothing", async () => {
    const { autoConsolidateMirrored } = await import("@/lib/services/bank-consolidation");
    const w = await world();
    history = [txn(1, "a", "2026-03-02", -900, "CUSTOMER DEPOSIT"), txn(1, "b", "2026-03-04", 18, "SOFTWARE"), txn(1, "c", "2026-03-09", 55, "FUEL")];
    await syncConnection(w.conn.id, "MANUAL");
    const gl2 = await prisma.ledgerAccount.create({ data: { clientId: w.biz.id, code: "1019", name: "Checking (second)", type: "ASSET", subtype: "BANK" } });
    await prisma.bankConnection.create({ data: { clientId: w.biz.id, itemId: "item-7", accessTokenEnc: "", environment: "SANDBOX", institutionName: "Pretend Bank", authorizedByName: "Pat", authorizationMethod: "CLIENT_PRESENT", consentVersion: "1", connectedById: w.daria.id, lastSuccessAt: new Date(), accounts: { create: [{ providerAccountId: "chk-7", name: "Checking", mask: "5502", type: "depository", subtype: "checking", ledgerAccountId: gl2.id }] } } });
    const add = (d: string, c: number, desc: string, i: number) => prisma.bankTransaction.create({ data: { clientId: w.biz.id, accountId: gl2.id, date: new Date(`${d}T00:00:00Z`), amountCents: c, description: desc, fingerprint: `plaid:y7-${i}`, source: "PLAID", providerId: `y7-${i}`, providerAccountId: "chk-7" } });
    await add("2026-03-02", 90000, "CUSTOMER DEPOSIT", 1);
    // Only 1 of 3 mirrored: not proof.
    await add("2026-03-20", -1000, "OTHER", 2); await add("2026-03-21", -2000, "OTHER 2", 3);
    expect(await autoConsolidateMirrored(w.tabitha, w.biz.id)).toEqual([{ last4: "5502", consolidated: false, evidence: expect.stringMatching(/^1 of 3 transactions .*nothing was changed$/) }]);
    expect(await prisma.bankTransaction.count({ where: { clientId: w.biz.id, status: "EXCLUDED" } })).toBe(0);
    // The rest of the mirror arrives: proof.
    await prisma.bankTransaction.deleteMany({ where: { accountId: gl2.id, description: { startsWith: "OTHER" } } });
    await add("2026-03-04", -1800, "SOFTWARE", 4); await add("2026-03-09", -5500, "FUEL", 5);
    const r = await autoConsolidateMirrored(w.tabitha, w.biz.id);
    expect(r).toEqual([{ last4: "5502", consolidated: true, evidence: "3 of 3 transactions under one GL are mirrored under the other (same date, amount and description)" }]);
    expect(await prisma.bankTransaction.count({ where: { clientId: w.biz.id, status: { not: "EXCLUDED" } } })).toBe(3);
    expect(await prisma.bankTransaction.count({ where: { clientId: w.biz.id } })).toBe(6);
    expect((await prisma.auditLog.findFirstOrThrow({ where: { action: "banking.single_account_confirmed" } })).details).toMatchObject({ statement: expect.stringMatching(/^Found automatically: 3 of 3/) });
  });

  it("an unconnected entry with no GL that duplicates a connected account is found and retired, with or without the daily check; the connected entry keeps its GL and nothing is deleted", async () => {
    const { autoConsolidateMirrored } = await import("@/lib/services/bank-consolidation");
    const w = await world();
    history = [txn(1, "a", "2026-03-02", -900, "CUSTOMER DEPOSIT"), txn(1, "b", "2026-03-04", 18, "SOFTWARE")];
    await syncConnection(w.conn.id, "MANUAL");
    await prisma.bookkeepingAccount.update({ where: { id: w.chk.id }, data: { nickname: "Business Checking" } });
    // The leftover entry: a shorter bank name, no GL, no bank feed.
    const extra = await prisma.bookkeepingAccount.create({ data: { clientId: w.biz.id, institution: "Pretend", accountType: "CHECKING", last4: "5502", nickname: "CHECKING" } });
    const before = await prisma.bankTransaction.count({ where: { clientId: w.biz.id } });
    const r = await autoConsolidateMirrored(w.tabitha, w.biz.id);
    expect(r).toEqual([{ last4: "5502", consolidated: true, evidence: expect.stringMatching(/registered 2 times/) }]);
    const active = await prisma.bookkeepingAccount.findMany({ where: { clientId: w.biz.id, last4: "5502", active: true } });
    expect(active.map((a) => [a.id, a.ledgerAccountId])).toEqual([[w.chk.id, w.gl]]);
    expect(await prisma.bookkeepingAccount.findUniqueOrThrow({ where: { id: extra.id } })).toMatchObject({ active: false, ledgerAccountId: null });
    expect(await prisma.bankTransaction.count({ where: { clientId: w.biz.id } })).toBe(before);
    expect(await prisma.bankTransaction.count({ where: { clientId: w.biz.id, status: "EXCLUDED" } })).toBe(0);
    expect((await prisma.bankConnection.findUniqueOrThrow({ where: { id: w.conn.id } })).status).not.toBe("DISCONNECTED");
    expect((await prisma.bankConnectionAccount.findUniqueOrThrow({ where: { id: w.conn.accounts[0].id } })).ledgerAccountId).toBe(w.gl);

    // The button on the Bank accounts page does the same directly.
    const extra2 = await prisma.bookkeepingAccount.create({ data: { clientId: w.biz.id, institution: "Pretend Bank of the South", accountType: "CHECKING", last4: "5502", nickname: "CHECKING" } });
    const b = await consolidateBankAccount(w.tabitha, w.biz.id, { last4: "5502" });
    expect(b).toMatchObject({ registry: { kept: "Business Checking ••5502", deactivated: ["CHECKING ••5502 (was no GL)"] } });
    expect((await prisma.bookkeepingAccount.findUniqueOrThrow({ where: { id: extra2.id } })).active).toBe(false);
    expect(await prisma.bookkeepingAccount.count({ where: { clientId: w.biz.id, last4: "5502" } })).toBe(3);
    expect(await prisma.bankTransaction.count({ where: { clientId: w.biz.id } })).toBe(before);
    // The Bank accounts page lists one ••5502; the retired entries are kept on record, listed apart.
    const { bankingRegistry } = await import("@/lib/services/bank-accounts");
    const reg = await bankingRegistry(w.tabitha, w.biz.id);
    expect(reg.rows.filter((x) => x.last4 === "5502").map((x) => x.id)).toEqual([w.chk.id]);
    expect(reg.retired.map((x) => x.id).sort()).toEqual([extra.id, extra2.id].sort());
  });

  it("onboarding reuses the registered account: a new connection of an account already registered feeds its GL at once, and \"New account\" for it reuses it instead of a second GL", async () => {
    const { monitorConnectionAccount } = await import("@/lib/services/bank-accounts");
    const tabitha = await makeUser("ADMIN", "Tabitha");
    await prisma.ownerAccess.create({ data: { userId: tabitha.id, isPrimary: true } });
    const biz = await createClient(tabitha, { businessName: "Harbor Pretend Studio LLC", clientType: "BUSINESS", status: "ACTIVE" });
    await saveProfile(tabitha, biz.id, { active: true, frequency: "MONTHLY", payroll: false });
    await setupLedger(tabitha, biz.id, { basis: "CASH" });
    const reg = await registerAccount(tabitha, biz.id, { institution: "Pretend Bank", accountType: "CHECKING", last4: "5502" });
    const conn = await completeBankLink(tabitha, biz.id, { publicToken: "tok", authorizedByName: "Pat Pretend", authorizationMethod: "CLIENT_PRESENT", institutionName: "Pretend Bank of the South", confirmed: true });
    expect(conn.accounts[0].ledgerAccountId ?? (await prisma.bankConnectionAccount.findUniqueOrThrow({ where: { id: conn.accounts[0].id } })).ledgerAccountId).toBe((await prisma.bookkeepingAccount.findUniqueOrThrow({ where: { id: reg.id } })).ledgerAccountId);
    const glCount = await prisma.ledgerAccount.count({ where: { clientId: biz.id } });
    await monitorConnectionAccount(tabitha, biz.id, conn.accounts[0].id, "NEW");
    expect(await prisma.ledgerAccount.count({ where: { clientId: biz.id } })).toBe(glCount);
    expect(await prisma.bookkeepingAccount.count({ where: { clientId: biz.id, last4: "5502" } })).toBe(1);
  });
});
