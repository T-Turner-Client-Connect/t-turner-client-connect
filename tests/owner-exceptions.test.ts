import { beforeEach, describe, expect, it } from "vitest";
import { makeUser, prisma, resetDb } from "./db";
import { createClient } from "@/lib/services/clients";
import { saveProfile } from "@/lib/services/bookkeeping-clients";
import { setupLedger } from "@/lib/services/ledger";
import { registerAccount } from "@/lib/services/bank-accounts";
import { setOwnerSwitch } from "@/lib/services/owner-switches";
import { runDailyCoethaBookkeeping } from "@/lib/services/coetha-daily";
import { ownerExceptions } from "@/lib/services/owner-exceptions";

// Fictional business and transactions only.
beforeEach(async () => { await resetDb(); });

describe("Owner's Office exception dashboard", () => {
  it("lists only what Coetha couldn't resolve, with why and what she checked; routine rows post and aren't listed; only Tabitha sees it", async () => {
    const tabitha = await makeUser("ADMIN", "Tabitha");
    await prisma.ownerAccess.create({ data: { userId: tabitha.id, isPrimary: true } });
    const staff = await makeUser("STAFF", "Daria");
    const biz = await createClient(tabitha, { businessName: "Willow Example Agency LLC", clientType: "BUSINESS", status: "ACTIVE" } as never);
    await saveProfile(tabitha, biz.id, { active: true, frequency: "MONTHLY", payroll: false, payrollFrequency: null, payrollProvider: null } as never);
    await prisma.client.update({ where: { id: biz.id }, data: { businessAccess: "ACTIVE" } });
    await setupLedger(tabitha, biz.id, { basis: "CASH" });
    const checking = await prisma.ledgerAccount.findFirstOrThrow({ where: { clientId: biz.id, code: "1000" } });
    const expense = await prisma.ledgerAccount.findFirstOrThrow({ where: { clientId: biz.id, type: "EXPENSE" }, orderBy: { code: "asc" } });
    const acct = await registerAccount(tabitha, biz.id, { institution: "Fictional Bank", accountType: "CHECKING", last4: "5502", gl: checking.id } as never);
    await prisma.bookkeepingAccount.update({ where: { id: acct.id }, data: { ownershipStatus: "VERIFIED" } });
    const run = await prisma.coethaRun.create({ data: { clientId: biz.id, trigger: "DAILY", model: "test", status: "OK", inputHash: "x" } });
    const row = async (desc: string, cents: number, confidence: number) => {
      const t = await prisma.bankTransaction.create({ data: { clientId: biz.id, accountId: checking.id, date: new Date("2026-03-10"), amountCents: cents, description: desc, fingerprint: `fp-${desc}` } });
      await prisma.coethaProposal.create({ data: { clientId: biz.id, runId: run.id, kind: "CATEGORY", status: "PROPOSED", bankTransactionId: t.id, confidence, reason: "fictional reasoning", model: "test", inputHash: "x", payload: { bankTransactionId: t.id, date: "2026-03-10", amountCents: cents, description: desc, accountId: expense.id, accountCode: expense.code, accountName: expense.name } } });
      return t;
    };
    await setOwnerSwitch(tabitha, "coetha", true);
    await setOwnerSwitch(tabitha, "coethaAutoPost", true);
    const routine = await row("Fictional Insurance Premium", -1_250_000, 0.98);
    await row("ADP WAGE PAY (fictional)", -1_000_000, 0.98);
    await row("Fictional unknown merchant", -9_000, 0.4);

    await runDailyCoethaBookkeeping();
    expect((await prisma.bankTransaction.findUniqueOrThrow({ where: { id: routine.id } })).status).toBe("POSTED");
    await expect(ownerExceptions(staff as never)).rejects.toThrow();
    const x = await ownerExceptions(tabitha as never);
    expect(x.held.map((h) => h.description)).toEqual(["ADP WAGE PAY (fictional)"]);
    expect(x.held[0].reason).toMatch(/tax classification/);
    expect(x.held[0].checked.length).toBeGreaterThan(2);
    expect(x.uncertain.map((u) => u.description)).toEqual(["Fictional unknown merchant"]);
    expect(x.unverified).toHaveLength(0);
    expect(x.total).toBe(2);
  });
});
