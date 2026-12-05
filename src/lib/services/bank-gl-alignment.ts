import "server-only";
import { prisma } from "@/lib/prisma";
import { audit } from "@/lib/audit";
import type { Actor } from "@/lib/auth/actor";

/**
 * When a bank account's registry record (what Coetha verifies, reconciles and posts from) points at a
 * different GL account than the Plaid feed that stores its transactions, Coetha finds no rows to post
 * and no feed for its statements. This lines the registry record up with the feed's GL, only when the
 * records prove it is safe:
 *   - exactly one active registry account has the feed's last 4 digits, and no other registry account
 *     already uses the feed's GL;
 *   - nothing has ever been posted to the registry's GL (no journal lines) and no posted or
 *     reviewed bank row sits under it;
 *   - any bank rows under the registry's GL are exact copies (same Plaid transaction ID, date and
 *     amount) of rows the feed stores under its own GL. Those copies are set aside as EXCLUDED with
 *     a note naming the copy that is kept; nothing is deleted.
 * Anything else is left exactly as it is and recorded with the specific reason, for Tabitha.
 */
export async function alignRegistryWithFeeds(owner: Actor, clientId: string) {
  const feeds = await prisma.bankConnectionAccount.findMany({ where: { connection: { clientId, status: { not: "DISCONNECTED" } }, ledgerAccountId: { not: null }, mask: { not: null } }, select: { id: true, mask: true, providerAccountId: true, ledgerAccountId: true, name: true } });
  const registry = await prisma.bookkeepingAccount.findMany({ where: { clientId, active: true, parentAccountId: null }, select: { id: true, last4: true, ledgerAccountId: true, nickname: true, institution: true } });
  const glName = new Map((await prisma.ledgerAccount.findMany({ where: { clientId }, select: { id: true, code: true, name: true } })).map((a) => [a.id, `${a.code} ${a.name}`]));
  const results: { accountId: string; aligned: boolean; reason: string }[] = [];

  for (const f of feeds) {
    const feedGl = f.ledgerAccountId!;
    // Leftover copies of this bank account's transactions under a GL the feed no longer uses
    // (from an earlier re-mapping): set aside only when each is identical to a row the feed keeps.
    const stray = await prisma.bankTransaction.findMany({ where: { clientId, providerAccountId: f.providerAccountId, accountId: { not: feedGl }, status: { not: "EXCLUDED" } }, select: { id: true, accountId: true, providerId: true, date: true, amountCents: true, status: true, journalEntryId: true } });
    if (stray.length) {
      const keep = new Map((await prisma.bankTransaction.findMany({ where: { clientId, accountId: feedGl, providerId: { in: stray.map((x) => x.providerId).filter((x): x is string => !!x) } }, select: { id: true, providerId: true, date: true, amountCents: true } })).map((x) => [x.providerId!, x]));
      const exact = stray.filter((x) => { const k = x.providerId ? keep.get(x.providerId) : null; return !!k && k.amountCents === x.amountCents && k.date.getTime() === x.date.getTime() && x.status === "UNREVIEWED" && !x.journalEntryId; });
      for (const x of exact) {
        const k = keep.get(x.providerId!)!;
        await prisma.bankTransaction.update({ where: { id: x.id }, data: { status: "EXCLUDED", flagNote: `Duplicate copy of Plaid transaction ${x.providerId} left under ${glName.get(x.accountId) ?? x.accountId} by an earlier re-mapping; the copy under ${glName.get(feedGl)} (${k.id}) is kept.` } });
      }
      if (exact.length) await audit(prisma, { actorId: owner.id, action: "coetha.duplicate_copies_set_aside", entityType: "BankConnectionAccount", entityId: f.id, clientId, details: { feedGl: glName.get(feedGl) ?? feedGl, from: [...new Set(exact.map((x) => glName.get(x.accountId) ?? x.accountId))], count: exact.length, rowIds: exact.map((x) => x.id).slice(0, 1000) } });
      const left = stray.length - exact.length;
      if (left) results.push({ accountId: f.id, aligned: false, reason: `${f.name} ••${f.mask}: ${left} row${left === 1 ? "" : "s"} outside ${glName.get(feedGl)} are posted, reviewed, or have no identical copy there; left as they are.` });
    }
    const matches = registry.filter((r) => r.last4 === f.mask);
    if (matches.length !== 1) continue; // none: nothing to line up; several: not this function's call
    const r = matches[0];
    if (r.ledgerAccountId === feedGl) continue;
    const label = `${r.nickname || r.institution} ••${r.last4}`;
    const regGl = r.ledgerAccountId;
    const fail = async (reason: string) => {
      const last = await prisma.auditLog.findFirst({ where: { entityId: r.id, action: "coetha.gl_mismatch_unresolved" }, orderBy: { createdAt: "desc" }, select: { createdAt: true, details: true } });
      const same = last && (last.details as { reason?: string }).reason === reason && Date.now() - last.createdAt.getTime() < 20 * 3600_000;
      if (!same) await audit(prisma, { actorId: owner.id, action: "coetha.gl_mismatch_unresolved", entityType: "BookkeepingAccount", entityId: r.id, clientId, details: { reason, feedGl: glName.get(feedGl) ?? feedGl, registryGl: regGl ? glName.get(regGl) ?? regGl : null } });
      results.push({ accountId: r.id, aligned: false, reason });
    };

    if (registry.some((o) => o.id !== r.id && o.ledgerAccountId === feedGl)) { await fail(`${label}: another registry account already uses ${glName.get(feedGl)}, so the feed's GL can't simply be assigned.`); continue; }
    let twins: string[] = [];
    if (regGl) {
      const lines = await prisma.journalLine.count({ where: { accountId: regGl, entry: { clientId } } });
      if (lines) { await fail(`${label}: ${lines} journal line${lines === 1 ? " is" : "s are"} already posted to ${glName.get(regGl)} (the registry's GL), while Plaid stores this account's transactions under ${glName.get(feedGl)}. Which GL is the real account needs your decision; nothing was changed.`); continue; }
      const regRows = await prisma.bankTransaction.findMany({ where: { clientId, accountId: regGl, status: { not: "EXCLUDED" } }, select: { id: true, providerId: true, date: true, amountCents: true, status: true, journalEntryId: true } });
      if (regRows.some((x) => x.status !== "UNREVIEWED" || x.journalEntryId)) { await fail(`${label}: some bank rows under ${glName.get(regGl)} were already reviewed or posted; nothing was changed.`); continue; }
      if (regRows.length) {
        const ids = regRows.map((x) => x.providerId).filter((x): x is string => !!x);
        const kept = new Map((await prisma.bankTransaction.findMany({ where: { clientId, accountId: feedGl, providerId: { in: ids } }, select: { id: true, providerId: true, date: true, amountCents: true } })).map((x) => [x.providerId!, x]));
        const unmatched = regRows.filter((x) => { const k = x.providerId ? kept.get(x.providerId) : null; return !k || k.amountCents !== x.amountCents || k.date.getTime() !== x.date.getTime(); });
        if (unmatched.length) { await fail(`${label}: ${unmatched.length} of ${regRows.length} rows under ${glName.get(regGl)} have no identical copy (same Plaid ID, date and amount) under ${glName.get(feedGl)}, so they may be real activity; nothing was changed.`); continue; }
        twins = regRows.map((x) => x.id);
        for (const x of regRows) {
          const k = kept.get(x.providerId!)!;
          await prisma.bankTransaction.update({ where: { id: x.id }, data: { status: "EXCLUDED", flagNote: `Duplicate copy of Plaid transaction ${x.providerId} stored under ${glName.get(regGl)}; the copy under ${glName.get(feedGl)} (${k.id}) is kept.` } });
        }
      }
    }
    await prisma.bookkeepingAccount.update({ where: { id: r.id }, data: { ledgerAccountId: feedGl } });
    await audit(prisma, { actorId: owner.id, action: "coetha.registry_gl_aligned", entityType: "BookkeepingAccount", entityId: r.id, clientId, details: { account: label, from: regGl ? glName.get(regGl) ?? regGl : null, to: glName.get(feedGl) ?? feedGl, feedAccount: f.id, duplicateCopiesSetAside: twins.length, duplicateRowIds: twins.slice(0, 1000) } });
    results.push({ accountId: r.id, aligned: true, reason: `${label} now uses ${glName.get(feedGl)}, where Plaid stores its transactions${twins.length ? `; ${twins.length} identical copies under ${regGl ? glName.get(regGl) : "the old GL"} were set aside (kept, not deleted)` : ""}.` });
  }
  return results;
}
