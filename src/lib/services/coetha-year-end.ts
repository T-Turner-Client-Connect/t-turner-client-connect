import "server-only";
import { prisma } from "@/lib/prisma";
import { audit } from "@/lib/audit";
import type { Actor } from "@/lib/auth/actor";
import { ValidationError } from "./clients";

/**
 * The prior year's December statement, retrieved through Plaid for every connected account the
 * office monitors. It is the statement that:
 *   - verifies the account (a statement printing the bank, the ending and the business's name), and
 *   - gives the books their real opening cash: its ending balance is the December 31 balance.
 * Coetha retrieves and reads it on her own; nothing is posted by retrieving it. The opening balance
 * is posted only by Tabitha (or an Admin), with one confirmation, and only for a verified account
 * whose books have no opening yet. When Plaid can't provide the statement, the specific reason is
 * recorded for the owner's report. A statement already on file is never downloaded (or paid for) again.
 */

/** The established December 31 balance for one account, read from its December statement. */
export async function yearEndBalance(registryId: string, year: number) {
  const a = await prisma.auditLog.findFirst({ where: { action: "coetha.year_end_balance", entityId: registryId, details: { path: ["year"], equals: year } }, orderBy: { createdAt: "desc" }, select: { details: true, createdAt: true } });
  return a ? { ...(a.details as { year: number; endingCents: number; beginningCents: number | null; periodEnd: string | null; documentId: string }), at: a.createdAt } : null;
}

/** Reads the filed December statement: checks ownership, records the December 31 balance once. */
export async function readYearEnd(registry: { id: string; clientId: string }, year: number, documentId: string) {
  const { verifyAccount } = await import("./account-ownership");
  const v = await verifyAccount(null, registry.id).catch(() => null);
  if (await yearEndBalance(registry.id, year)) return { verified: v?.status ?? null, endingCents: null };
  const doc = await prisma.document.findUnique({ where: { id: documentId }, include: { file: true } });
  if (!doc?.file || doc.scanStatus === "INFECTED") return { verified: v?.status ?? null, endingCents: null };
  const { readDocumentBytes } = await import("./documents");
  const { pdfLines, parseStatementLines } = await import("@/lib/statement-pdf");
  const bytes = await readDocumentBytes(doc.file).catch(() => null);
  const lines = bytes ? await pdfLines(bytes).catch(() => null) : null;
  const summary = lines?.length ? parseStatementLines(lines).summary : null;
  if (summary?.endingCents == null) {
    await audit(prisma, { actorId: null, action: "coetha.year_end_unreadable", entityType: "BookkeepingAccount", entityId: registry.id, clientId: registry.clientId, details: { year, documentId, reason: "The statement's ending balance couldn't be read from the PDF." } });
    return { verified: v?.status ?? null, endingCents: null };
  }
  await audit(prisma, { actorId: null, action: "coetha.year_end_balance", entityType: "BookkeepingAccount", entityId: registry.id, clientId: registry.clientId, details: { year, endingCents: summary.endingCents, beginningCents: summary.beginningCents, periodEnd: summary.periodEnd, documentId } });
  return { verified: v?.status ?? null, endingCents: summary.endingCents };
}

/**
 * For each connected, monitored account of the businesses the office keeps books for: retrieve the
 * prior year's December statement through Plaid (when it isn't on file), file it for the account,
 * verify the account from it and record the December 31 balance. Within a time budget.
 */
export async function runYearEndStatements(now = new Date(), opts: { budgetMs?: number; clientIds?: string[]; force?: boolean } = {}) {
  const started = Date.now();
  const budget = opts.budgetMs ?? 8_000;
  const year = Number(now.toLocaleDateString("en-CA", { timeZone: "America/Chicago" }).slice(0, 4)) - 1;
  const ym = `${year}-12`;
  const { officeBookClientIds } = await import("./ledger");
  const { optedOutClientIds } = await import("./coetha-opt-out");
  const optedOut = await optedOutClientIds();
  const ids = (opts.clientIds ?? (await officeBookClientIds())).filter((id) => !optedOut.has(id));
  const accounts = await prisma.bookkeepingAccount.findMany({ where: { clientId: { in: ids }, active: true, monitored: true, parentAccountId: null, ledgerAccountId: { not: null } } });
  const out: { registryId: string; month: string; result: string }[] = [];
  for (const a of accounts) {
    if (Date.now() - started > budget) break;
    const feed = await prisma.bankConnectionAccount.findFirst({ where: { ledgerAccountId: a.ledgerAccountId, connection: { clientId: a.clientId, status: "ACTIVE" } }, select: { connectionId: true, providerAccountId: true } });
    // An uploaded December statement counts exactly like a retrieved one, feed or not.
    const uploaded = feed ? null : await prisma.document.findFirst({ where: { clientId: a.clientId, deletedAt: null, bookkeepingAccountId: a.id, docType: { in: ["BANK_STATEMENT", "CARD_STATEMENT"] }, year, month: 12 }, orderBy: { createdAt: "desc" }, select: { id: true } });
    if (uploaded) {
      if (!(await yearEndBalance(a.id, year)) && !(await prisma.auditLog.count({ where: { action: "coetha.year_end_unreadable", entityId: a.id, details: { path: ["documentId"], equals: uploaded.id } } }))) {
        const r = await readYearEnd(a, year, uploaded.id);
        out.push({ registryId: a.id, month: ym, result: r.endingCents != null ? "December statement on file read" : "December statement on file couldn't be read" });
      }
      continue;
    }
    if (!feed) {
      // Say why, once a day: the account's GL account receives no bank feed (often a feed mapped to a different GL account).
      const said = await prisma.auditLog.count({ where: { entityId: a.id, action: "coetha.statement_unavailable", createdAt: { gt: new Date(now.getTime() - 20 * 3600_000) }, details: { path: ["month"], equals: ym } } });
      if (!said || opts.force) {
        const gl = await prisma.ledgerAccount.findUnique({ where: { id: a.ledgerAccountId! }, select: { code: true } });
        const feeds = await prisma.bankConnectionAccount.findMany({ where: { connection: { clientId: a.clientId, status: { not: "DISCONNECTED" } }, ...(a.last4 ? { mask: a.last4 } : {}) }, select: { ledgerAccountId: true, connection: { select: { status: true } } } });
        const mapped = await prisma.ledgerAccount.findMany({ where: { id: { in: feeds.map((f) => f.ledgerAccountId).filter((x): x is string => !!x) } }, select: { code: true } });
        const reason = feeds.length
          ? `No active Plaid feed is mapped to this account's GL ${gl?.code ?? ""}: the bank feed${a.last4 ? ` for ••${a.last4}` : ""} is mapped to ${mapped.length ? mapped.map((m) => `GL ${m.code}`).join(", ") : "no GL account"}${feeds.some((f) => f.connection.status !== "ACTIVE") ? " (connection not active)" : ""}.`
          : `No Plaid connection includes this account${a.last4 ? ` (••${a.last4})` : ""}.`;
        await audit(prisma, { actorId: null, action: "coetha.statement_unavailable", entityType: "BookkeepingAccount", entityId: a.id, clientId: a.clientId, details: { month: ym, reason, source: "plaid" } });
        out.push({ registryId: a.id, month: ym, result: reason });
      }
      continue;
    }
    const onFile = await prisma.document.findFirst({ where: { clientId: a.clientId, deletedAt: null, bookkeepingAccountId: a.id, docType: { in: ["BANK_STATEMENT", "CARD_STATEMENT"] }, year, month: 12 }, orderBy: { createdAt: "desc" }, select: { id: true } });
    if (onFile) {
      if (!(await yearEndBalance(a.id, year)) && !(await prisma.auditLog.count({ where: { action: "coetha.year_end_unreadable", entityId: a.id, details: { path: ["documentId"], equals: onFile.id } } }))) {
        const r = await readYearEnd(a, year, onFile.id);
        out.push({ registryId: a.id, month: ym, result: r.endingCents != null ? "read" : "on file" });
      }
      continue;
    }
    // At most once a day per account (each check may be billed by Plaid), except while Plaid is
    // gathering the bank's statements (asked in the last 2 days): then checked on every run, so the
    // statement is filed within the hour of arriving.
    const tried = await prisma.auditLog.count({ where: { entityId: a.id, action: { in: ["coetha.statement_unavailable", "coetha.statement_retrieved"] }, createdAt: { gt: new Date(now.getTime() - 20 * 3600_000) }, details: { path: ["month"], equals: ym } } });
    const gathering = await prisma.auditLog.count({ where: { action: "banking.statements_refresh_requested", entityId: feed.connectionId, createdAt: { gt: new Date(now.getTime() - 48 * 3600_000) } } });
    if (tried && !gathering && !opts.force) continue;
    const { activeStatementSource } = await import("./plaid-products");
    const source = activeStatementSource();
    const got = await source.fetchMonthly({ connectionId: feed.connectionId, providerAccountId: feed.providerAccountId, year, month: 12 });
    if (!got.available) {
      await audit(prisma, { actorId: null, action: "coetha.statement_unavailable", entityType: "BookkeepingAccount", entityId: a.id, clientId: a.clientId, details: { month: ym, reason: got.reason.slice(0, 300), source: source.name } });
      out.push({ registryId: a.id, month: ym, result: got.reason });
      continue;
    }
    const { retentionDate, storeDocumentFile } = await import("./documents");
    const stored = await storeDocumentFile(got.pdf, `statement-${ym}.pdf`, { system: "statement-retrieval" }, a.clientId).catch(() => null);
    if (!stored) { out.push({ registryId: a.id, month: ym, result: "couldn't be stored" }); continue; }
    const isCard = a.accountType !== "CHECKING" && a.accountType !== "SAVINGS";
    const label = `${a.nickname || a.institution}${a.last4 ? ` ••${a.last4}` : ""}`;
    const doc = await prisma.$transaction(async (tx) => {
      const file = await tx.storedFile.create({ data: stored.fileData });
      return tx.document.create({ data: { clientId: a.clientId, category: "BOOKKEEPING", title: `${label} statement — December ${year}`, year, month: 12, visibility: "STAFF_ONLY", fileId: file.id, scanStatus: stored.scan, ...stored.scanMeta, docType: isCard ? "CARD_STATEMENT" : "BANK_STATEMENT", bookkeepingAccountId: a.id, periodStart: new Date(`${year}-12-01T00:00:00Z`), periodEnd: new Date(`${year}-12-31T00:00:00Z`), reportPeriodType: "MONTH", retainUntil: await retentionDate("BOOKKEEPING") } });
    });
    await audit(prisma, { actorId: null, action: "coetha.statement_retrieved", entityType: "BookkeepingAccount", entityId: a.id, clientId: a.clientId, details: { month: ym, source: source.name, purpose: "year-end balance and ownership" } });
    const r = await readYearEnd(a, year, doc.id);
    out.push({ registryId: a.id, month: ym, result: `retrieved${r.verified ? `; ownership ${r.verified}` : ""}${r.endingCents != null ? "; December 31 balance read" : ""}` });
  }
  return { year, checked: out.length, results: out };
}

/**
 * Tabitha's one confirmation: posts the books' opening cash on January 1 from the December 31
 * balance read from the bank's own statement. Only for a verified account, only when the books
 * have no opening yet and nothing is posted before January 1 (the ledger's existing rules).
 */
export async function postYearEndOpening(actor: Actor, clientId: string, registryId: string, year: number) {
  if (actor.role !== "ADMIN") {
    const { isReportApprover } = await import("./bookkeeping-clients");
    if (!(await isReportApprover(actor))) throw new ValidationError("Only Tabitha or an Admin posts opening balances.");
  }
  const a = await prisma.bookkeepingAccount.findFirst({ where: { id: registryId, clientId } });
  if (!a?.ledgerAccountId) throw new ValidationError("That account isn't linked to a GL account.");
  if (a.ownershipStatus !== "VERIFIED") throw new ValidationError("The account isn't verified yet (from a statement or its bank records), so its balance isn't used.");
  const bal = await yearEndBalance(a.id, year);
  if (!bal) throw new ValidationError(`No December ${year} statement balance has been read for this account yet.`);
  const { postOpeningBalances } = await import("./ledger");
  const date = `${year + 1}-01-01`;
  // The December 31 balance includes every earlier transaction: those are set aside (kept), not posted again.
  const e = await postOpeningBalances(actor, clientId, { date, balances: [{ accountId: a.ledgerAccountId, amount: (bal.endingCents / 100).toFixed(2) }] }, { priorBankRows: "setAside" });
  await audit(prisma, { actorId: actor.id, action: "ledger.opening_from_year_end_statement", entityType: "JournalEntry", entityId: e.id, clientId, details: { registryId, year, cents: bal.endingCents, documentId: bal.documentId } });
  return { date, cents: bal.endingCents };
}
