import { beforeEach, describe, expect, it } from "vitest";
import { COETHA_CHAT_SYSTEM } from "@/lib/coetha-model";
import { makeUser, managed, prisma, resetDb } from "./db";
import { createClient } from "@/lib/services/clients";
import { OWNER_DECISION_TOOLS, runOwnerDecisionTool } from "@/lib/services/coetha-owner-tools";

describe("Ownership on Tabitha's word (instructions)", () => {
  it("Coetha offers the one-line confirmation before asking for any document", () => {
    expect(COETHA_CHAT_SYSTEM).toContain("record it with confirm_account_ownership in the same answer");
    expect(COETHA_CHAT_SYSTEM).toContain("offer her that one-line confirmation FIRST, before asking for any document");
    expect(OWNER_DECISION_TOOLS.map((t) => t.name)).toContain("confirm_account_ownership");
  });
});

// Database: fictional businesses only.
describe("confirm_account_ownership", () => {
  beforeEach(resetDb);
  async function setup() {
    const tabitha = await makeUser("ADMIN", "Tabitha");
    await prisma.ownerAccess.create({ data: { userId: tabitha.id, isPrimary: true, scope: "FULL" } });
    const staff = await makeUser("STAFF", "Daria");
    const biz = await createClient(tabitha, { businessName: "Pretend Noodle House (FICTIONAL)", clientType: "BUSINESS", status: "ACTIVE" });
    const other = await createClient(tabitha, { businessName: "Pretend Taco Stand (FICTIONAL)", clientType: "BUSINESS", status: "ACTIVE" });
    await managed(biz.id, other.id);
    const acct = await prisma.bookkeepingAccount.create({ data: { clientId: biz.id, institution: "Pretend Bank", last4: "8352", accountType: "CHECKING", ownershipStatus: "NOT_CHECKED" } });
    const theirs = await prisma.bookkeepingAccount.create({ data: { clientId: other.id, institution: "Pretend Bank", last4: "8352", accountType: "CHECKING", ownershipStatus: "NOT_CHECKED" } });
    return { tabitha, staff, biz, other, acct, theirs };
  }

  it("verifies the client's account on Tabitha's quoted words only, and never another client's", async () => {
    const s = await setup();
    const q = "8352 is the business's account";
    expect(await runOwnerDecisionTool(s.tabitha, s.biz.id, "confirm_account_ownership", { last4: "8352", quote: "something she didn't say" }, q)).toMatchObject({ done: false });
    expect((await prisma.bookkeepingAccount.findUniqueOrThrow({ where: { id: s.acct.id } })).ownershipStatus).toBe("NOT_CHECKED");
    expect(await runOwnerDecisionTool(s.staff, s.biz.id, "confirm_account_ownership", { last4: "8352", quote: q }, q)).toMatchObject({ done: false });
    const r = await runOwnerDecisionTool(s.tabitha, s.biz.id, "confirm_account_ownership", { last4: "8352", quote: q }, q);
    expect(r).toMatchObject({ done: true });
    expect((await prisma.bookkeepingAccount.findUniqueOrThrow({ where: { id: s.acct.id } })).ownershipStatus).toBe("VERIFIED");
    expect((await prisma.bookkeepingAccount.findUniqueOrThrow({ where: { id: s.theirs.id } })).ownershipStatus).toBe("NOT_CHECKED");
    expect(await prisma.auditLog.count({ where: { action: "banking.account_ownership_decided", entityId: s.acct.id } })).toBe(1);
  });
});
