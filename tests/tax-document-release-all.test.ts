import { beforeEach, describe, expect, it } from "vitest";
import { makeUser, prisma, resetDb } from "./db";
import { Prisma } from "@prisma/client";
import { PDFDocument } from "pdf-lib";
import { createClient } from "@/lib/services/clients";
import { staffUploadDocument } from "@/lib/services/documents";
import { hiddenTaxReview, releaseAllHiddenTaxDocuments } from "@/lib/services/tax-document-audit";

// Fictional people and returns only.
beforeEach(async () => { await resetDb(); });

async function world() {
  const tabitha = await makeUser("ADMIN", "Tabitha");
  await prisma.ownerAccess.create({ data: { userId: tabitha.id, isPrimary: true } });
  const staff = await makeUser("STAFF", "Staffer");
  const ann = await createClient(tabitha, { firstName: "Annika", lastName: "Gorvale", clientType: "INDIVIDUAL", status: "ACTIVE" } as never);
  const bo = await createClient(tabitha, { firstName: "Bodhi", lastName: "Quarrel", clientType: "INDIVIDUAL", status: "ACTIVE" } as never);
  const run = await prisma.taxDocumentAuditRun.create({ data: { fromYear: 2022, toYear: 2025, startedById: tabitha.id, finishedAt: new Date() } });
  const doc = async (clientId: string, title: string, extra: Prisma.DocumentUncheckedUpdateInput = {}) => {
    const p = await PDFDocument.create(); p.setTitle(title); p.addPage();
    const d = await staffUploadDocument(tabitha as never, { clientId, category: "TAXES", title, year: 2023, visibility: "STAFF_ONLY", bytes: await p.save(), originalName: "r.pdf", notify: false });
    await prisma.document.update({ where: { id: d.id }, data: { visibility: "STAFF_ONLY", scanStatus: "CLEAN", needsReview: true, ...extra } });
    return d;
  };
  const item = (documentId: string, clientId: string, outcome: string, action: string | null, visibilityBefore: string | null = "PUBLISHED") =>
    prisma.taxDocumentAuditItem.create({ data: { runId: run.id, documentId, clientId, outcome, action, visibilityBefore, year: 2023 } });
  return { tabitha, staff, ann, bo, run, doc, item };
}

describe("Release all hidden tax documents (Tabitha's decision)", () => {
  it("releases every hidden document, held ones included, to the client it's filed under; never an unscanned or staff-only-by-design file", async () => {
    const w = await world();
    const unverified = await w.doc(w.ann.id, "2023 return (scan)");
    await w.item(unverified.id, w.ann.id, "HIDDEN_UNVERIFIED", "Hidden from the client's portal");
    const otherId = await w.doc(w.ann.id, "2023 return (another SSN)", { ownershipHold: { reason: "SSN ending 0000 is the one on file for Bodhi Quarrel (fictional).", candidates: [{ id: w.bo.id, label: "Bodhi Quarrel" }], visibilityBefore: "PUBLISHED" } });
    await w.item(otherId.id, w.ann.id, "HELD", "Held for ownership review");
    const otherName = await w.doc(w.bo.id, "2024 W-2 (another name)", { year: 2024, ownershipHold: { reason: "Annika Gorvale is named on this tax document and the client it is filed under isn't; no identifier on file proves whose it is.", visibilityBefore: "PUBLISHED" } });
    await w.item(otherName.id, w.bo.id, "HELD", "Hidden; listed for your decision");
    const infected = await w.doc(w.ann.id, "2023 1099", { scanStatus: "INFECTED" });
    await w.item(infected.id, w.ann.id, "HIDDEN_UNVERIFIED", "Hidden from the client's portal");
    const workpapers = await w.doc(w.bo.id, "2023 workpapers");
    await w.item(workpapers.id, w.bo.id, "HIDDEN_UNVERIFIED", "Hidden from the client's portal", "STAFF_ONLY");

    // Only Tabitha.
    await expect(releaseAllHiddenTaxDocuments(w.staff as never, { budgetMs: 20_000 })).rejects.toThrow();
    // Out of time before the first one: nothing changes, and it says how many remain.
    expect(await releaseAllHiddenTaxDocuments(w.tabitha as never, { budgetMs: -1 })).toEqual({ released: 0, remaining: 3, skipped: [] });

    const r = await releaseAllHiddenTaxDocuments(w.tabitha as never, { budgetMs: 20_000 });
    expect(r).toEqual({ released: 3, remaining: 0, skipped: [] });

    const get = (id: string) => prisma.document.findUniqueOrThrow({ where: { id } });
    for (const d of [unverified, otherId]) expect(await get(d.id)).toMatchObject({ visibility: "PUBLISHED", clientId: w.ann.id, ownershipHold: null, deletedAt: null });
    expect(await get(otherName.id)).toMatchObject({ visibility: "PUBLISHED", clientId: w.bo.id, ownershipHold: null });
    // Never released: the virus scan, and files that were staff-only before the audit.
    expect(await get(infected.id)).toMatchObject({ visibility: "STAFF_ONLY" });
    expect(await get(workpapers.id)).toMatchObject({ visibility: "STAFF_ONLY" });
    // Each release is recorded; nothing deleted or duplicated.
    expect(await prisma.auditLog.count({ where: { action: "tax_document_audit.released_after_review", actorId: w.tabitha.id } })).toBe(3);
    expect(await prisma.document.count({ where: { deletedAt: null } })).toBe(5);
    // What remains hidden is only what Release all leaves alone; a second press changes nothing.
    expect((await hiddenTaxReview(w.tabitha as never)).total).toBe(2);
    expect(await releaseAllHiddenTaxDocuments(w.tabitha as never, { budgetMs: 20_000 })).toEqual({ released: 0, remaining: 0, skipped: [] });
  });
});
