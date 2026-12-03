import { beforeEach, describe, expect, it } from "vitest";
import { makeUser, prisma, resetDb } from "./db";
import { createClient } from "@/lib/services/clients";
import { saveProfile } from "@/lib/services/bookkeeping-clients";
import { setupLedger } from "@/lib/services/ledger";
import { findGlMatch, matchGlAccounts, monitorConnectionAccount, registerAccount } from "@/lib/services/bank-accounts";

// Fictional businesses, banks and account endings only.
beforeEach(async () => { await resetDb(); });

async function world() {
  const tabitha = await makeUser("ADMIN", "Tabitha");
  await prisma.ownerAccess.create({ data: { userId: tabitha.id, isPrimary: true } });
  const biz = async (name: string) => {
    const c = await createClient(tabitha, { businessName: name, clientType: "BUSINESS", status: "ACTIVE" } as never);
    await saveProfile(tabitha, c.id, { active: true, frequency: "MONTHLY", payroll: false, payrollFrequency: null, payrollProvider: null } as never);
    await setupLedger(tabitha, c.id, { basis: "CASH" });
    await prisma.client.update({ where: { id: c.id }, data: { businessAccess: "ACTIVE" } });
    return c;
  };
  return { tabitha, oak: await biz("Oak Example Bakery LLC"), pine: await biz("Pine Example Works LLC") };
}

/** A registered account with no GL account yet, as staff left it. */
async function unlinked(w: Awaited<ReturnType<typeof world>>, clientId: string, institution: string, accountType: string, last4: string | null, ownership = "VERIFIED") {
  const a = await registerAccount(w.tabitha, clientId, { institution, accountType, last4, gl: "NONE" } as never);
  await prisma.bookkeepingAccount.update({ where: { id: a.id }, data: { ownershipStatus: ownership } });
  return a;
}

const glCount = (clientId: string) => prisma.ledgerAccount.count({ where: { clientId } });

describe("Coetha links bank and card accounts to their GL accounts", () => {
  it("uses the existing GL account that carries the account's ending (its history stays with it); never a duplicate", async () => {
    const w = await world();
    const gl = await prisma.ledgerAccount.create({ data: { clientId: w.oak.id, code: "1010", name: "Regions Checking ••4542", type: "ASSET", subtype: "BANK" } });
    const a = await unlinked(w, w.oak.id, "Regions Bank", "CHECKING", "4542");
    const before = await glCount(w.oak.id);
    const r = await matchGlAccounts(w.tabitha);
    expect(r).toEqual([expect.objectContaining({ account: expect.stringContaining("4542"), outcome: "LINKED_EXISTING" })]);
    expect((await prisma.bookkeepingAccount.findUniqueOrThrow({ where: { id: a.id } })).ledgerAccountId).toBe(gl.id);
    expect(await glCount(w.oak.id)).toBe(before);
    // Running again changes nothing.
    expect(await matchGlAccounts(w.tabitha)).toEqual([]);
  });

  it("the only checking account takes the business's only checking GL account (the standard 1000 Business Checking)", async () => {
    const w = await world();
    const a = await unlinked(w, w.oak.id, "Regions Bank", "CHECKING", "4542");
    const std = await prisma.ledgerAccount.findFirstOrThrow({ where: { clientId: w.oak.id, code: "1000" } });
    expect(await findGlMatch(w.oak.id, a.id)).toMatchObject({ kind: "MATCH", id: std.id });
  });

  it("creates a GL account only when none is its own, for a verified account, once", async () => {
    const w = await world();
    // A second checking account: 1000 can't be told apart, and another bank's GL account names another ending.
    await prisma.ledgerAccount.create({ data: { clientId: w.oak.id, code: "1010", name: "Regions Checking ••4542", type: "ASSET", subtype: "BANK", institution: "Regions" } });
    await unlinked(w, w.oak.id, "Regions Bank", "CHECKING", "4542");
    const b = await unlinked(w, w.oak.id, "Truist", "SAVINGS", "8811");
    const before = await glCount(w.oak.id);
    const r = await matchGlAccounts(w.tabitha);
    expect(r.find((x) => x.account.includes("8811"))).toMatchObject({ outcome: "CREATED" });
    expect(await glCount(w.oak.id)).toBe(before + 1);
    const gl = await prisma.ledgerAccount.findUniqueOrThrow({ where: { id: (await prisma.bookkeepingAccount.findUniqueOrThrow({ where: { id: b.id } })).ledgerAccountId! } });
    expect(gl).toMatchObject({ subtype: "BANK", last4: "8811" });
    expect(await prisma.auditLog.count({ where: { action: "banking.account_gl_linked", entityId: b.id } })).toBe(1);
  });

  it("never links an account in question or one not verified; two GL accounts with the same ending is left for Tabitha", async () => {
    const w = await world();
    const q = await unlinked(w, w.oak.id, "Chase", "CREDIT_CARD", "1111", "IN_QUESTION");
    const n = await unlinked(w, w.pine.id, "Regions Bank", "CHECKING", "2222", "NOT_CHECKED");
    for (const code of ["1010", "1020"]) await prisma.ledgerAccount.create({ data: { clientId: w.pine.id, code, name: `Operating ${code} ••3333`, type: "ASSET", subtype: "BANK" } });
    const amb = await unlinked(w, w.pine.id, "Regions Bank", "SAVINGS", "3333");
    const before = await prisma.ledgerAccount.count();
    const r = await matchGlAccounts(w.tabitha);
    expect(r.map((x) => x.outcome).sort()).toEqual(["AMBIGUOUS", "IN_QUESTION", "NOT_VERIFIED"]);
    for (const a of [q, n, amb]) expect((await prisma.bookkeepingAccount.findUniqueOrThrow({ where: { id: a.id } })).ledgerAccountId).toBeNull();
    expect(await prisma.ledgerAccount.count()).toBe(before);
  });

  it("connecting through Plaid: the client's own bank showing the same ending links the GL account on the spot", async () => {
    const w = await world();
    const a = await unlinked(w, w.oak.id, "Regions Bank", "CHECKING", "4542", "NOT_CHECKED");
    const conn = await prisma.bankConnection.create({ data: { clientId: w.oak.id, itemId: "item-fictional", accessTokenEnc: "x", institutionName: "Regions Bank", environment: "SANDBOX", connectedById: w.tabitha.id, authorizedByName: "Owner (fictional)", authorizationMethod: "CLIENT_PRESENT", consentVersion: "test" } as never });
    const ca = await prisma.bankConnectionAccount.create({ data: { connectionId: conn.id, providerAccountId: "acc-fictional", name: "Business Checking", mask: "4542", type: "depository", subtype: "checking" } as never });
    await monitorConnectionAccount(w.tabitha, w.oak.id, ca.id, a.id);
    const reg = await prisma.bookkeepingAccount.findUniqueOrThrow({ where: { id: a.id } });
    expect(reg.ledgerAccountId).not.toBeNull();
    expect((await prisma.bankConnectionAccount.findUniqueOrThrow({ where: { id: ca.id } })).ledgerAccountId).toBe(reg.ledgerAccountId);
    // A different ending on an unverified account is refused; an account in question always is.
    const b = await unlinked(w, w.oak.id, "Regions Bank", "SAVINGS", "9999", "NOT_CHECKED");
    const ca2 = await prisma.bankConnectionAccount.create({ data: { connectionId: conn.id, providerAccountId: "acc-fictional-2", name: "Savings", mask: "1234", type: "depository", subtype: "savings" } as never });
    await expect(monitorConnectionAccount(w.tabitha, w.oak.id, ca2.id, b.id)).rejects.toThrow(/isn't verified/);
    await prisma.bookkeepingAccount.update({ where: { id: b.id }, data: { ownershipStatus: "IN_QUESTION", ownershipNote: "statement shows another business (fictional)" } });
    await expect(monitorConnectionAccount(w.tabitha, w.oak.id, ca2.id, b.id)).rejects.toThrow(/in question/);
  });
});

describe("auditing earlier links for duplicate GL accounts", () => {
  it("a verified account linked to an empty duplicate goes back to the GL account holding its history; the duplicate stays", async () => {
    const w = await world();
    const hist = await prisma.ledgerAccount.create({ data: { clientId: w.oak.id, code: "1010", name: "Regions Checking ••4542", type: "ASSET", subtype: "BANK" } });
    await prisma.bankTransaction.create({ data: { clientId: w.oak.id, accountId: hist.id, date: new Date("2026-03-02"), amountCents: -1500, description: "Fictional deposit", fingerprint: "fp-1" } as never });
    // The earlier linker made 1020 and linked the account to it.
    const dup = await prisma.ledgerAccount.create({ data: { clientId: w.oak.id, code: "1020", name: "Regions Bank ••4542", type: "ASSET", subtype: "BANK", last4: "4542" } });
    const a = await unlinked(w, w.oak.id, "Regions Bank", "CHECKING", "4542");
    await prisma.bookkeepingAccount.update({ where: { id: a.id }, data: { ledgerAccountId: dup.id } });
    const { glDuplicateFindings, fixGlDuplicates } = await import("@/lib/services/bank-accounts");
    expect(await glDuplicateFindings()).toEqual([expect.objectContaining({ registryId: a.id, fixable: true, history: expect.objectContaining({ id: hist.id }) })]);
    const r = await fixGlDuplicates(w.tabitha);
    expect(r.fixed).toHaveLength(1);
    expect((await prisma.bookkeepingAccount.findUniqueOrThrow({ where: { id: a.id } })).ledgerAccountId).toBe(hist.id);
    expect(await prisma.ledgerAccount.findUniqueOrThrow({ where: { id: dup.id } })).toMatchObject({ active: true }); // never deleted or deactivated
    expect(await prisma.bankTransaction.count({ where: { accountId: hist.id } })).toBe(1);
    expect(await glDuplicateFindings()).toEqual([]);
  });

  it("when the duplicate holds activity, or the account isn't verified, nothing changes: a proposal instead", async () => {
    const w = await world();
    const hist = await prisma.ledgerAccount.create({ data: { clientId: w.pine.id, code: "1010", name: "Truist Savings ••8811", type: "ASSET", subtype: "BANK" } });
    const dup = await prisma.ledgerAccount.create({ data: { clientId: w.pine.id, code: "1020", name: "Truist ••8811", type: "ASSET", subtype: "BANK", last4: "8811" } });
    await prisma.bankTransaction.create({ data: { clientId: w.pine.id, accountId: dup.id, date: new Date("2026-04-02"), amountCents: 2500, description: "Fictional fee", fingerprint: "fp-2" } as never });
    await prisma.bankTransaction.create({ data: { clientId: w.pine.id, accountId: hist.id, date: new Date("2026-01-12"), amountCents: -4000, description: "Fictional transfer in", fingerprint: "fp-3" } as never });
    const a = await unlinked(w, w.pine.id, "Truist", "SAVINGS", "8811");
    await prisma.bookkeepingAccount.update({ where: { id: a.id }, data: { ledgerAccountId: dup.id } });
    const { fixGlDuplicates } = await import("@/lib/services/bank-accounts");
    const r = await fixGlDuplicates(w.tabitha);
    expect(r.fixed).toHaveLength(0);
    expect(r.proposals).toEqual([expect.objectContaining({ registryId: a.id, fixable: false, why: expect.stringMatching(/Both GL accounts hold activity/) })]);
    expect((await prisma.bookkeepingAccount.findUniqueOrThrow({ where: { id: a.id } })).ledgerAccountId).toBe(dup.id);
    expect(await prisma.bankTransaction.count({ where: { clientId: w.pine.id } })).toBe(2); // nothing moved
  });
});
