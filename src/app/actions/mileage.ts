"use server";
import { revalidatePath } from "next/cache";
import { run, str, type ActionState } from "@/lib/action";
import { requirePortalUser } from "@/lib/portal/session";
import { requireUser } from "@/lib/auth/session";

/** The client logs a trip (GPS, by hand or odometer). The service re-checks access and the add-on. */
export async function addTripAction(clientId: string, _prev: ActionState, fd: FormData): Promise<ActionState> {
  const user = await requirePortalUser();
  return run(async () => {
    const { addTrip } = await import("@/lib/services/mileage");
    const t = await addTrip(user.id, clientId, {
      date: str(fd, "date"), miles: str(fd, "miles"), odometerStart: str(fd, "odometerStart"), odometerEnd: str(fd, "odometerEnd"),
      purpose: str(fd, "purpose"), fromPlace: str(fd, "fromPlace"), toPlace: str(fd, "toPlace"), roundTrip: str(fd, "roundTrip"), method: str(fd, "method") || "MANUAL",
    });
    revalidatePath("/client/mileage");
    return `Saved: ${(t.milesTenths / 10).toFixed(1)} miles.`;
  });
}

export async function deleteTripAction(clientId: string, tripId: string, _prev: ActionState): Promise<ActionState> {
  const user = await requirePortalUser();
  return run(async () => {
    const { deleteTrip } = await import("@/lib/services/mileage");
    await deleteTrip(user.id, clientId, tripId);
    revalidatePath("/client/mileage");
    return "Trip removed.";
  });
}

/** Owner's Office: a year's IRS rate (Tabitha only, enforced in the service). */
export async function setMileageRateAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  const actor = await requireUser();
  return run(async () => {
    const { setMileageRate } = await import("@/lib/services/mileage");
    await setMileageRate(actor, Number(str(fd, "year")), str(fd, "rate"));
    revalidatePath("/owner/mileage");
    return "Rate saved.";
  });
}

/** Owner's Office: the paid add-on for one client (Tabitha only, enforced in the service). */
export async function setMileageAddOnAction(clientId: string, on: boolean, _prev: ActionState): Promise<ActionState> {
  const actor = await requireUser();
  return run(async () => {
    const { setMileageAddOn } = await import("@/lib/services/mileage");
    await setMileageAddOn(actor, clientId, on);
    revalidatePath("/owner/mileage");
    return on ? "Mileage Tracker turned on." : "Mileage Tracker turned off.";
  });
}
