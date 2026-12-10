import { portalViewer } from "@/lib/portal/viewer";
import { mileagePageFor, portalMileagePage } from "@/lib/services/mileage";
import { MileagePageView } from "@/components/portal/mileage";

export const metadata = { title: "Mileage Tracker" };

/** The Mileage Tracker for one account: free for bookkeeping clients, an add-on for others, from January 1, 2027. */
export default async function PortalMileage({ searchParams }: { searchParams: Promise<{ account?: string; year?: string }> }) {
  const sp = await searchParams;
  const v = await portalViewer("mileage", sp.account);
  const { user, current } = v;
  if (!current) return null;
  const year = sp.year ? Number(sp.year) : null;
  const d = user ? await portalMileagePage(user.id, current.clientId, year) : await mileagePageFor(current.clientId, year);
  return <MileagePageView d={d} q={`?account=${current.clientId}`} readOnly={v.readOnly} />;
}
