import Link from "next/link";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { Card, PageHeader } from "@/components/ui";
import { requireOffice } from "@/lib/auth/owner";
import { isReportApprover } from "@/lib/services/bookkeeping-clients";
import { completionDashboard } from "@/lib/services/statement-approvals";

export const metadata = { title: "Books completion" };

const list = (xs: string[]) => (xs.length ? xs.map((x) => x.slice(5)).join(", ") : "—");

/** Every bookkeeping client: months reconciled, still open, awaiting approval and published. */
export default async function BooksCompletionPage() {
  await connection();
  const { actor, access } = await requireOffice();
  if (!access.isOwner || !(await isReportApprover(actor))) notFound();
  const d = await completionDashboard(actor);

  return (
    <>
      <PageHeader title="Books completion" subtitle={`Every active bookkeeping client for ${d.year}: which ended months are reconciled, which are still open, which statements wait for your approval and which are published to the client. Read-only.`} />
      <p className="mb-4 text-sm font-semibold text-navy-900" data-testid="completion-totals">
        {d.totals.complete} of {d.totals.clients} clients complete through the last ended month · {d.totals.awaiting} month{d.totals.awaiting === 1 ? "" : "s"} awaiting your approval · {d.totals.published} published.{" "}
        <Link className="underline" href="/owner/statement-approvals">Statements approval</Link> · <Link className="underline" href="/owner/exceptions">Exceptions</Link>
      </p>
      <Card title="Clients">
        <div className="overflow-x-auto">
          <table className="w-full text-xs" data-testid="completion-table">
            <thead>
              <tr className="text-left"><th>Client</th><th>Bank feeds / accounts verified</th><th>Rows to post</th><th>Reconciled ({d.year})</th><th>Still open</th><th>Awaiting approval</th><th>Published</th><th>Returned to Coetha</th><th>Status</th></tr>
            </thead>
            <tbody>
              {d.rows.map((r) => (
                <tr key={r.clientId} className="border-t border-ivory-200 align-top" data-testid="completion-row">
                  <td className="py-1 font-semibold"><Link className="underline" href={`/bookkeeping/${r.clientId}/statements`}>{r.client}</Link></td>
                  <td>{r.feeds} feed{r.feeds === 1 ? "" : "s"} · {r.verified}/{r.accounts} verified{!r.books ? " · no books set up" : ""}</td>
                  <td>{r.waiting}</td>
                  <td>{list(r.reconciledMonths)}</td>
                  <td>{list(r.openMonths)}{r.exceptions ? ` · ${r.exceptions} reconciliation exception${r.exceptions === 1 ? "" : "s"}` : ""}</td>
                  <td>{list(r.awaiting)}</td>
                  <td>{list(r.published.filter((m) => m.startsWith(String(d.year))))}</td>
                  <td>{r.returned.length ? r.returned.map((x) => `${x.month.slice(5)}${x.note ? `: ${x.note}` : ""}`).join("; ") : "—"}</td>
                  <td>{r.complete ? "Complete" : "In progress"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
    </>
  );
}
