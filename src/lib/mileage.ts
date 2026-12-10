/**
 * SmartDrive AI (Mileage Tracker), Phase 1: pure rules shared by the portal pages, the in-browser
 * tracker and the server. No database or network here.
 *
 * Phase 1 is the web version: a drive is measured by GPS only while the page stays open (the
 * client taps Start), or entered by hand. Automatic detection with the phone locked is Phase 2.
 */

/** No trip before January 1, 2027. */
export const MILEAGE_START = "2027-01-01";
export const MILEAGE_START_YEAR = 2027;

/** Shown wherever tracking is offered, so manual tracking is never mistaken for automatic. */
export const PHASE1_LIMIT =
  "Automatic trip detection is coming with the SmartDrive app. For now, tap Start before you drive and keep this page open; drives aren't recorded when the page is closed or the phone is locked.";

export const CLASSES = { UNCLASSIFIED: "Unclassified", BUSINESS: "Business", PERSONAL: "Personal", COMMUTE: "Commute" } as const;
export type TripClass = keyof typeof CLASSES;
export const isClass = (c: unknown): c is TripClass => typeof c === "string" && c in CLASSES;

export const METHODS = { GPS_PAGE_OPEN: "GPS (page open)", MANUAL: "Entered by hand", ODOMETER: "Odometer readings" } as const;
export type TripMethod = keyof typeof METHODS;

export const PLACE_KINDS = { HOME: "Home", OFFICE: "Office", CLIENT: "Client", JOB_SITE: "Job site", OTHER: "Other" } as const;
export type PlaceKind = keyof typeof PLACE_KINDS;

export const PLATFORMS = ["DoorDash", "Uber", "Lyft", "Instacart", "Real estate", "Contractor work", "Home health", "Insurance", "Other business"] as const;

// --- Distance -------------------------------------------------------------------------------------

const R_MILES = 3958.7613;
const rad = (d: number) => (d * Math.PI) / 180;
export type Pt = { lat: number; lon: number };

export function haversineMiles(a: Pt, b: Pt): number {
  const dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R_MILES * Math.asin(Math.min(1, Math.sqrt(h)));
}
export const metersBetween = (a: Pt, b: Pt) => haversineMiles(a, b) * 1609.344;

export type Fix = Pt & { accuracy: number; t: number };
/** Fixes worse than this (meters) are ignored. */
export const MAX_ACCURACY_M = 50;
/** Moves shorter than this (miles, about 50 feet) are GPS jitter. */
export const MIN_STEP_MILES = 0.01;
/** Faster than this between two fixes is a GPS jump, not driving. */
export const MAX_MPH = 110;

/** Adds one GPS fix to a trip in progress: the miles added, the fix to measure from next, and whether it was a jump. */
export function addFix(last: Fix | null, next: Fix): { added: number; last: Fix | null; jump: boolean } {
  if (!Number.isFinite(next.lat) || !Number.isFinite(next.lon) || next.accuracy > MAX_ACCURACY_M) return { added: 0, last, jump: false };
  if (!last) return { added: 0, last: next, jump: false };
  const d = haversineMiles(last, next);
  if (d < MIN_STEP_MILES) return { added: 0, last, jump: false };
  const hours = (next.t - last.t) / 3_600_000;
  if (hours <= 0 || d / hours > MAX_MPH) return { added: 0, last, jump: true };
  return { added: d, last: next, jump: false };
}

export function milesFromFixes(fixes: Fix[]): number {
  let last: Fix | null = null, total = 0;
  for (const f of fixes) { const r = addFix(last, f); total += r.added; last = r.last; }
  return total;
}

/** A light route for the map: a point every ~0.1 mile, at most 500 points, positions rounded to ~1 m. */
export function simplifyRoute(points: Pt[], stepMiles = 0.1, max = 500): Pt[] {
  if (points.length <= 2) return points.map(round5);
  const out: Pt[] = [points[0]];
  for (const p of points.slice(1, -1)) if (haversineMiles(out[out.length - 1], p) >= stepMiles) out.push(p);
  out.push(points[points.length - 1]);
  const keep = out.length > max ? out.filter((_, i) => i % Math.ceil(out.length / max) === 0 || i === out.length - 1) : out;
  return keep.map(round5);
}
const round5 = (p: Pt) => ({ lat: Math.round(p.lat * 1e5) / 1e5, lon: Math.round(p.lon * 1e5) / 1e5 });

/** The saved place nearest a position, if within `radiusM` (default 150 m). */
export function matchPlace<T extends { position: Pt | null }>(at: Pt | null, places: T[], radiusM = 150): T | null {
  if (!at) return null;
  let best: T | null = null, bestM = Infinity;
  for (const p of places) {
    if (!p.position) continue;
    const m = metersBetween(at, p.position);
    if (m <= radiusM && m < bestM) { best = p; bestM = m; }
  }
  return best;
}

// --- Numbers --------------------------------------------------------------------------------------

export const toTenths = (miles: number) => Math.round(miles * 10);
export const milesText = (tenths: number) => (tenths / 10).toLocaleString("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
export const deductionCents = (milesTenths: number, rateTenthCents: number) => Math.round((milesTenths * rateTenthCents) / 100);
export const rateText = (rateTenthCents: number) => `${(rateTenthCents / 10).toLocaleString("en-US", { maximumFractionDigits: 1 })}¢ per mile`;

/** "72.5" or "72.5¢" → 725; null when it isn't a sensible rate. */
export function parseRate(input: unknown): number | null {
  const n = Number(String(input ?? "").replace(/[¢\s]/g, ""));
  if (!Number.isFinite(n) || n <= 0 || n >= 500) return null;
  return Math.round(n * 10);
}

/** The IRS rate in force on a date (the latest rate whose effective date is on or before it). */
export function rateOn(date: string, rates: { effectiveFrom: string; rateTenthCents: number }[]): number | null {
  let best: { effectiveFrom: string; rateTenthCents: number } | null = null;
  for (const r of rates) if (r.effectiveFrom <= date && (!best || r.effectiveFrom > best.effectiveFrom)) best = r;
  return best?.rateTenthCents ?? null;
}

// --- Trips ----------------------------------------------------------------------------------------

const clean = (v: unknown, max: number) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);

export type TripInput = {
  date?: unknown; miles?: unknown; odometerStart?: unknown; odometerEnd?: unknown; roundTrip?: unknown; method?: unknown;
  classification?: unknown; purpose?: unknown; platform?: unknown; fromPlace?: unknown; toPlace?: unknown; vehicleId?: unknown;
};
export type TripFields = {
  date: string; milesTenths: number; method: TripMethod; classification: TripClass; purpose: string | null; platform: string | null;
  fromPlace: string | null; toPlace: string | null; roundTrip: boolean; odometerStart: number | null; odometerEnd: number | null; vehicleId: string | null;
};

/**
 * Checks a trip. A trip may be saved UNCLASSIFIED (answer later). BUSINESS needs a purpose (the
 * IRS asks for it); nothing is ever classified business without it. `today` is YYYY-MM-DD.
 */
export function parseTrip(input: TripInput, today: string): { ok: true; trip: TripFields } | { ok: false; error: string } {
  const date = clean(input.date, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { ok: false, error: "Enter the date of the trip." };
  if (date < MILEAGE_START) return { ok: false, error: "The Mileage Tracker starts with trips on January 1, 2027." };
  if (date > today) return { ok: false, error: "A trip can't be in the future." };
  const classification = isClass(input.classification) ? input.classification : "UNCLASSIFIED";
  const purpose = clean(input.purpose, 200) || null;
  const c = checkClass(classification, purpose);
  if (c) return { ok: false, error: c };
  const methodIn = String(input.method ?? "MANUAL");
  const roundTrip = input.roundTrip === true || input.roundTrip === "on" || input.roundTrip === "true";
  let miles: number, odometerStart: number | null = null, odometerEnd: number | null = null;
  const os = String(input.odometerStart ?? "").trim(), oe = String(input.odometerEnd ?? "").trim();
  if (methodIn === "ODOMETER" || (os && oe && !String(input.miles ?? "").trim())) {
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
  if (milesTenths > 20_000) return { ok: false, error: "That's more than 2,000 miles in one trip. Please check the miles." };
  const method: TripMethod = odometerStart != null ? "ODOMETER" : methodIn === "GPS_PAGE_OPEN" ? "GPS_PAGE_OPEN" : "MANUAL";
  return {
    ok: true,
    trip: {
      date, milesTenths, method, classification, purpose, platform: clean(input.platform, 60) || null,
      fromPlace: clean(input.fromPlace, 160) || null, toPlace: clean(input.toPlace, 160) || null, roundTrip, odometerStart, odometerEnd,
      vehicleId: clean(input.vehicleId, 40) || null,
    },
  };
}

/** Why a classification can't be saved (null when it can). */
export function checkClass(classification: TripClass, purpose: string | null): string | null {
  if (classification === "BUSINESS" && (!purpose || purpose.length < 3)) return "Add the business purpose (the IRS asks for it) before marking a trip Business.";
  return null;
}

/** The question asked when a trip ends. */
export function tripQuestion(t: { fromPlace: string | null; toPlace: string | null; milesTenths: number }): string {
  const from = t.fromPlace || "your starting point", to = t.toPlace || "your destination";
  return `You drove from ${from} to ${to}, traveling ${milesText(t.milesTenths)} miles. Was this a business trip or personal?`;
}

// --- Summaries ------------------------------------------------------------------------------------

export type TripRow = { date: string; milesTenths: number; classification: string; startedAt?: string | null; endedAt?: string | null };

/** Miles by classification and the business deduction, each business trip at the rate in force on its date. */
export function summarize(trips: TripRow[], rates: { effectiveFrom: string; rateTenthCents: number }[]) {
  const miles = { UNCLASSIFIED: 0, BUSINESS: 0, PERSONAL: 0, COMMUTE: 0 } as Record<TripClass, number>;
  let deduction = 0, missingRate = 0;
  for (const t of trips) {
    const c = isClass(t.classification) ? t.classification : "UNCLASSIFIED";
    miles[c] += t.milesTenths;
    if (c === "BUSINESS") {
      const r = rateOn(t.date, rates);
      if (r == null) missingRate += t.milesTenths;
      else deduction += deductionCents(t.milesTenths, r);
    }
  }
  return { trips: trips.length, miles, totalTenths: Object.values(miles).reduce((a, b) => a + b, 0), deductionCents: deduction, businessWithoutRateTenths: missingRate };
}

/** Work time for shifts: worked = shift length − breaks (waiting counts as work); driving = trips within the shift. */
export function shiftTotals(shifts: { startedAt: string; endedAt: string | null; pauses: { kind: string; startedAt: string; endedAt: string | null }[]; tripMinutes: number }[], now: string) {
  let worked = 0, breaks = 0, waiting = 0, driving = 0;
  const mins = (a: string, b: string | null) => Math.max(0, Math.round((Date.parse(b ?? now) - Date.parse(a)) / 60000));
  for (const s of shifts) {
    const length = mins(s.startedAt, s.endedAt);
    const br = s.pauses.filter((p) => p.kind === "BREAK").reduce((n, p) => n + mins(p.startedAt, p.endedAt ?? s.endedAt), 0);
    const wt = s.pauses.filter((p) => p.kind === "WAITING").reduce((n, p) => n + mins(p.startedAt, p.endedAt ?? s.endedAt), 0);
    worked += Math.max(0, length - br); breaks += br; waiting += wt; driving += s.tripMinutes;
  }
  return { shifts: shifts.length, workedMinutes: worked, breakMinutes: breaks, waitingMinutes: waiting, drivingMinutes: driving };
}
export const hoursText = (minutes: number) => `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;

// --- Report export --------------------------------------------------------------------------------

export type ReportTrip = { date: string; classification: string; purpose: string | null; platform: string | null; fromPlace: string | null; toPlace: string | null; milesTenths: number; roundTrip: boolean; method: string; vehicle: string | null };

/** The mileage log as CSV (opens in Excel): every trip with its classification; formula-looking text neutralized. */
export function mileageCsv(rows: ReportTrip[]): string {
  const q = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  const safe = (v: string | null) => { const s = v ?? ""; return /^[=+\-@]/.test(s) ? `'${s}` : s; };
  const lines = ["Date,Classification,Business purpose,Job or platform,From,To,Miles,Round trip,Vehicle,How recorded"];
  for (const r of rows) lines.push([r.date, CLASSES[r.classification as TripClass] ?? r.classification, safe(r.purpose), safe(r.platform), safe(r.fromPlace), safe(r.toPlace), (r.milesTenths / 10).toFixed(1), r.roundTrip ? "Yes" : "No", safe(r.vehicle), METHODS[r.method as TripMethod] ?? r.method].map(q).join(","));
  return lines.join("\n") + "\n";
}
