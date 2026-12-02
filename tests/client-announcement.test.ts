import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeUser, prisma, resetDb } from "./db";
import { createClient } from "@/lib/services/clients";
import { saveProfile } from "@/lib/services/bookkeeping-clients";
import { CLIENT_CONNECT_WELCOME_V1, CURRENT_LETTER, letterText } from "@/lib/client-letters/templates";
import { buildLetterPdf } from "@/lib/client-letters/pdf";

// Email is stubbed: nothing leaves this test. Fictional clients, people and addresses only.
const mail = vi.hoisted(() => ({ sent: [] as { to: string; subject: string; text: string; html?: string }[], failFor: new Set<string>() }));
vi.mock("@/lib/email", async (orig) => {
  const real = await orig<typeof import("@/lib/email")>();
  return {
    ...real,
    sendEmail: vi.fn(async (input: { to: string; subject: string; text: string; html?: string }) => {
      if (mail.failFor.has(input.to)) return { ok: false, reason: "rejected", detail: "The email provider refused the message (fictional)." };
      mail.sent.push(input);
      return { ok: true, providerId: `email_${mail.sent.length}` };
    }),
    sendTransactionalEmail: vi.fn(async () => true),
  };
});

const { letterRecipients, prepareLetterBatch, sendLetterBatch, clientLettersView, statusLabel, SAME_EMAIL_REASON, applyLetterEmailEvent } = await import("@/lib/services/client-letters");
const { setOwnerSwitch } = await import("@/lib/services/owner-switches");

const V = CLIENT_CONNECT_WELCOME_V1.version;

beforeEach(async () => {
  await resetDb();
  mail.sent = [];
  mail.failFor = new Set();
});

async function setup() {
  const tabitha = await makeUser("ADMIN", "Owner");
  await prisma.ownerAccess.create({ data: { userId: tabitha.id, isPrimary: true } });
  const admin = await makeUser("ADMIN", "Second Admin");
  const person = (firstName: string, lastName: string, email?: string, status = "ACTIVE") =>
    createClient(tabitha, { firstName, lastName, clientType: "INDIVIDUAL", status, ...(email ? { email } : {}) } as never);
  // Tax-only individuals, a joint household that shares one address, a bookkeeping business, and edge cases.
  const ana = await person("Ana", "Example", "ana@example.com");
  const ben = await person("Ben", "Sample", "Shared.Home@example.com");
  const bea = await person("Bea", "Sample", "shared.home@example.com"); // same address, different case
  const noMail = await person("Cal", "Nomail");
  const bounce = await person("Dee", "Bounce", "dee@bounce.example");
  const biz = await createClient(tabitha, { businessName: "Oak Example Books LLC", clientType: "BUSINESS", status: "ACTIVE", email: "books@oak.example" } as never);
  await saveProfile(tabitha, biz.id, { active: true, frequency: "MONTHLY", payroll: false });
  // Never on the list: a prospect, an inactive client, an archived client, a merged duplicate.
  const prospect = await person("Pia", "Prospect", "pia@example.com", "PROSPECT");
  const inactive = await person("Ivy", "Inactive", "ivy@example.com", "INACTIVE");
  const archived = await person("Art", "Archived", "art@example.com");
  await prisma.client.update({ where: { id: archived.id }, data: { archivedAt: new Date() } });
  const merged = await person("Ana", "Duplicate", "ana.dup@example.com");
  await prisma.client.update({ where: { id: merged.id }, data: { mergedIntoId: ana.id } });
  return { tabitha, admin, ana, ben, bea, noMail, bounce, biz, prospect, inactive, archived, merged };
}

describe("Season's Greetings & Client Connect announcement: the letter", () => {
  it("has the portal link, the activation steps, the portal contents, the submission change, Plaid as coming soon, and the signature", () => {
    const t = CLIENT_CONNECT_WELCOME_V1;
    expect(CURRENT_LETTER.version).not.toBe(t.version); // the bookkeeping letter stays the default
    const text = letterText(t, { date: "December 2, 2026", businessName: "x", ownerName: "x", ownerFirstName: "x" });
    expect(text).toContain("Dear Valued Client,");
    expect(text).not.toContain("Attn:");
    expect(text).toContain("Season's Greetings");
    expect(text).toContain("https://client.tturnerassociates.com");
    expect(text).toContain("“Already a client? Activate your portal.”");
    expect(text).toContain("Please don't select “Create Client Account”");
    expect(text).toContain("Enter the email address we have on file for you. We'll send a secure activation link to that address.");
    expect(text).toContain("tax years 2022 through 2025");
    expect(text).toContain("Bookkeeping information and banking updates, for our bookkeeping clients.");
    expect(text).toMatch(/upload all tax documents.*audit-related documents.*directly through Client Connect rather than emailing them/);
    expect(text).toContain("Coming soon: secure bank connections.");
    expect(text).toContain("The connection is read-only");
    expect(text.endsWith("Warm regards,\n\nTabitha Turner\nT. Turner & Associates, LLC\nClient Portal: https://client.tturnerassociates.com")).toBe(true);
  });

  it("builds a PDF preview with the fixed greeting", async () => {
    const bytes = await buildLetterPdf(CLIENT_CONNECT_WELCOME_V1, { date: "December 2, 2026", businessName: "x", ownerName: "x", ownerFirstName: "x" }, { letterId: "fictional-a" });
    const { PDFDocument } = await import("pdf-lib");
    const doc = await PDFDocument.load(bytes);
    expect(doc.getPageCount()).toBeGreaterThanOrEqual(1);
    expect(doc.getKeywords()).toContain(V);
  });
});

describe("Season's Greetings & Client Connect announcement: recipients, review and send", () => {
  it("goes to every active client (tax-only and bookkeeping), never prospects, inactive, archived or merged records", async () => {
    const s = await setup();
    const ids = (await letterRecipients("ALL_ACTIVE")).map((r) => r.clientId).sort();
    expect(ids).toEqual([s.ana.id, s.ben.id, s.bea.id, s.noMail.id, s.bounce.id, s.biz.id].sort());
    // The bookkeeping letter's list is unchanged.
    expect((await letterRecipients()).map((r) => r.clientId)).toEqual([s.biz.id]);
  });

  it("preparing sends nothing; one email per address; missing emails and shared-address activation are shown for review", async () => {
    const s = await setup();
    const batch = await prepareLetterBatch(s.tabitha, { version: V });
    expect(mail.sent).toHaveLength(0);
    const rows = await prisma.clientLetter.findMany({ where: { batchId: batch.id } });
    expect(rows).toHaveLength(6);
    const ben = rows.find((r) => r.clientId === s.ben.id)!;
    const bea = rows.find((r) => r.clientId === s.bea.id)!;
    // Ben comes first by name ("Ben Sample" < "Bea"? no: sorted by name, Bea Sample first).
    const [first, second] = [bea, ben].sort((a, b) => a.businessName.localeCompare(b.businessName));
    expect(first.excluded).toBe(false);
    expect(second.excluded).toBe(true);
    expect(second.excludedReason).toBe(`${SAME_EMAIL_REASON} ${first.businessName}: one email covers both`);
    expect(rows.find((r) => r.clientId === s.noMail.id)).toMatchObject({ email: null, excluded: false });
    const v = await clientLettersView(s.tabitha);
    expect(v.draftTemplate?.version).toBe(V);
    expect(v.sharedActivation.has("shared.home@example.com")).toBe(true);
    expect(v.sharedActivation.has("ana@example.com")).toBe(false);
    // Only the owner prepares and sends.
    await expect(prepareLetterBatch(s.admin, { version: V })).rejects.toThrow();
  });

  it("sends once per address with the whole letter in the email; tracks accepted, failed and no-email; files nothing", async () => {
    const s = await setup();
    mail.failFor.add("dee@bounce.example");
    const batch = await prepareLetterBatch(s.tabitha, { version: V });
    await expect(sendLetterBatch(s.tabitha, batch.id, "SEND")).rejects.toThrow(/on hold/); // rollout switch off
    await setOwnerSwitch(s.tabitha, "clientRollout", true);
    const counts = await sendLetterBatch(s.tabitha, batch.id, "SEND");
    expect(counts).toEqual({ SENT: 3, EMAIL_FAILED: 1, NO_EMAIL: 1 });
    expect(mail.sent.map((m) => m.to).sort()).toEqual(["ana@example.com", "books@oak.example", "shared.home@example.com"]);
    const m = mail.sent[0];
    expect(m.subject).toBe(CLIENT_CONNECT_WELCOME_V1.email.subject);
    expect(m.text).toContain("Dear Valued Client,");
    expect(m.text).toContain("“Already a client? Activate your portal.”");
    expect(m.text).toContain("Coming soon: secure bank connections.");
    expect(m.text).toContain("Tabitha Turner\nT. Turner & Associates, LLC");
    expect(m.html).toContain("https://client.tturnerassociates.com");
    // Nothing filed in the Vault or posted to the portal.
    expect(await prisma.document.count()).toBe(0);
    expect(await prisma.message.count()).toBe(0);
    const rows = await prisma.clientLetter.findMany({ where: { batchId: batch.id } });
    expect(rows.find((r) => r.clientId === s.bounce.id)).toMatchObject({ status: "EMAIL_FAILED" });
    expect(rows.find((r) => r.clientId === s.noMail.id)).toMatchObject({ status: "NO_EMAIL" });
    expect(statusLabel("NO_EMAIL", V)).toBe("No email address on file");
    expect(statusLabel("SENT", V)).toBe("Email accepted by email service");
    // A later bounce report is tracked on the letter.
    const sent = rows.find((r) => r.email === "ana@example.com")!;
    expect(await applyLetterEmailEvent("email.bounced", sent.emailProviderId!, "mailbox full (fictional)")).toBe(true);
    expect(await prisma.clientLetter.findUniqueOrThrow({ where: { id: sent.id } })).toMatchObject({ status: "EMAIL_FAILED" });
    // One-time: a new batch leaves out everyone who already got it.
    const again = await prepareLetterBatch(s.tabitha, { version: V });
    expect((await prisma.clientLetter.findMany({ where: { batchId: again.id, excluded: false } })).length).toBe(0);
  });
});
