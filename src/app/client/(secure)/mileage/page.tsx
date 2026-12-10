import { portalViewer } from "@/lib/portal/viewer";
import { mileagePageFor, portalMileagePage } from "@/lib/services/mileage";
import { MileagePageView, type MileageTab } from "@/components/portal/mileage";

export const metadata = { title: "Mileage Tracker" };

const TABS: MileageTab[] = ["track", "inbox", "trips", "work", "vehicles", "reports", "sharing"];

/** SmartDrive (Mileage Tracker), Phase 1: free for bookkeeping clients, from January 1, 2027. */
export default async function PortalMileage({ searchParams }: { searchParams: Promise<{ account?: string; tab?: string; month?: string }> }) {
  const sp = await searchParams;
  const v = await portalViewer("mileage", sp.account);
  const { user, current } = v;
  if (!current) return null;
  const d = user ? await portalMileagePage(user.id, current.clientId, sp.month) : await mileagePageFor(current.clientId, sp.month);
  const tab = TABS.includes(sp.tab as MileageTab) ? (sp.tab as MileageTab) : "track";
  return <MileagePageView d={d} q={`?account=${current.clientId}`} tab={tab} readOnly={v.readOnly} />;
}
