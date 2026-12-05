import Link from "next/link";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { ActionForm } from "@/components/action-form";
import { Card, PageHeader } from "@/components/ui";
import { requireOffice } from "@/lib/auth/owner";
import { isReportApprover } from "@/lib/services/bookkeeping-clients";
import { openingQueue, type Evidence } from "@/lib/services/bank-records";
import { approveOpeningFromBankRecordsAction } from "@/app/actions/bookkeeping-clients";
import { usd } from "@/lib/services/ledger";

export const metadata = { title: "Bank records & opening" };

const BASIS: Record<string, string> = {
  CONFIRMED: "Independently confirmed: a figure the bank printed for December 31 agrees.",
  COMPLETE_HISTORY: "Supported by a complete history: every transaction since a zero balance adds up to the bank's balance.",
  DERIVED: "Not independently confirmed: derived from Plaid's bank-reported balance and the feed's transactions; nothing the bank printed shows the December 31 figure.",
  CONFLICT: "The bank's printed figure and the Plaid-derived figure differ (see below).",
  NONE: "No bank balance to work from.",
};

function Account({ e }: { e: Evidence & { ownershipChecks?: { ok: boolean; text: string }[] | null } }) {
  const y = e.yearEnd;
  return (
    <div className="mt-3 border-t pt-3 text-sm" data-testid="bank-records-account">
      <p className="font-semibold">{e.account.label} <span className="text-xs font-normal text-slate-500">ownership: {e.ownership.status === "VERIFIED" ? "verified" : e.ownership.status.toLowerCase().replace(/_/g, " ")}</span></p>
      {e.ownership.note && <p className="text-xs text-slate-600">{e.ownership.note}</p>}
      {e.ownershipChecks && e.ownership.status !== "VERIFIED" && (
        <ul className="mt-1 text-xs" data-testid="ownership-checks">
          {e.ownershipChecks.map((c, i) => <li key={i} className={c.ok ? "text-emerald-700" : "text-red-700"}>{c.ok ? "✓" : "✗"} {c.text}</li>)}
        </ul>
      )}
      <p className="mt-1 text-xs" data-testid="opening-entry">{e.opening.posted ? `Opening entry already in the books${e.opening.date ? ` as of ${e.opening.date}` : ""}${e.opening.thisAccountCents != null ? ` (this account ${usd(e.opening.thisAccountCents)})` : ""}.` : "No opening entry exists in the books yet (checked the journal)."}</p>
      <p className="mt-2" data-testid="year-end-proposal">December 31, {y.year}: <strong>{y.proposal ? usd(y.proposal.cents) : "—"}</strong>{y.proposal && <span className="text-slate-600"> from {y.proposal.source}</span>}</p>
      <p className="text-xs" data-testid="year-end-basis">{BASIS[y.basis]}</p>
      <ul className="mt-1 list-disc pl-5 text-xs text-slate-700">
        {e.bank && <li>Bank-reported balance (Plaid): {usd(e.bank.cents)} on {e.bank.asOf}; {y.rowsAfter} transactions after December 31 total {usd(y.rowsAfterCents)}, giving {y.derivedCents != null ? usd(y.derivedCents) : "—"}.</li>}
        {y.printed.map((p, i) => <li key={i}>{p.source}: {usd(p.cents)} {p.agrees === true ? "— agrees" : p.agrees === false ? "— differs" : ""}</li>)}
        <li>History: {e.history.rows} transactions, {e.history.first ?? "—"} to {e.history.last ?? "—"}{e.history.gapMonths.length ? `; no activity in ${e.history.gapMonths.join(", ")}` : "; no month without activity"}{e.history.fromZero ? "; all of them add up to the bank's balance (the history starts at a zero balance)" : ""}.</li>
        {e.daily && <li>Plaid daily balances: {e.daily.days} day(s){e.daily.first ? ` from ${e.daily.first}` : ""}; {e.daily.breaks.length ? `${e.daily.breaks.length} day(s) don't follow from the transactions` : "each day follows from the transactions retrieved"}.</li>}
        {e.exports.map((x) => <li key={x.id}>Bank export “{x.title}”: {x.rows} rows {x.first} to {x.last}; {x.runningBalance ? (x.balanceHoldsTogether ? "running balance holds together" : "running balance doesn't hold together") : "no running balance"}; {x.matched} match the feed{x.onlyInExportCount ? `, ${x.onlyInExportCount} not in the feed` : ""}{x.onlyInFeedCount ? `, ${x.onlyInFeedCount} in the feed but not the export` : ""}.</li>)}
      </ul>
      {e.months.length > 0 && (
        <table className="mt-2 text-xs" data-testid="bank-records-months">
          <tbody>
            {e.months.map((m) => <tr key={m.month}><td className="pr-3">{m.month}</td><td className="pr-3">{m.basis ?? m.status.toLowerCase().replace(/_/g, " ")}</td><td className="pr-3" data-testid="month-posting">{m.posting.text}</td><td className="text-slate-600">{m.basis ? "" : m.bankReported ? `bank reported ${usd(m.bankReported.cents)}` : m.why}</td></tr>)}
          </tbody>
        </table>
      )}
      <div className="mt-2" data-testid="evidence-remaining">
        <p className="text-xs font-semibold">{e.remaining.length ? "Still necessary" : "Nothing further is necessary."}</p>
        <ul className="list-disc pl-5 text-xs">{e.remaining.map((r, i) => <li key={i}>{r}</li>)}</ul>
      </div>
    </div>
  );
}

/** Businesses without an opening balance yet: the bank-records evidence and Tabitha's one-time approval. */
export default async function BankRecordsPage() {
  await connection();
  const { actor, access } = await requireOffice();
  if (!access.isOwner || !(await isReportApprover(actor))) notFound();
  const queue = await openingQueue(actor);
  return (
    <>
      <PageHeader title="Bank records & opening" subtitle="For banks that don't supply a statement: what Coetha proved from the authenticated bank connection, the bank-reported balances and the bank's transaction export, what isn't proved, and the December 31 balance proposed as each business's opening balance. One Approve posts the opening and Coetha continues the year." />
      <p className="mb-3 text-sm"><Link className="underline" href="/owner/books-completion">Books completion</Link> · <Link className="underline" href="/owner/bank-diagnostics">Bank diagnostics</Link></p>
      {!queue.length && <Card title="Nothing waiting"><p className="text-sm text-slate-600" data-testid="bank-records-empty">Every business with a bank connection has its opening balance.</p></Card>}
      <div className="space-y-4">
        {queue.map((c) => {
          const ready = c.accounts.filter((e) => e.yearEnd.proposal && e.ownership.status === "VERIFIED");
          const shown = ready.map((e) => ({ registryId: e.account.id, cents: e.yearEnd.proposal!.cents }));
          const waiting = c.accounts.filter((e) => !ready.includes(e));
          return (
            <Card key={c.clientId} title={`${c.client} · opening as of January 1, ${c.year + 1}`}>
              {c.accounts.map((e) => <Account key={e.account.id} e={e} />)}
              {ready.length > 0 && (
                <div className="mt-4">
                  {waiting.length > 0 && <p className="mb-2 text-xs text-amber-700">Not included (not verified or no balance yet): {waiting.map((e) => e.account.label).join(", ")}. Their opening would be added later with an adjusting entry.</p>}
                  <ActionForm action={approveOpeningFromBankRecordsAction.bind(null, c.clientId, c.year, shown)} confirm={`Post ${c.client}'s opening balances as of January 1, ${c.year + 1}: ${ready.map((e) => `${e.account.label} ${usd(e.yearEnd.proposal!.cents)}`).join(", ")}?`}>
                    <button type="submit" className="rounded-full bg-navy-900 px-4 py-2 text-sm font-semibold text-white" data-testid="approve-opening">Approve opening balance{ready.length === 1 ? "" : "s"}</button>
                  </ActionForm>
                </div>
              )}
            </Card>
          );
        })}
      </div>
    </>
  );
}
