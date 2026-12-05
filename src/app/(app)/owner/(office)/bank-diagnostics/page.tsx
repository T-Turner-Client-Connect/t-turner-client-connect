import Link from "next/link";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { Card, PageHeader } from "@/components/ui";
import { requireOffice } from "@/lib/auth/owner";
import { isReportApprover } from "@/lib/services/bookkeeping-clients";
import { bankDiagnostics } from "@/lib/services/bank-diagnostics";
import { prisma } from "@/lib/prisma";
import { fmtDate, fmtDateTime } from "@/lib/format";

export const metadata = { title: "Bank diagnostics" };

const money = (c: number | null | undefined) => (c == null ? "—" : `${c < 0 ? "−" : ""}$${(Math.abs(c) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);

/** Read-only: Plaid consent, feed mappings, where rows are stored and the balance arithmetic for one client. */
export default async function BankDiagnosticsPage({ searchParams }: { searchParams: Promise<{ client?: string; refs?: string }> }) {
  await connection();
  const { actor, access } = await requireOffice();
  if (!access.isOwner || !(await isReportApprover(actor))) notFound();
  const sp = await searchParams;
  const withFeeds = await prisma.bankConnection.findMany({ where: { status: { not: "DISCONNECTED" } }, select: { clientId: true }, distinct: ["clientId"] });
  const clients = await prisma.client.findMany({ where: { id: { in: withFeeds.map((c) => c.clientId) } }, select: { id: true, displayName: true, businessName: true }, orderBy: { displayName: "asc" } });
  const clientId = sp.client ?? (clients.length === 1 ? clients[0].id : null);
  const d = clientId ? await bankDiagnostics(actor, clientId, (sp.refs ?? "").split(/[\s,]+/).filter(Boolean)) : null;

  return (
    <>
      <PageHeader title="Bank diagnostics" subtitle="Read-only: what Plaid says this connection may use, how each bank account is mapped, where its rows are stored, and the balance arithmetic. Nothing is changed here." />
      <form className="mb-4 flex flex-wrap items-end gap-2" method="get">
        <label className="text-sm">Client{" "}
          <select name="client" defaultValue={clientId ?? ""} className="input">
            <option value="">Choose…</option>
            {clients.map((c) => <option key={c.id} value={c.id}>{c.businessName || c.displayName}</option>)}
          </select>
        </label>
        <label className="text-sm">Find references (e.g. W849 W893){" "}<input name="refs" defaultValue={sp.refs ?? ""} className="input" /></label>
        <button className="rounded-full bg-navy-900 px-4 py-2 text-sm font-semibold text-white" type="submit">Show</button>
      </form>
      {d && (
        <div className="space-y-4" data-testid="bank-diagnostics">
          <p className="text-sm" data-testid="statements-flag"><strong>Client Connect statement retrieval (Netlify PLAID_STATEMENTS_ENABLED): {d.statementsFlagOn ? "on" : "OFF"}</strong>{d.statementsFlagOn ? " · Reconnect adds Statements when Plaid says the connection doesn't have it." : " · While off, Reconnect doesn't ask for Statements and nothing is retrieved."}</p>
          {d.connections.map((c) => (
            <Card key={c.id} title={`${c.institution ?? "Bank"} connection · ${c.status} · ${c.environment}`}>
              <p className="text-sm" data-testid="statements-consent">
                <strong>Statements on this connection (from Plaid): {c.plaid.error ? "couldn't ask Plaid" : c.hasStatements ? "Yes" : "No"}</strong>
                {c.plaid.error ? ` — ${c.plaid.error}` : ` · products: ${c.plaid.products.join(", ") || "none"} · consented: ${c.plaid.consented.join(", ") || "none"} · billed: ${c.plaid.billed.join(", ") || "none"} · available to add: ${c.plaid.available.join(", ") || "none"}`}
              </p>
              <p className="text-sm" data-testid="bank-statements-support">
                <strong>Plaid offers Statements at {c.bank.name ?? c.institution ?? "this bank"}: {c.bank.supportsStatements == null ? `couldn't tell${c.bank.error ? ` — ${c.bank.error}` : ""}` : c.bank.supportsStatements ? "Yes" : "No"}</strong>
                {c.bank.id ? ` · Plaid institution ${c.bank.id}` : ""}{c.bank.products.length ? ` · products there: ${c.bank.products.join(", ")}` : ""}
              </p>
              <p className={`text-sm ${c.readiness.willRequestStatements ? "text-green-800" : "text-red-700"}`} data-testid="reconnect-readiness"><strong>Next Reconnect requests Statements: {c.readiness.willRequestStatements ? "Yes" : "No"}</strong> · {c.readiness.reason}</p>
              <p className="text-xs text-slate-600">Connected {fmtDate(c.createdAt)} · last success {c.lastSuccessAt ? fmtDateTime(c.lastSuccessAt) : "never"}{c.lastError ? ` · last error: ${c.lastError}` : ""}</p>
              <ul className="mt-1 text-xs text-slate-600">
                {c.history.map((h, i) => <li key={i}>{fmtDateTime(h.createdAt)} · {h.action}{h.details ? ` · ${JSON.stringify(h.details)}` : ""}</li>)}
              </ul>
              {c.accounts.map((a) => (
                <div key={a.id} className="mt-3 rounded-lg border border-ivory-200 p-3 text-sm">
                  <p className="font-semibold text-navy-900">{a.name}{a.mask ? ` ••${a.mask}` : ""} · {a.subtype ?? a.type} · feed mapped to {a.mappedGl ?? "no GL account"}</p>
                  <p className="text-xs text-slate-600">Bank-reported balance {money(a.bankBalanceCents)}{a.balanceAsOf ? ` as of ${fmtDateTime(a.balanceAsOf)}` : ""} · available {money(a.availableCents)}</p>
                  <div className="overflow-x-auto">
                    <table className="mt-2 w-full text-xs">
                      <thead><tr className="text-left"><th>GL account holding rows</th><th>Rows</th><th>First–last</th><th>Net of all rows</th><th>Through Dec 31, {d.year}</th><th>After</th><th>Status</th><th>Journal lines in GL</th></tr></thead>
                      <tbody>
                        {a.perGl.map((g) => (
                          <tr key={g.gl} data-testid="rows-per-gl">
                            <td>{g.gl}{g.mapped ? " (current mapping)" : " (NOT the current mapping)"}</td><td>{g.rows}</td><td>{g.first ? fmtDate(g.first) : "—"} – {g.last ? fmtDate(g.last) : "—"}</td>
                            <td>{money(g.sumCents)}</td><td>{money(g.throughYearEnd.cents)} ({g.throughYearEnd.rows})</td><td>{money(g.afterYearEnd.cents)} ({g.afterYearEnd.rows})</td>
                            <td>{Object.entries(g.statuses).map(([k, v]) => `${k} ${v}`).join(", ")}</td><td>{g.journalLines ?? "—"}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  {a.duplicateAcrossGl > 0 && <p className="mt-2 font-semibold text-red-700" data-testid="dup-across-gl">{a.duplicateAcrossGl} bank transactions are stored under more than one GL account (the same Plaid transaction ID). This is a duplicate feed, not separate activity. Nothing has been deleted; Coetha doesn&apos;t post these on her own.</p>}
                  {a.balance && (
                    <p className="mt-2 text-xs" data-testid="balance-math">
                      All rows net to {money(a.balance.allRowsCents)}; the bank reports {money(a.bankBalanceCents)} ({a.balance.allRowsEqualBank ? "equal: the rows reach back to a zero balance, so the history appears to start at the account's opening" : `difference ${money(a.balance.bankMinusRowsCents)}: activity before the first row`}).
                      {" "}December 31, {a.balance.year} balance derived from the bank-reported balance less the activity after it: {money(a.balance.derivedYearEndCents)} (a derivation, not a statement; never posted from here).
                    </p>
                  )}
                  <ul className="mt-2 text-xs">
                    {a.registry.map((r) => <li key={r.id}>Registry account {r.label}: GL {r.gl ?? "none"}{r.sameGlAsFeed ? "" : " — DIFFERENT from the feed's GL"} · {r.active ? "active" : "inactive"} · {r.monitored ? "monitored" : "not monitored"} · ownership {r.ownership}{r.note ? ` (${r.note})` : ""}</li>)}
                    {!a.registry.length && <li>No registry account matches this bank account.</li>}
                  </ul>
                </div>
              ))}
            </Card>
          ))}
          <Card title="Statement retrieval (latest)">
            <ul className="text-xs">{d.statementLog.map((l, i) => <li key={i}>{fmtDateTime(l.createdAt)} · {l.action} · {JSON.stringify(l.details)}</li>)}</ul>
            <p className="mt-2 text-xs">Statements on file: {d.docs.length ? d.docs.map((x) => `${x.title} (${x.scanStatus})`).join("; ") : "none"}</p>
          </Card>
          {d.refs.length > 0 && (
            <Card title={`Rows matching ${d.refs.join(", ")}`}>
              <ul className="text-xs" data-testid="ref-matches">{d.matches.map((m) => <li key={m.id}>{fmtDate(m.date)} · {money(m.amountCents)} · {m.gl} · {m.status} · {m.description}</li>)}</ul>
              {!d.matches.length && <p className="text-xs">No rows match.</p>}
            </Card>
          )}
          <p className="text-xs text-slate-500"><Link className="underline" href="/owner/automation">Coetha &amp; bank feeds</Link></p>
        </div>
      )}
    </>
  );
}
