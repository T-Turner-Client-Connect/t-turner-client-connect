import { timingSafeEqual } from "node:crypto";
import { heartbeat } from "@/lib/services/documents";
import { runDailyWorkflowMonitor } from "@/lib/services/monthly-workflow";
import { runDailyCoethaBookkeeping } from "@/lib/services/coetha-daily";

// Hourly (netlify/functions/coetha-daily-cron.mts): Coetha's monthly monitor (statements, drafted
// questions, recommendations) for every month of the year not reconciled yet, then her daily
// bookkeeping under Tabitha's standing authorization. Each part works within its own time budget.
export const maxDuration = 60;

export async function POST(req: Request) {
  const secret = process.env.CRON_SECRET;
  const given = req.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
  if (!secret || given.length !== secret.length || !timingSafeEqual(Buffer.from(given), Buffer.from(secret))) {
    await heartbeat("cron:refused", { route: "coetha-daily", secretSet: !!secret }).catch(() => {});
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  const monitor = await runDailyWorkflowMonitor(new Date(), { budgetMs: 20_000 }).catch((e) => ({ error: e instanceof Error ? e.message : "failed" }));
  const bookkeeping = await runDailyCoethaBookkeeping(new Date(), { budgetMs: 22_000 }).catch((e) => ({ error: e instanceof Error ? e.message : "failed" }));
  await heartbeat("coetha:daily", { monitor, bookkeeping } as Record<string, unknown>).catch(() => {});
  return Response.json({ monitor, bookkeeping });
}
