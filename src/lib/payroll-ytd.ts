/**
 * Year-to-date payroll for a business, from its pay runs' employee lines (the same lines the office
 * imports from the ADP register): per employee and in total. Pure, so the client page and the tests
 * compute it the same way. Amounts are in cents.
 */
export type PayLine = {
  employeeName: string;
  grossCents: number;
  federalWhCents: number;
  ssEeCents: number;
  medicareEeCents: number;
  stateWhCents: number;
  otherEeTaxCents: number;
  employerTaxCents: number;
  deductionsCents: number;
  netPayCents: number;
};

export type YtdRow = {
  name: string;
  payDates: number;
  grossCents: number;
  /** Federal, Social Security, Medicare, state and other taxes withheld from the employee. */
  withheldCents: number;
  employerTaxCents: number;
  deductionsCents: number;
  netPayCents: number;
};

export type PayrollYtd = {
  year: number;
  through: string | null;
  payDates: number;
  employees: YtdRow[];
  totals: Omit<YtdRow, "name" | "payDates">;
};

const key = (name: string) => name.trim().replace(/\s+/g, " ").toLowerCase();

/** Sums each employee's lines across the year's pay runs. `runs` are the paid runs only. */
export function summarizePayrollYtd(year: number, runs: { payDate: string; lines: PayLine[] }[]): PayrollYtd {
  const inYear = runs.filter((r) => r.payDate.startsWith(`${year}-`));
  const by = new Map<string, YtdRow & { dates: Set<string> }>();
  for (const r of inYear) {
    for (const l of r.lines) {
      const k = key(l.employeeName);
      if (!k) continue;
      const row = by.get(k) ?? { name: l.employeeName.trim().replace(/\s+/g, " "), payDates: 0, dates: new Set<string>(), grossCents: 0, withheldCents: 0, employerTaxCents: 0, deductionsCents: 0, netPayCents: 0 };
      row.dates.add(r.payDate);
      row.grossCents += l.grossCents;
      row.withheldCents += l.federalWhCents + l.ssEeCents + l.medicareEeCents + l.stateWhCents + l.otherEeTaxCents;
      row.employerTaxCents += l.employerTaxCents;
      row.deductionsCents += l.deductionsCents;
      row.netPayCents += l.netPayCents;
      by.set(k, row);
    }
  }
  const employees = [...by.values()]
    .map(({ dates, ...r }) => ({ ...r, payDates: dates.size }))
    .sort((a, b) => b.grossCents - a.grossCents || a.name.localeCompare(b.name));
  const sum = (f: keyof Omit<YtdRow, "name" | "payDates">) => employees.reduce((n, e) => n + e[f], 0);
  const dates = inYear.map((r) => r.payDate).sort();
  return {
    year,
    through: dates.length ? dates[dates.length - 1] : null,
    payDates: new Set(dates).size,
    employees,
    totals: { grossCents: sum("grossCents"), withheldCents: sum("withheldCents"), employerTaxCents: sum("employerTaxCents"), deductionsCents: sum("deductionsCents"), netPayCents: sum("netPayCents") },
  };
}

/** Change requests a client can send, in the client's words. */
export const PAYROLL_CHANGE_KINDS = {
  ADD_EMPLOYEE: "Add a new employee",
  REMOVE_EMPLOYEE: "An employee is leaving",
  PAY_RATE: "Change a pay rate or salary",
  HOURS: "Hours or overtime for a pay date",
  BONUS: "Pay a bonus",
  WITHHOLDING: "Change tax withholding (new W-4)",
  SCHEDULE: "Change the pay schedule",
  OTHER: "Something else",
} as const;
export type PayrollChangeKind = keyof typeof PAYROLL_CHANGE_KINDS;

export const PAYROLL_CHANGE_STATUS = {
  SUBMITTED: "Sent to our office",
  IN_PROGRESS: "Our office is working on it",
  DONE: "Done",
  DECLINED: "Not made — see the office's note",
} as const;
export type PayrollChangeStatus = keyof typeof PAYROLL_CHANGE_STATUS;

/**
 * Who in the office is emailed about a change request. PAYROLL_CHANGE_EMAILS (comma-separated)
 * overrides the default: Tabitha and Phyllis Williams, who runs payroll.
 */
export const DEFAULT_PAYROLL_CHANGE_EMAILS = ["tabitha@tturnerassociates.com", "pwilliams@turnerassociates.business"];
export function payrollChangeRecipients(env: Record<string, string | undefined> = process.env): string[] {
  const raw = env.PAYROLL_CHANGE_EMAILS?.trim();
  const list = raw ? raw.split(/[,;\s]+/) : DEFAULT_PAYROLL_CHANGE_EMAILS;
  return [...new Set(list.map((e) => e.trim().toLowerCase()).filter((e) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)))];
}

/**
 * Text a client types into a change request: trimmed and length-limited, with anything shaped like
 * a Social Security number or a long account number removed (the office collects those by phone or
 * through the secure document vault, never in a request note).
 */
export function cleanChangeText(raw: unknown, max = 2000): string {
  const t = String(raw ?? "").replace(/\r\n/g, "\n").trim().slice(0, max);
  return t
    .replace(/\b\d{3}-?\d{2}-?\d{4}\b/g, "[removed]")
    .replace(/\b\d{8,17}\b/g, "[removed]");
}
