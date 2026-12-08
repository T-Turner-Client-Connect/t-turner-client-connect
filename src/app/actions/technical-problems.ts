"use server";

import { revalidatePath } from "next/cache";
import { requireUser } from "@/lib/auth/session";
import { run, type ActionState } from "@/lib/action";
import { resolveTechnicalProblem } from "@/lib/services/technical-reports";

export async function resolveTechnicalProblemAction(id: string, _prev: ActionState, fd: FormData): Promise<ActionState> {
  const actor = await requireUser();
  return run(async () => {
    await resolveTechnicalProblem(actor, id, String(fd.get("note") ?? ""));
    revalidatePath("/owner/technical-problems");
    return "Marked resolved.";
  });
}
