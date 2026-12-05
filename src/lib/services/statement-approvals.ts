import "server-only";
import { prisma } from "@/lib/prisma";
import { audit } from "@/lib/audit";
import type { Actor } from "@/lib/auth/actor";
import { ForbiddenError } from "@/lib/auth/actor";
import { ValidationError } from "./clients";
import { approveReport, isReportApprover, requestReportChanges, submitReportForReview, uploadMonthlyReport } from "./bookkeeping-clients";
import { notifyClientUsers } from "./documents";

/**
 * Monthly financial statements, end to end, with one decision by Tabitha:
 * Coetha builds the month's Profit & Loss, Balance Sheet and Financial Statements Package from the
 * books, and once the month is reconciled they go to the Owner's Office approval queue on their own.
 * One Approve finalizes the package, publishes all three to that client's portal under the month,
 * notifies the client once and keeps the approval record. Returning a month sends it back to Coetha;
 * nothing returned is published, and she submits a corrected version once the books change.
 */

const STATEMENT_TYPES = ["PROFIT_AND_LOSS", "BALANCE_SHEET", "FINANCIAL_PACKET"] as const;
const ym = (y: number, m: number) => `${y}-${String(m).padStart(2, "0")}`;
const monthEnd = (y: number, m: number) => new Date(Date.UTC(y, m, 0));

/** Whether every bank and card account on the books is reconciled for the month (a matching statement, approved). */
export async function monthReconciled(clientId: string, y: number, m: number) {
  const accounts = await prisma.bookkeepingAccount.findMany({ where: { clientId, active: true, monitored: true, parentAccountId: null }, select: { id: true, institution: true, nickname: true, last4: true } });
  if (!accounts.length) return { ok: false, missing: ["No bank or card account is set up for this business's books."] };
  const done = new Set((await prisma.accountReconciliation.findMany({ where: { clientId, year: y, month: m, status: "APPROVED", bookkeepingAccountId: { in: accounts.map((a) => a.id) } }, select: { bookkeepingAccountId: true } })).map((r) => r.bookkeepingAccountId));
  const missing = accounts.filter((a) => !done.has(a.id)).map((a) => `${a.nickname || a.institution}${a.last4 ? ` ••${a.last4}` : ""} isn't reconciled for ${ym(y, m)}.`);
  const waiting = await prisma.bankTransaction.count({ where: { clientId, date: { gte: new Date(Date.UTC(y, m - 1, 1)), lte: monthEnd(y, m) }, status: "UNREVIEWED" } });
  if (waiting) missing.push(`${waiting} bank row${waiting === 1 ? "" : "s"} in ${ym(y, m)} not posted yet.`);
  return { ok: missing.length === 0, missing };
}

async function currentStatements(clientId: string, y: number, m: number) {
  const docs = await prisma.document.findMany({
    where: { clientId, year: y, month: m, deletedAt: null, supersededAt: null, category: "BOOKKEEPING", reportType: { in: [...STATEMENT_TYPES] }, OR: [{ reportPeriodType: "MONTH" }, { reportPeriodType: null }] },
    orderBy: { createdAt: "desc" },
  });
  const by = new Map<string, (typeof docs)[number]>();
  for (const d of docs) if (!by.has(d.reportType!)) by.set(d.reportType!, d);
  return by;
}

/**
 * Coetha's submission: the month's current drafts go to the approval queue only when the month is
 * reconciled, all three statements are built from the books as they stand, and they passed the scan.
 */
export async function submitMonthIfReady(owner: Actor, clientId: string, y: number, m: number) {
  const docs = await currentStatements(clientId, y, m);
  if (STATEMENT_TYPES.some((t) => !docs.has(t))) return { submitted: false, reason: "Statements not built yet." };
  const all = STATEMENT_TYPES.map((t) => docs.get(t)!);
  if (all.some((d) => d.visibility === "PUBLISHED" || d.reviewStatus === "APPROVED")) return { submitted: false, reason: "Already approved." };
  if (all.every((d) => d.reviewStatus === "AWAITING_REVIEW")) return { submitted: false, reason: "Already in the approval queue." };
  const packet = docs.get("FINANCIAL_PACKET")!;
  const lastChange = await prisma.journalEntry.findFirst({ where: { clientId, date: { lte: monthEnd(y, m) } }, orderBy: { createdAt: "desc" }, select: { createdAt: true } });
  if (lastChange && packet.createdAt < lastChange.createdAt) return { submitted: false, reason: "The books changed after these were built; Coetha rebuilds them first." };
  if (packet.reviewStatus === "CHANGES_REQUESTED") return { submitted: false, reason: "Returned by Tabitha; waiting for Coetha's correction." };
  const rec = await monthReconciled(clientId, y, m);
  if (!rec.ok) return { submitted: false, reason: rec.missing.join(" ") };
  const unscanned = all.filter((d) => d.scanStatus !== "CLEAN");
  if (unscanned.length) return { submitted: false, reason: "The statement files haven't passed the malware scan yet." };
  for (const d of all) if (d.reviewStatus !== "AWAITING_REVIEW") await submitReportForReview(owner, d.id);
  await audit(prisma, { actorId: owner.id, action: "statements.submitted_for_approval", entityType: "Client", entityId: clientId, clientId, details: { month: ym(y, m), documents: all.map((d) => ({ id: d.id, type: d.reportType, version: d.version })) } });
  return { submitted: true, reason: null };
}

/** The Owner's Office approval queue: one row per business and month, with the three statements in it. */
export async function statementApprovalQueue(actor: Actor) {
  if (!(await isReportApprover(actor))) throw new ForbiddenError("Only Tabitha approves financial statements.");
  const docs = await prisma.document.findMany({
    where: { deletedAt: null, supersededAt: null, category: "BOOKKEEPING", reportType: { in: [...STATEMENT_TYPES] }, reviewStatus: "AWAITING_REVIEW", visibility: "STAFF_ONLY", OR: [{ reportPeriodType: "MONTH" }, { reportPeriodType: null }] },
    include: { client: { select: { id: true, displayName: true, businessName: true } } },
    orderBy: [{ year: "asc" }, { month: "asc" }],
  });
  const groups = new Map<string, { clientId: string; client: string; year: number; month: number; submittedAt: Date | null; docs: { id: string; reportType: string; version: number | null; title: string }[] }>();
  for (const d of docs) {
    const k = `${d.clientId}:${d.year}:${d.month}`;
    const g = groups.get(k) ?? { clientId: d.clientId, client: d.client.businessName || d.client.displayName, year: d.year!, month: d.month!, submittedAt: d.submittedForReviewAt, docs: [] };
    g.docs.push({ id: d.id, reportType: d.reportType!, version: d.version, title: d.title });
    groups.set(k, g);
  }
  // How each month was reconciled: the bank's statement, or bank records where the bank supplies none.
  const out = [];
  for (const g of groups.values()) {
    const recs = await prisma.accountReconciliation.findMany({ where: { clientId: g.clientId, year: g.year, month: g.month, status: "APPROVED" }, select: { balanceSource: true, bookkeepingAccount: { select: { institution: true, nickname: true, last4: true } } } });
    const byRecords = recs.filter((r) => r.balanceSource === "BANK_RECORDS").map((r) => `${r.bookkeepingAccount.nickname || r.bookkeepingAccount.institution}${r.bookkeepingAccount.last4 ? ` ••${r.bookkeepingAccount.last4}` : ""}`);
    out.push({ ...g, basis: byRecords.length ? `Reconciled to bank records (no statement) for ${byRecords.join(", ")}; ${recs.length - byRecords.length ? "the other accounts to their statements" : "no statement was available"}.` : "Reconciled to the bank's statements." });
  }
  return out.sort((a, b) => a.client.localeCompare(b.client) || a.year - b.year || a.month - b.month);
}

/**
 * Tabitha's Approve: finalizes the package (the same figures, without the draft marking), approves
 * and publishes the P&L, Balance Sheet and package to that client's portal under the month, sends
 * the client one notice, and records the approval. Refused if the books changed after the
 * statements were built or the month is no longer reconciled.
 */
export async function approveMonthStatements(actor: Actor, clientId: string, y: number, m: number) {
  if (!(await isReportApprover(actor))) throw new ForbiddenError("Only Tabitha approves financial statements.");
  const docs = await currentStatements(clientId, y, m);
  const all = STATEMENT_TYPES.map((t) => docs.get(t)).filter((d): d is NonNullable<typeof d> => !!d);
  if (all.length !== STATEMENT_TYPES.length || all.some((d) => d.reviewStatus !== "AWAITING_REVIEW")) throw new ValidationError("This month's statements aren't waiting for your approval.");
  const lastChange = await prisma.journalEntry.findFirst({ where: { clientId, date: { lte: monthEnd(y, m) } }, orderBy: { createdAt: "desc" }, select: { createdAt: true } });
  if (lastChange && docs.get("FINANCIAL_PACKET")!.createdAt < lastChange.createdAt) throw new ValidationError("The books changed after these statements were built. Coetha is rebuilding them; nothing was published.");
  const rec = await monthReconciled(clientId, y, m);
  if (!rec.ok) throw new ValidationError(`This month isn't reconciled any more: ${rec.missing.join(" ")} Nothing was published.`);

  // Finalize the package: the same statements from the same books, without the draft marking.
  const draft = docs.get("FINANCIAL_PACKET")!;
  const { booksPackagePdf } = await import("./client-statements");
  const { pdf: bytes } = await booksPackagePdf(clientId, y, m, { draft: false });
  const final = await uploadMonthlyReport(actor, { clientId, year: y, month: m, reportType: "FINANCIAL_PACKET", periodType: "MONTH", basis: draft.reportBasis, bytes, originalName: `financial-statements-${ym(y, m)}.pdf`, replacesId: draft.id });
  const finalDoc = await prisma.document.findUniqueOrThrow({ where: { id: final.document.id } });
  if (finalDoc.scanStatus !== "CLEAN") throw new ValidationError("The final package hasn't passed the malware scan yet, so nothing was published. Approve again once the scan passes.");
  await submitReportForReview(actor, finalDoc.id);

  const ids = [docs.get("PROFIT_AND_LOSS")!.id, docs.get("BALANCE_SHEET")!.id, finalDoc.id];
  for (const id of ids) await approveReport(actor, id, { notify: false });
  await notifyClientUsers(clientId, "NEW_DOCUMENT", finalDoc.id, "BOOKKEEPING");
  await audit(prisma, { actorId: actor.id, action: "statements.approved_and_published", entityType: "Client", entityId: clientId, clientId, details: { month: ym(y, m), documents: ids, draftPackage: draft.id } });
  return { published: ids.length, month: ym(y, m) };
}

/** Tabitha's Return: back to Coetha for correction; nothing is published. */
export async function returnMonthStatements(actor: Actor, clientId: string, y: number, m: number, note: string) {
  if (!(await isReportApprover(actor))) throw new ForbiddenError("Only Tabitha approves financial statements.");
  if (!note.trim()) throw new ValidationError("Say what Coetha needs to correct.");
  const docs = await currentStatements(clientId, y, m);
  const all = STATEMENT_TYPES.map((t) => docs.get(t)).filter((d): d is NonNullable<typeof d> => !!d && d.reviewStatus === "AWAITING_REVIEW");
  if (!all.length) throw new ValidationError("This month's statements aren't waiting for your approval.");
  for (const d of all) await requestReportChanges(actor, d.id, note);
  await audit(prisma, { actorId: actor.id, action: "statements.returned_to_coetha", entityType: "Client", entityId: clientId, clientId, details: { month: ym(y, m), note: note.trim().slice(0, 1000), documents: all.map((d) => d.id) } });
  return { returned: all.length };
}

/** The Owner's Office completion dashboard: every bookkeeping client, where its books stand. */
export async function completionDashboard(actor: Actor, today = new Date().toLocaleDateString("en-CA", { timeZone: "America/Chicago" })) {
  if (!(await isReportApprover(actor))) throw new ForbiddenError("Only Tabitha sees the completion dashboard.");
  const profiles = await prisma.bookkeepingProfile.findMany({ where: { active: true, client: { archivedAt: null } }, select: { clientId: true, frequency: true, client: { select: { displayName: true, businessName: true, ledgerBook: { select: { clientId: true } } } } } });
  const [ty, tm] = today.split("-").map(Number);
  const year = ty;
  const ended = tm - 1; // months of this year that have ended
  const rows = [];
  for (const p of profiles) {
    const clientId = p.clientId;
    const docs = await prisma.document.findMany({ where: { clientId, year: { gte: year - 1 }, deletedAt: null, supersededAt: null, category: "BOOKKEEPING", reportType: "FINANCIAL_PACKET" }, select: { year: true, month: true, reviewStatus: true, visibility: true, reviewNote: true } });
    const published = docs.filter((d) => d.visibility === "PUBLISHED").map((d) => ym(d.year!, d.month!)).sort();
    const awaiting = docs.filter((d) => d.reviewStatus === "AWAITING_REVIEW" && d.visibility !== "PUBLISHED").map((d) => ym(d.year!, d.month!)).sort();
    const returned = docs.filter((d) => d.reviewStatus === "CHANGES_REQUESTED").map((d) => ({ month: ym(d.year!, d.month!), note: d.reviewNote }));
    const recs = await prisma.accountReconciliation.findMany({ where: { clientId, year }, select: { month: true, status: true, bookkeepingAccountId: true } });
    const reconciledMonths: string[] = [];
    const openMonths: string[] = [];
    for (let m = 1; m <= ended; m++) {
      if (p.frequency === "QUARTERLY" && m % 3 !== 0) continue;
      if ((await monthReconciled(clientId, year, m)).ok) reconciledMonths.push(ym(year, m));
      else openMonths.push(ym(year, m));
    }
    const verified = await prisma.bookkeepingAccount.count({ where: { clientId, active: true, monitored: true, parentAccountId: null, ownershipStatus: "VERIFIED" } });
    const accounts = await prisma.bookkeepingAccount.count({ where: { clientId, active: true, monitored: true, parentAccountId: null } });
    const feeds = await prisma.bankConnection.count({ where: { clientId, status: { not: "DISCONNECTED" } } });
    const waiting = await prisma.bankTransaction.count({ where: { clientId, status: "UNREVIEWED" } });
    rows.push({
      clientId, client: p.client.businessName || p.client.displayName, books: !!p.client.ledgerBook, feeds, accounts, verified, waiting,
      reconciledMonths, openMonths, published, awaiting, returned,
      exceptions: recs.filter((r) => r.status === "EXCEPTION").length,
      complete: ended > 0 && openMonths.length === 0 && reconciledMonths.every((x) => published.includes(x)),
    });
  }
  rows.sort((a, b) => Number(a.complete) - Number(b.complete) || a.client.localeCompare(b.client));
  return { year, endedMonths: ended, rows, totals: { clients: rows.length, complete: rows.filter((r) => r.complete).length, awaiting: rows.reduce((n, r) => n + r.awaiting.length, 0), published: rows.reduce((n, r) => n + r.published.length, 0) } };
}
