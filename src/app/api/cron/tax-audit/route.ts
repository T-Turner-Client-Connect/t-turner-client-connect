import { timingSafeEqual } from "node:crypto";
import { heartbeat } from "@/lib/services/documents";
import { runScheduledTaxAudit } from "@/lib/services/tax-document-audit";

// One short step of the tax document audit (reading pictures takes a few seconds each). Called in a
// loop by netlify/functions/tax-audit-background.mts and by the 15-minute document job.
export const maxDuration = 30;

export async function POST(req: Request) {
  const secret = process.env.CRON_SECRET;
  const given = req.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
  if (!secret || given.length !== secret.length || !timingSafeEqual(Buffer.from(given), Buffer.from(secret))) {
    await heartbeat("cron:refused", { route: "tax-audit", secretSet: !!secret }).catch(() => {});
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  const r = await runScheduledTaxAudit(20_000);
  return Response.json(r);
}
