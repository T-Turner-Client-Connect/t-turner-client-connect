"use server";

import { revalidatePath } from "next/cache";
import { requireUser } from "@/lib/auth/session";
import { run, type ActionState } from "@/lib/action";
import { continueTaxDocumentAudit, releaseNameOnlyVerified, releaseSelfIdHolds, restoreAuditHidden, startTaxDocumentAudit } from "@/lib/services/tax-document-audit";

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
    return `Restored ${r.restored} document${r.restored === 1 ? "" : "s"} to the portal. ${r.held} are held for your decision, ${r.moved} were moved to another client, ${r.notClean} haven't passed the virus scan, and ${r.staffOnlyBefore} were already staff-only before the audit. See the breakdown below.`;
  });
}

export async function releaseSelfIdHoldsAction(_prev: ActionState): Promise<ActionState> {
  const actor = await requireUser();
  return run(async () => {
    const r = await releaseSelfIdHolds(actor);
    revalidatePath("/owner/tax-document-audit");
    return `Released ${r.released} document${r.released === 1 ? "" : "s"} back to their client's portal. ${r.kept} stay held: checked again, they now show another client's details.`;
  });
}

/** Review page: release the chosen documents to their client's portal, or move them to another client and release them there. */
export async function releaseReviewedTaxDocsAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  const actor = await requireUser();
  return run(async () => {
    const { releaseTaxDocumentsAfterReview } = await import("@/lib/services/tax-document-audit");
    const scopeAll = fd.get("scope") === "all";
    const ids = (scopeAll ? fd.getAll("all") : fd.getAll("ids")).map(String);
    // The client picker sends "Name — id"; a per-document button sends the id alone.
    const moveTo = fd.get("intent") === "move" ? String(fd.get("moveTo") ?? "").split(" — ").at(-1)!.trim() : null;
    if (fd.get("intent") === "move" && !moveTo) throw new (await import("@/lib/services/clients")).ValidationError("Choose the client to move them to.");
    const r = await releaseTaxDocumentsAfterReview(actor, ids, { moveTo });
    revalidatePath("/owner/tax-document-audit");
    revalidatePath("/owner/tax-document-audit/review");
    const parts = [`Released ${r.released} document${r.released === 1 ? "" : "s"} to the portal${r.moved ? ` (${r.moved} moved to the right client first)` : ""}.`];
    if (r.duplicates) parts.push(`${r.duplicates} already existed at that client, so the misfiled cop${r.duplicates === 1 ? "y was" : "ies were"} removed (restorable from Recently deleted for 30 days).`);
    if (r.skipped.length) parts.push(`Not released: ${r.skipped.join("; ")}.`);
    return parts.join(" ");
  });
}

/** Tabitha's "Release all": every hidden 2022–2025 tax document to the portal of the client it's filed under (see releaseAllHiddenTaxDocuments). */
export async function releaseAllHiddenTaxDocsAction(_prev: ActionState): Promise<ActionState> {
  const actor = await requireUser();
  return run(async () => {
    const { releaseAllHiddenTaxDocuments } = await import("@/lib/services/tax-document-audit");
    const r = await releaseAllHiddenTaxDocuments(actor, { budgetMs: 20_000 });
    revalidatePath("/owner/tax-document-audit");
    revalidatePath("/owner/tax-document-audit/review");
    const parts = [`Released ${r.released} document${r.released === 1 ? "" : "s"} to the portal of the client each is filed under.`];
    if (r.remaining) parts.push(`${r.remaining} still to release: press Release all again.`);
    if (r.skipped.length) parts.push(`Not released: ${r.skipped.join("; ")}.`);
    return parts.join(" ");
  });
}
