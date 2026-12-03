import { timingSafeEqual } from "node:crypto";

// Background function (the "-background" suffix gives it up to 15 minutes). Started when an audit
// starts and by the 15-minute document job while one is open. It calls the audit endpoint in a loop
// (each call checks documents for about 20 seconds and saves its place) until the run is finished or
// about 13 minutes pass. One worker at a time: a second one finds the run leased and stops.
const BUDGET_MS = 13 * 60 * 1000;

function authorized(req: Request) {
  const secret = process.env.CRON_SECRET;
  const given = req.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
  return !!secret && given.length === secret.length && timingSafeEqual(Buffer.from(given), Buffer.from(secret));
}

export default async (req: Request) => {
  if (!authorized(req)) {
    console.log("tax-audit: refused (CRON_SECRET missing or wrong)");
    return;
  }
  const base = process.env.DEPLOY_URL || process.env.URL;
  const started = Date.now();
  let steps = 0;
  while (Date.now() - started < BUDGET_MS) {
    const res = await fetch(`${base}/api/cron/tax-audit`, { method: "POST", headers: { Authorization: `Bearer ${process.env.CRON_SECRET}` } }).catch(() => null);
    if (!res || !res.ok) {
      console.log(`tax-audit: step HTTP ${res?.status ?? "no response"}`);
      await new Promise((r) => setTimeout(r, 5000));
      continue;
    }
    const body = (await res.json().catch(() => ({}))) as { done?: boolean; busy?: boolean; checked?: number };
    steps++;
    if (body.done || body.busy) break;
  }
  console.log(`tax-audit: ${steps} step(s) in ${Math.round((Date.now() - started) / 1000)} s`);
};
