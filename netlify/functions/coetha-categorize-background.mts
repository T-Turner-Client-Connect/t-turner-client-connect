import { timingSafeEqual } from "node:crypto";
import type { Config } from "@netlify/functions";

// Background function (the "-background" suffix gives it up to 15 minutes). Started every 15 minutes
// by the coetha-daily scheduled task. It calls the site's categorizing endpoint in a loop — each call
// categorizes one client (up to 80 rows) and posts that client's supported rows — until no client is
// due or ~13 minutes pass, so every client's backlog keeps moving instead of one client per tick.
const BUDGET_MS = 13 * 60 * 1000;

function authorized(req: Request) {
  const secret = process.env.CRON_SECRET;
  const given = req.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
  return !!secret && given.length === secret.length && timingSafeEqual(Buffer.from(given), Buffer.from(secret));
}

export default async (req: Request) => {
  if (!authorized(req)) {
    console.log("coetha-categorize: refused (CRON_SECRET missing or wrong)");
    return;
  }
  const base = process.env.DEPLOY_URL || process.env.URL;
  const started = Date.now();
  let units = 0, errors = 0;
  while (Date.now() - started < BUDGET_MS && errors < 5) {
    const res = await fetch(`${base}/api/cron/coetha-categorize`, { method: "POST", headers: { Authorization: `Bearer ${process.env.CRON_SECRET}` } }).catch(() => null);
    if (!res || !res.ok) {
      errors++;
      console.log(`coetha-categorize: step HTTP ${res?.status ?? "no response"}`);
      await new Promise((r) => setTimeout(r, 5000));
      continue;
    }
    const body = (await res.json().catch(() => ({}))) as { ran?: number; more?: boolean; skipped?: string | null };
    // Another worker holds the lock, Coetha is off, or nobody is due: stop.
    if (body.skipped || (!body.ran && !body.more)) break;
    units++;
  }
  console.log(`coetha-categorize: ${units} run(s), ${errors} error(s) in ${Math.round((Date.now() - started) / 1000)} s`);
};

export const config: Config = { background: true };
