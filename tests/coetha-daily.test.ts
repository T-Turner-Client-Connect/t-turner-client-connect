import { beforeEach, describe, expect, it } from "vitest";
import { makeUser, prisma, resetDb } from "./db";
import { createClient } from "@/lib/services/clients";
import { saveProfile } from "@/lib/services/bookkeeping-clients";
import { setupLedger } from "@/lib/services/ledger";
import { registerAccount } from "@/lib/services/bank-accounts";
import { setOwnerSwitch } from "@/lib/services/owner-switches";
import { runDailyCoethaBookkeeping } from "@/lib/services/coetha-daily";
import { staffUploadDocument } from "@/lib/services/documents";
import { PDFDocument } from "pdf-lib";
import { runDailyWorkflowMonitor } from "@/lib/services/monthly-workflow";

// Fictional business, bank rows and proposals only.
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

describe("Coetha's daily bookkeeping (standing authorization)", () => {
  it("nothing is posted while the standing authorization is off", async () => {
    const w = await world();
    await w.row("Fictional Office Supply", -2500, 0.97);
    await prisma.bookkeepingAccount.update({ where: { id: w.acct.id }, data: { ownershipStatus: "VERIFIED" } });
    await setOwnerSwitch(w.tabitha, "coetha", true);
    expect(await runDailyCoethaBookkeeping()).toMatchObject({ skipped: "standing authorization is off" });
    expect(await prisma.journalEntry.count({ where: { clientId: w.biz.id, source: { not: "OPENING" } } as never })).toBe(0);
  });

  it("posts only her high-confidence categories, only for a verified account; never a flagged row; once a day", async () => {
    const w = await world();
    await setOwnerSwitch(w.tabitha, "coetha", true);
    await setOwnerSwitch(w.tabitha, "coethaAutoPost", true);
    const sure = await w.row("Fictional Office Supply", -2500, 0.97);
    const unsure = await w.row("Fictional Wire W425", -90000, 0.5);
    const dup = await w.row("Fictional Coffee", -800, 0.99, { flag: "POSSIBLE_DUPLICATE" });
    // Not verified yet (no statement shows the business): nothing is posted.
    let r = await runDailyCoethaBookkeeping();
    expect(r).toMatchObject({ posted: 0 });
    expect((await prisma.bankTransaction.findUniqueOrThrow({ where: { id: sure.t.id } })).status).toBe("UNREVIEWED");
    // Verified by its statement: the next day's run posts the high-confidence one only.
    await prisma.bookkeepingAccount.update({ where: { id: w.acct.id }, data: { ownershipStatus: "VERIFIED" } });
    await prisma.auditLog.deleteMany({ where: { action: "coetha.daily_bookkeeping" } });
    r = await runDailyCoethaBookkeeping();
    expect(r).toMatchObject({ posted: 1 });
    expect((await prisma.bankTransaction.findUniqueOrThrow({ where: { id: sure.t.id } })).status).toBe("POSTED");
    expect((await prisma.coethaProposal.findUniqueOrThrow({ where: { id: unsure.p.id } })).status).toBe("PROPOSED");
    expect((await prisma.bankTransaction.findUniqueOrThrow({ where: { id: dup.t.id } })).status).toBe("UNREVIEWED");
    // Nothing new since the last pass: nothing to do.
    expect(await runDailyCoethaBookkeeping()).toMatchObject({ ran: 0 });
    // Continuous: a new transaction Coetha categorizes posts on the next pass, the same day.
    const later = await w.row("Fictional Printer Ink", -4200, 0.95);
    expect(await runDailyCoethaBookkeeping()).toMatchObject({ ran: 1, posted: 1 });
    expect((await prisma.bankTransaction.findUniqueOrThrow({ where: { id: later.t.id } })).status).toBe("POSTED");
    // Held and uncertain rows stay as they were; nothing posts twice.
    expect((await prisma.bankTransaction.findUniqueOrThrow({ where: { id: dup.t.id } })).status).toBe("UNREVIEWED");
    expect(await prisma.journalEntry.count({ where: { clientId: w.biz.id, source: { not: "OPENING" } } as never })).toBe(2);
    expect(await runDailyCoethaBookkeeping()).toMatchObject({ ran: 0 });
  });

  it("no dollar limit: routine rows post whatever the amount; only exceptions are held for Tabitha, with the reason", async () => {
    const w = await world();
    await setOwnerSwitch(w.tabitha, "coetha", true);
    await setOwnerSwitch(w.tabitha, "coethaAutoPost", true);
    await prisma.bookkeepingAccount.update({ where: { id: w.acct.id }, data: { ownershipStatus: "VERIFIED" } });
    // A large routine expense to an account already in use posts (no cap).
    const small = await w.row("Fictional Office Supply small", -1_200, 0.97, { date: new Date("2026-02-10") });
    await runDailyCoethaBookkeeping();
    expect((await prisma.bankTransaction.findUniqueOrThrow({ where: { id: small.t.id } })).status).toBe("POSTED");
    await prisma.auditLog.deleteMany({ where: { action: "coetha.daily_bookkeeping" } });
    const big = await w.row("Fictional Insurance Premium", -1_850_000, 0.99);
    // Payroll: held until the tax classification is set and a payroll report covers the month.
    const payroll = await w.row("ADP WAGE PAY (fictional)", -1_000_000, 0.99);
    // The same bank transaction under two GL accounts: a duplicate.
    const twin = await w.row("Fictional Utility", -4_000, 0.99, { providerId: "plaid-t1", source: "PLAID" });
    const second = await prisma.ledgerAccount.create({ data: { clientId: w.biz.id, code: "1090", name: "Checking (duplicate feed)", type: "ASSET", subtype: "BANK" } });
    await prisma.bankTransaction.create({ data: { clientId: w.biz.id, accountId: second.id, date: new Date("2026-03-10"), amountCents: -4_000, description: "Fictional Utility", fingerprint: "fp-twin", providerId: "plaid-t1", source: "PLAID" } });
    // A transfer Coetha classified with confidence posts too (she asks only when she can't tell).
    const transfer = await w.row("ONLINE TRANSFER W849 (fictional)", -208_401, 0.99);
    await prisma.coethaProposal.update({ where: { id: transfer.p.id }, data: { payload: { ...(transfer.p.payload as object), accountId: second.id } } });

    // A large first posting to an account never used before posts too (no dollar thresholds).
    const fresh = await prisma.ledgerAccount.create({ data: { clientId: w.biz.id, code: "6990", name: "Fictional New Expense", type: "EXPENSE" } });
    const novel = await w.row("Fictional First Big Purchase", -1_500_000, 0.99);
    await prisma.coethaProposal.update({ where: { id: novel.p.id }, data: { payload: { ...(novel.p.payload as object), accountId: fresh.id } } });

    await runDailyCoethaBookkeeping();
    const status = async (id: string) => (await prisma.bankTransaction.findUniqueOrThrow({ where: { id } })).status;
    const why = async (id: string) => (await prisma.coethaProposal.findUniqueOrThrow({ where: { id } })).payload as { exception?: { reason: string; checked: string[] } };
    expect(await status(big.t.id)).toBe("POSTED");
    expect(await status(payroll.t.id)).toBe("UNREVIEWED");
    expect((await why(payroll.p.id)).exception?.reason).toMatch(/tax classification/);
    expect(await status(twin.t.id)).toBe("UNREVIEWED");
    expect((await why(twin.p.id)).exception?.reason).toMatch(/^Duplicate/);
    expect(await status(transfer.t.id)).toBe("POSTED");
    expect(await status(novel.t.id)).toBe("POSTED");

    // Classified, and a payroll report for March on file: routine payroll posts the next day.
    await prisma.bookkeepingProfile.update({ where: { clientId: w.biz.id }, data: { taxClassification: "FORM_1120S" } });
    const pdf = await PDFDocument.create(); pdf.addPage();
    const doc = await staffUploadDocument(w.tabitha as never, { clientId: w.biz.id, category: "PAYROLL", title: "March 2026 payroll register (fictional)", year: 2026, visibility: "STAFF_ONLY", bytes: await pdf.save(), originalName: "payroll.pdf", notify: false });
    await prisma.document.update({ where: { id: doc.id }, data: { month: 3, docType: "PAYROLL_REPORT", scanStatus: "CLEAN" } });
    await prisma.auditLog.deleteMany({ where: { action: "coetha.daily_bookkeeping" } });
    await runDailyCoethaBookkeeping();
    expect(await status(payroll.t.id)).toBe("POSTED");
    expect(await status(twin.t.id)).toBe("UNREVIEWED");
  });
});

describe("Coetha's monthly monitor covers the whole year", () => {
  it("earlier unreconciled months are checked too, a few per run, each at most once a day", async () => {
    const w = await world();
    void w;
    const r1 = await runDailyWorkflowMonitor(new Date("2026-12-04T15:00:00Z"), { perClient: 4 });
    expect(r1.ran).toBe(4);
    const months = (await prisma.auditLog.findMany({ where: { action: "coetha.workflow_checked" }, select: { details: true } })).map((a) => (a.details as { month: string }).month).sort();
    expect(months).toEqual(["2026-01", "2026-02", "2026-03", "2026-11"]); // the work month, then the oldest
    const r2 = await runDailyWorkflowMonitor(new Date("2026-12-04T16:00:00Z"), { perClient: 4 });
    expect(r2.ran).toBe(4); // the next months, not the same ones again
    const all = (await prisma.auditLog.findMany({ where: { action: "coetha.workflow_checked" }, select: { details: true } })).map((a) => (a.details as { month: string }).month);
    expect(new Set(all).size).toBe(all.length);
  });
});

describe("interrupted or repeated runs never post twice", () => {
  it("two runs at once, or a rerun after an interruption: each proposal is posted once", async () => {
    const w = await world();
    await setOwnerSwitch(w.tabitha, "coetha", true);
    await setOwnerSwitch(w.tabitha, "coethaAutoPost", true);
    await prisma.bookkeepingAccount.update({ where: { id: w.acct.id }, data: { ownershipStatus: "VERIFIED" } });
    const a = await w.row("Fictional Office Supply", -2500, 0.97);
    const b = await w.row("Fictional Printer Paper", -1800, 0.95);
    await Promise.all([runDailyCoethaBookkeeping(), runDailyCoethaBookkeeping()]);
    // As if the day's run were interrupted and started again.
    await prisma.auditLog.deleteMany({ where: { action: "coetha.daily_bookkeeping" } });
    await runDailyCoethaBookkeeping();
    for (const r of [a, b]) {
      expect(await prisma.journalLine.count({ where: { entry: { clientId: w.biz.id }, accountId: w.supplies.id, debitCents: -r.t.amountCents } })).toBe(1);
    }
  });
});
