import { notFound } from "next/navigation";
import { ActionForm } from "@/components/action-form";
import { PageHeader } from "@/components/ui";
import { requireOffice } from "@/lib/auth/owner";
import { ownerMileageView } from "@/lib/services/mileage";
import { setMileageAddOnAction, setMileageRateAction } from "@/app/actions/mileage";
import { MILEAGE_PRICE, MILEAGE_START_YEAR, milesText, rateText } from "@/lib/mileage";

export const metadata = { title: "Mileage Tracker" };

/**
 * The client portal's Mileage Tracker, from the office side: each year's IRS standard mileage rate
 * (set once the IRS announces it; the client's deduction uses it), and the add-on for clients who
 * aren't bookkeeping clients. Owner only.
 */
export default async function OwnerMileagePage() {
  const { access } = await requireOffice();
  if (!access.isOwner) notFound();
  const v = await ownerMileageView();
  const current = v.rates.find((r) => r.year === v.year);
  return (
    <>
      <PageHeader title="Mileage Tracker" subtitle={`Clients log business trips in their portal from January 1, ${MILEAGE_START_YEAR} (GPS Start/Stop or by hand). Free for bookkeeping clients; ${MILEAGE_PRICE} for others once you turn it on. Trips are a tax-time record; nothing posts to the books.`} />
      <ActionForm action={setMileageRateAction} className="mb-5 flex flex-wrap items-end gap-3 rounded-2xl border border-ivory-200 bg-white p-4 text-sm shadow-sm">
        <label className="font-semibold text-navy-900">Year
          <input name="year" type="number" min={MILEAGE_START_YEAR} defaultValue={v.year} className="input mt-1 w-28" />
        </label>
        <label className="font-semibold text-navy-900">IRS business rate (cents per mile)
          <input name="rate" inputMode="decimal" required defaultValue={current ? String(current.rateTenthCents / 10) : ""} className="input mt-1 w-32" placeholder="e.g. 72.5" />
        </label>
        <button type="submit" className="rounded-lg bg-navy-900 px-4 py-2 font-semibold text-white hover:bg-navy-800">Save rate</button>
        <span className="w-full text-xs text-slate-600">{v.rates.length ? v.rates.map((r) => `${r.year}: ${rateText(r.rateTenthCents)}`).join(" · ") : "No rate set yet. The IRS announces each year's rate in December; clients see their deduction once it's set."}</span>
      </ActionForm>
      <div className="rounded-2xl border border-ivory-200 bg-white p-4 text-sm shadow-sm">
        <table className="w-full" data-testid="mileage-clients">
          <thead><tr className="text-left text-xs uppercase text-slate-500"><th className="py-2">Client</th><th>Access</th><th>{v.year} miles</th><th /></tr></thead>
          <tbody>
            {v.clients.map((c) => (
              <tr key={c.id} className="border-t border-ivory-200">
                <td className="py-2 font-semibold text-navy-900">{c.name}</td>
                <td>{c.free ? "Free (bookkeeping client)" : c.addOn ? `Add-on (${MILEAGE_PRICE})` : "Not added"}</td>
                <td>{c.trips ? `${milesText(c.milesTenths)} mi · ${c.trips} trip${c.trips === 1 ? "" : "s"}` : "—"}</td>
                <td className="text-right">
                  {!c.free && (
                    <ActionForm action={setMileageAddOnAction.bind(null, c.id, !c.addOn)} confirm={c.addOn ? "Turn the Mileage Tracker off for this client? Their trips stay on record." : `Turn on the Mileage Tracker for this client (${MILEAGE_PRICE})? Bill them through Square as usual.`}>
                      <button type="submit" className="text-xs font-semibold text-navy-900 underline">{c.addOn ? "Turn off" : "Turn on"}</button>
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
