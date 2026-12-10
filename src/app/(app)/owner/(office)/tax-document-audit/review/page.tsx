import Link from "next/link";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { ActionForm } from "@/components/action-form";
import { Badge, Button, Card, EmptyState, PageHeader } from "@/components/ui";
import { requireOffice } from "@/lib/auth/owner";
import { prisma } from "@/lib/prisma";
import { downloadToken } from "@/lib/services/documents";
import { HIDDEN_REASON, hiddenTaxReview, MAY_SHOW_ANOTHER_CLIENT, NOT_RELEASED_BY_RELEASE_ALL, type HiddenReason } from "@/lib/services/tax-document-audit";
import { releaseAllHiddenTaxDocsAction, releaseReviewedTaxDocsAction } from "@/app/actions/tax-document-audit";

export const metadata = { title: "Review hidden tax documents" };

const SHORT: Record<HiddenReason, string> = {
  RESTORABLE: "Couldn't verify",
  HELD_SELF_ID: "Own name, other SSN/EIN",
  HELD_OTHER_ID: "Another client's SSN/EIN",
  HELD_MULTI: "Several clients on it",
  HELD_NAME: "Another client's name",
  HELD_OTHER: "Held (other)",
  MOVED: "Moved here by the audit",
  NOT_CLEAN: "Virus scan not passed",
  STAFF_ONLY_BEFORE: "Staff-only before the audit",
};
const TONE: Record<HiddenReason, "green" | "amber" | "red" | "gray" | "navy"> = { RESTORABLE: "navy", HELD_SELF_ID: "amber", HELD_OTHER_ID: "red", HELD_MULTI: "red", HELD_NAME: "amber", HELD_OTHER: "amber", MOVED: "amber", NOT_CLEAN: "gray", STAFF_ONLY_BEFORE: "gray" };

export default async function HiddenTaxReviewPage({ searchParams }: { searchParams: Promise<{ q?: string }> }) {
  await connection();
  const { actor, access } = await requireOffice();
  if (!access.isOwner) notFound();
  const { q = "" } = await searchParams;
  const [r, clients] = await Promise.all([
    hiddenTaxReview(actor),
    prisma.client.findMany({ where: { archivedAt: null }, orderBy: { displayName: "asc" }, select: { id: true, displayName: true, businessName: true } }),
  ]);
  const needle = q.trim().toLowerCase();
  const groups = needle ? r.groups.filter((g) => g.client.toLowerCase().includes(needle)) : r.groups;
  const label = (c: { displayName: string; businessName: string | null }) => c.businessName || c.displayName;
  const releaseAllCount = r.groups.reduce((n, g) => n + g.docs.filter((d) => !NOT_RELEASED_BY_RELEASE_ALL.includes(d.reason)).length, 0);

  return (
    <>
      <PageHeader
        title="Review hidden tax documents"
        subtitle="Every 2022–2025 tax document that isn't in a client's portal right now, grouped by the client it's filed under. Open each one, then release it to that client's portal or move it to the right client and release it there, one at a time or several at once. Nothing is released until you choose it here, and no client is notified."
      />
      <p className="mb-4 text-sm"><Link className="underline" href="/owner/tax-document-audit">← Tax document audit</Link></p>

      <Card className="mb-5">
        <form className="flex flex-wrap items-end gap-2" action="/owner/tax-document-audit/review">
          <label className="text-sm text-navy-800">Find a client
            <input name="q" defaultValue={q} className="mt-1 block w-64 max-w-full rounded-lg border border-navy-200 px-3 py-1.5 text-sm" placeholder="Name" />
          </label>
          <Button type="submit" variant="secondary">Filter</Button>
        </form>
        <p className="mt-2 text-sm text-navy-800" data-testid="review-total"><strong>{r.total}</strong> hidden across <strong>{r.groups.length}</strong> client{r.groups.length === 1 ? "" : "s"}{needle ? ` · showing ${groups.length}` : ""}.</p>
        {releaseAllCount > 0 && (
          <ActionForm action={releaseAllHiddenTaxDocsAction} className="mt-3 border-t border-ivory-200 pt-3" confirm={`Release ${releaseAllCount} hidden tax documents to the portal of the client each is filed under? Documents held because another client's SSN/EIN or name may be on them are NOT included; they stay held for your review one by one. Each release is recorded in the audit log; nothing is deleted and no client is notified.`}>
            <Button type="submit" data-testid="release-all-hidden">Release all {releaseAllCount} to their clients&apos; portals</Button>
            <p className="mt-1 text-xs text-slate-600">Not included, and never released in bulk: documents held because another client&apos;s SSN/EIN or name may be on them (more than one client&apos;s identifiers, or an ownership hold for another reason): review those one by one below. Also not included: files that haven&apos;t passed the virus scan, and files that were staff-only before the audit. Large batches release in parts: press again until none remain.</p>
          </ActionForm>
        )}
      </Card>

      <datalist id="all-clients">{clients.map((c) => <option key={c.id} value={`${label(c)} — ${c.id}`} />)}</datalist>
      {!groups.length ? <EmptyState title="Nothing hidden">Every 2022–2025 tax document is in its client&apos;s portal.</EmptyState> : groups.map((g) => {
        const formId = `rv-${g.clientId}`;
        // The per-client bulk button never includes a document that may show another client: those are ticked one by one.
        const releasable = g.docs.filter((d) => d.clean && !MAY_SHOW_ANOTHER_CLIENT.includes(d.reason));
        return (
          <Card key={g.clientId} className="mb-4" title={<span>{g.client} <span className="text-sm font-normal text-slate-600">· {g.docs.length} hidden</span></span>}>
            <ul className="divide-y divide-ivory-200" data-testid={`review-group-${g.clientId}`}>
              {g.docs.map((d) => (
                <li key={d.id} className="flex gap-3 py-2 text-sm">
                  <input type="checkbox" name="ids" value={d.id} form={formId} disabled={!d.clean} aria-label={`Select ${d.title}`} className="mt-1 size-4 shrink-0" />
                  <div className="min-w-0">
                    <p><a className="font-semibold text-navy-900 underline" href={`/api/documents/${downloadToken(d.id, { staffId: actor.id })}`} target="_blank" rel="noopener">{d.title}</a>{d.year ? ` · ${d.year}` : ""} <Badge tone={TONE[d.reason]}>{SHORT[d.reason]}</Badge></p>
                    <p className="text-xs text-slate-600" title={HIDDEN_REASON[d.reason]}>{d.detail ?? HIDDEN_REASON[d.reason]}{d.candidates.length ? ` · may belong to ${d.candidates.map((c) => c.label).join(", ")}` : ""}</p>
                    {d.candidates.length > 0 && (
                      <div className="mt-1 flex flex-wrap gap-2">
                        {d.candidates.map((c) => (
                          <ActionForm key={c.id} action={releaseReviewedTaxDocsAction} confirm={`Move “${d.title}” to ${c.label} and release it to their portal?`}>
                            <input type="hidden" name="ids" value={d.id} /><input type="hidden" name="intent" value="move" /><input type="hidden" name="moveTo" value={c.id} />
                            <button type="submit" disabled={!d.clean} className="rounded-lg border border-navy-200 bg-white px-2.5 py-1 text-xs font-semibold text-navy-900 hover:bg-ivory-50 disabled:opacity-50">Move to {c.label} and release</button>
                          </ActionForm>
                        ))}
                      </div>
                    )}
                  </div>
                </li>
              ))}
            </ul>
            <ActionForm id={formId} action={releaseReviewedTaxDocsAction} className="mt-3 flex flex-wrap items-center gap-2 border-t border-ivory-200 pt-3">
              {releasable.map((d) => <input key={d.id} type="hidden" name="all" value={d.id} />)}
              <Button type="submit" name="intent" value="release" data-testid={`release-selected-${g.clientId}`}>Release selected to {g.client}&apos;s portal</Button>
              {releasable.length > 1 && <Button type="submit" name="scope" value="all" variant="secondary">Release all {releasable.length} to {g.client}</Button>}
              <span className="ml-auto flex flex-wrap items-center gap-2">
                <input name="moveTo" list="all-clients" aria-label="Move selected to" placeholder="Move selected to… (type a name)" className="w-64 max-w-full rounded-lg border border-navy-200 px-2 py-1.5 text-sm" />
                <Button type="submit" name="intent" value="move" variant="secondary">Move and release</Button>
              </span>
            </ActionForm>
          </Card>
        );
      })}
    </>
  );
}
