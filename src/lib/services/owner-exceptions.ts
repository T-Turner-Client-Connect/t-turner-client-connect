import "server-only";
import { prisma } from "@/lib/prisma";
import type { Actor } from "@/lib/auth/actor";
import { ForbiddenError } from "@/lib/auth/actor";
import { isReportApprover } from "./bookkeeping-clients";
import { DAILY_CONFIDENCE } from "./coetha-daily";

/**
 * The Owner's Office exception dashboard: only what Coetha couldn't resolve from verified records
 * and the business's established rules, for every business the office keeps books for. Each item
 * says why it needs Tabitha and what Coetha already checked. Routine work isn't listed: it posts on
 * its own under the standing authorization, and an exception never holds up the rest.
 */
export async function ownerExceptions(actor: Actor) {
  if (!(await isReportApprover(actor))) throw new ForbiddenError("Only Tabitha sees the exception dashboard.");
  const { officeBookClientIds } = await import("./ledger");
  const ids = await officeBookClientIds();
  const clients = new Map((await prisma.client.findMany({ where: { id: { in: ids } }, select: { id: true, displayName: true, businessName: true } })).map((c) => [c.id, c.businessName || c.displayName]));

  // 1. Transactions Coetha classified but held as exceptions (duplicates, unidentified transfers, missing documentation, judgment).
  const heldProps = await prisma.coethaProposal.findMany({ where: { clientId: { in: ids }, status: "PROPOSED", kind: "CATEGORY", confidence: { gte: DAILY_CONFIDENCE } }, orderBy: { createdAt: "asc" }, take: 2000, select: { id: true, clientId: true, payload: true, bankTransactionId: true } });
  const rows = new Map((await prisma.bankTransaction.findMany({ where: { id: { in: heldProps.map((p) => p.bankTransactionId!).filter(Boolean) }, status: "UNREVIEWED" }, select: { id: true, date: true, amountCents: true, description: true } })).map((r) => [r.id, r]));
  const held = heldProps.flatMap((p) => {
    const r = p.bankTransactionId ? rows.get(p.bankTransactionId) : null;
    const ex = (p.payload as { exception?: { reason: string; checked?: string[] } }).exception;
    if (!r || !ex?.reason) return [];
    const pl = p.payload as { accountCode?: string; accountName?: string };
    return [{ id: p.id, clientId: p.clientId, client: clients.get(p.clientId) ?? "", date: r.date, amountCents: r.amountCents, description: r.description, proposed: pl.accountCode ? `${pl.accountCode} ${pl.accountName ?? ""}` : null, reason: ex.reason, checked: ex.checked ?? [] }];
  });

  // 2. Uncertain classifications: Coetha's proposals below her posting confidence.
  const uncertainProps = await prisma.coethaProposal.findMany({ where: { clientId: { in: ids }, status: "PROPOSED", kind: "CATEGORY", confidence: { lt: DAILY_CONFIDENCE } }, orderBy: { createdAt: "asc" }, take: 300, select: { id: true, clientId: true, confidence: true, reason: true, payload: true, bankTransactionId: true } });
  const uRows = new Map((await prisma.bankTransaction.findMany({ where: { id: { in: uncertainProps.map((p) => p.bankTransactionId!).filter(Boolean) }, status: "UNREVIEWED" }, select: { id: true, date: true, amountCents: true, description: true } })).map((r) => [r.id, r]));
  const uncertain = uncertainProps.flatMap((p) => {
    const r = p.bankTransactionId ? uRows.get(p.bankTransactionId) : null;
    if (!r) return [];
    const pl = p.payload as { accountCode?: string; accountName?: string };
    return [{ id: p.id, clientId: p.clientId, client: clients.get(p.clientId) ?? "", date: r.date, amountCents: r.amountCents, description: r.description, proposed: pl.accountCode ? `${pl.accountCode} ${pl.accountName ?? ""}` : null, confidence: p.confidence, reason: p.reason }];
  });

  // 3. Bank rows flagged as possible duplicates or changed after posting.
  const flagged = (await prisma.bankTransaction.findMany({ where: { clientId: { in: ids }, flag: { not: null }, status: "UNREVIEWED" }, orderBy: { date: "asc" }, take: 200, select: { id: true, clientId: true, date: true, amountCents: true, description: true, flag: true, flagNote: true } })).map((r) => ({ ...r, client: clients.get(r.clientId) ?? "" }));

  // 4. Reconciliation discrepancies: a statement that doesn't agree with the books.
  const discrepancies = (await prisma.accountReconciliation.findMany({ where: { clientId: { in: ids }, status: { not: "APPROVED" }, differenceCents: { not: 0 }, NOT: { differenceCents: null } }, orderBy: [{ year: "asc" }, { month: "asc" }], take: 100, select: { id: true, clientId: true, year: true, month: true, differenceCents: true, status: true, bookkeepingAccount: { select: { institution: true, nickname: true, last4: true } } } })).map((r) => ({ ...r, client: clients.get(r.clientId) ?? "" }));

  // 5. Accounts that can't be posted yet: not verified from a statement, with the latest retrieval reason.
  const unverifiedAccts = await prisma.bookkeepingAccount.findMany({ where: { clientId: { in: ids }, active: true, monitored: true, parentAccountId: null, ownershipStatus: { not: "VERIFIED" } }, select: { id: true, clientId: true, institution: true, nickname: true, last4: true, ownershipStatus: true, ownershipNote: true, ledgerAccountId: true } });
  const unverified = [];
  for (const a of unverifiedAccts) {
    const last = await prisma.auditLog.findFirst({ where: { entityId: a.id, action: { in: ["coetha.statement_unavailable", "coetha.year_end_unreadable", "coetha.gl_mismatch_unresolved"] } }, orderBy: { createdAt: "desc" }, select: { createdAt: true, details: true } });
    const waiting = a.ledgerAccountId ? await prisma.bankTransaction.count({ where: { clientId: a.clientId, status: "UNREVIEWED", accountId: a.ledgerAccountId } }) : null;
    unverified.push({ ...a, client: clients.get(a.clientId) ?? "", lastReason: last ? (last.details as { reason?: string }).reason ?? null : null, lastAt: last?.createdAt ?? null, waiting });
  }

  // 6. Uploaded statements Coetha couldn't match to an account or read (recognized later = resolved).
  const unmatchedLogs = await prisma.auditLog.findMany({ where: { clientId: { in: ids }, action: "coetha.statement_unrecognized" }, orderBy: { createdAt: "desc" }, take: 200, select: { entityId: true, clientId: true, createdAt: true, details: true } });
  const resolvedDocs = new Set((await prisma.auditLog.findMany({ where: { action: "coetha.statement_recognized", entityId: { in: unmatchedLogs.map((l) => l.entityId!).filter(Boolean) } }, select: { entityId: true } })).map((l) => l.entityId));
  const live = new Set((await prisma.document.findMany({ where: { id: { in: unmatchedLogs.map((l) => l.entityId!).filter(Boolean) }, deletedAt: null }, select: { id: true } })).map((d) => d.id));
  const statements = unmatchedLogs.filter((l) => l.entityId && !resolvedDocs.has(l.entityId) && live.has(l.entityId)).map((l) => ({ documentId: l.entityId!, clientId: l.clientId!, client: clients.get(l.clientId!) ?? "", at: l.createdAt, title: (l.details as { title?: string }).title ?? "", reason: (l.details as { reason?: string }).reason ?? "" }));

  return { held, uncertain, flagged, discrepancies, unverified, statements, total: held.length + uncertain.length + flagged.length + discrepancies.length + unverified.length + statements.length };
}
