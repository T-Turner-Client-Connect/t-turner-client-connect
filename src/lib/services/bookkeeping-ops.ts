import "server-only";
import { prisma } from "@/lib/prisma";
import { DAILY_CONFIDENCE, postingContext, postingException } from "./coetha-daily";
import { officeBookClientIds } from "./ledger";
import { optedOutClientIds } from "./coetha-opt-out";

/**
 * Bookkeeping operations (Owner's Office): whether Coetha's continuous bookkeeping is actually
 * running for each client, and why each waiting bank transaction is waiting. Read-only: nothing
 * here posts, changes or removes anything.
 *
 * Every waiting (UNREVIEWED) row is sorted into exactly one bucket, using the same checks as the
 * posting pass (runDailyCoethaBookkeeping), in this order:
 *   HELD      — a row Tabitha (or staff) explicitly held;
 *   DECISION  — a genuine owner decision (possible duplicate, an opening-balance decision for a
 *               prior-year row, a category Coetha isn't sure of, payroll owner-pay classification);
 *   RECORDS   — missing supporting records (the bank account's ownership isn't verified yet, or
 *               the month's payroll report isn't on file);
 *   AWAITING  — awaiting categorization (Coetha hasn't drafted a category yet);
 *   READY     — ready to post automatically on the next posting pass.
 */

export type Bucket = "READY" | "AWAITING" | "RECORDS" | "DECISION" | "HELD";
export const BUCKET_LABEL: Record<Bucket, string> = {
  READY: "Ready to post automatically",
  AWAITING: "Awaiting categorization",
  RECORDS: "Missing supporting records",
  DECISION: "Genuine owner decisions",
  HELD: "Explicitly held",
};
export const BUCKETS: Bucket[] = ["READY", "AWAITING", "RECORDS", "DECISION", "HELD"];

export type WaitingRow = { id: string; date: string; amountCents: number; description: string; reason: string };
export type Breakdown = { total: number; buckets: Record<Bucket, { count: number; reasons: { reason: string; count: number }[]; samples: WaitingRow[] }> };

const FLAG_REASON: Record<string, string> = {
  POSSIBLE_DUPLICATE: "Possible duplicate flagged on import: confirm it isn't already in the books",
  CHANGED_AFTER_POSTING: "The bank changed this transaction after it was posted",
  REMOVED_AFTER_POSTING: "The bank removed this transaction after it was posted",
};

export type ClassifiedRow = {
  id: string; date: Date; amountCents: number; description: string; accountId: string; flag: string | null;
  bucket: Bucket; reason: string;
  /** HISTORICAL: dated before this year while the books have no opening balance (part of the opening-balance decision, not a categorization exception). */
  period: "CURRENT" | "HISTORICAL";
  proposal: { id: string; accountId: string | null; accountCode: string | null; accountName: string | null; confidence: number; reason: string } | null;
};

/** Every waiting row of one client, each in exactly one bucket with its reason (the posting pass's own checks). */
export async function classifyWaiting(clientId: string, now = new Date()): Promise<ClassifiedRow[]> {
  const rows = await prisma.bankTransaction.findMany({
    where: { clientId, status: "UNREVIEWED" },
    select: { id: true, date: true, amountCents: true, description: true, providerId: true, providerAccountId: true, accountId: true, flag: true, flagNote: true },
    orderBy: [{ date: "asc" }, { id: "asc" }],
  });
  if (!rows.length) return [];
  // Coetha's open category draft per row (the newest when there is more than one).
  const props = await prisma.coethaProposal.findMany({
    where: { clientId, kind: "CATEGORY", status: "PROPOSED", bankTransactionId: { in: rows.map((r) => r.id) } },
    select: { id: true, bankTransactionId: true, confidence: true, payload: true, reason: true },
    orderBy: { createdAt: "asc" },
  });
  const draft = new Map(props.map((p) => [p.bankTransactionId!, p]));
  const verified = new Set((await prisma.bookkeepingAccount.findMany({ where: { clientId, active: true, ownershipStatus: "VERIFIED", ledgerAccountId: { not: null } }, select: { ledgerAccountId: true } })).map((a) => a.ledgerAccountId!));
  const book = await prisma.ledgerBook.findUnique({ where: { clientId }, select: { openingDate: true } });
  const year = now.toLocaleDateString("en-CA", { timeZone: "America/Chicago" }).slice(0, 4);
  const yearStart = new Date(`${year}-01-01T00:00:00Z`);
  const accts = new Map((await prisma.ledgerAccount.findMany({ where: { clientId }, select: { id: true, code: true, name: true, type: true, subtype: true } })).map((a) => [a.id, a]));
  const ctx = await postingContext(clientId, rows);
  const out: ClassifiedRow[] = [];
  for (const r of rows) {
    const p = draft.get(r.id) ?? null;
    const pay = (p?.payload ?? {}) as { accountId?: string; accountCode?: string; accountName?: string };
    const proposal = p ? { id: p.id, accountId: pay.accountId ?? null, accountCode: pay.accountCode ?? null, accountName: pay.accountName ?? null, confidence: p.confidence ?? 0, reason: p.reason } : null;
    const period: ClassifiedRow["period"] = !book?.openingDate && r.date < yearStart ? "HISTORICAL" : "CURRENT";
    const put = (bucket: Bucket, reason: string) => out.push({ id: r.id, date: r.date, amountCents: r.amountCents, description: r.description, accountId: r.accountId, flag: r.flag, bucket, reason, period, proposal });
    if (r.flag === "HELD") { put("HELD", r.flagNote?.trim() ? `Held: ${r.flagNote.trim()}` : "Held"); continue; }
    if (r.flag) { put("DECISION", FLAG_REASON[r.flag] ?? `Flagged (${r.flag})`); continue; }
    if (!verified.has(r.accountId)) { put("RECORDS", `The bank account (${accts.get(r.accountId)?.code ?? "?"} ${accts.get(r.accountId)?.name ?? ""}) isn't verified as the business's yet`.replace(/\s+\)/, ")")); continue; }
    if (period === "HISTORICAL") { put("DECISION", `Dated before ${year}: waits for the opening-balance decision (the books are never started from zero)`); continue; }
    if (!p) { put("AWAITING", "No category drafted yet"); continue; }
    if ((p.confidence ?? 0) < DAILY_CONFIDENCE) {
      put("DECISION", `Coetha isn't sure of the category (${Math.round((p.confidence ?? 0) * 100)}% for ${pay.accountCode ?? "?"} ${pay.accountName ?? ""}; ${Math.round(DAILY_CONFIDENCE * 100)}% needed)`.replace(/ \)/, ")"));
      continue;
    }
    const target = accts.get(pay.accountId ?? "") ?? null;
    const ex = await postingException(clientId, r, target, ctx);
    if (!ex) { put("READY", `Category ${target?.code ?? ""} ${target?.name ?? ""}`.trim()); continue; }
    put(/^Payroll: no payroll report/.test(ex.reason) ? "RECORDS" : "DECISION", ex.reason);
  }
  return out;
}

/** The five-bucket breakdown of one client's waiting bank transactions, with reasons and samples. */
export async function waitingBreakdown(clientId: string, now = new Date(), samplesPer = 8): Promise<Breakdown> {
  const rows = await classifyWaiting(clientId, now);
  const empty = (): Breakdown["buckets"][Bucket] => ({ count: 0, reasons: [], samples: [] });
  const out: Breakdown = { total: rows.length, buckets: { READY: empty(), AWAITING: empty(), RECORDS: empty(), DECISION: empty(), HELD: empty() } };
  for (const r of rows) {
    const b = out.buckets[r.bucket];
    b.count++;
    const key = r.reason.length > 140 ? `${r.reason.slice(0, 137)}…` : r.reason;
    const hit = b.reasons.find((x) => x.reason === key);
    if (hit) hit.count++;
    else b.reasons.push({ reason: key, count: 1 });
    if (b.samples.length < samplesPer) b.samples.push({ id: r.id, date: r.date.toISOString().slice(0, 10), amountCents: r.amountCents, description: r.description, reason: r.reason });
  }
  for (const b of Object.values(out.buckets)) b.reasons.sort((x, y) => y.count - x.count);
  return out;
}

export type ClientOps = {
  clientId: string;
  name: string;
  hasBooks: boolean;
  optedOut: boolean;
  waiting: number;
  bank: { connections: number; lastSuccessAt: Date | null; lastAttemptAt: Date | null; lastWebhookAt: Date | null; failing: { institution: string; status: string; error: string | null; since: Date | null }[] };
  categorize: { lastAt: Date | null; lastStatus: string | null; lastError: string | null; lastOkAt: Date | null; lastOkRows: number; failures24h: number; due: boolean; why: string; retryAt: Date | null };
  posting: { lastAt: Date | null; posted: number; held: Record<string, number>; lastPostedAt: Date | null };
};

/** Per client: the last bank pull, categorizing run and posting pass, failures and retries. */
export async function operationsStatus(now = new Date()) {
  const { coethaStatus, categorizeDue } = await import("./coetha");
  const { ownerSwitches } = await import("./owner-switches");
  const [status, switches, beats, ids, optedOut] = await Promise.all([
    coethaStatus(),
    ownerSwitches(),
    prisma.systemHeartbeat.findMany({ where: { key: { in: ["coetha:daily", "coetha:categorize"] } } }),
    officeBookClientIds(),
    optedOutClientIds(),
  ]);
  const clients = await prisma.client.findMany({ where: { id: { in: ids } }, select: { id: true, displayName: true, ledgerBook: { select: { clientId: true } } }, orderBy: { displayName: "asc" } });
  const dayAgo = new Date(now.getTime() - 24 * 3600_000);
  const out: ClientOps[] = [];
  for (const c of clients) {
    const [conns, runs, lastOk, failures, passes, waiting] = await Promise.all([
      prisma.bankConnection.findMany({ where: { clientId: c.id, disconnectedAt: null, status: { not: "DISCONNECTED" } }, select: { institutionName: true, status: true, lastAttemptAt: true, lastSuccessAt: true, lastWebhookAt: true, lastError: true, reauthRequiredAt: true } }),
      prisma.coethaRun.findFirst({ where: { clientId: c.id }, orderBy: { startedAt: "desc" }, select: { startedAt: true, status: true, error: true } }),
      prisma.coethaRun.findFirst({ where: { clientId: c.id, status: "OK" }, orderBy: { startedAt: "desc" }, select: { startedAt: true, transactions: true } }),
      prisma.coethaRun.count({ where: { clientId: c.id, status: "FAILED", startedAt: { gt: dayAgo } } }),
      prisma.auditLog.findMany({ where: { clientId: c.id, action: "coetha.daily_bookkeeping" }, orderBy: { createdAt: "desc" }, take: 50, select: { createdAt: true, details: true } }),
      prisma.bankTransaction.count({ where: { clientId: c.id, status: "UNREVIEWED" } }),
    ]);
    const max = (xs: (Date | null)[]) => xs.reduce<Date | null>((m, x) => (x && (!m || x > m) ? x : m), null);
    const d = (passes[0]?.details ?? {}) as { posted?: number; held?: Record<string, number> };
    const lastPosted = passes.find((p) => ((p.details ?? {}) as { posted?: number }).posted);
    const due = c.ledgerBook && !optedOut.has(c.id) ? await categorizeDue(c.id, now) : null;
    out.push({
      clientId: c.id,
      name: c.displayName,
      hasBooks: !!c.ledgerBook,
      optedOut: optedOut.has(c.id),
      waiting,
      bank: {
        connections: conns.length,
        lastSuccessAt: max(conns.map((x) => x.lastSuccessAt)),
        lastAttemptAt: max(conns.map((x) => x.lastAttemptAt)),
        lastWebhookAt: max(conns.map((x) => x.lastWebhookAt)),
        failing: conns.filter((x) => x.status !== "ACTIVE").map((x) => ({ institution: x.institutionName ?? "Bank", status: x.status, error: x.lastError, since: x.reauthRequiredAt ?? x.lastAttemptAt })),
      },
      categorize: { lastAt: runs?.startedAt ?? null, lastStatus: runs?.status ?? null, lastError: runs?.status === "FAILED" ? runs.error : null, lastOkAt: lastOk?.startedAt ?? null, lastOkRows: lastOk?.transactions ?? 0, failures24h: failures, due: due?.due ?? false, why: due?.why ?? (optedOut.has(c.id) ? "Client prefers no Coetha." : "No books set up."), retryAt: due?.retryAt ?? null },
      posting: { lastAt: passes[0]?.createdAt ?? null, posted: d.posted ?? 0, held: d.held ?? {}, lastPostedAt: lastPosted?.createdAt ?? null },
    });
  }
  const beat = (k: string) => beats.find((b) => b.key === k) ?? null;
  return {
    switches: { coetha: status.enabled, apiKey: status.keyPresent, autoPost: switches.coethaAutoPost.on, liveBanking: switches.liveBanking.on },
    worker: { daily: beat("coetha:daily"), categorize: beat("coetha:categorize") },
    clients: out,
  };
}
