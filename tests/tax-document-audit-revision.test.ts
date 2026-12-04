import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeUser, prisma, resetDb } from "./db";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { Prisma } from "@prisma/client";
import { createClient } from "@/lib/services/clients";
import { staffUploadDocument } from "@/lib/services/documents";
import { continueTaxDocumentAudit, hiddenBreakdown, releaseNameOnlyVerified, releaseSelfIdHolds, startTaxDocumentAudit, taxDocumentAuditReport } from "@/lib/services/tax-document-audit";
import { assessOwnership } from "@/lib/services/document-ownership";

// Fictional people, firms, returns and numbers only. Coetha's reading is simulated (no request leaves the test).
beforeEach(async () => { await resetDb(); });
afterEach(() => { vi.unstubAllGlobals(); delete process.env.ANTHROPIC_API_KEY; });

async function pdf(lines: string[]) {
  const d = await PDFDocument.create(); const f = await d.embedFont(StandardFonts.Helvetica); const p = d.addPage([612, 500]);
  lines.forEach((t, i) => p.drawText(t, { x: 30, y: 470 - i * 16, size: 10, font: f }));
  return d.save();
}
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(64).fill(7)]);

async function world() {
  const tabitha = await makeUser("ADMIN", "Tabitha");
  await prisma.ownerAccess.create({ data: { userId: tabitha.id, isPrimary: true } });
  // A preparer on staff, who is also a client of the firm.
  const preparer = await prisma.user.create({ data: { email: "dw@example.com", name: "Dana Whitcomb", role: "STAFF", passwordHash: "x" } });
  const mk = (firstName: string, lastName: string) => createClient(tabitha, { firstName, lastName, clientType: "INDIVIDUAL", status: "ACTIVE" } as never);
  const ann = await mk("Annika", "Gorvale");
  const ali = await mk("Alexa", "Stonebrook");
  const dana = await mk("Dana", "Whitcomb");
  // The firm itself is on file as a client (its own books), under its former name.
  const firm = await createClient(tabitha, { businessName: "TTurner & Associates Group, LLC", clientType: "BUSINESS", status: "ACTIVE" } as never);
  await prisma.taxReturnSummary.create({ data: { clientId: ali.id, taxYear: 2024, filingStatus: "SINGLE", taxpayerName: "Alexa Stonebrook", taxpayerSsnLast4: "2468", figuresHash: "fictional", preparedById: tabitha.id } });
  return { tabitha, preparer, ann, ali, dana, firm };
}

async function legacy(w: Awaited<ReturnType<typeof world>>, owner: string, filedUnder: string, year: number, content: string[] | "image", extra: Prisma.DocumentUncheckedUpdateInput = {}) {
  const bytes = content === "image" ? PNG : await pdf(content);
  const d = await staffUploadDocument(w.tabitha as never, { clientId: owner, category: "TAXES", title: `${year} return`, year, visibility: "STAFF_ONLY", bytes, originalName: content === "image" ? "q.png" : "r.pdf", notify: false });
  await prisma.document.update({ where: { id: d.id }, data: { clientId: filedUnder, visibility: "PUBLISHED", publishedAt: new Date(), scanStatus: "CLEAN", ownershipCheckedAt: null, ownershipHold: Prisma.DbNull, needsReview: false, ...extra } });
  return d;
}

const PREPARER = ["Paid Preparer Use Only", "Preparer's name Dana Whitcomb", "Firm's name TTurner & Associates Group, LLC", "Firm's EIN 12-3459999"];

async function runAll(actor: { id: string }) {
  await startTaxDocumentAudit(actor as never);
  for (let i = 0; i < 10; i++) if ((await continueTaxDocumentAudit(actor as never, { budgetMs: 60_000 })).done) return;
  throw new Error("audit didn't finish");
}

describe("tax document audit, second pass", () => {
  it("the firm's name and a staff preparer's name on the Paid Preparer line are not taken as another taxpayer", async () => {
    const w = await world();
    const d = await legacy(w, w.ann.id, w.ann.id, 2023, ["Form 1040 2023", "ANNIKA GORVALE", ...PREPARER]);
    const v = await assessOwnership(d.id, undefined, {});
    expect(v).toMatchObject({ verdict: "OWNS", basis: "NAME" });
    // A return with only the preparer section readable doesn't move to the firm or the preparer.
    const bare = await legacy(w, w.ali.id, w.ali.id, 2023, ["Form 1040 2023", ...PREPARER]);
    expect((await assessOwnership(bare.id)).verdict).toBe("UNKNOWN");
  });

  it("a name match whose SSN is on file for another client (not named on it) is questionable, never verified", async () => {
    const w = await world();
    const d = await legacy(w, w.ann.id, w.ann.id, 2024, ["Form 1040 2024", "ANNIKA GORVALE", "SSN XXX-XX-2468"]);
    const v = await assessOwnership(d.id);
    expect(v.verdict).toBe("HOLD");
    expect(v).toMatchObject({ reason: expect.stringMatching(/on file for Alexa Stonebrook/) });
    expect(JSON.stringify(v)).not.toMatch(/2468/);
  });

  it("Coetha reads a photographed questionnaire (names and last four only), and it is verified like a text document", async () => {
    const w = await world();
    process.env.ANTHROPIC_API_KEY = "sk-ant-test-fictional-key";
    const sent: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const u = new URL(typeof url === "string" ? url : url instanceof URL ? url.href : url.url);
      if (u.host !== "api.anthropic.com") throw new Error(`Unexpected request: ${u.href}`);
      sent.push(String(init?.body ?? ""));
      const out = { readable: true, kind: "tax questionnaire", taxpayers: [{ name: "Alexa Stonebrook", role: "TAXPAYER" }], ids: [{ last4: "2468", role: "TAXPAYER" }, { last4: "9999", role: "PREPARER" }], preparer: ["TTurner & Associates Group, LLC"] };
      return new Response(JSON.stringify({ id: "m", type: "message", role: "assistant", model: "claude-test", content: [{ type: "text", text: JSON.stringify(out) }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 10, output_tokens: 10 } }), { status: 200, headers: { "content-type": "application/json" } });
    }));
    const img = await legacy(w, w.ali.id, w.ali.id, 2025, "image");
    await runAll(w.tabitha);
    expect(sent).toHaveLength(1);
    const r = await taxDocumentAuditReport(w.tabitha as never);
    expect(r.counts.VERIFIED_ID).toBe(1);
    expect(await prisma.document.findUniqueOrThrow({ where: { id: img.id } })).toMatchObject({ visibility: "PUBLISHED" });
    const read = await prisma.documentIdentityRead.findUniqueOrThrow({ where: { documentId: img.id } });
    expect(read.text).not.toMatch(/9999|TTurner/); // the preparer's number and name aren't kept
    // A second run never sends the picture again.
    await runAll(w.tabitha);
    expect(sent).toHaveLength(1);
  });

  it("the same SSN on a client's returns for two years is strong evidence: upgraded, and released if an earlier check hid it", async () => {
    const w = await world();
    const y23 = await legacy(w, w.ann.id, w.ann.id, 2023, ["Form 1040 2023", "ANNIKA GORVALE", "SSN XXX-XX-1357"]);
    const y24 = await legacy(w, w.ann.id, w.ann.id, 2024, ["Form 1040 2024", "ANNIKA GORVALE", "SSN XXX-XX-1357"]);
    // An earlier audit had hidden the 2024 return.
    const old = await prisma.taxDocumentAuditRun.create({ data: { fromYear: 2022, toYear: 2025, total: 1, finishedAt: new Date(Date.now() - 60_000), startedAt: new Date(Date.now() - 120_000) } });
    await prisma.taxDocumentAuditItem.create({ data: { runId: old.id, documentId: y24.id, clientId: w.ann.id, outcome: "HIDDEN_UNVERIFIED", action: "Hidden from the client's portal", visibilityBefore: "PUBLISHED" } });
    await prisma.document.update({ where: { id: y24.id }, data: { visibility: "STAFF_ONLY" } });
    await runAll(w.tabitha);
    const r = await taxDocumentAuditReport(w.tabitha as never);
    expect(r.counts).toMatchObject({ VERIFIED_CONSISTENT: 2 });
    expect(r.summary).toMatchObject({ strong: 2, nameOnly: 0, released: 1 });
    expect(await prisma.document.findUniqueOrThrow({ where: { id: y24.id } })).toMatchObject({ visibility: "PUBLISHED" });
    expect(await prisma.document.findUniqueOrThrow({ where: { id: y23.id } })).toMatchObject({ visibility: "PUBLISHED" });
    expect(await prisma.auditLog.count({ where: { action: "tax_document_audit.released", entityId: y24.id } })).toBe(1);
  });

  it("a name-only match an earlier check hid stays hidden until Tabitha releases name-only documents", async () => {
    const w = await world();
    const d = await legacy(w, w.ann.id, w.ann.id, 2022, ["Form 1040 2022", "ANNIKA GORVALE"]);
    const old = await prisma.taxDocumentAuditRun.create({ data: { fromYear: 2022, toYear: 2025, total: 1, finishedAt: new Date(Date.now() - 60_000), startedAt: new Date(Date.now() - 120_000) } });
    await prisma.taxDocumentAuditItem.create({ data: { runId: old.id, documentId: d.id, clientId: w.ann.id, outcome: "HELD", action: "Hidden; listed for your decision", visibilityBefore: "PUBLISHED" } });
    await prisma.document.update({ where: { id: d.id }, data: { visibility: "STAFF_ONLY", ownershipHold: { reason: "preparer named", candidates: [], visibilityBefore: "PUBLISHED", heldAt: new Date().toISOString(), by: "test" } } });
    await runAll(w.tabitha);
    expect(await prisma.document.findUniqueOrThrow({ where: { id: d.id } })).toMatchObject({ visibility: "STAFF_ONLY" });
    expect((await taxDocumentAuditReport(w.tabitha as never)).summary).toMatchObject({ nameOnly: 1, nameOnlyStillHidden: 1 });
    expect(await releaseNameOnlyVerified(w.tabitha as never)).toBe(1);
    expect(await prisma.document.findUniqueOrThrow({ where: { id: d.id } })).toMatchObject({ visibility: "PUBLISHED", ownershipHold: null });
  });

  it("a document tied to a firm record is checked but never moved automatically; held instead", async () => {
    const w = await world();
    const replaced = await legacy(w, w.ali.id, w.ali.id, 2023, ["Form 1040 2023 original", "ALEXA STONEBROOK", "SSN XXX-XX-2468"]);
    const d = await legacy(w, w.ali.id, w.ann.id, 2023, ["Form 1040-X 2023", "ALEXA STONEBROOK", "SSN XXX-XX-2468"], { replacesId: replaced.id });
    await runAll(w.tabitha);
    expect(await prisma.document.findUniqueOrThrow({ where: { id: d.id } })).toMatchObject({ clientId: w.ann.id, visibility: "STAFF_ONLY" });
    const r = await taxDocumentAuditReport(w.tabitha as never);
    expect(r.counts.SKIPPED ?? 0).toBe(0);
    expect(r.attention.find((a) => a.documentId === d.id)).toMatchObject({ outcome: "HELD" });
  });

  it("reports confidentiality exposures from the access log: a login that opened another taxpayer's return before it was corrected", async () => {
    const w = await world();
    // Annika's return filed under Alexa, opened by Alexa's portal login.
    const d = await legacy(w, w.ann.id, w.ali.id, 2024, ["Form 1040 2024", "ANNIKA GORVALE", "SSN XXX-XX-1111"]);
    await prisma.taxReturnSummary.create({ data: { clientId: w.ann.id, taxYear: 2024, filingStatus: "SINGLE", taxpayerName: "Annika Gorvale", taxpayerSsnLast4: "1111", figuresHash: "fictional", preparedById: w.tabitha.id } });
    const alexaLogin = await prisma.portalUser.create({ data: { email: "alexa@example.com", name: "Alexa Stonebrook", passwordHash: "x" } });
    await prisma.portalAccess.create({ data: { portalUserId: alexaLogin.id, clientId: w.ali.id, role: "OWNER" } });
    await prisma.documentAccessLog.create({ data: { documentId: d.id, action: "VIEW", portalUserId: alexaLogin.id, createdAt: new Date(Date.now() - 86_400_000) } });
    await runAll(w.tabitha);
    const r = await taxDocumentAuditReport(w.tabitha as never);
    expect(r.counts.MOVED).toBe(1);
    expect(r.exposures).toHaveLength(1);
    expect(r.exposures[0]).toMatchObject({ documentId: d.id, filedUnder: w.ali.displayName, owner: w.ann.displayName, action: "VIEW", certain: true });
  });

  it("Tabitha's release of 'name matches, SSN isn't the one on file' holds: released only while nothing of another client's is on it, and never held again", async () => {
    const w = await world();
    // Alexa's name, but not the SSN on file for her (a spouse's or dependent's form): held at first.
    const self = await legacy(w, w.ali.id, w.ali.id, 2023, ["Form 1040 2023", "ALEXA STONEBROOK", "SSN XXX-XX-9999"]);
    // Annika's name, but Alexa's SSN on file: another client's identifier. Stays held.
    const other = await legacy(w, w.ann.id, w.ann.id, 2024, ["Form 1040 2024", "ANNIKA GORVALE", "SSN XXX-XX-2468"]);
    await runAll(w.tabitha);
    const doc = (id: string) => prisma.document.findUniqueOrThrow({ where: { id } });
    expect((await doc(self.id)).ownershipHold).not.toBeNull();
    expect((await doc(other.id)).ownershipHold).not.toBeNull();
    const before = await hiddenBreakdown(w.tabitha as never);
    expect(before.counts).toMatchObject({ HELD_SELF_ID: 1, HELD_OTHER_ID: 1 });

    await expect(releaseSelfIdHolds(w.preparer as never)).rejects.toThrow();
    expect(await releaseSelfIdHolds(w.tabitha as never)).toEqual({ released: 1, kept: 0 });
    expect(await doc(self.id)).toMatchObject({ visibility: "PUBLISHED", ownershipHold: null });
    expect(await doc(other.id)).toMatchObject({ visibility: "STAFF_ONLY" });
    expect(await prisma.auditLog.count({ where: { action: "tax_document_audit.self_id_released", entityId: self.id } })).toBe(1);

    // A later audit run respects her decision: not held or hidden again.
    await runAll(w.tabitha);
    expect(await doc(self.id)).toMatchObject({ visibility: "PUBLISHED", ownershipHold: null });
    expect((await hiddenBreakdown(w.tabitha as never)).counts).toMatchObject({ HELD_SELF_ID: 0, HELD_OTHER_ID: 1 });
  });
});
