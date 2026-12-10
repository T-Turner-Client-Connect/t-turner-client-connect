import Link from "next/link";
import clsx from "clsx";
import { Car } from "lucide-react";
import { ActionForm } from "@/components/action-form";
import { Button } from "@/components/ui";
import {
  addPlaceAction, addVehicleAction, archivePlaceAction, archiveVehicleAction, classifyTripsAction, deleteTripAction, odometerAction, remindersAction, saveTripAction,
  shareAction, shiftAction, updateTripAction,
} from "@/app/actions/mileage";
import { previewFormAction } from "@/app/actions/preview";
import { CLASSES, hoursText, METHODS, milesText, PHASE1_LIMIT, PLACE_KINDS, PLATFORMS, rateText, type TripClass, type TripMethod } from "@/lib/mileage";
import type { mileagePageFor } from "@/lib/services/mileage";
import { ClassifyFields, CurrentPositionFields, GpsTracker, ManualTripForm, SelectAll } from "./mileage-tracker";

type Page = Awaited<ReturnType<typeof mileagePageFor>>;
type Ready = Extract<Page, { ready: true }>;
const card = "rounded-2xl border border-ivory-200 bg-white p-5 shadow-sm";
const field = "w-full rounded-lg border border-ivory-200 px-3 py-2 text-sm focus:border-navy-700 focus:outline-none";
const usd = (cents: number) => (cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });
const dayLabel = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
const monthLabel = (m: string) => new Date(`${m}-15T12:00:00Z`).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
const TABS = [["track", "Track"], ["inbox", "Unclassified"], ["trips", "Trips"], ["work", "Work hours"], ["vehicles", "Vehicles & places"], ["reports", "Reports"], ["sharing", "Sharing"]] as const;
export type MileageTab = (typeof TABS)[number][0];

/** The client's SmartDrive (Mileage Tracker) page. In View as Client (readOnly) nothing is saved. */
export function MileagePageView({ d, q, tab, readOnly }: { d: Page; q: string; tab: MileageTab; readOnly?: boolean }) {
  const act = <T,>(fn: T) => (readOnly ? (previewFormAction as unknown as T) : fn);
  const head = (
    <header className="flex items-center gap-3">
      <Car className="size-7 text-gold-600" aria-hidden />
      <div>
        <h1 className="font-serif text-2xl font-bold text-navy-900">Mileage Tracker <span className="text-base font-normal text-slate-500">· SmartDrive</span></h1>
        <p className="text-sm text-slate-600">{d.client.name}: business miles and work hours, ready for your tax return.</p>
      </div>
    </header>
  );
  if (!d.ready) {
    return <div className="space-y-5" data-testid="mileage-page">{head}<section className={card} data-testid="mileage-off"><p className="text-sm text-slate-700">The Mileage Tracker isn&apos;t turned on for this account. <Link href={`/client/messages${q}`} className="font-semibold underline">Send our office a message</Link> to ask about it.</p></section></div>;
  }
  const r = d as Ready;
  const vehicles = r.vehicles.map((v) => ({ id: v.id, name: v.name }));
  const link = (t: string, extra = "") => `/client/mileage${q}&tab=${t}${extra}`;
  const notStarted = !r.access.started;
  return (
    <div className="space-y-5" data-testid="mileage-page">
      {head}
      <p className="rounded-xl border border-gold-300 bg-ivory-50 px-4 py-3 text-sm text-navy-900" data-testid="phase1-limit"><strong>Phase 1:</strong> {PHASE1_LIMIT}</p>
      {notStarted && <p className="rounded-xl bg-navy-950 px-4 py-3 text-sm text-white" data-testid="mileage-not-started">Starts January 1, 2027{r.access.free ? ", included with your bookkeeping service at no charge" : ""}. You can add your vehicles and saved places now.</p>}
      <nav className="flex flex-wrap gap-1.5" aria-label="Mileage Tracker">
        {TABS.map(([k, label]) => (
          <Link key={k} href={link(k)} aria-current={tab === k ? "page" : undefined} className={clsx("rounded-full px-3.5 py-1.5 text-sm font-semibold ring-1", tab === k ? "bg-navy-900 text-white ring-navy-900" : "bg-white text-navy-900 ring-ivory-300")}>
            {label}{k === "inbox" && r.inbox.length > 0 && <span className="ml-1.5 rounded-full bg-gold-500 px-1.5 text-xs text-navy-950">{r.inbox.length}</span>}
          </Link>
        ))}
      </nav>

      {tab === "track" && (
        <>
          <section className="grid gap-3 sm:grid-cols-4" data-testid="mileage-year">
            <Stat label={`Business miles ${r.year}`} value={milesText(r.yearSummary.miles.BUSINESS)} />
            <Stat label="Estimated deduction" value={r.yearSummary.deductionCents ? usd(r.yearSummary.deductionCents) : "—"} hint={r.rates.length ? undefined : "Shown once the IRS rate is published"} />
            <Stat label="Unclassified" value={String(r.inbox.length)} hint="trips to answer" />
            <Stat label={`Work hours (${monthLabel(r.month)})`} value={hoursText(r.work.workedMinutes)} />
          </section>
          <section className={card}>
            <h2 className="mb-3 font-serif text-lg font-bold text-navy-900">Track a trip</h2>
            <GpsTracker action={act(saveTripAction.bind(null, r.client.id))} today={r.today} vehicles={vehicles} disabled={readOnly || notStarted} />
          </section>
          <section className={card}>
            <h2 className="mb-1 font-serif text-lg font-bold text-navy-900">Forgot to track one? Add it here</h2>
            <p className="mb-3 text-sm text-slate-600">Enter the miles or your odometer readings. Choose &ldquo;Decide later&rdquo; if you&apos;re not sure yet; it waits in your Unclassified inbox.</p>
            <ManualTripForm action={act(saveTripAction.bind(null, r.client.id))} today={r.today} vehicles={vehicles} disabled={readOnly || notStarted} />
          </section>
        </>
      )}

      {tab === "inbox" && (
        <section className={card} data-testid="mileage-inbox">
          <h2 className="font-serif text-lg font-bold text-navy-900">Unclassified trips</h2>
          <p className="mb-3 text-sm text-slate-600">Every trip is saved, even if you didn&apos;t answer. Tick one or more and answer together. Unclassified trips are never counted as business.</p>
          {r.inbox.length ? (
            <ActionForm action={act(classifyTripsAction.bind(null, r.client.id))} className="space-y-3">
              <div id="mileage-inbox-list">
                <SelectAll formId="mileage-inbox-list" />
                <ul className="mt-2 divide-y divide-ivory-200">
                  {r.inbox.map((t) => (
                    <li key={t.id} className="flex items-start gap-3 py-2 text-sm">
                      <input type="checkbox" name="trip" value={t.id} className="mt-1" aria-label={`Select the trip on ${t.date}`} />
                      <div>
                        <p className="font-semibold text-navy-900">{dayLabel(t.date)} · {milesText(t.milesTenths)} mi{t.roundTrip ? " (round trip)" : ""}</p>
                        <p className="text-slate-700">{t.fromPlace || "Start not named"} → {t.toPlace || "End not named"}</p>
                        {t.needsReview && <p className="text-xs text-red-700">{t.reviewReason}</p>}
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
              <ClassifyFields vehicles={[]} defaultClass="BUSINESS" />
              <Button type="submit" disabled={readOnly}>Answer for the selected trips</Button>
            </ActionForm>
          ) : <p className="text-sm text-slate-600" data-testid="inbox-empty">Nothing to answer. Every trip is classified.</p>}
        </section>
      )}

      {tab === "trips" && (
        <section className={card} data-testid="mileage-trips">
          <MonthPicker months={r.months} month={r.month} link={(m) => link("trips", `&month=${m}`)} />
          <p className="mb-3 text-sm text-slate-700">{monthLabel(r.month)}: {milesText(r.monthSummary.miles.BUSINESS)} business · {milesText(r.monthSummary.miles.COMMUTE)} commute · {milesText(r.monthSummary.miles.PERSONAL)} personal · {milesText(r.monthSummary.miles.UNCLASSIFIED)} unclassified miles</p>
          {r.trips.length ? (
            <ul className="divide-y divide-ivory-200">
              {r.trips.map((t) => (
                <li key={t.id} className="py-3 text-sm">
                  <details>
                    <summary className="cursor-pointer list-none">
                      <span className="font-semibold text-navy-900">{dayLabel(t.date)} · {milesText(t.milesTenths)} mi</span>
                      <span className={clsx("ml-2 rounded-full px-2 py-0.5 text-xs font-semibold", t.classification === "BUSINESS" ? "bg-emerald-50 text-emerald-800" : t.classification === "UNCLASSIFIED" ? "bg-gold-100 text-navy-900" : "bg-slate-100 text-slate-700")}>{CLASSES[t.classification as TripClass]}</span>
                      <span className="ml-2 text-slate-600">{t.purpose ?? ""}{t.platform ? ` · ${t.platform}` : ""}</span>
                      <span className="block text-xs text-slate-500">{t.fromPlace || "—"} → {t.toPlace || "—"} · {METHODS[t.method as TripMethod] ?? t.method}{t.needsReview ? " · needs review" : ""}</span>
                    </summary>
                    <ActionForm action={act(updateTripAction.bind(null, r.client.id, t.id))} className="mt-3 grid gap-2 rounded-xl bg-ivory-50 p-3 sm:grid-cols-2">
                      <label className="text-xs font-semibold text-navy-900">Classification
                        <select name="classification" defaultValue={t.classification} className={`${field} mt-1`}>{Object.entries(CLASSES).map(([k, l]) => <option key={k} value={k}>{k === "UNCLASSIFIED" ? "Decide later" : l}</option>)}</select>
                      </label>
                      <label className="text-xs font-semibold text-navy-900">Business purpose<input name="purpose" defaultValue={t.purpose ?? ""} maxLength={200} className={`${field} mt-1`} /></label>
                      <label className="text-xs font-semibold text-navy-900">Job or platform<input name="platform" list="smartdrive-platforms-edit" defaultValue={t.platform ?? ""} maxLength={60} className={`${field} mt-1`} /></label>
                      <label className="text-xs font-semibold text-navy-900">Miles<input name="miles" inputMode="decimal" defaultValue={(t.milesTenths / 10).toFixed(1)} className={`${field} mt-1`} /></label>
                      <label className="text-xs font-semibold text-navy-900">From<input name="fromPlace" defaultValue={t.fromPlace ?? ""} maxLength={160} className={`${field} mt-1`} /></label>
                      <label className="text-xs font-semibold text-navy-900">To<input name="toPlace" defaultValue={t.toPlace ?? ""} maxLength={160} className={`${field} mt-1`} /></label>
                      <label className="text-xs font-semibold text-navy-900">Date<input name="date" type="date" defaultValue={t.date} className={`${field} mt-1`} /></label>
                      {vehicles.length > 0 && <label className="text-xs font-semibold text-navy-900">Vehicle<select name="vehicleId" defaultValue={t.vehicleId ?? ""} className={`${field} mt-1`}><option value="">—</option>{vehicles.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}</select></label>}
                      <div className="flex items-center gap-3 sm:col-span-2"><Button type="submit" disabled={readOnly}>Save changes</Button></div>
                    </ActionForm>
                    {!readOnly && <ActionForm action={deleteTripAction.bind(null, r.client.id, t.id)} confirm="Remove this trip from your log? It stays in its history." className="mt-2"><button type="submit" className="text-xs text-red-700 underline">Remove trip</button></ActionForm>}
                    {t.history.length > 0 && (
                      <div className="mt-2 text-xs text-slate-600"><p className="font-semibold">Change history</p>
                        <ul>{t.history.map((h) => <li key={h.at}>{new Date(h.at).toLocaleString("en-US", { timeZone: "America/Chicago" })}: {Object.entries(h.changes as Record<string, { from: unknown; to: unknown }>).map(([k, v]) => `${k} ${String(v.from ?? "—")} → ${String(v.to ?? "—")}`).join("; ")}</li>)}</ul>
                      </div>
                    )}
                  </details>
                </li>
              ))}
            </ul>
          ) : <p className="text-sm text-slate-600">No trips in {monthLabel(r.month)}.</p>}
          <datalist id="smartdrive-platforms-edit">{PLATFORMS.map((p) => <option key={p} value={p} />)}</datalist>
        </section>
      )}

      {tab === "work" && (
        <section className={card} data-testid="mileage-work">
          <h2 className="font-serif text-lg font-bold text-navy-900">Work shifts</h2>
          <p className="mb-3 text-sm text-slate-600">Work hours are kept separate from deductible miles. Trips saved during a shift are tied to it automatically.</p>
          {r.openShift ? (
            <div className="space-y-2 rounded-xl bg-navy-950 p-4 text-white">
              <p>Shift running since {new Date(r.openShift.startedAt).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: "America/Chicago" })}{r.openShift.platform ? ` · ${r.openShift.platform}` : ""}{r.openShift.pause ? ` · ${r.openShift.pause.kind === "BREAK" ? "on break" : "waiting"}` : ""}</p>
              <div className="flex flex-wrap gap-2">
                {r.openShift.pause ? <ActionForm action={act(shiftAction.bind(null, r.client.id, "resume"))}><Button type="submit" disabled={readOnly}>Back to work</Button></ActionForm> : (
                  <>
                    <ActionForm action={act(shiftAction.bind(null, r.client.id, "break"))}><Button type="submit" variant="secondary" disabled={readOnly}>Start break</Button></ActionForm>
                    <ActionForm action={act(shiftAction.bind(null, r.client.id, "waiting"))}><Button type="submit" variant="secondary" disabled={readOnly}>Waiting</Button></ActionForm>
                  </>
                )}
                <ActionForm action={act(shiftAction.bind(null, r.client.id, "end"))}><Button type="submit" disabled={readOnly}>End shift</Button></ActionForm>
              </div>
            </div>
          ) : (
            <ActionForm action={act(shiftAction.bind(null, r.client.id, "start"))} className="flex flex-wrap items-end gap-2">
              <label className="text-sm font-semibold text-navy-900">Job or platform<input name="platform" list="smartdrive-platforms-shift" maxLength={60} className={`${field} mt-1`} /></label>
              {vehicles.length > 0 && <label className="text-sm font-semibold text-navy-900">Vehicle<select name="vehicleId" className={`${field} mt-1`} defaultValue=""><option value="">—</option>{vehicles.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}</select></label>}
              <Button type="submit" disabled={readOnly || notStarted}>Start shift</Button>
              <datalist id="smartdrive-platforms-shift">{PLATFORMS.map((p) => <option key={p} value={p} />)}</datalist>
            </ActionForm>
          )}
          <MonthPicker months={r.months} month={r.month} link={(m) => link("work", `&month=${m}`)} />
          <div className="grid gap-3 sm:grid-cols-4">
            <Stat label="Hours worked" value={hoursText(r.work.workedMinutes)} hint="breaks excluded" />
            <Stat label="Driving time" value={hoursText(r.work.drivingMinutes)} hint="trips tracked in shifts" />
            <Stat label="Waiting time" value={hoursText(r.work.waitingMinutes)} />
            <Stat label="Breaks" value={hoursText(r.work.breakMinutes)} />
          </div>
        </section>
      )}

      {tab === "vehicles" && (
        <div className="grid gap-5 lg:grid-cols-2">
          <section className={card} data-testid="mileage-vehicles">
            <h2 className="mb-2 font-serif text-lg font-bold text-navy-900">Vehicles</h2>
            <ul className="space-y-3">
              {r.vehicles.map((v) => (
                <li key={v.id} className="rounded-xl bg-ivory-50 p-3 text-sm">
                  <p className="font-semibold text-navy-900">{v.name}<span className="font-normal text-slate-600">{[v.year, v.make, v.model].filter(Boolean).length ? ` · ${[v.year, v.make, v.model].filter(Boolean).join(" ")}` : ""}</span></p>
                  <ActionForm action={act(odometerAction.bind(null, r.client.id, v.id, r.year))} className="mt-2 flex flex-wrap items-end gap-2">
                    <label className="text-xs font-semibold text-navy-900">Jan 1, {r.year}<input name="start" inputMode="numeric" defaultValue={v.odometer?.start ?? ""} className={`${field} mt-1 w-28`} /></label>
                    <label className="text-xs font-semibold text-navy-900">Dec 31, {r.year}<input name="end" inputMode="numeric" defaultValue={v.odometer?.end ?? ""} className={`${field} mt-1 w-28`} /></label>
                    <Button type="submit" variant="secondary" disabled={readOnly}>Save readings</Button>
                  </ActionForm>
                  {!readOnly && <ActionForm action={archiveVehicleAction.bind(null, r.client.id, v.id)} confirm="Remove this vehicle from your list? Its trips keep it."><button type="submit" className="mt-1 text-xs text-red-700 underline">Remove</button></ActionForm>}
                </li>
              ))}
            </ul>
            <ActionForm action={act(addVehicleAction.bind(null, r.client.id))} className="mt-3 grid gap-2 sm:grid-cols-4" resetOnSuccess>
              <input name="name" required placeholder="Name, e.g. Work SUV" className={field} />
              <input name="year" inputMode="numeric" placeholder="Year" className={field} />
              <input name="make" placeholder="Make" className={field} />
              <input name="model" placeholder="Model" className={field} />
              <Button type="submit" disabled={readOnly}>Add vehicle</Button>
            </ActionForm>
          </section>
          <section className={card} data-testid="mileage-places">
            <h2 className="mb-1 font-serif text-lg font-bold text-navy-900">Saved places</h2>
            <p className="mb-2 text-xs text-slate-600">Trips that start or end within about 500 feet of a saved place (with its location captured) are named for it automatically.</p>
            <ul className="space-y-1 text-sm">
              {r.places.map((p) => (
                <li key={p.id} className="flex items-center justify-between gap-2"><span><strong className="text-navy-900">{p.name}</strong> <span className="text-slate-600">· {PLACE_KINDS[p.kind as keyof typeof PLACE_KINDS] ?? p.kind}{p.address ? ` · ${p.address}` : ""}{p.position ? "" : " · no location captured"}</span></span>
                  {!readOnly && <ActionForm action={archivePlaceAction.bind(null, r.client.id, p.id)}><button type="submit" className="text-xs text-red-700 underline">Remove</button></ActionForm>}
                </li>
              ))}
            </ul>
            <ActionForm action={act(addPlaceAction.bind(null, r.client.id))} className="mt-3 space-y-2" resetOnSuccess>
              <div className="grid gap-2 sm:grid-cols-3">
                <input name="name" required placeholder="Name, e.g. Home" className={field} />
                <select name="kind" className={field} defaultValue="OTHER">{Object.entries(PLACE_KINDS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
                <input name="address" placeholder="Address (optional)" className={field} />
              </div>
              <CurrentPositionFields />
              <Button type="submit" disabled={readOnly}>Save place</Button>
            </ActionForm>
          </section>
        </div>
      )}

      {tab === "reports" && (
        <section className={card} data-testid="mileage-reports">
          <h2 className="font-serif text-lg font-bold text-navy-900">Monthly and annual reports</h2>
          <p className="mb-3 text-sm text-slate-600">Each report lists every trip with its classification, the business miles and estimated deduction at the IRS rate in force on each trip&apos;s date, and your work hours shown separately.</p>
          <ul className="space-y-2 text-sm">
            <li className="flex flex-wrap items-center gap-3"><strong className="w-40 text-navy-900">Year {r.year}</strong><a className="underline" href={`/api/client/mileage?account=${r.client.id}&period=${r.year}`} target="_blank" rel="noreferrer">PDF</a><a className="underline" href={`/api/client/mileage?account=${r.client.id}&period=${r.year}&format=csv`}>Spreadsheet (CSV)</a></li>
            {r.months.map((m) => (
              <li key={m} className="flex flex-wrap items-center gap-3"><span className="w-40 text-navy-900">{monthLabel(m)}</span><a className="underline" href={`/api/client/mileage?account=${r.client.id}&period=${m}`} target="_blank" rel="noreferrer">PDF</a><a className="underline" href={`/api/client/mileage?account=${r.client.id}&period=${m}&format=csv`}>Spreadsheet (CSV)</a></li>
            ))}
          </ul>
          <p className="mt-3 text-xs text-slate-500">{r.rates.length ? `IRS business rate: ${r.rates.map((x) => `${rateText(x.rateTenthCents)} from ${x.effectiveFrom}`).join("; ")}.` : "The IRS rate for 2027 hasn't been entered yet; the deduction appears once it is."} Commuting and personal miles are never deductible.</p>
        </section>
      )}

      {tab === "sharing" && (
        <section className={card} data-testid="mileage-sharing">
          <h2 className="font-serif text-lg font-bold text-navy-900">Sharing with our office</h2>
          <p className="mt-1 text-sm text-slate-700">{r.shareWithCoetha ? "You're sharing your business mileage with T. Turner & Associates for your bookkeeping and tax preparation. Our office sees yearly totals by classification and the estimated deduction, never your routes or saved places." : "Your mileage is private. If you share it, our office can include your business mileage in your bookkeeping and tax preparation. We see yearly totals, never your routes or saved places."}</p>
          <ActionForm action={act(shareAction.bind(null, r.client.id, !r.shareWithCoetha))} className="mt-3"><Button type="submit" variant={r.shareWithCoetha ? "secondary" : "primary"} disabled={readOnly} data-testid="share-toggle">{r.shareWithCoetha ? "Stop sharing" : "Share my business mileage"}</Button></ActionForm>
          <ActionForm action={act(remindersAction.bind(null, r.client.id))} className="mt-5 flex flex-wrap items-end gap-2">
            <label className="text-sm font-semibold text-navy-900">Reminders for unanswered trips
              <select name="reminders" defaultValue={r.reminders} className={`${field} mt-1`}><option value="OFF">Off</option><option value="DAILY">Daily</option><option value="WEEKLY">Weekly</option></select>
            </label>
            <Button type="submit" variant="secondary" disabled={readOnly}>Save</Button>
          </ActionForm>
          <p className="mt-2 text-xs text-slate-500">Reminders are emailed only when trips are waiting: daily after 6 PM, or weekly on Monday mornings.</p>
        </section>
      )}
    </div>
  );
}

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return <div className={card}><p className="text-xs uppercase text-slate-500">{label}</p><p className="font-serif text-2xl font-bold text-navy-900">{value}</p>{hint && <p className="text-xs text-slate-500">{hint}</p>}</div>;
}

function MonthPicker({ months, month, link }: { months: string[]; month: string; link: (m: string) => string }) {
  if (months.length < 2) return null;
  return <div className="my-3 flex flex-wrap gap-2 text-xs">{months.slice(0, 12).map((m) => <Link key={m} href={link(m)} className={m === month ? "font-bold text-navy-900" : "text-slate-600 underline"}>{monthLabel(m)}</Link>)}</div>;
}
