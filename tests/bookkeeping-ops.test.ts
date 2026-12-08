import { beforeEach, describe, expect, it } from "vitest";
import { makeUser, prisma, resetDb } from "./db";
import { createClient } from "@/lib/services/clients";
import { saveProfile } from "@/lib/services/bookkeeping-clients";
import { setupLedger } from "@/lib/services/ledger";
import { registerAccount } from "@/lib/services/bank-accounts";
import { setOwnerSwitch } from "@/lib/services/owner-switches";
import { runDailyCoethaBookkeeping } from "@/lib/services/coetha-daily";
import { operationsStatus, waitingBreakdown } from "@/lib/services/bookkeeping-ops";
import { categorizeDue } from "@/lib/services/coetha";

// Fictional business, bank rows, runs and proposals only.
beforeEach(async () => { await resetDb(); });

async function world() {
  const tabitha = await makeUser("ADMIN", "Tabitha");
  await prisma.ownerAccess.create({ data: { userId: tabitha.id, isPrimary: true } });
  const biz = await createClient(tabitha, { businessName: "Juniper Pretend Agency LLC", clientType: "BUSINESS", status: "ACTIVE" } as never);
  await saveProfile(tabitha, biz.id, { active: true, frequency: "MONTHLY", payroll: false, payrollFrequency: null, payrollProvider: null } as never);
  await prisma.client.update({ where: { id: biz.id }, data: { businessAccess: "ACTIVE" } });
  await setupLedger(tabitha, biz.id, { basis: "CASH" });
  const checking = await prisma.ledgerAccount.findFirstOrThrow({ where: { clientId: biz.id, code: "1000" } });
  const supplies = await prisma.ledgerAccount.findFirstOrThrow({ where: { clientId: biz.id, type: "EXPENSE" }, orderBy: { code: "asc" } });
  const acct = await registerAccount(tabitha, biz.id, { institution: "Pretend Bank", accountType: "CHECKING", last4: "4417", gl: checking.id } as never);
  const run = await prisma.coethaRun.create({ data: { clientId: biz.id, trigger: "DAILY", model: "test", status: "OK", inputHash: "x", startedAt: new Date(Date.now() - 60 * 60_000) } });
  let n = 0;
  const row = async (desc: string, cents: number, confidence: number | null, extra: Record<string, unknown> = {}) => {
    const t = await prisma.bankTransaction.create({ data: { clientId: biz.id, accountId: checking.id, date: new Date("2026-03-10"), amountCents: cents, description: desc, fingerprint: `fp-${n++}-${desc}`, ...extra } as never });
    if (confidence == null) return { t, p: null };
    const p = await prisma.coethaProposal.create({ data: { clientId: biz.id, runId: run.id, kind: "CATEGORY", status: "PROPOSED", bankTransactionId: t.id, confidence, reason: "fictional", model: "test", inputHash: "x", payload: { bankTransactionId: t.id, date: "2026-03-10", amountCents: cents, description: desc, bankAccountName: checking.name, accountId: supplies.id, accountCode: supplies.code, accountName: supplies.name } } });
    return { t, p };
  };
  return { tabitha, biz, checking, supplies, acct, run, row };
}

describe("why each waiting transaction is waiting (five buckets, the posting pass's own checks)", () => {
  it("sorts every waiting row into exactly one bucket; the posting pass posts exactly the Ready rows and nothing else", async () => {
    const w = await world();
    await w.row("Pretend Office Supply", -2500, 0.97);
    await w.row("Pretend Printer Ink", -4200, 0.95);
    await w.row("Pretend Transfer W100", -90000, 0.5);
    await w.row("Pretend Coffee", -800, 0.99, { flag: "POSSIBLE_DUPLICATE" });
    await w.row("Pretend Wire W200", -150000, 0.99, { flag: "HELD", flagNote: "Tabitha: hold until identified" });
    await w.row("Pretend Deposit (not categorized yet)", 50000, null);
    await w.row("ADP WAGE PAY (pretend)", -100000, 0.99);
    await w.row("Pretend Prior-Year Fee", -1500, 0.99, { date: new Date("2025-12-20") });

    // The bank account isn't verified yet: everything not held or flagged is missing that record.
    let b = await waitingBreakdown(w.biz.id);
    expect(b.total).toBe(8);
    expect(b.buckets.HELD.count).toBe(1);
    expect(b.buckets.HELD.samples[0].reason).toMatch(/hold until identified/);
    expect(b.buckets.DECISION.count).toBe(1);
    expect(b.buckets.RECORDS.count).toBe(6);
    expect(b.buckets.RECORDS.reasons[0].reason).toMatch(/isn't verified as the business's yet/);
    expect(b.buckets.READY.count).toBe(0);

    await prisma.bookkeepingAccount.update({ where: { id: w.acct.id }, data: { ownershipStatus: "VERIFIED" } });
    b = await waitingBreakdown(w.biz.id);
    const c = Object.fromEntries(Object.entries(b.buckets).map(([k, v]) => [k, v.count]));
    // Supply + ink are ready; the deposit awaits a category; transfer (unsure), duplicate flag,
    // prior-year row (opening decision) and payroll without a tax classification are owner decisions.
    expect(c).toEqual({ READY: 2, AWAITING: 1, RECORDS: 0, DECISION: 4, HELD: 1 });
    expect(Object.values(c).reduce((x, y) => x + y, 0)).toBe(b.total);
    const reasons = b.buckets.DECISION.reasons.map((r) => r.reason).join(" | ");
    expect(reasons).toMatch(/isn't sure of the category \(50%/);
    expect(reasons).toMatch(/Possible duplicate/);
    expect(reasons).toMatch(/opening-balance decision/);
    expect(reasons).toMatch(/Payroll: the business's tax classification isn't set/);

    // Classification set, but no payroll report for March: the payroll row is missing a record, not a decision.
    await prisma.bookkeepingProfile.update({ where: { clientId: w.biz.id }, data: { taxClassification: "FORM_1120S" } });
    b = await waitingBreakdown(w.biz.id);
    expect(b.buckets.RECORDS.count).toBe(1);
    expect(b.buckets.RECORDS.reasons[0].reason).toMatch(/no payroll report .* 2026-03/);
    expect(b.buckets.DECISION.count).toBe(3);

    // The posting pass agrees with the breakdown: it posts exactly the 2 Ready rows.
    await setOwnerSwitch(w.tabitha, "coetha", true);
    await setOwnerSwitch(w.tabitha, "coethaAutoPost", true);
    expect(await runDailyCoethaBookkeeping(new Date(), { force: true })).toMatchObject({ posted: 2 });
    const after = await waitingBreakdown(w.biz.id);
    expect(after.total).toBe(6);
    expect(after.buckets.READY.count).toBe(0);
    expect(after.buckets.HELD.count).toBe(1);
    // Nothing was deleted; held and flagged rows are untouched.
    expect(await prisma.bankTransaction.count({ where: { clientId: w.biz.id } })).toBe(8);
    expect(await prisma.bankTransaction.count({ where: { clientId: w.biz.id, flag: "HELD", status: "UNREVIEWED" } })).toBe(1);
  });
});

describe("categorizing schedule (continuous, real progress only)", () => {
  it("never run: due; a backlog continues while her last run drafted new rows; re-drafts alone don't count", async () => {
    const tabitha = await makeUser("ADMIN", "Tabitha");
    const biz = await createClient(tabitha, { businessName: "Aspen Pretend Shop LLC", clientType: "BUSINESS", status: "ACTIVE" } as never);
    await prisma.client.update({ where: { id: biz.id }, data: { businessAccess: "ACTIVE" } });
    await setupLedger(tabitha, biz.id, { basis: "CASH" });
    const gl = await prisma.ledgerAccount.findFirstOrThrow({ where: { clientId: biz.id, code: "1000" } });
    const exp = await prisma.ledgerAccount.findFirstOrThrow({ where: { clientId: biz.id, type: "EXPENSE" } });
    const now = new Date();
    const mins = (m: number) => new Date(now.getTime() + m * 60_000);
    const t = (i: number, createdAt: Date) => prisma.bankTransaction.create({ data: { clientId: biz.id, accountId: gl.id, date: new Date("2026-11-03"), amountCents: -100 * (i + 1), description: `Pretend Vendor ${i}`, fingerprint: `cd-${i}`, createdAt } });
    const rows = [];
    for (let i = 0; i < 4; i++) rows.push(await t(i, mins(-120)));
    expect(await categorizeDue(biz.id, now)).toMatchObject({ due: true, why: "Never categorized." });

    const draft = (runId: string, txnId: string, createdAt: Date) => prisma.coethaProposal.create({ data: { clientId: biz.id, runId, kind: "CATEGORY", status: "PROPOSED", bankTransactionId: txnId, confidence: 0.95, reason: "pretend", model: "test", inputHash: "x", createdAt, payload: { accountId: exp.id } } });
    // Run 1 (5 minutes ago) drafted rows 0 and 1 for the first time: real progress, the backlog continues at once.
    const r1 = await prisma.coethaRun.create({ data: { clientId: biz.id, trigger: "DAILY", model: "test", status: "OK", startedAt: mins(-5) } });
    await draft(r1.id, rows[0].id, mins(-4));
    await draft(r1.id, rows[1].id, mins(-4));
    expect(await categorizeDue(biz.id, now)).toMatchObject({ due: true, backlog: 2 });

    // Run 2 only re-drafted row 0 (it had a draft before): no progress, the backlog waits hours, not 15 minutes.
    const r2 = await prisma.coethaRun.create({ data: { clientId: biz.id, trigger: "DAILY", model: "test", status: "OK", startedAt: mins(-2) } });
    await draft(r2.id, rows[0].id, mins(-1));
    const d = await categorizeDue(biz.id, now);
    expect(d.due).toBe(false);
    expect(d.why).toMatch(/couldn't categorize/);
    expect(d.retryAt!.getTime()).toBe(mins(-2).getTime() + 6 * 3600_000);

    // A new bank row: batched for 10 minutes, then due.
    await t(9, mins(-1));
    expect(await categorizeDue(biz.id, now)).toMatchObject({ due: false, fresh: 1 });
    expect(await categorizeDue(biz.id, mins(9))).toMatchObject({ due: true });
  });

  it("a run cut off by a temporary problem is retried after 15 minutes (a cut-off answer with a smaller batch); a refusal waits", async () => {
    const tabitha = await makeUser("ADMIN", "Tabitha");
    const biz = await createClient(tabitha, { businessName: "Birch Pretend Studio LLC", clientType: "BUSINESS", status: "ACTIVE" } as never);
    await prisma.client.update({ where: { id: biz.id }, data: { businessAccess: "ACTIVE" } });
    await setupLedger(tabitha, biz.id, { basis: "CASH" });
    const gl = await prisma.ledgerAccount.findFirstOrThrow({ where: { clientId: biz.id, code: "1000" } });
    const now = new Date();
    const mins = (m: number) => new Date(now.getTime() + m * 60_000);
    await prisma.bankTransaction.create({ data: { clientId: biz.id, accountId: gl.id, date: new Date("2026-11-03"), amountCents: -500, description: "Pretend Vendor", fingerprint: "fr-1", createdAt: mins(-60) } });
    await prisma.coethaRun.create({ data: { clientId: biz.id, trigger: "DAILY", model: "test", status: "FAILED", error: "RATE_LIMIT: Anthropic's rate limit was reached.", startedAt: mins(-5) } });
    const d = await categorizeDue(biz.id, now);
    expect(d).toMatchObject({ due: false, smallBatch: false });
    expect(d.retryAt!.getTime()).toBe(mins(10).getTime());
    expect(await categorizeDue(biz.id, mins(11))).toMatchObject({ due: true });

    await prisma.coethaRun.create({ data: { clientId: biz.id, trigger: "DAILY", model: "test", status: "FAILED", error: "MAX_TOKENS: Coetha's answer was too long and was cut off.", startedAt: mins(-1) } });
    expect(await categorizeDue(biz.id, mins(16))).toMatchObject({ due: true, smallBatch: true });

    await prisma.coethaRun.create({ data: { clientId: biz.id, trigger: "DAILY", model: "test", status: "FAILED", error: "REFUSAL: Claude declined this request.", startedAt: mins(0) } });
    expect(await categorizeDue(biz.id, mins(30))).toMatchObject({ due: false });
    expect(await categorizeDue(biz.id, mins(6 * 60 + 1))).toMatchObject({ due: true });
  });
});

describe("operations status per client", () => {
  it("shows the last bank pull, categorizing run and posting pass, failures and retries, and the switches", async () => {
    const w = await world();
    await prisma.bankConnection.create({ data: { clientId: w.biz.id, itemId: "item-ops-1", accessTokenEnc: "", environment: "SANDBOX", institutionName: "Pretend Bank", authorizedByName: "Pat Example", authorizationMethod: "CLIENT_PRESENT", consentVersion: "1", connectedById: w.tabitha.id, lastSuccessAt: new Date("2026-12-01T15:00:00Z"), lastAttemptAt: new Date("2026-12-01T16:00:00Z") } });
    await prisma.bankConnection.create({ data: { clientId: w.biz.id, itemId: "item-ops-2", accessTokenEnc: "", environment: "SANDBOX", institutionName: "Pretend Card Co", status: "NEEDS_REAUTH", lastError: "ITEM_LOGIN_REQUIRED", authorizedByName: "Pat Example", authorizationMethod: "CLIENT_PRESENT", consentVersion: "1", connectedById: w.tabitha.id } });
    await prisma.coethaRun.create({ data: { clientId: w.biz.id, trigger: "DAILY", model: "test", status: "FAILED", error: "NETWORK: Couldn't reach Anthropic's API.", startedAt: new Date(Date.now() - 3 * 60_000) } });
    await w.row("Pretend Office Supply", -2500, 0.97);
    await w.row("Pretend Deposit", 9000, null);
    await prisma.bookkeepingAccount.update({ where: { id: w.acct.id }, data: { ownershipStatus: "VERIFIED" } });
    await setOwnerSwitch(w.tabitha, "coetha", true);
    await setOwnerSwitch(w.tabitha, "coethaAutoPost", true);
    await runDailyCoethaBookkeeping(new Date(), { force: true });

    const ops = await operationsStatus();
    expect(ops.switches).toMatchObject({ coetha: true, autoPost: true });
    const c = ops.clients.find((x) => x.clientId === w.biz.id)!;
    expect(c.waiting).toBe(1);
    expect(c.bank.connections).toBe(2);
    expect(c.bank.lastSuccessAt?.toISOString()).toBe("2026-12-01T15:00:00.000Z");
    expect(c.bank.failing).toEqual([expect.objectContaining({ institution: "Pretend Card Co", status: "NEEDS_REAUTH", error: "ITEM_LOGIN_REQUIRED" })]);
    expect(c.categorize).toMatchObject({ lastStatus: "FAILED", failures24h: 1, due: false });
    expect(c.categorize.lastError).toMatch(/NETWORK/);
    expect(c.categorize.retryAt).not.toBeNull();
    expect(c.posting.posted).toBe(1);
    expect(c.posting.lastAt).not.toBeNull();
    expect(c.posting.lastPostedAt).not.toBeNull();
  });
});
