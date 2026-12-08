import { beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { makeUser, managed, prisma, resetDb } from "./db";
import { createClient } from "@/lib/services/clients";
import { saveProfile } from "@/lib/services/bookkeeping-clients";
import { setupLedger, categorizeBankTransaction } from "@/lib/services/ledger";
import { staffUploadDocument } from "@/lib/services/documents";
import { registerAccount } from "@/lib/services/bank-accounts";
import { loadRun, postPayrollRun } from "@/lib/services/payroll";
import { employeeTaxes } from "@/lib/payroll/register";
import { postingGate } from "@/lib/services/coetha-daily";
import { autoImportPayrollReports, autoPostPayroll, clearPayrollBankRows, payrollExceptions, resolveReportIssue, sameName } from "@/lib/services/payroll-auto";

// Fictional business, employees, figures and bank rows only (tests/fixtures/payroll).
const fixture = (f: string) => new Uint8Array(readFileSync(path.join(import.meta.dirname, "fixtures/payroll", f)));
const NOW = new Date("2026-11-15T12:00:00Z");

beforeEach(async () => { await resetDb(); });

async function world(classification: string | null = "FORM_1120S") {
  const tabitha = await makeUser("ADMIN", "Tabitha");
  await prisma.ownerAccess.create({ data: { userId: tabitha.id, isPrimary: true, scope: "FULL" } });
  const biz = await createClient(tabitha, { businessName: "Pretend Lakeside Bakery LLC", clientType: "BUSINESS", status: "ACTIVE" });
  await managed(biz.id);
  await saveProfile(tabitha, biz.id, { active: true, frequency: "MONTHLY", payroll: true, payrollFrequency: "BIWEEKLY", payrollProvider: "ADP" });
  await setupLedger(tabitha, biz.id, { basis: "CASH" });
  await prisma.bookkeepingProfile.update({ where: { clientId: biz.id }, data: { taxClassification: classification } });
  const cash = await prisma.ledgerAccount.findFirstOrThrow({ where: { clientId: biz.id, code: "1000" } });
  const upload = (f: string) => staffUploadDocument(tabitha, { clientId: biz.id, category: "BOOKKEEPING", title: "Payroll register (pretend)", year: 2026, month: 10, visibility: "STAFF_ONLY", docType: "PAYROLL_REPORT", bytes: fixture(f), originalName: f, allowSpreadsheet: true, notify: false } as never);
  let n = 0;
  const bankRow = (date: string, cents: number, description: string) => prisma.bankTransaction.create({ data: { clientId: biz.id, accountId: cash.id, date: new Date(`${date}T00:00:00Z`), amountCents: cents, description, fingerprint: `pa-${n++}` } });
  return { tabitha, biz, cash, upload, bankRow };
}

describe("ADP payroll reports, recognized and posted by Coetha", () => {
  it("imports an uploaded register once (one processed run per check date); a second pass changes nothing", async () => {
    const w = await world();
    await w.upload("adp-run-register.csv");
    const r = await autoImportPayrollReports(w.tabitha, w.biz.id);
    expect(r).toEqual({ imported: 2, issues: 0 });
    const runs = await prisma.payrollRun.findMany({ where: { clientId: w.biz.id }, orderBy: { checkDate: "asc" } });
    expect(runs.map((x) => [x.checkDate.toISOString().slice(0, 10), x.status])).toEqual([["2026-10-09", "PROCESSED"], ["2026-10-23", "PROCESSED"]]);
    expect(await autoImportPayrollReports(w.tabitha, w.biz.id)).toEqual({ imported: 0, issues: 0 });
    expect(await prisma.payrollRun.count({ where: { clientId: w.biz.id } })).toBe(2);
  });

  it("a second report with different figures for the same check date is an exception, never a second run", async () => {
    const w = await world();
    await w.upload("adp-run-register.csv");
    await autoImportPayrollReports(w.tabitha, w.biz.id);
    // The same pay dates, one employee's gross and net changed (fictional).
    const text = readFileSync(path.join(import.meta.dirname, "fixtures/payroll/adp-run-register.csv"), "utf8").replace('"2,400.00",192.00,148.80,34.80,96.00,401.00,"1,527.40"', '"2,500.00",192.00,148.80,34.80,96.00,401.00,"1,627.40"');
    await staffUploadDocument(w.tabitha, { clientId: w.biz.id, category: "BOOKKEEPING", title: "Payroll register v2 (pretend)", year: 2026, month: 10, visibility: "STAFF_ONLY", docType: "PAYROLL_REPORT", bytes: new TextEncoder().encode(text), originalName: "register-v2.csv", allowSpreadsheet: true, notify: false } as never);
    const r = await autoImportPayrollReports(w.tabitha, w.biz.id);
    expect(r).toEqual({ imported: 0, issues: 1 });
    expect(await prisma.payrollRun.count({ where: { clientId: w.biz.id } })).toBe(2);
    const ex = await payrollExceptions(w.biz.id);
    expect(ex).toHaveLength(1);
    expect(ex[0]).toMatchObject({ kind: "REPORT" });
    expect(ex[0].reason).toMatch(/2026-10-09 already has a pay run from another report with different figures/);
    await resolveReportIssue(w.tabitha, w.biz.id, ex[0].id, "Kept the first register; the second was a preview.");
    expect(await payrollExceptions(w.biz.id)).toHaveLength(0);
  });

  it("never guesses owner compensation: waits for the classification, the owners, or an owner on the register", async () => {
    const w = await world(null);
    await w.upload("adp-run-register.csv");
    await autoImportPayrollReports(w.tabitha, w.biz.id);
    let r = await autoPostPayroll(w.tabitha, w.biz.id);
    expect(r.posted).toBe(0);
    expect(r.held[0].reason).toMatch(/tax classification isn't set/);
    // Held once per run, not repeated every pass.
    await autoPostPayroll(w.tabitha, w.biz.id);
    expect(await prisma.payrollRunEvent.count({ where: { kind: "AUTO_POST_HELD" } })).toBe(2);
    expect((await payrollExceptions(w.biz.id)).filter((e) => e.kind === "RUN")).toHaveLength(2);

    await prisma.bookkeepingProfile.update({ where: { clientId: w.biz.id }, data: { taxClassification: "SCHEDULE_C" } });
    r = await autoPostPayroll(w.tabitha, w.biz.id);
    expect(r.held[0].reason).toMatch(/owners aren't recorded/);
    const contact = await prisma.contact.create({ data: { clientId: w.biz.id, name: "Ana Rivera (fictional)" } });
    await prisma.businessOwner.create({ data: { clientId: w.biz.id, contactId: contact.id } });
    r = await autoPostPayroll(w.tabitha, w.biz.id);
    expect(r.posted).toBe(0);
    expect(r.held[0].reason).toMatch(/Rivera, Ana.*matches a recorded owner/);
    expect(await prisma.journalEntry.count({ where: { clientId: w.biz.id, source: "PAYROLL" } })).toBe(0);

    // An S corporation pays its owner W-2 wages: supported, posted.
    await prisma.bookkeepingProfile.update({ where: { clientId: w.biz.id }, data: { taxClassification: "FORM_1120S" } });
    r = await autoPostPayroll(w.tabitha, w.biz.id);
    expect(r.posted).toBe(2);
    expect(await payrollExceptions(w.biz.id)).toHaveLength(0);
  });

  it("with a bank feed, posts net pay through Net Pay Clearing and clears the bank's exact withdrawals — no double count", async () => {
    const w = await world();
    const acct = await registerAccount(w.tabitha, w.biz.id, { institution: "Pretend Bank", accountType: "CHECKING", last4: "4411", gl: w.cash.id } as never);
    await prisma.bookkeepingAccount.update({ where: { id: acct.id }, data: { ownershipStatus: "VERIFIED" } });
    await w.bankRow("2026-10-01", 5000000, "Pretend deposit");
    await w.upload("adp-run-register.csv");
    await autoImportPayrollReports(w.tabitha, w.biz.id);
    const run = (await prisma.payrollRun.findFirstOrThrow({ where: { clientId: w.biz.id }, orderBy: { checkDate: "asc" } }));
    const { version: v } = await loadRun(w.biz.id, run.id);
    const net = await w.bankRow("2026-10-08", -v.netPayCents, "ADP WAGE PAY 123456 (pretend)");
    const tax = await w.bankRow("2026-10-08", -(employeeTaxes(v) + v.employerTaxCents), "ADP TAX 123456 (pretend)");
    const odd = await w.bankRow("2026-10-09", -12345, "ADP WAGE GARN (pretend)");

    const p = await autoPostPayroll(w.tabitha, w.biz.id);
    expect(p.posted).toBe(2);
    const lines = await prisma.journalLine.findMany({ where: { entryId: run.journalEntryId ?? (await prisma.payrollRun.findUniqueOrThrow({ where: { id: run.id } })).journalEntryId! }, include: { account: true } });
    expect(lines.filter((l) => l.account.code === "2205").reduce((s, l) => s + l.creditCents, 0)).toBe(v.netPayCents);
    expect(lines.some((l) => l.account.code === "1000")).toBe(false);

    const c = await clearPayrollBankRows(w.tabitha, w.biz.id, { now: NOW });
    expect(c.refused).toEqual([]);
    expect(c.posted).toBe(2);
    const byId = async (id: string) => prisma.bankTransaction.findUniqueOrThrow({ where: { id } });
    expect((await byId(net.id)).status).toBe("POSTED");
    expect((await byId(tax.id)).status).toBe("POSTED");
    expect((await byId(odd.id)).status).toBe("UNREVIEWED");
    // Clearing is balanced: 2205 nets to zero for the cleared run.
    const clearing = await prisma.ledgerAccount.findFirstOrThrow({ where: { clientId: w.biz.id, code: "2205" } });
    const runEntry = (await prisma.payrollRun.findUniqueOrThrow({ where: { id: run.id } })).journalEntryId!;
    const cl = await prisma.journalLine.findMany({ where: { accountId: clearing.id, entryId: { in: [runEntry, (await byId(net.id)).journalEntryId!] } } });
    expect(cl.reduce((s, l) => s + l.debitCents - l.creditCents, 0)).toBe(0);
    // A second pass doesn't clear anything twice.
    expect((await clearPayrollBankRows(w.tabitha, w.biz.id, { now: NOW })).posted).toBe(0);

    // The unmatched withdrawal can't be expensed as wages: the report already recorded October's payroll.
    const wages = await prisma.ledgerAccount.findFirstOrThrow({ where: { clientId: w.biz.id, code: "7010" } });
    const gate = await postingGate(w.biz.id, [{ rowId: odd.id, accountId: wages.id }], NOW);
    expect(gate.get(odd.id)).toMatch(/would count the payroll twice/);
  });

  it("a wage withdrawal already expensed from the bank stops the report from posting (until recategorized)", async () => {
    const w = await world();
    await w.upload("adp-run-register.csv");
    await autoImportPayrollReports(w.tabitha, w.biz.id);
    const run = await prisma.payrollRun.findFirstOrThrow({ where: { clientId: w.biz.id }, orderBy: { checkDate: "asc" } });
    const { version: v } = await loadRun(w.biz.id, run.id);
    const wages = await prisma.ledgerAccount.findFirstOrThrow({ where: { clientId: w.biz.id, code: "7010" } }).catch(async () => prisma.ledgerAccount.create({ data: { clientId: w.biz.id, code: "7010", name: "Wages & Salaries", type: "EXPENSE" } }));
    const t = await w.bankRow("2026-10-09", -v.netPayCents, "ADP WAGE PAY (pretend)");
    await categorizeBankTransaction(w.tabitha, w.biz.id, t.id, { accountId: wages.id });
    await expect(postPayrollRun(w.tabitha, w.biz.id, run.id)).rejects.toThrow(/would count the payroll twice/);
    const r = await autoPostPayroll(w.tabitha, w.biz.id);
    expect(r.held.find((h) => h.runId === run.id)?.reason).toMatch(/already posted to wage or payroll-tax expense/);
  });

  it("matches register names to owners in either order, and not on one shared word", () => {
    expect(sameName("Rivera, Ana (fictional)", "Ana Rivera")).toBe(true);
    expect(sameName("Ana Rivera", "Rivera Ana")).toBe(true);
    expect(sameName("Rivera, Benito", "Ana Rivera")).toBe(false);
    expect(sameName("Rivera, Ana", "Ana")).toBe(false);
  });
});
