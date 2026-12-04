"use server";

import { revalidatePath } from "next/cache";
import { requireUser } from "@/lib/auth/session";
import { run, type ActionState } from "@/lib/action";
import { continueTaxDocumentAudit, releaseNameOnlyVerified, restoreAuditHidden, startTaxDocumentAudit } from "@/lib/services/tax-document-audit";

export async function startTaxAuditAction(_prev: ActionState): Promise<ActionState> {
  const actor = await requireUser();
  return run(async () => {
    await startTaxDocumentAudit(actor);
    // The first part runs now; the rest continues every 15 minutes on its own.
    await continueTaxDocumentAudit(actor, { budgetMs: 15_000 });
    const { kickTaxAuditWorker } = await import("@/lib/services/tax-document-audit");
    await kickTaxAuditWorker();
    revalidatePath("/owner/tax-document-audit");
    return "The audit has started. It continues on its own; refresh this page to see progress.";
  });
}

export async function releaseNameOnlyAction(_prev: ActionState): Promise<ActionState> {
  const actor = await requireUser();
  return run(async () => {
    const n = await releaseNameOnlyVerified(actor);
    revalidatePath("/owner/tax-document-audit");
    return `${n} document${n === 1 ? "" : "s"} released to their clients' portals.`;
  });
}

export async function restoreAuditHiddenAction(_prev: ActionState): Promise<ActionState> {
  const actor = await requireUser();
  return run(async () => {
    const r = await restoreAuditHidden(actor);
    revalidatePath("/owner/tax-document-audit");
    return `Restored ${r.restored} document${r.restored === 1 ? "" : "s"} to the portal. Still hidden: ${r.heldId} held for another client's SSN/EIN, ${r.heldName} held for another client's name only, ${r.heldOther} held for another reason, ${r.moved} moved to another client, ${r.notClean} not scanned clean, and ${r.staffOnlyBefore} that were already staff-only before the audit. See the breakdown below.`;
  });
}
