import type { Config } from "@netlify/functions";

// Hourly: Coetha's monthly monitor for every unreconciled month of the year, then her daily
// bookkeeping (posting and reconciling only under Tabitha's standing authorization).
const run = async () => {
  const res = await fetch(`${process.env.URL}/api/cron/coetha-daily`, { method: "POST", headers: { Authorization: `Bearer ${process.env.CRON_SECRET}` } });
  console.log(`coetha-daily: HTTP ${res.status} ${await res.text().catch(() => "")}`.slice(0, 500));
};

export default run;

export const config: Config = { schedule: "@hourly" };
