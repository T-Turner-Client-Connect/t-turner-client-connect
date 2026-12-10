import "server-only";
import { prisma } from "@/lib/prisma";
import { audit } from "@/lib/audit";
import { ForbiddenError, type Actor } from "@/lib/auth/actor";
import { requireClientAccess } from "@/lib/portal/access";
import { decryptSecret, encryptSecret } from "@/lib/crypto";
import {
  checkClass, isClass, matchPlace, MILEAGE_START, MILEAGE_START_YEAR, parseRate, parseTrip, PLACE_KINDS, shiftTotals, simplifyRoute, summarize,
  toTenths, type Pt, type TripClass, type TripInput,
} from "@/lib/mileage";
import { ValidationError } from "./clients";
import { assertTabithaApproves } from "./bk-permissions";
import { todayCentral } from "./square-billing";

/**
 * SmartDrive AI (Mileage Tracker), Phase 1 — the web version inside the client portal.
 *
 * Isolation: this module only reads Client, BookkeepingProfile and PortalAccess (to decide who may
 * use it) and writes only the Mileage* tables. It never posts to the ledger, payroll, Plaid or
 * reconciliation. Coetha sees a client's BUSINESS mileage only while the client has allowed it.
 *
 * Access: free for bookkeeping clients (an active bookkeeping profile); Tabitha can turn it on for
 * any other client. No billing in Phase 1. Trips are accepted from January 1, 2027.
 */

const ymd = (d: Date) => d.toISOString().slice(0, 10);
const day = (s: string) => new Date(`${s}T00:00:00Z`);
const centralDay = (d: Date) => d.toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
const clean = (v: unknown, max: number) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);

async function accountFor(clientId: string) {
  return prisma.mileageAccount.upsert({ where: { clientId }, create: { clientId }, update: {} });
}

export async function mileageAccess(clientId: string, today = todayCentral()) {
  const [c, acct] = await Promise.all([
    prisma.client.findUniqueOrThrow({ where: { id: clientId }, select: { bookkeepingProfile: { select: { active: true } } } }),
    prisma.mileageAccount.findUnique({ where: { clientId } }),
  ]);
  const free = !!c.bookkeepingProfile?.active;
  return { enabled: free || !!acct?.enabledByOffice, free, started: today >= MILEAGE_START, startsOn: MILEAGE_START };
}

/** A portal login with access to this account, and the tracker turned on for it. Writes also need the start date. */
async function portalAccount(portalUserId: string, clientId: string, opts: { write?: boolean; today?: string } = {}) {
  await requireClientAccess(portalUserId, clientId);
  const a = await mileageAccess(clientId, opts.today);
  if (!a.enabled) throw new ForbiddenError("The Mileage Tracker isn't turned on for this account. Send our office a message to ask about it.");
  if (opts.write && !a.started) throw new ValidationError("The Mileage Tracker starts on January 1, 2027.");
  return accountFor(clientId);
}

async function ownTrip(accountId: string, tripId: string) {
  const t = await prisma.mileageTrip.findFirst({ where: { id: tripId, accountId, deletedAt: null } });
  if (!t) throw new ValidationError("That trip wasn't found.");
  return t;
}

const vehicleOf = async (accountId: string, vehicleId: string | null) => {
  if (!vehicleId) return null;
  const v = await prisma.mileageVehicle.findFirst({ where: { id: vehicleId, accountId, archivedAt: null } });
  if (!v) throw new ValidationError("Choose one of your vehicles.");
  return v.id;
};

type SavedPlace = { name: string; address: string | null; position: Pt | null };
const placesWithPositions = async (accountId: string): Promise<SavedPlace[]> =>
  (await prisma.mileagePlace.findMany({ where: { accountId, archivedAt: null }, select: { name: true, address: true, positionEnc: true } })).map((p) => ({ name: p.name, address: p.address, position: p.positionEnc ? (JSON.parse(decryptSecret(p.positionEnc)) as Pt) : null }));

// --- Trips ----------------------------------------------------------------------------------------

export type GpsCapture = { start?: Pt | null; end?: Pt | null; route?: Pt[]; startedAt?: string; endedAt?: string; jumps?: number; gapMinutes?: number };

/**
 * Saves a trip (always saved first; classification can come later). A GPS trip recorded with the
 * page open keeps its start, end and simplified route, encrypted; a start or end near a saved place
 * takes that place's name; GPS jumps or long gaps mark it for review with the reason.
 */
export async function saveTrip(portalUserId: string, clientId: string, input: TripInput, gps: GpsCapture | null = null, today = todayCentral()) {
  const acct = await portalAccount(portalUserId, clientId, { write: true, today });
  const r = parseTrip(gps ? { ...input, method: "GPS_PAGE_OPEN" } : input, today);
  if (!r.ok) throw new ValidationError(r.error);
  const t = r.trip;
  const vehicleId = await vehicleOf(acct.id, t.vehicleId);
  let fromPlace = t.fromPlace, toPlace = t.toPlace, routeEnc: string | null = null, needsReview = false, reviewReason: string | null = null;
  let startedAt: Date | null = null, endedAt: Date | null = null;
  if (gps) {
    const places = await placesWithPositions(acct.id);
    const a = matchPlace(gps.start ?? null, places), b = matchPlace(gps.end ?? null, places);
    fromPlace = fromPlace ?? (a ? a.address ? `${a.name} (${a.address})` : a.name : null);
    toPlace = toPlace ?? (b ? b.address ? `${b.name} (${b.address})` : b.name : null);
    const route = Array.isArray(gps.route) ? simplifyRoute(gps.route.filter((p) => Number.isFinite(p?.lat) && Number.isFinite(p?.lon)).slice(0, 20000)) : [];
    routeEnc = encryptSecret(JSON.stringify({ start: gps.start ?? null, end: gps.end ?? null, route }));
    const reasons = [];
    if ((gps.jumps ?? 0) > 0) reasons.push(`${gps.jumps} GPS jump${gps.jumps === 1 ? "" : "s"} ignored`);
    if ((gps.gapMinutes ?? 0) >= 3) reasons.push(`no GPS signal for ${gps.gapMinutes} minutes (the page may have been closed or the phone locked)`);
    if (!gps.start || !gps.end) reasons.push("starting or ending position missing");
    needsReview = reasons.length > 0;
    reviewReason = reasons.length ? `Check the miles: ${reasons.join("; ")}.` : null;
    startedAt = gps.startedAt && !Number.isNaN(Date.parse(gps.startedAt)) ? new Date(gps.startedAt) : null;
    endedAt = gps.endedAt && !Number.isNaN(Date.parse(gps.endedAt)) ? new Date(gps.endedAt) : null;
  }
  const open = await prisma.mileageShift.findFirst({ where: { accountId: acct.id, endedAt: null }, orderBy: { startedAt: "desc" } });
  const trip = await prisma.mileageTrip.create({
    data: {
      accountId: acct.id, date: day(t.date), startedAt, endedAt, milesTenths: t.milesTenths, method: t.method, classification: t.classification,
      purpose: t.purpose, platform: t.platform ?? open?.platform ?? null, fromPlace, toPlace, roundTrip: t.roundTrip, odometerStart: t.odometerStart, odometerEnd: t.odometerEnd,
      vehicleId: vehicleId ?? open?.vehicleId ?? null, shiftId: open?.id ?? null, routeEnc, needsReview, reviewReason, createdByPortalId: portalUserId,
    },
  });
  await audit(prisma, { actorId: null, action: "mileage.trip_saved", entityType: "MileageTrip", entityId: trip.id, clientId, details: { portalUserId, method: t.method, classification: t.classification, needsReview } });
  return trip;
}

const EDITABLE = ["classification", "purpose", "platform", "fromPlace", "toPlace", "vehicleId", "date", "milesTenths"] as const;
type Patch = Partial<{ classification: string; purpose: string; platform: string; fromPlace: string; toPlace: string; vehicleId: string; date: string; miles: string }>;

/** Edits a saved trip; every change is kept (old and new values). Miles can be corrected on any trip. */
export async function updateTrip(portalUserId: string, clientId: string, tripId: string, patch: Patch, today = todayCentral()) {
  const acct = await portalAccount(portalUserId, clientId, { write: true, today });
  const t = await ownTrip(acct.id, tripId);
  const next: Record<string, unknown> = {};
  if (patch.classification !== undefined) { if (!isClass(patch.classification)) throw new ValidationError("Choose Business, Personal, Commute or Decide Later."); next.classification = patch.classification; }
  if (patch.purpose !== undefined) next.purpose = clean(patch.purpose, 200) || null;
  if (patch.platform !== undefined) next.platform = clean(patch.platform, 60) || null;
  if (patch.fromPlace !== undefined) next.fromPlace = clean(patch.fromPlace, 160) || null;
  if (patch.toPlace !== undefined) next.toPlace = clean(patch.toPlace, 160) || null;
  if (patch.vehicleId !== undefined) next.vehicleId = await vehicleOf(acct.id, clean(patch.vehicleId, 40) || null);
  if (patch.date !== undefined) {
    const d = clean(patch.date, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || d < MILEAGE_START || d > today) throw new ValidationError("Enter a date from January 1, 2027 to today.");
    next.date = day(d);
  }
  if (patch.miles !== undefined) {
    const m = Number(String(patch.miles).replace(/,/g, ""));
    if (!Number.isFinite(m) || m <= 0 || m > 2000) throw new ValidationError("Enter the miles driven.");
    next.milesTenths = toTenths(m);
  }
  const cls = (next.classification ?? t.classification) as TripClass;
  const why = checkClass(cls, (next.purpose !== undefined ? next.purpose : t.purpose) as string | null);
  if (why) throw new ValidationError(why);
  const changes: Record<string, { from: unknown; to: unknown }> = {};
  for (const k of EDITABLE) {
    if (!(k in next)) continue;
    const before = (t as Record<string, unknown>)[k], after = next[k];
    const same = before instanceof Date && after instanceof Date ? before.getTime() === after.getTime() : before === after;
    if (!same) changes[k] = { from: before instanceof Date ? ymd(before) : before, to: after instanceof Date ? ymd(after as Date) : after };
  }
  if (!Object.keys(changes).length) return t;
  // A corrected trip is no longer "needs review" once its miles were fixed by the client.
  if ("milesTenths" in changes) next.needsReview = false;
  const updated = await prisma.$transaction(async (tx) => {
    const u = await tx.mileageTrip.update({ where: { id: t.id }, data: next });
    await tx.mileageTripChange.create({ data: { tripId: t.id, changes: changes as object, byPortalId: portalUserId } });
    return u;
  });
  await audit(prisma, { actorId: null, action: "mileage.trip_updated", entityType: "MileageTrip", entityId: t.id, clientId, details: { portalUserId, fields: Object.keys(changes) } });
  return updated;
}

/** Classifies several trips at once (the inbox's batch answer). Business needs a purpose for all of them. */
export async function classifyTrips(portalUserId: string, clientId: string, tripIds: string[], classification: string, extra: { purpose?: string; platform?: string } = {}, today = todayCentral()) {
  const ids = [...new Set(tripIds.filter(Boolean))].slice(0, 200);
  if (!ids.length) throw new ValidationError("Choose at least one trip.");
  let done = 0;
  for (const id of ids) {
    await updateTrip(portalUserId, clientId, id, { classification, ...(extra.purpose ? { purpose: extra.purpose } : {}), ...(extra.platform ? { platform: extra.platform } : {}) }, today);
    done++;
  }
  return done;
}

/** Removes a trip from the log (kept on record with its history; no longer counted). */
export async function deleteTrip(portalUserId: string, clientId: string, tripId: string) {
  const acct = await portalAccount(portalUserId, clientId);
  const t = await ownTrip(acct.id, tripId);
  await prisma.$transaction([
    prisma.mileageTrip.update({ where: { id: t.id }, data: { deletedAt: new Date() } }),
    prisma.mileageTripChange.create({ data: { tripId: t.id, changes: { deleted: { from: false, to: true } }, byPortalId: portalUserId } }),
  ]);
  await audit(prisma, { actorId: null, action: "mileage.trip_removed", entityType: "MileageTrip", entityId: t.id, clientId, details: { portalUserId } });
}

/** A trip's saved route (decrypted for its own account only). */
export async function tripRoute(portalUserId: string, clientId: string, tripId: string) {
  const acct = await portalAccount(portalUserId, clientId);
  const t = await ownTrip(acct.id, tripId);
  return t.routeEnc ? (JSON.parse(decryptSecret(t.routeEnc)) as { start: Pt | null; end: Pt | null; route: Pt[] }) : null;
}

// --- Shifts ---------------------------------------------------------------------------------------

export async function startShift(portalUserId: string, clientId: string, input: { platform?: string; vehicleId?: string } = {}, now = new Date()) {
  const acct = await portalAccount(portalUserId, clientId, { write: true, today: centralDay(now) });
  if (await prisma.mileageShift.findFirst({ where: { accountId: acct.id, endedAt: null } })) throw new ValidationError("A shift is already running. End it first.");
  const s = await prisma.mileageShift.create({ data: { accountId: acct.id, startedAt: now, platform: clean(input.platform, 60) || null, vehicleId: await vehicleOf(acct.id, clean(input.vehicleId, 40) || null) } });
  await audit(prisma, { actorId: null, action: "mileage.shift_started", entityType: "MileageShift", entityId: s.id, clientId, details: { portalUserId } });
  return s;
}

export async function endShift(portalUserId: string, clientId: string, now = new Date()) {
  const acct = await portalAccount(portalUserId, clientId, { write: true, today: centralDay(now) });
  const s = await prisma.mileageShift.findFirst({ where: { accountId: acct.id, endedAt: null } });
  if (!s) throw new ValidationError("No shift is running.");
  await prisma.$transaction([
    prisma.mileageShiftPause.updateMany({ where: { shiftId: s.id, endedAt: null }, data: { endedAt: now } }),
    prisma.mileageShift.update({ where: { id: s.id }, data: { endedAt: now } }),
  ]);
  await audit(prisma, { actorId: null, action: "mileage.shift_ended", entityType: "MileageShift", entityId: s.id, clientId, details: { portalUserId } });
}

/** Starts a break (not work time) or waiting time (work time, not driving) in the running shift; starting one ends the other. */
export async function startPause(portalUserId: string, clientId: string, kind: string, now = new Date()) {
  if (kind !== "BREAK" && kind !== "WAITING") throw new ValidationError("Choose a break or waiting time.");
  const acct = await portalAccount(portalUserId, clientId, { write: true, today: centralDay(now) });
  const s = await prisma.mileageShift.findFirst({ where: { accountId: acct.id, endedAt: null } });
  if (!s) throw new ValidationError("Start a shift first.");
  await prisma.mileageShiftPause.updateMany({ where: { shiftId: s.id, endedAt: null }, data: { endedAt: now } });
  await prisma.mileageShiftPause.create({ data: { shiftId: s.id, kind, startedAt: now } });
}

export async function endPause(portalUserId: string, clientId: string, now = new Date()) {
  const acct = await portalAccount(portalUserId, clientId, { write: true, today: centralDay(now) });
  const s = await prisma.mileageShift.findFirst({ where: { accountId: acct.id, endedAt: null } });
  if (!s) throw new ValidationError("No shift is running.");
  await prisma.mileageShiftPause.updateMany({ where: { shiftId: s.id, endedAt: null }, data: { endedAt: now } });
}

// --- Vehicles and places --------------------------------------------------------------------------

export async function addVehicle(portalUserId: string, clientId: string, input: { name?: string; year?: string; make?: string; model?: string }) {
  const acct = await portalAccount(portalUserId, clientId);
  const name = clean(input.name, 60);
  if (name.length < 2) throw new ValidationError("Give the vehicle a name, for example \"2026 Yukon\".");
  const year = input.year ? Number(input.year) : null;
  if (year != null && (!Number.isInteger(year) || year < 1950 || year > 2100)) throw new ValidationError("Enter the model year, for example 2026.");
  return prisma.mileageVehicle.create({ data: { accountId: acct.id, name, year, make: clean(input.make, 40) || null, model: clean(input.model, 40) || null } });
}

export async function archiveVehicle(portalUserId: string, clientId: string, vehicleId: string) {
  const acct = await portalAccount(portalUserId, clientId);
  await prisma.mileageVehicle.updateMany({ where: { id: vehicleId, accountId: acct.id }, data: { archivedAt: new Date() } });
}

/** A vehicle's January 1 and December 31 odometer readings for a year. */
export async function setOdometer(portalUserId: string, clientId: string, vehicleId: string, year: number, start: string, end: string) {
  const acct = await portalAccount(portalUserId, clientId);
  const v = await vehicleOf(acct.id, vehicleId);
  if (!Number.isInteger(year) || year < MILEAGE_START_YEAR || year > 2100) throw new ValidationError("Choose the year.");
  const num = (s: string) => { const t = String(s ?? "").replace(/,/g, "").trim(); if (!t) return null; const n = Number(t); if (!Number.isInteger(n) || n < 0) throw new ValidationError("Odometer readings are whole miles."); return n; };
  const a = num(start), b = num(end);
  if (a != null && b != null && b < a) throw new ValidationError("The December 31 reading can't be lower than the January 1 reading.");
  return prisma.mileageOdometer.upsert({ where: { vehicleId_year: { vehicleId: v!, year } }, create: { vehicleId: v!, year, startReading: a, endReading: b }, update: { startReading: a, endReading: b } });
}

/** A saved place. Its position (optional, from "use my current location") is encrypted and used to recognize trip ends. */
export async function addPlace(portalUserId: string, clientId: string, input: { name?: string; kind?: string; address?: string; lat?: string; lon?: string }) {
  const acct = await portalAccount(portalUserId, clientId);
  const name = clean(input.name, 60);
  if (name.length < 2) throw new ValidationError("Give the place a name, for example Home or Office.");
  const kind = input.kind && input.kind in PLACE_KINDS ? input.kind : "OTHER";
  const lat = Number(input.lat), lon = Number(input.lon);
  const hasPos = input.lat && input.lon && Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180;
  const p = await prisma.mileagePlace.create({ data: { accountId: acct.id, name, kind, address: clean(input.address, 160) || null, positionEnc: hasPos ? encryptSecret(JSON.stringify({ lat: Math.round(lat * 1e5) / 1e5, lon: Math.round(lon * 1e5) / 1e5 })) : null } });
  return { id: p.id, name: p.name };
}

export async function archivePlace(portalUserId: string, clientId: string, placeId: string) {
  const acct = await portalAccount(portalUserId, clientId);
  await prisma.mileagePlace.updateMany({ where: { id: placeId, accountId: acct.id }, data: { archivedAt: new Date() } });
}

// --- Sharing with Coetha --------------------------------------------------------------------------

/** The client decides whether Coetha may use their business mileage for bookkeeping and tax preparation. */
export async function setShareWithCoetha(portalUserId: string, clientId: string, on: boolean) {
  const acct = await portalAccount(portalUserId, clientId);
  await prisma.mileageAccount.update({ where: { id: acct.id }, data: { shareWithCoetha: on, shareChangedAt: new Date(), shareChangedByPortalId: portalUserId } });
  await audit(prisma, { actorId: null, action: on ? "mileage.shared_with_coetha" : "mileage.sharing_stopped", entityType: "MileageAccount", entityId: acct.id, clientId, details: { portalUserId } });
}

export async function setReminders(portalUserId: string, clientId: string, value: string) {
  if (!["OFF", "DAILY", "WEEKLY"].includes(value)) throw new ValidationError("Choose off, daily or weekly.");
  const acct = await portalAccount(portalUserId, clientId);
  await prisma.mileageAccount.update({ where: { id: acct.id }, data: { reminders: value } });
}

/**
 * What Coetha may see for a business: the year's BUSINESS mileage totals and deduction, only while
 * the client allows it. Null otherwise. Never routes or positions.
 */
export async function sharedMileageFor(clientId: string, year: number) {
  const acct = await prisma.mileageAccount.findUnique({ where: { clientId } });
  if (!acct?.shareWithCoetha) return null;
  const [trips, rates] = await Promise.all([
    prisma.mileageTrip.findMany({ where: { accountId: acct.id, deletedAt: null, date: { gte: day(`${year}-01-01`), lte: day(`${year}-12-31`) } }, select: { date: true, milesTenths: true, classification: true } }),
    ratesList(),
  ]);
  const s = summarize(trips.map((t) => ({ date: ymd(t.date), milesTenths: t.milesTenths, classification: t.classification })), rates);
  return { year, businessMiles: s.miles.BUSINESS / 10, commuteMiles: s.miles.COMMUTE / 10, personalMiles: s.miles.PERSONAL / 10, unclassifiedMiles: s.miles.UNCLASSIFIED / 10, trips: s.trips, estimatedDeductionDollars: s.deductionCents / 100, note: "Shared by the client from SmartDrive (Mileage Tracker). Unclassified trips are never counted as business." };
}

// --- Page data ------------------------------------------------------------------------------------

async function ratesList() {
  return (await prisma.mileageRate.findMany({ orderBy: { effectiveFrom: "asc" } })).map((r) => ({ effectiveFrom: ymd(r.effectiveFrom), rateTenthCents: r.rateTenthCents }));
}

/** Everything the portal page shows for one month (and the year it falls in). */
export async function mileagePageFor(clientId: string, month?: string | null, today = todayCentral()) {
  const client = await prisma.client.findUniqueOrThrow({ where: { id: clientId }, select: { id: true, displayName: true, businessName: true } });
  const access = await mileageAccess(clientId, today);
  const base = { client: { id: client.id, name: client.businessName || client.displayName }, access, today };
  if (!access.enabled) return { ...base, ready: false as const };
  const acct = await accountFor(clientId);
  const thisMonth = (today >= MILEAGE_START ? today : MILEAGE_START).slice(0, 7);
  const m = month && /^\d{4}-(0[1-9]|1[0-2])$/.test(month) && month >= MILEAGE_START.slice(0, 7) && month <= thisMonth ? month : thisMonth;
  const y = Number(m.slice(0, 4));
  const [yy, mm] = m.split("-").map(Number);
  const mEnd = ymd(new Date(Date.UTC(yy, mm, 0)));
  const [inbox, monthTrips, yearTrips, vehicles, places, shifts, openShift, rates] = await Promise.all([
    prisma.mileageTrip.findMany({ where: { accountId: acct.id, deletedAt: null, classification: "UNCLASSIFIED" }, orderBy: [{ date: "desc" }, { createdAt: "desc" }], take: 300 }),
    prisma.mileageTrip.findMany({ where: { accountId: acct.id, deletedAt: null, date: { gte: day(`${m}-01`), lte: day(mEnd) } }, orderBy: [{ date: "desc" }, { createdAt: "desc" }], include: { changes: { orderBy: { at: "desc" }, take: 10 } } }),
    prisma.mileageTrip.findMany({ where: { accountId: acct.id, deletedAt: null, date: { gte: day(`${y}-01-01`), lte: day(`${y}-12-31`) } }, select: { date: true, milesTenths: true, classification: true } }),
    prisma.mileageVehicle.findMany({ where: { accountId: acct.id, archivedAt: null }, orderBy: { createdAt: "asc" }, include: { odometers: { where: { year: y } } } }),
    prisma.mileagePlace.findMany({ where: { accountId: acct.id, archivedAt: null }, orderBy: { name: "asc" }, select: { id: true, name: true, kind: true, address: true, positionEnc: true } }),
    prisma.mileageShift.findMany({ where: { accountId: acct.id, startedAt: { gte: day(`${m}-01`), lt: new Date(Date.UTC(yy, mm, 1)) } }, orderBy: { startedAt: "desc" }, include: { pauses: true } }),
    prisma.mileageShift.findFirst({ where: { accountId: acct.id, endedAt: null }, include: { pauses: { where: { endedAt: null } } } }),
    ratesList(),
  ]);
  const row = (t: (typeof monthTrips)[number] | (typeof inbox)[number]) => ({
    id: t.id, date: ymd(t.date), startedAt: t.startedAt?.toISOString() ?? null, endedAt: t.endedAt?.toISOString() ?? null, milesTenths: t.milesTenths, method: t.method,
    classification: t.classification, purpose: t.purpose, platform: t.platform, fromPlace: t.fromPlace, toPlace: t.toPlace, roundTrip: t.roundTrip, vehicleId: t.vehicleId,
    hasRoute: !!t.routeEnc, needsReview: t.needsReview, reviewReason: t.reviewReason,
  });
  const tripMinutes = (s: (typeof shifts)[number]) => monthTrips.filter((t) => t.shiftId === s.id && t.startedAt && t.endedAt).reduce((n, t) => n + Math.round((t.endedAt!.getTime() - t.startedAt!.getTime()) / 60000), 0);
  const now = new Date().toISOString();
  return {
    ...base, ready: true as const,
    month: m, year: y,
    months: monthsBetween(MILEAGE_START.slice(0, 7), thisMonth).reverse(),
    inbox: inbox.map(row),
    trips: monthTrips.map((t) => ({ ...row(t), history: t.changes.map((c) => ({ at: c.at.toISOString(), changes: c.changes as Record<string, { from: unknown; to: unknown }> })) })),
    monthSummary: summarize(monthTrips.map((t) => ({ date: ymd(t.date), milesTenths: t.milesTenths, classification: t.classification })), rates),
    yearSummary: summarize(yearTrips.map((t) => ({ date: ymd(t.date), milesTenths: t.milesTenths, classification: t.classification })), rates),
    work: shiftTotals(shifts.map((s) => ({ startedAt: s.startedAt.toISOString(), endedAt: s.endedAt?.toISOString() ?? null, pauses: s.pauses.map((p) => ({ kind: p.kind, startedAt: p.startedAt.toISOString(), endedAt: p.endedAt?.toISOString() ?? null })), tripMinutes: tripMinutes(s) })), now),
    openShift: openShift ? { id: openShift.id, startedAt: openShift.startedAt.toISOString(), platform: openShift.platform, pause: openShift.pauses[0] ? { kind: openShift.pauses[0].kind, startedAt: openShift.pauses[0].startedAt.toISOString() } : null } : null,
    vehicles: vehicles.map((v) => ({ id: v.id, name: v.name, year: v.year, make: v.make, model: v.model, odometer: v.odometers[0] ? { start: v.odometers[0].startReading, end: v.odometers[0].endReading } : null })),
    places: places.map((p) => ({ id: p.id, name: p.name, kind: p.kind, address: p.address, position: p.positionEnc ? (JSON.parse(decryptSecret(p.positionEnc)) as Pt) : null })),
    rates,
    shareWithCoetha: acct.shareWithCoetha,
    reminders: acct.reminders,
  };
}

function monthsBetween(from: string, to: string) {
  const out: string[] = [];
  let [y, m] = from.split("-").map(Number);
  const [ty, tm] = to.split("-").map(Number);
  while (y < ty || (y === ty && m <= tm)) { out.push(`${y}-${String(m).padStart(2, "0")}`); m++; if (m > 12) { m = 1; y++; } }
  return out;
}

export async function portalMileagePage(portalUserId: string, clientId: string, month?: string | null) {
  await requireClientAccess(portalUserId, clientId);
  return mileagePageFor(clientId, month);
}

// --- Reports --------------------------------------------------------------------------------------

/** The trips, totals and work hours for a month (YYYY-MM) or a year (YYYY). */
export async function reportData(clientId: string, period: string) {
  const acct = await prisma.mileageAccount.findUnique({ where: { clientId } });
  const isYear = /^\d{4}$/.test(period);
  if (!isYear && !/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw new ValidationError("Choose a month or a year.");
  const [y, mo] = isYear ? [Number(period), 0] : period.split("-").map(Number);
  const from = isYear ? `${y}-01-01` : `${period}-01`;
  const to = isYear ? `${y}-12-31` : ymd(new Date(Date.UTC(y, mo, 0)));
  const client = await prisma.client.findUniqueOrThrow({ where: { id: clientId }, select: { displayName: true, businessName: true } });
  const [trips, rates, shifts] = await Promise.all([
    acct ? prisma.mileageTrip.findMany({ where: { accountId: acct.id, deletedAt: null, date: { gte: day(from), lte: day(to) } }, orderBy: [{ date: "asc" }, { createdAt: "asc" }] }) : Promise.resolve([]),
    ratesList(),
    acct ? prisma.mileageShift.findMany({ where: { accountId: acct.id, startedAt: { gte: day(from), lt: new Date(day(to).getTime() + 86_400_000) } }, include: { pauses: true } }) : Promise.resolve([]),
  ]);
  const vehicles = acct ? await prisma.mileageVehicle.findMany({ where: { accountId: acct.id }, include: { odometers: { where: { year: y } } } }) : [];
  const vName = new Map(vehicles.map((v) => [v.id, v.name]));
  const rows = trips.map((t) => ({ date: ymd(t.date), classification: t.classification, purpose: t.purpose, platform: t.platform, fromPlace: t.fromPlace, toPlace: t.toPlace, milesTenths: t.milesTenths, roundTrip: t.roundTrip, method: t.method, vehicle: t.vehicleId ? vName.get(t.vehicleId) ?? null : null }));
  const tripMinutes = (sid: string) => trips.filter((t) => t.shiftId === sid && t.startedAt && t.endedAt).reduce((n, t) => n + Math.round((t.endedAt!.getTime() - t.startedAt!.getTime()) / 60000), 0);
  return {
    client: client.businessName || client.displayName, period, isYear, from, to, rows,
    summary: summarize(rows, rates),
    work: shiftTotals(shifts.map((s) => ({ startedAt: s.startedAt.toISOString(), endedAt: s.endedAt?.toISOString() ?? null, pauses: s.pauses.map((p) => ({ kind: p.kind, startedAt: p.startedAt.toISOString(), endedAt: p.endedAt?.toISOString() ?? null })), tripMinutes: tripMinutes(s.id) })), new Date().toISOString()),
    rates: rates.filter((r) => r.effectiveFrom <= to),
    odometers: isYear ? vehicles.map((v) => ({ vehicle: v.name, start: v.odometers[0]?.startReading ?? null, end: v.odometers[0]?.endReading ?? null })) : [],
  };
}

export async function portalReportData(portalUserId: string, clientId: string, period: string) {
  await portalAccount(portalUserId, clientId);
  return reportData(clientId, period);
}

// --- Owner's Office -------------------------------------------------------------------------------

/** Tabitha sets the IRS business rate from a date, once the IRS publishes it (a midyear change is a second date). */
export async function setMileageRate(actor: Actor, effectiveFrom: string, rate: unknown) {
  await assertTabithaApproves(actor, "the mileage rate");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(effectiveFrom) || effectiveFrom < MILEAGE_START) throw new ValidationError("Enter the date the rate takes effect (January 1, 2027 or later).");
  const tenths = parseRate(rate);
  if (tenths == null) throw new ValidationError("Enter the rate in cents per mile, for example 72.5.");
  await prisma.mileageRate.upsert({ where: { effectiveFrom: day(effectiveFrom) }, create: { effectiveFrom: day(effectiveFrom), rateTenthCents: tenths, setById: actor.id }, update: { rateTenthCents: tenths, setById: actor.id, setAt: new Date() } });
  await audit(prisma, { actorId: actor.id, action: "mileage.rate_set", entityType: "MileageRate", entityId: effectiveFrom, details: { effectiveFrom, rateTenthCents: tenths } });
}

/** Tabitha turns the tracker on or off for a client who isn't a bookkeeping client (no charge in Phase 1). */
export async function setMileageEnabled(actor: Actor, clientId: string, on: boolean) {
  await assertTabithaApproves(actor, "the Mileage Tracker for a client");
  await prisma.mileageAccount.upsert({ where: { clientId }, create: { clientId, enabledByOffice: on, enabledById: actor.id, enabledAt: new Date() }, update: { enabledByOffice: on, enabledById: actor.id, enabledAt: new Date() } });
  await audit(prisma, { actorId: actor.id, action: on ? "mileage.enabled" : "mileage.disabled", entityType: "Client", entityId: clientId, clientId });
}

/** Owner oversight: who has the tracker, their year's totals, open inbox counts and sharing, never routes or places. */
export async function ownerMileageView(actor: Actor, today = todayCentral()) {
  await assertTabithaApproves(actor, "the Mileage Tracker overview");
  const year = Math.max(Number(today.slice(0, 4)), MILEAGE_START_YEAR);
  const [rates, clients, accounts] = await Promise.all([
    ratesList(),
    prisma.client.findMany({ where: { archivedAt: null, OR: [{ clientType: "BUSINESS" }, { bookkeepingProfile: { active: true } }, { mileageAccount: { enabledByOffice: true } }] }, select: { id: true, displayName: true, businessName: true, bookkeepingProfile: { select: { active: true } } }, orderBy: { displayName: "asc" }, take: 1000 }),
    prisma.mileageAccount.findMany({ select: { id: true, clientId: true, enabledByOffice: true, shareWithCoetha: true } }),
  ]);
  const byClient = new Map(accounts.map((a) => [a.clientId, a]));
  const ids = accounts.map((a) => a.id);
  const [sums, inbox] = await Promise.all([
    prisma.mileageTrip.groupBy({ by: ["accountId", "classification"], where: { accountId: { in: ids }, deletedAt: null, date: { gte: day(`${year}-01-01`), lte: day(`${year}-12-31`) } }, _sum: { milesTenths: true }, _count: { _all: true } }),
    prisma.mileageTrip.groupBy({ by: ["accountId"], where: { accountId: { in: ids }, deletedAt: null, classification: "UNCLASSIFIED" }, _count: { _all: true } }),
  ]);
  return {
    year, rates,
    clients: clients.map((c) => {
      const a = byClient.get(c.id);
      const mine = a ? sums.filter((s) => s.accountId === a.id) : [];
      const miles = (k: string) => mine.filter((s) => s.classification === k).reduce((n, s) => n + (s._sum.milesTenths ?? 0), 0);
      return {
        id: c.id, name: c.businessName || c.displayName, free: !!c.bookkeepingProfile?.active, enabledByOffice: !!a?.enabledByOffice, sharing: !!a?.shareWithCoetha,
        trips: mine.reduce((n, s) => n + s._count._all, 0), businessTenths: miles("BUSINESS"), totalTenths: mine.reduce((n, s) => n + (s._sum.milesTenths ?? 0), 0),
        unanswered: a ? inbox.find((i) => i.accountId === a.id)?._count._all ?? 0 : 0,
      };
    }),
  };
}

// --- Reminders ------------------------------------------------------------------------------------

/**
 * The reminders clients choose for unanswered trips: DAILY (once a day from 6 PM Central) or
 * WEEKLY (Mondays from 9 AM), only when trips are waiting, by email to the account's portal logins.
 * Nothing is sent before January 1, 2027. Runs from the hourly automations job.
 */
export async function sendMileageReminders(now = new Date()) {
  const today = now.toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
  if (today < MILEAGE_START) return { sent: 0 };
  const hour = Number(now.toLocaleString("en-US", { timeZone: "America/Chicago", hour: "numeric", hour12: false })) % 24;
  const weekday = now.toLocaleDateString("en-US", { timeZone: "America/Chicago", weekday: "short" });
  const accounts = await prisma.mileageAccount.findMany({ where: { reminders: { in: ["DAILY", "WEEKLY"] } }, select: { id: true, clientId: true, reminders: true, lastReminderAt: true } });
  const { sendEmail, brandedEmailHtml } = await import("@/lib/email");
  const { appUrl } = await import("@/lib/integrations");
  let sent = 0;
  for (const a of accounts) {
    const due = a.reminders === "DAILY" ? hour >= 18 : weekday === "Mon" && hour >= 9;
    const last = a.lastReminderAt ? a.lastReminderAt.toLocaleDateString("en-CA", { timeZone: "America/Chicago" }) : null;
    if (!due || last === today) continue;
    if (!(await mileageAccess(a.clientId, today)).enabled) continue;
    const waiting = await prisma.mileageTrip.count({ where: { accountId: a.id, deletedAt: null, classification: "UNCLASSIFIED" } });
    await prisma.mileageAccount.update({ where: { id: a.id }, data: { lastReminderAt: now } });
    if (!waiting) continue;
    const logins = await prisma.portalAccess.findMany({ where: { clientId: a.clientId, revokedAt: null }, select: { portalUser: { select: { email: true } } } });
    const url = `${appUrl().replace(/\/$/, "")}/client/mileage?account=${a.clientId}&tab=inbox`;
    const line = `You have ${waiting} trip${waiting === 1 ? "" : "s"} waiting in your Unclassified Trips inbox. Tell us whether each was business, personal or a commute so your mileage log stays ready for tax time.`;
    for (const l of logins) {
      if (!l.portalUser?.email) continue;
      const r = await sendEmail({ to: l.portalUser.email, subject: "Trips waiting for your answer", text: `${line}\n\nOpen your inbox: ${url}\n\nYou can change or turn off these reminders on the Sharing tab.`, html: brandedEmailHtml({ heading: "Trips waiting for your answer", paragraphs: [line, "You can change or turn off these reminders on the Sharing tab."], button: { label: "Open my inbox", url } }), idempotencyKey: `mileage-reminder-${a.id}-${today}-${l.portalUser.email}`, tags: { kind: "mileage_reminder" } }).catch(() => ({ ok: false as const }));
      if (r.ok) sent++;
    }
    await audit(prisma, { actorId: null, action: "mileage.reminder_sent", entityType: "MileageAccount", entityId: a.id, clientId: a.clientId, details: { waiting } });
  }
  return { sent };
}
