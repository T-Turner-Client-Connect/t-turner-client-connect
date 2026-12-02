import { beforeEach, describe, expect, it } from "vitest";
import { makeUser, prisma, resetDb } from "./db";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { Prisma } from "@prisma/client";
import { createClient } from "@/lib/services/clients";
import { staffUploadDocument } from "@/lib/services/documents";
import { announcementAuditGate, continueTaxDocumentAudit, runScheduledTaxAudit, startTaxDocumentAudit, taxDocumentAuditReport } from "@/lib/services/tax-document-audit";
import { heldDocuments } from "@/lib/services/document-ownership";

// Fictional people, returns and numbers only.
beforeEach(async () => { await resetDb(); });

async function pdf(lines: string[]) {
  const d = await PDFDocument.create(); const f = await d.embedFont(StandardFonts.Helvetica); const p = d.addPage([612, 400]);
  lines.forEach((t, i) => p.drawText(t, { x: 30, y: 370 - i * 16, size: 10, font: f }));
  return d.save();
}

async function world() {
  const tabitha = await makeUser("ADMIN", "Tabitha");
  await prisma.ownerAccess.create({ data: { userId: tabitha.id, isPrimary: true } });
  const daria = await makeUser("STAFF", "Daria");
  const mk = (firstName: string, lastName: string) => createClient(tabitha, { firstName, lastName, clientType: "INDIVIDUAL", status: "ACTIVE" } as never);
  const ann = await mk("Annika", "Gorvale");
  const ali = await mk("Alexa", "Stonebrook");
  const pat = await mk("Patrice", "Holloway");
  const sam = await mk("Samir", "Okonkwo-Lee");
  const ssn = (clientId: string, name: string, last4: string) =>
    prisma.taxReturnSummary.create({ data: { clientId, taxYear: 2024, filingStatus: "SINGLE", taxpayerName: name, taxpayerSsnLast4: last4, figuresHash: "fictional", preparedById: tabitha.id } });
  await ssn(ann.id, "Annika Gorvale", "6789");
  await ssn(pat.id, "Patrice Holloway", "4321");
  return { tabitha, daria, ann, ali, pat, sam };
}

/**
 * A return as it would sit in production from before the upload check: uploaded under its
 * owner (so the upload check passes), then put where the test needs it, published to the portal.
 */
async function legacyReturn(w: Awaited<ReturnType<typeof world>>, owner: string, filedUnder: string, year: number, lines: string[] | null) {
  const bytes = lines ? await pdf(lines) : new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(40).fill(1)]);
  const d = await staffUploadDocument(w.daria as never, { clientId: owner, category: "TAXES", title: `${year} Form 1040`, year, visibility: "STAFF_ONLY", bytes, originalName: lines ? `${year}-1040.pdf` : `${year}-1040.png`, notify: false });
  await prisma.document.update({ where: { id: d.id }, data: { clientId: filedUnder, visibility: "PUBLISHED", publishedAt: new Date(), scanStatus: "CLEAN", ownershipCheckedAt: null, ownershipHold: Prisma.DbNull, needsReview: false } });
  return d;
}

async function runToEnd(actor: { id: string }) {
  for (let i = 0; i < 10; i++) if ((await continueTaxDocumentAudit(actor as never, { budgetMs: 60_000 })).done) return;
  throw new Error("audit didn't finish");
}

describe("tax document audit, 2022-2025", () => {
  it("verifies by SSN or name, moves a misfiled return, holds an SSN clash, hides what can't be verified, and reports it all", async () => {
    const w = await world();
    const verifiedId = await legacyReturn(w, w.ann.id, w.ann.id, 2024, ["Form 1040 2024", "ANNIKA GORVALE", "Your social security number XXX-XX-6789"]);
    const verifiedName = await legacyReturn(w, w.sam.id, w.sam.id, 2023, ["Form 1040 2023", "SAMIR OKONKWO-LEE", "Filing status: Single"]);
    // Pat's return filed under Alexa: Pat's name and SSN are printed on it.
    const misfiled = await legacyReturn(w, w.pat.id, w.ali.id, 2022, ["Form 1040 2022", "PATRICE HOLLOWAY", "SSN XXX-XX-4321"]);
    // A namesake: Annika's name, but an SSN that isn't Annika's.
    const clash = await legacyReturn(w, w.ann.id, w.ann.id, 2025, ["Form 1040 2025", "ANNIKA GORVALE", "SSN XXX-XX-0000"]);
    // A scanned picture: can't be read here.
    const unreadable = await legacyReturn(w, w.ali.id, w.ali.id, 2025, null);
    // Out of scope: 2021, and the client's own upload.
    await legacyReturn(w, w.ali.id, w.ali.id, 2021, ["Form 1040 2021", "ALEXA STONEBROOK"]);

    await expect(startTaxDocumentAudit(w.daria as never)).rejects.toThrow(/Only Tabitha/);
    expect((await announcementAuditGate()).ok).toBe(false);
    const run = await startTaxDocumentAudit(w.tabitha as never);
    expect(run.total).toBe(5);
    await runToEnd(w.tabitha);

    const doc = (id: string) => prisma.document.findUniqueOrThrow({ where: { id } });
    expect(await doc(verifiedId.id)).toMatchObject({ visibility: "PUBLISHED", clientId: w.ann.id });
    expect(await doc(verifiedName.id)).toMatchObject({ visibility: "PUBLISHED", clientId: w.sam.id });
    expect(await doc(misfiled.id)).toMatchObject({ visibility: "STAFF_ONLY", clientId: w.pat.id });
    expect(await doc(clash.id)).toMatchObject({ visibility: "STAFF_ONLY", clientId: w.ann.id });
    expect(await doc(unreadable.id)).toMatchObject({ visibility: "STAFF_ONLY" });
    expect((await heldDocuments()).map((h) => h.id)).toEqual([clash.id]);

    const r = await taxDocumentAuditReport(w.tabitha as never);
    expect(r.counts).toEqual({ VERIFIED_ID: 1, VERIFIED_NAME: 1, MOVED: 1, HELD: 1, HIDDEN_UNVERIFIED: 1 });
    const moved = r.attention.find((a) => a.documentId === misfiled.id)!;
    expect(moved).toMatchObject({ outcome: "MOVED", clientId: w.ali.id, movedToClientId: w.pat.id, visibilityBefore: "PUBLISHED" });
    expect(JSON.stringify(r)).not.toMatch(/6789|4321/); // no SSN digits in the report
    expect(await prisma.auditLog.count({ where: { action: "tax_document_audit.hidden", entityId: unreadable.id } })).toBe(1);
    expect(await prisma.auditLog.count({ where: { action: "tax_document_audit.finished" } })).toBe(1);
    // The announcement may go now; a new upload after the audit closes the gate again.
    expect((await announcementAuditGate()).ok).toBe(true);
    await legacyReturn(w, w.ann.id, w.ann.id, 2024, ["Form 1040 2024 amended", "ANNIKA GORVALE", "XXX-XX-6789"]);
    expect((await announcementAuditGate()).ok).toBe(false);
  });

  it("starts on its own from the scheduled job and continues until done; one row per document per run", async () => {
    const w = await world();
    await legacyReturn(w, w.ann.id, w.ann.id, 2024, ["Form 1040 2024", "ANNIKA GORVALE", "XXX-XX-6789"]);
    await runScheduledTaxAudit(60_000);
    await runScheduledTaxAudit(60_000);
    expect(await prisma.taxDocumentAuditRun.count()).toBe(1);
    expect(await prisma.taxDocumentAuditItem.count()).toBe(1);
    expect((await prisma.taxDocumentAuditRun.findFirstOrThrow()).finishedAt).not.toBeNull();
  });

  it("two workers at once: only one checks documents, the other returns at once", async () => {
    const w = await world();
    await legacyReturn(w, w.ann.id, w.ann.id, 2024, ["Form 1040 2024", "ANNIKA GORVALE", "XXX-XX-6789"]);
    await legacyReturn(w, w.sam.id, w.sam.id, 2023, ["Form 1040 2023", "SAMIR OKONKWO-LEE"]);
    await startTaxDocumentAudit(w.tabitha as never);
    const [a, b] = await Promise.all([continueTaxDocumentAudit(w.tabitha as never, { budgetMs: 60_000 }), continueTaxDocumentAudit(w.tabitha as never, { budgetMs: 60_000 })]);
    expect([a.checked, b.checked].sort()).toEqual([0, 2]);
    expect([a, b].some((x) => "busy" in x && x.busy)).toBe(true);
    expect(await prisma.taxDocumentAuditItem.count()).toBe(2);
    // The lease is given back: the next call proceeds.
    expect((await prisma.taxDocumentAuditRun.findFirstOrThrow()).leaseUntil).toBeNull();
  });
});
