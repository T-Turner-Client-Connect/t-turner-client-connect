import "server-only";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";

/**
 * The one definition of Coetha's waiting list (bank rows still to be posted), and its W-references.
 *
 * A row waits while it is neither posted nor excluded (status UNREVIEWED). Once the business's
 * opening balance is posted (LedgerBook.openingDate), rows dated before it are in the opening
 * balance and can't be posted (see prepareDecisions and assertOpenDate), so they are not on the
 * waiting list: they stay in the history, shown as "prior period". Nothing about the rows changes.
 *
 * W-references number the waiting list oldest first (date, then id): W1, W2, ... with no upper
 * limit, so a row past the first 1,000 has a reference that still resolves.
 */

export type WaitingFilter = { from?: string; to?: string; accountId?: string };

/** The opening balance date, if the opening balance is posted (rows before it are prior period). */
export async function openingDateOf(clientId: string): Promise<Date | null> {
  return (await prisma.ledgerBook.findUnique({ where: { clientId }, select: { openingDate: true } }))?.openingDate ?? null;
}

/** Where-clause for the waiting list, optionally narrowed by date range and account. */
export async function waitingWhere(clientId: string, f: WaitingFilter = {}, opening?: Date | null): Promise<Prisma.BankTransactionWhereInput> {
  const open = opening === undefined ? await openingDateOf(clientId) : opening;
  const from = f.from ? new Date(`${f.from}T00:00:00Z`) : null;
  const gte = open && from ? (from > open ? from : open) : open ?? from;
  const lte = f.to ? new Date(`${f.to}T00:00:00Z`) : null;
  return {
    clientId,
    status: "UNREVIEWED",
    ...(f.accountId ? { accountId: f.accountId } : {}),
    ...(gte || lte ? { date: { ...(gte ? { gte } : {}), ...(lte ? { lte } : {}) } } : {}),
  };
}

/** The ids behind the given W-references in the CURRENT waiting list (unknown references are left out). */
export async function idsForRefs(clientId: string, refs: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const wanted = [...new Set(refs.map((r) => String(r).trim().toUpperCase()).filter((r) => /^W[1-9]\d*$/.test(r)))];
  if (!wanted.length) return out;
  const where = await waitingWhere(clientId);
  for (const ref of wanted) {
    const row = await prisma.bankTransaction.findFirst({ where, orderBy: [{ date: "asc" }, { id: "asc" }], skip: Number(ref.slice(1)) - 1, select: { id: true } });
    if (row) out.set(ref, row.id);
  }
  return out;
}

/** The W-reference of each given row that is on the current waiting list. */
export async function refsForIds(clientId: string, ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!ids.length) return out;
  const open = await openingDateOf(clientId);
  const rows = await prisma.$queryRaw<{ id: string; rn: bigint }[]>`
    SELECT id, rn FROM (
      SELECT id, ROW_NUMBER() OVER (ORDER BY "date" ASC, id ASC) AS rn
      FROM "BankTransaction"
      WHERE "clientId" = ${clientId} AND status = 'UNREVIEWED' ${open ? Prisma.sql`AND "date" >= ${open}` : Prisma.empty}
    ) w WHERE id IN (${Prisma.join(ids)})`;
  for (const r of rows) out.set(r.id, `W${Number(r.rn)}`);
  return out;
}

/** Whether a waiting-status row is before the opening balance (shown as prior period, never posted). */
export const isPriorPeriod = (date: Date, opening: Date | null) => !!opening && date < opening;
