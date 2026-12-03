import { timingSafeEqual } from "node:crypto";
import { heartbeat } from "@/lib/services/documents";
import { sweepDocumentOwnership } from "@/lib/services/document-ownership";
import { kickTaxAuditWorker, runScheduledTaxAudit } from "@/lib/services/tax-document-audit";

// Called by netlify/functions/document-ownership-cron.mts with CRON_SECRET.
export const maxDuration = 30;

export async function POST(req: Request) {
  const secret = process.env.CRON_SECRET;
  const given = req.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
  if (!secret || given.length !== secret.length || !timingSafeEqual(Buffer.from(given), Buffer.from(secret))) {
    await heartbeat("cron:refused", { route: "document-ownership", secretSet: !!secret }).catch(() => {});
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  const started = Date.now();
  const r = await sweepDocumentOwnership({ budgetMs: 12_000 });
  await heartbeat("documents:ownership", { checked: r.checked, moved: r.moved, held: r.held }).catch(() => {});
  // The 2022-2025 tax document audit: started automatically once, then continued here each run.
  const taxAudit = await runScheduledTaxAudit(Math.max(3_000, 22_000 - (Date.now() - started))).catch((err) => ({ error: err instanceof Error ? err.message : "error" }));
  // Pictures take a few seconds each: an open run also gets the background worker.
  await kickTaxAuditWorker().catch(() => false);
  return Response.json({ ...r, taxAudit });
}
