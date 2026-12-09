"use server";
import { revalidatePath } from "next/cache";
import { run, str, type ActionState } from "@/lib/action";
import { requirePortalUser } from "@/lib/portal/session";
import { ValidationError } from "@/lib/services/clients";
import { submitHoursByPortal } from "@/lib/services/payroll-taxes";

/** A business's own hours for one open pay cycle. The service re-checks access to this client and cycle. */
export async function submitPortalHoursAction(clientId: string, cycleId: string, _prev: ActionState, fd: FormData): Promise<ActionState> {
  const user = await requirePortalUser();
  return run(async () => {
    let raw: unknown;
    try {
      raw = JSON.parse(str(fd, "hours") || "{}");
    } catch {
      throw new ValidationError("The hours form couldn't be read. Reload the page and try again.");
    }
    await submitHoursByPortal(user.id, clientId, cycleId, raw);
    revalidatePath("/client/payroll");
    return "Thank you — your hours were sent to the office.";
  });
}

/** A payroll change request for this business (the office is emailed; the change is made at ADP). */
export async function submitPayrollChangeAction(clientId: string, _prev: ActionState, fd: FormData): Promise<ActionState> {
  const user = await requirePortalUser();
  return run(async () => {
    const { submitPayrollChange } = await import("@/lib/services/payroll-change-requests");
    await submitPayrollChange(user.id, clientId, { kind: str(fd, "kind"), employeeName: str(fd, "employeeName"), effectiveDate: str(fd, "effectiveDate"), details: str(fd, "details") });
    revalidatePath("/client/payroll");
    return "Thank you. Your request was sent to our payroll team, and you can follow it here.";
  });
}
