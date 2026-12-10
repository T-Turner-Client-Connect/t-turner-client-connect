"use client";

import { useEffect, useRef, useState } from "react";
import { ActionForm } from "@/components/action-form";
import { Button } from "@/components/ui";
import { addFix, MILEAGE_START, mileageCsv, type Fix } from "@/lib/mileage";

type State = { error?: string; ok?: string; at?: number } | null;
type Action = (prev: State, fd: FormData) => Promise<State>;
const field = "w-full rounded-lg border border-ivory-200 px-3 py-2 text-sm focus:border-navy-700 focus:outline-none";

// The trip in progress lives only on this phone (miles so far, never sent anywhere until the client saves).
const KEY = "tcc-mileage-trip";
type Active = { startedAt: number; updatedAt: number; miles: number; last: Fix | null };
function load(): Active | null {
  try { const s = localStorage.getItem(KEY); return s ? (JSON.parse(s) as Active) : null; } catch { return null; }
}
function store(a: Active | null) {
  try { if (a) localStorage.setItem(KEY, JSON.stringify(a)); else localStorage.removeItem(KEY); } catch { /* private mode: the trip still runs while the page is open */ }
}
type WakeLock = { release: () => Promise<void> };

function TripDetails({ miles }: { miles?: string }) {
  return (
    <>
      <label className="block text-sm font-semibold text-navy-900">Business purpose
        <input name="purpose" required minLength={3} maxLength={200} className={`${field} mt-1`} placeholder="e.g. Client meeting, supply run, bank deposit" />
      </label>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="text-sm font-semibold text-navy-900">From
          <input name="fromPlace" maxLength={160} className={`${field} mt-1`} placeholder="e.g. Office" />
        </label>
        <label className="text-sm font-semibold text-navy-900">To
          <input name="toPlace" maxLength={160} className={`${field} mt-1`} placeholder="e.g. Customer site, Birmingham" />
        </label>
      </div>
      {miles !== undefined && <input type="hidden" name="method" value="GPS" />}
    </>
  );
}

/**
 * GPS Start/Stop. While a trip runs, the phone's location measures the drive (fixes that are
 * inaccurate, jitter or impossible jumps are ignored) and the screen is kept awake. Positions
 * stay on the phone: on Stop, only the miles are offered to save, with the purpose.
 */
export function GpsTracker({ action, today, disabled }: { action: Action; today: string; disabled?: boolean }) {
  const [active, setActive] = useState<Active | null>(null);
  const [done, setDone] = useState<number | null>(null);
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
        const r = addFix(cur.last, { lat: p.coords.latitude, lon: p.coords.longitude, accuracy: p.coords.accuracy, t: p.timestamp });
        const next = { ...cur, miles: cur.miles + r.added, last: r.last, updatedAt: p.timestamp };
        ref.current = next;
        setActive(next);
        store(next);
        setProblem(null);
      },
      (e) => setProblem(e.code === 1 ? "Location is off for this site. Allow location for this site in your phone's settings, or enter the trip by hand below." : "Waiting for a GPS signal… keep this page open."),
      { enableHighAccuracy: true, maximumAge: 5000, timeout: 30000 },
    );
    keepAwake();
  }
  function quiet() {
    if (watch.current != null) navigator.geolocation.clearWatch(watch.current);
    watch.current = null;
    wake.current?.release().catch(() => undefined);
    wake.current = null;
  }

  useEffect(() => {
    // A trip left running (page reloaded or reopened) picks up where it was.
    const a = load();
    if (a) queueMicrotask(() => { ref.current = a; setActive(a); listen(); });
    const onVisible = () => { if (document.visibilityState === "visible" && ref.current) keepAwake(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => { document.removeEventListener("visibilitychange", onVisible); quiet(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function start() {
    const now = Date.now();
    const a: Active = { startedAt: now, updatedAt: now, miles: 0, last: null };
    ref.current = a; setActive(a); store(a); setDone(null); setProblem(null);
    listen();
  }
  function stop() {
    quiet();
    const miles = ref.current?.miles ?? 0;
    ref.current = null; setActive(null); store(null);
    setDone(Math.round(miles * 10) / 10);
  }
  function discard() { quiet(); ref.current = null; setActive(null); store(null); setDone(null); }

  if (active) {
    const mins = Math.max(0, Math.round((active.updatedAt - active.startedAt) / 60000));
    return (
      <div className="rounded-2xl bg-navy-950 p-5 text-white" data-testid="gps-running">
        <p className="text-xs uppercase tracking-wide text-gold-300">Trip in progress · {mins} min</p>
        <p className="mt-1 font-serif text-4xl font-bold">{active.miles.toFixed(1)} <span className="text-lg font-normal">miles</span></p>
        <p className="mt-2 text-xs text-white/80">Keep this page open while you drive. The screen stays on; your locations stay on this phone.</p>
        {problem && <p className="mt-2 text-xs text-gold-200">{problem}</p>}
        <div className="mt-4 flex gap-2">
          <Button type="button" onClick={stop} data-testid="gps-stop">Stop trip</Button>
          <button type="button" onClick={discard} className="rounded-lg px-3 py-2 text-sm text-white/80 underline">Discard</button>
        </div>
      </div>
    );
  }
  if (done !== null) {
    return (
      <ActionForm action={action} className="space-y-3 rounded-2xl border border-gold-300 bg-ivory-50 p-4" resetOnSuccess idempotent>
        <p className="text-sm font-semibold text-navy-900">Trip finished. Check the miles, add the purpose, and save.</p>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="text-sm font-semibold text-navy-900">Date
            <input name="date" type="date" required defaultValue={today} min={MILEAGE_START} max={today} className={`${field} mt-1`} />
          </label>
          <label className="text-sm font-semibold text-navy-900">Miles
            <input name="miles" inputMode="decimal" required defaultValue={done.toFixed(1)} className={`${field} mt-1`} />
          </label>
        </div>
        <TripDetails miles={done.toFixed(1)} />
        <div className="flex gap-2">
          <Button type="submit" disabled={disabled}>Save trip</Button>
          <button type="button" onClick={() => setDone(null)} className="rounded-lg px-3 py-2 text-sm text-slate-600 underline">Done</button>
        </div>
      </ActionForm>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-3">
      <Button type="button" onClick={start} disabled={disabled} data-testid="gps-start">Start trip (GPS)</Button>
      <span className="text-xs text-slate-600">Tap Start when you leave and Stop when you arrive. Keep this page open on your phone while you drive.</span>
      {problem && <span className="w-full text-xs text-red-700">{problem}</span>}
    </div>
  );
}

/** A trip entered by hand (one they forgot to track): miles, or odometer readings. */
export function ManualTripForm({ action, today, disabled }: { action: Action; today: string; disabled?: boolean }) {
  const [odometer, setOdometer] = useState(false);
  return (
    <ActionForm action={action} className="space-y-3" resetOnSuccess idempotent>
      <input type="hidden" name="method" value={odometer ? "ODOMETER" : "MANUAL"} />
      <div className="grid gap-3 sm:grid-cols-3">
        <label className="text-sm font-semibold text-navy-900">Date
          <input name="date" type="date" required defaultValue={today >= MILEAGE_START ? today : MILEAGE_START} min={MILEAGE_START} max={today >= MILEAGE_START ? today : MILEAGE_START} className={`${field} mt-1`} />
        </label>
        {odometer ? (
          <>
            <label className="text-sm font-semibold text-navy-900">Odometer start
              <input name="odometerStart" inputMode="numeric" required className={`${field} mt-1`} />
            </label>
            <label className="text-sm font-semibold text-navy-900">Odometer end
              <input name="odometerEnd" inputMode="numeric" required className={`${field} mt-1`} />
            </label>
          </>
        ) : (
          <label className="text-sm font-semibold text-navy-900">Miles
            <input name="miles" inputMode="decimal" required className={`${field} mt-1`} placeholder="e.g. 12.4" />
          </label>
        )}
      </div>
      <div className="flex flex-wrap gap-4 text-sm text-navy-900">
        <label className="flex items-center gap-2"><input type="checkbox" checked={odometer} onChange={(e) => setOdometer(e.target.checked)} /> Use odometer readings</label>
        {!odometer && <label className="flex items-center gap-2"><input type="checkbox" name="roundTrip" /> Round trip (doubles the miles)</label>}
      </div>
      <TripDetails />
      <Button type="submit" disabled={disabled}>Add trip</Button>
    </ActionForm>
  );
}

/** Downloads the year's log as a spreadsheet (CSV) built from the trips on the page. */
export function MileageCsvButton({ rows, name, year }: { rows: Parameters<typeof mileageCsv>[0]; name: string; year: number }) {
  function download() {
    const blob = new Blob([mileageCsv([...rows].sort((a, b) => a.date.localeCompare(b.date)))], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `Mileage log ${year} - ${name.replace(/[^\p{L}\p{N} ._-]/gu, "")}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }
  return <button type="button" onClick={download} disabled={!rows.length} className="rounded-lg border border-navy-900 px-3 py-1.5 text-sm font-semibold text-navy-900 hover:bg-ivory-50 disabled:opacity-50" data-testid="mileage-csv">Download {year} log</button>;
}
