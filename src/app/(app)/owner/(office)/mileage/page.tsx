import { notFound } from "next/navigation";
import { ActionForm } from "@/components/action-form";
import { PageHeader } from "@/components/ui";
import { requireOffice } from "@/lib/auth/owner";
import { ownerMileageView } from "@/lib/services/mileage";
import { setMileageEnabledAction, setMileageRateAction } from "@/app/actions/mileage";
import { MILEAGE_START, milesText, rateText } from "@/lib/mileage";

export const metadata = { title: "Mileage Tracker" };

/**
 * SmartDrive (Mileage Tracker) oversight: the IRS rate by effective date, which clients use it,
 * their year's miles, unanswered trips and whether they share with Coetha. Never routes or places.
 */
export default async function OwnerMileagePage() {
  const { actor, access } = await requireOffice();
  if (!access.isOwner) notFound();
  const v = await ownerMileageView(actor);
  return (
    <>
      <PageHeader title="Mileage Tracker (SmartDrive)" subtitle="Phase 1, the web version in the client portal: clients tap Start with the page open or enter trips by hand. Free for bookkeeping clients; you can turn it on for any other client. Trips are a tax-time record; nothing posts to the books. You see totals only, never routes or saved places." />
      <ActionForm action={setMileageRateAction} className="mb-5 flex flex-wrap items-end gap-3 rounded-2xl border border-ivory-200 bg-white p-4 text-sm shadow-sm">
        <label className="font-semibold text-navy-900">Takes effect
          <input name="effectiveFrom" type="date" min={MILEAGE_START} defaultValue={`${v.year}-01-01`} className="input mt-1" />
        </label>
        <label className="font-semibold text-navy-900">IRS business rate (cents per mile)
          <input name="rate" inputMode="decimal" required className="input mt-1 w-32" placeholder="e.g. 72.5" />
        </label>
        <button type="submit" className="rounded-lg bg-navy-900 px-4 py-2 font-semibold text-white hover:bg-navy-800">Save rate</button>
        <span className="w-full text-xs text-slate-600">{v.rates.length ? v.rates.map((r) => `${rateText(r.rateTenthCents)} from ${r.effectiveFrom}`).join(" · ") : "No rate entered yet. Enter the IRS rate once it's published; if the IRS changes it midyear, add the new rate with its effective date."}</span>
      </ActionForm>
      <div className="rounded-2xl border border-ivory-200 bg-white p-4 text-sm shadow-sm">
        <table className="w-full" data-testid="mileage-clients">
          <thead><tr className="text-left text-xs uppercase text-slate-500"><th className="py-2">Client</th><th>Access</th><th>{v.year} miles</th><th>Business</th><th>Unanswered</th><th>Shares with Coetha</th><th /></tr></thead>
          <tbody>
            {v.clients.map((c) => (
              <tr key={c.id} className="border-t border-ivory-200">
                <td className="py-2 font-semibold text-navy-900">{c.name}</td>
                <td>{c.free ? "Free (bookkeeping)" : c.enabledByOffice ? "Turned on by you" : "Off"}</td>
                <td>{c.trips ? `${milesText(c.totalTenths)} · ${c.trips} trips` : "—"}</td>
                <td>{c.businessTenths ? milesText(c.businessTenths) : "—"}</td>
                <td>{c.unanswered || "—"}</td>
                <td>{c.sharing ? "Yes" : "No"}</td>
                <td className="text-right">
                  {!c.free && (
                    <ActionForm action={setMileageEnabledAction.bind(null, c.id, !c.enabledByOffice)} confirm={c.enabledByOffice ? "Turn the Mileage Tracker off for this client? Their trips stay on record." : "Turn on the Mileage Tracker for this client (no charge in Phase 1)?"}>
                      <button type="submit" className="text-xs font-semibold text-navy-900 underline">{c.enabledByOffice ? "Turn off" : "Turn on"}</button>
                    </ActionForm>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
