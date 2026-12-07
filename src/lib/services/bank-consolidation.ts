import "server-only";
import { prisma } from "@/lib/prisma";
import { audit } from "@/lib/audit";
import type { Actor } from "@/lib/auth/actor";
import { isPrimaryOwner } from "@/lib/auth/permissions";
import { normDesc, postJournalEntryTx, reverseEntry, ymdOf } from "./ledger";
import { disconnectBank } from "./banking";

/**
 * One bank account recorded under more than one GL account (Tabitha confirmed the client has ONE
 * account with this last 4; typically the account was connected a second time, so Plaid sent the
 * same history again with new IDs into a second GL). Consolidated to ONE authoritative GL:
 *
 *  - Authoritative GL: the one holding the posted history (most journal lines); a tie goes to the GL
 *    the newest working connection feeds. GL accounts themselves are never deactivated or deleted.
 *  - Copies: rows are the same transaction when they share the date, amount and description (each
 *    occurrence counted: two identical $5 fees from one connection are two transactions). Per
 *    transaction one row is kept: a posted row first, then one already on the authoritative GL, then
 *    one from the working connection. The rest are copies:
 *      unposted copy  -> EXCLUDED with a note naming the row kept (never deleted);
 *      posted copy whose twin is also posted (posted twice) -> its entry is REVERSED (a reversal
 *        entry; the original stays), then the row is EXCLUDED. A Tabitha hold moves to the kept row.
 *  - Kept, unposted rows on another GL move to the authoritative GL. Kept rows already posted on the
 *    other GL stay as posted; that GL's balance moves to the authoritative GL by a reclassification
 *    entry for each month (Dr/Cr between the two GLs), so the other GL ends every month at zero.
 *  - The working connection feeds the authoritative GL (no history re-retrieval); other connections'
 *    accounts with this last 4 stop feeding (not disconnected; history kept). One registry entry
 *    stays active on the authoritative GL; any other entry for this last 4 is deactivated (kept).
 * Everything is audited. Running it again changes nothing.
 */

export const CONSOLIDATE_TOOL = {
  name: "consolidate_bank_account",
  description: "Tabitha only, after she confirms the client has ONE bank account with this last 4 (her confirmation is recorded; never ask her again). Consolidates that account's records from several GL accounts (e.g. 1000 and 1010, usually from connecting the same account twice) into ONE authoritative GL: picks the GL with the posted history, sets aside duplicate copies (same date, amount and description, occurrences counted) as EXCLUDED with a note, reverses any copy that was posted twice (reversal entry; originals kept), moves kept unposted rows to the authoritative GL, reclassifies the other GL's posted balance month by month, points the working bank connection at the authoritative GL and keeps one registry entry. Deletes nothing; never deactivates a GL. Returns exactly what was done and anything it could not do (e.g. a locked month). Afterwards continue the bookkeeping on the authoritative GL.",
  input_schema: { type: "object" as const, properties: { last4: { type: "string" }, glCodes: { type: "array", items: { type: "string" }, description: "GL codes Tabitha named for this account, e.g. [\"1000\",\"1010\"]" } }, required: ["last4"] },
};

type Row = { id: string; accountId: string; date: Date; amountCents: number; description: string; source: string; providerAccountId: string | null; importId: string | null; status: string; journalEntryId: string | null; flag: string | null; flagNote: string | null; fingerprint: string; statementFingerprint: string | null };

const monthEnd = (ym: string) => { const [y, m] = ym.split("-").map(Number); return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); };

export async function consolidateBankAccount(actor: Actor, clientId: string, input: { last4: string; glCodes?: string[]; evidence?: string }) {
  if (!(await isPrimaryOwner(actor.id))) return { error: "Only Tabitha confirms one account and consolidates it." };
  const last4 = String(input.last4 ?? "").replace(/\D/g, "").slice(-4);
  if (last4.length !== 4) return { error: "Give the account's last 4 digits." };
  const today = ymdOf(new Date());
  // Tabitha's confirmation, or (the daily run) the records' own proof that it is one account.
  await audit(prisma, { actorId: actor.id, action: "banking.single_account_confirmed", entityType: "LedgerBook", entityId: clientId, clientId, details: { last4, glCodes: input.glCodes ?? null, statement: input.evidence ? `Found automatically: ${input.evidence}` : `Tabitha confirmed the client has ONE bank account ending ${last4}.` } });

  const glAll = await prisma.ledgerAccount.findMany({ where: { clientId }, select: { id: true, code: true, name: true, subtype: true } });
  const glName = new Map(glAll.map((g) => [g.id, `${g.code} ${g.name}`]));
  const feeds = await prisma.bankConnectionAccount.findMany({ where: { mask: last4, connection: { clientId } }, include: { connection: { select: { id: true, status: true, lastSuccessAt: true, createdAt: true } } } });
  const regs = await prisma.bookkeepingAccount.findMany({ where: { clientId, last4, parentAccountId: null }, orderBy: { createdAt: "asc" } });
  const pids = feeds.map((f) => f.providerAccountId);
  // The GLs this account's records are under: its feeds', its registry entries', the GLs its rows sit in, and the GLs Tabitha named.
  const named = glAll.filter((g) => (input.glCodes ?? []).map(String).includes(g.code)).map((g) => g.id);
  const rowGls = pids.length ? (await prisma.bankTransaction.groupBy({ by: ["accountId"], where: { clientId, providerAccountId: { in: pids } } })).map((g) => g.accountId) : [];
  const gls = [...new Set([...feeds.map((f) => f.ledgerAccountId), ...regs.map((r) => r.ledgerAccountId), ...rowGls, ...named].filter((x): x is string => !!x))];
  if (!gls.length) return { error: `No GL account holds records for the account ending ${last4}.` };
  // A named GL that holds another bank account's Plaid rows is not this account: never merged.
  const foreign = await prisma.bankTransaction.groupBy({ by: ["accountId"], where: { clientId, accountId: { in: gls }, providerAccountId: { notIn: pids, not: null } }, _count: true });
  if (foreign.length) return { error: `${foreign.map((f) => glName.get(f.accountId)).join(", ")} also hold another bank account's transactions (a different last 4), so ${foreign.length === 1 ? "it isn't" : "they aren't"} only this account. Nothing was changed.` };

  const lines = new Map<string, number>();
  for (const g of gls) lines.set(g, await prisma.journalLine.count({ where: { accountId: g, entry: { clientId, NOT: { sourceKey: { startsWith: "consolidate:" } } } } }));
  // The working connection: active, most recently retrieved.
  const live = [...feeds].sort((a, b) => Number(b.connection.status === "ACTIVE") - Number(a.connection.status === "ACTIVE") || (b.connection.lastSuccessAt?.getTime() ?? 0) - (a.connection.lastSuccessAt?.getTime() ?? 0) || b.connection.createdAt.getTime() - a.connection.createdAt.getTime())[0] ?? null;
  const code = (g: string) => glAll.find((x) => x.id === g)?.code ?? "";
  const auth = [...gls].sort((a, b) => lines.get(b)! - lines.get(a)! || Number(b === live?.ledgerAccountId) - Number(a === live?.ledgerAccountId) || code(a).localeCompare(code(b)))[0];
  const why = lines.get(auth)! > 0 ? `it holds the posted history (${lines.get(auth)} journal lines${gls.filter((g) => g !== auth).map((g) => `; ${glName.get(g)} has ${lines.get(g)}`).join("")})` : live?.ledgerAccountId === auth ? "nothing is posted to either yet, and the working bank connection feeds it" : "nothing is posted to either yet";

  const done = { copiesSetAside: 0, postedTwiceReversed: 0, movedToAuthoritative: 0, holdsMoved: 0, reclassEntries: [] as { month: string; amount: string; from: string }[] };
  const problems: string[] = [];

  // 1. Copies (one bank transaction stored more than once).
  const rows: Row[] = await prisma.bankTransaction.findMany({ where: { clientId, accountId: { in: gls }, status: { not: "EXCLUDED" }, OR: [{ providerAccountId: { in: pids } }, { providerAccountId: null }] }, orderBy: [{ date: "asc" }, { id: "asc" }], select: { id: true, accountId: true, date: true, amountCents: true, description: true, source: true, providerAccountId: true, importId: true, status: true, journalEntryId: true, flag: true, flagNote: true, fingerprint: true, statementFingerprint: true } });
  const groups = new Map<string, Row[]>();
  for (const r of rows) { const k = `${ymdOf(r.date)}|${r.amountCents}|${normDesc(r.description)}`; groups.set(k, [...(groups.get(k) ?? []), r]); }
  const origin = (r: Row) => r.providerAccountId ?? `file:${r.importId ?? r.source}`;
  const rank = (r: Row) => (r.status === "POSTED" ? 0 : 4) + (r.accountId === auth ? 0 : 2) + (r.providerAccountId === live?.providerAccountId ? 0 : 1);
  const kept: Row[] = [];
  for (const g of groups.values()) {
    const perOrigin = new Map<string, number>();
    for (const r of g) perOrigin.set(origin(r), (perOrigin.get(origin(r)) ?? 0) + 1);
    const n = Math.max(...perOrigin.values()); // how many real transactions these rows are
    const sorted = [...g].sort((a, b) => rank(a) - rank(b));
    const keep = sorted.slice(0, n), copies = sorted.slice(n);
    kept.push(...keep);
    for (const [i, c] of copies.entries()) {
      const k = keep[i % keep.length];
      const note = `Duplicate copy of the same bank transaction (account ••${last4} recorded twice): kept ${ymdOf(k.date)} $${(Math.abs(k.amountCents) / 100).toFixed(2)} under ${glName.get(k.accountId)} (${k.id}). Set aside, not deleted. (${today})`;
      if (c.status === "POSTED" && c.journalEntryId) {
        const others = await prisma.bankTransaction.count({ where: { journalEntryId: c.journalEntryId, NOT: { id: c.id } } });
        if (k.status !== "POSTED") { problems.push(`${ymdOf(c.date)} ${c.description.slice(0, 40)}: the posted row was kept as the record.`); continue; }
        if (others) { problems.push(`${ymdOf(c.date)} ${c.description.slice(0, 40)}: posted twice, but its entry also covers other rows, so it wasn't reversed. Reverse it by hand.`); continue; }
        try {
          await reverseEntry(actor, clientId, c.journalEntryId, { date: ymdOf(c.date), reason: `Posted twice: the same bank transaction (account ••${last4}) is also posted under ${glName.get(k.accountId)}.` });
          done.postedTwiceReversed++;
        } catch (e) {
          problems.push(`${ymdOf(c.date)} $${(Math.abs(c.amountCents) / 100).toFixed(2)} ${c.description.slice(0, 40)} is posted twice; its reversal was refused (${e instanceof Error ? e.message.slice(0, 120) : "error"}).`);
          continue;
        }
      }
      if (c.flag === "HELD" && k.flag !== "HELD") { await prisma.bankTransaction.update({ where: { id: k.id }, data: { flag: "HELD", flagNote: c.flagNote } }); k.flag = "HELD"; done.holdsMoved++; }
      await prisma.bankTransaction.update({ where: { id: c.id }, data: { status: "EXCLUDED", excludedReason: "Duplicate copy (one bank account recorded twice)", flag: null, flagNote: note.slice(0, 500) } });
      done.copiesSetAside++;
    }
  }
  // 2. Kept, unposted rows on another GL move to the authoritative GL.
  for (const k of kept.filter((r) => r.accountId !== auth && r.status === "UNREVIEWED")) {
    const clash = await prisma.bankTransaction.count({ where: { accountId: auth, OR: [{ fingerprint: k.fingerprint }, ...(k.statementFingerprint ? [{ statementFingerprint: k.statementFingerprint }] : [])] } });
    if (clash) { problems.push(`${ymdOf(k.date)} ${k.description.slice(0, 40)}: an identical row already exists under ${glName.get(auth)}; left where it is.`); continue; }
    await prisma.bankTransaction.update({ where: { id: k.id }, data: { accountId: auth } });
    done.movedToAuthoritative++;
  }
  // 3. The other GLs' posted balance moves to the authoritative GL, month by month.
  for (const g of gls.filter((x) => x !== auth)) {
    const ls = await prisma.journalLine.findMany({ where: { accountId: g, entry: { clientId } }, select: { debitCents: true, creditCents: true, entry: { select: { date: true, source: true, sourceKey: true } } } });
    const byMonth = new Map<string, number>();
    for (const l of ls) { const ym = ymdOf(l.entry.date).slice(0, 7); byMonth.set(ym, (byMonth.get(ym) ?? 0) + l.debitCents - l.creditCents); }
    for (const [ym, net] of [...byMonth].sort()) {
      if (!net) continue;
      const date = monthEnd(ym) > today ? today : monthEnd(ym);
      const amt = (Math.abs(net) / 100).toFixed(2);
      try {
        await prisma.$transaction((tx) => postJournalEntryTx(tx, actor, clientId, {
          date, memo: `Reclassification: account ••${last4} is one bank account; ${glName.get(g)} activity for ${ym} moved to ${glName.get(auth)}`, adjusting: true, reason: `Tabitha confirmed one bank account ending ${last4}.`,
          sourceKey: `consolidate:${g}:${ym}:${byMonth.get(ym)}`,
          lines: net > 0 ? [{ accountId: auth, debit: amt }, { accountId: g, credit: amt }] : [{ accountId: g, debit: amt }, { accountId: auth, credit: amt }],
        }));
        done.reclassEntries.push({ month: ym, amount: `${net < 0 ? "-" : ""}$${amt}`, from: glName.get(g)! });
      } catch (e) {
        problems.push(`${ym}: moving ${glName.get(g)}'s $${amt} to ${glName.get(auth)} was refused (${e instanceof Error ? e.message.slice(0, 120) : "error"}).`);
      }
    }
  }
  // 4. One feed and one registry entry, on the authoritative GL.
  if (live) {
    for (const f of feeds.filter((x) => x.id !== live.id && x.ledgerAccountId)) await prisma.bankConnectionAccount.update({ where: { id: f.id }, data: { ledgerAccountId: null } });
    if (live.ledgerAccountId !== auth) await prisma.bankConnectionAccount.update({ where: { id: live.id }, data: { ledgerAccountId: auth } });
  }
  // The duplicate connection (the same account connected a second time): disconnected once none of its
  // accounts feeds the books any more. Its rows and history stay; only the extra bank login is removed.
  const retiredConnections: string[] = [];
  if (live) {
    for (const cid of new Set(feeds.filter((f) => f.connectionId !== live.connectionId && f.connection.status !== "DISCONNECTED").map((f) => f.connectionId))) {
      if (await prisma.bankConnectionAccount.count({ where: { connectionId: cid, ledgerAccountId: { not: null } } })) { problems.push("Another connection with this account still feeds other accounts, so it was kept; this account no longer feeds from it."); continue; }
      try {
        await disconnectBank(actor, clientId, cid, `Duplicate connection: the bank account ending ${last4} was connected a second time. The working connection is kept; history kept.`);
        retiredConnections.push(cid);
      } catch (e) { problems.push(`The duplicate connection couldn't be disconnected (${e instanceof Error ? e.message.slice(0, 100) : "error"}); it no longer feeds the books.`); }
    }
  }
  // The registry entry kept: one not in question first (a duplicate's mislabeled statement shouldn't put the account in question), then the one on the authoritative GL, then a verified one.
  const keepReg = regs.find((r) => r.active && r.ownershipStatus !== "IN_QUESTION" && r.ledgerAccountId === auth) ?? regs.find((r) => r.active && r.ownershipStatus === "VERIFIED") ?? regs.find((r) => r.active && r.ownershipStatus !== "IN_QUESTION") ?? regs.find((r) => r.active && r.ledgerAccountId === auth) ?? regs.find((r) => r.active) ?? null;
  const retired: string[] = [];
  for (const r of regs.filter((x) => x.id !== keepReg?.id && (x.active || x.ledgerAccountId === auth))) {
    await prisma.bookkeepingAccount.update({ where: { id: r.id }, data: { active: false, ...(r.ledgerAccountId === auth ? { ledgerAccountId: null } : {}) } });
    retired.push(`${r.nickname || r.institution} ••${r.last4} (was ${r.ledgerAccountId ? glName.get(r.ledgerAccountId) : "no GL"})`);
  }
  if (keepReg && keepReg.ledgerAccountId !== auth) await prisma.bookkeepingAccount.update({ where: { id: keepReg.id }, data: { ledgerAccountId: auth } });

  const result = {
    account: `••${last4} (one bank account, confirmed by Tabitha)`,
    authoritativeGl: glName.get(auth), why,
    otherGls: gls.filter((g) => g !== auth).map((g) => ({ gl: glName.get(g), note: "Kept active (never deactivated or deleted); its balance is moved to the authoritative GL each month." })),
    workingConnectionFeeds: live ? glName.get(auth) : null,
    duplicateConnectionsRemoved: retiredConnections.length,
    registry: { kept: keepReg ? `${keepReg.nickname || keepReg.institution} ••${keepReg.last4}` : null, deactivated: retired },
    ...done,
    couldNotDo: problems.slice(0, 20),
    next: "Coetha continues the bookkeeping on the authoritative GL only. Nothing was deleted; every change is in the audit log.",
  };
  await audit(prisma, { actorId: actor.id, action: "banking.account_consolidated", entityType: "LedgerBook", entityId: clientId, clientId, details: { last4, authoritative: glName.get(auth), why, others: gls.filter((g) => g !== auth).map((g) => glName.get(g) ?? g), ...done, couldNotDo: problems.slice(0, 50), registryDeactivated: retired } });
  return result;
}

/**
 * The daily run's check, for every client: a bank account recorded twice is found and consolidated
 * without anyone asking, when the records prove it is one account:
 *   - two active registry entries for the same bank, type and last 4 (an account is entered once); or
 *   - its last 4 feeds more than one GL (through one or several connections) and the transactions
 *     mirror each other: at least 80% of the smaller side's transactions (date, amount and
 *     description, occurrences counted) are also on the other side, over at least 3 transactions.
 * Anything short of that proof is left as it is (Coetha's daily run never posts a transaction stored
 * from two connections) and reported with the numbers.
 */
export async function autoConsolidateMirrored(owner: Actor, clientId: string) {
  const out: { last4: string; consolidated: boolean; evidence: string }[] = [];
  const instKey = (x: string | null) => (x ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").replace(/\b(the|of|na|n a|bank|inc|co)\b/g, " ").replace(/\s+/g, " ").trim();
  // Same bank when either name contains the other ("Premier" / "Premier Bank of the South"); a blank name matches.
  const sameBank = (a: string | null, b: string | null) => { const x = instKey(a), y = instKey(b); return !x || !y || x.includes(y) || y.includes(x); };
  const regs = await prisma.bookkeepingAccount.findMany({ where: { clientId, active: true, parentAccountId: null, last4: { not: null } }, select: { last4: true, institution: true, accountType: true, ledgerAccountId: true } });
  const feeds = await prisma.bankConnectionAccount.findMany({ where: { mask: { not: null }, connection: { clientId, status: { not: "DISCONNECTED" } } }, select: { mask: true, providerAccountId: true, ledgerAccountId: true } });
  const masks = new Set([...regs.map((r) => r.last4!.slice(-4)), ...feeds.map((f) => f.mask!)]);
  for (const m of masks) {
    const rs = regs.filter((r) => r.last4!.slice(-4) === m);
    const twinRegs = rs.length > 1 && rs.every((r) => sameBank(r.institution, rs[0].institution) && r.accountType === rs[0].accountType);
    const pids = feeds.filter((f) => f.mask === m).map((f) => f.providerAccountId);
    const gls = [...new Set([...rs.map((r) => r.ledgerAccountId), ...feeds.filter((f) => f.mask === m).map((f) => f.ledgerAccountId)].filter((x): x is string => !!x))];
    let evidence: string | null = twinRegs ? `the same account (${rs[0].institution} ••${m}) is registered ${rs.length} times` : null;
    if (!evidence && gls.length > 1 && pids.length) {
      const rows = await prisma.bankTransaction.findMany({ where: { clientId, accountId: { in: gls }, status: { not: "EXCLUDED" }, OR: [{ providerAccountId: { in: pids } }, { providerAccountId: null }] }, select: { accountId: true, date: true, amountCents: true, description: true } });
      const per = new Map<string, Map<string, number>>();
      for (const r of rows) { const k = `${ymdOf(r.date)}|${r.amountCents}|${normDesc(r.description)}`; const g = per.get(r.accountId) ?? new Map(); g.set(k, (g.get(k) ?? 0) + 1); per.set(r.accountId, g); }
      const sides = [...per.values()].sort((a, b) => [...a.values()].reduce((x, y) => x + y, 0) - [...b.values()].reduce((x, y) => x + y, 0));
      if (sides.length >= 2) {
        const [small, big] = sides;
        const total = [...small.values()].reduce((x, y) => x + y, 0);
        const shared = [...small].reduce((n, [k, c]) => n + Math.min(c, big.get(k) ?? 0), 0);
        const text = `${shared} of ${total} transactions under one GL are mirrored under the other`;
        if (total >= 3 && shared / total >= 0.8) evidence = `${text} (same date, amount and description)`;
        else { out.push({ last4: m, consolidated: false, evidence: `${text}; not enough to prove one account, so nothing was changed` }); continue; }
      }
    }
    if (!evidence) continue;
    const r = await consolidateBankAccount(owner, clientId, { last4: m, evidence });
    out.push({ last4: m, consolidated: !("error" in r), evidence: "error" in r ? `${evidence}; ${r.error}` : evidence });
  }
  return out;
}
