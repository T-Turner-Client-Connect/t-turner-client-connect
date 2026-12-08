import { notFound } from "next/navigation";
import { connection } from "next/server";
import { ActionForm } from "@/components/action-form";
import { Badge, Button, Card, EmptyState, PageHeader } from "@/components/ui";
import { requireOffice } from "@/lib/auth/owner";
import { diagnosticReport, technicalProblems } from "@/lib/services/technical-reports";
import { resolveTechnicalProblemAction } from "@/app/actions/technical-problems";
import { fmtDateTime } from "@/lib/format";

export const metadata = { title: "Technical problems" };

export default async function TechnicalProblemsPage() {
  await connection();
  const { actor, access } = await requireOffice();
  if (!access.isOwner) notFound();
  const [list, report] = await Promise.all([technicalProblems(actor), diagnosticReport(actor)]);
  const open = list.filter((p) => !p.resolvedAt);
  return (
    <>
      <PageHeader title="Technical problems" subtitle="Software failures Coetha ran into while working, for IT support. You don't need to troubleshoot them: Coetha carries on with everything they don't affect. The diagnostic report below has no client names or identifying numbers." />
      <Card className="mb-5" title={`Diagnostic report for IT · ${open.length} open`}>
        <textarea readOnly value={report} rows={Math.min(18, 4 + open.length * 2)} className="w-full rounded-lg border border-navy-200 p-2 font-mono text-xs" data-testid="diagnostic-report" aria-label="Diagnostic report" />
      </Card>
      <Card title="All reports (last 30 days)">
        {!list.length ? <EmptyState title="No technical problems">Nothing has failed in the last 30 days.</EmptyState> : (
          <ul className="divide-y divide-ivory-200 text-sm" data-testid="technical-problems">
            {list.map((p) => (
              <li key={p.id} className="py-2">
                <p><Badge tone={p.resolvedAt ? "green" : "amber"}>{p.resolvedAt ? "Resolved" : "Open"}</Badge> <strong>{p.area}</strong> · {p.client} · {fmtDateTime(p.at)}</p>
                <p className="text-xs text-slate-600">{p.what}{p.error ? ` · ${p.error}` : ""}{p.resolution ? ` · fixed: ${p.resolution}` : ""}</p>
                {!p.resolvedAt && (
                  <ActionForm action={resolveTechnicalProblemAction.bind(null, p.id)} className="mt-1 flex flex-wrap gap-2">
                    <input name="note" placeholder="What fixed it (optional)" className="w-64 max-w-full rounded-lg border border-navy-200 px-2 py-1 text-xs" />
                    <Button type="submit" variant="secondary">Mark resolved</Button>
                  </ActionForm>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>
    </>
  );
}
