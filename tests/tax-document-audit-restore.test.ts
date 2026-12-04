import { beforeEach, describe, expect, it } from "vitest";
import { makeUser, prisma, resetDb } from "./db";
import { Prisma } from "@prisma/client";
import { PDFDocument } from "pdf-lib";
import { createClient } from "@/lib/services/clients";
import { staffUploadDocument } from "@/lib/services/documents";
import { hiddenBreakdown, holdRule, restoreAuditHidden } from "@/lib/services/tax-document-audit";

// Fictional people and returns only.
beforeEach(async () => { await resetDb(); });

async function world() {
  const tabitha = await makeUser("ADMIN", "Tabitha");
  await prisma.ownerAccess.create({ data: { userId: tabitha.id, isPrimary: true } });
  const staff = await makeUser("STAFF", "Staffer");
  const ann = await createClient(tabitha, { firstName: "Annika", lastName: "Gorvale", clientType: "INDIVIDUAL", status: "ACTIVE" } as never);
  const run = await prisma.taxDocumentAuditRun.create({ data: { fromYear: 2022, toYear: 2025, startedById: tabitha.id, finishedAt: new Date() } });
  const doc = async (title: string, extra: Prisma.DocumentUncheckedUpdateInput = {}) => {
    const p = await PDFDocument.create(); p.setTitle(title); p.addPage();
    const d = await staffUploadDocument(tabitha as never, { clientId: ann.id, category: "TAXES", title, year: 2023, visibility: "STAFF_ONLY", bytes: await p.save(), originalName: "r.pdf", notify: false });
    // As the audit left it: hidden from the portal, waiting for review.
    await prisma.document.update({ where: { id: d.id }, data: { visibility: "STAFF_ONLY", scanStatus: "CLEAN", needsReview: true, ...extra } });
    return d;
  };
  const item = (documentId: string, outcome: string, action: string | null, visibilityBefore: string | null = "PUBLISHED") =>
    prisma.taxDocumentAuditItem.create({ data: { runId: run.id, documentId, clientId: ann.id, outcome, action, visibilityBefore, year: 2023 } });
  return { tabitha, staff, ann, run, doc, item };
}

describe("restoring what the audit hid", () => {
  it("puts unverified documents back as they were; anything moved, held or showing another client stays hidden", async () => {
    const w = await world();
    const unreadable = await w.doc("2023 return (scan)");
    await w.item(unreadable.id, "HIDDEN_UNVERIFIED", "Hidden from the client's portal");
    const nameOnly = await w.doc("2023 W-2");
    await w.item(nameOnly.id, "VERIFIED_NAME", "Hidden from the client's portal");
    const wasStaffOnly = await w.doc("2023 workpapers");
    await w.item(wasStaffOnly.id, "HIDDEN_UNVERIFIED", "Hidden from the client's portal", "STAFF_ONLY");
    const held = await w.doc("2023 return (another SSN)", { ownershipHold: { reason: "The SSN printed on it belongs to another client (fictional).", visibilityBefore: "PUBLISHED" } });
    const heldName = await w.doc("2023 return (another name)", { ownershipHold: { reason: "Fictional Person is named on this tax document and the client it is filed under isn't; no identifier on file proves whose it is.", visibilityBefore: "PUBLISHED" } });
    await w.item(heldName.id, "HELD", "Hidden; listed for your decision");
    // Held in an earlier run, then cleared and found to be the client's in the latest run: restorable.
    const cleared = await w.doc("2024 return (cleared)", { year: 2024 });
    await w.item(cleared.id, "HELD", "Hidden; listed for your decision");
    await w.item(held.id, "HELD", "Held for ownership review");
    const moved = await w.doc("2023 return (moved)");
    await prisma.taxDocumentAuditItem.create({ data: { runId: w.run.id, documentId: moved.id, clientId: "elsewhere", outcome: "MOVED", action: "Moved to Annika (staff-only until reviewed)", movedToClientId: w.ann.id, visibilityBefore: "PUBLISHED", year: 2023 } });
    const infected = await w.doc("2023 1099", { scanStatus: "INFECTED" });
    await w.item(infected.id, "HIDDEN_UNVERIFIED", "Hidden from the client's portal");
    const deleted = await w.doc("2023 duplicate", { deletedAt: new Date() });
    await w.item(deleted.id, "HIDDEN_UNVERIFIED", "Hidden from the client's portal");
    // Never hidden by the audit (staff chose to keep it internal): untouched.
    const staffChoice = await w.doc("2023 internal note");
    await w.item(staffChoice.id, "VERIFIED_ID", null);

    await expect(restoreAuditHidden(w.staff as never)).rejects.toThrow();
    const r = await restoreAuditHidden(w.tabitha as never);
    expect(r).toEqual({ restored: 3, held: 2, moved: 1, notClean: 1, staffOnlyBefore: 2 });

    const vis = async (id: string) => (await prisma.document.findUniqueOrThrow({ where: { id } })).visibility;
    expect(await vis(unreadable.id)).toBe("PUBLISHED");
    expect(await vis(nameOnly.id)).toBe("PUBLISHED");
    expect(await vis(cleared.id)).toBe("PUBLISHED"); // an older run's hold no longer applies
    for (const d of [wasStaffOnly, held, heldName, moved, infected, deleted, staffChoice]) expect(await vis(d.id)).toBe("STAFF_ONLY");
    expect(await prisma.document.findUniqueOrThrow({ where: { id: unreadable.id } })).toMatchObject({ needsReview: false });
    expect(await prisma.auditLog.count({ where: { action: "tax_document_audit.restored" } })).toBe(3);
    expect((await hiddenBreakdown(w.tabitha as never)).counts).toMatchObject({ RESTORABLE: 0, HELD_OTHER: 1, HELD_NAME: 1, MOVED: 1 });
    expect((await hiddenBreakdown(w.tabitha as never)).examples.HELD_NAME?.map((d) => d.id)).toEqual([heldName.id]);
    // Running it again changes nothing.
    expect(await restoreAuditHidden(w.tabitha as never)).toMatchObject({ restored: 0 });
  });
});

describe("hold rules", () => {
  it("groups each hold by the rule that raised it", () => {
    expect(holdRule("The name matches, but the SSN printed on it doesn't match the one on file for this client.")).toBe("HELD_SELF_ID");
    expect(holdRule("The name matches this client, but an SSN or EIN printed on it is the one on file for Fictional Person.")).toBe("HELD_OTHER_ID");
    expect(holdRule("More than one client's name and identifiers are printed on it (A, B), and nothing on it identifies the client it is filed under.")).toBe("HELD_MULTI");
    expect(holdRule("Fictional Person is named on this tax document and the client it is filed under isn't; no identifier on file proves whose it is.")).toBe("HELD_NAME");
    expect(holdRule("Something else.")).toBe("HELD_OTHER");
  });
});
