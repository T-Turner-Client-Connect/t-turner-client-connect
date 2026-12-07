import { beforeEach, describe, expect, it } from "vitest";
import { makeUser, prisma, resetDb } from "./db";
import { createClient } from "@/lib/services/clients";
import { saveProfile } from "@/lib/services/bookkeeping-clients";
import { setupLedger } from "@/lib/services/ledger";
import { registerAccount } from "@/lib/services/bank-accounts";
import { setOwnerSwitch } from "@/lib/services/owner-switches";
import { runDailyCoethaBookkeeping } from "@/lib/services/coetha-daily";
import { approveOwnershipFromEvidence, verifyAccount } from "@/lib/services/account-ownership";

// Fictional business, evidence and bank rows only.
beforeEach(async () => { await resetDb(); });

async function world() {
  const tabitha = await makeUser("ADMIN", "Tabitha");
  await prisma.ownerAccess.create({ data: { userId: tabitha.id, isPrimary: true } });
  const biz = await createClient(tabitha, { businessName: "Willow Example Agency LLC", clientType: "BUSINESS", status: "ACTIVE" } as never);
  await saveProfile(tabitha, biz.id, { active: true, frequency: "MONTHLY", payroll: false, payrollFrequency: null, payrollProvider: null } as never);
  await prisma.client.update({ where: { id: biz.id }, data: { businessAccess: "ACTIVE" } });
  await setupLedger(tabitha, biz.id, { basis: "CASH" });
  const checking = await prisma.ledgerAccount.findFirstOrThrow({ where: { clientId: biz.id, code: "1000" } });
  const supplies = await prisma.ledgerAccount.findFirstOrThrow({ where: { clientId: biz.id, type: "EXPENSE" }, orderBy: { code: "asc" } });
  const acct = await registerAccount(tabitha, biz.id, { institution: "Fictional Bank", accountType: "CHECKING", last4: "5502", gl: checking.id } as never);
  const run = await prisma.coethaRun.create({ data: { clientId: biz.id, trigger: "DAILY", model: "test", status: "OK", inputHash: "x" } });
  const row = async (desc: string, cents: number, confidence: number, extra: Record<string, unknown> = {}) => {
    const t = await prisma.bankTransaction.create({ data: { clientId: biz.id, accountId: checking.id, date: new Date("2026-03-10"), amountCents: cents, description: desc, fingerprint: `fp-${desc}`, ...extra } as never });
    const p = await prisma.coethaProposal.create({ data: { clientId: biz.id, runId: run.id, kind: "CATEGORY", status: "PROPOSED", bankTransactionId: t.id, confidence, reason: "fictional", model: "test", inputHash: "x", payload: { bankTransactionId: t.id, date: "2026-03-10", amountCents: cents, description: desc, bankAccountName: checking.name, accountId: supplies.id, accountCode: supplies.code, accountName: supplies.name } } });
    return { t, p };
  };
  return { tabitha, biz, checking, supplies, acct, row };
}


const evidence = (clientId: string, title: string) => prisma.document.create({ data: { client: { connect: { id: clientId } }, category: "OTHER", title, scanStatus: "CLEAN", file: { create: { kind: "CLIENT_DOCUMENT", storageKey: `k-${title}`, originalName: "details.png", title, mimeType: "image/png", sizeBytes: 1 } } } });

describe("owner verification from evidence Tabitha reviewed", () => {
  it("only Tabitha, only after review, only in the business's own name; recorded with the evidence; the automatic check never overrides it", async () => {
    const w = await world();
    const doc = await evidence(w.biz.id, "Bank account details screenshot");
    const staff = await makeUser("STAFF", "Daria");
    await expect(approveOwnershipFromEvidence(staff, w.acct.id, { documentId: doc.id, legalOwner: "Willow Example Agency LLC", reviewed: true })).rejects.toThrow(/Only Tabitha/);
    await expect(approveOwnershipFromEvidence(w.tabitha, w.acct.id, { documentId: doc.id, legalOwner: "Willow Example Agency LLC", reviewed: false })).rejects.toThrow(/reviewed/);
    // An authorized signer's name is not the business: refused.
    await expect(approveOwnershipFromEvidence(w.tabitha, w.acct.id, { documentId: doc.id, legalOwner: "Pat Signer", reviewed: true })).rejects.toThrow(/isn't the business's name/);
    expect((await prisma.bookkeepingAccount.findUniqueOrThrow({ where: { id: w.acct.id } })).ownershipStatus).not.toBe("VERIFIED");

    const r = await approveOwnershipFromEvidence(w.tabitha, w.acct.id, { documentId: doc.id, legalOwner: "WILLOW EXAMPLE AGENCY LLC", reviewed: true });
    expect(r.status).toBe("VERIFIED");
    const a = await prisma.bookkeepingAccount.findUniqueOrThrow({ where: { id: w.acct.id } });
    expect(a.ownershipStatus).toBe("VERIFIED");
    expect(a.ownershipNote).toMatch(/^Decided by Tabitha: .*“Bank account details screenshot”.*WILLOW EXAMPLE AGENCY LLC.*authorized signers, not owners/);
    expect((await prisma.document.findUniqueOrThrow({ where: { id: doc.id } })).bookkeepingAccountId).toBe(w.acct.id);
    const log = await prisma.auditLog.findFirstOrThrow({ where: { action: "banking.account_ownership_approved", entityId: w.acct.id } });
    expect(log).toMatchObject({ actorId: w.tabitha.id, clientId: w.biz.id, details: expect.objectContaining({ evidenceDocumentId: doc.id, legalOwner: "WILLOW EXAMPLE AGENCY LLC" }) });
    // Same account, no new account or connection.
    expect(await prisma.bookkeepingAccount.count({ where: { clientId: w.biz.id } })).toBe(1);
    expect(await prisma.bankConnection.count({ where: { clientId: w.biz.id } })).toBe(0);
    await verifyAccount(null, w.acct.id);
    expect((await prisma.bookkeepingAccount.findUniqueOrThrow({ where: { id: w.acct.id } })).ownershipStatus).toBe("VERIFIED");
  });

  it("once verified, Coetha posts the supported transactions at once; held rows, uncertain rows and last year's rows (no opening balance) are not posted", async () => {
    const w = await world();
    await setOwnerSwitch(w.tabitha, "coetha", true);
    await setOwnerSwitch(w.tabitha, "coethaAutoPost", true);
    const sure = await w.row("Fictional Office Supply", -2500, 0.97);
    const held = await w.row("Fictional Transfer W849", -40000, 0.99, { flag: "HELD", flagNote: "Keep as exception until identified." });
    const unsure = await w.row("Fictional Wire", -90000, 0.5);
    const lastYear = await w.row("Fictional 2025 Fee", -1200, 0.99, { date: new Date("2025-12-20") });
    expect(await runDailyCoethaBookkeeping()).toMatchObject({ posted: 0 });
    const doc = await evidence(w.biz.id, "Bank account details screenshot");
    await approveOwnershipFromEvidence(w.tabitha, w.acct.id, { documentId: doc.id, legalOwner: "Willow Example Agency LLC", reviewed: true });
    expect(await runDailyCoethaBookkeeping(new Date(), { clientIds: [w.biz.id], force: true })).toMatchObject({ posted: 1 });
    const st = async (id: string) => (await prisma.bankTransaction.findUniqueOrThrow({ where: { id } })).status;
    expect(await st(sure.t.id)).not.toBe("UNREVIEWED");
    expect(await st(held.t.id)).toBe("UNREVIEWED");
    expect(await st(unsure.t.id)).toBe("UNREVIEWED");
    expect(await st(lastYear.t.id)).toBe("UNREVIEWED");
    // Running again posts nothing twice.
    expect(await runDailyCoethaBookkeeping(new Date(), { clientIds: [w.biz.id], force: true })).toMatchObject({ posted: 0 });
  });
});
