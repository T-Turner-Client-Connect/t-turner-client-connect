import { notFound } from "next/navigation";
import { ActionForm } from "@/components/action-form";
import { PageHeader } from "@/components/ui";
import { requireOffice } from "@/lib/auth/owner";
import { classificationReport, TAX_CLASSIFICATIONS } from "@/lib/services/tax-classification";
import { saveClassificationsAction } from "@/app/actions/bk-workflow";

export const metadata = { title: "Tax classifications" };

/**
 * How every bookkeeping client files, on one page, so Tabitha sets them all at once instead of
 * client by client. Rows not set yet come first, preselected from what the client record's entity
 * type already says; nothing is saved until she clicks Save. Owner only.
 */
export default async function TaxClassificationsPage() {
  const { access } = await requireOffice();
  if (!access.isOwner) notFound();
  const rows = await classificationReport();
  const missing = rows.filter((r) => !r.current).length;
  return (
    <>
      <PageHeader title="Tax classifications" subtitle="How each business files. Coetha won't record payroll or owner draws for a business until its classification is set. Rows not set yet are listed first and preselected from the client's entity type where it says one; check each, then save once." />
      <p className="mb-4 text-sm"><span className="rounded-full bg-red-50 px-3 py-1 font-semibold text-red-800">{missing} not set</span> <span className="ml-2 rounded-full bg-emerald-50 px-3 py-1 font-semibold text-emerald-800">{rows.length - missing} set</span></p>
      <ActionForm action={saveClassificationsAction} className="rounded-2xl border border-ivory-200 bg-white p-4 text-sm shadow-sm">
        <table className="w-full" data-testid="tax-classifications">
          <thead><tr className="text-left text-xs uppercase text-slate-500"><th className="py-2">Business</th><th className="py-2">How it files</th></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.clientId} className="border-t border-ivory-200">
                <td className="py-2 pr-3 font-semibold text-navy-900">{r.name}{!r.current && <span className="ml-2 rounded bg-red-50 px-1.5 text-xs font-normal text-red-800">not set</span>}{r.suggested && <span className="ml-2 text-xs font-normal text-slate-500">(preselected from the client record)</span>}</td>
                <td className="py-2">
                  <select name={`c:${r.clientId}`} defaultValue={r.current ?? r.suggested ?? ""} className="input max-w-md" aria-label={`How ${r.name} files`}>
                    <option value="">— not set —</option>
                    {Object.entries(TAX_CLASSIFICATIONS).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
                  </select>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="mt-3 text-xs text-slate-600">A future change, such as an S-corp election effective January 1, is a dated election on the client&apos;s profile, not a change here. Saving records your decision for each changed row; nothing posted is reclassified.</p>
        <button type="submit" className="mt-3 rounded-lg bg-navy-900 px-4 py-2 font-semibold text-white hover:bg-navy-800" data-testid="save-classifications">Save classifications</button>
      </ActionForm>
    </>
  );
}
