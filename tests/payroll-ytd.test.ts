import { describe, expect, it } from "vitest";
import { cleanChangeText, DEFAULT_PAYROLL_CHANGE_EMAILS, payrollChangeRecipients, summarizePayrollYtd, type PayLine } from "@/lib/payroll-ytd";

// Fictional people and amounts only.
const line = (employeeName: string, gross: number, net: number, over: Partial<PayLine> = {}): PayLine => ({
  employeeName, grossCents: gross, netPayCents: net, federalWhCents: 0, ssEeCents: 0, medicareEeCents: 0, stateWhCents: 0, otherEeTaxCents: 0, employerTaxCents: 0, deductionsCents: 0, ...over,
});

describe("Year-to-date payroll (pure)", () => {
  const runs = [
    { payDate: "2026-09-09", lines: [line("Pat Fictional", 183440, 147922, { federalWhCents: 20000, ssEeCents: 11373, medicareEeCents: 2660, stateWhCents: 1485, employerTaxCents: 14033 }), line("Lee Fictional", 64000, 56437, { federalWhCents: 2700, ssEeCents: 3968, medicareEeCents: 928, employerTaxCents: 7008 })] },
    { payDate: "2026-09-23", lines: [line("Pat Fictional", 183440, 147923, { federalWhCents: 19999, ssEeCents: 11373, medicareEeCents: 2660, stateWhCents: 1485, employerTaxCents: 14033 }), line("  lee   fictional ", 64000, 56437, { federalWhCents: 2700, ssEeCents: 3968, medicareEeCents: 928, employerTaxCents: 7008 })] },
    // Last year: never counted in this year's figures.
    { payDate: "2025-12-31", lines: [line("Pat Fictional", 999999, 888888)] },
  ];
  const y = summarizePayrollYtd(2026, runs);

  it("adds each employee's pay dates, gross, withholding, employer taxes, deductions and net", () => {
    expect(y.employees.map((e) => e.name)).toEqual(["Pat Fictional", "Lee Fictional"]);
    const pat = y.employees[0];
    expect(pat).toMatchObject({ payDates: 2, grossCents: 366880, netPayCents: 295845, employerTaxCents: 28066 });
    expect(pat.withheldCents).toBe(20000 + 11373 + 2660 + 1485 + 19999 + 11373 + 2660 + 1485);
    // Gross = withheld + deductions + net, line by line, so it does here too.
    expect(pat.grossCents).toBe(pat.withheldCents + pat.deductionsCents + pat.netPayCents);
  });

  it("treats the same name with different spacing or capitals as one employee", () => {
    expect(y.employees).toHaveLength(2);
    expect(y.employees[1]).toMatchObject({ payDates: 2, grossCents: 128000 });
  });

  it("totals the year and says through which pay date; other years are left out", () => {
    expect(y).toMatchObject({ year: 2026, through: "2026-09-23", payDates: 2 });
    expect(y.totals.grossCents).toBe(366880 + 128000);
    expect(y.totals.netPayCents).toBe(295845 + 112874);
    expect(summarizePayrollYtd(2025, runs).totals.grossCents).toBe(999999);
  });

  it("is empty (not zeroed rows) before any pay run is recorded", () => {
    expect(summarizePayrollYtd(2026, [])).toMatchObject({ through: null, payDates: 0, employees: [], totals: { grossCents: 0 } });
  });
});

describe("Payroll change requests (pure parts)", () => {
  it("emails Tabitha and the payroll preparer by default; PAYROLL_CHANGE_EMAILS overrides", () => {
    expect(payrollChangeRecipients({})).toEqual(DEFAULT_PAYROLL_CHANGE_EMAILS);
    expect(DEFAULT_PAYROLL_CHANGE_EMAILS).toEqual(["tabitha@tturnerassociates.com", "pwilliams@turnerassociates.business"]);
    expect(payrollChangeRecipients({ PAYROLL_CHANGE_EMAILS: "A@Example.com, b@example.com; not-an-email, a@example.com" })).toEqual(["a@example.com", "b@example.com"]);
  });

  it("removes anything shaped like a Social Security or account number from what the client types", () => {
    expect(cleanChangeText("New hire SSN 123-45-6789, deposit to 0011223344556")).toBe("New hire SSN [removed], deposit to [removed]");
    expect(cleanChangeText("Raise to $24.50/hr on 2026-12-18 for 40 hours")).toBe("Raise to $24.50/hr on 2026-12-18 for 40 hours");
    expect(cleanChangeText("x".repeat(3000)).length).toBe(2000);
  });
});
