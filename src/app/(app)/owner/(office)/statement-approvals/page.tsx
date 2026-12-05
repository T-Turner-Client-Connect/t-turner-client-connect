import Link from "next/link";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { ActionForm } from "@/components/action-form";
import { Card, PageHeader } from "@/components/ui";
import { requireOffice } from "@/lib/auth/owner";
import { isReportApprover } from "@/lib/services/bookkeeping-clients";
import { downloadToken, REPORT_LABELS } from "@/lib/services/documents";
import { statementApprovalQueue } from "@/lib/services/statement-approvals";
import { approveMonthStatementsAction, returnMonthStatementsAction } from "@/app/actions/bookkeeping-clients";
import { MONTHS } from "@/lib/services/bookkeeping";
import { fmtDateTime } from "@/lib/format";

export const metadata = { title: "Statements approval" };

/** Each reconciled month's statements, prepared by Coetha. One Approve publishes them; Return sends them back. */
export default async function StatementApprovalsPage() {
  await connection();
  const { actor, access } = await requireOffice();
  if (!access.isOwner || !(await isReportApprover(actor))) notFound();
  const queue = await statementApprovalQueue(actor);
  const link = (id: string) => `/api/documents/${downloadToken(id, { staffId: actor.id })}`;

  return (
    <>
      <PageHeader title="Statements approval" subtitle="Monthly Profit & Loss, Balance Sheet and Financial Statements Package that Coetha prepared from reconciled books. Approve publishes all three to that client's portal under the month and notifies the client; Return sends them back to Coetha and nothing is published." />
      <p className="mb-3 text-sm"><Link className="underline" href="/owner/books-completion">Books completion for every client</Link></p>
      {!queue.length && <Card title="Nothing waiting"><p className="text-sm text-slate-600" data-testid="approvals-empty">No statements are waiting for your approval.</p></Card>}
      <div className="space-y-4" data-testid="approval-queue">
        {queue.map((g) => (
          <Card key={`${g.clientId}-${g.year}-${g.month}`} title={`${g.client} · ${MONTHS[g.month - 1]} ${g.year}`}>
            <ul className="text-sm">
              {g.docs.map((d) => <li key={d.id}><a className="underline" href={link(d.id)} target="_blank" rel="noopener">{REPORT_LABELS[d.reportType as keyof typeof REPORT_LABELS] ?? d.title}</a> <span className="text-xs text-slate-500">v{d.version ?? 1}</span></li>)}
            </ul>
            <p className="mt-1 text-xs text-slate-600" data-testid="approval-basis">{g.basis}</p>
            {g.submittedAt && <p className="mt-1 text-xs text-slate-500">Submitted by Coetha {fmtDateTime(g.submittedAt)}</p>}
            <div className="mt-3 flex flex-wrap items-start gap-3">
              <ActionForm action={approveMonthStatementsAction.bind(null, g.clientId, g.year, g.month)} confirm={`Approve ${g.client}'s ${MONTHS[g.month - 1]} ${g.year} statements? They'll be published to the client's portal and the client will be notified.`}>
                <button type="submit" className="rounded-full bg-navy-900 px-4 py-2 text-sm font-semibold text-white" data-testid="approve-month">Approve and publish</button>
              </ActionForm>
              <ActionForm action={returnMonthStatementsAction.bind(null, g.clientId, g.year, g.month)} className="flex flex-wrap items-start gap-2">
                <input name="note" required placeholder="What Coetha needs to correct" className="input" />
                <button type="submit" className="rounded-full px-4 py-2 text-sm font-semibold ring-1 ring-navy-900">Return to Coetha</button>
              </ActionForm>
            </div>
          </Card>
        ))}
      </div>
    </>
  );
}
