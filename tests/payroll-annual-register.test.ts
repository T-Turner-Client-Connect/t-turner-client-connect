import { beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { makeUser, managed, prisma, resetDb } from "./db";
import { createClient } from "@/lib/services/clients";
import { saveProfile } from "@/lib/services/bookkeeping-clients";
import { setupLedger, categorizeBankTransaction } from "@/lib/services/ledger";
import { staffUploadDocument } from "@/lib/services/documents";
import { registerAccount } from "@/lib/services/bank-accounts";
import { loadRun } from "@/lib/services/payroll";
import { employeeTaxes } from "@/lib/payroll/register";
import { postingGate } from "@/lib/services/coetha-daily";
import { autoImportPayrollReports, autoPostPayroll, clearPayrollBankRows, retireBlockedPayrollDrafts, runPayrollForClient } from "@/lib/services/payroll-auto";
import { consolidateReasons, directPayrollPostings, payrollMonthsOnFile, reviewDirectPostings } from "@/lib/services/payroll-evidence";
import { filePayrollReport } from "@/lib/services/coetha-checklist";
import { prepareDecisions } from "@/lib/services/coetha-decisions";
import { decisionsNeeded } from "@/lib/services/coetha-briefing";
import { monthlyChecklist } from "@/lib/services/monthly-workflow";
import { businessOverview } from "@/lib/services/business-overview";

// Fictional business, employees, figures and bank rows only. One ADP register covering January
// through September 2026 (one pay date a month), built from the fictional sample register.
const NOW = new Date("2026-12-09T12:00:00Z");
const MONTHS = ["01", "02", "03", "04", "05", "06", "07", "08", "09"];
const PAY_DAY = "15";

function annualRegister() {
  const sample = readFileSync(path.join(import.meta.dirname, "fixtures/payroll/adp-run-register.csv"), "utf8").split(/\r?\n/);
  const header = sample.slice(0, 2);
  const oneDate = sample.filter((l) => l.startsWith("10/09/2026"));
  const body = MONTHS.flatMap((m) => oneDate.map((l) => l.replace("10/09/2026", `${m}/${PAY_DAY}/2026`)));
  return new TextEncoder().encode([...header, ...body].join("\n"));
}

beforeEach(async () => { await resetDb(); });

async function world() {
  const tabitha = await makeUser("ADMIN", "Tabitha");
  await prisma.ownerAccess.create({ data: { userId: tabitha.id, isPrimary: true, scope: "FULL" } });
  const biz = await createClient(tabitha, { businessName: "Pretend Harbor Insurance Agency LLC", clientType: "BUSINESS", status: "ACTIVE" });
  await managed(biz.id);
  await saveProfile(tabitha, biz.id, { active: true, frequency: "MONTHLY", payroll: true, payrollFrequency: "MONTHLY", payrollProvider: "ADP" });
  await setupLedger(tabitha, biz.id, { basis: "CASH" });
  // Recorded as an S corporation, with a fictional owner who is on the register.
  await prisma.bookkeepingProfile.update({ where: { clientId: biz.id }, data: { taxClassification: "FORM_1120S" } });
  const contact = await prisma.contact.create({ data: { clientId: biz.id, name: "Ana Rivera (fictional)" } });
  await prisma.businessOwner.create({ data: { clientId: biz.id, contactId: contact.id } });
  const cash = await prisma.ledgerAccount.findFirstOrThrow({ where: { clientId: biz.id, code: "1000" } });
  const acct = await registerAccount(tabitha, biz.id, { institution: "Pretend Bank", accountType: "CHECKING", last4: "5502", gl: cash.id } as never);
  await prisma.bookkeepingAccount.update({ where: { id: acct.id }, data: { ownershipStatus: "VERIFIED" } });
  const officer = await prisma.ledgerAccount.create({ data: { clientId: biz.id, code: "7005", name: "Officer Compensation", type: "EXPENSE" } });
  let n = 0;
  const bankRow = (date: string, cents: number, description: string) => prisma.bankTransaction.create({ data: { clientId: biz.id, accountId: cash.id, date: new Date(`${date}T00:00:00Z`), amountCents: cents, description, fingerprint: `ar-${n++}` } });
  await bankRow("2026-01-02", 50_000_000, "Pretend opening deposit");
  // The annual register, uploaded once and (as happened before the fix) filed under its last month.
  const doc = await staffUploadDocument(tabitha, { clientId: biz.id, category: "BOOKKEEPING", title: "ADP payroll register 2026 (pretend)", year: 2026, month: 9, visibility: "STAFF_ONLY", docType: "PAYROLL_REPORT", bytes: annualRegister(), originalName: "adp-2026-register.csv", allowSpreadsheet: true, notify: false } as never);
  return { tabitha, biz, cash, officer, bankRow, doc };
}

describe("one annual ADP register supports every payroll month it contains", () => {
  it("covers January–September for the import, the checklist filing and the posting safeguards, without moving or copying the file", async () => {
    const w = await world();
    expect(await autoImportPayrollReports(w.tabitha, w.biz.id)).toEqual({ imported: 9, issues: 0 });
    const covered = await payrollMonthsOnFile(w.biz.id);
    for (const m of MONTHS) expect(covered.has(`2026-${m}`)).toBe(true);

    // Coetha files the same register for March, then for September: the period widens, the record
    // and file stay the same, and no month drops out.
    const before = await prisma.document.findUniqueOrThrow({ where: { id: w.doc.id }, select: { fileId: true } });
    await filePayrollReport(w.tabitha, w.biz.id, w.doc.id, "2026-03");
    await filePayrollReport(w.tabitha, w.biz.id, w.doc.id, "2026-09");
    const after = await prisma.document.findUniqueOrThrow({ where: { id: w.doc.id } });
    expect(after.fileId).toBe(before.fileId);
    expect(after.title).toBe("ADP payroll register 2026 (pretend)");
    expect(after.periodStart!.toISOString().slice(0, 10)).toBe("2026-03-01");
    expect(after.periodEnd!.toISOString().slice(0, 10)).toBe("2026-09-30");
    expect(await prisma.document.count({ where: { clientId: w.biz.id, docType: "PAYROLL_REPORT" } })).toBe(1);

    // A January payroll tax withdrawal is no longer refused for "no payroll report on file".
    const jan = await w.bankRow("2026-01-15", -12_345, "ADP TAX (pretend)");
    const gate = await postingGate(w.biz.id, [{ rowId: jan.id, accountId: w.officer.id }], NOW);
    expect(gate.get(jan.id)).not.toMatch(/no payroll report/);
    expect(gate.get(jan.id)).toMatch(/recorded from the report/);
  });

  it("a register's months count even when only its filing history shows them (the document was moved month to month before)", async () => {
    const w = await world();
    // No import (say the PDF couldn't be read): Coetha filed it for January, then for September.
    await filePayrollReport(w.tabitha, w.biz.id, w.doc.id, "2026-01");
    await prisma.document.update({ where: { id: w.doc.id }, data: { year: 2026, month: 9, periodStart: new Date("2026-09-01T00:00:00Z"), periodEnd: new Date("2026-09-30T00:00:00Z") } });
    const covered = await payrollMonthsOnFile(w.biz.id);
    expect(covered.has("2026-01")).toBe(true);
    expect(covered.has("2026-09")).toBe(true);
  });

  it("audits owner pay already posted from the bank, holds further owner payroll, never presents payroll drafts it can't post, and prevents double counting", async () => {
    const w = await world();
    await autoImportPayrollReports(w.tabitha, w.biz.id);
    const runs = await prisma.payrollRun.findMany({ where: { clientId: w.biz.id }, orderBy: { checkDate: "asc" } });
    const versions = await Promise.all(runs.map((r) => loadRun(w.biz.id, r.id).then((x) => x.version)));
    // Each month's bank withdrawals, exactly as on the register: net pay and the tax impound.
    const net: string[] = [], tax: string[] = [];
    for (const [i, v] of versions.entries()) {
      const d = `2026-${MONTHS[i]}-${PAY_DAY}`;
      net.push((await w.bankRow(d, -v.netPayCents, "ADP WAGE PAY (pretend)")).id);
      tax.push((await w.bankRow(d, -(employeeTaxes(v) + v.employerTaxCents), "Automatic Debit ADP Tax ADP Tax (pretend)")).id);
    }
    // Before the fix: September's two withdrawals were posted straight to 7005 Officer Compensation.
    await categorizeBankTransaction(w.tabitha, w.biz.id, net[8], { accountId: w.officer.id });
    await categorizeBankTransaction(w.tabitha, w.biz.id, tax[8], { accountId: w.officer.id });
    const officerLines = () => prisma.journalLine.count({ where: { accountId: w.officer.id } });
    expect(await officerLines()).toBe(2);

    // The audit finds both, and Coetha's update raises it once.
    const audit = await directPayrollPostings(w.biz.id);
    expect(audit.map((a) => a.txnId).sort()).toEqual([net[8], tax[8]].sort());
    expect(audit.every((a) => a.owner && a.account === "7005 Officer Compensation")).toBe(true);
    const needs = await decisionsNeeded(w.biz.id, NOW);
    expect(needs.find((d) => d.key === "payroll_audit")?.text).toMatch(/2 payroll withdrawals were already posted from the bank to 7005 Officer Compensation/);
    // Payroll withdrawals are not listed as "couldn't identify".
    expect(needs.find((d) => d.key === "unclear")?.text ?? "").not.toMatch(/ADP/);

    // Owner payroll waits for the audit: nothing more reaches Officer Compensation.
    const held = await autoPostPayroll(w.tabitha, w.biz.id);
    expect(held.posted).toBe(0);
    expect(held.held.filter((h) => /Owner payroll waits/.test(h.reason))).toHaveLength(9);
    expect(await officerLines()).toBe(2);

    // A drafted July entry to Officer Compensation is not put on the card; an older draft comes off it.
    const r = await prepareDecisions(w.tabitha, w.biz.id, [{ type: "post_bank_row", bankTransactionId: tax[6], date: `2026-07-${PAY_DAY}`, amount: -(await prisma.bankTransaction.findUniqueOrThrow({ where: { id: tax[6] } })).amountCents / 100, accountCode: "7005", reason: "ADP tax debit, officer" }] as never, "chat");
    expect(r[0].ok).toBe(false);
    expect(r[0].message).toMatch(/recorded from the report/);
    expect(await prisma.coethaProposal.count({ where: { clientId: w.biz.id, bankTransactionId: tax[6], status: "PROPOSED" } })).toBe(0);
    const crun = await prisma.coethaRun.create({ data: { clientId: w.biz.id, trigger: "DECISIONS", startedById: w.tabitha.id, model: "decisions", status: "OK", finishedAt: new Date() } });
    const old = await prisma.coethaProposal.create({ data: { clientId: w.biz.id, runId: crun.id, kind: "CATEGORY", bankTransactionId: tax[5], confidence: 1, reason: "old draft", model: "decisions", inputHash: "t", payload: { accountId: w.officer.id, accountCode: "7005", accountName: "Officer Compensation" } } });
    expect(await retireBlockedPayrollDrafts(w.tabitha, w.biz.id)).toBe(1);
    const retired = await prisma.coethaProposal.findUniqueOrThrow({ where: { id: old.id } });
    expect(retired.status).toBe("SUPERSEDED");
    expect(retired.decisionNote).toMatch(/recorded from the report/);

    // Tabitha's answer (here: keep September as posted) closes the audit; owner payroll resumes from
    // the register. September's run is still refused: the bank postings already recorded it.
    expect(await reviewDirectPostings(w.tabitha, w.biz.id, [], "keep", "Fictional: confirmed S corporation for 2026.")).toBe(2);
    expect(await directPayrollPostings(w.biz.id)).toEqual([]);
    const post = await autoPostPayroll(w.tabitha, w.biz.id);
    expect(post.posted).toBe(8);
    expect(post.held.map((h) => h.reason).join(" ")).toMatch(/would count the payroll twice/);

    // The bank's withdrawals clear against the register's liabilities, exactly once.
    const c = await clearPayrollBankRows(w.tabitha, w.biz.id, { now: NOW });
    expect(c.refused).toEqual([]);
    expect(c.posted).toBe(16);
    expect((await clearPayrollBankRows(w.tabitha, w.biz.id, { now: NOW })).posted).toBe(0);
    const taxRow = await prisma.bankTransaction.findUniqueOrThrow({ where: { id: tax[0] } });
    const taxLine = await prisma.journalLine.findFirstOrThrow({ where: { entryId: taxRow.journalEntryId!, debitCents: { gt: 0 } }, include: { account: true } });
    expect(taxLine.account.code).toBe("2200");
    // Officer Compensation holds only the owner's gross wages from the register (plus September's two reviewed entries).
    expect(await prisma.journalLine.count({ where: { accountId: w.officer.id, entry: { source: { not: "PAYROLL" } } } })).toBe(2);

    // Re-running the whole payroll pass and the import changes nothing.
    const again = await runPayrollForClient(w.tabitha, w.biz.id, { now: NOW });
    expect(again).toMatchObject({ imported: 0, runsPosted: 0, rowsCleared: 0 });
    expect(await prisma.payrollRun.count({ where: { clientId: w.biz.id } })).toBe(9);
  });

  it("with the report filed only as a document (no pay runs), payroll posts from the bank as before, but a payroll-tax withdrawal never goes to Officer Compensation", async () => {
    const w = await world();
    const wages = await prisma.ledgerAccount.create({ data: { clientId: w.biz.id, code: "7010", name: "Wages & Salaries", type: "EXPENSE" } });
    const net = await w.bankRow("2026-09-15", -150_000, "ADP WAGE PAY (pretend)");
    const tax = await w.bankRow("2026-09-15", -40_000, "ADP TAX (pretend)");
    const gate = await postingGate(w.biz.id, [{ rowId: net.id, accountId: wages.id }, { rowId: tax.id, accountId: w.officer.id }], NOW);
    expect(gate.get(net.id) ?? null).toBeNull();
    expect(gate.get(tax.id)).toMatch(/payroll tax payment, not the owner's pay/);
    // Nothing imported, so no "unmatched" summary and no audit for wage postings from the bank.
    await categorizeBankTransaction(w.tabitha, w.biz.id, net.id, { accountId: wages.id });
    expect(await directPayrollPostings(w.biz.id)).toEqual([]);
  });

  it("the Bookkeeping overview and monthly checklist open for every month the register covers (filed under one month only)", async () => {
    const w = await world();
    await autoImportPayrollReports(w.tabitha, w.biz.id);
    // The register is filed under September with no period; January–August are covered by its pay runs.
    for (const m of MONTHS) {
      const c = await monthlyChecklist(w.biz.id, 2026, Number(m), { today: "2026-12-09" });
      const item = c.items.find((i) => i.key === "PAYROLL")!;
      expect(item.detail).not.toMatch(/no payroll report/i);
      await expect(businessOverview(w.tabitha, w.biz.id, `2026-${m}`)).resolves.toBeTruthy();
    }
  });

  it("says one reason once for many entries", () => {
    const msgs = MONTHS.flatMap((m) => [1, 2].map(() => `Payroll: no payroll report (ADP register or journal) for 2026-${m} is on file to verify the wages.`));
    const out = consolidateReasons(msgs);
    expect(out).toEqual(["Payroll: no payroll report (ADP register or journal) for 2026-01 to 2026-09 is on file to verify the wages. (18 entries)"]);
    expect(consolidateReasons(["A", "B", "A"])).toEqual(["A (2 entries)", "B"]);
  });
});
