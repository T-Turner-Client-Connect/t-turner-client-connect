import Link from "next/link";
import { Car } from "lucide-react";
import { ActionForm } from "@/components/action-form";
import { addTripAction, deleteTripAction } from "@/app/actions/mileage";
import { previewFormAction } from "@/app/actions/preview";
import { MILEAGE_METHODS, milesText, rateText, type MileageMethod } from "@/lib/mileage";
import type { mileagePageFor } from "@/lib/services/mileage";
import { GpsTracker, ManualTripForm, MileageCsvButton } from "./mileage-tracker";

type Page = Awaited<ReturnType<typeof mileagePageFor>>;
const card = "rounded-2xl border border-ivory-200 bg-white p-5 shadow-sm";
const usd = (cents: number) => (cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });
const day = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });

/** The client's Mileage Tracker page. In View as Client (readOnly) nothing can be saved. */
export function MileagePageView({ d, q, readOnly }: { d: Page; q: string; readOnly?: boolean }) {
  const add = readOnly ? previewFormAction : addTripAction.bind(null, d.client.id);
  const head = (
    <header className="flex items-center gap-3">
      <Car className="size-7 text-gold-600" aria-hidden />
      <div>
        <h1 className="font-serif text-2xl font-bold text-navy-900">Mileage Tracker</h1>
        <p className="text-sm text-slate-600">{d.client.name}: business miles for your tax return, with the IRS log you need to back them up.</p>
      </div>
    </header>
  );
  if (!d.access.enabled) {
    return (
      <div className="space-y-5" data-testid="mileage-page">
        {head}
        <section className={card} data-testid="mileage-addon">
          <h2 className="font-serif text-lg font-bold text-navy-900">Add the Mileage Tracker — {d.access.price}</h2>
          <p className="mt-2 text-sm text-slate-700">Track business trips with your phone&apos;s GPS or enter them by hand, see your miles and deduction for the year, and download an IRS-ready mileage log. Included free for our bookkeeping clients.</p>
          <Link href={`/client/messages${q}`} className="mt-3 inline-block font-semibold text-navy-900 underline">Message us to add it</Link>
        </section>
      </div>
    );
  }
  if (!d.access.started) {
    return (
      <div className="space-y-5" data-testid="mileage-page">
        {head}
        <section className={card} data-testid="mileage-not-started">
          <h2 className="font-serif text-lg font-bold text-navy-900">Starts January 1, 2027</h2>
          <p className="mt-2 text-sm text-slate-700">{d.access.free ? "Included with your bookkeeping service at no charge. " : ""}From January 1, tap Start when you leave for a business trip and Stop when you arrive, or enter a trip by hand if you forgot. Your miles and deduction add up here all year.</p>
        </section>
      </div>
    );
  }
  const rows = d.trips.map((t) => ({ date: t.date, purpose: t.purpose, fromPlace: t.fromPlace, toPlace: t.toPlace, milesTenths: t.milesTenths, roundTrip: t.roundTrip, method: t.method }));
  return (
    <div className="space-y-5" data-testid="mileage-page">
      {head}
      <section className="grid gap-3 sm:grid-cols-3" data-testid="mileage-totals">
        <div className={card}><p className="text-xs uppercase text-slate-500">Miles in {d.year}</p><p className="font-serif text-2xl font-bold text-navy-900">{milesText(d.totals.milesTenths)}</p></div>
        <div className={card}><p className="text-xs uppercase text-slate-500">Trips</p><p className="font-serif text-2xl font-bold text-navy-900">{d.totals.trips}</p></div>
        <div className={card}>
          <p className="text-xs uppercase text-slate-500">Estimated deduction</p>
          <p className="font-serif text-2xl font-bold text-navy-900">{d.deductionCents != null ? usd(d.deductionCents) : "—"}</p>
          <p className="text-xs text-slate-500">{d.rate != null ? `IRS rate ${rateText(d.rate)}` : `Shown once the IRS ${d.year} rate is posted`}</p>
        </div>
      </section>
      {d.year === d.years[0] && (
        <>
          <section className={card}>
            <h2 className="mb-3 font-serif text-lg font-bold text-navy-900">Track a trip</h2>
            <GpsTracker action={add} today={d.today} disabled={readOnly} />
          </section>
          <section className={card}>
            <h2 className="mb-1 font-serif text-lg font-bold text-navy-900">Forgot to track one? Add it here</h2>
            <p className="mb-3 text-sm text-slate-600">Enter the miles or your odometer readings, and what the trip was for.</p>
            <ManualTripForm action={add} today={d.today} disabled={readOnly} />
          </section>
        </>
      )}
      <section className={card} data-testid="mileage-trips">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-serif text-lg font-bold text-navy-900">Your {d.year} trips</h2>
          <div className="flex items-center gap-2">
            {d.years.length > 1 && d.years.map((y) => <Link key={y} href={`/client/mileage${q}${q ? "&" : "?"}year=${y}`} className={y === d.year ? "font-semibold text-navy-900" : "text-sm text-slate-600 underline"}>{y}</Link>)}
            <MileageCsvButton rows={rows} name={d.client.name} year={d.year} />
          </div>
        </div>
        {d.trips.length ? (
          <ul className="divide-y divide-ivory-200">
            {d.trips.map((t) => (
              <li key={t.id} className="flex flex-wrap items-start justify-between gap-2 py-2 text-sm">
                <div>
                  <p className="font-semibold text-navy-900">{day(t.date)} · {milesText(t.milesTenths)} mi{t.roundTrip ? " (round trip)" : ""}</p>
                  <p className="text-slate-700">{t.purpose}{t.fromPlace || t.toPlace ? ` — ${[t.fromPlace, t.toPlace].filter(Boolean).join(" → ")}` : ""}</p>
                  <p className="text-xs text-slate-500">{MILEAGE_METHODS[t.method as MileageMethod] ?? t.method}</p>
                </div>
                {!readOnly && (
                  <ActionForm action={deleteTripAction.bind(null, d.client.id, t.id)} confirm="Remove this trip from your mileage log?">
                    <button type="submit" className="text-xs text-red-700 underline">Remove</button>
                  </ActionForm>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-slate-600" data-testid="mileage-empty">No trips logged for {d.year} yet.</p>
        )}
        <p className="mt-3 text-xs text-slate-500">Only miles are saved, never your locations. The IRS asks for the date, miles, destination and business purpose of each trip; this log keeps all four. Commuting between home and a regular workplace isn&apos;t deductible.</p>
      </section>
    </div>
  );
}
