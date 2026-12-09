import { prisma } from "@/lib/prisma";

/**
 * The one answer to "is this month's payroll report on file?", used by document recognition, the
 * payroll import, the posting safeguards, the monthly checklist and Coetha's conversation alike.
 *
 * A month is covered when the provider's own report for it is on file:
 * - a pay run imported from a payroll register (or received from the provider) has a check date
 *   in that month — a register covering January through November covers each of those months,
 *   whichever month its document was filed under; or
 * - a document filed as a payroll report names that month, or its period spans it, or Coetha
 *   filed it for that month (one annual register supports every month it covers).
 *
 * Pay runs Coetha or staff entered by hand (origin COETHA / MANUAL) and discarded runs are not the
 * provider's report, so they never count as evidence.
 */
export async function payrollMonthsOnFile(clientId: string): Promise<Set<string>> {
  const months = new Set<string>();
  const runs = await prisma.payrollRun.findMany({ where: { clientId, status: { not: "DISCARDED" }, OR: [{ importId: { not: null } }, { origin: { in: ["IMPORT", "API"] } }] }, select: { checkDate: true } });
  for (const r of runs) months.add(r.checkDate.toISOString().slice(0, 7));
  const docs = await prisma.document.findMany({ where: { clientId, deletedAt: null, docType: "PAYROLL_REPORT" }, select: { year: true, month: true, periodStart: true, periodEnd: true } });
  for (const d of docs) {
    if (d.year && d.month) months.add(`${d.year}-${String(d.month).padStart(2, "0")}`);
    if (d.periodStart && d.periodEnd && d.periodEnd >= d.periodStart) {
      // Every month the period touches (bounded: a report never spans more than a few years).
      const cur = new Date(Date.UTC(d.periodStart.getUTCFullYear(), d.periodStart.getUTCMonth(), 1));
      for (let i = 0; i < 60 && cur <= d.periodEnd; i++) {
        months.add(cur.toISOString().slice(0, 7));
        cur.setUTCMonth(cur.getUTCMonth() + 1);
      }
    }
  }
  // Each month Coetha filed a payroll report for (the record of what she verified it covers). Before
  // filing widened a register's period, filing it for a new month replaced the previous one; this
  // keeps every month it was filed for, as long as the document is still on file as a payroll report.
  const filed = await prisma.auditLog.findMany({ where: { clientId, action: "coetha.checklist_payroll_received" }, select: { entityId: true, details: true } });
  if (filed.length) {
    const live = new Set((await prisma.document.findMany({ where: { clientId, deletedAt: null, docType: "PAYROLL_REPORT", id: { in: filed.map((f) => f.entityId).filter((x): x is string => !!x) } }, select: { id: true } })).map((d) => d.id));
    for (const f of filed) {
      const ym = (f.details as { month?: unknown } | null)?.month;
      if (f.entityId && live.has(f.entityId) && typeof ym === "string" && /^\d{4}-\d{2}$/.test(ym)) months.add(ym);
    }
  }
  return months;
}

/** Whether the payroll report for `ym` (YYYY-MM) is on file. */
export async function payrollReportOnFile(clientId: string, ym: string) {
  return (await payrollMonthsOnFile(clientId)).has(ym);
}

/** "2026-01 to 2026-09" for consecutive months, else a comma list. */
export function monthRange(yms: string[]) {
  const s = [...new Set(yms)].sort();
  if (s.length <= 1) return s.join("");
  const idx = (ym: string) => Number(ym.slice(0, 4)) * 12 + Number(ym.slice(5, 7));
  const consecutive = s.every((m, i) => i === 0 || idx(m) === idx(s[i - 1]) + 1);
  return consecutive ? `${s[0]} to ${s.at(-1)}` : s.join(", ");
}

/**
 * The same reason repeated for many entries, said once: messages that differ only in their month
 * (YYYY-MM) become one line naming the months and how many entries it covers.
 */
export function consolidateReasons(messages: string[]): string[] {
  const groups = new Map<string, { months: string[]; n: number; first: string }>();
  for (const m of messages) {
    const key = m.replace(/\b\d{4}-\d{2}(-\d{2})?\b/g, "#");
    const g = groups.get(key) ?? { months: [], n: 0, first: m };
    g.n++;
    for (const x of m.match(/\b\d{4}-\d{2}\b/g) ?? []) g.months.push(x);
    groups.set(key, g);
  }
  return [...groups.values()].map((g) => {
    const distinct = [...new Set(g.months)];
    if (g.n === 1) return g.first;
    if (distinct.length <= 1) return `${g.first} (${g.n} entries)`;
    // Replace the first month with the range, and drop the repeated ones.
    let done = false;
    const text = g.first.replace(/\b\d{4}-\d{2}\b/g, (x) => (done ? x : ((done = true), monthRange(distinct))));
    return `${text} (${g.n} entries)`;
  });
}

// --- Payroll already posted straight from the bank ----------------------------------------

export type DirectPayrollPosting = { txnId: string; entryId: string; date: string; amountCents: number; description: string; account: string; owner: boolean };

/**
 * Payroll withdrawals already posted from the bank to a wage, officer-compensation or payroll-tax
 * expense account in a month the payroll report covers. With the register on file the payroll is
 * recorded from it (wages, withholdings, employer taxes, net pay), so each of these is either
 * misclassified or would be counted twice. They are reviewed, never reversed automatically; a
 * reviewed one (kept or corrected, at Tabitha's word) leaves the list.
 */
export async function directPayrollPostings(clientId: string): Promise<DirectPayrollPosting[]> {
  const months = await payrollMonthsOnFile(clientId);
  if (!months.size) return [];
  // Wage and payroll-tax expense posted from the bank is a problem only where the register's pay
  // runs record that month's payroll; owner compensation from the bank is reviewed in every month
  // a payroll report covers.
  const runMonths = new Set((await prisma.payrollRun.findMany({ where: { clientId, status: { not: "DISCARDED" } }, select: { checkDate: true } })).map((r) => r.checkDate.toISOString().slice(0, 7)));
  const { OWNER_WAGE_GL } = await import("./coetha-daily");
  const { WAGE_EXPENSE } = await import("./payroll");
  const rows = await prisma.bankTransaction.findMany({ where: { clientId, status: "POSTED", amountCents: { lt: 0 }, journalEntryId: { not: null } }, select: { id: true, date: true, amountCents: true, description: true, journalEntryId: true } });
  const inMonths = rows.filter((r) => months.has(r.date.toISOString().slice(0, 7)));
  if (!inMonths.length) return [];
  const lines = await prisma.journalLine.findMany({ where: { entryId: { in: inMonths.map((r) => r.journalEntryId!) }, debitCents: { gt: 0 }, account: { type: "EXPENSE" }, entry: { reversedBy: null } }, select: { entryId: true, account: { select: { code: true, name: true, type: true } } } });
  const byEntry = new Map<string, { code: string; name: string; type: string }>();
  for (const l of lines) if (WAGE_EXPENSE(l.account) || OWNER_WAGE_GL.test(l.account.name)) byEntry.set(l.entryId, l.account);
  const reviewed = new Set((await prisma.auditLog.findMany({ where: { clientId, action: "payroll.direct_posting_reviewed" }, select: { entityId: true } })).map((a) => a.entityId));
  return inMonths
    .filter((r) => byEntry.has(r.journalEntryId!) && !reviewed.has(r.id) && (OWNER_WAGE_GL.test(byEntry.get(r.journalEntryId!)!.name) || runMonths.has(r.date.toISOString().slice(0, 7))))
    .map((r) => { const a = byEntry.get(r.journalEntryId!)!; return { txnId: r.id, entryId: r.journalEntryId!, date: r.date.toISOString().slice(0, 10), amountCents: r.amountCents, description: r.description, account: `${a.code} ${a.name}`, owner: OWNER_WAGE_GL.test(a.name) }; })
    .sort((a, b) => a.date.localeCompare(b.date));
}

/** One line for Coetha's update and the payroll hold: what was posted from the bank and where. */
export function describeDirectPostings(list: DirectPayrollPosting[]) {
  const usd = (c: number) => `$${(Math.abs(c) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const accounts = [...new Set(list.map((d) => d.account))].join(", ");
  return `${list.length} payroll withdrawal${list.length === 1 ? " was" : "s were"} already posted from the bank to ${accounts} (${list.slice(0, 6).map((d) => `${d.date} ${usd(d.amountCents)}`).join(", ")}${list.length > 6 ? ", …" : ""}), in months the payroll register covers`;
}

/** Tabitha's answer on reviewed direct postings ("keep" as posted, or "corrected" by an entry), recorded per row. */
export async function reviewDirectPostings(actor: { id: string }, clientId: string, txnIds: string[], outcome: "keep" | "corrected", note: string) {
  const { audit } = await import("@/lib/audit");
  const open = new Map((await directPayrollPostings(clientId)).map((d) => [d.txnId, d]));
  const ids = txnIds.length ? txnIds.filter((id) => open.has(id)) : [...open.keys()];
  for (const id of ids) await audit(prisma, { actorId: actor.id, action: "payroll.direct_posting_reviewed", entityType: "BankTransaction", entityId: id, clientId, details: { outcome, note: note.slice(0, 300), entryId: open.get(id)!.entryId, account: open.get(id)!.account } });
  return ids.length;
}
