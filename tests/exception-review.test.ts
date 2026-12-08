import { beforeEach, describe, expect, it } from "vitest";
import { makeUser, prisma, resetDb } from "./db";
import { createClient } from "@/lib/services/clients";
import { saveProfile } from "@/lib/services/bookkeeping-clients";
import { setupLedger } from "@/lib/services/ledger";
import { registerAccount } from "@/lib/services/bank-accounts";
import { setOwnerSwitch } from "@/lib/services/owner-switches";
import { runDailyCoethaBookkeeping } from "@/lib/services/coetha-daily";
import { decideCoethaProposals } from "@/lib/services/coetha";
import { approveRows, askClientAbout, confirmNotDuplicate, reviewQueue, saveVendorRule, vendorText } from "@/lib/services/exception-review";

// Fictional business, bank rows and proposals only.
beforeEach(async () => { await resetDb(); });

async function world() {
  const tabitha = await makeUser("ADMIN", "Tabitha");
  await prisma.ownerAccess.create({ data: { userId: tabitha.id, isPrimary: true } });
  const staff = await makeUser("ADMIN", "Morgan");
  const biz = await createClient(tabitha, { businessName: "Larch Pretend Agency LLC", clientType: "BUSINESS", status: "ACTIVE" } as never);
  await saveProfile(tabitha, biz.id, { active: true, frequency: "MONTHLY", payroll: false, payrollFrequency: null, payrollProvider: null } as never);
  await prisma.client.update({ where: { id: biz.id }, data: { businessAccess: "ACTIVE" } });
  await setupLedger(tabitha, biz.id, { basis: "CASH" });
  await prisma.bookkeepingProfile.update({ where: { clientId: biz.id }, data: { taxClassification: "FORM_1120S" } });
  const checking = await prisma.ledgerAccount.findFirstOrThrow({ where: { clientId: biz.id, code: "1000" } });
  const [supplies, other] = await prisma.ledgerAccount.findMany({ where: { clientId: biz.id, type: "EXPENSE" }, orderBy: { code: "asc" }, take: 2 });
  const acct = await registerAccount(tabitha, biz.id, { institution: "Pretend Bank", accountType: "CHECKING", last4: "6611", gl: checking.id } as never);
  await prisma.bookkeepingAccount.update({ where: { id: acct.id }, data: { ownershipStatus: "VERIFIED" } });
  const run = await prisma.coethaRun.create({ data: { clientId: biz.id, trigger: "DAILY", model: "test", status: "OK", inputHash: "x" } });
  let n = 0;
  const row = async (desc: string, cents: number, confidence: number | null, extra: Record<string, unknown> = {}) => {
    const t = await prisma.bankTransaction.create({ data: { clientId: biz.id, accountId: checking.id, date: new Date("2026-04-10"), amountCents: cents, description: desc, fingerprint: `er-${n++}`, ...extra } as never });
    if (confidence == null) return t;
    await prisma.coethaProposal.create({ data: { clientId: biz.id, runId: run.id, kind: "CATEGORY", status: "PROPOSED", bankTransactionId: t.id, confidence, reason: "Pretend reason", model: "test", inputHash: "x", payload: { bankTransactionId: t.id, accountId: supplies.id, accountCode: supplies.code, accountName: supplies.name } } });
    return t;
  };
  return { tabitha, staff, biz, checking, supplies, other, row };
}

describe("Exceptions Review", () => {
  it("lists only what needs judgment; the opening-balance period is apart; Coetha's ready rows are counted, not listed", async () => {
    const w = await world();
    await w.row("Pretend Office Supply", -2500, 0.97);
    await w.row("Pretend Consulting Wire W77", -90000, 0.4);
    await w.row("ADP WAGE PAY (pretend)", -100000, 0.99);
    await w.row("Pretend Wire W849", -150000, 0.99, { flag: "HELD", flagNote: "Tabitha: until identified" });
    await w.row("Pretend Deposit", 50000, null);
    await w.row("Pretend 2025 Fee", -1500, 0.99, { date: new Date("2025-11-20") });
    const q = await reviewQueue(w.tabitha, w.biz.id);
    expect(q.ready).toBe(1);
    expect(q.decisions.map((r) => r.description)).toEqual(["Pretend Consulting Wire W77"]);
    expect(q.decisions[0].proposal).toMatchObject({ accountCode: w.supplies.code, confidence: 0.4, reason: "Pretend reason" });
    expect(q.records.map((r) => r.description)).toEqual(["ADP WAGE PAY (pretend)"]);
    expect(q.held.map((r) => r.description)).toEqual(["Pretend Wire W849"]);
    expect(q.awaiting.map((r) => r.description)).toEqual(["Pretend Deposit"]);
    expect(q.historical).toMatchObject({ count: 1, first: "2025-11-20" });
    expect(q.canApprove).toBe(true);
  });

  it("bulk approval posts what is supported and never bypasses holds, duplicates, payroll or the opening period", async () => {
    const w = await world();
    const unsure = await w.row("Pretend Consulting Wire W77", -90000, 0.4);
    const manual = await w.row("Pretend Parking Garage", -1200, null);
    const held = await w.row("Pretend Wire W849", -150000, 0.99, { flag: "HELD" });
    const dupFlag = await w.row("Pretend Coffee", -800, 0.99, { flag: "POSSIBLE_DUPLICATE" });
    const twin = await w.row("Pretend Utility", -4000, 0.99, { providerId: "pretend-p1", source: "PLAID" });
    await prisma.bankTransaction.create({ data: { clientId: w.biz.id, accountId: w.other.id, date: new Date("2026-04-10"), amountCents: -4000, description: "Pretend Utility", fingerprint: "er-twin", providerId: "pretend-p1", source: "PLAID" } });
    const payroll = await w.row("ADP WAGE PAY (pretend)", -100000, 0.99);
    const old = await w.row("Pretend 2025 Fee", -1500, 0.99, { date: new Date("2025-11-20") });

    // Only Tabitha approves.
    await expect(approveRows(w.staff, w.biz.id, [{ txnId: unsure.id, accountId: w.other.id }])).rejects.toThrow();

    const res = await approveRows(w.tabitha, w.biz.id, [unsure, manual, held, dupFlag, twin, payroll, old].map((t) => ({ txnId: t.id, accountId: t.id === unsure.id ? w.other.id : t.id === manual.id ? w.supplies.id : null })));
    const by = new Map(res.map((r) => [r.txnId, r]));
    expect(by.get(unsure.id)).toMatchObject({ ok: true });
    expect(by.get(manual.id)).toMatchObject({ ok: true });
    expect(by.get(held.id)!.message).toMatch(/Held/);
    expect(by.get(dupFlag.id)!.message).toMatch(/Possible duplicate/);
    expect(by.get(twin.id)!.message).toMatch(/^Duplicate:/);
    expect(by.get(payroll.id)!.message).toMatch(/^Payroll: no payroll report/);
    expect(by.get(old.id)!.message).toMatch(/opening-balance decision/);
    // The corrected category was used; the approval is recorded; nothing else moved or was deleted.
    const posted = await prisma.bankTransaction.findUniqueOrThrow({ where: { id: unsure.id }, include: { journalEntry: { include: { lines: true } } } });
    expect(posted.status).toBe("POSTED");
    expect(posted.journalEntry!.lines.map((l) => l.accountId)).toContain(w.other.id);
    expect(await prisma.auditLog.count({ where: { clientId: w.biz.id, action: "exceptions.approved" } })).toBe(2);
    expect(await prisma.bankTransaction.count({ where: { clientId: w.biz.id, status: "UNREVIEWED" } })).toBe(6);
    expect(await prisma.bankTransaction.count({ where: { clientId: w.biz.id } })).toBe(8);

    // The Coetha page's own bulk approve goes through the same safeguards.
    const twinProp = await prisma.coethaProposal.findFirstOrThrow({ where: { bankTransactionId: twin.id } });
    const [d] = await decideCoethaProposals(w.tabitha, w.biz.id, "APPROVE", [{ id: twinProp.id }]);
    expect(d).toMatchObject({ result: "SKIPPED" });
    expect(d.message).toMatch(/^Duplicate:/);

    // A possible duplicate Tabitha checked can then be approved (her note is recorded).
    await expect(confirmNotDuplicate(w.tabitha, w.biz.id, dupFlag.id, "ok")).rejects.toThrow(/Note what you checked/);
    await confirmNotDuplicate(w.tabitha, w.biz.id, dupFlag.id, "Checked April statement: one charge only");
    expect((await approveRows(w.tabitha, w.biz.id, [{ txnId: dupFlag.id }]))[0]).toMatchObject({ ok: true });
  });

  it("a vendor rule Tabitha saves posts this year's matching rows now and future ones on Coetha's own pass; a staff rule is never applied on its own", async () => {
    const w = await world();
    const a = await w.row("POS PURCHASE PRETEND HARDWARE #1182 04/10", -3100, 0.5);
    const b = await w.row("POS PURCHASE PRETEND HARDWARE #1190 04/12", -4100, null);
    const flagged = await w.row("POS PURCHASE PRETEND HARDWARE #1195", -500, null, { flag: "POSSIBLE_DUPLICATE" });
    const old = await w.row("POS PURCHASE PRETEND HARDWARE #0999", -700, null, { date: new Date("2025-12-02") });
    expect(vendorText(a.description)).toBe("PRETEND HARDWARE");
    const r = await saveVendorRule(w.tabitha, w.biz.id, { txnId: a.id, accountId: w.other.id });
    expect(r.rule.matchText).toBe("PRETEND HARDWARE");
    expect(r.posted).toBe(2);
    expect((await prisma.bankTransaction.findUniqueOrThrow({ where: { id: b.id } })).status).toBe("POSTED");
    expect((await prisma.bankTransaction.findUniqueOrThrow({ where: { id: flagged.id } })).status).toBe("UNREVIEWED");
    expect((await prisma.bankTransaction.findUniqueOrThrow({ where: { id: old.id } })).status).toBe("UNREVIEWED");

    // A new matching transaction arrives: Coetha's posting pass applies the rule on her own.
    await setOwnerSwitch(w.tabitha, "coetha", true);
    await setOwnerSwitch(w.tabitha, "coethaAutoPost", true);
    const later = await w.row("POS PURCHASE PRETEND HARDWARE #1201", -2200, null);
    await runDailyCoethaBookkeeping(new Date(), { force: true });
    expect((await prisma.bankTransaction.findUniqueOrThrow({ where: { id: later.id } })).status).toBe("POSTED");

    // A rule saved by staff is a suggestion only: never applied without Tabitha.
    await prisma.categorizationRule.create({ data: { clientId: w.biz.id, matchText: "PRETEND BAKERY", direction: "OUT", accountId: w.supplies.id, createdById: w.staff.id } });
    const bakery = await w.row("PRETEND BAKERY 0410", -900, null);
    await runDailyCoethaBookkeeping(new Date(), { force: true });
    expect((await prisma.bankTransaction.findUniqueOrThrow({ where: { id: bakery.id } })).status).toBe("UNREVIEWED");
  });

  it("asks the client about selected rows as one Ask Client item: a draft, and not sent while the client isn't open for questions", async () => {
    const w = await world();
    const a = await w.row("Pretend Transfer In", 120000, 0.3);
    const b = await w.row("Pretend Wire Out", -50000, 0.3);
    const r = await askClientAbout(w.tabitha, w.biz.id, { txnIds: [a.id, b.id], question: "What were these two transfers for?", send: true });
    expect(r.sent).toBe(false);
    expect(r.notSent).toBeTruthy();
    const req = await prisma.documentRequest.findFirstOrThrow({ where: { clientId: w.biz.id, askClient: true } });
    expect(req.status).toBe("DRAFT");
    expect(req.title).toMatch(/About 2 transactions/);
    expect(req.instructions).toMatch(/Pretend Transfer In/);
  });
});
