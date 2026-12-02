import "server-only";
import { prisma } from "@/lib/prisma";
import { audit } from "@/lib/audit";
import type { Actor } from "@/lib/auth/actor";
import { ForbiddenError } from "@/lib/auth/actor";
import { ValidationError } from "./clients";
import { assessOwnership, holdForOwnershipReview, relocateDocument } from "./document-ownership";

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

export type AuditOutcome = "VERIFIED_ID" | "VERIFIED_NAME" | "MOVED" | "HELD" | "HIDDEN_UNVERIFIED" | "SKIPPED";

export const OUTCOME_LABEL: Record<AuditOutcome, string> = {
  VERIFIED_ID: "Verified: SSN or EIN on the document matches the client",
  VERIFIED_NAME: "Verified by the name printed on the document (no SSN/EIN on file to compare)",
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

async function record(actor: Actor, runId: string, documentId: string, outcome: AuditOutcome, detail: string, extra: { action?: string; movedToClientId?: string | null; visibilityBefore?: string | null; clientId?: string } = {}) {
  const d = await prisma.document.findUnique({ where: { id: documentId }, select: { clientId: true, visibility: true } });
  let visibilityBefore = extra.visibilityBefore ?? d?.visibility ?? null;
  let action = extra.action ?? null;
  if (outcome === "HIDDEN_UNVERIFIED" && d) {
    visibilityBefore = await hide(actor, documentId, detail);
    action = visibilityBefore === "PUBLISHED" ? "Hidden from the client's portal" : "Already staff-only";
  }
  await prisma.taxDocumentAuditItem.upsert({
    where: { runId_documentId: { runId, documentId } },
    create: { runId, documentId, clientId: extra.clientId ?? d?.clientId ?? "", outcome, detail: detail.slice(0, 500), action, movedToClientId: extra.movedToClientId ?? null, visibilityBefore },
    update: {},
  });
}

async function auditOne(actor: Actor, runId: string, documentId: string, cache: object) {
  const before = await prisma.document.findUniqueOrThrow({ where: { id: documentId }, select: { visibility: true, publishAfterCheck: true, ownershipHold: true, clientId: true } });
  const visibilityBefore = before.publishAfterCheck ? "PUBLISHED" : before.visibility;
  const v = await assessOwnership(documentId, cache as never);
  const by = "Tax document audit (Tabitha's authorization)";
  if (v.verdict === "OWNS") return record(actor, runId, documentId, v.basis === "ID" ? "VERIFIED_ID" : "VERIFIED_NAME", v.reason, { action: "None needed", visibilityBefore });
  if (v.verdict === "MOVE") {
    await relocateDocument(actor, documentId, v.to, { accountId: v.accountId, proof: v.proof, by });
    return record(actor, runId, documentId, "MOVED", `Belongs to ${v.to.label}: ${v.proof.join(", ")}.`, { action: `Moved to ${v.to.label} (staff-only until reviewed); removed from the wrong client`, movedToClientId: v.to.id, visibilityBefore, clientId: before.clientId });
  }
  if (v.verdict === "HOLD") {
    if (!before.ownershipHold) await holdForOwnershipReview(actor, documentId, v.reason, v.candidates, by);
    else await hide(actor, documentId, v.reason); // already on hold, but published since: hidden again
    return record(actor, runId, documentId, "HELD", v.reason, { action: "Hidden; listed for your decision in Owner's Office → Coetha review → Documents held for ownership review", visibilityBefore });
  }
  if (v.verdict === "EXCLUDED") return record(actor, runId, documentId, "SKIPPED", v.reason, { visibilityBefore });
  // UNREADABLE or UNKNOWN: ownership can't be verified, so it stays hidden until resolved.
  return record(actor, runId, documentId, "HIDDEN_UNVERIFIED", v.verdict === "UNREADABLE" ? v.reason : "Nothing printed on it names or identifies the client it's filed under.");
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

/** The report for Tabitha's page. */
export async function taxDocumentAuditReport(actor: Actor) {
  await owner(actor);
  const run = await prisma.taxDocumentAuditRun.findFirst({ orderBy: { startedAt: "desc" } });
  if (!run) return { run: null, counts: {} as Record<string, number>, attention: [], byYear: [], loginMismatches: [], inScope: await prisma.document.count({ where: scope(AUDIT_YEARS.from, AUDIT_YEARS.to) }) };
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
  if (!(await prisma.taxDocumentAuditRun.count())) await startTaxDocumentAudit(actor, { scheduled: true });
  return continueTaxDocumentAudit(actor, { budgetMs });
}
