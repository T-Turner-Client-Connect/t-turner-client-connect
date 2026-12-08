import { beforeEach, describe, expect, it } from "vitest";
import { makeUser, prisma, resetDb } from "./db";
import { Prisma } from "@prisma/client";
import { PDFDocument } from "pdf-lib";
import { createClient } from "@/lib/services/clients";
import { staffUploadDocument } from "@/lib/services/documents";
import { hiddenTaxReview, releaseTaxDocumentsAfterReview } from "@/lib/services/tax-document-audit";

// Fictional people and returns only.
beforeEach(async () => { await resetDb(); });

async function world() {
  const tabitha = await makeUser("ADMIN", "Tabitha");
  await prisma.ownerAccess.create({ data: { userId: tabitha.id, isPrimary: true } });
  const staff = await makeUser("STAFF", "Staffer");
  const ann = await createClient(tabitha, { firstName: "Annika", lastName: "Gorvale", clientType: "INDIVIDUAL", status: "ACTIVE" } as never);
  const bo = await createClient(tabitha, { firstName: "Bodhan", lastName: "Quillet", clientType: "INDIVIDUAL", status: "ACTIVE" } as never);
  const run = await prisma.taxDocumentAuditRun.create({ data: { fromYear: 2022, toYear: 2025, startedById: tabitha.id, finishedAt: new Date() } });
  let n = 0;
  const doc = async (clientId: string, title: string, extra: Prisma.DocumentUncheckedUpdateInput = {}) => {
    const p = await PDFDocument.create(); p.setTitle(`${title} ${n++}`); p.addPage();
    const d = await staffUploadDocument(tabitha as never, { clientId, category: "TAXES", title, year: 2023, visibility: "STAFF_ONLY", bytes: await p.save(), originalName: "r.pdf", notify: false });
    await prisma.document.update({ where: { id: d.id }, data: { visibility: "STAFF_ONLY", scanStatus: "CLEAN", needsReview: true, ...extra } });
    return d;
  };
  return { tabitha, staff, ann, bo, run, doc };
}

const vis = async (id: string) => prisma.document.findUniqueOrThrow({ where: { id }, select: { visibility: true, clientId: true, ownershipHold: true, deletedAt: true } });

describe("reviewing hidden tax documents", () => {
  it("lists every hidden document grouped by client, with the possible owners", async () => {
    const w = await world();
    await w.doc(w.ann.id, "2023 1040", { ownershipHold: { reason: "Bodhan Quillet is named on this tax document and the client it is filed under isn't; no identifier on file proves whose it is.", visibilityBefore: "PUBLISHED", candidates: [{ id: w.bo.id, label: "Bodhan Quillet" }] } });
    await w.doc(w.ann.id, "2023 W-2");
    await w.doc(w.bo.id, "2023 1099");
    await expect(hiddenTaxReview(w.staff as never)).rejects.toThrow();
    const r = await hiddenTaxReview(w.tabitha as never);
    expect(r.total).toBe(3);
    expect(r.groups.map((g) => g.docs.length)).toEqual([2, 1]);
    const held = r.groups[0].docs.find((d) => d.title === "2023 1040")!;
    expect(held).toMatchObject({ reason: "HELD_NAME", clean: true, candidates: [{ id: w.bo.id, label: "Bodhan Quillet" }] });
  });

  it("releases chosen documents to the client's portal, held or not, and later audits respect it", async () => {
    const w = await world();
    const held = await w.doc(w.ann.id, "2023 1040", { ownershipHold: { reason: "Something else (fictional).", visibilityBefore: "STAFF_ONLY", candidates: [] } });
    const staffOnly = await w.doc(w.ann.id, "2023 W-2");
    const untouched = await w.doc(w.ann.id, "2023 workpapers");
    const infected = await w.doc(w.ann.id, "2023 1099", { scanStatus: "INFECTED" });
    await expect(releaseTaxDocumentsAfterReview(w.staff as never, [held.id])).rejects.toThrow();
    await expect(releaseTaxDocumentsAfterReview(w.tabitha as never, [])).rejects.toThrow(/at least one/);
    const r = await releaseTaxDocumentsAfterReview(w.tabitha as never, [held.id, staffOnly.id, infected.id]);
    expect(r).toMatchObject({ released: 2, moved: 0, duplicates: 0 });
    expect(r.skipped[0]).toMatch(/virus scan/);
    expect(await vis(held.id)).toMatchObject({ visibility: "PUBLISHED", ownershipHold: null });
    expect(await vis(staffOnly.id)).toMatchObject({ visibility: "PUBLISHED" });
    expect(await vis(untouched.id)).toMatchObject({ visibility: "STAFF_ONLY" });
    expect(await vis(infected.id)).toMatchObject({ visibility: "STAFF_ONLY" });
    // Her decision is recorded for each, so a later audit run leaves them where they are.
    expect(await prisma.auditLog.count({ where: { action: "document.ownership_kept", entityId: { in: [held.id, staffOnly.id] }, clientId: w.ann.id } })).toBe(2);
    expect(await prisma.auditLog.count({ where: { action: "tax_document_audit.released_after_review" } })).toBe(2);
    expect((await hiddenTaxReview(w.tabitha as never)).total).toBe(2);
  });

  it("moves documents to the right client and releases them there; a duplicate isn't kept twice", async () => {
    const w = await world();
    const held = await w.doc(w.ann.id, "2023 1040", { ownershipHold: { reason: "Bodhan Quillet is named on this tax document and the client it is filed under isn't; no identifier on file proves whose it is.", visibilityBefore: "PUBLISHED", candidates: [{ id: w.bo.id, label: "Bodhan Quillet" }] } });
    const plain = await w.doc(w.ann.id, "2023 1098");
    const r = await releaseTaxDocumentsAfterReview(w.tabitha as never, [held.id, plain.id], { moveTo: w.bo.id });
    expect(r).toMatchObject({ released: 2, moved: 2, duplicates: 0, skipped: [] });
    for (const d of [held, plain]) expect(await vis(d.id)).toMatchObject({ visibility: "PUBLISHED", clientId: w.bo.id, ownershipHold: null });
    expect(await prisma.auditLog.count({ where: { action: "document.ownership_kept", entityId: held.id, clientId: w.bo.id } })).toBe(1);

    // The same file already at the right client: the misfiled copy is removed (restorable), nothing doubled.
    const original = await prisma.document.findUniqueOrThrow({ where: { id: plain.id } });
    const copy = await w.doc(w.ann.id, "2023 1098 copy");
    const c = await prisma.document.findUniqueOrThrow({ where: { id: copy.id } });
    await prisma.storedFile.update({ where: { id: original.fileId! }, data: { sha256: "fictional-same-file" } });
    await prisma.storedFile.update({ where: { id: c.fileId! }, data: { sha256: "fictional-same-file" } });
    const r2 = await releaseTaxDocumentsAfterReview(w.tabitha as never, [copy.id], { moveTo: w.bo.id });
    expect(r2).toMatchObject({ released: 0, duplicates: 1 });
    expect((await vis(copy.id)).deletedAt).not.toBeNull();
    await expect(releaseTaxDocumentsAfterReview(w.tabitha as never, [plain.id], { moveTo: "no-such-client" })).rejects.toThrow(/client/);
  });
});
