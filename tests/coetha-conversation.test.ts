import { beforeEach, describe, expect, it } from "vitest";
import { makeUser, managed, prisma, resetDb } from "./db";
import { createClient } from "@/lib/services/clients";
import { saveProfile } from "@/lib/services/bookkeeping-clients";
import { setupLedger } from "@/lib/services/ledger";
import { BRIEFING_CHAT, clientBriefing, coethaInbox, decisionsNeeded, postBriefing, runBriefings } from "@/lib/services/coetha-briefing";
import { runOwnerDecisionTool } from "@/lib/services/coetha-owner-tools";
import { deidentify, diagnosticReport, noteFailure, recordTechnicalProblem, resolveTechnicalProblem, runReportProblemTool, technicalProblems } from "@/lib/services/technical-reports";
import { chatTools, coethaChatView } from "@/lib/services/coetha-chat";
import { newWorkSince } from "@/lib/services/coetha-daily";
import { chatMessages } from "@/lib/coetha-model";
import { taxProfile } from "@/lib/services/tax-classification";

// Fictional business, owner and figures only.
beforeEach(async () => { await resetDb(); });

async function world() {
  const tabitha = await makeUser("ADMIN", "Tabitha");
  await prisma.ownerAccess.create({ data: { userId: tabitha.id, isPrimary: true, scope: "FULL" } });
  const staff = await makeUser("STAFF", "Daria");
  const biz = await createClient(tabitha, { businessName: "Pretend Insurance Agency LLC (fictional)", clientType: "BUSINESS", status: "ACTIVE" });
  await managed(biz.id);
  await saveProfile(tabitha, biz.id, { active: true, frequency: "MONTHLY", payroll: false });
  await setupLedger(tabitha, biz.id, { basis: "CASH" });
  return { tabitha, staff, biz };
}

const NOW = new Date("2026-12-08T18:00:00Z");

describe("Coetha's updates in the business's own chat", () => {
  it("says what's open and the decisions only Tabitha can make, with how to answer; posts only when something changed", async () => {
    const w = await world();
    const d = await decisionsNeeded(w.biz.id, NOW);
    expect(d.map((x) => x.key)).toContain("classification");
    const b = await clientBriefing(w.biz.id, NOW, null);
    expect(b.text).toContain("**What I need from you**");
    expect(b.text).toContain(`[Statements page](/bookkeeping/${w.biz.id}/statements)`);

    const first = await postBriefing(w.biz.id, { now: NOW });
    expect(first.posted).toBe(true);
    const msgs = await prisma.coethaChatMessage.findMany({ where: { clientId: w.biz.id } });
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({ chatId: BRIEFING_CHAT, role: "COETHA" });
    // Nothing changed an hour later: no second update.
    expect((await postBriefing(w.biz.id, { now: new Date(NOW.getTime() + 3600_000) })).posted).toBe(false);

    // The chat shows as "Coetha's updates", pinned first, for Tabitha to answer in.
    const view = await coethaChatView(w.tabitha, w.biz.id, {});
    expect(view.chats[0]).toMatchObject({ key: BRIEFING_CHAT, title: "Coetha's updates" });

    // The office inbox lists the business as waiting on her answer.
    const inbox = await coethaInbox(w.tabitha);
    expect(inbox[0]).toMatchObject({ clientId: w.biz.id, awaitingReply: true, href: `/bookkeeping/${w.biz.id}/coetha/ask?chat=${BRIEFING_CHAT}` });
    expect(inbox[0].decisions).toBeGreaterThan(0);
    await expect(coethaInbox(w.staff)).rejects.toThrow();

    // Every bookkeeping business is covered by the scheduled pass.
    expect(await runBriefings(NOW, { budgetMs: 10_000 })).toMatchObject({ checked: 1 });
  });

  it("keeps Coetha's earlier updates in the conversation when Tabitha answers", () => {
    const m = chatMessages([{ role: "assistant", text: "Update 1" }, { role: "assistant", text: "Update 2" }, { role: "user", text: "It's Schedule C." }]);
    expect(m.map((x) => x.role)).toEqual(["user", "assistant", "user"]);
    expect(String(m[1].content)).toContain("Update 1");
    expect(String(m[1].content)).toContain("Update 2");
  });
});

describe("Tabitha's decisions, made in the conversation", () => {
  it("records the classification and an owner from her own words; never without them, never for staff", async () => {
    const w = await world();
    const said = "Cheryl Example is the only member, 100%. It's a single-member LLC on Schedule C.";
    expect(await runOwnerDecisionTool(w.tabitha, w.biz.id, "record_tax_classification", { classification: "SCHEDULE_C", quote: "it's an S corp" }, said)).toMatchObject({ done: false });
    expect(await runOwnerDecisionTool(w.staff, w.biz.id, "record_tax_classification", { classification: "SCHEDULE_C", quote: "single-member LLC on Schedule C" }, said)).toMatchObject({ done: false });
    expect((await taxProfile(w.biz.id)).recorded).toBeNull();

    expect(await runOwnerDecisionTool(w.tabitha, w.biz.id, "record_tax_classification", { classification: "SCHEDULE_C", quote: "single-member LLC on Schedule C" }, said)).toMatchObject({ done: true });
    expect((await taxProfile(w.biz.id)).recorded).toBe("SCHEDULE_C");
    // Her answer is new work: Coetha's next pass over the business picks it up.
    expect(await newWorkSince(w.biz.id, new Date(Date.now() - 60_000))).toBe(true);
    expect((await decisionsNeeded(w.biz.id, NOW)).map((x) => x.key)).not.toContain("classification");

    expect(await runOwnerDecisionTool(w.tabitha, w.biz.id, "record_business_owner", { name: "Cheryl Example", ownership: "100%", title: "MEMBER", quote: "Cheryl Example is the only member, 100%" }, said)).toMatchObject({ done: true });
    expect(await runOwnerDecisionTool(w.tabitha, w.biz.id, "record_business_owner", { name: "Cheryl Example", quote: "Cheryl Example is the only member" }, said)).toMatchObject({ done: false });
    expect(await prisma.businessOwner.count({ where: { clientId: w.biz.id } })).toBe(1);

    // A dated election stays separate from the classification in force.
    const later = "Record the S-corp election effective January 1, 2027.";
    expect(await runOwnerDecisionTool(w.tabitha, w.biz.id, "record_tax_election", { classification: "FORM_1120S", effectiveDate: "2027-01-01", quote: "S-corp election effective January 1, 2027" }, later)).toMatchObject({ done: true });
    expect((await taxProfile(w.biz.id, "2026-12-31")).classification).toBe("SCHEDULE_C");
    expect((await taxProfile(w.biz.id, "2027-01-02")).classification).toBe("FORM_1120S");
  });

  it("approving statements goes through the same safeguards as the button: nothing waiting, nothing published", async () => {
    const w = await world();
    const r = await runOwnerDecisionTool(w.tabitha, w.biz.id, "approve_statements", { month: "2026-11", quote: "approve November" }, "Looks good, approve November.");
    expect(r).toMatchObject({ done: false });
    expect(String((r as { problem?: string }).problem)).toMatch(/aren't waiting/);
    expect(await runOwnerDecisionTool(w.tabitha, w.biz.id, "payroll_exceptions", {}, "")).toMatchObject({ items: [] });
  });

  it("offers the decision tools in Tabitha's chat only; the IT report tool to everyone", async () => {
    const w = await world();
    const mine = (await chatTools(w.tabitha, w.biz.id, {})).defs.map((t) => t.name);
    const theirs = (await chatTools(w.staff, w.biz.id, {})).defs.map((t) => t.name);
    for (const n of ["approve_statements", "record_tax_classification", "record_business_owner", "report_technical_problem"]) expect(mine).toContain(n);
    expect(theirs).toContain("report_technical_problem");
    expect(theirs).not.toContain("approve_statements");
  });
});

describe("technical problems go to IT, not to Tabitha", () => {
  it("records each problem once a day, de-identified, and keeps the daily work going", async () => {
    const w = await world();
    expect(deidentify("Card 4111111111111111 for jo@example.com, 555-123-4567")).toBe("Card …1111 for [email], [phone]");
    const a = await recordTechnicalProblem({ clientId: w.biz.id, area: "daily bookkeeping: reconcile", what: "failed", error: new Error("boom 123456789"), now: NOW });
    const b = await recordTechnicalProblem({ clientId: w.biz.id, area: "daily bookkeeping: reconcile", what: "failed", error: new Error("boom"), now: NOW });
    expect(a).toBe(b);
    expect(await noteFailure(w.biz.id, "daily bookkeeping: payroll")(new Error("x"))).toBeNull();
    expect(await runReportProblemTool(w.tabitha, w.biz.id, { area: "reconcile_accounts", what: "The tool returned an error." })).toMatchObject({ recorded: true });
    // Not one of the decisions in her update.
    expect((await decisionsNeeded(w.biz.id, NOW)).map((x) => x.key)).not.toContain("technical");

    const list = await technicalProblems(w.tabitha);
    expect(list).toHaveLength(3);
    const report = await diagnosticReport(w.tabitha);
    expect(report).not.toContain("Pretend Insurance");
    expect(report).toContain("…6789");
    await resolveTechnicalProblem(w.tabitha, list[0].id, "Fixed in the next deploy.");
    expect((await technicalProblems(w.tabitha)).filter((p) => !p.resolvedAt)).toHaveLength(2);
    await expect(technicalProblems(w.staff)).rejects.toThrow();
  });
});

describe("contract labor on a combined Payroll & Contract Labor account", () => {
  it("a contractor payment isn't held for a payroll report; actual payroll to the same account still is", async () => {
    const { postingException } = await import("@/lib/services/coetha-daily");
    const target = { id: "a", code: "7000", name: "Payroll & Contract Labor", type: "EXPENSE", subtype: null };
    const ctx = { twins: new Map(), classified: true, classification: "SCHEDULE_C", payrollReport: async () => false };
    const row = (description: string) => ({ id: "r", date: new Date("2026-11-14T00:00:00Z"), amountCents: -35000, description, providerId: null, accountId: "b" });
    expect(await postingException("c", row("ZELLE TO J SMITH"), target, ctx)).toBeNull();
    expect((await postingException("c", row("ADP WAGE PAY"), target, ctx))?.reason).toMatch(/no payroll report/);
    expect((await postingException("c", row("ZELLE TO J SMITH"), { ...target, name: "Wages" }, ctx))?.reason).toMatch(/no payroll report/);
  });
});

describe("a deposit whose description says Payroll", () => {
  it("is income, not payroll: it posts without the tax classification or a payroll report; withdrawals and wage accounts still wait", async () => {
    const { postingException } = await import("@/lib/services/coetha-daily");
    const income = { id: "i", code: "4000", name: "Sales / Service Income", type: "INCOME", subtype: null };
    const ctx = { twins: new Map(), classified: false, classification: null, payrollReport: async () => false };
    const row = (amountCents: number, description: string) => ({ id: "r", date: new Date("2026-12-07T00:00:00Z"), amountCents, description, providerId: null, accountId: "b" });
    expect(await postingException("c", row(1927541, "Direct Deposit Fictional Insurance Co Payroll"), income, ctx)).toBeNull();
    expect((await postingException("c", row(-1927541, "FICTIONAL CO PAYROLL"), { ...income, code: "6000", name: "Office Expense", type: "EXPENSE" }, ctx))?.reason).toMatch(/tax classification isn't set/);
    expect((await postingException("c", row(50000, "ADP REFUND"), { ...income, code: "7000", name: "Wages", type: "EXPENSE" }, ctx))?.reason).toMatch(/tax classification isn't set/);
  });
});

describe("requests the records already answer are closed", () => {
  it("closes a drafted payroll request once the month's report is on file, and a receipts request once nothing it asked about is waiting", async () => {
    const w = await world();
    const { closeSatisfiedRequests, monthlyChecklist } = await import("@/lib/services/monthly-workflow");
    const mk = (draftKey: string, title: string) => prisma.documentRequest.create({ data: { clientId: w.biz.id, title, createdById: w.tabitha.id, source: "COETHA", draftKey, status: "DRAFT", kind: "SUPPORTING" } });
    const pay = await mk("payroll:2026-11", "November payroll report (fictional)");
    const rec = await mk("receipts:2026-11", "Receipts for large November purchases (fictional)");
    const other = await mk("payroll:2026-10", "October payroll report (fictional)");
    const file = await prisma.storedFile.create({ data: { kind: "CLIENT_DOCUMENT", storageKey: "test/nov-payroll.pdf", originalName: "nov.pdf", title: "Payroll", mimeType: "application/pdf", sizeBytes: 10 } });
    await prisma.document.create({ data: { clientId: w.biz.id, category: "CLIENT_UPLOADS", title: "November payroll", year: 2026, month: 11, docType: "PAYROLL_REPORT", fileId: file.id } });
    const closed = await closeSatisfiedRequests(w.biz.id, 2026, 11);
    expect(closed.map((c) => [c.id, c.outcome]).sort()).toEqual([[pay.id, "ACCEPTED"], [rec.id, "CANCELLED"]].sort());
    expect((await prisma.documentRequest.findUniqueOrThrow({ where: { id: other.id } })).status).toBe("DRAFT");
    expect(await prisma.auditLog.count({ where: { action: "coetha.request_closed_from_records" } })).toBe(2);
    expect(await closeSatisfiedRequests(w.biz.id, 2026, 11)).toEqual([]);
    // The month's progress counts partial work instead of a fixed checklist score.
    const c = await monthlyChecklist(w.biz.id, 2026, 11, { today: "2026-12-08" });
    expect(c.percent).toBeGreaterThanOrEqual(0);
    expect(c.percent).toBeLessThan(100);
  });
});

describe("opening Coetha's conversation brings her update up to date", () => {
  it("posts the update when Tabitha opens the page and it's over an hour old; not for staff, not twice in an hour", async () => {
    const w = await world();
    const { refreshBriefingOnOpen } = await import("@/lib/services/coetha-briefing");
    expect(await refreshBriefingOnOpen(w.staff, w.biz.id, NOW)).toBeNull();
    expect(await refreshBriefingOnOpen(w.tabitha, w.biz.id, NOW)).toMatchObject({ posted: true });
    expect(await refreshBriefingOnOpen(w.tabitha, w.biz.id, new Date(NOW.getTime() + 10 * 60_000))).toBeNull();
    expect(await prisma.coethaChatMessage.count({ where: { clientId: w.biz.id, chatId: BRIEFING_CHAT } })).toBe(1);
  });
});
