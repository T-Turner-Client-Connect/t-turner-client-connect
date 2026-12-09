import { prisma } from "@/lib/prisma";
import type { Actor } from "@/lib/auth/actor";
import { ValidationError } from "./clients";
import { audit } from "@/lib/audit";
import { employeeTaxes } from "@/lib/payroll/register";
import { PAYROLL_PRESETS, type PayrollPreset } from "@/lib/payroll/fields";
import { usd, ymdOf } from "./ledger";

/**
 * Coetha's payroll department work, for every client with payroll turned on:
 *
 * 1. Recognizes payroll reports uploaded to the client's documents (ADP register or journal,
 *    PDF, CSV or Excel) and imports them: one pay run per check date, already processed by the
 *    provider. A pay date that doesn't tie out, or a check date another report already gave
 *    different figures for, is never "fixed" — it becomes one exception for Tabitha.
 * 2. Posts each processed pay run from the report: gross wages and employer taxes to expense,
 *    withholdings and employer taxes to Payroll Taxes Payable, deductions to Payroll Deductions
 *    Payable, and net pay to Net Pay Clearing when the bank account has a feed (see
 *    usesNetPayClearing) — so the payroll is recorded once, from the report.
 * 3. Clears the bank's payroll withdrawals against those liabilities (net pay → Net Pay Clearing,
 *    the tax impound → Payroll Taxes Payable) when the amount matches the report exactly, through
 *    the same posting safeguards as every other bank row (postingGate: holds, duplicates,
 *    classification, closed periods). Nothing is double-counted: a wage withdrawal already
 *    expensed straight from the bank stops the report from posting until it's recategorized.
 *
 * Owner compensation is never guessed: the run waits (one exception) while the business's tax
 * classification isn't set, and, unless the business is an S corporation, while its owners
 * aren't recorded or one of them appears on the register (W-2 wages to an owner of a sole
 * proprietorship, single-member LLC or partnership need Tabitha's judgment).
 */

const PAYROLL_DESC = /\b(ADP|PAYCHEX|GUSTO|PAYROLL|WAGE|WAGES|SALARY|NET\s*PAY|EFTPS|USATAXPYMT|IRS\s*TAX|TAX\s*IMPOUND)\b/i;
const MAX_REPORTS_PER_PASS = 3;

type Issue = { reason: string };

// --- 1. Reports ---------------------------------------------------------------------------

/** Payroll reports on file not imported yet (and not already tried unchanged). */
export async function pendingPayrollReports(clientId: string) {
  const imported = new Set((await prisma.payrollImport.findMany({ where: { clientId, documentId: { not: null } }, select: { documentId: true } })).map((i) => i.documentId!));
  const docs = await prisma.document.findMany({ where: { clientId, deletedAt: null, docType: "PAYROLL_REPORT" }, select: { id: true, title: true, createdAt: true, file: { select: { storageKey: true, encrypted: true, originalName: true, sha256: true } } }, orderBy: { createdAt: "asc" } });
  const tried = new Set((await prisma.auditLog.findMany({ where: { clientId, action: { in: ["payroll.auto_import_failed", "payroll.auto_import_issue"] }, entityId: { in: docs.map((d) => d.id) } }, select: { entityId: true } })).map((a) => a.entityId));
  return docs.filter((d) => !imported.has(d.id) && !tried.has(d.id) && d.file);
}

/** Imports the payroll reports on file that haven't been imported yet. */
export async function autoImportPayrollReports(actor: Actor, clientId: string) {
  const profile = await prisma.bookkeepingProfile.findUnique({ where: { clientId }, select: { payroll: true, payrollSystem: true } });
  if (!profile?.payroll) return { imported: 0, issues: 0 };
  const { importPayrollRegister } = await import("./payroll");
  const { readDocumentBytes } = await import("./documents");
  let imported = 0, issues = 0;
  for (const doc of (await pendingPayrollReports(clientId)).slice(0, MAX_REPORTS_PER_PASS)) {
    const bytes = await readDocumentBytes(doc.file!).catch(() => null);
    if (!bytes) {
      await audit(prisma, { actorId: actor.id, action: "payroll.auto_import_failed", entityType: "Document", entityId: doc.id, clientId, details: { reason: "The file couldn't be read from storage." } });
      issues++;
      continue;
    }
    // The client's payroll system first, then the other known layouts.
    const sys = profile.payrollSystem && profile.payrollSystem in PAYROLL_PRESETS ? [profile.payrollSystem as PayrollPreset] : [];
    const presets = [...sys, ...(["ADP_RUN", "ADP_WFN", "PAYCHEX_FLEX"] as PayrollPreset[]).filter((p) => !sys.includes(p))];
    let last = "";
    let done = false;
    for (const preset of presets) {
      try {
        const r = await importPayrollRegister(actor, clientId, { bytes, fileName: doc.file!.originalName, preset, alreadyProcessed: true, skipSameDate: true });
        done = true;
        imported += r.created.length;
        const problems = [
          ...r.unbalanced.map((u) => `check date ${u.checkDate} doesn't tie out (gross − taxes − deductions − net pay is off by ${usd(u.differenceCents)})`),
          ...r.conflicts.map((c) => `check date ${c} already has a pay run from another report with different figures`),
        ];
        if (problems.length) {
          await audit(prisma, { actorId: actor.id, action: "payroll.auto_import_issue", entityType: "Document", entityId: doc.id, clientId, details: { reason: `Imported, except: ${problems.join("; ")}. Neither figure is assumed correct.`, unbalanced: r.unbalanced, conflicts: r.conflicts } });
          issues++;
        }
        break;
      } catch (e) {
        if (!(e instanceof ValidationError)) throw e;
        last = e.message;
      }
    }
    if (!done) {
      await audit(prisma, { actorId: actor.id, action: "payroll.auto_import_failed", entityType: "Document", entityId: doc.id, clientId, details: { reason: `Coetha couldn't read this payroll report automatically: ${last || "unknown layout"} Import it on the Payroll page (the columns can be mapped by hand).` } });
      issues++;
    }
  }
  return { imported, issues };
}

// --- 2. Posting ---------------------------------------------------------------------------

const words = (s: string) => s.toLowerCase().replace(/\([^)]*\)/g, " ").replace(/[^a-z\s,'-]/g, " ").split(/[\s,]+/).filter((w) => w.length > 1);

/** Whether a register name ("Rivera, Ana" or "Ana Rivera") is the same person as an owner's name. */
export function sameName(employee: string, owner: string) {
  const e = new Set(words(employee));
  const o = words(owner);
  if (o.length < 2) return false;
  return e.has(o[0]) && e.has(o[o.length - 1]);
}

/** Why a processed pay run can't be posted from the report without Tabitha (null: supported). */
export async function payrollPostingIssue(clientId: string, runId: string): Promise<Issue | null> {
  const run = await prisma.payrollRun.findUniqueOrThrow({ where: { id: runId }, select: { currentVersionId: true, checkDate: true } });
  // The classification in force on the check date (a dated election never reaches back).
  const { classificationTimeline } = await import("./tax-classification");
  const cls = (await classificationTimeline(clientId))(run.checkDate);
  if (!cls || cls === "OTHER_REVIEW") return { reason: "The business's tax classification isn't set, so whether an owner on this register is paid W-2 wages or a draw can't be decided." };
  if (cls === "FORM_1120S") {
    // An S corporation pays its shareholder-employees W-2 wages (posted as officer compensation),
    // but not while owner pay already posted straight from the bank is still unreviewed: that
    // coding rests on the classification and would also count the owner's pay twice.
    const { officerGrossCents } = await import("./payroll");
    if (run.currentVersionId && (await officerGrossCents(clientId, run.currentVersionId, run.checkDate)) > 0) {
      const { directPayrollPostings, describeDirectPostings } = await import("./payroll-evidence");
      const open = (await directPayrollPostings(clientId)).filter((d) => d.owner);
      if (open.length) return { reason: `Owner payroll waits: ${describeDirectPostings(open)}. Confirm the business's tax classification for that period and whether those entries stay as posted or are corrected; then Coetha records owner pay from the register.` };
    }
    return null;
  }
  const owners = await prisma.businessOwner.findMany({ where: { clientId, archivedAt: null }, select: { contact: { select: { name: true } } } });
  if (!owners.length) return { reason: `The business's owners aren't recorded, so Coetha can't confirm that no one on this register is an owner (under ${cls === "SCHEDULE_C" ? "Schedule C" : cls === "FORM_1065" ? "Form 1065" : cls} an owner isn't paid W-2 wages). Record the owners in Owner's Office → Business access.` };
  const lines = await prisma.payrollRunLine.findMany({ where: { versionId: run.currentVersionId ?? "-" }, select: { employeeName: true } });
  const hit = lines.find((l) => owners.some((o) => sameName(l.employeeName, o.contact.name)));
  if (hit) return { reason: `${hit.employeeName} on this register matches a recorded owner. Under ${cls === "SCHEDULE_C" ? "Schedule C" : "Form 1065"} an owner isn't paid W-2 wages, so whether this is wages or a draw needs your judgment.` };
  return null;
}

/** Posts every processed, unposted pay run whose report supports it; the rest wait as one exception each. */
export async function autoPostPayroll(actor: Actor, clientId: string) {
  const { postPayrollRun, event } = await import("./payroll");
  const runs = await prisma.payrollRun.findMany({ where: { clientId, status: "PROCESSED", journalEntryId: null }, select: { id: true }, orderBy: { checkDate: "asc" } });
  let posted = 0;
  const held: { runId: string; reason: string }[] = [];
  for (const r of runs) {
    let reason = (await payrollPostingIssue(clientId, r.id))?.reason ?? null;
    if (!reason) {
      try {
        await postPayrollRun(actor, clientId, r.id);
        posted++;
        continue;
      } catch (e) {
        if (!(e instanceof ValidationError)) throw e;
        reason = e.message;
      }
    }
    held.push({ runId: r.id, reason });
    const lastHeld = await prisma.payrollRunEvent.findFirst({ where: { runId: r.id, kind: "AUTO_POST_HELD" }, orderBy: { createdAt: "desc" }, select: { note: true } });
    if (lastHeld?.note !== reason.slice(0, 500)) await prisma.$transaction((tx) => event(tx, r.id, "AUTO_POST_HELD", { userId: actor.id, name: "Coetha" }, { note: reason }));
  }
  return { posted, held };
}

// --- 3. Clearing the bank's payroll withdrawals ------------------------------------------

/**
 * Matches the bank's payroll withdrawals to posted pay runs (exact amounts, within a few days of
 * the check date) and posts them against the liabilities the report recorded.
 */
export async function clearPayrollBankRows(actor: Actor, clientId: string, opts: { now?: Date } = {}) {
  const clearing = await prisma.ledgerAccount.findFirst({ where: { clientId, code: "2205" }, select: { id: true } });
  const taxes = await prisma.ledgerAccount.findFirst({ where: { clientId, code: "2200" }, select: { id: true } });
  const deductions = await prisma.ledgerAccount.findFirst({ where: { clientId, code: "2210" }, select: { id: true } });
  if (!clearing || !taxes) return { posted: 0, refused: [] as { txnId: string; message: string }[] };
  const runs = await prisma.payrollRun.findMany({ where: { clientId, journalEntryId: { not: null }, cashAccountId: { not: null } }, select: { id: true, journalEntryId: true, cashAccountId: true, checkDate: true, currentVersionId: true } });
  const viaClearing = new Set((await prisma.journalLine.findMany({ where: { entryId: { in: runs.map((r) => r.journalEntryId!) }, accountId: clearing.id }, select: { entryId: true } })).map((l) => l.entryId));
  const versions = new Map((await prisma.payrollRunVersion.findMany({ where: { id: { in: runs.map((r) => r.currentVersionId!).filter(Boolean) } } })).map((v) => [v.id, v]));
  const used = new Set<string>();
  const items: { txnId: string; accountId: string }[] = [];
  for (const run of runs.filter((r) => viaClearing.has(r.journalEntryId!))) {
    const v = versions.get(run.currentVersionId!);
    if (!v) continue;
    const at = run.checkDate.getTime();
    // Already cleared for this run: amounts posted against its liabilities from bank rows near the check date.
    const rows = await prisma.bankTransaction.findMany({ where: { clientId, accountId: run.cashAccountId!, amountCents: { lt: 0 }, date: { gte: new Date(at - 5 * 86400_000), lte: new Date(at + 3 * 86400_000) } }, select: { id: true, date: true, amountCents: true, description: true, status: true, flag: true, journalEntryId: true } });
    const postedTo = new Map((await prisma.journalLine.findMany({ where: { entryId: { in: rows.map((r) => r.journalEntryId).filter((x): x is string => !!x) }, debitCents: { gt: 0 } }, select: { entryId: true, accountId: true } })).map((l) => [l.entryId, l.accountId]));
    const targets: [number, string][] = [[v.netPayCents, clearing.id], [employeeTaxes(v) + v.employerTaxCents, taxes.id]];
    if (deductions && v.deductionsCents > 0) targets.push([v.deductionsCents, deductions.id]);
    for (const [cents, accountId] of targets) {
      if (cents <= 0) continue;
      const fits = rows.filter((r) => -r.amountCents === cents && PAYROLL_DESC.test(r.description));
      if (fits.some((r) => r.status === "POSTED" && postedTo.get(r.journalEntryId ?? "") === accountId)) continue; // already cleared
      const open = fits.filter((r) => r.status === "UNREVIEWED" && !used.has(r.id)).sort((a, b) => Math.abs(a.date.getTime() - at) - Math.abs(b.date.getTime() - at));
      if (!open.length) continue;
      used.add(open[0].id);
      items.push({ txnId: open[0].id, accountId });
    }
  }
  if (!items.length) return { posted: 0, refused: [] };
  const { approveRows } = await import("./exception-review");
  const res = await approveRows(actor, clientId, items, { now: opts.now, note: "Cleared against the payroll report on file (exact amount, near the check date)." });
  return { posted: res.filter((r) => r.ok).length, refused: res.filter((r) => !r.ok).map((r) => ({ txnId: r.txnId, message: r.message })) };
}

/**
 * Payroll entries that can't post the way they were drafted come off the cards: a payroll
 * withdrawal drafted to an expense account in a month the register covers is recorded from the
 * register instead, and one in a month with no report on file waits for the report. Each draft is
 * marked superseded with the reason (never deleted); the bank row stays waiting, and Coetha's
 * update says once, for all of them, what is needed.
 */
export async function retireBlockedPayrollDrafts(actor: Actor, clientId: string) {
  const { DECISIONS_MODEL } = await import("./coetha-decisions");
  // Entries on the Apply These Decisions card (Coetha's own suggestions are re-made each run, so they
  // are left alone; her update reports their payroll holds once).
  const drafts = await prisma.coethaProposal.findMany({ where: { clientId, kind: "CATEGORY", status: "PROPOSED", model: DECISIONS_MODEL, bankTransactionId: { not: null } }, select: { id: true, bankTransactionId: true, payload: true } });
  if (!drafts.length) return 0;
  const rows = new Map((await prisma.bankTransaction.findMany({ where: { id: { in: drafts.map((d) => d.bankTransactionId!) }, status: "UNREVIEWED", amountCents: { lt: 0 } }, select: { id: true, date: true, amountCents: true, description: true, providerId: true, providerAccountId: true, accountId: true } })).map((r) => [r.id, r]));
  const mine = drafts.filter((d) => rows.has(d.bankTransactionId!));
  if (!mine.length) return 0;
  const accounts = new Map((await prisma.ledgerAccount.findMany({ where: { clientId }, select: { id: true, code: true, name: true, type: true, subtype: true } })).map((a) => [a.id, a]));
  const { postingContext, postingException } = await import("./coetha-daily");
  const ctx = await postingContext(clientId, mine.map((d) => rows.get(d.bankTransactionId!)!));
  let retired = 0;
  for (const d of mine) {
    const target = accounts.get(String((d.payload as { accountId?: string } | null)?.accountId ?? ""));
    if (!target) continue;
    const ex = await postingException(clientId, rows.get(d.bankTransactionId!)!, target, ctx);
    if (!ex?.reason.startsWith("Payroll:") || /tax classification/.test(ex.reason)) continue; // a classification question stays Tabitha's decision
    const r = await prisma.coethaProposal.updateMany({ where: { id: d.id, status: "PROPOSED" }, data: { status: "SUPERSEDED", decisionNote: ex.reason.slice(0, 500) } });
    retired += r.count;
  }
  if (retired) await audit(prisma, { actorId: actor.id, action: "payroll.drafts_retired", entityType: "Client", entityId: clientId, clientId, details: { retired } });
  return retired;
}

/** The whole payroll pass for one client (daily bookkeeping step). */
export async function runPayrollForClient(actor: Actor, clientId: string, opts: { now?: Date } = {}) {
  const profile = await prisma.bookkeepingProfile.findUnique({ where: { clientId }, select: { payroll: true } });
  if (!profile?.payroll) return null;
  const imp = await autoImportPayrollReports(actor, clientId);
  const post = await autoPostPayroll(actor, clientId);
  const clear = await clearPayrollBankRows(actor, clientId, opts);
  const retired = await retireBlockedPayrollDrafts(actor, clientId);
  return { imported: imp.imported, reportIssues: imp.issues, runsPosted: post.posted, runsHeld: post.held.length, rowsCleared: clear.posted, draftsRetired: retired };
}

/**
 * Payroll withdrawals still waiting, said once: months with no payroll report on file, and
 * withdrawals in covered months that don't match a pay run on the register exactly (after Coetha's
 * matching pass, and once the month's pay runs are all posted).
 */
export async function payrollEvidenceGaps(clientId: string, now = new Date()) {
  const { PAYROLL_DESC } = await import("./coetha-daily");
  const { payrollMonthsOnFile } = await import("./payroll-evidence");
  const months = await payrollMonthsOnFile(clientId);
  const rows = (await prisma.bankTransaction.findMany({ where: { clientId, status: "UNREVIEWED", flag: null, amountCents: { lt: 0 }, date: { lt: new Date(now.getTime() - 7 * 86_400_000) } }, select: { id: true, date: true, amountCents: true, description: true } }))
    .filter((r) => PAYROLL_DESC.test(r.description) && !/\b(fees?|service\s*charge)\b/i.test(r.description));
  const missing = new Map<string, number>();
  const unmatched: typeof rows = [];
  const allRuns = await prisma.payrollRun.findMany({ where: { clientId, status: { not: "DISCARDED" } }, select: { checkDate: true, journalEntryId: true } });
  const runMonths = new Set(allRuns.map((r) => r.checkDate.toISOString().slice(0, 7)));
  const openRuns = new Set(allRuns.filter((r) => !r.journalEntryId).map((r) => r.checkDate.toISOString().slice(0, 7)));
  for (const r of rows) {
    const ym = r.date.toISOString().slice(0, 7);
    if (!months.has(ym)) missing.set(ym, (missing.get(ym) ?? 0) + 1);
    // Only where the register's pay runs are recorded and all posted (a report filed as a document
    // only is posted from the bank as before, so its rows aren't "unmatched").
    else if (runMonths.has(ym) && !openRuns.has(ym)) unmatched.push(r);
  }
  return { missingMonths: [...missing.keys()].sort(), missingRows: [...missing.values()].reduce((a, b) => a + b, 0), unmatched };
}

// --- Exceptions -----------------------------------------------------------------------------

export type PayrollException = { kind: "REPORT" | "RUN"; id: string; date: string | null; title: string; amountCents: number | null; reason: string };

/** Payroll decisions waiting on Tabitha: reports Coetha couldn't import cleanly, and runs held from posting. */
export async function payrollExceptions(clientId: string): Promise<PayrollException[]> {
  const out: PayrollException[] = [];
  const logs = await prisma.auditLog.findMany({ where: { clientId, action: { in: ["payroll.auto_import_failed", "payroll.auto_import_issue", "payroll.report_issue_resolved"] } }, orderBy: { createdAt: "asc" }, select: { action: true, entityId: true, details: true } });
  const latest = new Map<string, { action: string; details: unknown }>();
  for (const l of logs) if (l.entityId) latest.set(l.entityId, l);
  const docIds = [...latest.entries()].filter(([, l]) => l.action !== "payroll.report_issue_resolved").map(([id]) => id);
  const docs = new Map((await prisma.document.findMany({ where: { id: { in: docIds }, deletedAt: null }, select: { id: true, title: true, createdAt: true } })).map((d) => [d.id, d]));
  const imported = new Set((await prisma.payrollImport.findMany({ where: { clientId, documentId: { in: docIds } }, select: { documentId: true } })).map((i) => i.documentId));
  for (const id of docIds) {
    const doc = docs.get(id);
    const l = latest.get(id)!;
    if (!doc || (l.action === "payroll.auto_import_failed" && imported.has(id))) continue; // deleted, or imported by hand since
    out.push({ kind: "REPORT", id, date: ymdOf(doc.createdAt), title: doc.title, amountCents: null, reason: String((l.details as { reason?: string } | null)?.reason ?? "Needs review.") });
  }
  const runs = await prisma.payrollRun.findMany({ where: { clientId, status: "PROCESSED", journalEntryId: null }, select: { id: true, checkDate: true, currentVersionId: true, events: { where: { kind: "AUTO_POST_HELD" }, orderBy: { createdAt: "desc" }, take: 1, select: { note: true } } }, orderBy: { checkDate: "asc" } });
  const versions = new Map((await prisma.payrollRunVersion.findMany({ where: { id: { in: runs.map((r) => r.currentVersionId!).filter(Boolean) } }, select: { id: true, grossCents: true } })).map((v) => [v.id, v]));
  for (const r of runs) {
    if (!r.events[0]) continue;
    out.push({ kind: "RUN", id: r.id, date: ymdOf(r.checkDate), title: `Pay run — check date ${ymdOf(r.checkDate)}`, amountCents: versions.get(r.currentVersionId ?? "")?.grossCents ?? null, reason: r.events[0].note ?? "Held from posting." });
  }
  return out;
}

/** Tabitha resolved a report issue herself (e.g. discarded the wrong run): it leaves the list. */
export async function resolveReportIssue(actor: Actor, clientId: string, documentId: string, note: string) {
  const { canApproveCoethaWork } = await import("@/lib/auth/permissions");
  if (!(await canApproveCoethaWork(actor))) throw new ValidationError("Only Tabitha resolves payroll report issues.");
  await audit(prisma, { actorId: actor.id, action: "payroll.report_issue_resolved", entityType: "Document", entityId: documentId, clientId, details: { note: note.slice(0, 300) } });
}
