import "server-only";
import { prisma } from "@/lib/prisma";
import { audit } from "@/lib/audit";
import { ForbiddenError, type Actor } from "@/lib/auth/actor";
import { requireClientAccess } from "@/lib/portal/access";
import { deductionCents, MILEAGE_PRICE, MILEAGE_START, MILEAGE_START_YEAR, parseRate, parseTrip, type TripInput } from "@/lib/mileage";
import { ValidationError } from "./clients";
import { assertTabithaApproves } from "./bk-permissions";
import { todayCentral } from "./square-billing";

/**
 * Mileage Tracker (client portal). A client logs business trips (GPS Start/Stop on the phone, or
 * entered by hand for a trip they forgot to track) from January 1, 2027, and sees the year's miles
 * and their deduction at the IRS rate Tabitha sets for that year. Free for bookkeeping clients;
 * other clients get it as a $5.99/month add-on Tabitha turns on. Trips are a tax-time record only:
 * nothing is posted to the books, and GPS positions never leave the phone (only miles are saved).
 */

const ymd = (d: Date) => d.toISOString().slice(0, 10);

/** Who may use the tracker: bookkeeping clients free, others once the add-on is on. */
export async function mileageAccess(clientId: string, today = todayCentral()) {
  const c = await prisma.client.findUniqueOrThrow({ where: { id: clientId }, select: { mileageAddOn: true, bookkeepingProfile: { select: { active: true } } } });
  const free = !!c.bookkeepingProfile?.active;
  return { enabled: free || c.mileageAddOn, free, addOn: c.mileageAddOn, started: today >= MILEAGE_START, startsOn: MILEAGE_START, price: MILEAGE_PRICE };
}

/** The page: this year's trips, miles and deduction (when the year's IRS rate is set). */
export async function mileagePageFor(clientId: string, year?: number | null, today = todayCentral()) {
  const [client, access] = await Promise.all([
    prisma.client.findUniqueOrThrow({ where: { id: clientId }, select: { id: true, displayName: true, businessName: true } }),
    mileageAccess(clientId, today),
  ]);
  const thisYear = Math.max(Number(today.slice(0, 4)), MILEAGE_START_YEAR);
  const y = year && year >= MILEAGE_START_YEAR && year <= thisYear ? year : thisYear;
  const [rows, rate] = await Promise.all([
    access.enabled ? prisma.mileageTrip.findMany({ where: { clientId, deletedAt: null, date: { gte: new Date(`${y}-01-01T00:00:00Z`), lte: new Date(`${y}-12-31T00:00:00Z`) } }, orderBy: [{ date: "desc" }, { createdAt: "desc" }], take: 2000 }) : Promise.resolve([]),
    prisma.mileageRate.findUnique({ where: { year: y } }),
  ]);
  const trips = rows.map((t) => ({ id: t.id, date: ymd(t.date), milesTenths: t.milesTenths, method: t.method, purpose: t.purpose, fromPlace: t.fromPlace, toPlace: t.toPlace, roundTrip: t.roundTrip }));
  const milesTenths = trips.reduce((n, t) => n + t.milesTenths, 0);
  const years = Array.from({ length: thisYear - MILEAGE_START_YEAR + 1 }, (_, i) => thisYear - i);
  return {
    client: { id: client.id, name: client.businessName || client.displayName },
    access, year: y, years, today,
    trips,
    totals: { trips: trips.length, milesTenths },
    rate: rate ? rate.rateTenthCents : null,
    deductionCents: rate ? deductionCents(milesTenths, rate.rateTenthCents) : null,
  };
}

export async function portalMileagePage(portalUserId: string, clientId: string, year?: number | null) {
  await requireClientAccess(portalUserId, clientId);
  return mileagePageFor(clientId, year);
}

async function assertCanLog(clientId: string, today: string) {
  const a = await mileageAccess(clientId, today);
  if (!a.enabled) throw new ForbiddenError(`The Mileage Tracker is an add-on for this account (${MILEAGE_PRICE}). Send us a message to add it.`);
  if (!a.started) throw new ValidationError("The Mileage Tracker starts on January 1, 2027.");
}

/** The client logs a trip (GPS, by hand, or from odometer readings). */
export async function addTrip(portalUserId: string, clientId: string, input: TripInput, today = todayCentral()) {
  await requireClientAccess(portalUserId, clientId);
  await assertCanLog(clientId, today);
  const r = parseTrip(input, today);
  if (!r.ok) throw new ValidationError(r.error);
  const t = r.trip;
  const trip = await prisma.mileageTrip.create({
    data: { clientId, date: new Date(`${t.date}T00:00:00Z`), milesTenths: t.milesTenths, method: t.method, purpose: t.purpose, fromPlace: t.fromPlace, toPlace: t.toPlace, roundTrip: t.roundTrip, odometerStart: t.odometerStart, odometerEnd: t.odometerEnd, createdByPortalId: portalUserId },
  });
  await audit(prisma, { actorId: null, action: "mileage.trip_added", entityType: "MileageTrip", entityId: trip.id, clientId, details: { portalUserId, method: t.method, milesTenths: t.milesTenths, date: t.date } });
  return trip;
}

/** The client removes a trip they logged by mistake (kept on record, no longer counted). */
export async function deleteTrip(portalUserId: string, clientId: string, tripId: string) {
  await requireClientAccess(portalUserId, clientId);
  const r = await prisma.mileageTrip.updateMany({ where: { id: tripId, clientId, deletedAt: null }, data: { deletedAt: new Date() } });
  if (!r.count) throw new ValidationError("That trip wasn't found.");
  await audit(prisma, { actorId: null, action: "mileage.trip_removed", entityType: "MileageTrip", entityId: tripId, clientId, details: { portalUserId } });
}

// --- Owner's Office --------------------------------------------------------------------------------

/** Tabitha sets a year's IRS standard mileage rate once the IRS announces it (in cents, e.g. 72.5). */
export async function setMileageRate(actor: Actor, year: number, rate: unknown) {
  await assertTabithaApproves(actor, "the mileage rate");
  if (!Number.isInteger(year) || year < MILEAGE_START_YEAR || year > 2100) throw new ValidationError("Choose the year.");
  const tenths = parseRate(rate);
  if (tenths == null) throw new ValidationError("Enter the rate in cents per mile, for example 72.5.");
  await prisma.mileageRate.upsert({ where: { year }, create: { year, rateTenthCents: tenths, setById: actor.id }, update: { rateTenthCents: tenths, setById: actor.id, setAt: new Date() } });
  await audit(prisma, { actorId: actor.id, action: "mileage.rate_set", entityType: "MileageRate", entityId: String(year), details: { year, rateTenthCents: tenths } });
}

/** Tabitha turns the paid add-on on or off for a client who isn't a bookkeeping client. */
export async function setMileageAddOn(actor: Actor, clientId: string, on: boolean) {
  await assertTabithaApproves(actor, "the Mileage Tracker add-on");
  await prisma.client.update({ where: { id: clientId }, data: { mileageAddOn: on, mileageAddOnAt: new Date(), mileageAddOnById: actor.id } });
  await audit(prisma, { actorId: actor.id, action: on ? "mileage.addon_on" : "mileage.addon_off", entityType: "Client", entityId: clientId, clientId });
}

/** For the Owner's Office page: the rates, and each client who has (or could buy) the tracker, with this year's miles. */
export async function ownerMileageView(today = todayCentral()) {
  const year = Math.max(Number(today.slice(0, 4)), MILEAGE_START_YEAR);
  const [rates, clients, sums] = await Promise.all([
    prisma.mileageRate.findMany({ orderBy: { year: "desc" } }),
    prisma.client.findMany({ where: { archivedAt: null, OR: [{ clientType: "BUSINESS" }, { mileageAddOn: true }, { bookkeepingProfile: { active: true } }] }, select: { id: true, displayName: true, businessName: true, mileageAddOn: true, bookkeepingProfile: { select: { active: true } } }, orderBy: { displayName: "asc" }, take: 1000 }),
    prisma.mileageTrip.groupBy({ by: ["clientId"], where: { deletedAt: null, date: { gte: new Date(`${year}-01-01T00:00:00Z`), lte: new Date(`${year}-12-31T00:00:00Z`) } }, _sum: { milesTenths: true }, _count: { _all: true } }),
  ]);
  const by = new Map(sums.map((s) => [s.clientId, { miles: s._sum.milesTenths ?? 0, trips: s._count._all }]));
  return {
    year,
    rates: rates.map((r) => ({ year: r.year, rateTenthCents: r.rateTenthCents })),
    clients: clients.map((c) => ({ id: c.id, name: c.businessName || c.displayName, free: !!c.bookkeepingProfile?.active, addOn: c.mileageAddOn, milesTenths: by.get(c.id)?.miles ?? 0, trips: by.get(c.id)?.trips ?? 0 })),
  };
}

/** What Coetha sees for a business at tax time: the year's trips and miles (never the trip list). */
export async function mileageSummary(clientId: string, year: number) {
  const [s, rate] = await Promise.all([
    prisma.mileageTrip.aggregate({ where: { clientId, deletedAt: null, date: { gte: new Date(`${year}-01-01T00:00:00Z`), lte: new Date(`${year}-12-31T00:00:00Z`) } }, _sum: { milesTenths: true }, _count: { _all: true } }),
    prisma.mileageRate.findUnique({ where: { year } }),
  ]);
  const milesTenths = s._sum.milesTenths ?? 0;
  return { year, trips: s._count._all, miles: milesTenths / 10, ratePerMileCents: rate ? rate.rateTenthCents / 10 : null, deductionDollars: rate ? deductionCents(milesTenths, rate.rateTenthCents) / 100 : null };
}
