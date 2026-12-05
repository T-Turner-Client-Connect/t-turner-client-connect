import "server-only";
import { prisma } from "@/lib/prisma";
import { audit } from "@/lib/audit";
import type { Actor } from "@/lib/auth/actor";
import { ForbiddenError } from "@/lib/auth/actor";
import { isReportApprover } from "./bookkeeping-clients";

/**
 * Read-only diagnostics of one client's bank feeds, for Tabitha: what Plaid says the connection may
 * use (Statements consent), how each bank account is mapped to GL accounts and registry accounts,
 * where its rows are stored (the same bank transaction under two GL accounts is a duplicate feed),
 * and the balance arithmetic from the actual rows and the bank-reported balance. Nothing is changed.
 */

export type FeedDiagnostics = Awaited<ReturnType<typeof bankDiagnostics>>;

const prevYear = () => Number(new Date().toLocaleDateString("en-CA", { timeZone: "America/Chicago" }).slice(0, 4)) - 1;

export async function bankDiagnostics(actor: Actor, clientId: string, refs: string[] = []) {
  if (!(await isReportApprover(actor))) throw new ForbiddenError("Only Tabitha sees bank diagnostics.");
  const client = await prisma.client.findUniqueOrThrow({ where: { id: clientId }, select: { displayName: true, businessName: true } });
  const year = prevYear();
  const { statementsFlag } = await import("@/lib/plaid");
  const dec31 = new Date(`${year}-12-31T00:00:00Z`);
  const conns = await prisma.bankConnection.findMany({ where: { clientId }, orderBy: { createdAt: "asc" }, include: { accounts: { orderBy: { name: "asc" } } } });
  const glName = new Map((await prisma.ledgerAccount.findMany({ where: { clientId }, select: { id: true, code: true, name: true } })).map((a) => [a.id, `${a.code} ${a.name}`]));
  const registry = await prisma.bookkeepingAccount.findMany({ where: { clientId }, select: { id: true, institution: true, nickname: true, last4: true, accountType: true, active: true, monitored: true, ledgerAccountId: true, ownershipStatus: true, ownershipNote: true } });

  const connections = [];
  for (const c of conns) {
    // Plaid's own record of the item: which products it may use.
    let plaid: { products: string[]; consented: string[]; billed: string[]; available: string[]; error: string | null } = { products: [], consented: [], billed: [], available: [], error: null };
    // The bank as Plaid lists it: whether Plaid offers Statements there at all.
    let institution: { id: string | null; name: string | null; products: string[]; supportsStatements: boolean | null; error: string | null } = { id: null, name: null, products: [], supportsStatements: null, error: null };
    if (c.status !== "DISCONNECTED" && c.accessTokenEnc) {
      try {
        const { decryptSecret } = await import("@/lib/crypto");
        const { itemGet, currentPlaidMode, envOfMode } = await import("@/lib/plaid");
        if (envOfMode(await currentPlaidMode()) !== c.environment) plaid.error = `This connection is ${c.environment}; that mode isn't active.`;
        else {
          const { item } = await itemGet(decryptSecret(c.accessTokenEnc));
          plaid = { products: item.products ?? [], consented: item.consented_products ?? [], billed: item.billed_products ?? [], available: item.available_products ?? [], error: null };
          if (item.institution_id) {
            institution.id = item.institution_id;
            try {
              const { institutionGet } = await import("@/lib/plaid");
              const { institution: inst } = await institutionGet(item.institution_id);
              institution = { ...institution, name: inst.name, products: inst.products ?? [], supportsStatements: (inst.products ?? []).includes("statements") };
            } catch (e) {
              institution.error = e instanceof Error ? e.message.slice(0, 300) : "Plaid didn't answer.";
            }
          }
        }
      } catch (e) {
        plaid.error = e instanceof Error ? e.message.slice(0, 300) : "Plaid didn't answer.";
      }
    }
    const reauths = await prisma.auditLog.findMany({ where: { entityId: c.id, action: { in: ["banking.reauth_started", "banking.reauthorized", "banking.connected", "banking.statements_refresh_requested", "banking.link_exit"] } }, orderBy: { createdAt: "desc" }, take: 12, select: { action: true, createdAt: true, details: true } });

    const accounts = [];
    for (const a of c.accounts) {
      // Where this bank account's rows are stored, per GL account.
      const byGl = await prisma.bankTransaction.groupBy({ by: ["accountId"], where: { clientId, providerAccountId: a.providerAccountId }, _count: true, _sum: { amountCents: true }, _min: { date: true }, _max: { date: true } });
      const perGl = [];
      for (const g of byGl) {
        const through = await prisma.bankTransaction.aggregate({ where: { clientId, providerAccountId: a.providerAccountId, accountId: g.accountId, date: { lte: dec31 } }, _sum: { amountCents: true }, _count: true });
        const after = await prisma.bankTransaction.aggregate({ where: { clientId, providerAccountId: a.providerAccountId, accountId: g.accountId, date: { gt: dec31 } }, _sum: { amountCents: true }, _count: true });
        const statuses = await prisma.bankTransaction.groupBy({ by: ["status"], where: { clientId, providerAccountId: a.providerAccountId, accountId: g.accountId }, _count: true });
        perGl.push({
          gl: glName.get(g.accountId) ?? g.accountId, mapped: g.accountId === a.ledgerAccountId, rows: g._count, sumCents: g._sum.amountCents ?? 0, first: g._min.date, last: g._max.date,
          throughYearEnd: { rows: through._count, cents: through._sum.amountCents ?? 0 }, afterYearEnd: { rows: after._count, cents: after._sum.amountCents ?? 0 },
          statuses: Object.fromEntries(statuses.map((s) => [s.status, s._count])),
          journalLines: await prisma.journalLine.count({ where: { accountId: g.accountId, entry: { clientId } } }).catch(() => null),
        });
      }
      // The same bank transaction stored under more than one GL account.
      const twin = await prisma.$queryRaw<{ n: bigint }[]>`SELECT count(*)::bigint AS n FROM (SELECT "providerId" FROM "BankTransaction" WHERE "clientId" = ${clientId} AND "providerAccountId" = ${a.providerAccountId} AND "providerId" IS NOT NULL GROUP BY "providerId" HAVING count(DISTINCT "accountId") > 1) d`;
      // Balance arithmetic, from the mapped GL's rows and the bank-reported balance.
      const main = perGl.find((g) => g.mapped) ?? perGl[0] ?? null;
      const liability = a.type === "credit" || a.type === "loan";
      const derivedYearEnd = main && a.currentBalanceCents != null ? (liability ? a.currentBalanceCents + main.afterYearEnd.cents : a.currentBalanceCents - main.afterYearEnd.cents) : null;
      const regs = registry.filter((r) => r.ledgerAccountId === a.ledgerAccountId || (a.mask && r.last4 === a.mask));
      accounts.push({
        id: a.id, name: a.name, mask: a.mask, type: a.type, subtype: a.subtype, providerAccountId: a.providerAccountId,
        mappedGl: a.ledgerAccountId ? glName.get(a.ledgerAccountId) ?? a.ledgerAccountId : null,
        bankBalanceCents: a.currentBalanceCents, availableCents: a.availableBalanceCents, balanceAsOf: a.balanceAsOf,
        perGl, duplicateAcrossGl: Number(twin[0]?.n ?? 0),
        balance: main ? {
          allRowsCents: main.sumCents,
          // If every row from the first one adds up to the bank's balance, the history reaches back to a zero balance (often the account's opening).
          allRowsEqualBank: a.currentBalanceCents != null && main.sumCents === a.currentBalanceCents,
          bankMinusRowsCents: a.currentBalanceCents != null ? a.currentBalanceCents - main.sumCents : null,
          derivedYearEndCents: derivedYearEnd, year,
        } : null,
        registry: regs.map((r) => ({ id: r.id, label: `${r.nickname || r.institution}${r.last4 ? ` ••${r.last4}` : ""}`, gl: r.ledgerAccountId ? glName.get(r.ledgerAccountId) ?? r.ledgerAccountId : null, sameGlAsFeed: r.ledgerAccountId === a.ledgerAccountId, active: r.active, monitored: r.monitored, ownership: r.ownershipStatus, note: r.ownershipNote })),
      });
    }
    const hasStatements = [...plaid.products, ...plaid.consented, ...plaid.billed].includes("statements");
    // What the next Reconnect will do: the same decision startBankReauth makes.
    const readiness = hasStatements
      ? { willRequestStatements: false, reason: "Plaid already lists Statements on this connection." }
      : !statementsFlag()
        ? { willRequestStatements: false, reason: "PLAID_STATEMENTS_ENABLED is off in Netlify, so Reconnect only repairs the sign-in and does not ask for Statements. Turn it on, then Reconnect." }
        : institution.supportsStatements === false
          ? { willRequestStatements: false, reason: `Plaid does not offer Statements at ${institution.name ?? "this bank"} (Plaid's products there: ${institution.products.join(", ") || "none listed"}). Reconnecting cannot add them; statements for this account come from the bank directly.` }
          : { willRequestStatements: true, reason: `Reconnect opens Plaid update mode on this same connection with products ["statements"] and the statement date range${institution.supportsStatements ? `; Plaid lists Statements at ${institution.name}` : ""}. Transactions stay connected; no new connection is made.` };
    connections.push({ id: c.id, institution: c.institutionName, environment: c.environment, status: c.status, createdAt: c.createdAt, lastSuccessAt: c.lastSuccessAt, lastError: c.lastError, cursorSet: !!c.cursor, plaid, hasStatements, bank: institution, readiness, history: reauths, accounts });
  }

  // Statement retrieval: the latest results for each registry account.
  const statementLog = await prisma.auditLog.findMany({ where: { clientId, action: { in: ["coetha.statement_unavailable", "coetha.statement_retrieved", "coetha.year_end_balance", "coetha.year_end_unreadable"] } }, orderBy: { createdAt: "desc" }, take: 15, select: { action: true, createdAt: true, entityId: true, details: true } });
  const docs = await prisma.document.findMany({ where: { clientId, deletedAt: null, docType: { in: ["BANK_STATEMENT", "CARD_STATEMENT"] } }, orderBy: [{ year: "desc" }, { month: "desc" }], take: 30, select: { id: true, title: true, year: true, month: true, bookkeepingAccountId: true, scanStatus: true, createdAt: true } });

  // Rows matching references (e.g. a transfer's confirmation number), with date, amount and the bank's full description.
  const clean = refs.map((r) => r.trim()).filter((r) => /^[A-Za-z0-9#-]{2,20}$/.test(r)).slice(0, 10);
  const matches = clean.length ? await prisma.bankTransaction.findMany({ where: { clientId, OR: clean.map((r) => ({ description: { contains: r, mode: "insensitive" as const } })) }, orderBy: { date: "asc" }, take: 50, select: { id: true, date: true, amountCents: true, description: true, accountId: true, status: true, providerId: true } }) : [];

  await audit(prisma, { actorId: actor.id, action: "bank.diagnostics_viewed", entityType: "Client", entityId: clientId, clientId, details: { refs: clean } });
  return { client: client.businessName || client.displayName, year, statementsFlagOn: statementsFlag(), connections, registry: registry.map((r) => ({ ...r, gl: r.ledgerAccountId ? glName.get(r.ledgerAccountId) ?? null : null })), statementLog, docs, refs: clean, matches: matches.map((m) => ({ ...m, gl: glName.get(m.accountId) ?? m.accountId })) };
}
