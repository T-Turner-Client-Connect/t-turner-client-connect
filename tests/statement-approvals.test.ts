import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeUser, managed, prisma, resetDb } from "./db";
import { ForbiddenError } from "@/lib/auth/actor";
import { createClient } from "@/lib/services/clients";
import { saveProfile } from "@/lib/services/bookkeeping-clients";
import { postJournalEntry, setupLedger } from "@/lib/services/ledger";
import { acceptPortalInvite, invitePortalUser } from "@/lib/services/portal-accounts";
import { portalDocuments } from "@/lib/services/documents";
import { runAutomaticStatements } from "@/lib/services/coetha-statements";
import { approveMonthStatements, completionDashboard, returnMonthStatements, statementApprovalQueue } from "@/lib/services/statement-approvals";

// Fictional business, people and figures only.
beforeEach(async () => {
  await resetDb();
  vi.stubEnv("MALWARE_SCAN_URL", "https://scanner.test/scan");
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ clean: true }), { status: 200 }));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function shop() {
  const tabitha = await makeUser("ADMIN", "Tabitha");
  await prisma.ownerAccess.create({ data: { userId: tabitha.id, isPrimary: true } });
  const daria = await makeUser("STAFF", "Daria");
  const biz = await createClient(tabitha, { businessName: "Pretend Lantern Shop LLC", clientType: "BUSINESS", status: "ACTIVE" });
  await managed(biz.id);
  await saveProfile(tabitha, biz.id, { active: true, frequency: "MONTHLY", payroll: false });
  await setupLedger(tabitha, biz.id, { basis: "CASH" });
  const { token } = await invitePortalUser(tabitha, biz.id, { email: "owner@lantern.example", name: "Owner", role: "OWNER" });
  const u = await acceptPortalInvite(token!, "Owner-Pass-1234");
  const bank = (await prisma.ledgerAccount.findFirstOrThrow({ where: { clientId: biz.id, type: "ASSET", subtype: "BANK" } })).id;
  const income = (await prisma.ledgerAccount.findFirstOrThrow({ where: { clientId: biz.id, type: "INCOME", OR: [{ subtype: null }, { subtype: { notIn: ["OTHER_INCOME"] } }] } })).id;
  const acct = await prisma.bookkeepingAccount.create({ data: { clientId: biz.id, institution: "Fictional Bank", accountType: "CHECKING", last4: "0001", ledgerAccountId: bank, ownershipStatus: "VERIFIED" } });
  const sale = (date: string, amt: string) => postJournalEntry(tabitha, biz.id, { date, memo: "Fictional sales", lines: [{ accountId: bank, debit: amt }, { accountId: income, credit: amt }] });
  const reconcile = (month: number) => prisma.accountReconciliation.upsert({ where: { bookkeepingAccountId_year_month: { bookkeepingAccountId: acct.id, year: 2026, month } }, create: { clientId: biz.id, bookkeepingAccountId: acct.id, year: 2026, month, status: "APPROVED", differenceCents: 0, statementStatus: "RECEIVED", balanceSource: "PLAID_STATEMENT", approvedById: tabitha.id, approvedAt: new Date() }, update: { status: "APPROVED", differenceCents: 0, exceptions: [], statementStatus: "RECEIVED", balanceSource: "PLAID_STATEMENT", approvedById: tabitha.id, approvedAt: new Date() } });
  return { tabitha, daria, biz, owner: { id: u.id, name: u.name, email: u.email }, sale, reconcile };
}

describe("monthly statements: one Approve publishes, Return goes back to Coetha", () => {
  it("submits only reconciled months; Approve finalizes, publishes all three under the month and notifies the client once", async () => {
    const { tabitha, daria, biz, owner, sale, reconcile } = await shop();
    await sale("2026-09-10", "500.00");
    // Built but not reconciled: stays a staff-only draft, not in the queue.
    const r1 = await runAutomaticStatements({ today: "2026-10-12" });
    expect(r1.built.map((b) => b.month)).toEqual(["2026-09"]);
    expect(r1.submitted).toEqual([]);
    expect(await statementApprovalQueue(tabitha)).toEqual([]);
    await expect(statementApprovalQueue(daria)).rejects.toBeInstanceOf(ForbiddenError);

    // Reconciled: Coetha submits it on the next run without anyone asking.
    await reconcile(9);
    expect((await runAutomaticStatements({ today: "2026-10-12" })).submitted).toEqual([{ clientId: biz.id, month: "2026-09" }]);
    const q = await statementApprovalQueue(tabitha);
    expect(q.map((g) => [g.client, g.month, g.docs.length])).toEqual([["Pretend Lantern Shop LLC", 9, 3]]);
    expect(await portalDocuments(owner, biz.id)).toEqual([]);

    // Only Tabitha approves.
    await expect(approveMonthStatements(daria, biz.id, 2026, 9)).rejects.toBeInstanceOf(ForbiddenError);
    const before = await prisma.notification.count();
    const res = await approveMonthStatements(tabitha, biz.id, 2026, 9);
    expect(res).toEqual({ published: 3, month: "2026-09" });
    const live = await prisma.document.findMany({ where: { clientId: biz.id, month: 9, supersededAt: null, reportType: { in: ["PROFIT_AND_LOSS", "BALANCE_SHEET", "FINANCIAL_PACKET"] } } });
    expect(live.map((d) => [d.reportType, d.year, d.month, d.visibility, d.reviewStatus, d.approvedById]).sort()).toEqual([
      ["BALANCE_SHEET", 2026, 9, "PUBLISHED", "APPROVED", tabitha.id],
      ["FINANCIAL_PACKET", 2026, 9, "PUBLISHED", "APPROVED", tabitha.id],
      ["PROFIT_AND_LOSS", 2026, 9, "PUBLISHED", "APPROVED", tabitha.id],
    ]);
    // The final package replaced the draft (kept as history, never shown to the client).
    const packets = await prisma.document.findMany({ where: { clientId: biz.id, reportType: "FINANCIAL_PACKET", month: 9 }, orderBy: { version: "asc" } });
    expect(packets.map((p) => [p.version, p.visibility, !!p.supersededAt])).toEqual([[1, "STAFF_ONLY", true], [2, "PUBLISHED", false]]);
    expect((await portalDocuments(owner, biz.id)).length).toBe(3);
    expect(await prisma.notification.count()).toBe(before + 1);
    expect(await prisma.auditLog.count({ where: { action: "statements.approved_and_published", clientId: biz.id } })).toBe(1);
    expect(await prisma.auditLog.count({ where: { action: "bookkeeping.report_approved", clientId: biz.id } })).toBe(3);
    expect(await statementApprovalQueue(tabitha)).toEqual([]);
    // Nothing is rebuilt or resubmitted over an approved month.
    const again = await runAutomaticStatements({ today: "2026-10-12" });
    expect([again.built, again.submitted]).toEqual([[], []]);

    const dash = await completionDashboard(tabitha, "2026-10-12");
    const row = dash.rows.find((r) => r.clientId === biz.id)!;
    expect(row.published).toContain("2026-09");
    expect(row.reconciledMonths).toContain("2026-09");
    expect(row.awaiting).toEqual([]);
  });

  it("Return sends the month back to Coetha unpublished; she resubmits once the books are corrected", async () => {
    const { tabitha, biz, owner, sale, reconcile } = await shop();
    await sale("2026-09-10", "500.00");
    await reconcile(9);
    await runAutomaticStatements({ today: "2026-10-12" });
    await runAutomaticStatements({ today: "2026-10-12" });
    expect((await statementApprovalQueue(tabitha)).length).toBe(1);

    await expect(returnMonthStatements(tabitha, biz.id, 2026, 9, " ")).rejects.toThrow(/correct/);
    await returnMonthStatements(tabitha, biz.id, 2026, 9, "Fictional: reclass the September sale");
    expect(await statementApprovalQueue(tabitha)).toEqual([]);
    expect(await portalDocuments(owner, biz.id)).toEqual([]);
    await expect(approveMonthStatements(tabitha, biz.id, 2026, 9)).rejects.toThrow(/aren't waiting/);
    // Unchanged books: nothing is resubmitted.
    expect((await runAutomaticStatements({ today: "2026-10-12" })).submitted).toEqual([]);
    const dash = await completionDashboard(tabitha, "2026-10-12");
    expect(dash.rows[0].returned).toEqual([{ month: "2026-09", note: "Fictional: reclass the September sale" }]);

    // Coetha's correction posts: rebuilt, then resubmitted.
    await new Promise((res) => setTimeout(res, 20));
    await sale("2026-09-20", "25.00");
    const fixed = await runAutomaticStatements({ today: "2026-10-12" });
    expect([fixed.built.map((b) => b.month), fixed.submitted]).toEqual([["2026-09"], [{ clientId: biz.id, month: "2026-09" }]]);
    expect((await statementApprovalQueue(tabitha)).length).toBe(1);
    expect(await portalDocuments(owner, biz.id)).toEqual([]);
  });

  it("refuses to publish when the books changed after the statements were built", async () => {
    const { tabitha, biz, owner, sale, reconcile } = await shop();
    await sale("2026-09-10", "500.00");
    await reconcile(9);
    await runAutomaticStatements({ today: "2026-10-12" });
    await runAutomaticStatements({ today: "2026-10-12" });
    await new Promise((res) => setTimeout(res, 20));
    await sale("2026-09-25", "40.00");
    await expect(approveMonthStatements(tabitha, biz.id, 2026, 9)).rejects.toThrow(/books changed/);
    expect(await portalDocuments(owner, biz.id)).toEqual([]);
  });
});
