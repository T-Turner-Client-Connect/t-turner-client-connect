import { beforeEach, describe, expect, it } from "vitest";
import { makeUser, prisma, resetDb } from "./db";
import { addNote, createClient, createGroup, saveContact } from "@/lib/services/clients";
import { deleteClientPermanently, DELETE_CLIENT_PHRASE, recordsBlockingDelete } from "@/lib/services/client-delete";

// Fictional clients only.
beforeEach(async () => { await resetDb(); });

async function world() {
  const tabitha = await makeUser("ADMIN", "Tabitha");
  await prisma.ownerAccess.create({ data: { userId: tabitha.id, isPrimary: true } });
  const admin = await makeUser("ADMIN", "Morgan");
  const staff = await makeUser("STAFF", "Daria");
  return { tabitha, admin, staff };
}

describe("permanently deleting a client with no records", () => {
  it("Tabitha deletes a client that only has its form details: the client, contacts and groups go; the audit history stays", async () => {
    const w = await world();
    const group = await createGroup(w.tabitha, "Prospects (fictional)");
    const c = await createClient(w.tabitha, { firstName: "Pat", lastName: "Example", clientType: "INDIVIDUAL", status: "PROSPECT", groupIds: [group.id] } as never);
    await saveContact(w.tabitha, c.id, null, { name: "Pat Example", email: "pat@example.com" } as never);
    expect(await recordsBlockingDelete(c.id)).toEqual([]);

    const r = await deleteClientPermanently(w.tabitha, c.id, DELETE_CLIENT_PHRASE);
    expect(r.name).toBe(c.displayName);
    expect(await prisma.client.findUnique({ where: { id: c.id } })).toBeNull();
    expect(await prisma.contact.count({ where: { clientId: c.id } })).toBe(0);
    expect(await prisma.clientGroup.count({ where: { clientId: c.id } })).toBe(0);
    expect(await prisma.group.count({ where: { id: group.id } })).toBe(1); // the group itself stays
    // Earlier history stays (its client link is emptied), and the deletion is recorded.
    expect(await prisma.auditLog.count({ where: { entityId: c.id, action: "client.created" } })).toBe(1);
    const log = await prisma.auditLog.findFirstOrThrow({ where: { entityId: c.id, action: "client.deleted_permanently" } });
    expect(log).toMatchObject({ actorId: w.tabitha.id, entityType: "Client" });
    expect(log.details).toMatchObject({ name: c.displayName });
  });

  it("only Tabitha, and only with the typed phrase", async () => {
    const w = await world();
    const c = await createClient(w.tabitha, { businessName: "Birch Example LLC (fictional)", clientType: "BUSINESS", status: "PROSPECT" } as never);
    await expect(deleteClientPermanently(w.admin, c.id, DELETE_CLIENT_PHRASE)).rejects.toThrow(/Only Tabitha/);
    await expect(deleteClientPermanently(w.staff, c.id, DELETE_CLIENT_PHRASE)).rejects.toThrow(/Only Tabitha/);
    await expect(deleteClientPermanently(w.tabitha, c.id, "delete")).rejects.toThrow(/Type DELETE PERMANENTLY/);
    expect(await prisma.client.count({ where: { id: c.id } })).toBe(1);
  });

  it("refused when the account has any record (a note, a task — even one that would only be unlinked — or another client merged into it); nothing is removed", async () => {
    const w = await world();
    const c = await createClient(w.tabitha, { firstName: "Lee", lastName: "Sample", clientType: "INDIVIDUAL", status: "ACTIVE" } as never);
    await saveContact(w.tabitha, c.id, null, { name: "Lee Sample", email: "lee@example.com" } as never);
    await addNote(w.tabitha, c.id, "Called about 2025 return (fictional).");
    await prisma.task.create({ data: { title: "Follow up (fictional)", clientId: c.id, createdById: w.tabitha.id } as never });
    const dup = await createClient(w.tabitha, { firstName: "Lee", lastName: "Sample Two", clientType: "INDIVIDUAL", status: "INACTIVE" } as never);
    await prisma.client.update({ where: { id: dup.id }, data: { mergedIntoId: c.id } });

    const blocking = await recordsBlockingDelete(c.id);
    expect(blocking.map((b) => b.what).sort()).toEqual(["client note", "other clients linked to this one", "task"]);
    await expect(deleteClientPermanently(w.tabitha, c.id, DELETE_CLIENT_PHRASE)).rejects.toThrow(/has records: .*task \(1\).*Use Archive instead/);
    expect(await prisma.client.count({ where: { id: c.id } })).toBe(1);
    expect(await prisma.contact.count({ where: { clientId: c.id } })).toBe(1);
    expect(await prisma.task.count({ where: { clientId: c.id } })).toBe(1);
  });

  it("a client already deleted says so", async () => {
    const w = await world();
    await expect(deleteClientPermanently(w.tabitha, "nope", DELETE_CLIENT_PHRASE)).rejects.toThrow(/isn't on file/);
  });
});
