import "server-only";
import { prisma } from "@/lib/prisma";
import { audit } from "@/lib/audit";
import type { Actor } from "@/lib/auth/actor";
import { ForbiddenError } from "@/lib/auth/actor";
import { ValidationError } from "./clients";

/**
 * Technical problems Coetha runs into (a step of her daily work that failed, an answer that couldn't
 * be finished, a tool that broke), kept for the developer so Tabitha never has to troubleshoot the
 * software. Each one is an audit entry (action PROBLEM) with a de-identified description; a
 * resolution is a second entry (RESOLVED). The same problem in the same place is recorded once a
 * day. Nothing here changes any books, and nothing leaves Client Connect.
 */
export const PROBLEM = "coetha.technical_problem";
export const RESOLVED = "coetha.technical_problem_resolved";

/** Long numbers, emails and phone numbers out (the description is for the developer, not about the client). */
export function deidentify(s: string, max = 600) {
  return s
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "[email]")
    .replace(/\b\d{3}[-.\s]\d{2}[-.\s]\d{4}\b/g, "[id]")
    .replace(/\(?\b\d{3}\)?[-.\s]\d{3}[-.\s]\d{4}\b/g, "[phone]")
    .replace(/\d{5,}/g, (m) => `…${m.slice(-4)}`)
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

const dayOf = (d: Date) => d.toISOString().slice(0, 10);

/**
 * Records one technical problem. `area` names where (e.g. "daily bookkeeping: reconcile"); `what`
 * says what failed. Returns the id of the open report for this problem (an existing one if it was
 * already recorded today).
 */
export async function recordTechnicalProblem(p: { clientId?: string | null; area: string; what: string; error?: unknown; by?: "COETHA" | "SYSTEM"; actorId?: string | null; now?: Date }) {
  const now = p.now ?? new Date();
  const area = deidentify(p.area, 120);
  const err = p.error instanceof Error ? `${p.error.name}: ${p.error.message}` : p.error != null ? String(p.error) : "";
  const key = `${p.clientId ?? "office"}|${area}|${dayOf(now)}`;
  const since = new Date(`${dayOf(now)}T00:00:00Z`);
  const same = await prisma.auditLog.findFirst({ where: { action: PROBLEM, entityId: key, createdAt: { gte: since } }, select: { id: true } });
  if (same) return same.id;
  const row = await audit(prisma, {
    actorId: p.actorId ?? null,
    action: PROBLEM,
    entityType: "TechnicalProblem",
    entityId: key,
    clientId: p.clientId ?? null,
    details: { area, what: deidentify(p.what), error: err ? deidentify(err, 400) : null, by: p.by ?? "SYSTEM", stack: p.error instanceof Error && p.error.stack ? deidentify(p.error.stack.split("\n").slice(1, 6).join(" | "), 600) : null },
  });
  return (row as { id?: string } | undefined)?.id ?? key;
}

/** A failure inside Coetha's automatic work: recorded, never thrown (the rest of her work goes on). */
export const noteFailure = (clientId: string | null, area: string) => async (error: unknown) => {
  await recordTechnicalProblem({ clientId, area, what: `This step of Coetha's automatic work failed and was skipped; it is tried again on the next run.`, error }).catch(() => {});
  return null;
};

async function owner(actor: Actor) {
  const { isPrimaryOwner } = await import("@/lib/auth/permissions");
  if (!(await isPrimaryOwner(actor.id))) throw new ForbiddenError("Only Tabitha sees the technical problem reports.");
}

/** Open (and recently resolved) problems, newest first, with the business name. */
export async function technicalProblems(actor: Actor, opts: { days?: number; clientId?: string } = {}) {
  await owner(actor);
  return listProblems(opts);
}

export async function listProblems(opts: { days?: number; clientId?: string } = {}) {
  const since = new Date(Date.now() - (opts.days ?? 30) * 86_400_000);
  const rows = await prisma.auditLog.findMany({ where: { action: PROBLEM, createdAt: { gte: since }, ...(opts.clientId ? { clientId: opts.clientId } : {}) }, orderBy: { createdAt: "desc" }, take: 500, select: { id: true, createdAt: true, clientId: true, details: true } });
  const done = await prisma.auditLog.findMany({ where: { action: RESOLVED, entityId: { in: rows.map((r) => r.id) } }, select: { entityId: true, createdAt: true, details: true } });
  const resolved = new Map(done.map((d) => [d.entityId, d]));
  const names = new Map((await prisma.client.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.clientId).filter((x): x is string => !!x))] } }, select: { id: true, displayName: true, businessName: true } })).map((c) => [c.id, c.businessName || c.displayName]));
  return rows.map((r) => {
    const d = (r.details ?? {}) as { area?: string; what?: string; error?: string | null; by?: string; stack?: string | null };
    const res = resolved.get(r.id);
    return { id: r.id, at: r.createdAt, clientId: r.clientId, client: r.clientId ? names.get(r.clientId) ?? "(client)" : "Office-wide", area: d.area ?? "", what: d.what ?? "", error: d.error ?? null, by: d.by ?? "SYSTEM", stack: d.stack ?? null, resolvedAt: res?.createdAt ?? null, resolution: (res?.details as { note?: string } | null)?.note ?? null };
  });
}

/** Marks a problem fixed (after a deploy), with what was done. */
export async function resolveTechnicalProblem(actor: Actor, id: string, note: string) {
  await owner(actor);
  const p = await prisma.auditLog.findFirst({ where: { id, action: PROBLEM }, select: { id: true, clientId: true } });
  if (!p) throw new ValidationError("That problem report wasn't found.");
  await audit(prisma, { actorId: actor.id, action: RESOLVED, entityType: "TechnicalProblem", entityId: p.id, clientId: p.clientId, details: { note: note.trim().slice(0, 500) || "Resolved." } });
}

/**
 * The diagnostic report for the developer: the open problems, grouped by where they happened, with
 * no business names (only a short reference) and nothing identifying. Tabitha copies it to send.
 */
export async function diagnosticReport(actor: Actor) {
  await owner(actor);
  const open = (await listProblems({ days: 30 })).filter((p) => !p.resolvedAt);
  const ref = (clientId: string | null) => (clientId ? `client …${clientId.slice(-6)}` : "office-wide");
  const lines = [`Client Connect diagnostic report · ${new Date().toISOString()} · ${open.length} open problem${open.length === 1 ? "" : "s"} (last 30 days)`, ""];
  const byArea = new Map<string, typeof open>();
  for (const p of open) byArea.set(p.area, [...(byArea.get(p.area) ?? []), p]);
  for (const [area, list] of byArea) {
    lines.push(`## ${area} (${list.length})`);
    for (const p of list.slice(0, 20)) lines.push(`- ${p.at.toISOString()} · ${ref(p.clientId)} · ${p.by} · ${p.what}${p.error ? ` · error: ${p.error}` : ""}${p.stack ? ` · at: ${p.stack}` : ""} · report ${p.id}`);
    lines.push("");
  }
  return lines.join("\n");
}

/** Coetha's tool: when something in the software (not the books) is broken. */
export const REPORT_PROBLEM_TOOL = {
  name: "report_technical_problem",
  description: "Record a TECHNICAL problem with Client Connect for the developer: a tool that errors, a page or control that doesn't work, data that should be there and isn't because of the software, a document the system can't read. Not for bookkeeping questions or missing client information. Describe what you tried, what happened and what you expected, without names, SSNs/EINs or account numbers. Tabitha doesn't troubleshoot it; tell her it's been reported and carry on with what you can do.",
  input_schema: {
    type: "object" as const,
    properties: {
      area: { type: "string", description: "Where: the tool or page, e.g. 'reconcile_accounts' or 'Statements page'" },
      what: { type: "string", description: "What you tried, what happened, what you expected" },
    },
    required: ["area", "what"],
  },
};

export async function runReportProblemTool(actor: Actor, clientId: string, input: unknown) {
  const q = (input && typeof input === "object" ? input : {}) as { area?: unknown; what?: unknown };
  const area = typeof q.area === "string" && q.area.trim() ? q.area : "";
  const what = typeof q.what === "string" && q.what.trim() ? q.what : "";
  if (!area || !what) return { recorded: false, problem: "Say where (area) and what happened (what)." };
  const id = await recordTechnicalProblem({ clientId, area: `Coetha: ${area}`, what, by: "COETHA", actorId: actor.id });
  return { recorded: true, id, note: "Recorded for the developer under Owner's Office → Technical problems. Tabitha doesn't need to do anything about it." };
}
