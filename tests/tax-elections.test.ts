import { beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { makeUser, managed, prisma, resetDb } from "./db";
import { createClient } from "@/lib/services/clients";
import { saveProfile } from "@/lib/services/bookkeeping-clients";
import { parseCsv, setupLedger } from "@/lib/services/ledger";
import { readRegister } from "@/lib/payroll/register";
import { createRunsFromPayDates, loadRun, postPayrollRun } from "@/lib/services/payroll";
import { autoPostPayroll } from "@/lib/services/payroll-auto";
import { postingGate } from "@/lib/services/coetha-daily";
import { staffUploadDocument } from "@/lib/services/documents";
import { cancelTaxElection, classificationTimeline, recordTaxElection, taxProfile } from "@/lib/services/tax-classification";

// Fictional business, owner, employees and figures only.
beforeEach(async () => { await resetDb(); });

const register = () => readRegister(parseCsv(readFileSync(path.join(import.meta.dirname, "fixtures/payroll/adp-run-register.csv"), "utf8")), { preset: "ADP_RUN" }).payDates;

async function world() {
  const tabitha = await makeUser("ADMIN", "Tabitha");
  await prisma.ownerAccess.create({ data: { userId: tabitha.id, isPrimary: true, scope: "FULL" } });
  const staff = await makeUser("STAFF", "Daria");
  const biz = await createClient(tabitha, { businessName: "Pretend Agency LLC (fictional)", clientType: "BUSINESS", status: "ACTIVE" });
  await managed(biz.id);
  await saveProfile(tabitha, biz.id, { active: true, frequency: "MONTHLY", payroll: true, payrollFrequency: "BIWEEKLY", payrollProvider: "ADP" });
  await setupLedger(tabitha, biz.id, { basis: "CASH" });
  await prisma.bookkeepingProfile.update({ where: { clientId: biz.id }, data: { taxClassification: "SCHEDULE_C" } });
  // The single member, who is also on the (fictional) ADP register.
  const contact = await prisma.contact.create({ data: { clientId: biz.id, name: "Ana Rivera (fictional)" } });
  await prisma.businessOwner.create({ data: { clientId: biz.id, contactId: contact.id, title: "MEMBER", ownershipBps: 10000 } });
  // Pay runs (already processed at ADP) on the given check dates.
  const runs = async (checkDates: string[]) => {
    const pd = register();
    const payDates = checkDates.map((d, i) => ({ ...pd[i % pd.length], checkDate: d }));
    return (await prisma.$transaction((tx) => createRunsFromPayDates(tx, tabitha, biz.id, { provider: "ADP_RUN", origin: "IMPORT", payDates, alreadyProcessed: true }))).created;
  };
  return { tabitha, staff, biz, runs };
}

describe("a dated S-corporation election", () => {
  it("applies from its effective date only; the 2026 classification and the profile stay as they are", async () => {
    const w = await world();
    await expect(recordTaxElection(w.staff, w.biz.id, { classification: "FORM_1120S", effectiveDate: "2027-01-01" })).rejects.toThrow();
    await recordTaxElection(w.tabitha, w.biz.id, { classification: "FORM_1120S", effectiveDate: "2027-01-01", note: "Form 2553 with the other agency clients (fictional)" });
    await expect(recordTaxElection(w.tabitha, w.biz.id, { classification: "FORM_1120S", effectiveDate: "2027-01-01" })).rejects.toThrow(/already recorded/);

    const on = await classificationTimeline(w.biz.id);
    expect(on("2026-12-31")).toBe("SCHEDULE_C");
    expect(on("2027-01-01")).toBe("FORM_1120S");
    expect((await prisma.bookkeepingProfile.findUniqueOrThrow({ where: { clientId: w.biz.id } })).taxClassification).toBe("SCHEDULE_C");
    const now = await taxProfile(w.biz.id, "2026-12-08");
    expect(now).toMatchObject({ classification: "SCHEDULE_C", recorded: "SCHEDULE_C" });
    expect(now.elections).toMatchObject([{ classification: "FORM_1120S", effectiveDate: "2027-01-01", inEffect: false, priorClassification: "SCHEDULE_C" }]);
    expect((await taxProfile(w.biz.id, "2027-02-28")).classification).toBe("FORM_1120S");
    // Recording it posts and reclassifies nothing.
    expect(await prisma.journalEntry.count({ where: { clientId: w.biz.id } })).toBe(0);
    expect(await prisma.auditLog.count({ where: { clientId: w.biz.id, action: "business.tax_election_recorded" } })).toBe(1);

    const e = await prisma.taxElection.findFirstOrThrow({ where: { clientId: w.biz.id } });
    await cancelTaxElection(w.tabitha, w.biz.id, e.id, "Election withdrawn (fictional)");
    expect((await classificationTimeline(w.biz.id))("2027-06-01")).toBe("SCHEDULE_C");
    expect(await prisma.taxElection.count({ where: { clientId: w.biz.id } })).toBe(1); // kept, not deleted
  });

  it("2026 payroll with the member on the register waits; 2027 payroll posts her pay as officer compensation", async () => {
    const w = await world();
    await recordTaxElection(w.tabitha, w.biz.id, { classification: "FORM_1120S", effectiveDate: "2027-01-01" });
    const [dec, jan] = await w.runs(["2026-12-18", "2027-01-08"]);
    const r = await autoPostPayroll(w.tabitha, w.biz.id);
    expect(r.posted).toBe(1);
    expect(r.held).toHaveLength(1);
    expect(r.held[0]).toMatchObject({ runId: dec });
    expect(r.held[0].reason).toMatch(/matches a recorded owner.*Schedule C/);

    const posted = await prisma.payrollRun.findUniqueOrThrow({ where: { id: jan } });
    const lines = await prisma.journalLine.findMany({ where: { entryId: posted.journalEntryId! }, include: { account: true } });
    const { version } = await loadRun(w.biz.id, jan);
    const ana = (await prisma.payrollRunLine.findMany({ where: { versionId: version.id } })).filter((l) => /Rivera/.test(l.employeeName)).reduce((n, l) => n + l.grossCents, 0);
    expect(ana).toBeGreaterThan(0);
    expect(lines.find((l) => l.account.code === "7005")!.debitCents).toBe(ana);
    expect(lines.find((l) => l.account.code === "7010")!.debitCents).toBe(version.grossCents - ana);
    expect(lines.reduce((n, l) => n + l.debitCents - l.creditCents, 0)).toBe(0);
    // The December run is still unposted; nothing from 2026 was reclassified.
    expect((await prisma.payrollRun.findUniqueOrThrow({ where: { id: dec } })).journalEntryId).toBeNull();
    await expect(postPayrollRun(w.tabitha, w.biz.id, dec)).resolves.toBeTruthy(); // Tabitha may still post it herself
    const decLines = await prisma.journalLine.findMany({ where: { entryId: (await prisma.payrollRun.findUniqueOrThrow({ where: { id: dec } })).journalEntryId! }, include: { account: true } });
    expect(decLines.some((l) => l.account.code === "7005")).toBe(false);
  });

  it("owner wages from the bank: refused for 2026 activity, allowed under the election from 2027", async () => {
    const w = await world();
    await recordTaxElection(w.tabitha, w.biz.id, { classification: "FORM_1120S", effectiveDate: "2027-01-01" });
    await prisma.ledgerBook.update({ where: { clientId: w.biz.id }, data: { openingDate: new Date("2026-01-01T00:00:00Z") } });
    const cash = await prisma.ledgerAccount.findFirstOrThrow({ where: { clientId: w.biz.id, code: "1000" } });
    const officer = await prisma.ledgerAccount.create({ data: { clientId: w.biz.id, code: "7006", name: "Officer Wages (fictional)", type: "EXPENSE" } });
    for (const [y, m] of [[2026, 12], [2027, 1]]) {
      await staffUploadDocument(w.tabitha, { clientId: w.biz.id, category: "BOOKKEEPING", title: `Payroll register ${y}-${m} (fictional)`, year: y, month: m, visibility: "STAFF_ONLY", docType: "PAYROLL_REPORT", bytes: new TextEncoder().encode(`Check Date,Employee Name,Gross Pay,Net Pay\n${m}/15/${y},Pretend Person,100.00,100.00\n`), originalName: `register-${y}-${m}.csv`, allowSpreadsheet: true, notify: false } as never);
    }
    const row = (date: string, n: number) => prisma.bankTransaction.create({ data: { clientId: w.biz.id, accountId: cash.id, date: new Date(`${date}T00:00:00Z`), amountCents: -250000, description: "ADP WAGE PAY (pretend)", fingerprint: `te-${n}` } });
    const dec = await row("2026-12-18", 1);
    const jan = await row("2027-01-08", 2);
    const gate = await postingGate(w.biz.id, [{ rowId: dec.id, accountId: officer.id }, { rowId: jan.id, accountId: officer.id }], new Date("2027-01-20T12:00:00Z"));
    expect(gate.get(dec.id)).toMatch(/Schedule C.*owner draw/);
    expect(gate.get(jan.id)).toBeNull();
  });
});
