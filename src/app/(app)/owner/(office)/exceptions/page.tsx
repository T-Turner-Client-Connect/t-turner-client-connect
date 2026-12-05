import Link from "next/link";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { Card, PageHeader } from "@/components/ui";
import { requireOffice } from "@/lib/auth/owner";
import { isReportApprover } from "@/lib/services/bookkeeping-clients";
import { ownerExceptions } from "@/lib/services/owner-exceptions";
import { fmtDate, fmtDateTime } from "@/lib/format";

export const metadata = { title: "Exceptions" };

const money = (c: number | null | undefined) => (c == null ? "—" : `${c < 0 ? "−" : ""}$${(Math.abs(c) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);

/** Only what Coetha couldn't resolve, across every bookkeeping client: why, and what she checked. */
export default async function ExceptionsPage() {
  await connection();
  const { actor, access } = await requireOffice();
  if (!access.isOwner || !(await isReportApprover(actor))) notFound();
  const x = await ownerExceptions(actor);
  const coetha = (clientId: string) => `/bookkeeping/${clientId}/coetha`;

  return (
    <>
      <PageHeader title="Exceptions" subtitle={<>Only what Coetha couldn&apos;t resolve from verified records and the business&apos;s established rules. Routine transactions post on their own under your standing authorization, whatever the amount; an exception never holds up the rest.</>} />
      <p className="mb-4 text-sm font-semibold text-navy-900" data-testid="exceptions-total">{x.total ? `${x.total} item${x.total === 1 ? "" : "s"} need your decision.` : "Nothing needs your decision."}</p>
      <div className="space-y-4">
        {x.unverified.length > 0 && (
          <Card title={`Accounts not verified yet (${x.unverified.length}): nothing on them can post`}>
            <ul className="divide-y divide-ivory-200 text-sm" data-testid="exc-unverified">
              {x.unverified.map((a) => (
                <li key={a.id} className="py-2">
                  <p className="font-semibold text-navy-900"><Link className="underline" href={`/owner/bank-diagnostics?client=${a.clientId}`}>{a.client}</Link> · {a.nickname || a.institution}{a.last4 ? ` ••${a.last4}` : ""} · {a.ownershipStatus.replace(/_/g, " ").toLowerCase()}{a.waiting != null ? ` · ${a.waiting} rows waiting` : ""}</p>
                  <p className="text-xs text-slate-700">Why: {a.lastReason ?? a.ownershipNote ?? "No bank statement on file to verify it."}{a.lastAt ? ` (${fmtDateTime(a.lastAt)})` : ""}</p>
                </li>
              ))}
            </ul>
          </Card>
        )}
        {x.statements.length > 0 && (
          <Card title={`Uploaded statements Coetha couldn't match (${x.statements.length})`}>
            <ul className="divide-y divide-ivory-200 text-sm" data-testid="exc-statements">
              {x.statements.map((s) => (
                <li key={s.documentId} className="py-2">
                  <p className="font-semibold text-navy-900"><Link className="underline" href={`/bookkeeping/${s.clientId}`}>{s.client}</Link> · {s.title}</p>
                  <p className="text-xs text-slate-700">Why: {s.reason} ({fmtDateTime(s.at)})</p>
                </li>
              ))}
            </ul>
          </Card>
        )}
        <Card title={`Held by Coetha (${x.held.length})`}>
          {x.held.length ? (
            <ul className="divide-y divide-ivory-200 text-sm" data-testid="exc-held">
              {x.held.map((h) => (
                <li key={h.id} className="py-2">
                  <p className="font-semibold text-navy-900"><Link className="underline" href={coetha(h.clientId)}>{h.client}</Link> · {fmtDate(h.date)} · {money(h.amountCents)} · {h.description}</p>
                  <p className="text-sm text-navy-800">Why: {h.reason}{h.proposed ? ` (Coetha's classification: ${h.proposed})` : ""}</p>
                  <details className="text-xs text-slate-700"><summary className="cursor-pointer">What Coetha checked</summary><ul className="ml-4 list-disc">{h.checked.map((c, i) => <li key={i}>{c}</li>)}</ul></details>
                </li>
              ))}
            </ul>
          ) : <p className="text-sm text-slate-600">None.</p>}
        </Card>
        <Card title={`Uncertain classifications (${x.uncertain.length})`}>
          {x.uncertain.length ? (
            <ul className="divide-y divide-ivory-200 text-sm" data-testid="exc-uncertain">
              {x.uncertain.map((u) => (
                <li key={u.id} className="py-2">
                  <p className="font-semibold text-navy-900"><Link className="underline" href={coetha(u.clientId)}>{u.client}</Link> · {fmtDate(u.date)} · {money(u.amountCents)} · {u.description}</p>
                  <p className="text-xs text-slate-700">Coetha&apos;s best guess: {u.proposed ?? "none"} ({Math.round((u.confidence ?? 0) * 100)}% sure). {u.reason}</p>
                </li>
              ))}
            </ul>
          ) : <p className="text-sm text-slate-600">None.</p>}
        </Card>
        <Card title={`Possible duplicates and changed rows (${x.flagged.length})`}>
          {x.flagged.length ? (
            <ul className="divide-y divide-ivory-200 text-sm" data-testid="exc-flagged">
              {x.flagged.map((f) => <li key={f.id} className="py-2"><span className="font-semibold">{f.client}</span> · {fmtDate(f.date)} · {money(f.amountCents)} · {f.description} · {f.flag?.replace(/_/g, " ").toLowerCase()}{f.flagNote ? `: ${f.flagNote}` : ""}</li>)}
            </ul>
          ) : <p className="text-sm text-slate-600">None.</p>}
        </Card>
        <Card title={`Reconciliation discrepancies (${x.discrepancies.length})`}>
          {x.discrepancies.length ? (
            <ul className="divide-y divide-ivory-200 text-sm" data-testid="exc-discrepancies">
              {x.discrepancies.map((r) => <li key={r.id} className="py-2"><span className="font-semibold">{r.client}</span> · {r.bookkeepingAccount.nickname || r.bookkeepingAccount.institution}{r.bookkeepingAccount.last4 ? ` ••${r.bookkeepingAccount.last4}` : ""} · {r.year}-{String(r.month).padStart(2, "0")} · statement and books differ by {money(r.differenceCents)}</li>)}
            </ul>
          ) : <p className="text-sm text-slate-600">None.</p>}
        </Card>
      </div>
    </>
  );
}
