import { beforeEach, describe, expect, it } from "vitest";
import { makeUser, prisma, resetDb } from "./db";
import { Prisma } from "@prisma/client";
import { PDFDocument } from "pdf-lib";
import { createClient } from "@/lib/services/clients";
import { staffUploadDocument } from "@/lib/services/documents";
import { restoreAuditHidden } from "@/lib/services/tax-document-audit";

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
    const held = await w.doc("2023 return (another SSN)", { ownershipHold: { reason: "fictional" } });
    await w.item(held.id, "HELD", "Held for ownership review");
    const moved = await w.doc("2023 return (moved)");
    await w.item(moved.id, "MOVED", "Hidden from the client's portal");
    const infected = await w.doc("2023 1099", { scanStatus: "INFECTED" });
    await w.item(infected.id, "HIDDEN_UNVERIFIED", "Hidden from the client's portal");
    const deleted = await w.doc("2023 duplicate", { deletedAt: new Date() });
    await w.item(deleted.id, "HIDDEN_UNVERIFIED", "Hidden from the client's portal");
    // Never hidden by the audit (staff chose to keep it internal): untouched.
    const staffChoice = await w.doc("2023 internal note");
    await w.item(staffChoice.id, "VERIFIED_ID", null);

    await expect(restoreAuditHidden(w.staff as never)).rejects.toThrow();
    const r = await restoreAuditHidden(w.tabitha as never);
    expect(r).toEqual({ restored: 2, alreadyVisible: 1, keptForDecision: 3 });

    const vis = async (id: string) => (await prisma.document.findUniqueOrThrow({ where: { id } })).visibility;
    expect(await vis(unreadable.id)).toBe("PUBLISHED");
    expect(await vis(nameOnly.id)).toBe("PUBLISHED");
    for (const d of [wasStaffOnly, held, moved, infected, deleted, staffChoice]) expect(await vis(d.id)).toBe("STAFF_ONLY");
    expect(await prisma.document.findUniqueOrThrow({ where: { id: unreadable.id } })).toMatchObject({ needsReview: false });
    expect(await prisma.auditLog.count({ where: { action: "tax_document_audit.restored" } })).toBe(2);
    // Running it again changes nothing.
    expect(await restoreAuditHidden(w.tabitha as never)).toMatchObject({ restored: 0 });
  });
});
