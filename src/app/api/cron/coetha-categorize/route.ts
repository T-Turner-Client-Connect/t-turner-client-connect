import { timingSafeEqual } from "node:crypto";
import { heartbeat } from "@/lib/services/documents";
import { runDailyCoetha } from "@/lib/services/coetha";
import { runDailyCoethaBookkeeping } from "@/lib/services/coetha-daily";

// One unit of Coetha's continuous categorizing: the client waiting longest that is due (one AI run,
// up to 80 rows), then that client's posting pass straight away, so supported rows post as soon as
// they are categorized. Called in a loop by netlify/functions/coetha-categorize-background.mts
// (started every 15 minutes by the coetha-daily scheduled task), with CRON_SECRET.
export const maxDuration = 60;

export async function POST(req: Request) {
  const secret = process.env.CRON_SECRET;
  const given = req.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
  if (!secret || given.length !== secret.length || !timingSafeEqual(Buffer.from(given), Buffer.from(secret))) {
    await heartbeat("cron:refused", { route: "coetha-categorize", secretSet: !!secret }).catch(() => {});
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  const fail = (e: unknown) => ({ error: e instanceof Error ? e.message : "failed" });
  const categorized = await runDailyCoetha(new Date(), { budgetMs: 1_000, maxClients: 1 }).catch(fail);
  const ids = "clientIds" in categorized ? categorized.clientIds : [];
  const bookkeeping = ids.length ? await runDailyCoethaBookkeeping(new Date(), { clientIds: ids, budgetMs: 25_000 }).catch(fail) : null;
  await heartbeat("coetha:categorize", { categorized, bookkeeping } as Record<string, unknown>).catch(() => {});
  const ran = "ran" in categorized ? categorized.ran + categorized.failed : 0;
  const more = "more" in categorized ? categorized.more : false;
  return Response.json({ categorized, bookkeeping, ran, more, skipped: "skipped" in categorized ? categorized.skipped ?? null : null });
}
