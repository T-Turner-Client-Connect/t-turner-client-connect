import "server-only";
import { PDFDocument, rgb, StandardFonts, type PDFFont, type PDFPage } from "pdf-lib";
import { BUSINESS } from "@/lib/business";
import { CLASSES, hoursText, milesText, rateText, type TripClass } from "@/lib/mileage";
import type { reportData } from "./mileage";

type Report = Awaited<ReturnType<typeof reportData>>;
const NAVY = rgb(0.06, 0.12, 0.25), GRAY = rgb(0.38, 0.4, 0.45), INK = rgb(0.1, 0.1, 0.12), GOLD = rgb(200 / 255, 157 / 255, 41 / 255);
const safe = (t: string) => t.replace(/[^\x20-\x7E -ÿ–—•‘’“”…¢]/g, "?");
const usd = (cents: number) => (cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });
const monthLabel = (p: string) => new Date(`${p}-15T12:00:00Z`).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });

/**
 * The client's mileage report (a month or a year) on the firm's letterhead: miles by
 * classification, the estimated business deduction at the IRS rate in force on each trip's date,
 * work hours kept apart from deductible miles, odometer readings (year), and every trip.
 */
export async function mileageReportPdf(r: Report) {
  const pdf = await PDFDocument.create();
  const title = r.isYear ? `${r.period} Mileage Report` : `Mileage Report — ${monthLabel(r.period)}`;
  pdf.setTitle(safe(`${r.client} — ${title}`));
  pdf.setAuthor(safe(BUSINESS.legalName));
  pdf.setProducer(safe(BUSINESS.displayName));
  pdf.setCreator(safe(BUSINESS.displayName));
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const serif = await pdf.embedFont(StandardFonts.TimesRomanBold);
  const { LOGO_MARK_PNG_BASE64 } = await import("@/lib/brand-logo");
  const logo = await pdf.embedPng(Buffer.from(LOGO_MARK_PNG_BASE64, "base64"));
  const { letterheadLayout } = await import("@/lib/letterhead-layout");
  const lay = letterheadLayout(logo.width, logo.height);
  let page: PDFPage = pdf.addPage([612, 792]);
  let y = 0;
  const text = (t: string, x: number, size: number, f: PDFFont = font, color = INK) => page.drawText(safe(t), { x, y, size, font: f, color });
  const header = () => {
    page.drawImage(logo, lay.logo);
    const [firm1, ...firmRest] = BUSINESS.displayName.split(" & ");
    page.drawText(safe(firm1.toUpperCase()), { ...lay.firmName, font: serif, color: NAVY });
    if (firmRest.length) page.drawText(safe(`& ${firmRest.join(" & ")}`.toUpperCase()), { ...lay.firmSecondLine, font: serif, color: NAVY });
    page.drawLine({ start: { x: lay.rule.x1, y: lay.rule.y }, end: { x: lay.rule.x2, y: lay.rule.y }, thickness: lay.rule.thickness, color: GOLD });
    y = 690;
    text(r.client, 54, 15, bold, NAVY); y -= 18;
    text(title, 54, 12, bold); y -= 14;
    text(`${r.from} to ${r.to} · recorded with SmartDrive (Mileage Tracker), T. Turner & Associates Client Connect`, 54, 8.5, font, GRAY); y -= 20;
  };
  const need = (h: number) => { if (y - h < 54) { page = pdf.addPage([612, 792]); header(); } };
  header();

  // Totals
  const s = r.summary;
  text("Miles by classification", 54, 11, bold, NAVY); y -= 16;
  for (const k of ["BUSINESS", "COMMUTE", "PERSONAL", "UNCLASSIFIED"] as TripClass[]) {
    text(CLASSES[k], 66, 10); text(`${milesText(s.miles[k])} mi`, 300, 10, k === "BUSINESS" ? bold : font); y -= 14;
  }
  text("Total", 66, 10, bold); text(`${milesText(s.totalTenths)} mi · ${s.trips} trip${s.trips === 1 ? "" : "s"}`, 300, 10, bold); y -= 18;
  text("Estimated business mileage deduction", 66, 10, bold);
  text(s.businessWithoutRateTenths && !s.deductionCents ? "Shown once the IRS rate is entered" : usd(s.deductionCents), 300, 10, bold); y -= 13;
  const rateLine = r.rates.length ? `IRS rate: ${r.rates.map((x) => `${rateText(x.rateTenthCents)} from ${x.effectiveFrom}`).join("; ")}` : "IRS rate not yet entered";
  text(rateLine, 66, 8.5, font, GRAY); y -= 11;
  if (s.businessWithoutRateTenths) { text(`${milesText(s.businessWithoutRateTenths)} business miles have no IRS rate yet and aren't in the estimate.`, 66, 8.5, font, GRAY); y -= 11; }
  if (s.miles.UNCLASSIFIED) { text(`${milesText(s.miles.UNCLASSIFIED)} miles are unclassified and are not counted as business.`, 66, 8.5, font, GRAY); y -= 11; }
  text("Commuting and personal miles are not deductible. This is an estimate for tax preparation, not a tax return.", 66, 8.5, font, GRAY); y -= 22;

  // Work hours (kept apart from deductible miles)
  const w = r.work;
  text("Work hours (separate from deductible miles)", 54, 11, bold, NAVY); y -= 16;
  for (const [label, v] of [["Shifts", String(w.shifts)], ["Hours worked (breaks excluded)", hoursText(w.workedMinutes)], ["Driving time in shifts", hoursText(w.drivingMinutes)], ["Waiting time", hoursText(w.waitingMinutes)], ["Breaks", hoursText(w.breakMinutes)]] as const) {
    text(label, 66, 10); text(v, 300, 10); y -= 14;
  }
  y -= 8;
  if (r.odometers.length) {
    text("Odometer readings", 54, 11, bold, NAVY); y -= 16;
    for (const o of r.odometers) { need(14); text(o.vehicle, 66, 10); text(`January 1: ${o.start ?? "—"}   December 31: ${o.end ?? "—"}`, 220, 10); y -= 14; }
    y -= 8;
  }

  // Trip log
  need(40);
  text("Trip log", 54, 11, bold, NAVY); y -= 15;
  const cols = [54, 110, 175, 330, 470, 520];
  const head = () => { ["Date", "Class", "Purpose / platform", "From → To", "Miles", "Vehicle"].forEach((h, i) => text(h, cols[i], 8, bold, GRAY)); y -= 12; };
  head();
  for (const t of r.rows) {
    if (y < 70) { page = pdf.addPage([612, 792]); header(); head(); }
    text(t.date, cols[0], 8);
    text(CLASSES[t.classification as TripClass] ?? t.classification, cols[1], 8);
    text([t.purpose, t.platform].filter(Boolean).join(" · ").slice(0, 34) || "—", cols[2], 8);
    text(`${t.fromPlace ?? "—"} → ${t.toPlace ?? "—"}`.slice(0, 32), cols[3], 8);
    text(`${milesText(t.milesTenths)}${t.roundTrip ? " RT" : ""}`, cols[4], 8);
    text((t.vehicle ?? "—").slice(0, 14), cols[5], 8);
    y -= 11;
  }
  if (!r.rows.length) { text("No trips recorded for this period.", 66, 9, font, GRAY); y -= 12; }
  const bytes = await pdf.save();
  const filename = `Mileage ${r.period} - ${r.client}`.replace(/[^A-Za-z0-9 ._-]/g, "").slice(0, 90) + ".pdf";
  return { pdf: bytes, filename };
}
