import Link from "next/link";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { Sparkles } from "lucide-react";
import { Badge, Card, EmptyState, PageHeader } from "@/components/ui";
import { requireOffice } from "@/lib/auth/owner";
import { coethaInbox } from "@/lib/services/coetha-briefing";
import { fmtDateTime } from "@/lib/format";

export const metadata = { title: "Coetha" };

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const month = (s: string) => { const [ym, pct] = s.split(":"); const [y, m] = ym.split("-").map(Number); return `${MONTHS[m - 1]} ${y} · ${pct}%`; };

export default async function CoethaInboxPage() {
  await connection();
  const { actor, access } = await requireOffice();
  if (!access.isOwner) notFound();
  const rows = await coethaInbox(actor);
  const waiting = rows.filter((r) => r.awaitingReply).length;
  return (
    <>
      <PageHeader title="Coetha" subtitle="Your senior accountant's updates for every bookkeeping client. Open a business to see what she finished, what's still open and what she needs from you, and answer her right there; she records your decision, remembers it, and carries on." />
      <Card className="mb-5" title={<span className="flex items-center gap-2"><Sparkles className="size-5 text-gold-600" aria-hidden /> {waiting ? `${waiting} business${waiting === 1 ? " is" : "es are"} waiting on your answer` : "Nothing waiting on you"}</span>}>
        {!rows.length ? <EmptyState title="No bookkeeping clients yet">Businesses appear here once their books are set up.</EmptyState> : (
          <ul className="divide-y divide-ivory-200" data-testid="coetha-inbox">
            {rows.map((r) => (
              <li key={r.clientId} className="flex flex-wrap items-start justify-between gap-3 py-3 text-sm">
                <div className="min-w-0">
                  <p className="font-semibold text-navy-900"><Link className="underline" href={r.href}>{r.name}</Link> {r.awaitingReply && <Badge tone="gold">Needs your answer</Badge>}</p>
                  <p className="text-xs text-slate-600">
                    {r.decisions ? `${r.decisions} decision${r.decisions === 1 ? "" : "s"} for you` : "No decisions needed"}
                    {r.openMonths.length ? ` · open: ${r.openMonths.slice(0, 3).map(month).join(", ")}${r.openMonths.length > 3 ? ` +${r.openMonths.length - 3}` : ""}` : " · every ended month complete"}
                    {r.updatedAt ? ` · last update ${fmtDateTime(r.updatedAt)}` : " · first update coming within the hour"}
                  </p>
                  {r.done.length > 0 && <p className="text-xs text-emerald-800">{r.done.join(" ")}</p>}
                </div>
                <Link className="inline-flex min-h-9 items-center rounded-lg bg-navy-900 px-3 py-1.5 text-sm font-semibold text-white hover:bg-navy-800" href={r.href}>Talk to Coetha</Link>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </>
  );
}
