import { beforeEach, describe, expect, it } from "vitest";
import { makeUser, prisma, resetDb } from "./db";
import { ForbiddenError } from "@/lib/auth/actor";
import { createClient } from "@/lib/services/clients";
import { saveProfile } from "@/lib/services/bookkeeping-clients";
import {
  addFix, checkClass, deductionCents, haversineMiles, matchPlace, mileageCsv, milesFromFixes, parseRate, parseTrip, rateOn, shiftTotals, simplifyRoute, summarize, tripQuestion, type Fix,
} from "@/lib/mileage";
import {
  addPlace, addVehicle, classifyTrips, deleteTrip, endPause, endShift, mileagePageFor, ownerMileageView, reportData, saveTrip, sendMileageReminders, setMileageEnabled,
  setMileageRate, setOdometer, setShareWithCoetha, sharedMileageFor, startPause, startShift, tripRoute, updateTrip,
} from "@/lib/services/mileage";
import { mileageReportPdf } from "@/lib/services/mileage-report";

/** SmartDrive (Mileage Tracker) Phase 1. Fictional businesses, people and places only. */

const A = { lat: 33.5, lon: -86.8 }, B = { lat: 33.5 + 1 / 69.05, lon: -86.8 };

describe("SmartDrive rules (pure)", () => {
  it("measures drives and ignores inaccurate fixes, jitter and GPS jumps (and counts the jumps)", () => {
    expect(haversineMiles(A, B)).toBeCloseTo(1, 1);
    const t0 = 1_800_000_000_000;
    const fixes: Fix[] = [
      { ...A, accuracy: 10, t: t0 },
      { lat: A.lat + 0.00001, lon: A.lon, accuracy: 10, t: t0 + 5_000 },
      { lat: 40, lon: -86.8, accuracy: 10, t: t0 + 10_000 },
      { ...B, accuracy: 300, t: t0 + 60_000 },
      { ...B, accuracy: 12, t: t0 + 120_000 },
    ];
    expect(milesFromFixes(fixes)).toBeCloseTo(1, 1);
    expect(addFix({ ...A, accuracy: 10, t: t0 }, { lat: 40, lon: -86.8, accuracy: 10, t: t0 + 10_000 }).jump).toBe(true);
    const route = simplifyRoute(Array.from({ length: 101 }, (_, i) => ({ lat: A.lat + i * 0.0001, lon: A.lon })));
    expect(route.length).toBeLessThan(20);
    expect(route.at(-1)).toEqual({ lat: Math.round((A.lat + 0.01) * 1e5) / 1e5, lon: A.lon });
  });

  it("recognizes a saved place within about 150 m, and no farther", () => {
    const places = [{ name: "Office", position: A }, { name: "Far", position: B }];
    expect(matchPlace({ lat: A.lat + 0.0005, lon: A.lon }, places)?.name).toBe("Office");
    expect(matchPlace({ lat: A.lat + 0.005, lon: A.lon }, places)).toBeNull();
  });

  it("trips: saved unclassified for later; business only with a purpose; from 2027; never in the future", () => {
    const today = "2027-03-10";
    expect(parseTrip({ date: "2027-03-01", miles: "5" }, today)).toMatchObject({ ok: true, trip: { classification: "UNCLASSIFIED", milesTenths: 50 } });
    expect(parseTrip({ date: "2027-03-01", miles: "5", classification: "BUSINESS" }, today)).toMatchObject({ ok: false, error: expect.stringMatching(/business purpose/) });
    expect(parseTrip({ date: "2026-12-31", miles: "5" }, today)).toMatchObject({ ok: false, error: expect.stringMatching(/January 1, 2027/) });
    expect(parseTrip({ date: "2027-03-11", miles: "5" }, today)).toMatchObject({ ok: false, error: expect.stringMatching(/future/) });
    expect(parseTrip({ date: "2027-03-01", odometerStart: "40,100", odometerEnd: "40,123", method: "ODOMETER", classification: "COMMUTE" }, today)).toMatchObject({ ok: true, trip: { milesTenths: 230, method: "ODOMETER", classification: "COMMUTE" } });
    expect(parseTrip({ date: "2027-03-01", miles: "4", roundTrip: "on", classification: "PERSONAL" }, today)).toMatchObject({ ok: true, trip: { milesTenths: 80 } });
    expect(checkClass("BUSINESS", "Client visit")).toBeNull();
    expect(tripQuestion({ fromPlace: "Office", toPlace: "Pretend Client Co", milesTenths: 84 })).toBe("You drove from Office to Pretend Client Co, traveling 8.4 miles. Was this a business trip or personal?");
  });

  it("deduction counts business trips only, each at the IRS rate in force on its date (midyear changes)", () => {
    const rates = [{ effectiveFrom: "2027-01-01", rateTenthCents: 750 }, { effectiveFrom: "2027-07-01", rateTenthCents: 780 }];
    expect(rateOn("2027-06-30", rates)).toBe(750);
    expect(rateOn("2027-07-01", rates)).toBe(780);
    expect(rateOn("2026-12-31", rates)).toBeNull();
    const s = summarize([
      { date: "2027-06-10", milesTenths: 100, classification: "BUSINESS" },
      { date: "2027-07-10", milesTenths: 100, classification: "BUSINESS" },
      { date: "2027-07-11", milesTenths: 500, classification: "UNCLASSIFIED" },
      { date: "2027-07-12", milesTenths: 300, classification: "COMMUTE" },
    ], rates);
    expect(s.deductionCents).toBe(deductionCents(100, 750) + deductionCents(100, 780));
    expect(s.miles).toEqual({ UNCLASSIFIED: 500, BUSINESS: 200, PERSONAL: 0, COMMUTE: 300 });
    expect(parseRate("72.5")).toBe(725);
  });

  it("work hours: breaks don't count, waiting does; driving time comes from trips", () => {
    const w = shiftTotals([{ startedAt: "2027-02-01T14:00:00Z", endedAt: "2027-02-01T22:00:00Z", pauses: [{ kind: "BREAK", startedAt: "2027-02-01T17:00:00Z", endedAt: "2027-02-01T17:30:00Z" }, { kind: "WAITING", startedAt: "2027-02-01T18:00:00Z", endedAt: "2027-02-01T18:20:00Z" }], tripMinutes: 95 }], "2027-02-02T00:00:00Z");
    expect(w).toEqual({ shifts: 1, workedMinutes: 450, breakMinutes: 30, waitingMinutes: 20, drivingMinutes: 95 });
  });

  it("the spreadsheet lists every trip with its classification; formula-looking text is neutralized", () => {
    const csv = mileageCsv([{ date: "2027-01-05", classification: "BUSINESS", purpose: "=Client, \"Pretend\" visit", platform: "Uber", fromPlace: "Office", toPlace: null, milesTenths: 105, roundTrip: false, method: "GPS_PAGE_OPEN", vehicle: "Work SUV" }]);
    expect(csv.split("\n")[0]).toBe("Date,Classification,Business purpose,Job or platform,From,To,Miles,Round trip,Vehicle,How recorded");
    expect(csv).toContain(`"'=Client, ""Pretend"" visit"`);
    expect(csv).toContain("GPS (page open)");
  });
});

describe("SmartDrive in the client portal", () => {
  beforeEach(async () => { await resetDb(); });

  async function world() {
    const tabitha = await makeUser("ADMIN", "Tabitha");
    await prisma.ownerAccess.create({ data: { userId: tabitha.id, isPrimary: true } });
    const daria = await makeUser("STAFF", "Daria");
    const books = await createClient(tabitha, { businessName: "Pretend Books Bakery LLC", clientType: "BUSINESS", status: "ACTIVE" });
    await saveProfile(tabitha, books.id, { active: true, frequency: "MONTHLY", payroll: false });
    const other = await createClient(tabitha, { businessName: "Pretend Tax-Only Shop LLC", clientType: "BUSINESS", status: "ACTIVE" });
    const login = async (clientId: string, email: string) => {
      const u = await prisma.portalUser.create({ data: { email, name: "Pat Pretend", passwordHash: "x" } });
      await prisma.portalAccess.create({ data: { portalUserId: u.id, clientId, role: "OWNER" } });
      return u;
    };
    return { tabitha, daria, books, other, pat: await login(books.id, "pat@books.example"), sam: await login(other.id, "sam@shop.example") };
  }
  const T = "2027-02-10";

  it("bookkeeping clients get it free; others only when Tabitha turns it on; no trips before January 1, 2027", async () => {
    const w = await world();
    expect((await mileagePageFor(w.books.id, null, "2026-12-15")).access).toMatchObject({ enabled: true, free: true, started: false });
    await expect(saveTrip(w.pat.id, w.books.id, { date: "2027-01-02", miles: "3" }, null, "2026-12-15")).rejects.toThrow(/starts on January 1, 2027/);
    // Setup before the start is allowed.
    await addVehicle(w.pat.id, w.books.id, { name: "Work SUV", year: "2026", make: "Pretend", model: "Hauler" });
    expect((await mileagePageFor(w.other.id, null, T)).ready).toBe(false);
    await expect(saveTrip(w.sam.id, w.other.id, { date: "2027-02-01", miles: "3" }, null, T)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(setMileageEnabled(w.daria, w.other.id, true)).rejects.toBeInstanceOf(ForbiddenError);
    await setMileageEnabled(w.tabitha, w.other.id, true);
    await saveTrip(w.sam.id, w.other.id, { date: "2027-02-01", miles: "3" }, null, T);
    // One account's login never reaches another account.
    await expect(saveTrip(w.pat.id, w.other.id, { date: "2027-02-01", miles: "3" }, null, T)).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("every trip is saved first: GPS trips recognize saved places, keep an encrypted route, flag jumps; the inbox is answered later, together, with history", async () => {
    const w = await world();
    await addPlace(w.pat.id, w.books.id, { name: "Office", kind: "OFFICE", address: "100 Pretend St", lat: String(A.lat), lon: String(A.lon) });
    const gps = { start: { lat: A.lat + 0.0003, lon: A.lon }, end: B, route: [A, { lat: A.lat + 0.007, lon: A.lon }, B], startedAt: "2027-02-09T14:00:00Z", endedAt: "2027-02-09T14:12:00Z", jumps: 1, gapMinutes: 0 };
    const t1 = await saveTrip(w.pat.id, w.books.id, { date: "2027-02-09", miles: "1.0", toPlace: "Pretend Client Co" }, gps, T);
    expect(t1).toMatchObject({ classification: "UNCLASSIFIED", method: "GPS_PAGE_OPEN", fromPlace: "Office (100 Pretend St)", toPlace: "Pretend Client Co", needsReview: true });
    expect(t1.reviewReason).toMatch(/1 GPS jump ignored/);
    expect(t1.routeEnc).not.toContain(String(A.lat));
    expect((await tripRoute(w.pat.id, w.books.id, t1.id))?.route.length).toBe(3);
    const t2 = await saveTrip(w.pat.id, w.books.id, { date: "2027-02-08", miles: "6" }, null, T);
    let page = await mileagePageFor(w.books.id, "2027-02", T);
    if (!page.ready) throw new Error("not ready");
    expect(page.inbox.map((t) => t.id).sort()).toEqual([t1.id, t2.id].sort());
    expect(page.yearSummary.miles.BUSINESS).toBe(0);
    // Business needs a purpose, for one trip or many.
    await expect(classifyTrips(w.pat.id, w.books.id, [t1.id, t2.id], "BUSINESS", {}, T)).rejects.toThrow(/business purpose/);
    expect(await classifyTrips(w.pat.id, w.books.id, [t1.id, t2.id], "BUSINESS", { purpose: "Deliveries to pretend clients", platform: "Other business" }, T)).toBe(2);
    await updateTrip(w.pat.id, w.books.id, t2.id, { classification: "PERSONAL", miles: "5.5" }, T);
    const hist = await prisma.mileageTripChange.findMany({ where: { tripId: t2.id }, orderBy: { at: "asc" } });
    expect(hist.map((h) => Object.keys(h.changes as object).sort())).toEqual([["classification", "platform", "purpose"], ["classification", "milesTenths"]]);
    await deleteTrip(w.pat.id, w.books.id, t2.id);
    page = await mileagePageFor(w.books.id, "2027-02", T);
    if (!page.ready) throw new Error("not ready");
    expect(page.inbox).toHaveLength(0);
    expect(page.trips.map((t) => t.id)).toEqual([t1.id]);
    expect(await prisma.mileageTrip.count()).toBe(2); // the removed trip is kept
    // Nothing touches the books.
    expect(await prisma.journalEntry.count()).toBe(0);
    expect(await prisma.bankTransaction.count()).toBe(0);
  });

  it("work shifts: trips saved during a shift belong to it; breaks and waiting are recorded", async () => {
    const w = await world();
    const at = (h: number, m = 0) => new Date(Date.UTC(2027, 1, 10, h, m));
    await startShift(w.pat.id, w.books.id, { platform: "DoorDash" }, at(15));
    await expect(startShift(w.pat.id, w.books.id, {}, at(15, 5))).rejects.toThrow(/already running/);
    const trip = await saveTrip(w.pat.id, w.books.id, { date: T, miles: "4" }, { start: A, end: B, route: [A, B], startedAt: at(15, 10).toISOString(), endedAt: at(15, 40).toISOString() }, T);
    expect(trip).toMatchObject({ platform: "DoorDash" });
    expect(trip.shiftId).not.toBeNull();
    await startPause(w.pat.id, w.books.id, "WAITING", at(16));
    await startPause(w.pat.id, w.books.id, "BREAK", at(16, 15));
    await endPause(w.pat.id, w.books.id, at(16, 45));
    await endShift(w.pat.id, w.books.id, at(19));
    const page = await mileagePageFor(w.books.id, "2027-02", T);
    if (!page.ready) throw new Error("not ready");
    expect(page.work).toMatchObject({ shifts: 1, workedMinutes: 210, breakMinutes: 30, waitingMinutes: 15, drivingMinutes: 30 });
    expect(page.openShift).toBeNull();
  });

  it("Coetha sees business mileage only while the client shares it; reports apply each date's IRS rate", async () => {
    const w = await world();
    await expect(setMileageRate(w.daria, "2027-01-01", "75")).rejects.toBeInstanceOf(ForbiddenError);
    await setMileageRate(w.tabitha, "2027-01-01", "75");
    await setMileageRate(w.tabitha, "2027-07-01", "78");
    const v = await addVehicle(w.pat.id, w.books.id, { name: "Work SUV" });
    await setOdometer(w.pat.id, w.books.id, v.id, 2027, "12,000", "");
    await saveTrip(w.pat.id, w.books.id, { date: "2027-02-01", miles: "10", classification: "BUSINESS", purpose: "Pretend client visit", vehicleId: v.id }, null, "2027-08-01");
    await saveTrip(w.pat.id, w.books.id, { date: "2027-07-15", miles: "10", classification: "BUSINESS", purpose: "Pretend client visit" }, null, "2027-08-01");
    await saveTrip(w.pat.id, w.books.id, { date: "2027-07-16", miles: "50" }, null, "2027-08-01");
    expect(await sharedMileageFor(w.books.id, 2027)).toBeNull();
    await setShareWithCoetha(w.pat.id, w.books.id, true);
    expect(await sharedMileageFor(w.books.id, 2027)).toMatchObject({ businessMiles: 20, unclassifiedMiles: 50, estimatedDeductionDollars: 15.3 });
    await setShareWithCoetha(w.pat.id, w.books.id, false);
    expect(await sharedMileageFor(w.books.id, 2027)).toBeNull();
    const r = await reportData(w.books.id, "2027");
    expect(r.summary).toMatchObject({ trips: 3, deductionCents: 1530 });
    expect(r.odometers).toEqual([{ vehicle: "Work SUV", start: 12000, end: null }]);
    const { pdf, filename } = await mileageReportPdf(r);
    expect(pdf.byteLength).toBeGreaterThan(1000);
    expect(filename).toMatch(/^Mileage 2027 - Pretend Books Bakery LLC\.pdf$/);
    // Owner oversight: totals, unanswered count and sharing, never routes.
    const o = await ownerMileageView(w.tabitha, "2027-08-01");
    expect(o.clients.find((c) => c.id === w.books.id)).toMatchObject({ free: true, trips: 3, businessTenths: 200, unanswered: 1, sharing: false });
    for (const c of o.clients) expect(Object.keys(c).join(",")).not.toMatch(/route|position|place|lat|lon/i);
    expect(await prisma.journalEntry.count()).toBe(0);
  });

  it("reminders go out once a day, only when trips are waiting, never before 2027", async () => {
    const w = await world();
    await saveTrip(w.pat.id, w.books.id, { date: "2027-02-09", miles: "3" }, null, T);
    await prisma.mileageAccount.update({ where: { clientId: w.books.id }, data: { reminders: "DAILY" } });
    await sendMileageReminders(new Date("2026-12-20T01:00:00Z"));
    expect((await prisma.mileageAccount.findUniqueOrThrow({ where: { clientId: w.books.id } })).lastReminderAt).toBeNull();
    await sendMileageReminders(new Date("2027-02-10T15:00:00Z")); // 9 AM Central: too early for a daily reminder
    expect((await prisma.mileageAccount.findUniqueOrThrow({ where: { clientId: w.books.id } })).lastReminderAt).toBeNull();
    await sendMileageReminders(new Date("2027-02-11T01:00:00Z")); // 7 PM Central
    await sendMileageReminders(new Date("2027-02-11T02:00:00Z")); // same evening: not again
    expect(await prisma.auditLog.count({ where: { action: "mileage.reminder_sent" } })).toBe(1);
  });
});
