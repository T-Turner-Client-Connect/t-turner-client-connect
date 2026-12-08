import Link from "next/link";
import { connection } from "next/server";
import { notFound } from "next/navigation";
import { requireUser } from "@/lib/auth/session";
import { prisma } from "@/lib/prisma";
import { ActionForm } from "@/components/action-form";
import { Badge, Button, Card, Notice, PageHeader } from "@/components/ui";
import { SelectAll } from "@/components/bk/select-all";
import { downloadToken } from "@/lib/services/documents";
import { reviewQueue, vendorText, type ReviewRow } from "@/lib/services/exception-review";
import { approveOneAction, bulkExceptionsAction, notDuplicateAction, resolvePayrollReportAction, saveRuleAction } from "@/app/actions/exception-review";

export const metadata = { title: "Exceptions Review" };

const usd = (c: number) => `${c < 0 ? "−" : ""}$${(Math.abs(c) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const day = (d: Date) => d.toISOString().slice(0, 10);
const BULK = "exceptions-bulk";

/**
 * Exceptions Review: only the transactions that need Tabitha's judgment, with Coetha's proposal,
 * confidence and reason, supporting documents and the verified-history suggestion. Select rows,
 * correct categories, approve one or many (every approval goes through the same safeguards as
 * Coetha's own posting), save vendor rules Coetha then applies on her own, and ask the client.
 */
export default async function ExceptionsReviewPage({ params }: { params: Promise<{ clientId: string }> }) {
  await connection();
  const user = await requireUser();
  const { clientId } = await params;
  const client = await prisma.client.findUnique({ where: { id: clientId }, select: { displayName: true, businessName: true } });
  if (!client) notFound();
  const q = await reviewQueue(user, clientId).catch(() => null);
  if (!q) return <Notice tone="warn">You can&apos;t open this business&apos;s books.</Notice>;
  const business = client.businessName || client.displayName;
  const link = (id: string) => `/api/documents/${downloadToken(id, { staffId: user.id })}`;
  const base = `/bookkeeping/${clientId}`;
  const options = q.accounts.map((a) => <option key={a.id} value={a.id}>{a.code} · {a.name}</option>);

  const renderRow = (r: ReviewRow, group: string, approvable: boolean) => {
    const proposed = r.proposal?.accountId ?? r.suggestion?.accountId ?? "";
    return (
      <li key={r.id} className="grid gap-2 border-t border-ivory-200 py-3 lg:grid-cols-[auto_1fr_auto]" data-testid="exception-row" data-bucket={r.bucket}>
        <div className="pt-1">{q.canApprove && <input type="checkbox" name="ids" value={r.id} form={BULK} data-group={group} className="size-5 accent-navy-900" aria-label={`Select ${r.description}`} />}</div>
        <div className="min-w-0 text-sm">
          <p className="flex flex-wrap items-baseline gap-x-2"><span className="font-semibold text-navy-900">{r.description}</span><span className={r.amountCents < 0 ? "font-semibold text-red-700" : "font-semibold text-emerald-700"}>{usd(r.amountCents)}</span><span className="text-xs text-slate-600">{day(r.date)} · {r.bankAccount}</span></p>
          <p className="mt-0.5 text-amber-900" data-testid="exception-reason">{r.reason}</p>
          {r.proposal && <p className="mt-0.5 text-navy-800" data-testid="exception-proposal">Coetha: <strong>{r.proposal.accountCode} {r.proposal.accountName}</strong> · {Math.round(r.proposal.confidence * 100)}% · {r.proposal.reason}</p>}
          {r.suggestion && <p className="mt-0.5 text-xs text-slate-700">Verified history: {q.accounts.find((a) => a.id === r.suggestion!.accountId)?.code} {q.accounts.find((a) => a.id === r.suggestion!.accountId)?.name} — {r.suggestion.why}</p>}
          {r.documents.length > 0 && <p className="mt-0.5 flex flex-wrap gap-2 text-xs">{r.documents.map((d) => <a key={d.id} className="underline" href={link(d.id)} target="_blank" rel="noopener">{d.title}</a>)}</p>}
        </div>
        {q.canApprove && approvable ? (
          <div className="flex flex-col gap-2 lg:w-80">
            <select name={`acct:${r.id}`} form={BULK} defaultValue={proposed} className="input py-1.5 text-sm" aria-label="Category for this transaction (used by Approve selected)">
              <option value="">Category…</option>{options}
            </select>
            <ActionForm action={approveOneAction.bind(null, clientId, r.id)} className="flex gap-2" showSuccess={false}>
              <select name="accountId" defaultValue={proposed} className="input py-1.5 text-sm" aria-label="Category"><option value="">Category…</option>{options}</select>
              <Button type="submit" data-testid="approve-one">Approve</Button>
            </ActionForm>
            <details>
              <summary className="cursor-pointer text-xs font-semibold text-navy-700">Save as a vendor rule</summary>
              <ActionForm action={saveRuleAction.bind(null, clientId, r.id)} className="mt-1 grid gap-1">
                <input name="matchText" defaultValue={vendorText(r.description)} className="input py-1 text-xs" aria-label="Description contains" />
                <select name="accountId" defaultValue={proposed} className="input py-1 text-xs" aria-label="Rule category" required><option value="">Category…</option>{options}</select>
                <Button type="submit" variant="secondary" data-testid="save-rule">Save rule & apply</Button>
              </ActionForm>
            </details>
            {r.flag === "POSSIBLE_DUPLICATE" && (
              <details>
                <summary className="cursor-pointer text-xs font-semibold text-navy-700">Not a duplicate</summary>
                <ActionForm action={notDuplicateAction.bind(null, clientId, r.id)} className="mt-1 grid gap-1">
                  <input name="note" required minLength={5} className="input py-1 text-xs" placeholder="What you checked" />
                  <Button type="submit" variant="secondary">Confirm</Button>
                </ActionForm>
              </details>
            )}
          </div>
        ) : <div />}
      </li>
    );
  };

  const renderSection = (title: string, rows: ReviewRow[], group: string, approvable: boolean, note?: string) => (
    <Card key={group} title={`${title} · ${rows.length}`}>
      <div data-testid={`section-${group}`} data-count={rows.length}>
        {note && <p className="text-sm text-slate-700">{note}</p>}
        {rows.length ? (
          <>
            {q.canApprove && <div className="mt-2"><SelectAll group={group} /></div>}
            <ul className="mt-1">{rows.map((r) => renderRow(r, group, approvable))}</ul>
          </>
        ) : <p className="text-sm text-slate-500">None.</p>}
      </div>
    </Card>
  );

  return (
    <>
      <PageHeader title={`Exceptions Review — ${business}`} subtitle="Only the transactions that need your judgment. Coetha posts everything she can on her own; each approval here goes through the same safeguards (holds, duplicate protection, payroll, account verification, closed months) and is recorded." />
      <div className="mb-4 flex flex-wrap gap-2 text-sm" data-testid="exceptions-summary">
        <Badge tone="navy">{q.decisions.length} need your judgment</Badge>
        <Badge tone="amber">{q.records.length} missing records</Badge>
        <Badge tone="navy">{q.held.length} held</Badge>
        <Badge tone="gold">{q.awaiting.length} with Coetha (being categorized)</Badge>
        <Badge tone="green">{q.ready} ready — Coetha posts them automatically</Badge>
      </div>

      {q.canApprove ? (
        <ActionForm id={BULK} action={bulkExceptionsAction.bind(null, clientId)} className="sticky top-0 z-10 mb-4 flex flex-wrap items-center gap-2 rounded-xl bg-white p-3 text-sm shadow ring-1 ring-ivory-200">
          <span className="mr-auto font-semibold text-navy-900">Selected transactions:</span>
          <select name="allAccountId" className="input w-64 py-1.5 text-sm" aria-label="One category for all selected (optional)"><option value="">Each row&apos;s own category</option>{options}</select>
          <Button type="submit" name="intent" value="approve" data-testid="approve-selected">Approve & post selected</Button>
          <span className="w-full text-xs text-slate-600">Each selected row is checked on its own; a row that can&apos;t be posted (held, a possible duplicate, payroll without its report…) is reported with the reason and the others still post.</span>
        </ActionForm>
      ) : <Notice tone="info">Only Tabitha approves exceptions. You can see them here.</Notice>}

      <div className="space-y-4">
        {renderSection("Needs your judgment", q.decisions, "decisions", true, "Coetha's proposal and confidence are shown; choose or correct the category and approve.")}
        {renderSection("Missing supporting records", q.records, "records", false, "Coetha posts these as soon as the record arrives (the month's payroll report, or the account's ownership evidence on Account verification). Select rows to ask the client.")}
        {renderSection("Held", q.held, "held", false, "Explicitly held. They stay held until the hold is released on the Books page.")}
        {q.payroll.length > 0 && (
          <Card title={`Payroll — needs your judgment (${q.payroll.length})`}>
            <p className="text-sm text-slate-700">Coetha imports the payroll reports on file, posts each pay run the report supports, and clears the bank&apos;s matching payroll withdrawals. These are the ones she can&apos;t resolve from the records.</p>
            <ul className="mt-2 divide-y divide-ivory-200" data-testid="payroll-exceptions">
              {q.payroll.map((p) => (
                <li key={`${p.kind}:${p.id}`} className="py-2 text-sm">
                  <div className="flex flex-wrap items-baseline gap-2">
                    <Badge tone={p.kind === "RUN" ? "amber" : "gray"}>{p.kind === "RUN" ? "Pay run" : "Payroll report"}</Badge>
                    <span className="font-medium text-navy-900">{p.title}</span>
                    {p.amountCents !== null && <span className="text-slate-600">gross {usd(p.amountCents)}</span>}
                    {p.kind === "RUN" ? <Link className="ml-auto underline" href={`${base}/payroll/${p.id}`}>Open pay run</Link> : <Link className="ml-auto underline" href={`${base}/payroll`}>Payroll page</Link>}
                  </div>
                  <p className="mt-1 text-slate-700">{p.reason}</p>
                  {p.kind === "REPORT" && q.canApprove && (
                    <ActionForm action={resolvePayrollReportAction.bind(null, clientId, p.id)} className="mt-1 flex flex-wrap gap-2">
                      <input name="note" className="input w-72 py-1 text-sm" placeholder="What you did (e.g. discarded the wrong run)" aria-label="Resolution note" required />
                      <Button type="submit" variant="secondary">Mark resolved</Button>
                    </ActionForm>
                  )}
                </li>
              ))}
            </ul>
          </Card>
        )}
        <details className="rounded-2xl bg-white p-4 ring-1 ring-ivory-200">
          <summary className="cursor-pointer font-semibold text-navy-900">With Coetha — not categorized yet ({q.awaiting.length})</summary>
          <p className="mt-1 text-sm text-slate-700">Coetha is working through these (continuously, all clients). You may categorize one yourself.</p>
          <ul className="mt-1">{q.awaiting.map((r) => renderRow(r, "awaiting", true))}</ul>
        </details>
      </div>

      {q.historical.count > 0 && (
        <Card title="Opening-balance period (before this year) — not individual decisions" className="mt-4">
          <p className="text-sm text-slate-700" data-testid="historical-note">
            {q.historical.count} bank transaction{q.historical.count === 1 ? "" : "s"} from {q.historical.first} to {q.historical.last} are before the books&apos; start. They are part of the opening-balance decision (the December 31 balance), not categorization exceptions: once you approve the opening balance on <Link className="underline" href="/owner/bank-records">Owner&apos;s Office → Bank records</Link>, they are set aside as included in it (kept, never deleted).
          </p>
        </Card>
      )}

      {q.canApprove && (
        <Card title="Ask the client about the selected transactions" className="mt-4">
          <div className="grid gap-2">
            <textarea name="question" form={BULK} rows={2} className="input" placeholder="What you need (for example: what was this payment for? please upload the receipt)" aria-label="Question for the client" />
            <p className="text-xs text-slate-600">Uses the rows ticked above. Saved to <Link className="underline" href={`${base}/ask-client`}>Ask Client</Link> as one item listing them; sending still needs the client opened for bookkeeping questions.</p>
            <div className="flex flex-wrap gap-2">
              <Button type="submit" form={BULK} name="intent" value="ask-draft" variant="secondary" data-testid="ask-draft">Save as draft</Button>
              <Button type="submit" form={BULK} name="intent" value="ask-send" data-testid="ask-send">Send to client now</Button>
            </div>
          </div>
        </Card>
      )}
    </>
  );
}
