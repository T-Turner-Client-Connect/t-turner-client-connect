import { randomUUID, timingSafeEqual } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { heartbeat } from "@/lib/services/documents";
import { runDailyWorkflowMonitor } from "@/lib/services/monthly-workflow";
import { runDailyCoethaBookkeeping } from "@/lib/services/coetha-daily";
import { runYearEndStatements } from "@/lib/services/coetha-year-end";

// Hourly (netlify/functions/coetha-daily-cron.mts): Coetha's monthly monitor (statements, drafted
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
    // The prior year's December statement first: it verifies the account and gives the opening balance.
    const yearEnd = await runYearEndStatements(new Date(), { budgetMs: 6_000 }).catch((e) => ({ error: e instanceof Error ? e.message : "failed" }));
    const monitor = await runDailyWorkflowMonitor(new Date(), { budgetMs: 8_000 }).catch((e) => ({ error: e instanceof Error ? e.message : "failed" }));
    const bookkeeping = await runDailyCoethaBookkeeping(new Date(), { budgetMs: 8_000 }).catch((e) => ({ error: e instanceof Error ? e.message : "failed" }));
    await heartbeat("coetha:daily", { yearEnd, monitor, bookkeeping } as Record<string, unknown>).catch(() => {});
    return Response.json({ yearEnd, monitor, bookkeeping });
  } finally {
    await prisma.jobLock.updateMany({ where: { name: "coetha-daily", runId }, data: { lockedUntil: new Date(0) } }).catch(() => {});
  }
}
