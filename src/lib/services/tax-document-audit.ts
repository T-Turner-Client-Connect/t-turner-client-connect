import "server-only";
import { prisma } from "@/lib/prisma";
import { audit } from "@/lib/audit";
import type { Actor } from "@/lib/auth/actor";
import { ForbiddenError } from "@/lib/auth/actor";
import { ValidationError } from "./clients";
import { sign } from "@/lib/crypto";
import { assessOwnership, decideHeldDocument, documentTextById, holdForOwnershipReview, relocateDocument } from "./document-ownership";

/**
 * Tax document audit (Tabitha's Priority 1 before any client announcement): every tax document
 * staff uploaded for tax years 2022 through 2025 (individual, business and amended returns, their
 * schedules and other tax papers) is read and checked against the client it is filed under, using
 * what is printed on the document itself, never the file name or title:
 *   - VERIFIED_ID: this client's SSN or EIN (as on file) is printed on it.
 *   - VERIFIED_NAME: this client's name is printed on it, and no SSN or EIN on file contradicts it
 *     (none on file, or none printed, to compare).
 *   - MOVED: another client's name AND identifier are printed on it and nothing ties it to this
 *     client: moved to that client, staff-only until reviewed (the existing, audited correction).
 *   - HELD: printed identifiers contradict the client it's filed under, or several clients are
 *     named: hidden (staff-only) and listed for Tabitha's decision (Owner's Office review).
 *   - HIDDEN_UNVERIFIED: its text can't be read, or nothing on it names or identifies any client:
 *     ownership can't be verified, so it is hidden from the portal until resolved.
 * Every change is in the audit log. Runs on its own (the 15-minute document job continues an open
 * run within its time budget), so nobody opens client portals one by one.
 */

export const AUDIT_YEARS = { from: 2022, to: 2025 } as const;
/** Audits started before this revision of the checks are re-run once, automatically. */
export const AUDIT_REVISION_AT = new Date("2026-12-03T12:00:00Z");

export type AuditOutcome = "VERIFIED_ID" | "VERIFIED_CONSISTENT" | "VERIFIED_NAME" | "MOVED" | "HELD" | "HIDDEN_UNVERIFIED" | "SKIPPED";

export const OUTCOME_LABEL: Record<AuditOutcome, string> = {
  VERIFIED_ID: "Strong: the SSN or EIN on the document matches the one on file",
  VERIFIED_CONSISTENT: "Strong: the client's name, and the same SSN/EIN on this client's returns for two or more tax years",
  VERIFIED_NAME: "Name only: the client's name is printed on it, no SSN/EIN on file or repeated to confirm it, and nothing conflicts",
  MOVED: "Filed under the wrong client: moved to the right client (hidden until reviewed)",
  HELD: "Ownership in question: hidden, needs your decision",
  HIDDEN_UNVERIFIED: "Couldn't be verified (unreadable or no identifying details): hidden",
  SKIPPED: "Not checked (identity paper, deleted, or tied to a firm record)",
};

/** Staff-uploaded tax documents in the audit years (the client's own uploads aren't returns from us). */
const scope = (from: number, to: number) => ({
  deletedAt: null,
  purgedAt: null,
  uploadedByStaffId: { not: null },
  year: { gte: from, lte: to },
  category: "TAXES" as const,
});

async function owner(actor: Actor) {
  const { isPrimaryOwner } = await import("@/lib/auth/permissions");
  if (!(await isPrimaryOwner(actor.id))) throw new ForbiddenError("Only Tabitha runs the tax document audit.");
}

/** Starts a new audit run (Tabitha, or the scheduled job on her behalf). */
export async function startTaxDocumentAudit(actor: Actor, opts: { scheduled?: boolean } = {}) {
  if (!opts.scheduled) await owner(actor);
  const open = await prisma.taxDocumentAuditRun.findFirst({ where: { finishedAt: null } });
  if (open) throw new ValidationError("An audit is already running. It continues on its own; check back shortly.");
  const total = await prisma.document.count({ where: scope(AUDIT_YEARS.from, AUDIT_YEARS.to) });
  const run = await prisma.taxDocumentAuditRun.create({ data: { fromYear: AUDIT_YEARS.from, toYear: AUDIT_YEARS.to, startedById: actor.id, total } });
  await audit(prisma, { actorId: actor.id, action: "tax_document_audit.started", entityType: "TaxDocumentAuditRun", entityId: run.id, details: { total, years: `${AUDIT_YEARS.from}-${AUDIT_YEARS.to}` } });
  return run;
}

/**
 * Checks the next documents of the open run within the time budget. Safe to call repeatedly and
 * concurrently: each document is recorded once per run (unique runId + documentId).
 */
export async function continueTaxDocumentAudit(actor: Actor, opts: { budgetMs: number; limit?: number }) {
  // One worker at a time (the scheduler can fire twice at once): a second caller simply returns.
  // A transaction-level advisory lock would end with its transaction, so this takes a short lease
  // on the run row instead and gives it back when done.
  const leaseUntil = new Date(Date.now() + opts.budgetMs + 60_000);
  const run = await prisma.taxDocumentAuditRun.findFirst({ where: { finishedAt: null }, orderBy: { startedAt: "asc" } });
  if (!run) return { runId: null, checked: 0, done: true };
  const took = await prisma.taxDocumentAuditRun.updateMany({ where: { id: run.id, finishedAt: null, OR: [{ leaseUntil: null }, { leaseUntil: { lt: new Date() } }] }, data: { leaseUntil } });
  if (!took.count) return { runId: run.id, checked: 0, done: false, busy: true };
  try {
    return await continueRun(actor, run, opts);
  } finally {
    await prisma.taxDocumentAuditRun.updateMany({ where: { id: run.id }, data: { leaseUntil: null } }).catch(() => {});
  }
}

async function continueRun(actor: Actor, run: { id: string; fromYear: number; toYear: number }, opts: { budgetMs: number; limit?: number }) {
  const started = Date.now();
  const doneIds = new Set((await prisma.taxDocumentAuditItem.findMany({ where: { runId: run.id }, select: { documentId: true } })).map((i) => i.documentId));
  const docs = (
    await prisma.document.findMany({ where: scope(run.fromYear, run.toYear), orderBy: { createdAt: "asc" }, select: { id: true } })
  ).filter((d) => !doneIds.has(d.id)).slice(0, opts.limit ?? 500);
  const cache: { ids?: never } = {};
  let checked = 0;
  for (const d of docs) {
    if (Date.now() - started > opts.budgetMs) break;
    await auditOne(actor, run.id, d.id, cache).catch(async (err) => {
      // A document that can't be checked is hidden, never left visible unverified.
      await record(actor, run.id, d.id, "HIDDEN_UNVERIFIED", `The check failed (${err instanceof Error ? err.message.slice(0, 120) : "error"}).`);
    });
    checked++;
  }
  const remaining = docs.length - checked;
  if (remaining === 0 && docs.length < (opts.limit ?? 500)) {
    await consistencyPass(actor, run.id);
    const counts = await prisma.taxDocumentAuditItem.groupBy({ by: ["outcome"], where: { runId: run.id }, _count: true });
    await prisma.taxDocumentAuditRun.update({ where: { id: run.id }, data: { finishedAt: new Date(), total: doneIds.size + checked } });
    await audit(prisma, { actorId: actor.id, action: "tax_document_audit.finished", entityType: "TaxDocumentAuditRun", entityId: run.id, details: Object.fromEntries(counts.map((c) => [c.outcome, c._count])) });
    return { runId: run.id, checked, done: true };
  }
  return { runId: run.id, checked, done: false };
}

/** Hides a document from the portal (staff-only), noting why. Returns the visibility it had. */
async function hide(actor: Actor, documentId: string, reason: string) {
  const d = await prisma.document.findUniqueOrThrow({ where: { id: documentId }, select: { visibility: true, publishAfterCheck: true, clientId: true } });
  if (d.visibility === "PUBLISHED" || d.publishAfterCheck) {
    await prisma.document.update({ where: { id: documentId }, data: { visibility: "STAFF_ONLY", publishAfterCheck: false, needsReview: true } });
    await audit(prisma, { actorId: actor.id, action: "tax_document_audit.hidden", entityType: "Document", entityId: documentId, clientId: d.clientId, details: { reason } });
  }
  return d.publishAfterCheck ? "PUBLISHED" : d.visibility;
}

async function record(actor: Actor, runId: string, documentId: string, outcome: AuditOutcome, detail: string, extra: { action?: string; movedToClientId?: string | null; visibilityBefore?: string | null; clientId?: string; idHashes?: string[]; year?: number | null } = {}) {
  const d = await prisma.document.findUnique({ where: { id: documentId }, select: { clientId: true, visibility: true } });
  let visibilityBefore = extra.visibilityBefore ?? d?.visibility ?? null;
  let action = extra.action ?? null;
  if (outcome === "HIDDEN_UNVERIFIED" && d) {
    visibilityBefore = await hide(actor, documentId, detail);
    action = visibilityBefore === "PUBLISHED" ? "Hidden from the client's portal" : "Already staff-only";
  }
  await prisma.taxDocumentAuditItem.upsert({
    where: { runId_documentId: { runId, documentId } },
    create: { runId, documentId, clientId: extra.clientId ?? d?.clientId ?? "", outcome, detail: detail.slice(0, 500), action, movedToClientId: extra.movedToClientId ?? null, visibilityBefore, idHashes: extra.idHashes ?? [], year: extra.year ?? null },
    update: {},
  });
}

/** Hashes of the SSN/EIN last fours printed on a document (never the digits themselves). */
const idHash = (last4: string) => sign(`tax-audit-id:${last4}`).slice(0, 24);

/**
 * Text for a document whose PDF has no text layer, or a picture (e.g. a photographed tax
 * questionnaire): Coetha reads ONLY whose it is (names and last 4 digits; the preparer is kept
 * apart). Saved once per document, so a re-run never sends it again.
 */
async function identityText(documentId: string): Promise<string | null> {
  const prior = await prisma.documentIdentityRead.findUnique({ where: { documentId } });
  if (prior) return prior.readable ? prior.text : null;
  if (!process.env.ANTHROPIC_API_KEY?.trim()) return null;
  const doc = await prisma.document.findUnique({ where: { id: documentId }, include: { file: true } });
  if (!doc?.file || doc.scanStatus !== "CLEAN" || !/^(image\/(png|jpeg|gif|webp)|application\/pdf)$/.test(doc.file.mimeType)) return null;
  const { readDocumentBytes } = await import("./documents");
  const bytes = await readDocumentBytes(doc.file);
  if (!bytes || bytes.length > 4_500_000) return null;
  const { callTaxDocIdentity } = await import("@/lib/coetha-model");
  const { output, model } = await callTaxDocIdentity({ mediaType: doc.file.mimeType, base64: Buffer.from(bytes).toString("base64") });
  const lines: string[] = [];
  for (const t of output.taxpayers) if (["TAXPAYER", "SPOUSE", "BUSINESS"].includes(t.role)) lines.push(t.name);
  for (const i of output.ids) {
    const d4 = i.last4.replace(/\D/g, "").slice(-4);
    if (d4.length !== 4) continue;
    if (i.role === "TAXPAYER" || i.role === "SPOUSE") lines.push(`SSN XXX-XX-${d4}`);
    else if (i.role === "BUSINESS") lines.push(`EIN XX-XXX${d4}`);
  }
  const readable = output.readable && lines.length > 0;
  const text = lines.join("\n");
  await prisma.documentIdentityRead.create({ data: { documentId, readable, text: readable ? text : "", kind: output.kind.slice(0, 120), model } });
  await audit(prisma, { actorId: null, action: "tax_document_audit.identity_read", entityType: "Document", entityId: documentId, clientId: doc.clientId, details: { readable, kind: output.kind.slice(0, 120), model } });
  return readable ? text : null;
}

/** Whether the audit (or an ownership hold) hid this document, and what it was before. */
async function hiddenEarlier(documentId: string) {
  const d = await prisma.document.findUniqueOrThrow({ where: { id: documentId }, select: { visibility: true, ownershipHold: true, scanStatus: true } });
  if (d.visibility === "PUBLISHED") return null;
  const hold = d.ownershipHold as { visibilityBefore?: string } | null;
  if (hold) return { by: "hold" as const, before: hold.visibilityBefore ?? "STAFF_ONLY", clean: d.scanStatus === "CLEAN" };
  const earlier = await prisma.taxDocumentAuditItem.findFirst({ where: { documentId, visibilityBefore: "PUBLISHED", action: { startsWith: "Hidden" } }, orderBy: { createdAt: "asc" } });
  return earlier ? { by: "audit" as const, before: "PUBLISHED", clean: d.scanStatus === "CLEAN" } : null;
}

/** Puts back the access a document had before the audit or a hold hid it. Only on strong evidence. */
async function release(actor: Actor, documentId: string, why: string) {
  const h = await hiddenEarlier(documentId);
  if (!h) return null;
  if (h.by === "hold") await decideHeldDocument(actor, documentId, { moveTo: null });
  else if (h.clean) await prisma.document.update({ where: { id: documentId }, data: { visibility: "PUBLISHED", needsReview: false } });
  else return null;
  const d = await prisma.document.findUniqueOrThrow({ where: { id: documentId }, select: { clientId: true, visibility: true } });
  await audit(prisma, { actorId: actor.id, action: "tax_document_audit.released", entityType: "Document", entityId: documentId, clientId: d.clientId, details: { why, restoredVisibility: d.visibility } });
  return d.visibility === "PUBLISHED" ? "Released: visible to the client again" : "Hold cleared (it was staff-only before)";
}

async function auditOne(actor: Actor, runId: string, documentId: string, cache: object) {
  const before = await prisma.document.findUniqueOrThrow({ where: { id: documentId }, select: { visibility: true, publishAfterCheck: true, ownershipHold: true, clientId: true, year: true } });
  const visibilityBefore = before.publishAfterCheck ? "PUBLISHED" : before.visibility;
  // Pictures and scans: Coetha reads whose it is.
  let text = await documentTextById(documentId);
  let read = false;
  if (!text) { text = await identityText(documentId); read = !!text; }
  const v = await assessOwnership(documentId, cache as never, { text: text ?? undefined, includeFirmRecords: true });
  const by = "Tax document audit (Tabitha's authorization)";
  const how = read ? " (read by Coetha from the picture/scan)" : "";
  const base = { visibilityBefore, year: before.year };
  if (v.verdict === "OWNS") {
    const hashes = (v.printedIds ?? []).map(idHash);
    if (v.basis === "ID") {
      const released = await release(actor, documentId, "The SSN or EIN on it matches the one on file.");
      return record(actor, runId, documentId, "VERIFIED_ID", v.reason + how, { ...base, idHashes: hashes, action: released ?? "None needed" });
    }
    // Name only: stays as it is (hidden ones stay hidden until strong evidence, or your release).
    const still = await hiddenEarlier(documentId);
    return record(actor, runId, documentId, "VERIFIED_NAME", v.reason + how, { ...base, idHashes: hashes, action: still ? "Still hidden: name match only (release in bulk if you agree)" : "None needed" });
  }
  // Tabitha already decided where this document belongs: never held or moved again by the audit.
  const kept = v.verdict === "HOLD" || v.verdict === "MOVE" ? await prisma.auditLog.findFirst({ where: { action: "document.ownership_kept", entityId: documentId, clientId: before.clientId }, orderBy: { createdAt: "desc" }, select: { createdAt: true } }) : null;
  if (kept) return record(actor, runId, documentId, "VERIFIED_NAME", `Kept with this client by Tabitha's decision (${kept.createdAt.toISOString().slice(0, 10)}); the check found: ${v.verdict === "HOLD" ? v.reason : "another client's details"}`, { ...base, action: "None needed (your decision)" });
  // A document tied to a firm record (a signed 8879, a report, a notice) is never moved automatically.
  if (v.verdict === "MOVE" && !v.firmRecord) {
    await relocateDocument(actor, documentId, v.to, { accountId: v.accountId, proof: v.proof, by });
    return record(actor, runId, documentId, "MOVED", `Belongs to ${v.to.label}: ${v.proof.join(", ")}${how}.`, { ...base, action: `Moved to ${v.to.label} (staff-only until reviewed); removed from the wrong client`, movedToClientId: v.to.id, clientId: before.clientId });
  }
  if (v.verdict === "HOLD" || v.verdict === "MOVE") {
    const reason = v.verdict === "MOVE" ? `It looks like ${v.to.label}'s (${v.proof.join(", ")}), but it's tied to a firm record, so it isn't moved automatically.` : v.reason;
    const candidates = v.verdict === "MOVE" ? [{ id: v.to.id, label: v.to.label }] : v.candidates;
    if (!before.ownershipHold) await holdForOwnershipReview(actor, documentId, reason, candidates, by);
    else await hide(actor, documentId, reason); // already on hold, but published since: hidden again
    return record(actor, runId, documentId, "HELD", reason + how, { ...base, action: "Hidden; listed for your decision in Owner's Office → Coetha review → Documents held for ownership review" });
  }
  if (v.verdict === "EXCLUDED") return record(actor, runId, documentId, "SKIPPED", v.reason, base);
  // UNREADABLE or UNKNOWN: ownership can't be verified, so it stays hidden until resolved.
  return record(actor, runId, documentId, "HIDDEN_UNVERIFIED", v.verdict === "UNREADABLE" ? "It can't be read: no text, and Coetha couldn't read whose it is from the picture." : `Nothing printed on it names or identifies the client it's filed under${how}.`, base);
}

/**
 * After every document is checked: a name-only match whose SSN/EIN (last 4, hashed) is also printed
 * on the same client's returns for another tax year is strong evidence (the same taxpayer, year
 * after year). Those documents are upgraded, and released if the audit or a hold had hidden them.
 */
async function consistencyPass(actor: Actor, runId: string) {
  const items = await prisma.taxDocumentAuditItem.findMany({ where: { runId, outcome: { in: ["VERIFIED_ID", "VERIFIED_NAME", "VERIFIED_CONSISTENT"] } } });
  const byClient = new Map<string, typeof items>();
  for (const i of items) byClient.set(i.clientId, [...(byClient.get(i.clientId) ?? []), i]);
  let upgraded = 0;
  for (const list of byClient.values()) {
    const years = new Map<string, Set<number>>();
    for (const i of list) for (const h of i.idHashes) if (i.year) years.set(h, (years.get(h) ?? new Set()).add(i.year));
    for (const i of list) {
      if (i.outcome !== "VERIFIED_NAME") continue;
      if (!i.idHashes.some((h) => (years.get(h)?.size ?? 0) >= 2)) continue;
      const released = await release(actor, i.documentId, "The same SSN/EIN appears on this client's returns for two or more tax years.");
      await prisma.taxDocumentAuditItem.update({ where: { id: i.id }, data: { outcome: "VERIFIED_CONSISTENT", action: released ?? "None needed", detail: "The client's name is printed on it, and the same SSN/EIN appears on this client's returns for two or more tax years." } });
      upgraded++;
    }
  }
  return upgraded;
}

/** Name-only matches that an earlier check had hidden: released together when Tabitha agrees. */
export async function releaseNameOnlyVerified(actor: Actor) {
  await owner(actor);
  const run = await prisma.taxDocumentAuditRun.findFirst({ where: { finishedAt: { not: null } }, orderBy: { startedAt: "desc" } });
  if (!run) throw new ValidationError("Run the audit first.");
  const items = await prisma.taxDocumentAuditItem.findMany({ where: { runId: run.id, outcome: "VERIFIED_NAME", action: { startsWith: "Still hidden" } } });
  let released = 0;
  for (const i of items) {
    const r = await release(actor, i.documentId, "Tabitha released name-only verified documents after the audit.");
    if (r) {
      released++;
      await prisma.taxDocumentAuditItem.update({ where: { id: i.id }, data: { action: `${r} (by you)` } });
    }
  }
  await audit(prisma, { actorId: actor.id, action: "tax_document_audit.name_only_released", entityType: "TaxDocumentAuditRun", entityId: run.id, details: { released } });
  return released;
}

/** Portal logins whose person isn't named on the client record they open (possible wrong link). */
async function loginMismatches() {
  const access = await prisma.portalAccess.findMany({
    where: { revokedAt: null, portalUser: { active: true }, client: { archivedAt: null, documents: { some: scope(AUDIT_YEARS.from, AUDIT_YEARS.to) } } },
    select: {
      clientId: true,
      role: true,
      portalUser: { select: { email: true, name: true } },
      client: { select: { displayName: true, businessName: true, firstName: true, lastName: true, spouseFirstName: true, spouseLastName: true, email: true, spouseEmail: true, contacts: { select: { name: true, email: true } } } },
    },
  });
  const words = (s: string | null | undefined) => new Set((s ?? "").toLowerCase().replace(/[^a-z ]+/g, " ").split(/\s+/).filter((w) => w.length >= 3));
  const out: { clientId: string; client: string; login: string }[] = [];
  for (const a of access) {
    const c = a.client;
    const email = a.portalUser.email.toLowerCase();
    const knownEmails = [c.email, c.spouseEmail, ...c.contacts.map((x) => x.email)].filter(Boolean).map((e) => e!.toLowerCase());
    if (knownEmails.includes(email)) continue;
    const loginWords = words(a.portalUser.name);
    const names = [c.displayName, c.businessName, `${c.firstName ?? ""} ${c.lastName ?? ""}`, `${c.spouseFirstName ?? ""} ${c.spouseLastName ?? ""}`, ...c.contacts.map((x) => x.name)];
    const lastNames = [c.lastName, c.spouseLastName].filter(Boolean).map((n) => n!.toLowerCase());
    const matches = names.some((n) => [...words(n)].some((w) => loginWords.has(w) && (lastNames.includes(w) || !c.firstName)));
    if (!matches) out.push({ clientId: a.clientId, client: c.businessName || c.displayName, login: a.portalUser.name || "(no name)" });
  }
  return out;
}

/**
 * Possible confidentiality exposures: a document the audit moved to another client, or held because
 * it may be someone else's, that a client portal login opened (viewed or downloaded) while it was
 * filed under the wrong client. Taken from the document access log, which records every opening.
 */
async function exposures() {
  const items = await prisma.taxDocumentAuditItem.findMany({ where: { outcome: { in: ["MOVED", "HELD"] } }, orderBy: { createdAt: "asc" } });
  const firstByDoc = new Map<string, (typeof items)[number]>();
  for (const i of items) if (!firstByDoc.has(i.documentId)) firstByDoc.set(i.documentId, i);
  const docIds = [...firstByDoc.keys()];
  if (!docIds.length) return [];
  const logs = await prisma.documentAccessLog.findMany({ where: { documentId: { in: docIds }, portalUserId: { not: null }, action: { in: ["VIEW", "DOWNLOAD"] } }, orderBy: { createdAt: "asc" } });
  if (!logs.length) return [];
  const users = await prisma.portalUser.findMany({ where: { id: { in: [...new Set(logs.map((l) => l.portalUserId!))] } }, select: { id: true, name: true, email: true, access: { where: { revokedAt: null }, select: { clientId: true } } } });
  const userById = new Map(users.map((u) => [u.id, u]));
  const docs = await prisma.document.findMany({ where: { id: { in: docIds } }, select: { id: true, title: true, year: true, clientId: true } });
  const docById = new Map(docs.map((d) => [d.id, d]));
  const clientIds = [...new Set(items.flatMap((i) => [i.clientId, i.movedToClientId]).filter((x): x is string => !!x))];
  const names = new Map((await prisma.client.findMany({ where: { id: { in: clientIds } }, select: { id: true, displayName: true } })).map((c) => [c.id, c.displayName]));
  const out: { documentId: string; title: string; year: number | null; filedUnder: string; owner: string | null; viewer: string; viewerClientIds: string[]; action: string; at: Date; certain: boolean }[] = [];
  for (const l of logs) {
    const item = firstByDoc.get(l.documentId)!;
    // Only openings before the audit corrected or hid it.
    if (l.createdAt > item.createdAt) continue;
    const u = userById.get(l.portalUserId!);
    const owner = item.movedToClientId;
    const viewerClients = u?.access.map((a) => a.clientId) ?? [];
    // A login that also belongs to the true owner (e.g. a spouse on both records) isn't an exposure.
    if (owner && viewerClients.includes(owner)) continue;
    const d = docById.get(l.documentId);
    out.push({ documentId: l.documentId, title: d?.title ?? "(document)", year: d?.year ?? null, filedUnder: names.get(item.clientId) ?? "(client)", owner: owner ? names.get(owner) ?? null : null, viewer: u ? `${u.name ?? ""} <${u.email}>`.trim() : "(login removed)", viewerClientIds: viewerClients, action: l.action, at: l.createdAt, certain: !!owner });
  }
  return out;
}

/** The report for Tabitha's page. */
export async function taxDocumentAuditReport(actor: Actor) {
  await owner(actor);
  const run = await prisma.taxDocumentAuditRun.findFirst({ orderBy: { startedAt: "desc" } });
  if (!run) return { run: null, counts: {} as Record<string, number>, attention: [], byYear: [], loginMismatches: [], exposures: [], summary: null, inScope: await prisma.document.count({ where: scope(AUDIT_YEARS.from, AUDIT_YEARS.to) }) };
  const items = await prisma.taxDocumentAuditItem.findMany({ where: { runId: run.id }, orderBy: { createdAt: "asc" } });
  const counts: Record<string, number> = {};
  for (const i of items) counts[i.outcome] = (counts[i.outcome] ?? 0) + 1;
  const attentionItems = items.filter((i) => i.outcome === "MOVED" || i.outcome === "HELD" || i.outcome === "HIDDEN_UNVERIFIED");
  const docs = await prisma.document.findMany({ where: { id: { in: items.map((i) => i.documentId) } }, select: { id: true, title: true, year: true, docType: true, filingDocType: true, clientId: true, visibility: true, ownershipHold: true, client: { select: { displayName: true } } } });
  const docById = new Map(docs.map((d) => [d.id, d]));
  const clientIds = [...new Set(attentionItems.flatMap((i) => [i.clientId, i.movedToClientId]).filter((x): x is string => !!x))];
  const names = new Map((await prisma.client.findMany({ where: { id: { in: clientIds } }, select: { id: true, displayName: true } })).map((c) => [c.id, c.displayName]));
  const attention = attentionItems.map((i) => {
    const d = docById.get(i.documentId);
    return {
      ...i,
      title: d?.title ?? "(document)",
      year: d?.year ?? null,
      filedUnder: names.get(i.clientId) ?? "(client)",
      movedTo: i.movedToClientId ? names.get(i.movedToClientId) ?? null : null,
      nowVisible: d?.visibility === "PUBLISHED",
      stillHeld: !!d?.ownershipHold,
    };
  });
  const byYear = new Map<number, Record<string, number>>();
  for (const i of items) {
    const y = docById.get(i.documentId)?.year ?? 0;
    const r = byYear.get(y) ?? {};
    r[i.outcome] = (r[i.outcome] ?? 0) + 1;
    byYear.set(y, r);
  }
  return {
    run,
    counts,
    attention,
    byYear: [...byYear.entries()].sort((a, b) => a[0] - b[0]).map(([year, c]) => ({ year, ...c })),
    loginMismatches: await loginMismatches(),
    exposures: await exposures(),
    summary: {
      strong: (counts.VERIFIED_ID ?? 0) + (counts.VERIFIED_CONSISTENT ?? 0),
      nameOnly: counts.VERIFIED_NAME ?? 0,
      nameOnlyStillHidden: items.filter((i) => i.outcome === "VERIFIED_NAME" && i.action?.startsWith("Still hidden")).length,
      questionable: counts.HELD ?? 0,
      hidden: counts.HIDDEN_UNVERIFIED ?? 0,
      corrected: counts.MOVED ?? 0,
      released: items.filter((i) => i.action?.startsWith("Released") || i.action?.startsWith("Hold cleared")).length,
      notChecked: counts.SKIPPED ?? 0,
    },
    inScope: await prisma.document.count({ where: scope(run.fromYear, run.toYear) }),
  };
}

/** Whether the client announcement may go out: a finished audit with nothing still visible that's in question. */
export async function announcementAuditGate(): Promise<{ ok: boolean; reason: string | null }> {
  const run = await prisma.taxDocumentAuditRun.findFirst({ where: { finishedAt: { not: null } }, orderBy: { startedAt: "desc" } });
  if (!run) return { ok: false, reason: "The tax document audit hasn't finished yet (Owner's Office → Tax document audit)." };
  const newer = await prisma.document.count({ where: { ...scope(run.fromYear, run.toYear), createdAt: { gt: run.startedAt } } });
  if (newer) return { ok: false, reason: `${newer} tax document${newer === 1 ? " was" : "s were"} uploaded after the last audit. Run the audit again first.` };
  return { ok: true, reason: null };
}

/** The scheduled job's part: starts the first audit automatically, then continues any open run. */
export async function runScheduledTaxAudit(budgetMs: number) {
  const { ownerActor } = await import("./coetha-decisions");
  const actor = await ownerActor();
  if (!actor) return { skipped: "no owner" };
  // The first audit, and once again after this revision of the checks (preparer names, pictures,
  // conflicting and repeated identifiers), start on their own.
  const latest = await prisma.taxDocumentAuditRun.findFirst({ orderBy: { startedAt: "desc" } });
  if (!latest || (latest.finishedAt && latest.startedAt < AUDIT_REVISION_AT)) await startTaxDocumentAudit(actor, { scheduled: true });
  return continueTaxDocumentAudit(actor, { budgetMs });
}

/** Starts the background worker (up to 15 minutes of continuous checking). Never throws. */
export async function kickTaxAuditWorker() {
  const url = process.env.URL;
  const secret = process.env.CRON_SECRET;
  if (!url || !secret || process.env.VITEST) return false;
  if (!(await prisma.taxDocumentAuditRun.count({ where: { finishedAt: null } }))) return false;
  await fetch(`${url}/.netlify/functions/tax-audit-background`, { method: "POST", headers: { Authorization: `Bearer ${secret}` }, signal: AbortSignal.timeout(5000) }).catch(() => {});
  return true;
}

/** Why a hidden 2022–2025 tax document is hidden. */
export const HIDDEN_REASON = {
  RESTORABLE: "Hidden by the audit; can be restored",
  HELD_SELF_ID: "Held: this client's name is on it, but the SSN/EIN printed isn't the one on file for this client (often a spouse's or dependent's form, or an SSN missing from the client record); no other client's SSN/EIN is on it",
  HELD_OTHER_ID: "Held: an SSN or EIN printed on it is on file for ANOTHER client",
  HELD_MULTI: "Held: more than one client's name and SSN/EIN are on it, and nothing identifies the client it's filed under",
  HELD_NAME: "Held: another client's name is printed on it, and the client it's filed under isn't (no SSN/EIN proves whose it is)",
  HELD_OTHER: "Held for ownership review (other reason)",
  MOVED: "Moved to another client by the audit (staff-only until reviewed)",
  NOT_CLEAN: "Hidden by the audit, but the file hasn't passed the virus scan",
  STAFF_ONLY_BEFORE: "Staff-only before the audit (the audit didn't change it)",
} as const;
export type HiddenReason = keyof typeof HIDDEN_REASON;

/** The hold's rule, from the reason the ownership check wrote (document-ownership.ts assessOwnership). */
export function holdRule(reason: string): HiddenReason {
  if (/doesn't match the one on file for this client/.test(reason)) return "HELD_SELF_ID";
  if (/is the one on file for /.test(reason)) return "HELD_OTHER_ID";
  if (/More than one client's name and identifiers/.test(reason)) return "HELD_MULTI";
  if (/(is|are) named on this tax document/.test(reason)) return "HELD_NAME";
  return "HELD_OTHER";
}

/** Every 2022–2025 tax document not visible in the portal, and why. */
async function hiddenTaxDocuments() {
  const docs = await prisma.document.findMany({ where: { ...scope(AUDIT_YEARS.from, AUDIT_YEARS.to), visibility: "STAFF_ONLY" }, select: { id: true, title: true, year: true, clientId: true, scanStatus: true, ownershipHold: true, client: { select: { displayName: true } } } });
  const items = await prisma.taxDocumentAuditItem.findMany({ where: { documentId: { in: docs.map((d) => d.id) } }, orderBy: { createdAt: "asc" } });
  const byDoc = new Map<string, typeof items>();
  for (const i of items) byDoc.set(i.documentId, [...(byDoc.get(i.documentId) ?? []), i]);
  return docs.map((d) => {
    const list = byDoc.get(d.id) ?? [];
    const latest = list.at(-1);
    // What the audit found it as before it changed anything (its first record).
    const hiddenBy = list.find((i) => i.action?.startsWith("Hidden") && i.visibilityBefore === "PUBLISHED");
    const hold = d.ownershipHold as { reason?: string; visibilityBefore?: string } | null;
    let reason: HiddenReason;
    if (hold) reason = holdRule(hold.reason ?? "");
    else if (latest?.outcome === "MOVED" && latest.movedToClientId === d.clientId) reason = "MOVED";
    else if (hiddenBy) reason = d.scanStatus === "CLEAN" ? "RESTORABLE" : "NOT_CLEAN";
    else reason = "STAFF_ONLY_BEFORE";
    return { id: d.id, clientId: d.clientId, title: d.title, year: d.year, client: d.client?.displayName ?? "(client)", reason, holdBefore: hold?.visibilityBefore ?? null, detail: hold?.reason ?? latest?.detail ?? null };
  });
}

/** Counts of hidden documents by reason, and up to 40 examples of each held group (for the audit page). */
export async function hiddenBreakdown(actor: Actor) {
  await owner(actor);
  const all = await hiddenTaxDocuments();
  const counts = Object.fromEntries(Object.keys(HIDDEN_REASON).map((k) => [k, 0])) as Record<HiddenReason, number>;
  for (const d of all) counts[d.reason]++;
  const examples = Object.fromEntries((Object.keys(HIDDEN_REASON) as HiddenReason[]).filter((k) => k.startsWith("HELD")).map((k) => [k, all.filter((d) => d.reason === k).slice(0, 40)])) as Partial<Record<HiddenReason, typeof all>>;
  return { total: all.length, counts, examples };
}

/**
 * Tabitha's release of one held group: "this client's name is on it, but the SSN/EIN printed isn't
 * the one on file for this client, and no other client's SSN/EIN or name is on it". Each document
 * is checked again at release: it is released only if the check still finds exactly that (nothing
 * of another client's on it); anything else stays held. Released documents go back to what they
 * were before the hold, are recorded as kept by Tabitha, and later audit runs don't hold them again.
 */
export async function releaseSelfIdHolds(actor: Actor) {
  await owner(actor);
  const all = (await hiddenTaxDocuments()).filter((d) => d.reason === "HELD_SELF_ID");
  const cache = {};
  let released = 0, kept = 0;
  for (const d of all) {
    const v = await assessOwnership(d.id, cache as never, { includeFirmRecords: true });
    if (!(v.verdict === "HOLD" && holdRule(v.reason) === "HELD_SELF_ID")) { kept++; continue; }
    await decideHeldDocument(actor, d.id, { moveTo: null });
    await audit(prisma, { actorId: actor.id, action: "tax_document_audit.self_id_released", entityType: "Document", entityId: d.id, clientId: d.clientId, details: { reason: v.reason.slice(0, 300) } });
    released++;
  }
  await audit(prisma, { actorId: actor.id, action: "tax_document_audit.self_id_release_ran", entityType: "TaxDocumentAuditRun", entityId: "all", details: { released, kept } });
  return { released, kept };
}

/**
 * Tabitha's restore: every document the audit HID because it couldn't verify it (unreadable, nothing
 * identifying, or a name-only match) goes back exactly as it was before the audit, using the
 * visibility the audit recorded. Judged on each document's current state, not an older run's.
 * Never restored: documents moved to another client, documents on hold (another client's SSN, EIN or
 * name), and files not scanned clean. Nothing is deleted or moved here.
 */
export async function restoreAuditHidden(actor: Actor) {
  await owner(actor);
  const all = await hiddenTaxDocuments();
  let restored = 0;
  for (const d of all.filter((x) => x.reason === "RESTORABLE")) {
    await prisma.document.update({ where: { id: d.id }, data: { visibility: "PUBLISHED", needsReview: false, ownershipCheckedAt: new Date() } });
    await audit(prisma, { actorId: actor.id, action: "tax_document_audit.restored", entityType: "Document", entityId: d.id, clientId: d.clientId, details: { restoredVisibility: "PUBLISHED" } });
    restored++;
  }
  const count = (r: HiddenReason) => all.filter((d) => d.reason === r).length;
  const result = {
    restored,
    held: all.filter((d) => d.reason.startsWith("HELD")).length,
    moved: count("MOVED"),
    notClean: count("NOT_CLEAN"),
    staffOnlyBefore: count("STAFF_ONLY_BEFORE"),
  };
  await audit(prisma, { actorId: actor.id, action: "tax_document_audit.restore_ran", entityType: "TaxDocumentAuditRun", entityId: "all", details: result });
  return result;
}

/**
 * Tabitha's review list: every 2022–2025 tax document not visible in the portal, grouped by the
 * client it is filed under, with why it is hidden and the clients the check thinks it may belong to.
 */
export async function hiddenTaxReview(actor: Actor) {
  await owner(actor);
  const all = await hiddenTaxDocuments();
  const meta = await prisma.document.findMany({ where: { id: { in: all.map((d) => d.id) } }, select: { id: true, scanStatus: true, ownershipHold: true, client: { select: { businessName: true, displayName: true } } } });
  const byId = new Map(meta.map((m) => [m.id, m]));
  const groups = new Map<string, { clientId: string; client: string; docs: (Omit<(typeof all)[number], "client"> & { candidates: { id: string; label: string }[]; clean: boolean })[] }>();
  for (const d of all) {
    const m = byId.get(d.id);
    const hold = m?.ownershipHold as { candidates?: { id: string; label: string }[] } | null | undefined;
    const label = m?.client?.businessName || m?.client?.displayName || d.client;
    const g = groups.get(d.clientId) ?? { clientId: d.clientId, client: label, docs: [] };
    g.docs.push({ id: d.id, clientId: d.clientId, title: d.title, year: d.year, reason: d.reason, holdBefore: d.holdBefore, detail: d.detail, candidates: (hold?.candidates ?? []).filter((c) => c.id !== d.clientId), clean: m?.scanStatus === "CLEAN" });
    groups.set(d.clientId, g);
  }
  const list = [...groups.values()].sort((a, b) => a.client.localeCompare(b.client));
  for (const g of list) g.docs.sort((a, b) => (b.year ?? 0) - (a.year ?? 0) || a.title.localeCompare(b.title));
  return { total: all.length, groups: list };
}

/**
 * Hidden for reasons "Release all" never covers: never past the virus scan, staff-only by design
 * before the audit, or held because ANOTHER client may be on it (another client's SSN/EIN, more than
 * one client's identifiers, another client's name, or an ownership hold for another reason). Those
 * stay held for Tabitha's one-by-one review, so a bulk release can never show one client's
 * identifiers to another.
 */
export const MAY_SHOW_ANOTHER_CLIENT: HiddenReason[] = ["HELD_OTHER_ID", "HELD_MULTI", "HELD_NAME", "HELD_OTHER"];
export const NOT_RELEASED_BY_RELEASE_ALL: HiddenReason[] = ["NOT_CLEAN", "STAFF_ONLY_BEFORE", ...MAY_SHOW_ANOTHER_CLIENT];

/**
 * Tabitha's "Release all": every hidden 2022–2025 tax document that shows no other client (see
 * NOT_RELEASED_BY_RELEASE_ALL) goes to the portal of the client it is filed under, by the same release as her review (each audited, her
 * decision recorded so later audit runs don't hide it again; nothing deleted, no client notified).
 * Held files that may show another client, files that haven't passed the virus scan and files that
 * were staff-only before the audit are left as they are. Works within a time budget; press again.
 */
export async function releaseAllHiddenTaxDocuments(actor: Actor, opts: { budgetMs: number }) {
  await owner(actor);
  const started = Date.now();
  const eligible = (await hiddenTaxDocuments()).filter((d) => !NOT_RELEASED_BY_RELEASE_ALL.includes(d.reason));
  let released = 0;
  const skipped: string[] = [];
  for (const d of eligible) {
    if (Date.now() - started > opts.budgetMs) break;
    const r = await releaseTaxDocumentsAfterReview(actor, [d.id]);
    released += r.released;
    skipped.push(...r.skipped);
  }
  const remaining = (await hiddenTaxDocuments()).filter((d) => !NOT_RELEASED_BY_RELEASE_ALL.includes(d.reason)).length;
  return { released, remaining, skipped };
}

/**
 * Tabitha's release after review: each chosen document goes to the portal of the client it is filed
 * under, or, with moveTo, is moved to that client (same stored file, no duplicate) and released
 * there. Her decision is recorded, so later audit runs don't hide or move it again. A file that
 * hasn't passed the virus scan is never released. Nothing is deleted; no client is notified.
 */
export async function releaseTaxDocumentsAfterReview(actor: Actor, documentIds: string[], opts: { moveTo?: string | null } = {}) {
  await owner(actor);
  const ids = [...new Set(documentIds.filter(Boolean))];
  if (!ids.length) throw new ValidationError("Choose at least one document.");
  const to = opts.moveTo ? await prisma.client.findUnique({ where: { id: opts.moveTo }, select: { id: true, displayName: true, businessName: true } }) : null;
  if (opts.moveTo && !to) throw new ValidationError("Choose the client to move them to.");
  let released = 0, moved = 0, duplicates = 0;
  const skipped: string[] = [];
  for (const id of ids) {
    const d = await prisma.document.findFirst({ where: { id, ...scope(AUDIT_YEARS.from, AUDIT_YEARS.to) }, select: { id: true, title: true, clientId: true, visibility: true, scanStatus: true, ownershipHold: true } });
    if (!d) { skipped.push("a document that is no longer a 2022–2025 tax document on file"); continue; }
    if (d.scanStatus !== "CLEAN") { skipped.push(`“${d.title}” (it hasn't passed the virus scan)`); continue; }
    if (to && to.id !== d.clientId) {
      if (d.ownershipHold) await decideHeldDocument(actor, d.id, { moveTo: to.id });
      else await relocateDocument(actor, d.id, { id: to.id, label: to.businessName || to.displayName }, { proof: ["Tabitha's review"], by: "Tabitha" });
      const now = await prisma.document.findUnique({ where: { id: d.id }, select: { clientId: true, deletedAt: true } });
      // The right client already had the same file: this misfiled copy was removed, theirs stays.
      if (!now || now.deletedAt || now.clientId !== to.id) { duplicates++; continue; }
      moved++;
    } else if (d.ownershipHold) {
      await decideHeldDocument(actor, d.id, { moveTo: null });
    } else {
      await audit(prisma, { actorId: actor.id, action: "document.ownership_kept", entityType: "Document", entityId: d.id, clientId: d.clientId, details: { by: "Tabitha's review of hidden tax documents" } });
    }
    const after = await prisma.document.findUniqueOrThrow({ where: { id: d.id }, select: { clientId: true } });
    if (to) await audit(prisma, { actorId: actor.id, action: "document.ownership_kept", entityType: "Document", entityId: d.id, clientId: after.clientId, details: { by: "Tabitha's review of hidden tax documents (moved)" } });
    await prisma.document.update({ where: { id: d.id }, data: { visibility: "PUBLISHED", publishedAt: new Date(), needsReview: false, ownershipCheckedAt: new Date() } });
    await audit(prisma, { actorId: actor.id, action: "tax_document_audit.released_after_review", entityType: "Document", entityId: d.id, clientId: after.clientId, details: { title: d.title, filedUnder: d.clientId, movedTo: to && to.id !== d.clientId ? to.id : null } });
    released++;
  }
  return { released, moved, duplicates, skipped };
}
