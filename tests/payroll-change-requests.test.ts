import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeUser, managed, prisma, resetDb } from "./db";
import { ForbiddenError } from "@/lib/auth/actor";
import { requireClientAccess } from "@/lib/portal/access";
import { createClient, ValidationError } from "@/lib/services/clients";
import { saveProfile } from "@/lib/services/bookkeeping-clients";
import { savePayrollSetup } from "@/lib/services/payroll";
import { payrollPageFor } from "@/lib/services/portal-business-pages";
import { payrollChangesFor, setPayrollChangeStatus, submitPayrollChange } from "@/lib/services/payroll-change-requests";

// Fictional businesses and people only. Email (Resend) is simulated: nothing leaves the test.
const NOW = new Date("2026-12-09T20:00:00Z");
const mail: { to: string; subject: string; text: string }[] = [];
const ENV = { RESEND_API_KEY: "re_test", EMAIL_FROM_ADDRESS: "office@example.com", RESEND_API_BASE: "https://resend.mock", APP_URL: "https://client.example.test" };

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  await resetDb();
  mail.length = 0;
  Object.assign(process.env, ENV);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    if (String(url).startsWith("https://resend.mock/")) {
      const b = JSON.parse(String(init.body));
      mail.push({ to: Array.isArray(b.to) ? b.to[0] : b.to, subject: b.subject, text: b.text });
      return new Response(JSON.stringify({ id: `em${mail.length}` }), { status: 200 });
    }
    throw new Error(`Unexpected network call: ${url}`);
  }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const k of [...Object.keys(ENV), "PAYROLL_CHANGE_EMAILS"]) delete process.env[k];
});

async function portalLogin(clientId: string, name: string, canUploadPayroll = true) {
  const u = await prisma.portalUser.create({ data: { email: `${name.split(" ")[0].toLowerCase()}@example.com`, name, passwordHash: "x", emailVerifiedAt: new Date() } });
  await prisma.portalAccess.create({ data: { portalUserId: u.id, clientId, canUploadPayroll, canViewBookkeeping: true } });
  return u;
}

async function setup() {
  const tabitha = await makeUser("ADMIN", "Tabitha");
  await prisma.ownerAccess.create({ data: { userId: tabitha.id, isPrimary: true, scope: "FULL" } });
  const agency = await createClient(tabitha, { businessName: "Pretend Insurance Agency (FICTIONAL)", clientType: "BUSINESS", status: "ACTIVE" });
  const shop = await createClient(tabitha, { businessName: "Pretend Corner Shop (FICTIONAL)", clientType: "BUSINESS", status: "ACTIVE" });
  for (const c of [agency, shop]) {
    await managed(c.id);
    await saveProfile(tabitha, c.id, { active: true, frequency: "MONTHLY", payroll: true, payrollFrequency: "BIWEEKLY", payrollProvider: "ADP" });
    await savePayrollSetup(tabitha, c.id, { system: "ADP_RUN", frequency: "BIWEEKLY" });
  }
  const owner = await portalLogin(agency.id, "Olive Fictional");
  const viewer = await portalLogin(agency.id, "Vic Fictional", false);
  const other = await portalLogin(shop.id, "Sid Fictional");
  return { tabitha, agency, shop, owner, viewer, other };
}

/** One paid pay run with its employee lines, as an imported ADP register leaves it. */
async function paidRun(clientId: string, checkDate: string, lines: { name: string; gross: number; withheld: number; employer: number }[]) {
  const total = (k: "gross" | "withheld" | "employer") => lines.reduce((n, l) => n + l[k], 0);
  const run = await prisma.payrollRun.create({ data: { clientId, provider: "ADP_RUN", origin: "IMPORT", dedupeKey: `t-${checkDate}`, checkDate: new Date(`${checkDate}T00:00:00Z`), status: "PROCESSED" } });
  const v = await prisma.payrollRunVersion.create({
    data: {
      runId: run.id, number: 1, contentHash: `h-${checkDate}`, checkDate: new Date(`${checkDate}T00:00:00Z`), employees: lines.length,
      grossCents: total("gross"), federalWhCents: total("withheld"), employerTaxCents: total("employer"), netPayCents: total("gross") - total("withheld"),
      lines: { create: lines.map((l, i) => ({ sortOrder: i, employeeName: l.name, grossCents: l.gross, federalWhCents: l.withheld, employerTaxCents: l.employer, netPayCents: l.gross - l.withheld })) },
    },
  });
  await prisma.payrollRun.update({ where: { id: run.id }, data: { currentVersionId: v.id } });
}

const page = async (portalUserId: string, clientId: string) => payrollPageFor(clientId, await requireClientAccess(portalUserId, clientId), portalUserId, "2026-12-09");

describe("The client's Payroll page shows year-to-date pay and the pay schedule from the payroll on file", () => {
  it("per employee and in total, from paid runs only; the schedule follows the latest pay date", async () => {
    const s = await setup();
    await paidRun(s.agency.id, "2026-11-25", [{ name: "Jen Fictional", gross: 183440, withheld: 35517, employer: 14033 }, { name: "Sue Fictional", gross: 64000, withheld: 7563, employer: 7008 }]);
    await paidRun(s.agency.id, "2026-12-09", [{ name: "Jen Fictional", gross: 183440, withheld: 35518, employer: 14033 }]);
    // A draft (not paid) never counts.
    await prisma.payrollRun.create({ data: { clientId: s.agency.id, provider: "ADP_RUN", origin: "IMPORT", dedupeKey: "draft", checkDate: new Date("2026-12-23T00:00:00Z"), status: "DRAFT" } });

    const d = await page(s.owner.id, s.agency.id);
    expect(d.ytd).toMatchObject({ year: 2026, through: "2026-12-09", payDates: 2, totals: { grossCents: 430880, withheldCents: 78598, employerTaxCents: 35074 } });
    expect(d.ytd!.employees.map((e) => [e.name, e.payDates, e.grossCents])).toEqual([["Jen Fictional", 2, 366880], ["Sue Fictional", 1, 64000]]);
    // No pay date was typed in: the schedule comes from the latest paid run, every two weeks.
    expect(d.schedule.slice(0, 2)).toEqual(["2026-12-09", "2026-12-23"]);
    // Another business's payroll is never included.
    expect((await page(s.other.id, s.shop.id)).ytd).toMatchObject({ employees: [], payDates: 0 });
  });
});

describe("Payroll change requests", () => {
  it("a client with payroll access sends one; Tabitha and the payroll preparer are emailed at once; the client sees it", async () => {
    const s = await setup();
    await submitPayrollChange(s.owner.id, s.agency.id, { kind: "PAY_RATE", employeeName: "Jen Fictional", effectiveDate: "2026-12-23", details: "Raise Jen to $24 an hour from the next pay date. SSN 123-45-6789." });
    expect(mail.map((m) => m.to).sort()).toEqual(["pwilliams@turnerassociates.business", "tabitha@tturnerassociates.com"]);
    expect(mail[0].subject).toBe("Payroll change request — Pretend Insurance Agency (FICTIONAL): Change a pay rate or salary");
    expect(mail[0].text).toContain("Raise Jen to $24 an hour");
    expect(mail[0].text).not.toContain("123-45-6789");
    expect(mail[0].text).toContain(`https://client.example.test/bookkeeping/${s.agency.id}/payroll`);
    const d = await page(s.owner.id, s.agency.id);
    expect(d.canRequestChanges).toBe(true);
    expect(d.changes).toHaveLength(1);
    expect(d.changes[0]).toMatchObject({ kind: "Change a pay rate or salary", employeeName: "Jen Fictional", effectiveDate: "2026-12-23", status: "SUBMITTED", statusLabel: "Sent to our office", emailed: true });
    expect(d.changes[0].details).toContain("[removed]");
  });

  it("refuses a login without payroll access, another business's login, and an incomplete request", async () => {
    const s = await setup();
    await expect(submitPayrollChange(s.viewer.id, s.agency.id, { kind: "BONUS", details: "A holiday bonus for Sue." })).rejects.toBeInstanceOf(ForbiddenError);
    expect((await page(s.viewer.id, s.agency.id)).canRequestChanges).toBe(false);
    await expect(submitPayrollChange(s.other.id, s.agency.id, { kind: "BONUS", details: "A holiday bonus for Sue." })).rejects.toThrow();
    await expect(submitPayrollChange(s.owner.id, s.agency.id, { kind: "NOT_A_KIND", details: "Something" })).rejects.toBeInstanceOf(ValidationError);
    await expect(submitPayrollChange(s.owner.id, s.agency.id, { kind: "OTHER", details: "hi" })).rejects.toBeInstanceOf(ValidationError);
    expect(await prisma.payrollChangeRequest.count()).toBe(0);
    expect(mail).toHaveLength(0);
  });

  it("the office marks progress; the client sees the status and note; 'Not made' needs a note; other businesses are untouched", async () => {
    const s = await setup();
    const { id } = await submitPayrollChange(s.owner.id, s.agency.id, { kind: "ADD_EMPLOYEE", employeeName: "New Fictional", details: "New hire starting Monday, $18 an hour." });
    await setPayrollChangeStatus(s.tabitha, s.agency.id, id, "IN_PROGRESS");
    expect((await payrollChangesFor(s.agency.id))[0]).toMatchObject({ status: "IN_PROGRESS", statusLabel: "Our office is working on it" });
    await expect(setPayrollChangeStatus(s.tabitha, s.agency.id, id, "DECLINED")).rejects.toBeInstanceOf(ValidationError);
    await expect(setPayrollChangeStatus(s.tabitha, s.shop.id, id, "DONE")).rejects.toBeInstanceOf(ValidationError);
    await setPayrollChangeStatus(s.tabitha, s.agency.id, id, "DONE", "Added in ADP; first check Dec 23.");
    const d = await page(s.owner.id, s.agency.id);
    expect(d.changes[0]).toMatchObject({ status: "DONE", statusLabel: "Done", officeNote: "Added in ADP; first check Dec 23." });
    expect(await prisma.payrollChangeRequest.count({ where: { clientId: s.shop.id } })).toBe(0);
  });

  it("PAYROLL_CHANGE_EMAILS replaces who is emailed", async () => {
    const s = await setup();
    process.env.PAYROLL_CHANGE_EMAILS = "payroll@example.com";
    await submitPayrollChange(s.owner.id, s.agency.id, { kind: "SCHEDULE", details: "Move pay day to Fridays." });
    expect(mail.map((m) => m.to)).toEqual(["payroll@example.com"]);
  });
});
