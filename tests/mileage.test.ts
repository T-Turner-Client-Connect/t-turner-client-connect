import { beforeEach, describe, expect, it } from "vitest";
import { makeUser, prisma, resetDb } from "./db";
import { ForbiddenError } from "@/lib/auth/actor";
import { createClient } from "@/lib/services/clients";
import { saveProfile } from "@/lib/services/bookkeeping-clients";
import { addFix, deductionCents, haversineMiles, mileageCsv, milesFromFixes, parseRate, parseTrip, type Fix } from "@/lib/mileage";
import { addTrip, deleteTrip, mileagePageFor, mileageSummary, ownerMileageView, setMileageAddOn, setMileageRate } from "@/lib/services/mileage";

/** Mileage Tracker. Fictional businesses, people and places only. */

describe("mileage math (pure)", () => {
  // Two fictional points about 1 mile apart (north–south, 1/69 of a degree of latitude).
  const A = { lat: 33.5, lon: -86.8 }, B = { lat: 33.5 + 1 / 69.05, lon: -86.8 };

  it("measures distance and ignores inaccurate fixes, jitter and impossible jumps", () => {
    expect(haversineMiles(A, B)).toBeCloseTo(1, 1);
    const t0 = 1_800_000_000_000;
    const drive: Fix[] = [
      { ...A, accuracy: 10, t: t0 },
      { lat: A.lat + 0.00001, lon: A.lon, accuracy: 10, t: t0 + 5_000 }, // ~3 feet: jitter at a light
      { lat: 40, lon: -86.8, accuracy: 10, t: t0 + 10_000 }, // hundreds of miles in seconds: a GPS jump
      { ...B, accuracy: 300, t: t0 + 60_000 }, // too inaccurate
      { ...B, accuracy: 12, t: t0 + 120_000 }, // 1 mile in 2 minutes: driving
    ];
    expect(milesFromFixes(drive)).toBeCloseTo(1, 1);
    expect(addFix(null, { ...A, accuracy: 10, t: t0 })).toEqual({ added: 0, last: { ...A, accuracy: 10, t: t0 } });
  });

  it("checks a trip: from 2027 only, not in the future, purpose required, odometer and round trips", () => {
    const today = "2027-03-10";
    expect(parseTrip({ date: "2026-12-31", miles: "5", purpose: "Client meeting" }, today)).toMatchObject({ ok: false, error: expect.stringMatching(/January 1, 2027/) });
    expect(parseTrip({ date: "2027-03-11", miles: "5", purpose: "Client meeting" }, today)).toMatchObject({ ok: false, error: expect.stringMatching(/future/) });
    expect(parseTrip({ date: "2027-03-01", miles: "5", purpose: "" }, today)).toMatchObject({ ok: false, error: expect.stringMatching(/business purpose/) });
    expect(parseTrip({ date: "2027-03-01", miles: "12.34", purpose: "Supply run", roundTrip: "on" }, today)).toMatchObject({ ok: true, trip: { milesTenths: 247, roundTrip: true, method: "MANUAL" } });
    expect(parseTrip({ date: "2027-03-01", odometerStart: "40,100", odometerEnd: "40,123", purpose: "Bank deposit", method: "ODOMETER" }, today)).toMatchObject({ ok: true, trip: { milesTenths: 230, method: "ODOMETER", odometerStart: 40100, odometerEnd: 40123 } });
    expect(parseTrip({ date: "2027-03-01", odometerStart: "500", odometerEnd: "400", purpose: "Bank deposit", method: "ODOMETER" }, today)).toMatchObject({ ok: false });
  });

  it("rates, deduction and the IRS log", () => {
    expect(parseRate("72.5")).toBe(725);
    expect(parseRate("70¢")).toBe(700);
    expect(parseRate("abc")).toBeNull();
    expect(deductionCents(1234, 725)).toBe(8947); // 123.4 mi × 72.5¢ = $89.47 (rounded)
    const csv = mileageCsv([{ date: "2027-01-05", purpose: "=Client, \"Pretend\" visit", fromPlace: "Office", toPlace: null, milesTenths: 105, roundTrip: false, method: "GPS" }]);
    expect(csv.split("\n")[0]).toBe("Date,Business purpose,From,To,Miles,Round trip,How recorded");
    expect(csv).toContain(`"'=Client, ""Pretend"" visit"`);
    expect(csv).toContain("Total,,,,10.5");
  });
});

describe("Mileage Tracker (portal)", () => {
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
    return { tabitha, daria, books, other, booksLogin: await login(books.id, "pat@books.example"), otherLogin: await login(other.id, "pat@shop.example") };
  }
  const trip = { date: "2027-02-03", miles: "18.2", purpose: "Delivered catering order", fromPlace: "Bakery", toPlace: "Customer office" };

  it("free for bookkeeping clients from January 1, 2027; nothing before then", async () => {
    const w = await world();
    const before = await mileagePageFor(w.books.id, null, "2026-12-10");
    expect(before.access).toMatchObject({ enabled: true, free: true, started: false });
    await expect(addTrip(w.booksLogin.id, w.books.id, trip, "2026-12-10")).rejects.toThrow(/starts on January 1, 2027/);
    await addTrip(w.booksLogin.id, w.books.id, trip, "2027-02-10");
    await addTrip(w.booksLogin.id, w.books.id, { ...trip, date: "2027-02-05", miles: "4", roundTrip: "on", method: "MANUAL" }, "2027-02-10");
    const d = await mileagePageFor(w.books.id, null, "2027-02-10");
    expect(d.totals).toEqual({ trips: 2, milesTenths: 262 });
    expect(d.deductionCents).toBeNull(); // no IRS rate set yet
    await setMileageRate(w.tabitha, 2027, "72.5");
    expect((await mileagePageFor(w.books.id, null, "2027-02-10")).deductionCents).toBe(deductionCents(262, 725));
    expect(await mileageSummary(w.books.id, 2027)).toMatchObject({ trips: 2, miles: 26.2, ratePerMileCents: 72.5 });
  });

  it("other clients need the add-on Tabitha turns on; logins only reach their own account", async () => {
    const w = await world();
    expect((await mileagePageFor(w.other.id, null, "2027-02-10")).access).toMatchObject({ enabled: false, free: false, price: "$5.99 per month" });
    await expect(addTrip(w.otherLogin.id, w.other.id, trip, "2027-02-10")).rejects.toBeInstanceOf(ForbiddenError);
    await expect(setMileageAddOn(w.daria, w.other.id, true)).rejects.toBeInstanceOf(ForbiddenError);
    await setMileageAddOn(w.tabitha, w.other.id, true);
    await addTrip(w.otherLogin.id, w.other.id, trip, "2027-02-10");
    // Another account's login can't add to or remove from this account.
    await expect(addTrip(w.booksLogin.id, w.other.id, trip, "2027-02-10")).rejects.toBeInstanceOf(ForbiddenError);
    const [t] = (await mileagePageFor(w.other.id, null, "2027-02-10")).trips;
    await expect(deleteTrip(w.booksLogin.id, w.other.id, t.id)).rejects.toBeInstanceOf(ForbiddenError);
    await deleteTrip(w.otherLogin.id, w.other.id, t.id);
    expect((await mileagePageFor(w.other.id, null, "2027-02-10")).totals.trips).toBe(0);
    expect(await prisma.mileageTrip.count()).toBe(1); // kept on record
    expect(await prisma.auditLog.count({ where: { action: { startsWith: "mileage." } } })).toBe(3);
    const office = await ownerMileageView("2027-02-10");
    expect(office.clients.find((c) => c.id === w.other.id)).toMatchObject({ free: false, addOn: true });
    expect(office.clients.find((c) => c.id === w.books.id)).toMatchObject({ free: true });
    // Nothing is posted to the books.
    expect(await prisma.journalEntry.count()).toBe(0);
  });

  it("only Tabitha sets the IRS rate, and only a sensible one", async () => {
    const w = await world();
    await expect(setMileageRate(w.daria, 2027, "72.5")).rejects.toBeInstanceOf(ForbiddenError);
    await expect(setMileageRate(w.tabitha, 2027, "free")).rejects.toThrow(/cents per mile/);
    await expect(setMileageRate(w.tabitha, 2025, "70")).rejects.toThrow(/year/);
  });
});
