import Link from "next/link";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { Card, PageHeader } from "@/components/ui";
import { requireOffice } from "@/lib/auth/owner";
import { BUCKETS, BUCKET_LABEL, operationsStatus, waitingBreakdown } from "@/lib/services/bookkeeping-ops";
import { CATEGORIZE_EVERY_MINUTES, FAILED_RETRY_MINUTES } from "@/lib/services/coetha";
import { fmtDateTime } from "@/lib/format";

export const metadata = { title: "Bookkeeping operations" };

const money = (c: number) => `${c < 0 ? "−" : ""}$${(Math.abs(c) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const when = (d: Date | null | undefined) => (d ? fmtDateTime(d) : "never");
const ago = (d: Date | null | undefined, now: Date) => {
  if (!d) return "";
  const m = Math.round((now.getTime() - d.getTime()) / 60_000);
  return m < 1 ? " (just now)" : m < 120 ? ` (${m} min ago)` : m < 48 * 60 ? ` (${Math.round(m / 60)} h ago)` : ` (${Math.round(m / 1440)} days ago)`;
};
function On({ on, label }: { on: boolean; label: string }) {
  return <span className={`rounded-full px-3 py-1 text-xs font-semibold ${on ? "bg-green-100 text-green-900" : "bg-red-100 text-red-900"}`}>{label}: {on ? "on" : "OFF"}</span>;
}

/** Read-only: is Coetha's continuous bookkeeping running for every client, and why is each row waiting. */
export default async function BookkeepingOperationsPage({ searchParams }: { searchParams: Promise<{ client?: string }> }) {
  await connection();
  const { access } = await requireOffice();
  if (!access.isOwner) notFound();
  const sp = await searchParams;
  const now = new Date();
  const ops = await operationsStatus(now);
  const pick = ops.clients.find((c) => c.clientId === sp.client) ?? null;
  const breakdown = pick ? await waitingBreakdown(pick.clientId, now) : null;
  const daily = ops.worker.daily, cat = ops.worker.categorize;
  const stale = !daily || now.getTime() - daily.at.getTime() > 35 * 60_000;

  return (
    <>
      <PageHeader title="Bookkeeping operations" subtitle="Read-only: whether Coetha's continuous bookkeeping is running for every client — the last bank pull, categorizing run and posting pass — and why each waiting transaction is waiting. Nothing is changed here." />
      <Card title="Automation">
        <div className="flex flex-wrap gap-2" data-testid="ops-switches">
          <On on={ops.switches.coetha} label="Coetha" />
          <On on={ops.switches.apiKey} label="AI key" />
          <On on={ops.switches.autoPost} label="Standing authorization (posting)" />
          <On on={ops.switches.liveBanking} label="Live bank feeds" />
        </div>
        <p className={`mt-3 text-sm ${stale ? "text-red-700" : "text-slate-700"}`} data-testid="ops-worker">
          <strong>Scheduled worker (every 15 minutes):</strong> last run {when(daily?.at)}{ago(daily?.at, now)}{stale ? " — it hasn't run in over 30 minutes; check the coetha-daily-cron function in Netlify." : ""}
        </p>
        <p className="text-sm text-slate-700" data-testid="ops-categorize-worker">
          <strong>Categorizing worker (background, one client after another until all are caught up):</strong> last step {when(cat?.at)}{ago(cat?.at, now)}. New bank rows are batched for {CATEGORIZE_EVERY_MINUTES} minutes; a backlog continues straight away while it makes progress; a run cut off by a temporary problem is retried after {FAILED_RETRY_MINUTES} minutes.
        </p>
      </Card>

      <div className="mt-4 overflow-x-auto">
        <table className="w-full text-left text-sm" data-testid="ops-clients">
          <thead className="text-xs uppercase text-slate-500">
            <tr><th className="p-2">Client</th><th className="p-2">Waiting</th><th className="p-2">Last bank pull</th><th className="p-2">Last categorizing run</th><th className="p-2">Last posting pass</th></tr>
          </thead>
          <tbody>
            {ops.clients.map((c) => (
              <tr key={c.clientId} className="border-t border-ivory-200 align-top" data-testid="ops-client-row">
                <td className="p-2">
                  <Link className="font-semibold text-navy-900 underline" href={`/owner/bookkeeping-operations?client=${c.clientId}`}>{c.name}</Link>
                  {c.hasBooks ? <div className="text-xs"><Link className="underline" href={`/bookkeeping/${c.clientId}/exceptions`} data-testid="ops-review-link">Review exceptions</Link></div> : <div className="text-xs text-slate-500">No books set up</div>}
                  {c.optedOut ? <div className="text-xs text-slate-500">Prefers no Coetha</div> : null}
                </td>
                <td className="p-2">{c.waiting}</td>
                <td className="p-2">
                  {c.bank.connections ? (
                    <>
                      {when(c.bank.lastSuccessAt)}{ago(c.bank.lastSuccessAt, now)}
                      <div className="text-xs text-slate-500">attempted {when(c.bank.lastAttemptAt)}{c.bank.lastWebhookAt ? ` · bank update ${when(c.bank.lastWebhookAt)}` : ""}</div>
                    </>
                  ) : <span className="text-slate-500">No bank feed (statement imports)</span>}
                  {c.bank.failing.map((f, i) => <div key={i} className="text-xs text-red-700">{f.institution}: {f.status}{f.error ? ` — ${f.error}` : ""}{f.since ? ` since ${fmtDateTime(f.since)}` : ""}</div>)}
                </td>
                <td className="p-2">
                  {when(c.categorize.lastAt)}{ago(c.categorize.lastAt, now)}{c.categorize.lastStatus ? ` · ${c.categorize.lastStatus}` : ""}
                  {c.categorize.lastError ? <div className="text-xs text-red-700">{c.categorize.lastError}</div> : null}
                  <div className="text-xs text-slate-500">{c.categorize.failures24h ? `${c.categorize.failures24h} failure(s) in 24 h · ` : ""}{c.categorize.due ? "Due now" : c.categorize.why}{c.categorize.retryAt ? ` · next ${fmtDateTime(c.categorize.retryAt)}` : ""}</div>
                </td>
                <td className="p-2">
                  {when(c.posting.lastAt)}{ago(c.posting.lastAt, now)} · posted {c.posting.posted}
                  {Object.keys(c.posting.held).length ? <div className="text-xs text-slate-500">held: {Object.entries(c.posting.held).map(([k, v]) => `${k} ${v}`).join(", ")}</div> : null}
                  <div className="text-xs text-slate-500">last posted anything {when(c.posting.lastPostedAt)}</div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {pick && breakdown && (
        <div className="mt-6 space-y-4" data-testid="ops-breakdown">
          <h2 className="text-lg font-semibold text-navy-900">{pick.name}: why {breakdown.total} transaction{breakdown.total === 1 ? " is" : "s are"} waiting</h2>
          <p><Link className="rounded-full bg-navy-900 px-4 py-2 text-sm font-semibold text-white" href={`/bookkeeping/${pick.clientId}/exceptions`}>Open Exceptions Review — select, correct and approve</Link></p>
          <p className="text-sm text-slate-700">Each waiting transaction is counted once, using the same checks as the posting pass. Ready rows post on the next pass (right after categorizing, and at least every 15 minutes when there is new work).</p>
          {BUCKETS.map((k) => {
            const b = breakdown.buckets[k];
            return (
              <Card key={k} title={`${BUCKET_LABEL[k]} · ${b.count}`}>
                <div data-testid={`ops-bucket-${k}`} data-count={b.count}>
                  {b.count ? (
                    <>
                      <ul className="text-sm">{b.reasons.map((r) => <li key={r.reason}>{r.count} · {r.reason}</li>)}</ul>
                      <table className="mt-2 w-full text-xs">
                        <tbody>{b.samples.map((s) => <tr key={s.id} className="border-t border-ivory-200"><td className="p-1">{s.date}</td><td className="p-1">{s.description}</td><td className="p-1 text-right">{money(s.amountCents)}</td></tr>)}</tbody>
                      </table>
                      {b.count > b.samples.length ? <p className="text-xs text-slate-500">Showing {b.samples.length} of {b.count}.</p> : null}
                    </>
                  ) : <p className="text-sm text-slate-500">None.</p>}
                </div>
              </Card>
            );
          })}
        </div>
      )}
    </>
  );
}
