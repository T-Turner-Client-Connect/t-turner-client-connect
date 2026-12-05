import "server-only";
import { prisma } from "@/lib/prisma";
import { audit } from "@/lib/audit";
import { parseStatementLines, pdfLines } from "@/lib/statement-pdf";
import { readDocumentBytes } from "./documents";
import { STATEMENT_DOC_TYPES } from "./client-request-scope";
import { EXPORT_DOC_TYPE } from "./bank-records";

/**
 * Statement intake: a bank or card statement uploaded to Client Connect (by Tabitha, staff, or the
 * client) counts exactly like one Plaid retrieved. For each new upload Coetha reads the PDF and,
 * from what is printed on it:
 *   - matches it to the client's bank or card account by the account number (last 4 digits);
 *   - files it under that account and the statement's own period (year, month, period dates);
 *   - checks the account's ownership from it (bank, account number, business name);
 *   - for the prior year's December, records the December 31 balance (never posted on its own);
 *   - leaves the month's reconciliation to her bookkeeping run, which reads the statement to the
 *     cent, enters its balances and completes the reconciliation when the books agree.
 * A file that reads like a statement but can't be matched is recorded with the specific reason and
 * shown on Owner's Office → Exceptions. Nothing is deleted; the original file is never changed.
 */

const DONE = ["coetha.statement_recognized", "coetha.statement_unrecognized", "coetha.statement_intake_skipped", "coetha.bank_export_recognized"];

// A bank's transaction-history download, not a statement: it says so, and it has no statement period/summary.
const EXPORT_WORDS = /\b(transaction history|account history|account activity|activity (export|report|download)|transaction (search|export|download|detail)|downloaded|export(ed)? (on|date))\b/i;
const STATEMENT_WORDS = /\b(statement period|statement date|statement of account|statement ending|statement closing|this statement)\b/i;

export type IntakeResult = { documentId: string; clientId: string; outcome: "RECOGNIZED" | "UNRECOGNIZED" | "SKIPPED"; reason: string; accountId?: string; month?: string; export?: boolean };

export async function recognizeStatement(documentId: string): Promise<IntakeResult> {
  const doc = await prisma.document.findUniqueOrThrow({ where: { id: documentId }, include: { file: true } });
  const clientId = doc.clientId;
  const out = async (outcome: IntakeResult["outcome"], reason: string, extra: Partial<IntakeResult> = {}) => {
    const action = outcome === "RECOGNIZED" ? (extra.export ? "coetha.bank_export_recognized" : "coetha.statement_recognized") : outcome === "UNRECOGNIZED" ? "coetha.statement_unrecognized" : "coetha.statement_intake_skipped";
    await audit(prisma, { actorId: null, action, entityType: "Document", entityId: documentId, clientId, details: { reason: reason.slice(0, 400), title: doc.title.slice(0, 200), ...(extra.month ? { month: extra.month } : {}), ...(extra.accountId ? { accountId: extra.accountId } : {}) } });
    return { documentId, clientId, outcome, reason, ...extra };
  };
  const csv = !!doc.file && /csv|text\/plain/i.test(doc.file.mimeType ?? "");
  const bytes = doc.file && (csv || /pdf/i.test(doc.file.mimeType ?? "")) ? await readDocumentBytes(doc.file).catch(() => null) : null;
  const lines = bytes ? (csv ? new TextDecoder().decode(bytes).split(/\r?\n/).filter((l) => l.trim()) : await pdfLines(bytes).catch(() => null)) : null;
  if (!lines?.length) return out(doc.docType && STATEMENT_DOC_TYPES.includes(doc.docType) ? "UNRECOGNIZED" : "SKIPPED", "No readable text in the file (a scan or photo); the original is kept.");

  const { accountNumbersIn, accountDigitsIn, endingMatches } = await import("./statement-choice");
  const numbers = accountNumbersIn(lines);
  const digits = accountDigitsIn(lines);
  const probe = parseStatementLines(lines);
  const looksLikeStatement = probe.summary.endingCents != null && !!probe.summary.periodEnd;
  const accounts = await prisma.bookkeepingAccount.findMany({ where: { clientId, active: true, parentAccountId: null }, select: { id: true, last4: true, accountType: true, institution: true, nickname: true } });
  const matched = accounts.filter((a) => a.last4 && (numbers.has(a.last4) || endingMatches(a.last4, digits)));
  const filedType = !!doc.docType && (STATEMENT_DOC_TYPES.includes(doc.docType) || doc.docType === EXPORT_DOC_TYPE);
  // A transaction-history export: dated rows, no statement summary (or it calls itself a history/download).
  const { parseExportLines, parseExportCsv } = await import("@/lib/bank-export");
  const { parseCsv } = await import("./ledger");
  const exp = csv ? parseExportCsv(parseCsv(lines.join("\n"))) : parseExportLines(lines);
  const head = lines.slice(0, 40).join(" ");
  const isExport = exp.rows.length >= 3 && (csv || !looksLikeStatement || doc.docType === EXPORT_DOC_TYPE || (EXPORT_WORDS.test(head) && !STATEMENT_WORDS.test(head)));
  if (isExport) {
    let target = matched.length === 1 ? matched[0] : null;
    let how = target ? `it shows ••${target.last4}` : "";
    if (!target && !matched.length) {
      // No account number printed: match by its transactions against each account's bank feed.
      const { crossCheck } = await import("./bank-records");
      const withAmounts = exp.rows.filter((r) => r.amountCents != null).length;
      const fits = [];
      for (const acct of accounts) {
        const reg = await prisma.bookkeepingAccount.findUnique({ where: { id: acct.id }, select: { ledgerAccountId: true } });
        if (!reg?.ledgerAccountId) continue;
        const rows = await prisma.bankTransaction.findMany({ where: { clientId, accountId: reg.ledgerAccountId, status: { not: "EXCLUDED" } }, select: { id: true, date: true, amountCents: true, description: true, providerId: true, status: true, flag: true } });
        const cc = crossCheck(exp, rows);
        if (withAmounts >= 3 && cc.matched >= 3 && cc.matched >= withAmounts * 0.8) fits.push({ acct, matched: cc.matched });
      }
      if (fits.length === 1) { target = fits[0].acct; how = `${fits[0].matched} of its ${withAmounts} transactions match ••${target.last4}'s bank feed (date and amount)`; }
      else if (fits.length > 1) return out("UNRECOGNIZED", `A transaction-history export with no account number whose transactions match more than one account (${fits.map((f) => `••${f.acct.last4}`).join(", ")}); which one needs a look.`);
    }
    if (!target && !matched.length && !filedType && !EXPORT_WORDS.test(head)) return out("SKIPPED", "Not a bank statement or a bank transaction export.");
    if (!target) return out("UNRECOGNIZED", matched.length > 1 ? `A transaction-history export showing more than one of this client's account numbers (${matched.map((a) => `••${a.last4}`).join(", ")}).` : `A transaction-history export (${exp.rows.length} rows, ${exp.first} to ${exp.last}) that doesn't match any registered account by account number or by its transactions.`);
    const [ly, lm] = exp.last!.split("-").map(Number);
    await prisma.document.update({ where: { id: doc.id }, data: { docType: EXPORT_DOC_TYPE, bookkeepingAccountId: target.id, year: ly, month: lm, periodStart: new Date(`${exp.first}T00:00:00Z`), periodEnd: new Date(`${exp.last}T00:00:00Z`) } });
    const { verifyAccount } = await import("./account-ownership");
    const v = await verifyAccount(null, target.id).catch(() => null);
    const bal = exp.withBalance ? (exp.balanceBreaks ? `a running balance that doesn't hold together in ${exp.balanceBreaks} place(s)` : "a running balance that holds together row by row") : "no running-balance column";
    return out("RECOGNIZED", `Bank transaction-history export for ${target.nickname || target.institution} ••${target.last4} (supporting bank documentation, not a statement): ${exp.rows.length} transactions, ${exp.first} to ${exp.last}, ${bal}; matched because ${how}; ownership ${v?.status?.toLowerCase().replace(/_/g, " ") ?? "not checked"}.`, { accountId: target.id, month: `${ly}-${String(lm).padStart(2, "0")}`, export: true });
  }
  if (!matched.length) {
    if (!looksLikeStatement && !filedType) return out("SKIPPED", "Not a bank or card statement.");
    const shown = [...numbers].slice(0, 3).map((n) => `••${n}`).join(", ");
    return out("UNRECOGNIZED", `${shown ? `The statement shows account ${shown}` : "No account number could be read on the statement"}, which doesn't match any bank or card account registered for this client (${accounts.map((a) => `••${a.last4 ?? "?"}`).join(", ") || "none registered"}).`);
  }
  if (matched.length > 1) return out("UNRECOGNIZED", `The statement shows more than one of this client's account numbers (${matched.map((a) => `••${a.last4}`).join(", ")}); which account it belongs to needs a look.`);
  const a = matched[0];
  const liability = ["CREDIT_CARD", "LINE_OF_CREDIT", "LOAN"].includes(a.accountType);
  const parsed = parseStatementLines(lines, { liability });
  const end = parsed.summary.periodEnd;
  if (!end || parsed.summary.endingCents == null) return out("UNRECOGNIZED", `Matched to ••${a.last4}, but the statement's ${!end ? "period" : "ending balance"} couldn't be read from the PDF.`, { accountId: a.id });
  const [y, m] = end.split("-").map(Number);
  const ym = `${y}-${String(m).padStart(2, "0")}`;

  // File it under the account and its own period (the same fields a Plaid-retrieved statement gets).
  await prisma.document.update({
    where: { id: doc.id },
    data: {
      docType: doc.docType && STATEMENT_DOC_TYPES.includes(doc.docType) ? doc.docType : liability ? "CARD_STATEMENT" : "BANK_STATEMENT",
      bookkeepingAccountId: a.id, year: y, month: m, reportPeriodType: "MONTH",
      periodEnd: new Date(`${end}T00:00:00Z`),
      ...(parsed.summary.periodStart ? { periodStart: new Date(`${parsed.summary.periodStart}T00:00:00Z`) } : {}),
    },
  });
  // The month's statement for this account (the best readable one on file is chosen).
  const { chooseStatement } = await import("./statement-choice");
  const { chosen } = await chooseStatement(clientId, a.id, y, m);
  // Ownership from what the statement prints.
  const { verifyAccount } = await import("./account-ownership");
  const v = await verifyAccount(null, a.id).catch(() => null);
  // The prior year's December: its December 31 balance is recorded (never posted on its own).
  const priorYear = Number(new Date().toLocaleDateString("en-CA", { timeZone: "America/Chicago" }).slice(0, 4)) - 1;
  if (m === 12 && y === priorYear) {
    const { readYearEnd } = await import("./coetha-year-end");
    await readYearEnd({ id: a.id, clientId }, y, chosen?.id ?? doc.id).catch(() => null);
  }
  return out("RECOGNIZED", `${a.nickname || a.institution} ••${a.last4}, statement period ending ${end}; ${parsed.check.ok ? "reads to the cent" : "balances read (activity not read to the cent)"}; ownership ${v?.status?.toLowerCase().replace(/_/g, " ") ?? "not checked"}${chosen && chosen.id !== doc.id ? `; another statement on file was chosen for ${ym}` : ""}.`, { accountId: a.id, month: ym });
}

/**
 * Hourly: every new upload not looked at yet, for the businesses the office keeps books for. Then
 * Coetha's bookkeeping run continues right away for each business with a newly recognized
 * statement (posting, reconciliation, statements).
 */
export async function processNewStatements(opts: { budgetMs?: number; sinceDays?: number; clientIds?: string[] } = {}) {
  const started = Date.now();
  const budget = opts.budgetMs ?? 8_000;
  const { officeBookClientIds } = await import("./ledger");
  const ids = opts.clientIds ?? (await officeBookClientIds());
  const since = new Date(Date.now() - (opts.sinceDays ?? 400) * 86_400_000);
  const candidates = await prisma.document.findMany({
    where: {
      clientId: { in: ids }, deletedAt: null, reportType: null, createdAt: { gte: since }, scanStatus: { not: "INFECTED" },
      category: { in: ["BOOKKEEPING", "CLIENT_UPLOADS", "OTHER"] },
      AND: [
        { OR: [{ docType: null }, { docType: { in: [...STATEMENT_DOC_TYPES, EXPORT_DOC_TYPE] } }] },
        { OR: [{ file: { mimeType: { contains: "pdf" } } }, { file: { mimeType: { contains: "csv" } } }] },
      ],
    },
    orderBy: { createdAt: "asc" },
    select: { id: true },
    take: 500,
  });
  const seen = new Set((await prisma.auditLog.findMany({ where: { action: { in: DONE }, entityId: { in: candidates.map((c) => c.id) } }, select: { entityId: true } })).map((x) => x.entityId));
  const results: IntakeResult[] = [];
  let more = false;
  for (const c of candidates) {
    if (seen.has(c.id)) continue;
    if (Date.now() - started > budget) { more = true; break; }
    results.push(await recognizeStatement(c.id).catch((e) => ({ documentId: c.id, clientId: "", outcome: "SKIPPED" as const, reason: e instanceof Error ? e.message.slice(0, 200) : "failed" })));
  }
  const touched = [...new Set(results.filter((r) => r.outcome === "RECOGNIZED").map((r) => r.clientId))];
  if (touched.length && Date.now() - started < budget) {
    const { runDailyCoethaBookkeeping } = await import("./coetha-daily");
    await runDailyCoethaBookkeeping(new Date(), { clientIds: touched, force: true, budgetMs: Math.max(3_000, budget - (Date.now() - started)) }).catch(() => null);
  }
  return { results, more };
}
