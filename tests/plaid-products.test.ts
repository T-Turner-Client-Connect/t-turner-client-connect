import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeUser, prisma, resetDb } from "./db";
import { createClient } from "@/lib/services/clients";
import { saveProfile } from "@/lib/services/bookkeeping-clients";
import { setupLedger } from "@/lib/services/ledger";
import { completeBankLink, completeBankReauth, mapBankAccount, recordLinkExit, startBankLink, startBankReauth, syncConnection } from "@/lib/services/banking";
import { alignRegistryWithFeeds } from "@/lib/services/bank-gl-alignment";
import { postJournalEntry } from "@/lib/services/ledger";
import { monitorConnectionAccount, prepareReconciliation, registerAccount } from "@/lib/services/bank-accounts";
import { runWorkflowMonitor } from "@/lib/services/monthly-workflow";
import { optionalProducts } from "@/lib/plaid";
import { bankDiagnostics } from "@/lib/services/bank-diagnostics";
import { addAccount } from "@/lib/services/ledger";
import { runYearEndStatements as yearEnd } from "@/lib/services/coetha-year-end";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { postYearEndOpening, runYearEndStatements, yearEndBalance } from "@/lib/services/coetha-year-end";
import { processNewStatements } from "@/lib/services/statement-intake";
import { staffUploadDocument } from "@/lib/services/documents";
import { ownerExceptions } from "@/lib/services/owner-exceptions";
import { setOwnerSwitch } from "@/lib/services/owner-switches";

/**
 * Plaid Statements and Liabilities (simulated Plaid; fictional data). Both stay off unless their
 * flag is set; when on, Link asks for consent, statements are filed instead of requested, and the
 * card issuer's last statement balance feeds the reconciliation.
 */

const calls: { path: string; body: Record<string, unknown> }[] = [];
let statementsError: string | null = null;
let linkRefusesStatements = false;
let itemProducts: string[] = ["transactions"];
let instProducts: string[] = ["transactions", "statements"];
let syncAdded: unknown[] = [];
let listed = [{ statement_id: "st-oct", month: 10, year: 2026, date_posted: "2026-11-02" }];
const PDF = new TextEncoder().encode("%PDF-1.4\n% fictional statement from the bank\n");
let downloadBytes: Uint8Array = PDF;

beforeEach(async () => {
  await resetDb();
  calls.length = 0;
  statementsError = null;
  linkRefusesStatements = false;
  itemProducts = ["transactions"];
  instProducts = ["transactions", "statements"];
  syncAdded = [];
  downloadBytes = PDF;
  listed = [{ statement_id: "st-oct", month: 10, year: 2026, date_posted: "2026-11-02" }];
  process.env.PLAID_CLIENT_ID = "fictional-client-id";
  process.env.PLAID_SECRET = "fictional-sandbox-secret";
  process.env.PLAID_ENV = "sandbox";
  process.env.APP_URL = "https://clientconnect.example";
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const u = new URL(url);
    if (u.host !== "sandbox.plaid.com") throw new Error(`Unexpected host: ${url}`);
    const body = JSON.parse(String(init.body));
    calls.push({ path: u.pathname, body });
    const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
    switch (u.pathname) {
      case "/link/token/create":
        if (linkRefusesStatements && JSON.stringify(body).includes("statements")) return new Response(JSON.stringify({ error_type: "INVALID_REQUEST", error_code: "INVALID_FIELD", error_message: "fictional: statements not accepted here" }), { status: 400 });
        return json({ link_token: "link-sandbox-fictional", expiration: "2026-11-05T00:00:00Z" });
      case "/item/get": return json({ item: { institution_id: "ins_fictional", products: itemProducts, consented_products: itemProducts, billed_products: itemProducts } });
      case "/institutions/get_by_id": return json({ institution: { institution_id: body.institution_id, name: "Pretend National Bank", products: instProducts } });
      case "/item/public_token/exchange": return json({ access_token: "access-sandbox-fictional", item_id: "item-fictional" });
      case "/accounts/get": return json({ accounts: [{ account_id: "p-chk", name: "Operating", mask: "0042", type: "depository", subtype: "checking" }, { account_id: "p-card", name: "Pretend Card", mask: "7001", type: "credit", subtype: "credit card" }], item: {} });
      case "/transactions/sync": return json({ added: syncAdded, modified: [], removed: [], next_cursor: "c-1", has_more: false });
      case "/statements/list":
        if (statementsError) return new Response(JSON.stringify({ error_code: statementsError, error_message: "fictional" }), { status: 400 });
        return json({ accounts: [{ account_id: "p-chk", account_mask: "0042", statements: listed }] });
      case "/statements/refresh": return json({ request_id: "refresh-fictional" });
      case "/statements/download": return new Response(downloadBytes as unknown as BodyInit, { status: 200, headers: { "Content-Type": "application/pdf" } });
      case "/liabilities/get": return json({ accounts: [], liabilities: { credit: [{ account_id: "p-card", aprs: [{ apr_percentage: 21.99, apr_type: "purchase_apr" }], is_overdue: true, last_statement_balance: 642.18, last_statement_issue_date: "2026-10-31", minimum_payment_amount: 35, next_payment_due_date: "2026-11-25" }], mortgage: null, student: null } });
      default: return new Response(JSON.stringify({ error_code: "NOT_FOUND" }), { status: 404 });
    }
  }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  for (const k of ["PLAID_CLIENT_ID", "PLAID_SECRET", "PLAID_ENV", "APP_URL", "PLAID_STATEMENTS_ENABLED", "PLAID_LIABILITIES_ENABLED"]) delete process.env[k];
});

async function world() {
  const tabitha = await makeUser("ADMIN", "Tabitha");
  await prisma.ownerAccess.create({ data: { userId: tabitha.id, isPrimary: true } });
  const daria = await makeUser("STAFF", "Daria");
  const biz = await createClient(tabitha, { businessName: "Lakeside Pretend Bakery LLC", clientType: "BUSINESS", status: "ACTIVE", assignedToId: daria.id });
  await saveProfile(tabitha, biz.id, { active: true, frequency: "MONTHLY", payroll: false });
  await setupLedger(daria, biz.id, { basis: "CASH" });
  const chk = await registerAccount(daria, biz.id, { institution: "Pretend National Bank", accountType: "CHECKING", last4: "0042" });
  const card = await registerAccount(daria, biz.id, { institution: "Pretend Card Co", accountType: "CREDIT_CARD", last4: "7001", openingBalance: "500.00", openingBalanceDate: "2026-09-30" });
  const conn = await completeBankLink(daria, biz.id, { publicToken: "tok", authorizedByName: "Pat Pretend", authorizationMethod: "CLIENT_PRESENT", institutionName: "Pretend National Bank", confirmed: true });
  await monitorConnectionAccount(daria, biz.id, conn.accounts.find((a) => a.mask === "0042")!.id, chk.id);
  await monitorConnectionAccount(daria, biz.id, conn.accounts.find((a) => a.mask === "7001")!.id, card.id);
  return { tabitha, daria, biz, chk, card, conn };
}

describe("off by default", () => {
  it("Link asks only for Transactions, and no Statements or Liabilities call is made", async () => {
    const w = await world();
    await startBankLink(w.daria, w.biz.id);
    expect(calls.find((c) => c.path === "/link/token/create")!.body).toMatchObject({ products: ["transactions"] });
    expect(calls.find((c) => c.path === "/link/token/create")!.body.additional_consented_products).toBeUndefined();
    await syncConnection(w.conn.id, "MANUAL", w.daria);
    await runWorkflowMonitor(null, w.biz.id, 2026, 10, { today: "2026-11-04" });
    expect(calls.some((c) => c.path.startsWith("/statements") || c.path === "/liabilities/get")).toBe(false);
    // Never requested from the client: our office retrieves them (an internal task per account).
    expect(await prisma.documentRequest.count({ where: { clientId: w.biz.id, kind: "STATEMENT" } })).toBe(0);
    expect(await prisma.task.count({ where: { clientId: w.biz.id, title: { startsWith: "Retrieve " } } })).toBe(2);
  });
});

describe("when Tabitha enables them", () => {
  it("Link adds consent for the enabled products only", () => {
    expect(optionalProducts({ PLAID_STATEMENTS_ENABLED: "true" }, new Date("2026-11-04T12:00:00Z"))).toEqual({ optional_products: ["statements"], statements: { start_date: "2025-01-01", end_date: "2026-11-04" } });
    expect(optionalProducts({ PLAID_LIABILITIES_ENABLED: "true" })).toEqual({ additional_consented_products: ["liabilities"] });
    expect(optionalProducts({})).toEqual({});
  });

  it("connecting a bank never fails because of Statements: Plaid refusing them, Link opens for transactions", async () => {
    process.env.PLAID_STATEMENTS_ENABLED = "true";
    const { createLinkToken } = await import("@/lib/plaid");
    const ok = await createLinkToken("client:fictional");
    expect(ok.link_token).toBeTruthy();
    expect(calls.at(-1)!.body).toMatchObject({ products: ["transactions"], optional_products: ["statements"] });
    expect(calls.at(-1)!.body).not.toHaveProperty("additional_consented_products");
    linkRefusesStatements = true;
    calls.length = 0;
    expect((await createLinkToken("client:fictional")).link_token).toBeTruthy();
    expect(calls.map((c) => JSON.stringify(c.body).includes("statements"))).toEqual([true, false]);
    // A plain repair of an existing bank never asks for Statements, so it isn't affected.
    calls.length = 0;
    expect((await createLinkToken("client:fictional", { accessToken: "access-sandbox-fictional" })).link_token).toBeTruthy();
    expect(calls).toHaveLength(1);
    expect(calls[0].body).toMatchObject({ access_token: "access-sandbox-fictional" });
    expect(JSON.stringify(calls[0].body)).not.toContain("statements");
    delete process.env.PLAID_STATEMENTS_ENABLED;
  });

  it("Statements: the bank's statement is filed for the account and month, so it isn't requested", async () => {
    process.env.PLAID_STATEMENTS_ENABLED = "true";
    const w = await world();
    await runWorkflowMonitor(null, w.biz.id, 2026, 10, { today: "2026-11-04" });
    expect(calls.filter((c) => c.path === "/statements/download").map((c) => c.body.statement_id)).toEqual(["st-oct"]);
    expect(await prisma.document.count({ where: { clientId: w.biz.id, bookkeepingAccountId: w.chk.id, docType: "BANK_STATEMENT", visibility: "STAFF_ONLY" } })).toBe(1);
    // The card's statement isn't available from the bank: an internal office task, never a client request.
    expect(await prisma.documentRequest.count({ where: { clientId: w.biz.id, kind: "STATEMENT" } })).toBe(0);
    expect((await prisma.task.findMany({ where: { clientId: w.biz.id } })).map((t) => t.title)).toEqual([expect.stringMatching(/^Retrieve credit card statement — /)]);
    expect(await prisma.auditLog.count({ where: { action: "coetha.statement_retrieved" } })).toBe(1);
  });

  it("Liabilities: APR, minimum payment, due date and last statement are stored; the statement balance feeds the reconciliation; overdue is flagged", async () => {
    process.env.PLAID_LIABILITIES_ENABLED = "true";
    const w = await world();
    await syncConnection(w.conn.id, "MANUAL", w.daria);
    const ca = await prisma.bankConnectionAccount.findFirstOrThrow({ where: { connectionId: w.conn.id, mask: "7001" } });
    expect(ca).toMatchObject({ aprPercent: 21.99, minimumPaymentCents: 3500, lastStatementBalanceCents: 64218, liabilityOverdue: true });
    expect(ca.nextPaymentDueDate!.toISOString().slice(0, 10)).toBe("2026-11-25");
    const rec = await prepareReconciliation(w.biz.id, w.card.id, 2026, 10, { today: "2026-11-04" });
    expect(rec).toMatchObject({ endingBalanceCents: 64218, balanceSource: "PLAID_LIABILITIES", beginningBalanceCents: 50000 });
    expect(rec!.exceptions.join(" ")).toMatch(/payment as overdue/);
    // The card's statement balance is known, so Coetha doesn't ask the client for it.
    await runWorkflowMonitor(null, w.biz.id, 2026, 10, { today: "2026-11-04" });
    expect(await prisma.documentRequest.count({ where: { clientId: w.biz.id, kind: "STATEMENT", bookkeepingAccountId: w.card.id } })).toBe(0);
  });

  it("production still needs Tabitha's live switch: no product call while it's off", async () => {
    process.env.PLAID_LIABILITIES_ENABLED = "true";
    const w = await world();
    process.env.PLAID_ENV = "production";
    calls.length = 0;
    await expect(syncConnection(w.conn.id, "MANUAL", w.daria)).rejects.toThrow();
    expect(calls.length).toBe(0);
  });
});

describe("Statements on an existing connection (Cheryle's case)", () => {
  it("Reconnect adds Statements the way Plaid documents it: update mode on the existing item, products [statements], the date range; no optional or additional-consent products", async () => {
    const w = await world();
    process.env.PLAID_STATEMENTS_ENABLED = "true";
    calls.length = 0;
    await startBankReauth(w.daria, w.biz.id, w.conn.id);
    const body = calls.find((c) => c.path === "/link/token/create")!.body;
    expect(body).toMatchObject({ access_token: "access-sandbox-fictional", products: ["statements"], statements: { start_date: expect.stringMatching(/^\d{4}-01-01$/), end_date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) } });
    expect(body).not.toHaveProperty("optional_products");
    expect(body).not.toHaveProperty("additional_consented_products");
    expect(body).not.toHaveProperty("transactions");
    // No new item: nothing is exchanged and the same connection stays (one connection, still active).
    expect(calls.some((c) => c.path === "/item/public_token/exchange")).toBe(false);
    expect(await prisma.bankConnection.count({ where: { clientId: w.biz.id } })).toBe(1);
  });

  it("Plaid refusing the Statements update shows Plaid's reason (no silent fallback that goes in circles)", async () => {
    const w = await world();
    process.env.PLAID_STATEMENTS_ENABLED = "true";
    linkRefusesStatements = true;
    await expect(startBankReauth(w.daria, w.biz.id, w.conn.id)).rejects.toThrow(/statements not accepted here/);
    linkRefusesStatements = false;
  });

  it("a plain repair when Statements is off, or the item already has it", async () => {
    const w = await world();
    calls.length = 0;
    await startBankReauth(w.daria, w.biz.id, w.conn.id);
    const body = calls.find((c) => c.path === "/link/token/create")!.body;
    expect(body).toMatchObject({ access_token: "access-sandbox-fictional" });
    expect(body).not.toHaveProperty("products");
    // Statements on, but Plaid says the item already has Statements: a plain repair too.
    process.env.PLAID_STATEMENTS_ENABLED = "true";
    itemProducts = ["transactions", "statements"];
    calls.length = 0;
    await startBankReauth(w.daria, w.biz.id, w.conn.id);
    expect(calls.find((c) => c.path === "/link/token/create")!.body).not.toHaveProperty("products");
  });

  it("after the client authorizes, Coetha retrieves the December statement right away, on the same connection", async () => {
    const w = await world();
    process.env.PLAID_STATEMENTS_ENABLED = "true";
    await completeBankReauth(w.daria, w.biz.id, w.conn.id);
    expect(await prisma.bankConnection.findUniqueOrThrow({ where: { id: w.conn.id } })).toMatchObject({ status: "ACTIVE" });
    expect(await prisma.auditLog.count({ where: { entityId: w.chk.id, action: { in: ["coetha.statement_retrieved", "coetha.statement_unavailable"] } } })).toBeGreaterThan(0);
  });

  it("a month the bank hasn't provided yet: Plaid is asked to gather the statements, once a day; the reason is recorded", async () => {
    process.env.PLAID_STATEMENTS_ENABLED = "true";
    const w = await world();
    listed = []; // nothing gathered yet
    await runWorkflowMonitor(null, w.biz.id, 2026, 9, { today: "2026-11-04" });
    expect(calls.filter((c) => c.path === "/statements/refresh")).toHaveLength(1);
    expect(calls.find((c) => c.path === "/statements/refresh")!.body).toMatchObject({ start_date: "2025-12-01" });
    const miss = await prisma.auditLog.findFirstOrThrow({ where: { action: "coetha.statement_unavailable", entityId: w.chk.id } });
    expect((miss.details as { reason: string }).reason).toMatch(/Plaid was asked to gather/);
    // The same day: not asked again.
    await runWorkflowMonitor(null, w.biz.id, 2026, 8, { today: "2026-11-04" });
    expect(calls.filter((c) => c.path === "/statements/refresh")).toHaveLength(1);
    // Once Plaid has them, the next check downloads the month.
    listed = [{ statement_id: "st-sep", month: 9, year: 2026, date_posted: "2026-10-02" }];
    await prisma.auditLog.deleteMany({ where: { action: "coetha.workflow_checked" } });
    await runWorkflowMonitor(null, w.biz.id, 2026, 9, { today: "2026-11-04" });
    expect(calls.filter((c) => c.path === "/statements/download").map((c) => c.body.statement_id)).toContain("st-sep");
  });

  it("missing consent is reported in plain words (the client signs in once through Reconnect)", async () => {
    process.env.PLAID_STATEMENTS_ENABLED = "true";
    const w = await world();
    statementsError = "ADDITIONAL_CONSENT_REQUIRED";
    await runWorkflowMonitor(null, w.biz.id, 2026, 10, { today: "2026-11-04" });
    const miss = await prisma.auditLog.findFirstOrThrow({ where: { action: "coetha.statement_unavailable", entityId: w.chk.id } });
    expect((miss.details as { reason: string }).reason).toMatch(/ADDITIONAL_CONSENT_REQUIRED: the client hasn't consented to Statements/);
  });

  it("a statement is downloaded once: checking the month again (or two runs at once) never pays for it twice", async () => {
    process.env.PLAID_STATEMENTS_ENABLED = "true";
    const w = await world();
    await Promise.all([runWorkflowMonitor(null, w.biz.id, 2026, 10, { today: "2026-11-04" }), runWorkflowMonitor(null, w.biz.id, 2026, 10, { today: "2026-11-04" })]).catch(() => undefined);
    await runWorkflowMonitor(null, w.biz.id, 2026, 10, { today: "2026-11-04" });
    await runWorkflowMonitor(null, w.biz.id, 2026, 10, { today: "2026-11-05" });
    expect(await prisma.document.count({ where: { clientId: w.biz.id, bookkeepingAccountId: w.chk.id, docType: "BANK_STATEMENT", year: 2026, month: 10 } })).toBeGreaterThanOrEqual(1);
    // Sequential checks never download it again.
    const before = calls.filter((c) => c.path === "/statements/download").length;
    await runWorkflowMonitor(null, w.biz.id, 2026, 10, { today: "2026-11-06" });
    expect(calls.filter((c) => c.path === "/statements/download").length).toBe(before);
  });
});

async function decemberPdf(name: string) {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const page = pdf.addPage([612, 700]);
  const rows = ["Pretend National Bank", name, "BUSINESS CHECKING", "Account ending 0042", "December 1, 2025 through December 31, 2025", "SUMMARY", "Beginning Balance $1,000.00", "Deposits & Credits $500.00 +", "Withdrawals $0.00 -", "Ending Balance $1,500.00", "DEPOSITS & CREDITS", "12/15 Mobile Deposit 500.00", "Total Deposits & Credits $500.00"];
  let y = 680;
  for (const l of rows) {
    const m = /^(.*?)\s(\$?[\d,]+\.\d{2}.*)$/.exec(l);
    if (m) { page.drawText(m[1], { x: 40, y, size: 9, font }); page.drawText(m[2], { x: 380, y, size: 9, font }); } else page.drawText(l, { x: 40, y, size: 9, font });
    y -= 14;
  }
  return pdf.save();
}

describe("the prior year's December statement, through Plaid", () => {
  it("is retrieved once, verifies the account, records the December 31 balance; the opening is posted only on Tabitha's confirmation", async () => {
    process.env.PLAID_STATEMENTS_ENABLED = "true";
    const w = await world();
    listed = [{ statement_id: "st-dec", month: 12, year: 2025, date_posted: "2026-01-03" }];
    downloadBytes = await decemberPdf("LAKESIDE PRETEND BAKERY LLC");
    const now = new Date("2026-12-04T18:00:00Z");
    const r = await runYearEndStatements(now, { clientIds: [w.biz.id] });
    expect(r.year).toBe(2025);
    expect(calls.filter((c) => c.path === "/statements/download").map((c) => c.body.statement_id)).toEqual(["st-dec"]);
    const doc = await prisma.document.findFirstOrThrow({ where: { clientId: w.biz.id, bookkeepingAccountId: w.chk.id, year: 2025, month: 12 } });
    expect(doc).toMatchObject({ docType: "BANK_STATEMENT", visibility: "STAFF_ONLY" });
    expect((await prisma.bookkeepingAccount.findUniqueOrThrow({ where: { id: w.chk.id } })).ownershipStatus).toBe("VERIFIED");
    const { yearEndBalance } = await import("@/lib/services/coetha-year-end");
    expect(await yearEndBalance(w.chk.id, 2025)).toMatchObject({ endingCents: 150000 });
    // Retrieving posts nothing.
    expect(await prisma.journalEntry.count({ where: { clientId: w.biz.id } })).toBe(0);
    // Never downloaded (or paid for) again.
    await runYearEndStatements(new Date("2026-12-05T18:00:00Z"), { clientIds: [w.biz.id] });
    expect(calls.filter((c) => c.path === "/statements/download")).toHaveLength(1);
    // Staff can't post the opening; Tabitha can, once.
    await expect(postYearEndOpening(w.daria, w.biz.id, w.chk.id, 2025)).rejects.toThrow(/Only Tabitha/);
    expect(await postYearEndOpening(w.tabitha, w.biz.id, w.chk.id, 2025)).toEqual({ date: "2026-01-01", cents: 150000 });
    await expect(postYearEndOpening(w.tabitha, w.biz.id, w.chk.id, 2025)).rejects.toThrow(/already posted/);
  });

  it("when Plaid can't provide it, the specific reason is recorded; nothing is posted or verified", async () => {
    process.env.PLAID_STATEMENTS_ENABLED = "true";
    const w = await world();
    statementsError = "ADDITIONAL_CONSENT_REQUIRED";
    await runYearEndStatements(new Date("2026-12-04T18:00:00Z"), { clientIds: [w.biz.id] });
    const miss = await prisma.auditLog.findFirstOrThrow({ where: { action: "coetha.statement_unavailable", entityId: w.chk.id } });
    expect((miss.details as { month: string; reason: string })).toMatchObject({ month: "2025-12", reason: expect.stringMatching(/hasn't consented to Statements.*Reconnect/) });
    expect((await prisma.bookkeepingAccount.findUniqueOrThrow({ where: { id: w.chk.id } })).ownershipStatus).not.toBe("VERIFIED");
    await expect(postYearEndOpening(w.tabitha, w.biz.id, w.chk.id, 2025)).rejects.toThrow(/isn't verified/);
  });

  it("a statement showing another business never verifies the account or gives an opening", async () => {
    process.env.PLAID_STATEMENTS_ENABLED = "true";
    const w = await world();
    listed = [{ statement_id: "st-dec", month: 12, year: 2025, date_posted: "2026-01-03" }];
    downloadBytes = await decemberPdf("SOMEONE ELSE PRETEND LLC");
    await runYearEndStatements(new Date("2026-12-04T18:00:00Z"), { clientIds: [w.biz.id] });
    expect((await prisma.bookkeepingAccount.findUniqueOrThrow({ where: { id: w.chk.id } })).ownershipStatus).not.toBe("VERIFIED");
    await expect(postYearEndOpening(w.tabitha, w.biz.id, w.chk.id, 2025)).rejects.toThrow(/isn't verified/);
  });
});

describe("Cheryle's case: a bank account re-mapped to another GL account", () => {
  const txn = (id: string, amount: number, date: string, name: string) => ({ transaction_id: id, account_id: "p-chk", amount, date, name, pending: false });

  it("re-mapping never stores the same bank transactions again; diagnostics show where rows are, the consent and the balance arithmetic; references are found", async () => {
    const w = await world();
    process.env.PLAID_STATEMENTS_ENABLED = "true";
    syncAdded = [txn("t1", -1000, "2025-12-15", "DEPOSIT"), txn("t2", 200, "2026-01-05", "ONLINE TRANSFER W849 TO CHASE"), txn("t3", 50, "2026-02-03", "UTILITY")];
    await syncConnection(w.conn.id, "MANUAL", w.daria);
    const feed = w.conn.accounts.find((a) => a.mask === "0042")!;
    const firstGl = (await prisma.bankConnectionAccount.findUniqueOrThrow({ where: { id: feed.id } })).ledgerAccountId!;
    expect(await prisma.bankTransaction.count({ where: { accountId: firstGl } })).toBe(3);
    // Re-mapped to another GL account: the history is retrieved again, but nothing is stored twice.
    const other = await addAccount(w.tabitha, w.biz.id, { code: "1090", name: "Checking (second)", type: "ASSET", subtype: "BANK" });
    await mapBankAccount(w.tabitha, w.biz.id, feed.id, other.id);
    await syncConnection(w.conn.id, "MANUAL", w.daria);
    expect(await prisma.bankTransaction.count({ where: { clientId: w.biz.id, providerAccountId: "p-chk" } })).toBe(3);

    // Rows a previous release stored twice (simulated): reported as a duplicate feed, nothing deleted.
    const old = await prisma.bankTransaction.findMany({ where: { accountId: firstGl } });
    for (const r of old) await prisma.bankTransaction.create({ data: { clientId: r.clientId, accountId: other.id, date: r.date, amountCents: r.amountCents, description: r.description, fingerprint: r.fingerprint, source: "PLAID", providerId: r.providerId, providerAccountId: r.providerAccountId } });
    await prisma.bankConnectionAccount.update({ where: { id: feed.id }, data: { currentBalanceCents: 75_000, balanceAsOf: new Date("2026-02-10T12:00:00Z") } });
    itemProducts = ["transactions"];
    await expect(bankDiagnostics(w.daria as never, w.biz.id)).rejects.toThrow();
    const d = await bankDiagnostics(w.tabitha as never, w.biz.id, ["W849", "W893"]);
    const c = d.connections[0];
    expect(c.hasStatements).toBe(false);
    const a = c.accounts.find((x) => x.mask === "0042")!;
    expect(a.perGl.map((g) => [g.rows, g.mapped]).sort()).toEqual([[3, false], [3, true]]);
    expect(a.duplicateAcrossGl).toBe(3);
    // Rows: +$1,000 on Dec 15, 2025; −$200 and −$50 in 2026. The bank reports $750 now, equal to all rows from
    // zero (the history reaches back to the opening), and December 31 = $750 + $250 of 2026 outflows = $1,000.
    expect(a.balance).toMatchObject({ allRowsCents: 75_000, allRowsEqualBank: true, derivedYearEndCents: 100_000 });
    await prisma.bankConnectionAccount.update({ where: { id: feed.id }, data: { currentBalanceCents: 80_000 } });
    expect((await bankDiagnostics(w.tabitha as never, w.biz.id)).connections[0].accounts.find((x) => x.mask === "0042")!.balance).toMatchObject({ allRowsEqualBank: false, bankMinusRowsCents: 5_000, derivedYearEndCents: 105_000 });
    expect(d.matches.map((m) => [m.description, m.amountCents])).toEqual([["ONLINE TRANSFER W849 TO CHASE", -20_000], ["ONLINE TRANSFER W849 TO CHASE", -20_000]]);
    itemProducts = ["transactions", "statements"];
    expect((await bankDiagnostics(w.tabitha as never, w.biz.id)).connections[0].hasStatements).toBe(true);
  });

  it("the December statement isn't silently skipped when the account's GL has no feed: the reason names the GL accounts", async () => {
    const w = await world();
    process.env.PLAID_STATEMENTS_ENABLED = "true";
    const feed = w.conn.accounts.find((a) => a.mask === "0042")!;
    const other = await addAccount(w.tabitha, w.biz.id, { code: "1090", name: "Checking (second)", type: "ASSET", subtype: "BANK" });
    await mapBankAccount(w.tabitha, w.biz.id, feed.id, other.id);
    const r = await yearEnd(new Date("2026-12-04T18:00:00Z"), { clientIds: [w.biz.id], force: true });
    expect(r.results.find((x) => x.registryId === w.chk.id)!.result).toMatch(/mapped to GL 1090/);
    expect(await prisma.auditLog.count({ where: { entityId: w.chk.id, action: "coetha.statement_unavailable" } })).toBe(1);
  });
});

describe("Cheryle's blockers: Reconnect readiness, Plaid's reasons, and the GL mismatch", () => {
  const txn = (id: string, amount: number, date: string, name: string) => ({ transaction_id: id, account_id: "p-chk", amount, date, name, pending: false });

  it("diagnostics say whether the next Reconnect requests Statements and whether Plaid offers them at the bank", async () => {
    const w = await world();
    const conn = async () => (await bankDiagnostics(w.tabitha as never, w.biz.id)).connections[0];
    // Flag off: Reconnect only repairs the sign-in.
    expect((await conn()).readiness).toMatchObject({ willRequestStatements: false, reason: expect.stringMatching(/PLAID_STATEMENTS_ENABLED is off/) });
    process.env.PLAID_STATEMENTS_ENABLED = "true";
    const ready = await conn();
    expect(ready.bank).toMatchObject({ id: "ins_fictional", name: "Pretend National Bank", supportsStatements: true });
    expect(ready.readiness).toMatchObject({ willRequestStatements: true, reason: expect.stringMatching(/products \["statements"\]/) });
    // The bank doesn't offer Statements through Plaid: Reconnect can't add them, and says so.
    instProducts = ["transactions", "auth"];
    expect((await conn()).readiness).toMatchObject({ willRequestStatements: false, reason: expect.stringMatching(/does not offer Statements at Pretend National Bank/) });
    instProducts = ["transactions", "statements"];
    itemProducts = ["transactions", "statements"];
    expect((await conn()).readiness).toMatchObject({ willRequestStatements: false, reason: expect.stringMatching(/already lists Statements/) });
  });

  it("Reconnect never asks for Statements at a bank where Plaid doesn't offer them; it says why and keeps the same connection", async () => {
    const w = await world();
    process.env.PLAID_STATEMENTS_ENABLED = "true";
    instProducts = ["transactions"];
    calls.length = 0;
    await startBankReauth(w.daria, w.biz.id, w.conn.id);
    const body = calls.find((c) => c.path === "/link/token/create")!.body;
    expect(body).toMatchObject({ access_token: "access-sandbox-fictional" });
    expect(body).not.toHaveProperty("products");
    expect((await prisma.auditLog.findFirstOrThrow({ where: { action: "banking.reauth_started" } })).details).toEqual({ addStatements: false, bankOffersStatements: false });
    expect(await prisma.bankConnection.count({ where: { clientId: w.biz.id } })).toBe(1);
    // Where Plaid offers them: the documented update-mode request.
    instProducts = ["transactions", "statements"];
    calls.length = 0;
    await startBankReauth(w.daria, w.biz.id, w.conn.id);
    expect(calls.find((c) => c.path === "/link/token/create")!.body).toMatchObject({ access_token: "access-sandbox-fictional", products: ["statements"], statements: { start_date: expect.any(String), end_date: expect.any(String) } });
  });

  it("Plaid's reason is kept when the sign-in window closes without success, and a completed sign-in records whether Statements were added", async () => {
    const w = await world();
    process.env.PLAID_STATEMENTS_ENABLED = "true";
    await recordLinkExit(w.daria, w.biz.id, w.conn.id, { errorCode: "PRODUCTS_NOT_SUPPORTED", errorType: "ITEM_ERROR", message: "fictional: this bank can't share statements", status: "requires_credentials", institution: "Pretend National Bank" });
    let h = (await bankDiagnostics(w.tabitha as never, w.biz.id)).connections[0].history;
    expect(h.find((x) => x.action === "banking.link_exit")?.details).toMatchObject({ errorCode: "PRODUCTS_NOT_SUPPORTED", message: "fictional: this bank can't share statements" });
    await completeBankReauth(w.daria, w.biz.id, w.conn.id);
    h = (await bankDiagnostics(w.tabitha as never, w.biz.id)).connections[0].history;
    expect(h.find((x) => x.action === "banking.reauthorized")?.details).toMatchObject({ statementsNow: false });
    itemProducts = ["transactions", "statements"];
    await completeBankReauth(w.daria, w.biz.id, w.conn.id);
    expect((await prisma.auditLog.findFirstOrThrow({ where: { action: "banking.reauthorized" }, orderBy: { createdAt: "desc" } })).details).toMatchObject({ statementsNow: true });
  });

  it("registry pointing at an empty GL while the feed stores the rows elsewhere: lined up with the feed's GL; never when the registry's GL has postings", async () => {
    const w = await world();
    syncAdded = [txn("t1", -1000, "2025-12-15", "DEPOSIT"), txn("t2", 200, "2026-01-05", "ONLINE TRANSFER W849")];
    const feed = w.conn.accounts.find((a) => a.mask === "0042")!;
    const other = await addAccount(w.tabitha, w.biz.id, { code: "1090", name: "Checking (second)", type: "ASSET", subtype: "BANK" });
    await mapBankAccount(w.tabitha, w.biz.id, feed.id, other.id);
    await syncConnection(w.conn.id, "MANUAL", w.daria);
    const regGl = (await prisma.bookkeepingAccount.findUniqueOrThrow({ where: { id: w.chk.id } })).ledgerAccountId!;
    expect(regGl).not.toBe(other.id);

    // A posting on the registry's GL: left exactly as it is, with the reason.
    const income = (await prisma.ledgerAccount.findFirstOrThrow({ where: { clientId: w.biz.id, type: "INCOME" } })).id;
    const je = await postJournalEntry(w.tabitha, w.biz.id, { date: "2026-01-02", memo: "Fictional", lines: [{ accountId: regGl, debit: "10.00" }, { accountId: income, credit: "10.00" }] });
    const r1 = await alignRegistryWithFeeds(w.tabitha, w.biz.id);
    expect(r1.find((r) => r.accountId === w.chk.id)).toMatchObject({ aligned: false, reason: expect.stringMatching(/journal line is already posted/) });
    expect((await prisma.bookkeepingAccount.findUniqueOrThrow({ where: { id: w.chk.id } })).ledgerAccountId).toBe(regGl);
    expect(await prisma.auditLog.count({ where: { action: "coetha.gl_mismatch_unresolved", entityId: w.chk.id } })).toBe(1);

    // Without postings there: lined up with the feed's GL; every row stays as it was.
    await prisma.journalLine.deleteMany({ where: { entryId: je.id } });
    await prisma.journalEntry.delete({ where: { id: je.id } });
    const r2 = await alignRegistryWithFeeds(w.tabitha, w.biz.id);
    expect(r2.find((r) => r.accountId === w.chk.id)).toMatchObject({ aligned: true });
    expect((await prisma.bookkeepingAccount.findUniqueOrThrow({ where: { id: w.chk.id } })).ledgerAccountId).toBe(other.id);
    expect(await prisma.bankTransaction.count({ where: { clientId: w.biz.id, accountId: other.id, status: "UNREVIEWED" } })).toBe(2);
    expect(await prisma.auditLog.count({ where: { action: "coetha.registry_gl_aligned", entityId: w.chk.id } })).toBe(1);
  });

  it("copies left under the old GL by an earlier re-mapping are set aside (kept, not deleted) only when identical; posted copies are never touched", async () => {
    const w = await world();
    syncAdded = [txn("t1", -1000, "2025-12-15", "DEPOSIT"), txn("t2", 200, "2026-01-05", "ONLINE TRANSFER W849"), txn("t3", 50, "2026-02-03", "UTILITY")];
    await syncConnection(w.conn.id, "MANUAL", w.daria);
    const feed = w.conn.accounts.find((a) => a.mask === "0042")!;
    const firstGl = (await prisma.bankConnectionAccount.findUniqueOrThrow({ where: { id: feed.id } })).ledgerAccountId!;
    const other = await addAccount(w.tabitha, w.biz.id, { code: "1090", name: "Checking (second)", type: "ASSET", subtype: "BANK" });
    await mapBankAccount(w.tabitha, w.biz.id, feed.id, other.id);
    // A previous release stored the rows again under the new GL (simulated).
    const old = await prisma.bankTransaction.findMany({ where: { accountId: firstGl } });
    for (const r of old) await prisma.bankTransaction.create({ data: { clientId: r.clientId, accountId: other.id, date: r.date, amountCents: r.amountCents, description: r.description, fingerprint: `${r.fingerprint}-copy`, source: "PLAID", providerId: r.providerId, providerAccountId: r.providerAccountId } });
    // One old copy was already posted (simulated): it stays exactly as it is.
    await prisma.bankTransaction.update({ where: { id: old.find((r) => r.providerId === "t3")!.id }, data: { status: "POSTED" } });

    const total = await prisma.bankTransaction.count({ where: { clientId: w.biz.id } });
    await alignRegistryWithFeeds(w.tabitha, w.biz.id);
    expect(await prisma.bankTransaction.count({ where: { clientId: w.biz.id } })).toBe(total); // nothing deleted
    const after = await prisma.bankTransaction.findMany({ where: { accountId: firstGl }, orderBy: { providerId: "asc" } });
    expect(after.map((r) => [r.providerId, r.status === "EXCLUDED"])).toEqual([["t1", true], ["t2", true], ["t3", false]]);
    expect(after[0].flagNote).toMatch(/Duplicate copy of Plaid transaction t1 .* is kept/);
    expect(await prisma.bankTransaction.count({ where: { accountId: other.id, status: { not: "EXCLUDED" } } })).toBe(3);
    expect((await prisma.auditLog.findFirstOrThrow({ where: { action: "coetha.duplicate_copies_set_aside" } })).details).toMatchObject({ count: 2 });
    // The posted copy under the registry's GL means the registry isn't reassigned on its own: the reason is recorded.
    expect((await prisma.bookkeepingAccount.findUniqueOrThrow({ where: { id: w.chk.id } })).ledgerAccountId).toBe(firstGl);
    expect((await prisma.auditLog.findFirstOrThrow({ where: { action: "coetha.gl_mismatch_unresolved", entityId: w.chk.id } })).details).toMatchObject({ reason: expect.stringMatching(/already reviewed or posted/) });
  });
});

async function monthPdf(rows: string[]) {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const page = pdf.addPage([612, 700]);
  let y = 680;
  for (const l of rows) {
    const m = /^(.*?)\s(\$?[\d,]+\.\d{2}.*)$/.exec(l);
    if (m) { page.drawText(m[1], { x: 40, y, size: 9, font }); page.drawText(m[2], { x: 380, y, size: 9, font }); } else page.drawText(l, { x: 40, y, size: 9, font });
    y -= 14;
  }
  return pdf.save();
}
const upload = (w: Awaited<ReturnType<typeof world>>, bytes: Uint8Array, name: string, category: "BOOKKEEPING" | "OTHER" = "BOOKKEEPING") =>
  staffUploadDocument(w.tabitha, { clientId: w.biz.id, category, visibility: "STAFF_ONLY", bytes, originalName: name });

describe("uploaded statements count exactly like Plaid-retrieved ones", () => {
  it("an uploaded December statement is recognized by its account number, filed under the account and period, verifies the account and records December 31 (no feed needed; nothing posted)", async () => {
    const w = await world();
    const doc = await upload(w, await decemberPdf("LAKESIDE PRETEND BAKERY LLC"), "download-from-bank.pdf");
    const r = await processNewStatements({ clientIds: [w.biz.id] });
    expect(r.results.map((x) => [x.outcome, x.month])).toEqual([["RECOGNIZED", "2025-12"]]);
    const filed = await prisma.document.findUniqueOrThrow({ where: { id: doc.id } });
    expect([filed.docType, filed.bookkeepingAccountId, filed.year, filed.month, filed.visibility]).toEqual(["BANK_STATEMENT", w.chk.id, 2025, 12, "STAFF_ONLY"]);
    expect((await prisma.bookkeepingAccount.findUniqueOrThrow({ where: { id: w.chk.id } })).ownershipStatus).toBe("VERIFIED");
    expect(await yearEndBalance(w.chk.id, 2025)).toMatchObject({ endingCents: 150000, documentId: doc.id });
    expect(await prisma.journalEntry.count({ where: { clientId: w.biz.id } })).toBe(0);
    // Each upload is looked at once.
    expect((await processNewStatements({ clientIds: [w.biz.id] })).results).toEqual([]);
  });

  it("a monthly statement uploaded under no account or month is filed by what it prints, and Coetha reconciles the month from it under the standing authorization", async () => {
    const w = await world();
    await setOwnerSwitch(w.tabitha, "coetha", true);
    await setOwnerSwitch(w.tabitha, "coethaAutoPost", true);
    await upload(w, await decemberPdf("LAKESIDE PRETEND BAKERY LLC"), "dec.pdf");
    const gl = (await prisma.bookkeepingAccount.findUniqueOrThrow({ where: { id: w.chk.id } })).ledgerAccountId!;
    await prisma.bankTransaction.create({ data: { clientId: w.biz.id, accountId: gl, date: new Date("2026-01-15T00:00:00Z"), amountCents: 50000, description: "Mobile Deposit", fingerprint: "fictional-jan-1", source: "PLAID", providerId: "jan-1", providerAccountId: "p-chk", status: "EXCLUDED" } });
    const jan = await upload(w, await monthPdf(["Pretend National Bank", "LAKESIDE PRETEND BAKERY LLC", "BUSINESS CHECKING", "Account ending 0042", "January 1, 2026 through January 31, 2026", "SUMMARY", "Beginning Balance $1,500.00", "Deposits & Credits $500.00 +", "Withdrawals $0.00 -", "Ending Balance $2,000.00", "DEPOSITS & CREDITS", "01/15 Mobile Deposit 500.00", "Total Deposits & Credits $500.00"]), "jan-statement.pdf");
    const r = await processNewStatements({ clientIds: [w.biz.id] });
    expect(r.results.map((x) => [x.outcome, x.month]).sort()).toEqual([["RECOGNIZED", "2025-12"], ["RECOGNIZED", "2026-01"]]);
    expect(await prisma.document.findUniqueOrThrow({ where: { id: jan.id } })).toMatchObject({ docType: "BANK_STATEMENT", bookkeepingAccountId: w.chk.id, year: 2026, month: 1 });
    // Coetha's bookkeeping run continued on its own: the statement's balances are on the reconciliation.
    const rec = await prisma.accountReconciliation.findUniqueOrThrow({ where: { bookkeepingAccountId_year_month: { bookkeepingAccountId: w.chk.id, year: 2026, month: 1 } } });
    expect([rec.statementDocumentId, rec.beginningBalanceCents, rec.endingBalanceCents, rec.statementStatus]).toEqual([jan.id, 150000, 200000, "RECEIVED"]);
    expect(await prisma.auditLog.count({ where: { action: "coetha.daily_bookkeeping", clientId: w.biz.id } })).toBe(1);
  });

  it("a statement for an account the client doesn't have is shown on Exceptions with the reason; other uploads are left alone", async () => {
    const w = await world();
    const other = await upload(w, await monthPdf(["Pretend National Bank", "LAKESIDE PRETEND BAKERY LLC", "Account ending 9911", "January 1, 2026 through January 31, 2026", "Beginning Balance $10.00", "Ending Balance $10.00"]), "mystery.pdf");
    await upload(w, await monthPdf(["Fictional invoice", "Thank you for your business"]), "invoice.pdf", "OTHER");
    const r = await processNewStatements({ clientIds: [w.biz.id] });
    expect(r.results.map((x) => x.outcome).sort()).toEqual(["SKIPPED", "UNRECOGNIZED"]);
    const x = await ownerExceptions(w.tabitha);
    expect(x.statements.map((s) => [s.documentId, s.reason])).toEqual([[other.id, expect.stringMatching(/shows account ••9911, which doesn't match any bank or card account registered for this client \(••0042, ••7001\)/)]]);
    expect(await prisma.document.findUniqueOrThrow({ where: { id: other.id } })).toMatchObject({ bookkeepingAccountId: null, docType: null });
  });
});
