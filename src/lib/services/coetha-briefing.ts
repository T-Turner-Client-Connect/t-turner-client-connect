import "server-only";
import { createHash } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { audit } from "@/lib/audit";
import type { Actor } from "@/lib/auth/actor";

/**
 * Coetha's updates to Tabitha, one business at a time, in that business's own chat ("Coetha's
 * updates" on the Ask Coetha page). Tabitha answers there and Coetha carries on: the same
 * conversation, the same remembered decisions, the same tools and safeguards as any question.
 *
 * Each update says what Coetha finished since her last one, where each open month stands, and the
 * decisions only Tabitha can make, each with how to answer (reply in the chat, or a link to the
 * exact control). Nothing is decided, posted or sent by an update. Built from the records alone (no
 * AI call); posted when something changed, at most once a day unless a new decision appears.
 */
import { BRIEFING_CHAT } from "./coetha-chat";
export { BRIEFING_CHAT };
export const BRIEFING_POSTED = "coetha.briefing_posted";
/** Tabitha's answers and decisions: new work for Coetha's next pass over the business. */
export const DECISION_ACTIONS = ["business.tax_classification_set", "business.tax_election_recorded", "business.tax_election_cancelled", "business_owner.added", "business_owner.updated", "business_owner.archived", "coetha.memory_added", "coetha.memory_removed", "coetha.decisions_approved", "exceptions.approved", "ledger.rule_updated", "payroll.report_issue_resolved", "payroll.direct_posting_reviewed", "coetha.row_hold_released"];

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const monthName = (y: number, m: number) => `${MONTHS[m - 1]} ${y}`;
const todayCentral = (now: Date) => now.toLocaleDateString("en-CA", { timeZone: "America/Chicago" });

export type Decision = { key: string; text: string; answer: string };

/** The decisions only Tabitha can make for this business right now, each with how to answer. */
export async function decisionsNeeded(clientId: string, now = new Date()): Promise<Decision[]> {
  const base = `/bookkeeping/${clientId}`;
  const out: Decision[] = [];
  const { taxProfile } = await import("./tax-classification");
  const tp = await taxProfile(clientId, now).catch(() => null);
  if (tp && !tp.recorded) out.push({ key: "classification", text: "I don't have this business's tax classification on record, so owner withdrawals and owner pay stay under review.", answer: "Tell me how it files (for example \"it's a single-member LLC on Schedule C\") and I'll record it, or set it on the [Statements page](" + base + "/statements)." });

  const accounts = await prisma.bookkeepingAccount.findMany({ where: { clientId, active: true, parentAccountId: null, ownershipStatus: { notIn: ["VERIFIED"] } }, select: { nickname: true, institution: true, last4: true, ownershipStatus: true } });
  const unverified = accounts.filter((a) => a.ownershipStatus !== "NOT_CHECKED");
  if (unverified.length) out.push({ key: "accounts", text: `${unverified.length} bank or card account${unverified.length === 1 ? " isn't" : "s aren't"} verified as this business's (${unverified.slice(0, 3).map((a) => `${a.nickname || a.institution || "account"}${a.last4 ? ` ••${a.last4}` : ""}`).join(", ")}), so nothing from ${unverified.length === 1 ? "it" : "them"} posts.`, answer: `Tell me whose ${unverified.length === 1 ? "account it is" : "accounts they are"} and I'll check the evidence, or open [Banking](${base}/banking).` });

  // Rows Coetha couldn't post, by reason (the posting gate wrote why on each).
  const payrollOn = !!(await prisma.bookkeepingProfile.findUnique({ where: { clientId }, select: { payroll: true } }))?.payroll;
  const props = await prisma.coethaProposal.findMany({ where: { clientId, status: "PROPOSED", kind: "CATEGORY" }, select: { payload: true } });
  const reasons = new Map<string, number>();
  for (const p of props) {
    const r = (p.payload as { exception?: { reason?: string } } | null)?.exception?.reason;
    // Payroll holds are said once below, from the payroll evidence (not row by row here).
    if (r && !(payrollOn && r.startsWith("Payroll:"))) reasons.set(r.split(":")[0], (reasons.get(r.split(":")[0]) ?? 0) + 1);
  }
  // Transactions Coetha couldn't identify from the records (no confident category, nothing in her
  // notes or rules): she asks about each one by date, amount and description.
  const { DAILY_CONFIDENCE } = await import("./coetha-daily");
  const confident = new Set((await prisma.coethaProposal.findMany({ where: { clientId, status: "PROPOSED", kind: "CATEGORY", confidence: { gte: DAILY_CONFIDENCE }, bankTransactionId: { not: null } }, select: { bankTransactionId: true } })).map((p) => p.bankTransactionId!));
  // Payroll withdrawals aren't "unidentified": they're recorded from the payroll register (below).
  const { PAYROLL_DESC } = await import("./coetha-daily");
  const unclear = (await prisma.bankTransaction.findMany({ where: { clientId, status: "UNREVIEWED", flag: null, date: { lt: new Date(now.getTime() - 2 * 86_400_000) } }, orderBy: { date: "asc" }, take: 500, select: { id: true, date: true, amountCents: true, description: true } })).filter((r) => !confident.has(r.id) && !(payrollOn && r.amountCents < 0 && PAYROLL_DESC.test(r.description)));
  if (unclear.length) {
    const guesses = new Map((await prisma.coethaProposal.findMany({ where: { clientId, status: "PROPOSED", kind: "CATEGORY", bankTransactionId: { in: unclear.map((u) => u.id) } }, select: { bankTransactionId: true, payload: true } })).map((p) => [p.bankTransactionId!, (p.payload as { accountName?: string; accountCode?: string } | null) ?? null]));
    const usd = (c: number) => `${c < 0 ? "-" : ""}$${(Math.abs(c) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    const shown = [...unclear].sort((a, b) => Math.abs(b.amountCents) - Math.abs(a.amountCents)).slice(0, 5).sort((a, b) => a.date.getTime() - b.date.getTime());
    const list = shown.map((r) => { const g = guesses.get(r.id); return `${r.date.toISOString().slice(0, 10)} ${usd(r.amountCents)} "${r.description.slice(0, 60)}"${g?.accountName ? ` (my best guess: ${g.accountName}, not confident)` : ""}`; }).join("; ");
    out.push({ key: "unclear", text: `I couldn't identify ${unclear.length} transaction${unclear.length === 1 ? "" : "s"} from the records${unclear.length > shown.length ? `; the largest ${shown.length}` : ""}: ${list}.`, answer: "Tell me what each one is (for example \"the Zelle to J. Smith is contract labor\"); I'll post it, remember it for next time, and ask about the rest." });
  }
  const heldByYou = await prisma.bankTransaction.count({ where: { clientId, flag: "HELD", status: "UNREVIEWED" } });
  if (reasons.size) {
    const total = [...reasons.values()].reduce((a, b) => a + b, 0);
    out.push({ key: "exceptions", text: `${total} transaction${total === 1 ? "" : "s"} I categorized can't post yet: ${[...reasons.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([r, n]) => `${n} ${r.toLowerCase()}`).join("; ")}.`, answer: `Ask me "what's holding the transactions?" for each one and what I checked, or review them in [Exceptions](${base}/exceptions).` });
  }
  if (heldByYou) out.push({ key: "held", text: `${heldByYou} transaction${heldByYou === 1 ? " is" : "s are"} on hold at your instruction.`, answer: "Tell me when to release them and how to treat them." });

  const { payrollExceptions, payrollEvidenceGaps } = await import("./payroll-auto");
  if (payrollOn) {
    const { directPayrollPostings, describeDirectPostings, monthRange } = await import("./payroll-evidence");
    const direct = await directPayrollPostings(clientId).catch(() => []);
    if (direct.length) out.push({ key: "payroll_audit", text: `Payroll audit: ${describeDirectPostings(direct)}. The register records wages, withholdings, employer taxes and net pay separately, so ${direct.length === 1 ? "this entry is" : "these entries are"} either misclassified or would count the payroll twice.${direct.some((d) => d.owner) ? " Owner pay is recorded as wages only for an S corporation, so I'm holding further owner payroll until you confirm the business's tax classification for that period." : ""}`, answer: "Tell me the business's tax classification for that period and whether to keep those entries as posted or correct them to the register's split. I'll record your answer and prepare any correction." });
    const gaps = await payrollEvidenceGaps(clientId, now).catch(() => null);
    if (gaps?.missingMonths.length) out.push({ key: "payroll_reports", text: `I can't record ${gaps.missingRows} payroll withdrawal${gaps.missingRows === 1 ? "" : "s"} yet: no payroll report covers ${monthRange(gaps.missingMonths)}.`, answer: "If the report is already in the client's documents, tell me which file and I'll file it for those months (one register can cover the whole year). Otherwise I'll draft the request for your approval." });
    if (gaps?.unmatched.length) out.push({ key: "payroll_unmatched", text: `${gaps.unmatched.length} payroll withdrawal${gaps.unmatched.length === 1 ? " doesn't" : "s don't"} match a pay run on the register exactly (${gaps.unmatched.slice(0, 4).map((r) => `${r.date.toISOString().slice(0, 10)} $${(Math.abs(r.amountCents) / 100).toFixed(2)} "${r.description.slice(0, 40)}"`).join("; ")}).`, answer: "Tell me what each one covers (for example a quarterly tax payment or a garnishment) and I'll record it against the right liability." });
  }
  const pay = await payrollExceptions(clientId).catch(() => []);
  if (pay.length) out.push({ key: "payroll", text: `${pay.length} payroll item${pay.length === 1 ? "" : "s"} need${pay.length === 1 ? "s" : ""} a decision: ${pay.slice(0, 3).map((p) => `${p.title} (${p.reason.slice(0, 120)})`).join("; ")}.`, answer: `Ask me about them here, or open [Payroll](${base}/payroll).` });

  const drafts = await prisma.documentRequest.count({ where: { clientId, status: "DRAFT", askClient: true } });
  if (drafts) out.push({ key: "requests", text: `I drafted ${drafts} question${drafts === 1 ? "" : "s"} for the client about information I couldn't find in the records. Nothing has been sent.`, answer: `Review and send them from [Ask Client](${base}/ask-client), or tell me what to change.` });

  const waiting = await prisma.document.findMany({ where: { clientId, deletedAt: null, reviewStatus: "AWAITING_REVIEW", reportType: { not: null }, year: { not: null }, month: { not: null } }, select: { year: true, month: true }, distinct: ["year", "month"] });
  for (const w of waiting) out.push({ key: `statements:${w.year}-${w.month}`, text: `${monthName(w.year!, w.month!)} is reconciled and its Profit & Loss and Balance Sheet are ready for your approval.`, answer: `Look them over on the [Statements page](${base}/statements), then tell me "approve ${MONTHS[w.month! - 1]}" and I'll publish them, or tell me what to correct.` });

  return out;
}

/** Ended months of this year (and December of last year) that aren't finished, newest first, with what's left. */
async function openMonths(clientId: string, now: Date) {
  const { monthlyChecklist } = await import("./monthly-workflow");
  const today = todayCentral(now);
  const [y, m] = today.split("-").map(Number);
  const months: [number, number][] = [];
  for (let k = 1; k <= 12; k++) {
    const d = new Date(Date.UTC(y, m - 1 - k, 1));
    if (d.getUTCFullYear() < y - 1 || (d.getUTCFullYear() === y - 1 && d.getUTCMonth() !== 11)) break;
    months.push([d.getUTCFullYear(), d.getUTCMonth() + 1]);
  }
  const out: { y: number; m: number; percent: number; left: string[] }[] = [];
  for (const [yy, mm] of months) {
    const c = await monthlyChecklist(clientId, yy, mm, { today }).catch(() => null);
    if (!c || c.percent >= 100) continue;
    out.push({ y: yy, m: mm, percent: c.percent, left: c.items.filter((i) => i.state !== "DONE" && i.state !== "NA" && i.state !== "NOT_DUE").map((i) => `${i.label}: ${i.detail}`) });
  }
  return out;
}

/** What Coetha finished since `since`, from her own audit trail. */
async function doneSince(clientId: string, since: Date) {
  const logs = await prisma.auditLog.findMany({ where: { clientId, createdAt: { gt: since }, action: { in: ["coetha.daily_bookkeeping", "statements.auto_prepared", "statements.approved_and_published", "payroll.run_posted", "coetha.request_closed_from_records", "coetha.decisions_approved"] } }, select: { action: true, details: true } });
  let posted = 0, payroll = 0, closed = 0;
  const reconciled = new Set<string>(), prepared = new Set<string>(), published = new Set<string>();
  for (const l of logs) {
    const d = (l.details ?? {}) as { posted?: number; reconciled?: string[]; month?: string };
    if (l.action === "coetha.daily_bookkeeping") { posted += d.posted ?? 0; for (const r of d.reconciled ?? []) reconciled.add(r); }
    if (l.action === "statements.auto_prepared" && d.month) prepared.add(d.month);
    if (l.action === "statements.approved_and_published" && d.month) published.add(d.month);
    if (l.action === "payroll.run_posted") payroll++;
    if (l.action === "coetha.request_closed_from_records") closed++;
  }
  const label = (ym: string) => { const [a, b] = ym.split("-").map(Number); return monthName(a, b); };
  const out: string[] = [];
  if (posted) out.push(`Posted ${posted} supported transaction${posted === 1 ? "" : "s"}.`);
  if (payroll) out.push(`Recorded ${payroll} pay run${payroll === 1 ? "" : "s"} from the payroll reports.`);
  if (reconciled.size) out.push(`Reconciled ${[...reconciled].sort().map(label).join(", ")}.`);
  if (prepared.size) out.push(`Prepared the statements for ${[...prepared].sort().map(label).join(", ")}.`);
  if (published.size) out.push(`Published the approved statements for ${[...published].sort().map(label).join(", ")}.`);
  if (closed) out.push(`Closed ${closed} request${closed === 1 ? "" : "s"} the records already answered.`);
  return out;
}

/** The update itself: text, and what it's built from (for the inbox and for "has anything changed"). */
export async function clientBriefing(clientId: string, now = new Date(), since?: Date | null) {
  const last = since !== undefined ? since : (await prisma.auditLog.findFirst({ where: { clientId, action: BRIEFING_POSTED }, orderBy: { createdAt: "desc" }, select: { createdAt: true } }))?.createdAt ?? new Date(now.getTime() - 7 * 86_400_000);
  const [done, open, decisions] = await Promise.all([doneSince(clientId, last ?? new Date(0)), openMonths(clientId, now), decisionsNeeded(clientId, now)]);
  const lines: string[] = [];
  lines.push(done.length ? `**What I finished since my last update**\n${done.map((d) => `- ${d}`).join("\n")}` : "**What I finished since my last update**\n- Nothing new to post or reconcile since then.");
  lines.push(open.length ? `**Where the open months stand**\n${open.slice(0, 4).map((o) => `- ${monthName(o.y, o.m)}: ${o.percent}% complete. Still open: ${o.left.slice(0, 4).join("; ") || "final checks"}.`).join("\n")}${open.length > 4 ? `\n- ${open.length - 4} earlier month${open.length - 4 === 1 ? "" : "s"} also open; ask me for the list.` : ""}` : "**Where the open months stand**\n- Every ended month is complete.");
  lines.push(decisions.length ? `**What I need from you**\n${decisions.map((d, i) => `${i + 1}. ${d.text} ${d.answer}`).join("\n")}` : "**What I need from you**\n- Nothing right now. I'll keep working and let you know if anything comes up.");
  lines.push("Reply here with your answers; I'll record each decision, remember it for this business and carry on.");
  const fingerprint = createHash("sha256").update(JSON.stringify({ open: open.map((o) => [o.y, o.m, o.percent, o.left]), decisions: decisions.map((d) => d.text) })).digest("hex").slice(0, 24);
  return { text: lines.join("\n\n"), done, open, decisions, fingerprint };
}

/**
 * Posts the update in the business's "Coetha's updates" chat when something changed: new work done,
 * or different open months or decisions. At most once a day unless a new decision appeared.
 */
export async function postBriefing(clientId: string, opts: { now?: Date; force?: boolean } = {}) {
  const now = opts.now ?? new Date();
  const last = await prisma.auditLog.findFirst({ where: { clientId, action: BRIEFING_POSTED }, orderBy: { createdAt: "desc" }, select: { createdAt: true, details: true } });
  const b = await clientBriefing(clientId, now, last?.createdAt ?? null);
  const prev = (last?.details ?? {}) as { fingerprint?: string; decisions?: string[] };
  const newDecision = b.decisions.some((d) => !(prev.decisions ?? []).includes(d.key));
  const changed = prev.fingerprint !== b.fingerprint || b.done.length > 0;
  const recent = !!last && now.getTime() - last.createdAt.getTime() < 20 * 3600_000;
  if (!opts.force && (!changed || (recent && !newDecision))) return { posted: false as const };
  const msg = await prisma.coethaChatMessage.create({ data: { clientId, chatId: BRIEFING_CHAT, role: "COETHA", text: b.text, model: "update" } });
  await audit(prisma, { actorId: null, action: BRIEFING_POSTED, entityType: "CoethaChatMessage", entityId: msg.id, clientId, details: { fingerprint: b.fingerprint, decisions: b.decisions.map((d) => d.key), decisionCount: b.decisions.length, openMonths: b.open.map((o) => `${o.y}-${String(o.m).padStart(2, "0")}:${o.percent}`), done: b.done } });
  return { posted: true as const, messageId: msg.id, decisions: b.decisions.length };
}

/**
 * When Tabitha opens a business's conversation with Coetha, its update is brought up to date first
 * (if the last one is over an hour old), so she never waits for the scheduled pass. Only for
 * Tabitha, only for a business with books; a failure goes to IT and the page still opens.
 */
export async function refreshBriefingOnOpen(actor: Actor, clientId: string, now = new Date()) {
  const { isPrimaryOwner } = await import("@/lib/auth/permissions");
  if (!(await isPrimaryOwner(actor.id))) return null;
  if (!(await prisma.ledgerBook.count({ where: { clientId } }))) return null;
  const { optedOutClientIds } = await import("./coetha-opt-out");
  if ((await optedOutClientIds()).has(clientId)) return null;
  const last = await prisma.auditLog.findFirst({ where: { clientId, action: BRIEFING_POSTED }, orderBy: { createdAt: "desc" }, select: { createdAt: true } });
  if (last && now.getTime() - last.createdAt.getTime() < 3600_000) return null;
  const { noteFailure } = await import("./technical-reports");
  return postBriefing(clientId, { now }).catch(noteFailure(clientId, "Coetha's updates (on open)"));
}

/** Every bookkeeping business, the one updated longest ago first, within a time budget. */
export async function runBriefings(now = new Date(), opts: { budgetMs?: number; clientIds?: string[] } = {}) {
  const started = Date.now();
  const { officeBookClientIds } = await import("./ledger");
  const { optedOutClientIds } = await import("./coetha-opt-out");
  const out = await optedOutClientIds();
  const ids = (opts.clientIds ?? (await officeBookClientIds())).filter((id) => !out.has(id));
  const lastAt = new Map((await prisma.auditLog.groupBy({ by: ["clientId"], where: { clientId: { in: ids }, action: BRIEFING_POSTED }, _max: { createdAt: true } })).map((g) => [g.clientId, g._max.createdAt?.getTime() ?? 0]));
  ids.sort((a, b) => (lastAt.get(a) ?? 0) - (lastAt.get(b) ?? 0));
  let posted = 0, checked = 0;
  const { noteFailure } = await import("./technical-reports");
  for (const id of ids) {
    if (Date.now() - started > (opts.budgetMs ?? 5_000)) break;
    if (!(await prisma.ledgerBook.count({ where: { clientId: id } }))) continue;
    const r = await postBriefing(id, { now }).catch(noteFailure(id, "Coetha's updates"));
    checked++;
    if (r?.posted) posted++;
  }
  return { checked, posted };
}

/** Tabitha's Coetha inbox: every bookkeeping business, what Coetha needs, and the way into its chat. */
export async function coethaInbox(actor: Actor) {
  const { isPrimaryOwner } = await import("@/lib/auth/permissions");
  if (!(await isPrimaryOwner(actor.id))) throw new (await import("@/lib/auth/actor")).ForbiddenError("Only Tabitha sees Coetha's inbox.");
  const { officeBookClientIds } = await import("./ledger");
  const ids = await officeBookClientIds();
  const [clients, posts, unread, problems] = await Promise.all([
    prisma.client.findMany({ where: { id: { in: ids } }, select: { id: true, displayName: true, businessName: true } }),
    prisma.auditLog.findMany({ where: { clientId: { in: ids }, action: BRIEFING_POSTED }, orderBy: { createdAt: "desc" }, distinct: ["clientId"], select: { clientId: true, createdAt: true, details: true } }),
    prisma.coethaChatMessage.groupBy({ by: ["clientId"], where: { clientId: { in: ids }, chatId: BRIEFING_CHAT, role: "COETHA", createdAt: { gt: new Date(Date.now() - 7 * 86_400_000) } }, _max: { createdAt: true } }),
    prisma.auditLog.groupBy({ by: ["clientId"], where: { clientId: { in: ids }, action: "coetha.technical_problem", createdAt: { gt: new Date(Date.now() - 7 * 86_400_000) } }, _count: { _all: true } }),
  ]);
  const replied = new Map((await prisma.coethaChatMessage.groupBy({ by: ["clientId"], where: { clientId: { in: ids }, chatId: BRIEFING_CHAT, role: "USER" }, _max: { createdAt: true } })).map((g) => [g.clientId, g._max.createdAt]));
  const post = new Map(posts.map((p) => [p.clientId!, p]));
  const latest = new Map(unread.map((u) => [u.clientId, u._max.createdAt]));
  const probs = new Map(problems.map((p) => [p.clientId!, p._count._all]));
  return clients.map((c) => {
    const p = post.get(c.id);
    const d = (p?.details ?? {}) as { decisionCount?: number; openMonths?: string[]; done?: string[] };
    const lastUpdate = latest.get(c.id) ?? null;
    const lastReply = replied.get(c.id) ?? null;
    return {
      clientId: c.id, name: c.businessName || c.displayName,
      decisions: d.decisionCount ?? 0, openMonths: d.openMonths ?? [], done: d.done ?? [],
      updatedAt: p?.createdAt ?? null,
      awaitingReply: !!lastUpdate && (d.decisionCount ?? 0) > 0 && (!lastReply || lastReply < lastUpdate),
      technical: probs.get(c.id) ?? 0,
      href: `/bookkeeping/${c.id}/coetha/ask?chat=${BRIEFING_CHAT}`,
    };
  }).sort((a, b) => Number(b.awaitingReply) - Number(a.awaitingReply) || b.decisions - a.decisions || a.name.localeCompare(b.name));
}
