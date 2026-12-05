/**
 * A bank's transaction-history export (the "download transactions" a bank offers when it won't
 * supply a statement): dated rows, each with an amount and often the running balance after it.
 * It is supporting bank documentation, not a statement: it has no statement summary (beginning
 * and ending balance for a period). Read from PDF text lines or from a CSV file.
 */

/** signed: the amount's direction is known (printed with a sign, from debit/credit columns, or from the running balance). */
export type ExportRow = { date: string; description: string; amountCents: number | null; balanceCents: number | null; signed?: boolean };
export type ExportParse = {
  rows: ExportRow[]; // oldest first (the bank's order within a day is kept)
  first: string | null;
  last: string | null;
  /** The date range the export says it covers, when printed ("12/01/2025 - 12/31/2025"). */
  rangeStart: string | null;
  rangeEnd: string | null;
  /** Rows with a running balance, and how many of them follow from the previous one by their amount. */
  withBalance: number;
  balanceBreaks: number;
  /** Signs that were taken from the running balance (an export that lists amounts unsigned). */
  signsFromBalance: number;
};

const MONEY = /(\(?-?\$?\s?-?\d{1,3}(?:,\d{3})*(?:\.\d{2})\)?-?(?:\s?(?:CR|DR))?|\(?-?\$?-?\d+\.\d{2}\)?-?(?:\s?(?:CR|DR))?)/g;
const DATE = /^(\d{1,2})[/-](\d{1,2})[/-](\d{2}|\d{4})\b|^(\d{4})-(\d{2})-(\d{2})\b/;

export function centsOfMoney(token: string): number | null {
  const t = token.replace(/\s+/g, "");
  const neg = /^\(.*\)$/.test(t) || /^-|^\$-|-$/.test(t.replace(/^\(/, "")) || /DR$/i.test(t);
  const digits = t.replace(/CR|DR/gi, "").replace(/[^0-9.]/g, "");
  if (!/^\d+\.\d{2}$/.test(digits)) return null;
  const c = Math.round(Number(digits) * 100);
  return neg ? -c : c;
}

export function ymdOfText(s: string): string | null {
  const m = DATE.exec(s.trim());
  if (!m) return null;
  let y: number, mo: number, d: number;
  if (m[4]) { y = Number(m[4]); mo = Number(m[5]); d = Number(m[6]); }
  else { mo = Number(m[1]); d = Number(m[2]); y = Number(m[3]); if (y < 100) y += 2000; }
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || y < 2000 || y > 2100) return null;
  return `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

function finish(raw: ExportRow[], range: { start: string | null; end: string | null }): ExportParse {
  // Oldest first. Banks list newest first as often as not; the order within a day is kept.
  let rows = raw;
  if (rows.length > 1 && rows[0].date > rows[rows.length - 1].date) rows = [...rows].reverse();
  rows = rows.map((r, i) => ({ r, i })).sort((a, b) => (a.r.date < b.r.date ? -1 : a.r.date > b.r.date ? 1 : a.i - b.i)).map((x) => ({ ...x.r }));
  // Signs from the running balance when the export lists amounts without them.
  let signsFromBalance = 0, breaks = 0;
  for (let i = 1; i < rows.length; i++) {
    const p = rows[i - 1], r = rows[i];
    if (p.balanceCents == null || r.balanceCents == null) continue;
    const delta = r.balanceCents - p.balanceCents;
    if (r.amountCents == null) { r.amountCents = delta; r.signed = true; signsFromBalance++; continue; }
    if (delta === r.amountCents) { r.signed = true; continue; }
    if (delta === -r.amountCents) { r.amountCents = delta; r.signed = true; signsFromBalance++; continue; }
    breaks++;
  }
  const withBalance = rows.filter((r) => r.balanceCents != null).length;
  return { rows, first: rows[0]?.date ?? null, last: rows[rows.length - 1]?.date ?? null, rangeStart: range.start, rangeEnd: range.end, withBalance, balanceBreaks: breaks, signsFromBalance };
}

/** The printed date range ("Transactions from 12/01/2025 to 12/31/2025", "12/01/2025 - 12/31/2025"). */
function rangeIn(lines: string[]) {
  for (const l of lines.slice(0, 40)) {
    const m = /(\d{1,2}\/\d{1,2}\/\d{2,4}|\d{4}-\d{2}-\d{2})\s*(?:-|–|to|through|thru)\s*(\d{1,2}\/\d{1,2}\/\d{2,4}|\d{4}-\d{2}-\d{2})/i.exec(l);
    if (m) {
      const a = ymdOfText(m[1]), b = ymdOfText(m[2]);
      if (a && b && a <= b) return { start: a, end: b };
    }
  }
  return { start: null, end: null };
}

/** Rows from PDF text lines: a date first, then the description, then the amount and (often) the running balance. */
export function parseExportLines(lines: string[]): ExportParse {
  const rows: ExportRow[] = [];
  for (const line of lines) {
    const l = line.trim();
    const date = ymdOfText(l);
    if (!date) continue;
    // A line holding the period ("12/01/2025 - 12/31/2025") is not a transaction.
    const rest = l.replace(DATE, "").trim().replace(/^(\d{1,2}[/-]\d{1,2}[/-]\d{2,4})\s+/, "");
    const money = [...rest.matchAll(MONEY)].map((m) => ({ text: m[0], at: m.index ?? 0 })).filter((m) => /\.\d{2}/.test(m.text));
    if (!money.length) continue;
    const description = rest.slice(0, money[0].at).replace(/\s+/g, " ").trim();
    if (!description || /^(-|–|to|through|thru)\b/i.test(description)) continue;
    const vals = money.map((m) => centsOfMoney(m.text));
    let amount: number | null = null, balance: number | null = null;
    if (vals.length >= 3) { // debit, credit, balance (one of the first two empty on most banks' layouts)
      balance = vals[vals.length - 1];
      const a = vals[vals.length - 3], b = vals[vals.length - 2];
      amount = a != null && b != null ? b - Math.abs(a) : a ?? b;
    } else if (vals.length === 2) { amount = vals[0]; balance = vals[1]; }
    else amount = vals[0];
    const signedTok = (t: string) => /^\(|-|DR|CR/i.test(t.replace(/\s+/g, ""));
    const signed = vals.length >= 3 || signedTok(money[vals.length >= 2 ? money.length - 2 : money.length - 1].text);
    rows.push({ date, description: description.slice(0, 200), amountCents: amount, balanceCents: balance, signed });
  }
  return finish(rows, rangeIn(lines));
}

/** Rows from a CSV export (Date, Description, Amount or Debit/Credit, Balance). */
export function parseExportCsv(table: string[][]): ExportParse {
  const hi = table.findIndex((r) => r.some((c) => /date/i.test(c)) && r.some((c) => /amount|debit|credit|withdrawal|deposit/i.test(c)));
  if (hi < 0) return finish([], { start: null, end: null });
  const h = table[hi].map((c) => c.trim().toLowerCase());
  const col = (re: RegExp) => h.findIndex((c) => re.test(c));
  const di = col(/^(posted |post |transaction |trans )?date/);
  const desc = col(/desc|memo|payee|name|detail/);
  const amt = col(/^amount|^transaction amount/);
  const deb = col(/debit|withdrawal/);
  const cred = col(/credit|deposit/);
  const bal = col(/balance/);
  const rows: ExportRow[] = [];
  for (const r of table.slice(hi + 1)) {
    const date = di >= 0 ? ymdOfText(r[di] ?? "") : null;
    if (!date) continue;
    let amount: number | null = null;
    const signed = true;
    if (amt >= 0 && (r[amt] ?? "").trim()) amount = centsOfMoney(r[amt]); // a single Amount column is signed: negative is money out
    else {
      const d = deb >= 0 && (r[deb] ?? "").trim() ? centsOfMoney(r[deb]) : null;
      const c = cred >= 0 && (r[cred] ?? "").trim() ? centsOfMoney(r[cred]) : null;
      if (d != null || c != null) amount = (c != null ? Math.abs(c) : 0) - (d != null ? Math.abs(d) : 0);
    }
    const balance = bal >= 0 && (r[bal] ?? "").trim() ? centsOfMoney(r[bal]) : null;
    if (amount == null && balance == null) continue;
    rows.push({ date, description: (desc >= 0 ? r[desc] ?? "" : "").replace(/\s+/g, " ").trim().slice(0, 200), amountCents: amount, balanceCents: balance, signed });
  }
  return finish(rows, { start: null, end: null });
}

/**
 * The bank's running balance at the end of a day, from the export: the balance after the last row
 * dated on or before it. Usable only when the export reaches that day (a later row, or its printed
 * range covers it) and its running balance holds together (each balance follows from the last by
 * the row's amount).
 */
export function exportBalanceAt(p: ExportParse, ymd: string): { cents: number; row: ExportRow } | null {
  if (p.balanceBreaks > 0 || !p.rows.length) return null;
  const reaches = (p.last != null && p.last > ymd) || (p.rangeEnd != null && p.rangeEnd >= ymd);
  if (!reaches) return null;
  const before = p.rows.filter((r) => r.date <= ymd);
  const row = before[before.length - 1];
  if (row?.balanceCents == null) return null;
  // The export must also start on or before that day's activity (otherwise nothing shows the balance then).
  return { cents: row.balanceCents, row };
}
