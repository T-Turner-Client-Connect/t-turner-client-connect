"use server";
import { revalidatePath } from "next/cache";
import { run, str, type ActionState } from "@/lib/action";
import { requirePortalUser } from "@/lib/portal/session";
import { requireUser } from "@/lib/auth/session";
import { ValidationError } from "@/lib/services/clients";

/**
 * SmartDrive (Mileage Tracker) actions. Portal actions require a real portal session (a staff
 * View as Client preview gets the preview stand-ins instead); every service re-checks access to
 * this account. Owner actions are Tabitha's alone (checked in the service).
 */

const done = (msg: string) => { revalidatePath("/client/mileage"); return msg; };
const svc = () => import("@/lib/services/mileage");

function json<T>(fd: FormData, key: string): T | null {
  const raw = str(fd, key);
  if (!raw) return null;
  try { return JSON.parse(raw) as T; } catch { throw new ValidationError("The trip couldn't be read. Please try again."); }
}

/** A trip, from the tracker (GPS with the page open) or entered by hand. Saved first; classification may come later. */
export async function saveTripAction(clientId: string, _prev: ActionState, fd: FormData): Promise<ActionState> {
  const user = await requirePortalUser();
  return run(async () => {
    const { saveTrip } = await svc();
    const t = await saveTrip(user.id, clientId, {
      date: str(fd, "date"), miles: str(fd, "miles"), odometerStart: str(fd, "odometerStart"), odometerEnd: str(fd, "odometerEnd"), roundTrip: str(fd, "roundTrip"),
      method: str(fd, "method"), classification: str(fd, "classification") || "UNCLASSIFIED", purpose: str(fd, "purpose"), platform: str(fd, "platform"),
      fromPlace: str(fd, "fromPlace"), toPlace: str(fd, "toPlace"), vehicleId: str(fd, "vehicleId"),
    }, json(fd, "gps"));
    return done(t.classification === "UNCLASSIFIED" ? `Trip saved (${(t.milesTenths / 10).toFixed(1)} mi). It's in your Unclassified Trips inbox until you answer.` : `Trip saved: ${(t.milesTenths / 10).toFixed(1)} mi.`);
  });
}

export async function updateTripAction(clientId: string, tripId: string, _prev: ActionState, fd: FormData): Promise<ActionState> {
  const user = await requirePortalUser();
  return run(async () => {
    const patch: Record<string, string> = {};
    for (const k of ["classification", "purpose", "platform", "fromPlace", "toPlace", "vehicleId", "date", "miles"]) if (fd.has(k)) patch[k] = str(fd, k);
    await (await svc()).updateTrip(user.id, clientId, tripId, patch);
    return done("Trip updated. The change is kept in its history.");
  });
}

/** The inbox: classify the ticked trips together. */
export async function classifyTripsAction(clientId: string, _prev: ActionState, fd: FormData): Promise<ActionState> {
  const user = await requirePortalUser();
  return run(async () => {
    const ids = fd.getAll("trip").map(String);
    const n = await (await svc()).classifyTrips(user.id, clientId, ids, str(fd, "classification"), { purpose: str(fd, "purpose"), platform: str(fd, "platform") });
    return done(`${n} trip${n === 1 ? "" : "s"} classified.`);
  });
}

export async function deleteTripAction(clientId: string, tripId: string, _prev: ActionState): Promise<ActionState> {
  const user = await requirePortalUser();
  return run(async () => { await (await svc()).deleteTrip(user.id, clientId, tripId); return done("Trip removed from your log (kept in its history)."); });
}

export async function shiftAction(clientId: string, op: "start" | "end" | "break" | "waiting" | "resume", _prev: ActionState, fd: FormData): Promise<ActionState> {
  const user = await requirePortalUser();
  return run(async () => {
    const s = await svc();
    if (op === "start") { await s.startShift(user.id, clientId, { platform: str(fd, "platform"), vehicleId: str(fd, "vehicleId") }); return done("Shift started."); }
    if (op === "end") { await s.endShift(user.id, clientId); return done("Shift ended."); }
    if (op === "resume") { await s.endPause(user.id, clientId); return done("Back to work."); }
    await s.startPause(user.id, clientId, op === "break" ? "BREAK" : "WAITING");
    return done(op === "break" ? "Break started." : "Waiting time started.");
  });
}

export async function addVehicleAction(clientId: string, _prev: ActionState, fd: FormData): Promise<ActionState> {
  const user = await requirePortalUser();
  return run(async () => { await (await svc()).addVehicle(user.id, clientId, { name: str(fd, "name"), year: str(fd, "year"), make: str(fd, "make"), model: str(fd, "model") }); return done("Vehicle added."); });
}

export async function archiveVehicleAction(clientId: string, vehicleId: string, _prev: ActionState): Promise<ActionState> {
  const user = await requirePortalUser();
  return run(async () => { await (await svc()).archiveVehicle(user.id, clientId, vehicleId); return done("Vehicle removed from your list (its trips keep it)."); });
}

export async function odometerAction(clientId: string, vehicleId: string, year: number, _prev: ActionState, fd: FormData): Promise<ActionState> {
  const user = await requirePortalUser();
  return run(async () => { await (await svc()).setOdometer(user.id, clientId, vehicleId, year, str(fd, "start"), str(fd, "end")); return done("Odometer readings saved."); });
}

export async function addPlaceAction(clientId: string, _prev: ActionState, fd: FormData): Promise<ActionState> {
  const user = await requirePortalUser();
  return run(async () => { const p = await (await svc()).addPlace(user.id, clientId, { name: str(fd, "name"), kind: str(fd, "kind"), address: str(fd, "address"), lat: str(fd, "lat"), lon: str(fd, "lon") }); return done(`Saved ${p.name}.`); });
}

export async function archivePlaceAction(clientId: string, placeId: string, _prev: ActionState): Promise<ActionState> {
  const user = await requirePortalUser();
  return run(async () => { await (await svc()).archivePlace(user.id, clientId, placeId); return done("Place removed."); });
}

export async function shareAction(clientId: string, on: boolean, _prev: ActionState): Promise<ActionState> {
  const user = await requirePortalUser();
  return run(async () => { await (await svc()).setShareWithCoetha(user.id, clientId, on); return done(on ? "Your business mileage is shared with our office for bookkeeping and tax preparation." : "Sharing stopped. Our office no longer sees your mileage."); });
}

export async function remindersAction(clientId: string, _prev: ActionState, fd: FormData): Promise<ActionState> {
  const user = await requirePortalUser();
  return run(async () => { await (await svc()).setReminders(user.id, clientId, str(fd, "reminders")); return done("Reminder setting saved."); });
}

// --- Owner's Office ---

export async function setMileageRateAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  const actor = await requireUser();
  return run(async () => { await (await svc()).setMileageRate(actor, str(fd, "effectiveFrom"), str(fd, "rate")); revalidatePath("/owner/mileage"); return "Rate saved."; });
}

export async function setMileageEnabledAction(clientId: string, on: boolean, _prev: ActionState): Promise<ActionState> {
  const actor = await requireUser();
  return run(async () => { await (await svc()).setMileageEnabled(actor, clientId, on); revalidatePath("/owner/mileage"); return on ? "Mileage Tracker turned on for this client." : "Mileage Tracker turned off for this client."; });
}
