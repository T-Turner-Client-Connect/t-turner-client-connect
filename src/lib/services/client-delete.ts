import "server-only";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { ForbiddenError, type Actor } from "@/lib/auth/actor";
import { ValidationError } from "./clients";

/**
 * Permanently deleting a client entered by mistake (or one the office won't work with), but only
 * when the account holds no records at all. Only Tabitha (the primary owner) can do it, with the
 * typed phrase below.
 *
 * "No records" is checked against the database itself, not a hand-kept list: every table with a
 * foreign key to Client, and every column named like a client id without one (e.g. clientId,
 * businessClientId, clientIds[]), plus clients merged into this one, must have no rows for this client. A table added later is covered
 * automatically. The only things removed with the client are what the client form itself creates:
 * its contact details (Contact) and its group memberships (ClientGroup).
 *
 * The audit history is kept: earlier entries stay (their client link becomes empty, as the schema
 * already does), and the deletion itself is recorded with the client's name and who deleted it.
 */

export const DELETE_CLIENT_PHRASE = "DELETE PERMANENTLY";

/** Created with the client by the client form; removed with it. */
const REMOVED_WITH_CLIENT = new Set(["Contact", "ClientGroup"]);
/** Kept: history of what happened, including this deletion. */
const KEPT = new Set(["AuditLog"]);

type Ref = { tbl: string; col: string; isArray: boolean };

async function clientReferences(db: Prisma.TransactionClient | typeof prisma): Promise<Ref[]> {
  const fks = await db.$queryRaw<{ tbl: string; col: string }[]>`
    SELECT c.conrelid::regclass::text AS tbl, a.attname AS col
    FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
    WHERE c.contype = 'f' AND c.confrelid = '"Client"'::regclass`;
  const named = await db.$queryRaw<{ tbl: string; col: string; dt: string }[]>`
    SELECT table_name AS tbl, column_name AS col, data_type AS dt
    FROM information_schema.columns
    WHERE table_schema = 'public' AND (column_name ~* 'clientid$' OR column_name ~* 'clientids$' OR (table_name = 'Client' AND column_name = 'mergedIntoId'))
      AND data_type IN ('text', 'character varying', 'ARRAY')`;
  const seen = new Map<string, Ref>();
  const unq = (t: string) => t.replace(/^"|"$/g, "");
  for (const f of fks) seen.set(`${unq(f.tbl)}.${f.col}`, { tbl: unq(f.tbl), col: f.col, isArray: false });
  for (const n of named) if (!seen.has(`${n.tbl}.${n.col}`)) seen.set(`${n.tbl}.${n.col}`, { tbl: n.tbl, col: n.col, isArray: n.dt === "ARRAY" });
  return [...seen.values()];
}

const label = (tbl: string) => tbl.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/\bAdp\b/, "ADP").toLowerCase();

/** What in this client's account would stop a permanent delete (empty when nothing does). */
export async function recordsBlockingDelete(clientId: string, db: Prisma.TransactionClient | typeof prisma = prisma) {
  const found: { what: string; count: number }[] = [];
  for (const r of await clientReferences(db)) {
    if (KEPT.has(r.tbl) || REMOVED_WITH_CLIENT.has(r.tbl)) continue;
    // Identifiers come from the database catalog, never from input; the client id is a bound parameter.
    const where = r.isArray ? `$1 = ANY ("${r.col}")` : `"${r.col}" = $1`;
    const self = r.tbl === "Client" ? ` AND "id" <> $1` : "";
    const rows = await db.$queryRawUnsafe<{ n: bigint }[]>(`SELECT count(*)::bigint AS n FROM "${r.tbl}" WHERE ${where}${self}`, clientId);
    const n = Number(rows[0]?.n ?? 0);
    if (n > 0) {
      const what = r.tbl === "Client" ? "other clients linked to this one" : label(r.tbl);
      const prior = found.find((f) => f.what === what);
      if (prior) prior.count += n;
      else found.push({ what, count: n });
    }
  }
  return found;
}

export async function deleteClientPermanently(actor: Actor, clientId: string, phrase: string) {
  const { isPrimaryOwner } = await import("@/lib/auth/permissions");
  if (!(await isPrimaryOwner(actor.id))) throw new ForbiddenError("Only Tabitha can permanently delete a client.");
  if (phrase.trim() !== DELETE_CLIENT_PHRASE) throw new ValidationError(`Type ${DELETE_CLIENT_PHRASE} to confirm.`);
  const client = await prisma.client.findUnique({ where: { id: clientId }, select: { id: true, displayName: true, clientType: true, createdAt: true } });
  if (!client) throw new ValidationError("That client isn't on file (it may already be deleted).");
  return prisma.$transaction(
    async (tx) => {
      // Re-checked inside the transaction, with the client row locked, so nothing added a moment ago is lost.
      await tx.$queryRaw`SELECT id FROM "Client" WHERE id = ${clientId} FOR UPDATE`;
      const blocking = await recordsBlockingDelete(clientId, tx);
      if (blocking.length) {
        throw new ValidationError(
          `This client can't be deleted permanently because the account has records: ${blocking.map((b) => `${b.what} (${b.count})`).join(", ")}. Use Archive instead.`,
        );
      }
      const contacts = await tx.contact.deleteMany({ where: { clientId } });
      await tx.clientGroup.deleteMany({ where: { clientId } });
      await tx.client.delete({ where: { id: clientId } });
      await tx.auditLog.create({
        data: {
          actorId: actor.id,
          action: "client.deleted_permanently",
          entityType: "Client",
          entityId: clientId,
          details: { name: client.displayName, clientType: client.clientType, createdAt: client.createdAt.toISOString(), contactsRemoved: contacts.count },
        },
      });
      return { name: client.displayName };
    },
    { timeout: 30_000 },
  );
}
