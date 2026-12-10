"use client";

import { useEffect, useRef, useState } from "react";
import { ActionForm } from "@/components/action-form";
import { Button } from "@/components/ui";
import { addFix, haversineMiles, MILEAGE_START, PLATFORMS, tripQuestion, type Fix, type Pt } from "@/lib/mileage";

type State = { error?: string; ok?: string; at?: number } | null;
type Action = (prev: State, fd: FormData) => Promise<State>;
type Vehicle = { id: string; name: string };
const field = "w-full rounded-lg border border-ivory-200 px-3 py-2 text-sm focus:border-navy-700 focus:outline-none";

// The trip in progress lives only on this phone until the client saves it.
const KEY = "tcc-smartdrive-trip";
type Active = { startedAt: number; updatedAt: number; miles: number; last: Fix | null; start: Pt | null; route: Pt[]; jumps: number; gapMinutes: number; resumed?: boolean };
// Only the trip's clock and miles are kept on the phone (to resume after a reload). Positions and the
// route stay in memory and are sent encrypted when the trip is saved; they are never stored on the device.
type Kept = Pick<Active, "startedAt" | "updatedAt" | "miles" | "jumps" | "gapMinutes">;
function load(): Active | null {
  try {
    const s = localStorage.getItem(KEY);
    if (!s) return null;
    const k = JSON.parse(s) as Kept;
    if (!Number.isFinite(k.startedAt) || !Number.isFinite(k.miles)) return null;
    const away = Math.round((Date.now() - (k.updatedAt || k.startedAt)) / 60000);
    return { startedAt: k.startedAt, updatedAt: k.updatedAt, miles: k.miles, jumps: k.jumps || 0, gapMinutes: Math.max(k.gapMinutes || 0, away), last: null, start: null, route: [], resumed: true };
  } catch { return null; }
}
function store(a: Active | null) {
  try {
    if (a) { const k: Kept = { startedAt: a.startedAt, updatedAt: a.updatedAt, miles: a.miles, jumps: a.jumps, gapMinutes: a.gapMinutes }; localStorage.setItem(KEY, JSON.stringify(k)); }
    else localStorage.removeItem(KEY);
  } catch { /* private mode: the trip still runs while the page is open */ }
}
type WakeLock = { release: () => Promise<void> };

/** Business / Personal / Commute / Decide Later, with the purpose asked only for Business. */
export function ClassifyFields({ vehicles, defaultClass = "UNCLASSIFIED" }: { vehicles: Vehicle[]; defaultClass?: string }) {
  const [cls, setCls] = useState(defaultClass);
  const opts: [string, string][] = [["BUSINESS", "Business"], ["PERSONAL", "Personal"], ["COMMUTE", "Commute"], ["UNCLASSIFIED", "Decide later"]];
  return (
    <div className="space-y-3">
      <input type="hidden" name="classification" value={cls} />
      <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Was this a business trip or personal?">
        {opts.map(([k, label]) => (
          <button key={k} type="button" role="radio" aria-checked={cls === k} onClick={() => setCls(k)} className={`rounded-full px-4 py-2 text-sm font-semibold ring-1 ${cls === k ? "bg-navy-900 text-white ring-navy-900" : "bg-white text-navy-900 ring-ivory-300"}`} data-testid={`class-${k}`}>{label}</button>
        ))}
      </div>
      {cls === "BUSINESS" && (
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="text-sm font-semibold text-navy-900">Business purpose
            <input name="purpose" required minLength={3} maxLength={200} className={`${field} mt-1`} placeholder="e.g. Client meeting, delivery shift, job site" />
          </label>
          <label className="text-sm font-semibold text-navy-900">Job or platform
            <input name="platform" list="smartdrive-platforms" maxLength={60} className={`${field} mt-1`} placeholder="e.g. DoorDash, Uber, your business" />
          </label>
        </div>
      )}
      <datalist id="smartdrive-platforms">{PLATFORMS.map((p) => <option key={p} value={p} />)}</datalist>
      {vehicles.length > 0 && (
        <label className="block text-sm font-semibold text-navy-900">Vehicle
          <select name="vehicleId" className={`${field} mt-1`} defaultValue=""><option value="">—</option>{vehicles.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}</select>
        </label>
      )}
    </div>
  );
}

/**
 * Start / Stop with the page open (Phase 1). While a trip runs, the phone's location measures the
 * drive; inaccurate fixes, jitter and impossible jumps are ignored and counted; long silences are
 * noted. On Stop the trip is offered to save with the SmartDrive question; "Decide later" saves it
 * to the Unclassified Trips inbox.
 */
export function GpsTracker({ action, today, vehicles, disabled }: { action: Action; today: string; vehicles: Vehicle[]; disabled?: boolean }) {
  const [active, setActive] = useState<Active | null>(null);
  const [done, setDone] = useState<(Active & { end: Pt | null; endedAt: number }) | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const ref = useRef<Active | null>(null);
  const watch = useRef<number | null>(null);
  const wake = useRef<WakeLock | null>(null);

  function keepAwake() {
    const nav = navigator as Navigator & { wakeLock?: { request: (t: "screen") => Promise<WakeLock> } };
    nav.wakeLock?.request("screen").then((l) => { wake.current = l; }).catch(() => undefined);
  }
  function listen() {
    if (!("geolocation" in navigator)) { setProblem("This browser can't share your location. Enter the trip by hand below."); return; }
    watch.current = navigator.geolocation.watchPosition(
      (p) => {
        const cur = ref.current;
        if (!cur) return;
        const fix: Fix = { lat: p.coords.latitude, lon: p.coords.longitude, accuracy: p.coords.accuracy, t: p.timestamp };
        const gap = cur.last ? Math.round((fix.t - cur.last.t) / 60000) : 0;
        const r = addFix(cur.last, fix);
        const start = cur.start ?? (!cur.resumed && fix.accuracy <= 50 ? { lat: fix.lat, lon: fix.lon } : null);
        const lastPt = cur.route[cur.route.length - 1];
        const route = r.last && r.added > 0 && (!lastPt || haversineMiles(lastPt, r.last) >= 0.05) && cur.route.length < 4000 ? [...cur.route, { lat: r.last.lat, lon: r.last.lon }] : cur.route;
        const next: Active = { ...cur, miles: cur.miles + r.added, last: r.last, updatedAt: p.timestamp, start, route: start && !route.length ? [start] : route, jumps: cur.jumps + (r.jump ? 1 : 0), gapMinutes: Math.max(cur.gapMinutes, gap) };
        ref.current = next; setActive(next); store(next); setProblem(null);
      },
      (e) => setProblem(e.code === 1 ? "Location is off for this site. Allow location for this site in your phone's settings, or enter the trip by hand below." : "Waiting for a GPS signal… keep this page open."),
      { enableHighAccuracy: true, maximumAge: 5000, timeout: 30000 },
    );
    keepAwake();
  }
  function quiet() {
    if (watch.current != null) navigator.geolocation.clearWatch(watch.current);
    watch.current = null; wake.current?.release().catch(() => undefined); wake.current = null;
  }
  useEffect(() => {
    const a = load();
    if (a) queueMicrotask(() => { ref.current = a; setActive(a); listen(); });
    const onVisible = () => { if (document.visibilityState === "visible" && ref.current) keepAwake(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => { document.removeEventListener("visibilitychange", onVisible); quiet(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function start() {
    const now = Date.now();
    const a: Active = { startedAt: now, updatedAt: now, miles: 0, last: null, start: null, route: [], jumps: 0, gapMinutes: 0 };
    ref.current = a; setActive(a); store(a); setDone(null); setProblem(null); listen();
  }
  function stop() {
    quiet();
    const a = ref.current;
    ref.current = null; setActive(null); store(null);
    if (a) setDone({ ...a, miles: Math.round(a.miles * 10) / 10, end: a.last ? { lat: a.last.lat, lon: a.last.lon } : null, endedAt: Date.now() });
  }
  function discard() { quiet(); ref.current = null; setActive(null); store(null); setDone(null); }

  if (active) {
    const mins = Math.max(0, Math.round((active.updatedAt - active.startedAt) / 60000));
    return (
      <div className="rounded-2xl bg-navy-950 p-5 text-white" data-testid="gps-running">
        <p className="text-xs uppercase tracking-wide text-gold-300">Trip in progress · {mins} min</p>
        <p className="mt-1 font-serif text-4xl font-bold">{active.miles.toFixed(1)} <span className="text-lg font-normal">miles</span></p>
        <p className="mt-2 text-xs text-white/80">Keep this page open while you drive; the screen stays on. Drives aren&apos;t recorded if the page is closed or the phone locks.</p>
        {problem && <p className="mt-2 text-xs text-gold-200">{problem}</p>}
        <div className="mt-4 flex gap-2">
          <Button type="button" onClick={stop} data-testid="gps-stop">Stop trip</Button>
          <button type="button" onClick={discard} className="rounded-lg px-3 py-2 text-sm text-white/80 underline">Discard</button>
        </div>
      </div>
    );
  }
  if (done) {
    const gps = JSON.stringify({ start: done.start, end: done.end, route: done.route, startedAt: new Date(done.startedAt).toISOString(), endedAt: new Date(done.endedAt).toISOString(), jumps: done.jumps, gapMinutes: done.gapMinutes });
    return (
      <ActionForm action={action} className="space-y-3 rounded-2xl border border-gold-300 bg-ivory-50 p-4" resetOnSuccess idempotent>
        <p className="font-serif text-lg font-bold text-navy-900" data-testid="smartdrive-question">{tripQuestion({ fromPlace: null, toPlace: null, milesTenths: Math.round(done.miles * 10) })}</p>
        <p className="text-xs text-slate-600">Saved places you&apos;ve set up are recognized automatically; otherwise add where you went.</p>
        <input type="hidden" name="gps" value={gps} />
        <div className="grid gap-3 sm:grid-cols-3">
          <label className="text-sm font-semibold text-navy-900">Date<input name="date" type="date" required defaultValue={today} min={MILEAGE_START} max={today} className={`${field} mt-1`} /></label>
          <label className="text-sm font-semibold text-navy-900">Miles<input name="miles" inputMode="decimal" required defaultValue={done.miles.toFixed(1)} className={`${field} mt-1`} /></label>
          <span />
          <label className="text-sm font-semibold text-navy-900">From<input name="fromPlace" maxLength={160} className={`${field} mt-1`} placeholder="Leave blank if it's a saved place" /></label>
          <label className="text-sm font-semibold text-navy-900">To<input name="toPlace" maxLength={160} className={`${field} mt-1`} placeholder="Leave blank if it's a saved place" /></label>
        </div>
        <ClassifyFields vehicles={vehicles} />
        <div className="flex gap-2">
          <Button type="submit" disabled={disabled}>Save trip</Button>
          <button type="button" onClick={() => setDone(null)} className="rounded-lg px-3 py-2 text-sm text-slate-600 underline">Close</button>
        </div>
      </ActionForm>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-3">
      <Button type="button" onClick={start} disabled={disabled} data-testid="gps-start">Start trip</Button>
      <span className="text-xs text-slate-600">Tap Start when you leave and Stop when you arrive, with this page open.</span>
      {problem && <span className="w-full text-xs text-red-700">{problem}</span>}
    </div>
  );
}

/** A trip entered by hand (one they forgot to track): miles or odometer readings. */
export function ManualTripForm({ action, today, vehicles, disabled }: { action: Action; today: string; vehicles: Vehicle[]; disabled?: boolean }) {
  const [odometer, setOdometer] = useState(false);
  const max = today >= MILEAGE_START ? today : MILEAGE_START;
  return (
    <ActionForm action={action} className="space-y-3" resetOnSuccess idempotent>
      <input type="hidden" name="method" value={odometer ? "ODOMETER" : "MANUAL"} />
      <div className="grid gap-3 sm:grid-cols-3">
        <label className="text-sm font-semibold text-navy-900">Date<input name="date" type="date" required defaultValue={max} min={MILEAGE_START} max={max} className={`${field} mt-1`} /></label>
        {odometer ? (
          <>
            <label className="text-sm font-semibold text-navy-900">Odometer start<input name="odometerStart" inputMode="numeric" required className={`${field} mt-1`} /></label>
            <label className="text-sm font-semibold text-navy-900">Odometer end<input name="odometerEnd" inputMode="numeric" required className={`${field} mt-1`} /></label>
          </>
        ) : (
          <label className="text-sm font-semibold text-navy-900">Miles<input name="miles" inputMode="decimal" required className={`${field} mt-1`} placeholder="e.g. 12.4" /></label>
        )}
        <label className="text-sm font-semibold text-navy-900">From<input name="fromPlace" maxLength={160} className={`${field} mt-1`} placeholder="e.g. Office" /></label>
        <label className="text-sm font-semibold text-navy-900">To<input name="toPlace" maxLength={160} className={`${field} mt-1`} placeholder="e.g. Customer site" /></label>
      </div>
      <div className="flex flex-wrap gap-4 text-sm text-navy-900">
        <label className="flex items-center gap-2"><input type="checkbox" checked={odometer} onChange={(e) => setOdometer(e.target.checked)} /> Use odometer readings</label>
        {!odometer && <label className="flex items-center gap-2"><input type="checkbox" name="roundTrip" /> Round trip (doubles the miles)</label>}
      </div>
      <ClassifyFields vehicles={vehicles} />
      <Button type="submit" disabled={disabled}>Add trip</Button>
    </ActionForm>
  );
}

/** "Use my current location" for a saved place (so trips that start or end there are recognized). */
export function CurrentPositionFields() {
  const [pos, setPos] = useState<{ lat: string; lon: string } | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <input type="hidden" name="lat" value={pos?.lat ?? ""} />
      <input type="hidden" name="lon" value={pos?.lon ?? ""} />
      <button type="button" className="rounded-lg border border-navy-900 px-3 py-1.5 font-semibold text-navy-900" onClick={() => {
        if (!("geolocation" in navigator)) { setMsg("This browser can't share your location."); return; }
        navigator.geolocation.getCurrentPosition((p) => { setPos({ lat: String(p.coords.latitude), lon: String(p.coords.longitude) }); setMsg("Location captured for this place."); }, () => setMsg("Location is off for this site."), { enableHighAccuracy: true, timeout: 20000 });
      }}>Use my current location</button>
      {msg && <span className="text-slate-600">{msg}</span>}
    </div>
  );
}

/** Ticks every trip in the inbox for a batch answer. */
export function SelectAll({ formId }: { formId: string }) {
  return <label className="flex items-center gap-2 text-xs font-semibold text-navy-900"><input type="checkbox" onChange={(e) => document.querySelectorAll<HTMLInputElement>(`#${formId} input[name="trip"]`).forEach((c) => { c.checked = e.target.checked; })} /> Select all</label>;
}
