import { randomUUID, timingSafeEqual } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { heartbeat } from "@/lib/services/documents";
import { runDailyWorkflowMonitor } from "@/lib/services/monthly-workflow";
import { runDailyCoethaBookkeeping } from "@/lib/services/coetha-daily";
import { runYearEndStatements } from "@/lib/services/coetha-year-end";
import { runDailyBankRetrieval } from "@/lib/services/banking";
import { kickBackgroundCategorizing, runDailyCoetha } from "@/lib/services/coetha";
import { runBriefings } from "@/lib/services/coetha-briefing";
import { recordTechnicalProblem } from "@/lib/services/technical-reports";

// Every 15 minutes (netlify/functions/coetha-daily-cron.mts): Coetha's monthly monitor (statements, drafted
// questions, recommendations) for every month of the year not reconciled yet, then her daily
// bookkeeping under Tabitha's standing authorization. Each part works within its own time budget;
// together they stay well inside the 30-second limit on a scheduled request (whatever is left over
// continues on the next hourly run).
export const maxDuration = 60;

export async function POST(req: Request) {
  const secret = process.env.CRON_SECRET;
  const given = req.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
  if (!secret || given.length !== secret.length || !timingSafeEqual(Buffer.from(given), Buffer.from(secret))) {
    await heartbeat("cron:refused", { route: "coetha-daily", secretSet: !!secret }).catch(() => {});
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  // One run at a time: the scheduler can start two at once. The second returns without doing anything.
  const now = new Date();
  const until = new Date(now.getTime() + 2 * 60_000);
  const runId = randomUUID();
  const got = await prisma.jobLock.updateMany({ where: { name: "coetha-daily", lockedUntil: { lt: now } }, data: { lockedUntil: until, runId } });
  if (!got.count) {
    try { await prisma.jobLock.create({ data: { name: "coetha-daily", lockedUntil: until, runId } }); } catch { return Response.json({ skipped: "another run is in progress" }); }
  }
  try {
    // A part that fails is recorded for IT; the other parts still run.
    const failIn = (area: string) => async (e: unknown) => {
      await recordTechnicalProblem({ area: `Scheduled work: ${area}`, what: "This part of Coetha's scheduled work failed; it runs again on the next tick.", error: e }).catch(() => {});
      return { error: e instanceof Error ? e.message : "failed" };
    };
    const fail = failIn("Coetha's scheduled work");
    // Continuous through the day: this runs every 15 minutes. The first run of each hour does the
    // monthly work (the prior year's December statement, which verifies accounts and gives the
    // opening balance, and the month-end monitor); the others pull bank updates and categorize.
    const hourly = now.getUTCMinutes() < 15;
    const yearEnd = hourly ? await runYearEndStatements(new Date(), { budgetMs: 6_000 }).catch(failIn("year-end statements")) : null;
    const monitor = hourly ? await runDailyWorkflowMonitor(new Date(), { budgetMs: 8_000 }).catch(failIn("monthly monitor")) : null;
    const retrieval = hourly ? null : await runDailyBankRetrieval(new Date(), { budgetMs: 6_000 }).catch(failIn("bank retrieval"));
    // Posting: every client with new work since its last pass (and every client at least daily).
    const bookkeeping = await runDailyCoethaBookkeeping(new Date(), { budgetMs: 8_000 }).catch(failIn("daily bookkeeping"));
    // Every tick (hourly ones too) starts the background worker, which categorizes and posts client
    // after client until all are caught up; where it can't be started, one client is done here.
    const categorized = (await kickBackgroundCategorizing()) ? { background: "started" } : hourly ? null : await runDailyCoetha(new Date(), { budgetMs: 1_000, maxClients: 1 }).catch(fail);
    // Coetha's updates to Tabitha, in each business's chat (every tick, oldest first; posted only when something changed).
    const updates = await runBriefings(new Date(), { budgetMs: 4_000 }).catch(failIn("Coetha's updates"));
    await heartbeat("coetha:daily", { yearEnd, monitor, retrieval, bookkeeping, categorized, updates } as Record<string, unknown>).catch(() => {});
    return Response.json({ yearEnd, monitor, retrieval, bookkeeping, categorized, updates });
  } finally {
    await prisma.jobLock.updateMany({ where: { name: "coetha-daily", runId }, data: { lockedUntil: new Date(0) } }).catch(() => {});
  }
}
