import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeUser, managed, prisma, resetDb } from "./db";
import { createClient } from "@/lib/services/clients";
import { saveProfile } from "@/lib/services/bookkeeping-clients";
import { importBankCsv, setupLedger } from "@/lib/services/ledger";
import { setOwnerSwitch } from "@/lib/services/owner-switches";
import { askCoetha, BRIEFING_CHAT } from "@/lib/services/coetha-chat";
import { decisionsNeeded, postBriefing } from "@/lib/services/coetha-briefing";
import { technicalProblems } from "@/lib/services/technical-reports";

/**
 * The whole conversation, end to end, with real tool execution (fictional business, people and rows
 * only). A local stand-in for Anthropic's Messages API plays Coetha's side of the conversation; every
 * tool she calls runs for real against the books.
 *
 * 1. Coetha's update asks Tabitha about one transaction she couldn't identify.
 * 2. Tabitha answers in the same chat.
 * 3. Coetha posts it on Tabitha's stated decision, remembers the decision, and reports.
 * 4. The next update no longer asks about it.
 * 5. A software failure while carrying out a decision is recorded for IT; Tabitha is told nothing
 *    is needed from her, and nothing was changed.
 */
// A software failure inside the statements service, switched on for one test.
const failure = vi.hoisted(() => ({ on: false }));
vi.mock("@/lib/services/statement-approvals", async (orig) => {
  const m = await orig<typeof import("@/lib/services/statement-approvals")>();
  return { ...m, approveMonthStatements: async (...a: Parameters<typeof m.approveMonthStatements>) => { if (failure.on) throw new Error("Connection reset while finalizing the package"); return m.approveMonthStatements(...a); } };
});

type Req = { system: { type: string; text: string }[]; messages: { role: string; content: unknown }[]; tools?: { name: string }[] };
let sent: Req[] = [];
let contractLabor = "";
const ANSWER = "The $350 Zelle to J Smith on 11/14 is contract labor, he helps with renewals. Post it to Payroll & Contract Labor and remember J Smith is a contractor.";
const APPROVE = "November looks right, approve November and publish it.";

const reply = (content: unknown[], stop: string) => new Response(JSON.stringify({ id: "msg_f", type: "message", role: "assistant", model: "claude-test", content, stop_reason: stop, stop_sequence: null, usage: { input_tokens: 900, output_tokens: 60 } }), { status: 200, headers: { "content-type": "application/json", "request-id": "req_fictional" } });
const textOf = (c: unknown) => (typeof c === "string" ? c : Array.isArray(c) ? (c as { type: string; text?: string; content?: unknown }[]).map((b) => b.text ?? (typeof b.content === "string" ? b.content : JSON.stringify(b.content ?? ""))).join("\n") : "");

beforeEach(async () => {
  await resetDb();
  sent = [];
  process.env.ANTHROPIC_API_KEY = "sk-ant-test-fictional-key";
  vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(typeof url === "string" ? url : url instanceof URL ? url.href : url.url);
    if (u.host !== "api.anthropic.com") throw new Error(`Unexpected request: ${u.href}`);
    const req = JSON.parse(String(init?.body ?? "")) as Req;
    sent.push(req);
    const userTurns = req.messages.filter((m) => m.role === "user" && typeof m.content === "string").map((m) => m.content as string);
    const asked = userTurns[userTurns.length - 1] ?? "";
    const results = req.messages.filter((m) => Array.isArray(m.content) && (m.content as { type: string }[])[0]?.type === "tool_result").length;
    if (asked === ANSWER) {
      if (results === 0) return reply([
        { type: "tool_use", id: "toolu_1", name: "prepare_entries", input: { items: [{ type: "post_bank_row", ref: "W1", date: "2026-11-14", amount: -350, accountCode: contractLabor, basis: "tabitha_said", quote: "is contract labor, he helps with renewals", reason: "Tabitha identified it as contract labor." }] } },
        { type: "tool_use", id: "toolu_2", name: "remember", input: { notes: [{ kind: "DECISION", text: "J Smith (Zelle) is a contractor: post Zelle payments to J Smith to 7000 Payroll & Contract Labor." }] } },
      ], "tool_use");
      return reply([{ type: "text", text: "Done. I posted the $350.00 Zelle to J Smith (Nov 14) to Payroll & Contract Labor and saved that J Smith is a contractor, so I won't ask again." }], "end_turn");
    }
    if (asked === APPROVE) {
      if (results === 0) return reply([{ type: "tool_use", id: "toolu_3", name: "approve_statements", input: { month: "2026-11", quote: "approve November and publish it" } }], "tool_use");
      const last = textOf(req.messages[req.messages.length - 1].content);
      return reply([{ type: "text", text: /reported to IT/.test(last) ? "I couldn't publish November: the software failed while finalizing it. It's been reported to IT and nothing was changed; I'll try again once it's fixed. Nothing is needed from you." : "Published." }], "end_turn");
    }
    return reply([{ type: "text", text: "Noted." }], "end_turn");
  }));
});
afterEach(() => { vi.unstubAllGlobals(); failure.on = false; delete process.env.ANTHROPIC_API_KEY; });

async function world() {
  const tabitha = await makeUser("ADMIN", "Tabitha");
  await prisma.ownerAccess.create({ data: { userId: tabitha.id, isPrimary: true, scope: "FULL" } });
  const biz = await createClient(tabitha, { businessName: "Pretend Insurance Agency LLC (fictional)", clientType: "BUSINESS", status: "ACTIVE" });
  await managed(biz.id);
  await saveProfile(tabitha, biz.id, { active: true, frequency: "MONTHLY", payroll: false });
  await setupLedger(tabitha, biz.id, { basis: "CASH" });
  await prisma.bookkeepingProfile.update({ where: { clientId: biz.id }, data: { taxClassification: "SCHEDULE_C" } });
  const bank = await prisma.ledgerAccount.findFirstOrThrow({ where: { clientId: biz.id, code: "1000" } });
  await importBankCsv(tabitha, biz.id, bank.id, { fileName: "nov.csv", text: ["Date,Description,Amount", "11/14/2026,ZELLE TO J SMITH,-350.00"].join("\n") });
  contractLabor = (await prisma.ledgerAccount.findFirstOrThrow({ where: { clientId: biz.id, code: "7000" } })).code;
  await setOwnerSwitch(tabitha, "coetha", true);
  await setOwnerSwitch(tabitha, "coethaAutoPost", true);
  return { tabitha, biz };
}

describe("Tabitha completes a decision by talking with Coetha", () => {
  it("Coetha asks about the transaction, Tabitha answers, Coetha posts it, remembers it, and stops asking", async () => {
    const w = await world();
    const now = new Date("2026-12-08T18:00:00Z");

    // 1. Coetha's update asks about the specific transaction.
    expect((await postBriefing(w.biz.id, { now })).posted).toBe(true);
    const update = await prisma.coethaChatMessage.findFirstOrThrow({ where: { clientId: w.biz.id, chatId: BRIEFING_CHAT, role: "COETHA" } });
    expect(update.text).toContain("ZELLE TO J SMITH");
    expect(update.text).toContain("-$350.00");
    expect(update.text).toContain("Tell me what each one is");

    // 2. Tabitha answers in the same chat.
    const r = await askCoetha(w.tabitha, w.biz.id, ANSWER, { chat: BRIEFING_CHAT });
    // Coetha had her own update in the conversation when she read the answer.
    expect(sent[0].messages.some((m) => m.role === "assistant" && textOf(m.content).includes("ZELLE TO J SMITH"))).toBe(true);

    // 3. The supported accounting action happened, through the ledger's normal path.
    const row = await prisma.bankTransaction.findFirstOrThrow({ where: { clientId: w.biz.id, description: "ZELLE TO J SMITH" } });
    expect(row.status).not.toBe("UNREVIEWED");
    const entry = await prisma.journalEntry.findFirstOrThrow({ where: { clientId: w.biz.id }, include: { lines: { include: { account: true } } } });
    expect(entry.lines.find((l) => l.account.code === "7000")).toMatchObject({ debitCents: 35000 });
    // ...the decision is remembered for this business...
    expect(await prisma.coethaMemory.findMany({ where: { clientId: w.biz.id, removedAt: null } })).toEqual([expect.objectContaining({ kind: "DECISION", text: expect.stringContaining("J Smith") })]);
    // ...and she reported back in the chat.
    expect(r.text).toMatch(/posted the \$350\.00 Zelle/);
    expect(await prisma.auditLog.count({ where: { clientId: w.biz.id, action: { in: ["coetha.decisions_prepared", "coetha.auto_posted", "coetha.posted_under_standing_authority", "coetha.decisions_approved"] } } })).toBeGreaterThan(0);

    // 4. The next update doesn't ask again.
    expect((await decisionsNeeded(w.biz.id, now)).map((d) => d.key)).not.toContain("unclear");
  });

  it("a software failure is recorded for IT; Coetha tells Tabitha nothing is needed from her, and nothing changes", async () => {
    const w = await world();
    failure.on = true;
    const r = await askCoetha(w.tabitha, w.biz.id, APPROVE);
    // The failure went back to Coetha as "reported to IT", never as a request to contact IT support.
    const result = textOf(sent[1].messages[sent[1].messages.length - 1].content);
    expect(result).toMatch(/reported to IT/);
    expect(result).not.toMatch(/contact|Peace/i);
    expect(r.text).toMatch(/Nothing is needed from you/);
    const problems = await technicalProblems(w.tabitha);
    expect(problems).toEqual([expect.objectContaining({ area: "Coetha: approve_statements", by: "COETHA", resolvedAt: null })]);
    expect(problems[0].error).toMatch(/Connection reset/);
    // Not one of the decisions in her updates.
    expect((await decisionsNeeded(w.biz.id)).map((d) => d.key)).not.toContain("technical");
    expect(await prisma.auditLog.count({ where: { action: "statements.approved_and_published" } })).toBe(0);
  });
});
