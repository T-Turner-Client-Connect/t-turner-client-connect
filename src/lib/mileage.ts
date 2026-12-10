/**
 * Mileage Tracker: pure helpers shared by the portal page, the GPS tracker (in the browser) and the
 * server. No database or network here.
 */

/** The tracker starts on January 1, 2027: no trip before then is accepted. */
export const MILEAGE_START = "2027-01-01";
export const MILEAGE_START_YEAR = 2027;
/** What a client who isn't a bookkeeping client pays for the add-on (bookkeeping clients: free). */
export const MILEAGE_PRICE = "$5.99 per month";

export const MILEAGE_METHODS = { GPS: "Tracked by GPS", MANUAL: "Entered by hand", ODOMETER: "Odometer readings" } as const;
export type MileageMethod = keyof typeof MILEAGE_METHODS;

const R_MILES = 3958.7613;
const rad = (d: number) => (d * Math.PI) / 180;

/** Great-circle distance between two points, in miles. */
export function haversineMiles(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R_MILES * Math.asin(Math.min(1, Math.sqrt(h)));
}

export type Fix = { lat: number; lon: number; accuracy: number; t: number };

/** Fixes worse than this (meters) are ignored: a phone indoors or just waking up jumps around. */
export const MAX_ACCURACY_M = 50;
/** Moves shorter than this (miles, about 50 feet) are GPS jitter while parked or at a light. */
export const MIN_STEP_MILES = 0.01;
/** Faster than this between two fixes is a GPS jump, not driving. */
export const MAX_MPH = 110;

/**
 * Adds one GPS fix to a trip in progress. Returns the miles added and the fix to measure the next
 * one from (unchanged when this fix was skipped).
 */
export function addFix(last: Fix | null, next: Fix): { added: number; last: Fix | null } {
  if (!Number.isFinite(next.lat) || !Number.isFinite(next.lon) || next.accuracy > MAX_ACCURACY_M) return { added: 0, last };
  if (!last) return { added: 0, last: next };
  const d = haversineMiles(last, next);
  if (d < MIN_STEP_MILES) return { added: 0, last };
  const hours = (next.t - last.t) / 3_600_000;
  if (hours <= 0 || d / hours > MAX_MPH) return { added: 0, last };
  return { added: d, last: next };
}

/** Total miles for a list of fixes, in order. */
export function milesFromFixes(fixes: Fix[]): number {
  let last: Fix | null = null, total = 0;
  for (const f of fixes) {
    const r = addFix(last, f);
    total += r.added;
    last = r.last;
  }
  return total;
}

export const toTenths = (miles: number) => Math.round(miles * 10);
export const milesText = (tenths: number) => (tenths / 10).toLocaleString("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 });

/** The deduction in cents: miles (tenths) × rate (tenths of a cent per mile). */
export const deductionCents = (milesTenths: number, rateTenthCents: number) => Math.round((milesTenths * rateTenthCents) / 100);
export const rateText = (rateTenthCents: number) => `${(rateTenthCents / 10).toLocaleString("en-US", { maximumFractionDigits: 1 })}¢ per mile`;

/** "72.5" or "72.5¢" → 725 tenths of a cent; null when it isn't a sensible rate. */
export function parseRate(input: unknown): number | null {
  const n = Number(String(input ?? "").replace(/[¢\s]/g, ""));
  if (!Number.isFinite(n) || n <= 0 || n >= 500) return null;
  return Math.round(n * 10);
}

export type TripInput = { date?: unknown; miles?: unknown; odometerStart?: unknown; odometerEnd?: unknown; purpose?: unknown; fromPlace?: unknown; toPlace?: unknown; roundTrip?: unknown; method?: unknown };

const clean = (v: unknown, max: number) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);

/**
 * Checks a trip the client entered. Miles come from the GPS tracker or the client (MANUAL), or
 * from odometer readings (ODOMETER). A round trip doubles the miles. `today` is YYYY-MM-DD.
 */
export function parseTrip(input: TripInput, today: string): { ok: true; trip: { date: string; milesTenths: number; method: MileageMethod; purpose: string; fromPlace: string | null; toPlace: string | null; roundTrip: boolean; odometerStart: number | null; odometerEnd: number | null } } | { ok: false; error: string } {
  const date = clean(input.date, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { ok: false, error: "Enter the date of the trip." };
  if (date < MILEAGE_START) return { ok: false, error: "The Mileage Tracker starts with trips on January 1, 2027." };
  if (date > today) return { ok: false, error: "A trip can't be in the future." };
  const purpose = clean(input.purpose, 200);
  if (purpose.length < 3) return { ok: false, error: "Say what the trip was for (the IRS asks for the business purpose)." };
  const method = (String(input.method ?? "MANUAL") in MILEAGE_METHODS ? String(input.method ?? "MANUAL") : "MANUAL") as MileageMethod;
  const roundTrip = input.roundTrip === true || input.roundTrip === "on" || input.roundTrip === "true";
  let miles: number, odometerStart: number | null = null, odometerEnd: number | null = null;
  const os = String(input.odometerStart ?? "").trim(), oe = String(input.odometerEnd ?? "").trim();
  if (method === "ODOMETER" || (os && oe && !String(input.miles ?? "").trim())) {
    const a = Number(os.replace(/,/g, "")), b = Number(oe.replace(/,/g, ""));
    if (!Number.isInteger(a) || !Number.isInteger(b) || a < 0 || b <= a) return { ok: false, error: "The ending odometer reading must be higher than the starting one." };
    odometerStart = a; odometerEnd = b; miles = b - a;
  } else {
    miles = Number(String(input.miles ?? "").replace(/,/g, ""));
    if (!Number.isFinite(miles) || miles <= 0) return { ok: false, error: "Enter the miles driven." };
  }
  if (roundTrip && odometerStart == null) miles *= 2;
  const milesTenths = toTenths(miles);
  if (milesTenths < 1) return { ok: false, error: "Enter the miles driven." };
  if (milesTenths > 20_000) return { ok: false, error: "That's more than 2,000 miles in one day. Please check the miles." };
  return { ok: true, trip: { date, milesTenths, method: odometerStart != null ? "ODOMETER" : method, purpose, fromPlace: clean(input.fromPlace, 160) || null, toPlace: clean(input.toPlace, 160) || null, roundTrip, odometerStart, odometerEnd } };
}

/** The IRS-style mileage log as CSV: date, purpose, from, to, miles, method. */
export function mileageCsv(rows: { date: string; purpose: string; fromPlace: string | null; toPlace: string | null; milesTenths: number; roundTrip: boolean; method: string }[]): string {
  const q = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  const safe = (v: string) => (/^[=+\-@]/.test(v) ? `'${v}` : v);
  const lines = ["Date,Business purpose,From,To,Miles,Round trip,How recorded"];
  for (const r of rows) lines.push([r.date, safe(r.purpose), safe(r.fromPlace ?? ""), safe(r.toPlace ?? ""), (r.milesTenths / 10).toFixed(1), r.roundTrip ? "Yes" : "No", MILEAGE_METHODS[r.method as MileageMethod] ?? r.method].map(q).join(","));
  lines.push(["Total", "", "", "", (rows.reduce((t, r) => t + r.milesTenths, 0) / 10).toFixed(1), "", ""].join(","));
  return lines.join("\n") + "\n";
}
