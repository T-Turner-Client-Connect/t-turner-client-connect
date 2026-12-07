import type { Config } from "@netlify/functions";

// Every 15 minutes: Coetha's continuous bookkeeping (bank updates, posting supported transactions,
// categorizing) and, once an hour, her monthly monitor. Posting only under Tabitha's standing authorization.
const run = async () => {
  const res = await fetch(`${process.env.URL}/api/cron/coetha-daily`, { method: "POST", headers: { Authorization: `Bearer ${process.env.CRON_SECRET}` } });
  console.log(`coetha-daily: HTTP ${res.status} ${await res.text().catch(() => "")}`.slice(0, 500));
};

export default run;

export const config: Config = { schedule: "*/15 * * * *" };
