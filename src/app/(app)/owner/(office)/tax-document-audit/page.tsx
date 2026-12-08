import Link from "next/link";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { ShieldCheck } from "lucide-react";
import { ActionForm } from "@/components/action-form";
import { Badge, Button, Card, EmptyState, PageHeader } from "@/components/ui";
import { requireOffice } from "@/lib/auth/owner";
import { AUDIT_YEARS, HIDDEN_REASON, OUTCOME_LABEL, hiddenBreakdown, taxDocumentAuditReport, type AuditOutcome, type HiddenReason } from "@/lib/services/tax-document-audit";
import { releaseNameOnlyAction, releaseSelfIdHoldsAction, restoreAuditHiddenAction, startTaxAuditAction } from "@/app/actions/tax-document-audit";
import { fmtDateTime } from "@/lib/format";

export const metadata = { title: "Tax document audit" };

const ORDER: AuditOutcome[] = ["VERIFIED_ID", "VERIFIED_CONSISTENT", "VERIFIED_NAME", "MOVED", "HELD", "HIDDEN_UNVERIFIED", "SKIPPED"];
const TONE: Record<AuditOutcome, "green" | "amber" | "red" | "gray" | "navy"> = { VERIFIED_ID: "green", VERIFIED_CONSISTENT: "green", VERIFIED_NAME: "navy", MOVED: "amber", HELD: "red", HIDDEN_UNVERIFIED: "amber", SKIPPED: "gray" };

export default async function TaxDocumentAuditPage() {
  await connection();
  const { actor, access } = await requireOffice();
  if (!access.isOwner) notFound();
  const r = await taxDocumentAuditReport(actor);
  const hidden = r.run ? await hiddenBreakdown(actor) : null;
  const reviewed = Object.values(r.counts).reduce((a, b) => a + b, 0);
  const running = r.run && !r.run.finishedAt;

  return (
    <>
      <PageHeader
        title="Tax document audit"
        subtitle={`Every tax document our office uploaded for tax years ${AUDIT_YEARS.from}–${AUDIT_YEARS.to} is read and checked against the client it's filed under, using what is printed on it (SSN, EIN, names), never the file name. Anything wrong or unverifiable is hidden from the portal automatically. It runs on its own; you don't need to open any client's portal.`}
      />

      <Card className="mb-5" title={<span className="flex items-center gap-2"><ShieldCheck className="size-5 text-gold-600" aria-hidden /> Status</span>}>
        {!r.run ? (
          <p className="text-sm text-navy-800">Not started yet. It starts automatically within 15 minutes, or start it now. {r.inScope} documents are in scope.</p>
        ) : (
          <p className="text-sm text-navy-800" data-testid="audit-status">
            {running ? <Badge tone="gold">Running</Badge> : <Badge tone="green">Finished {fmtDateTime(r.run.finishedAt!)}</Badge>} Started {fmtDateTime(r.run.startedAt)} · <strong>{reviewed}</strong> of {r.run.total || r.inScope} reviewed
            {running && " · it continues every 15 minutes; refresh this page to see progress."}
          </p>
        )}
        {!running && (
          <ActionForm action={startTaxAuditAction} className="mt-3" confirm={r.run ? "Run the audit again over every 2022–2025 tax document?" : undefined}>
            <Button type="submit" variant={r.run ? "secondary" : "primary"}>{r.run ? "Run the audit again" : "Start the audit now"}</Button>
          </ActionForm>
        )}
      </Card>

      {r.run && (
        <Card className="mb-5" title="Restore access to what the audit hid">
          <p className="text-sm text-navy-800">Puts every document the audit hid because it couldn&apos;t verify it back in the client&apos;s portal. Documents moved to another client, or held because they show another client&apos;s SSN, EIN or name, stay hidden for your decision. Nothing is deleted or moved.</p>
          <p className="mt-2 text-sm text-navy-800"><Link className="font-semibold underline" href="/owner/tax-document-audit/review" data-testid="open-review">Review and release the hidden documents, client by client →</Link> Open each one and release it to the portal, or move it to the right client, one at a time or many at once.</p>
          <ActionForm action={restoreAuditHiddenAction} className="mt-3" confirm="Restore every document the audit hid for lack of verification to how it was before the audit? Documents showing another client's details stay hidden.">
            <Button type="submit" data-testid="restore-audit-hidden">Restore access</Button>
          </ActionForm>
          {hidden && (
            <div className="mt-4" data-testid="hidden-breakdown">
              <p className="text-sm font-semibold text-navy-900">{hidden.total} tax document{hidden.total === 1 ? " is" : "s are"} not visible in the portal right now, for these reasons:</p>
              <table className="mt-2 w-full text-sm">
                <tbody>
                  {(Object.keys(HIDDEN_REASON) as HiddenReason[]).map((k) => (
                    <tr key={k} className="border-t border-navy-100">
                      <td className="py-1.5 pr-3 text-navy-800">{HIDDEN_REASON[k]}</td>
                      <td className="py-1.5 text-right font-semibold tabular-nums" data-testid={`hidden-${k}`}>{hidden.counts[k]}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {hidden.counts.HELD_SELF_ID > 0 && (
                <div className="mt-3 rounded-xl border border-ivory-200 p-3">
                  <p className="text-sm text-navy-800"><strong>{hidden.counts.HELD_SELF_ID}</strong> held only because the SSN/EIN printed on them isn&apos;t the one on file for the client they&apos;re filed under. The client&apos;s own name is on each, and no other client&apos;s SSN, EIN or name is. This is usually a spouse&apos;s or dependent&apos;s form, or an SSN missing from the client record.</p>
                  <ActionForm action={releaseSelfIdHoldsAction} className="mt-2" confirm={`Release these ${hidden.counts.HELD_SELF_ID} documents to their clients' portals? Each one is checked again first; any that shows another client's details stays held.`}>
                    <Button type="submit" data-testid="release-self-id">Release these {hidden.counts.HELD_SELF_ID}</Button>
                  </ActionForm>
                </div>
              )}
              {(Object.entries(hidden.examples) as [HiddenReason, NonNullable<(typeof hidden.examples)[HiddenReason]>][]).filter(([, list]) => list.length).map(([k, list]) => (
                <details key={k} className="mt-3">
                  <summary className="cursor-pointer text-sm text-navy-800 underline">{HIDDEN_REASON[k]}: examples ({list.length}{hidden.counts[k] > list.length ? ` of ${hidden.counts[k]}` : ""})</summary>
                  <ul className="mt-2 space-y-1.5 text-xs text-navy-800">
                    {list.map((d) => (
                      <li key={d.id}><strong>{d.client}</strong> · {d.year ?? ""} {d.title}: {d.detail}</li>
                    ))}
                  </ul>
                </details>
              ))}
            </div>
          )}
        </Card>
      )}

      {r.run && (
        <>
          <Card className="mb-5" title="Summary">
            {r.summary && (
              <dl className="grid gap-3 text-sm sm:grid-cols-4" data-testid="audit-summary">
                <div><dt className="text-slate-600">Reviewed</dt><dd className="text-2xl font-bold text-navy-900">{reviewed}</dd></div>
                <div><dt className="text-slate-600">Strongly verified (SSN/EIN)</dt><dd className="text-2xl font-bold text-emerald-800">{r.summary.strong}</dd></div>
                <div><dt className="text-slate-600">Name only</dt><dd className="text-2xl font-bold text-navy-900">{r.summary.nameOnly}</dd></div>
                <div><dt className="text-slate-600">Questionable (on hold)</dt><dd className="text-2xl font-bold text-red-800">{r.summary.questionable}</dd></div>
                <div><dt className="text-slate-600">Hidden, couldn&apos;t verify</dt><dd className="text-2xl font-bold text-amber-800">{r.summary.hidden}</dd></div>
                <div><dt className="text-slate-600">Corrected (moved to the right client)</dt><dd className="text-2xl font-bold text-amber-800">{r.summary.corrected}</dd></div>
                <div><dt className="text-slate-600">Released on strong evidence</dt><dd className="text-2xl font-bold text-emerald-800">{r.summary.released}</dd></div>
                <div><dt className="text-slate-600">Unresolved</dt><dd className="text-2xl font-bold text-red-800">{r.summary.questionable + r.summary.hidden + r.summary.nameOnlyStillHidden}</dd></div>
              </dl>
            )}
            {r.summary && r.summary.nameOnlyStillHidden > 0 && !running && (
              <div className="mt-4 rounded-xl border border-navy-100 bg-ivory-50 p-3 text-sm">
                <p><strong>{r.summary.nameOnlyStillHidden}</strong> document{r.summary.nameOnlyStillHidden === 1 ? " was" : "s were"} hidden earlier and now match their client by name only, with no conflicting SSN/EIN. They stay hidden unless you release them.</p>
                <ActionForm action={releaseNameOnlyAction} className="mt-2" confirm={`Release ${r.summary.nameOnlyStillHidden} name-only verified document(s) back to their clients' portals?`}>
                  <Button type="submit" variant="secondary">Release the name-only verified documents</Button>
                </ActionForm>
              </div>
            )}
            <ul className="mt-4 space-y-1 text-sm">
              {ORDER.filter((o) => r.counts[o]).map((o) => <li key={o}><Badge tone={TONE[o]}>{r.counts[o]}</Badge> {OUTCOME_LABEL[o]}</li>)}
            </ul>
            {r.byYear.length > 0 && (
              <table className="mt-4 w-full text-sm">
                <thead className="text-left text-xs uppercase text-slate-500"><tr><th className="py-1">Tax year</th><th>Verified</th><th>Moved</th><th>Held</th><th>Hidden</th></tr></thead>
                <tbody className="divide-y divide-ivory-200">
                  {r.byYear.map((y) => {
                    const c = y as unknown as Record<string, number>;
                    return <tr key={y.year}><td className="py-1 font-semibold">{y.year || "—"}</td><td>{(c.VERIFIED_ID ?? 0) + (c.VERIFIED_CONSISTENT ?? 0)} strong · {c.VERIFIED_NAME ?? 0} name</td><td>{c.MOVED ?? 0}</td><td>{c.HELD ?? 0}</td><td>{c.HIDDEN_UNVERIFIED ?? 0}</td></tr>;
                  })}
                </tbody>
              </table>
            )}
          </Card>

          <Card className="mb-5" title={`Needs your attention · ${r.attention.filter((a) => a.outcome !== "MOVED").length} to decide, ${r.counts.MOVED ?? 0} corrected`}>
            {r.attention.length === 0 ? (
              <EmptyState title="Nothing needs attention">Every document reviewed so far is verified.</EmptyState>
            ) : (
              <ul className="divide-y divide-ivory-200 text-sm" data-testid="audit-attention">
                {r.attention.map((a) => (
                  <li key={a.id} className="py-2">
                    <p><Badge tone={TONE[a.outcome as AuditOutcome]}>{a.outcome === "MOVED" ? "Corrected" : a.outcome === "HELD" ? "Decide" : "Hidden"}</Badge> <strong>{a.title}</strong>{a.year ? ` · ${a.year}` : ""} · filed under <Link className="underline" href={`/clients/${a.clientId}?tab=documents`}>{a.filedUnder}</Link>{a.movedTo && <> → moved to <Link className="underline" href={`/clients/${a.movedToClientId}?tab=documents`}>{a.movedTo}</Link></>}</p>
                    <p className="text-xs text-slate-600">{a.detail}{a.action ? ` · ${a.action}` : ""}{a.visibilityBefore === "PUBLISHED" ? " · it was visible to the client before the audit" : ""}{a.nowVisible ? " · visible again (released)" : ""}</p>
                  </li>
                ))}
              </ul>
            )}
            <p className="mt-3 text-xs text-slate-600">
              Held, moved and hidden documents: review and release them in <Link className="underline" href="/owner/tax-document-audit/review">Review hidden tax documents</Link> (release to this client&apos;s portal, or move to the right client and release there).
            </p>
          </Card>

          <Card className="mb-5" title={`Possible confidentiality exposures · ${r.exposures.length}`}>
            <p className="mb-2 text-xs text-slate-600">From the document access log: a client portal login that opened a document while it was filed under the wrong client, before the audit corrected or hid it. A login that also belongs to the document&apos;s true owner (for example a spouse on both records) isn&apos;t listed.</p>
            {r.exposures.length === 0 ? <p className="text-sm text-emerald-800" data-testid="no-exposures">None found: no client opened another taxpayer&apos;s document.</p> : (
              <ul className="divide-y divide-ivory-200 text-sm" data-testid="exposures">
                {r.exposures.map((e, i) => (
                  <li key={i} className="py-2">
                    <Badge tone={e.certain ? "red" : "amber"}>{e.certain ? "Exposure" : "Possible exposure"}</Badge> <strong>{e.title}</strong>{e.year ? ` · ${e.year}` : ""} · filed under {e.filedUnder}{e.owner ? ` · belongs to ${e.owner}` : " · owner not yet established"}
                    <span className="block text-xs text-slate-600">{e.action === "DOWNLOAD" ? "Downloaded" : "Viewed"} by {e.viewer} on {fmtDateTime(e.at)}</span>
                  </li>
                ))}
              </ul>
            )}
          </Card>

          <Card className="mb-5" title={`Portal logins to check · ${r.loginMismatches.length}`}>
            <p className="mb-2 text-xs text-slate-600">Portal logins on clients with 2022–2025 tax documents whose name and email aren&apos;t found on that client&apos;s record. Usually a nickname or a family member; check each one is the right person.</p>
            {r.loginMismatches.length === 0 ? <p className="text-sm text-emerald-800">None: every login matches its client.</p> : (
              <ul className="space-y-1 text-sm" data-testid="login-mismatches">
                {r.loginMismatches.map((m, i) => <li key={i}><Link className="underline" href={`/clients/${m.clientId}?tab=portal`}>{m.client}</Link> · login name “{m.login}”</li>)}
              </ul>
            )}
          </Card>
        </>
      )}
    </>
  );
}
