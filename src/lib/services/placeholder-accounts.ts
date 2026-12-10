import "server-only";
import { prisma } from "@/lib/prisma";
import { audit } from "@/lib/audit";
import type { Actor } from "@/lib/auth/actor";
import { ValidationError } from "./clients";

/**
 * Empty placeholder bank and card accounts. Every client's starter chart (DEFAULT_CHART) includes
 * "1000 Business Checking" and "2100 Business Credit Card". When the client's real account was
 * connected or registered under its own GL (e.g. 1010 Regions Advantage Business Checking ••8352),
 * the starter account stayed behind, sometimes with a registry entry pointed at it ("Regions", no
 * last 4), so the books show two accounts for one bank account.
 *
 * A placeholder is listed for Tabitha only when it is provably empty: no bank transactions, no
 * journal lines, no reconciliations (the ledger's or a monthly reconciliation on a registry entry
 * pointing to it), no bank feed, no manual bank balances or office-filed statements recorded
 * against it, and no registry entry with a last 4 or documents pointing to it — and the client has
 * another active account of the same kind that holds real records.
 * Retiring one deactivates it (never deletes it) and deactivates the empty registry entries
 * pointing to it; each is audited and can be turned back on.
 */

export type GlFacts = {
  id: string; code: string; name: string; subtype: string | null; active: boolean;
  transactions: number; journalLines: number; reconciliations: number; feeds: number;
  /** Balances typed in or imported against the GL (ManualBankBalance), and statements filed on that record. */
  manualBalances?: number;
  registry: { id: string; last4: string | null; institution: string; nickname: string | null; documents: number; monthlyReconciliations?: number }[];
};

const KIND = (subtype: string | null) => (subtype === "BANK" ? "BANK" : subtype === "CREDIT_CARD" ? "CARD" : null);
const hasRecords = (g: GlFacts) => g.transactions + g.journalLines + g.reconciliations + (g.manualBalances ?? 0) > 0 || g.feeds > 0;

/** The client's empty placeholder bank/card GLs that sit beside a real account of the same kind (pure). */
export function placeholdersAmong(gls: GlFacts[]): { gl: GlFacts; realAccounts: GlFacts[] }[] {
  const out: { gl: GlFacts; realAccounts: GlFacts[] }[] = [];
  for (const g of gls) {
    const kind = KIND(g.subtype);
    if (!kind || !g.active || hasRecords(g)) continue;
    // A registry entry with a real last 4 or its own documents is a real account still waiting for records.
    if (g.registry.some((r) => r.last4 || r.documents > 0 || (r.monthlyReconciliations ?? 0) > 0)) continue;
    const real = gls.filter((o) => o.id !== g.id && o.active && KIND(o.subtype) === kind && hasRecords(o));
    if (real.length) out.push({ gl: g, realAccounts: real });
  }
  return out;
}

async function factsFor(clientId: string): Promise<GlFacts[]> {
  const gls = await prisma.ledgerAccount.findMany({ where: { clientId, subtype: { in: ["BANK", "CREDIT_CARD"] } }, select: { id: true, code: true, name: true, subtype: true, active: true } });
  if (!gls.length) return [];
  const ids = gls.map((g) => g.id);
  const [tx, lines, recs, feeds, regs, manual] = await Promise.all([
    prisma.bankTransaction.groupBy({ by: ["accountId"], where: { clientId, accountId: { in: ids } }, _count: { _all: true } }),
    prisma.journalLine.groupBy({ by: ["accountId"], where: { accountId: { in: ids } }, _count: { _all: true } }),
    prisma.bankReconciliation.groupBy({ by: ["accountId"], where: { clientId, accountId: { in: ids } }, _count: { _all: true } }),
    prisma.bankConnectionAccount.groupBy({ by: ["ledgerAccountId"], where: { ledgerAccountId: { in: ids } }, _count: { _all: true } }),
    prisma.bookkeepingAccount.findMany({ where: { clientId, active: true, ledgerAccountId: { in: ids } }, select: { id: true, ledgerAccountId: true, last4: true, institution: true, nickname: true, _count: { select: { documents: true, reconciliations: true } } } }),
    prisma.manualBankAccount.findMany({ where: { clientId, ledgerAccountId: { in: ids } }, select: { ledgerAccountId: true, _count: { select: { balances: true, statements: true } } } }),
  ]);
  const count = <T>(rows: T[], key: (r: T) => string | null, num: (r: T) => number) => { const m = new Map<string, number>(); for (const r of rows) { const k = key(r); if (k) m.set(k, (m.get(k) ?? 0) + num(r)); } return m; };
  const txN = count(tx, (r) => r.accountId, (r) => r._count._all);
  const lineN = count(lines, (r) => r.accountId, (r) => r._count._all);
  const recN = count(recs, (r) => r.accountId, (r) => r._count._all);
  const feedN = count(feeds, (r) => r.ledgerAccountId, (r) => r._count._all);
  const manualN = count(manual, (r) => r.ledgerAccountId, (r) => r._count.balances + r._count.statements);
  return gls.map((g) => ({
    ...g,
    transactions: txN.get(g.id) ?? 0,
    journalLines: lineN.get(g.id) ?? 0,
    reconciliations: recN.get(g.id) ?? 0,
    feeds: feedN.get(g.id) ?? 0,
    manualBalances: manualN.get(g.id) ?? 0,
    registry: regs.filter((r) => r.ledgerAccountId === g.id).map((r) => ({ id: r.id, last4: r.last4, institution: r.institution, nickname: r.nickname, documents: r._count.documents, monthlyReconciliations: r._count.reconciliations })),
  }));
}

/** Every bookkeeping client's empty placeholder accounts (Owner's Office → Account verification). */
export async function placeholderReport() {
  const clients = await prisma.client.findMany({ where: { bookkeepingProfile: { active: true } }, select: { id: true, businessName: true, displayName: true }, orderBy: { displayName: "asc" } });
  const out = [];
  for (const c of clients) {
    const found = placeholdersAmong(await factsFor(c.id));
    if (found.length) out.push({ clientId: c.id, name: c.businessName || c.displayName, placeholders: found.map((f) => ({ id: f.gl.id, label: `${f.gl.code} ${f.gl.name}`, registry: f.gl.registry.map((r) => r.nickname || r.institution), besides: f.realAccounts.map((r) => `${r.code} ${r.name}`) })) });
  }
  return out;
}

/** Retires the chosen placeholders (Tabitha only), re-checking each one is still empty first. */
export async function retirePlaceholders(actor: Actor, ids: string[]) {
  const { isPrimaryOwner } = await import("@/lib/auth/permissions");
  if (!(await isPrimaryOwner(actor.id))) throw new ValidationError("Only Tabitha retires accounts from a client's books.");
  if (!ids.length) throw new ValidationError("Choose at least one account.");
  const gls = await prisma.ledgerAccount.findMany({ where: { id: { in: ids } }, select: { id: true, clientId: true } });
  let retired = 0;
  const skipped: string[] = [];
  for (const clientId of [...new Set(gls.map((g) => g.clientId))]) {
    const eligible = new Map(placeholdersAmong(await factsFor(clientId)).map((p) => [p.gl.id, p.gl]));
    for (const g of gls.filter((x) => x.clientId === clientId)) {
      const p = eligible.get(g.id);
      if (!p) { skipped.push(g.id); continue; }
      await prisma.$transaction(async (tx) => {
        await tx.ledgerAccount.update({ where: { id: p.id }, data: { active: false } });
        if (p.registry.length) await tx.bookkeepingAccount.updateMany({ where: { id: { in: p.registry.map((r) => r.id) }, clientId }, data: { active: false } });
      });
      await audit(prisma, { actorId: actor.id, action: "ledger.placeholder_retired", entityType: "LedgerAccount", entityId: p.id, clientId, details: { account: `${p.code} ${p.name}`, registryRetired: p.registry.map((r) => r.nickname || r.institution) } });
      retired++;
    }
  }
  return { retired, skipped: skipped.length };
}
