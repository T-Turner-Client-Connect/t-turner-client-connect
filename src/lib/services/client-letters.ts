import "server-only";
import type { ClientLetter } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { audit } from "@/lib/audit";
import type { Actor } from "@/lib/auth/actor";
import type { PortalActor } from "@/lib/portal/session";
import { requireClientAccess } from "@/lib/portal/access";
import { assertOwner, ownerAudit } from "@/lib/auth/owner";
import { brandedEmailHtml, sendEmail } from "@/lib/email";
import { appUrl } from "@/lib/integrations";
import { normalizeEmail } from "@/lib/normalize";
import { buildLetterPdf } from "@/lib/client-letters/pdf";
import { CLIENT_CONNECT_WELCOME_V1, CURRENT_LETTER, LETTER_TEMPLATES, letterDateText, letterTemplate, officeDay, type LetterFields, type LetterTemplate } from "@/lib/client-letters/templates";
import { ValidationError } from "./clients";
import { BOOKKEEPING_LIST_WHERE } from "./bookkeeping-clients";
import { canSend } from "./comm-prefs";
import { readDocumentBytes, staffUploadDocument } from "./documents";
import { staffSendMessage } from "./messaging";
import { ownerAndBusiness } from "./related-businesses";
import { clientRolloutAuthorized } from "./owner-switches";

/**
 * Owner's Office → Client Letters. Tabitha prepares an approved, versioned letter
 * (src/lib/client-letters/templates.ts) for every client on the Bookkeeping list, reviews and
 * excludes, then sends. For each included client, sending:
 *   (a) emails the owner a short essential account notice with a secure sign-in link (account
 *       email never carries documents, so the PDF is not attached);
 *   (b) posts the letter, with the PDF attached, to the client's portal Message Center when the
 *       client has a portal login;
 *   (c) files the PDF in the client's Document Vault (Other, published, malware-scanned like
 *       every stored document);
 *   (d) records the status (SENT, EMAIL_FAILED, NO_EMAIL; later MAILED_MANUALLY), timestamps,
 *       the template version and the filed document id.
 * Every step is audit-logged. Nothing is ever sent twice automatically: a batch sends once, a
 * client who already received this version is left out of a new batch, and a re-send is an
 * explicit owner action that makes a new row and a new filed copy.
 *
 * Nothing is ever sent automatically at all: no job, schedule or prompt sends a letter. Sending
 * and re-sending are also refused while the owner's "Client rollout authorized" switch is off
 * (the default); preparing, reviewing and previewing still work.
 *
 * Honest status: a letter is never shown as "delivered" because it was generated, filed or
 * accepted by the email service. SENT means filed, posted to the portal when the client has a
 * login, and the email ACCEPTED by the email service. "Delivered", "bounced" and "complaint"
 * come only from the email provider's signed delivery events (Resend webhook); with no events
 * (for example, the webhook secret isn't set yet) the letter stays "email accepted". The client's
 * own login opening it and their optional acknowledgment are recorded separately.
 */

/** What each status actually means (owner-facing). None of them claims the client received it. */
export const LETTER_STATUS = {
  DRAFT: "Ready to send",
  SENDING: "Sending…",
  SENT: "Filed & posted; email accepted by email service",
  EMAIL_FAILED: "Filed; email not sent or bounced",
  NO_EMAIL: "Filed; no email: needs physical delivery",
  MAILED_MANUALLY: "Mailed / handed over (recorded by you)",
  FAILED: "Not sent",
} as const;
export type LetterStatus = keyof typeof LETTER_STATUS;
/** The same statuses for an announcement, which is only an email (nothing filed or posted). */
export const ANNOUNCEMENT_STATUS: Record<LetterStatus, string> = {
  ...LETTER_STATUS,
  SENT: "Email accepted by email service",
  EMAIL_FAILED: "Email not sent or bounced",
  NO_EMAIL: "No email address on file",
};
/** The owner-facing label for a letter's status under its version. */
export function statusLabel(status: string, version?: string | null) {
  const s = (status in LETTER_STATUS ? status : "DRAFT") as LetterStatus;
  return (version && LETTER_TEMPLATES[version]?.emailCarriesLetter ? ANNOUNCEMENT_STATUS : LETTER_STATUS)[s];
}
/** Statuses that mean this version already went out to the client (so a new batch leaves them out). */
const ALREADY_SENT: LetterStatus[] = ["SENT", "EMAIL_FAILED", "NO_EMAIL", "MAILED_MANUALLY"];

export const ROLLOUT_ON_HOLD = "Client letters are on hold until you authorize the client rollout.";
/** Days after which an unopened letter is flagged. */
export const NOT_VIEWED_DAYS = 14;

async function assertRolloutAuthorized() {
  if (!(await clientRolloutAuthorized())) throw new ValidationError(ROLLOUT_ON_HOLD);
}

export const SEND_CONFIRM_WORD = "SEND";

// --- Recipients ---------------------------------------------------------------------------------

export type Recipient = {
  clientId: string;
  businessName: string;
  ownerName: string;
  ownerFirstName: string;
  email: string | null;
  portalUserId: string | null;
  hasPortal: boolean;
  /** No person's name on file: addressed to the business ("Dear Garden Path LLC,"). */
  noOwnerName: boolean;
};

const usable = (e: string | null | undefined) => {
  const n = normalizeEmail(e ?? "");
  return n && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(n) ? n : null;
};
const firstWord = (s: string) => s.trim().split(/\s+/)[0] ?? "";

/**
 * Business name, the owner (the earliest active OWNER portal login, else the primary contact,
 * else the name on the record), the owner's name and first name, and a usable email address.
 */
export async function resolveRecipient(clientId: string): Promise<Recipient> {
  const c = await prisma.client.findUniqueOrThrow({
    where: { id: clientId },
    select: {
      id: true, displayName: true, businessName: true, firstName: true, lastName: true, preferredName: true, email: true, clientType: true,
      contacts: { orderBy: { createdAt: "asc" }, take: 1, select: { name: true, preferredName: true, email: true } },
    },
  });
  const login = await prisma.portalAccess.findFirst({
    where: { clientId, revokedAt: null, role: "OWNER", portalUser: { active: true } },
    orderBy: { createdAt: "asc" },
    select: { portalUser: { select: { id: true, name: true, email: true, contact: { select: { name: true, preferredName: true } } } } },
  });
  const anyLogin = login ?? (await prisma.portalAccess.findFirst({ where: { clientId, revokedAt: null, portalUser: { active: true } }, select: { portalUser: { select: { id: true } } } }));
  const contact = c.contacts[0] ?? null;
  const onRecord = [c.firstName, c.lastName].filter(Boolean).join(" ").trim();
  const names = c.clientType === "INDIVIDUAL" ? null : await ownerAndBusiness(clientId);
  const businessName = (c.businessName || c.displayName).trim();
  const person = (login?.portalUser.contact?.name || login?.portalUser.name || contact?.name || names?.owner || onRecord || "").trim();
  const preferred = login?.portalUser.contact?.preferredName || (login ? null : contact?.preferredName) || (c.clientType === "INDIVIDUAL" ? c.preferredName : null);
  // No person's name on file: the letter is addressed to the business itself (flagged on the page).
  const noPerson = !person || (c.clientType !== "INDIVIDUAL" && person.toLowerCase() === businessName.toLowerCase());
  const ownerName = noPerson ? businessName : person;
  return {
    clientId,
    businessName,
    ownerName,
    ownerFirstName: noPerson ? businessName : (preferred?.trim() || firstWord(ownerName) || ownerName).trim(),
    noOwnerName: noPerson,
    email: usable(login?.portalUser.email) ?? usable(contact?.email) ?? usable(c.email),
    portalUserId: login?.portalUser.id ?? null,
    hasPortal: !!anyLogin,
  };
}

/** Active clients that aren't archived or merged into another record (tax-only and bookkeeping alike). */
export const ALL_ACTIVE_WHERE = { status: "ACTIVE", archivedAt: null, mergedIntoId: null } as const;

/**
 * BOOKKEEPING (the default): every active client on the Bookkeeping list (the same rule as the staff
 * /bookkeeping page). ALL_ACTIVE: every active client.
 */
export async function letterRecipients(audience: "BOOKKEEPING" | "ALL_ACTIVE" = "BOOKKEEPING"): Promise<Recipient[]> {
  const ids =
    audience === "ALL_ACTIVE"
      ? (await prisma.client.findMany({ where: ALL_ACTIVE_WHERE, select: { id: true } })).map((c) => c.id)
      : (await prisma.bookkeepingProfile.findMany({ where: BOOKKEEPING_LIST_WHERE, select: { clientId: true } })).map((p) => p.clientId);
  const out: Recipient[] = [];
  for (const id of ids) out.push(await resolveRecipient(id));
  return out.sort((a, b) => a.businessName.localeCompare(b.businessName));
}

/** Excluded-reason prefix for a client whose email address is already covered by another letter in the batch. */
export const SAME_EMAIL_REASON = "Same email address as";

// --- Prepare and review -------------------------------------------------------------------------

/** "Prepare letters for all bookkeeping clients": a DRAFT batch, one row per client. */
export async function prepareLetterBatch(actor: Actor, opts: { version?: string } = {}) {
  await assertOwner(actor);
  const t = opts.version ? letterTemplate(opts.version) : CURRENT_LETTER;
  if (await prisma.clientLetterBatch.count({ where: { status: { in: ["DRAFT", "SENDING"] } } })) throw new ValidationError("A batch is already prepared. Send it or discard it before preparing another.");
  const audience = t.audience ?? "BOOKKEEPING";
  const recipients = await letterRecipients(audience);
  if (!recipients.length) throw new ValidationError(audience === "ALL_ACTIVE" ? "There are no active clients." : "There are no active clients on the Bookkeeping list.");
  // Clients who already have this version are left out (never a duplicate by accident); Tabitha can include them.
  const already = await prisma.clientLetter.findMany({ where: { templateVersion: t.version, status: { in: ALREADY_SENT }, clientId: { in: recipients.map((r) => r.clientId) } }, select: { clientId: true, sentAt: true }, orderBy: { sentAt: "desc" } });
  const sentTo = new Map<string, Date | null>();
  for (const a of already) if (!sentTo.has(a.clientId)) sentTo.set(a.clientId, a.sentAt);
  const now = new Date();
  // An announcement goes once to each email address: the first client (by name) with an address
  // gets it; every other client with the same address is left out, naming who covers them.
  const coveredBy = new Map<string, string>();
  const firstFor = new Map<string, string>();
  if (t.emailCarriesLetter) {
    // Addresses this version already went to (in any earlier batch) are covered too.
    const earlier = await prisma.clientLetter.findMany({ where: { templateVersion: t.version, status: { in: ALREADY_SENT }, email: { not: null } }, select: { email: true, businessName: true } });
    for (const e of earlier) if (e.email && !firstFor.has(e.email)) firstFor.set(e.email, `${e.businessName} (already sent)`);
    for (const r of recipients) {
      if (!r.email || sentTo.has(r.clientId)) continue;
      const first = firstFor.get(r.email);
      if (first) coveredBy.set(r.clientId, first);
      else firstFor.set(r.email, r.businessName);
    }
  }
  const batch = await prisma.$transaction(async (tx) => {
    const b = await tx.clientLetterBatch.create({ data: { templateVersion: t.version, preparedById: actor.id } });
    await tx.clientLetter.createMany({
      data: recipients.map((r) => {
        const prior = sentTo.has(r.clientId);
        const shared = coveredBy.get(r.clientId);
        const reason = prior ? `Already sent${sentTo.get(r.clientId) ? ` ${letterDateText(officeDay(sentTo.get(r.clientId)!))}` : ""}` : shared ? `${SAME_EMAIL_REASON} ${shared}: one email covers both` : null;
        return {
          batchId: b.id, clientId: r.clientId, templateVersion: t.version, businessName: r.businessName, ownerName: r.ownerName, ownerFirstName: r.ownerFirstName,
          email: r.email, portalUserId: r.portalUserId,
          excluded: !!reason, excludedReason: reason, excludedAt: reason ? now : null, excludedById: reason ? actor.id : null,
        };
      }),
    });
    return b;
  });
  await ownerAudit(actor.id, "client_letters.prepared", "ClientLetterBatch", batch.id, { version: t.version, audience, letters: recipients.length, noEmail: recipients.filter((r) => !r.email).length, alreadySent: sentTo.size, sameEmail: coveredBy.size });
  return batch;
}

async function draftLetter(letterId: string) {
  const l = await prisma.clientLetter.findUnique({ where: { id: letterId }, include: { batch: { select: { status: true } } } });
  if (!l) throw new ValidationError("Letter not found.");
  if (l.batch.status !== "DRAFT" || l.status !== "DRAFT") throw new ValidationError("This letter has already been sent; it can't be changed.");
  return l;
}

/** Exclude (or include again) one client before sending. */
export async function setLetterExcluded(actor: Actor, letterId: string, excluded: boolean, reason?: string) {
  await assertOwner(actor);
  const l = await draftLetter(letterId);
  await prisma.clientLetter.update({
    where: { id: l.id },
    data: excluded ? { excluded: true, excludedReason: reason?.trim().slice(0, 200) || "Excluded by the owner", excludedAt: new Date(), excludedById: actor.id } : { excluded: false, excludedReason: null, excludedAt: null, excludedById: null },
  });
  await ownerAudit(actor.id, excluded ? "client_letters.excluded" : "client_letters.included", "ClientLetter", l.id, { batchId: l.batchId, clientId: l.clientId });
}

/** Throws away a prepared batch that hasn't been sent (nothing was sent from it). */
export async function discardLetterBatch(actor: Actor, batchId: string) {
  await assertOwner(actor);
  await prisma.$transaction(async (tx) => {
    const b = await tx.clientLetterBatch.findUnique({ where: { id: batchId } });
    if (!b || b.status !== "DRAFT") throw new ValidationError("Only a prepared batch that hasn't been sent can be discarded.");
    await tx.clientLetter.deleteMany({ where: { batchId, status: "DRAFT" } });
    await tx.clientLetterBatch.delete({ where: { id: batchId } });
  });
  await ownerAudit(actor.id, "client_letters.discarded", "ClientLetterBatch", batchId);
}

// --- The letter itself --------------------------------------------------------------------------

const fieldsOf = (l: Pick<ClientLetter, "businessName" | "ownerName" | "ownerFirstName" | "letterDate">, day = officeDay()): LetterFields => ({
  date: letterDateText(l.letterDate ?? day),
  businessName: l.businessName,
  ownerName: l.ownerName,
  ownerFirstName: l.ownerFirstName,
});

export function letterFileName(l: Pick<ClientLetter, "businessName" | "templateVersion">) {
  const what = letterTemplate(l.templateVersion).emailCarriesLetter ? "Client Connect welcome" : "Bookkeeping portal and Coetha";
  return `Client letter - ${what} - ${l.businessName}`.replace(/[^\w.\- ()]/g, "_").slice(0, 140) + ".pdf";
}

/** The PDF for the owner's Preview: the filed copy once sent, else the letter as it will go out today. */
export async function letterPdf(actor: Actor, letterId: string): Promise<{ bytes: Uint8Array; name: string } | null> {
  await assertOwner(actor);
  const l = await prisma.clientLetter.findUnique({ where: { id: letterId } });
  if (!l) return null;
  if (l.documentId) {
    const doc = await prisma.document.findFirst({ where: { id: l.documentId, deletedAt: null }, include: { file: true } });
    const bytes = doc ? await readDocumentBytes(doc.file) : null;
    if (bytes) return { bytes, name: letterFileName(l) };
  }
  return { bytes: await buildLetterPdf(letterTemplate(l.templateVersion), fieldsOf(l), { letterId: l.id }), name: letterFileName(l) };
}

// --- Sending ------------------------------------------------------------------------------------

/** An announcement's email: the whole letter, with a button to the portal. */
export function announcementEmail(t: LetterTemplate) {
  const paragraphs: string[] = [t.salutation ?? "Dear Valued Client,"];
  for (const b of t.blocks) {
    if ("bullets" in b) paragraphs.push(b.lead, ...b.bullets.map((x) => `\u2022 ${x}`));
    else paragraphs.push(b.lead ? `${b.lead} ${b.text}` : b.text);
  }
  paragraphs.push(t.closing, [t.signature, ...(t.signatureLines ?? [])].join("\n"));
  const url = PORTAL_URL;
  return {
    subject: t.email.subject,
    text: `${paragraphs.join("\n\n")}\n`,
    html: brandedEmailHtml({ heading: t.email.heading, paragraphs, button: { label: "Go to Client Connect", url } }),
  };
}

/** The portal address printed in announcements (the official address, whatever host the app runs on). */
export const PORTAL_URL = "https://client.tturnerassociates.com";

function emailBody(l: Pick<ClientLetter, "ownerFirstName" | "templateVersion">, hasPortal: boolean) {
  const t = letterTemplate(l.templateVersion);
  if (t.emailCarriesLetter) return announcementEmail(t);
  const where = hasPortal ? "It's in your client portal, in your Message Center and your Documents." : "It's saved in your client portal's Documents. If you haven't set up your portal account yet, use “Already a client? Activate your portal” on the sign-in page, or call us and we'll help.";
  const paragraphs = [
    `Dear ${l.ownerFirstName},`,
    "We've sent you a letter about your bookkeeping and TTurner Client Connect, your secure client portal.",
    where,
    "If you have any questions, please call us at 205-639-1000 or email info@tturnerassociates.com.",
  ];
  const url = `${appUrl()}/client`;
  return {
    subject: t.email.subject,
    text: `${paragraphs.join("\n\n")}\n\nSign in securely to read it: ${url}\n\nThe T. Turner & Associates Team`,
    html: brandedEmailHtml({ heading: t.email.heading, paragraphs, button: { label: "Sign in to read the letter", url }, note: "For your privacy we never attach documents to email. Sign in to read the letter securely." }),
  };
}

/**
 * Delivers one letter: file → portal message → email → status. The row is claimed first, so a
 * double click or a retried request never sends it twice.
 */
async function deliver(actor: Actor, letterId: string, now = new Date()): Promise<LetterStatus> {
  const claimed = await prisma.clientLetter.updateMany({ where: { id: letterId, status: "DRAFT", excluded: false }, data: { status: "SENDING" } });
  if (!claimed.count) throw new ValidationError("This letter isn't waiting to be sent.");
  const l = await prisma.clientLetter.findUniqueOrThrow({ where: { id: letterId } });
  const t = letterTemplate(l.templateVersion);
  const day = officeDay(now);
  // Recipient details as of today (an email added since the batch was prepared is used).
  const r = await resolveRecipient(l.clientId);
  let documentId: string | null = null;
  let messageId: string | null = null;
  let filedAt: Date | null = null;
  let portalPostedAt: Date | null = null;
  // An announcement is the email itself: nothing is filed or posted.
  if (!t.emailCarriesLetter) try {
    const bytes = await buildLetterPdf(t, fieldsOf({ ...l, letterDate: day }, day), { letterId: l.id });
    const doc = await staffUploadDocument(actor, {
      clientId: l.clientId, category: "OTHER", title: t.documentTitle, year: day.getUTCFullYear(), month: day.getUTCMonth() + 1,
      visibility: "PUBLISHED", bytes, originalName: letterFileName(l), notify: false,
    });
    documentId = doc.id;
    filedAt = new Date();
    await audit(prisma, { actorId: actor.id, action: "client_letter.filed", entityType: "ClientLetter", entityId: l.id, clientId: l.clientId, details: { documentId, version: t.version } });
    if (r.hasPortal) {
      const m = await staffSendMessage(actor, {
        clientId: l.clientId, channel: "PORTAL", subject: t.reLine.replace(/^Re:\s*/, ""), attachmentIds: [doc.id], idempotencyKey: `client-letter:${l.id}:portal`,
        body: `Dear ${l.ownerFirstName},\n\nPlease see the attached letter about your bookkeeping and your client portal. A copy is also saved in your Documents.\n\nThe T. Turner & Associates Team`,
      });
      messageId = m.id;
      portalPostedAt = new Date();
      await audit(prisma, { actorId: actor.id, action: "client_letter.portal_posted", entityType: "ClientLetter", entityId: l.id, clientId: l.clientId, details: { messageId } });
    }
  } catch (err) {
    const detail = err instanceof ValidationError ? err.message : "Unexpected error";
    await prisma.clientLetter.update({ where: { id: l.id }, data: { status: "FAILED", letterDate: day, sentAt: now, sentById: actor.id, documentId, messageId, filedAt, portalPostedAt, emailError: `Not sent: ${detail}`.slice(0, 300) } });
    await audit(prisma, { actorId: actor.id, action: "client_letter.failed", entityType: "ClientLetter", entityId: l.id, clientId: l.clientId, details: { detail: detail.slice(0, 200), documentId } });
    return "FAILED";
  }
  return sendLetterEmail(actor, l, r, t, day, now, { documentId, messageId, filedAt, portalPostedAt });
}

async function sendLetterEmail(
  actor: Actor,
  l: ClientLetter,
  r: Recipient,
  t: LetterTemplate,
  day: Date,
  now: Date,
  done: { documentId: string | null; messageId: string | null; filedAt: Date | null; portalPostedAt: Date | null },
): Promise<LetterStatus> {
  const { documentId, messageId, filedAt, portalPostedAt } = done;
  let status: LetterStatus;
  let emailError: string | null = null;
  let emailProviderId: string | null = null;
  let emailedAt: Date | null = null;
  const email = r.email ?? l.email;
  if (!email) {
    status = "NO_EMAIL";
  } else {
    // An essential account notice: honors bounces, complaints and do-not-contact, never marketing opt-outs.
    const allowed = await canSend({ channel: "EMAIL", address: email, category: "ESSENTIAL" });
    if (!allowed.ok) {
      status = "EMAIL_FAILED";
      emailError = `Not emailed: ${allowed.reason}`;
    } else {
      const e = emailBody(l, r.hasPortal);
      const res = await sendEmail({ to: email, subject: e.subject, text: e.text, html: e.html, idempotencyKey: `client-letter:${l.id}`, tags: { category: "client_letter", version: t.version.replace(/[^\w-]/g, "_") } });
      if (res.ok) {
        status = "SENT";
        emailProviderId = res.providerId;
        emailedAt = new Date();
      } else {
        status = "EMAIL_FAILED";
        emailError = res.detail.slice(0, 300);
      }
    }
  }
  await prisma.clientLetter.update({ where: { id: l.id }, data: { status, letterDate: day, sentAt: now, sentById: actor.id, email, emailedAt, emailProviderId, emailError, documentId, messageId, filedAt, portalPostedAt, ...(status === "NO_EMAIL" || status === "EMAIL_FAILED" ? { followUpFlaggedAt: new Date(), followUpReason: status === "NO_EMAIL" ? "No email on file: needs physical delivery" : "Email not sent" } : {}) } });
  await audit(prisma, { actorId: actor.id, action: "client_letter.sent", entityType: "ClientLetter", entityId: l.id, clientId: l.clientId, details: { status, version: t.version, documentId, messageId, emailed: !!emailedAt, emailError } });
  return status;
}

/** Owner only, with the typed confirmation: sends every included letter in a prepared batch once. */
export async function sendLetterBatch(actor: Actor, batchId: string, confirm: string, now = new Date()) {
  await assertOwner(actor);
  if (confirm.trim().toUpperCase() !== SEND_CONFIRM_WORD) throw new ValidationError(`Type ${SEND_CONFIRM_WORD} to confirm.`);
  await assertRolloutAuthorized();
  const claimed = await prisma.clientLetterBatch.updateMany({ where: { id: batchId, status: "DRAFT" }, data: { status: "SENDING" } });
  if (!claimed.count) throw new ValidationError("This batch was already sent.");
  const letters = await prisma.clientLetter.findMany({ where: { batchId, status: "DRAFT", excluded: false }, orderBy: { businessName: "asc" }, select: { id: true } });
  await ownerAudit(actor.id, "client_letters.send_started", "ClientLetterBatch", batchId, { letters: letters.length });
  const counts: Record<string, number> = {};
  for (const l of letters) {
    const s = await deliver(actor, l.id, now);
    counts[s] = (counts[s] ?? 0) + 1;
  }
  await prisma.clientLetterBatch.update({ where: { id: batchId }, data: { status: "SENT", sentAt: now, sentById: actor.id } });
  await ownerAudit(actor.id, "client_letters.sent", "ClientLetterBatch", batchId, counts);
  return counts;
}

/** Re-send to one client: owner only, explicit. A new row and a new filed copy; the old row stays. */
export async function resendLetter(actor: Actor, letterId: string, confirm: string, now = new Date()) {
  await assertOwner(actor);
  if (confirm.trim().toUpperCase() !== SEND_CONFIRM_WORD) throw new ValidationError(`Type ${SEND_CONFIRM_WORD} to confirm.`);
  await assertRolloutAuthorized();
  const prior = await prisma.clientLetter.findUnique({ where: { id: letterId }, include: { batch: { select: { status: true } } } });
  if (!prior) throw new ValidationError("Letter not found.");
  if (prior.batch.status !== "SENT" || prior.status === "DRAFT" || prior.status === "SENDING") throw new ValidationError("Only a letter from a sent batch can be sent again.");
  const r = await resolveRecipient(prior.clientId);
  const row = await prisma.clientLetter.create({
    data: { batchId: prior.batchId, clientId: prior.clientId, templateVersion: prior.templateVersion, businessName: r.businessName, ownerName: r.ownerName, ownerFirstName: r.ownerFirstName, email: r.email, portalUserId: r.portalUserId, resendOfId: prior.id },
  });
  await ownerAudit(actor.id, "client_letters.resend", "ClientLetter", row.id, { resendOf: prior.id, clientId: prior.clientId });
  // The re-send is the follow-up for the earlier letter.
  await prisma.clientLetter.updateMany({ where: { id: prior.id, followUpFlaggedAt: { not: null }, followUpClearedAt: null }, data: { followUpClearedAt: new Date() } });
  const status = await deliver(actor, row.id, now);
  return { letterId: row.id, status };
}

/** A NO_EMAIL (or failed-email) letter Tabitha mailed or handed over herself. */
export async function markLetterMailed(actor: Actor, letterId: string, on: string) {
  await assertOwner(actor);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(on ?? "");
  const day = m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))) : null;
  if (!day || Number.isNaN(day.getTime())) throw new ValidationError("Enter the date it was mailed or handed over.");
  const r = await prisma.clientLetter.updateMany({ where: { id: letterId, status: { in: ["NO_EMAIL", "EMAIL_FAILED"] } }, data: { status: "MAILED_MANUALLY", mailedOn: day, mailedById: actor.id, mailedRecordedAt: new Date(), followUpClearedAt: new Date() } });
  if (!r.count) throw new ValidationError("Only a letter that wasn't emailed can be marked as mailed or handed over.");
  const l = await prisma.clientLetter.findUniqueOrThrow({ where: { id: letterId }, select: { clientId: true } });
  await audit(prisma, { actorId: actor.id, action: "client_letter.mailed", entityType: "ClientLetter", entityId: letterId, clientId: l.clientId, details: { on } });
}

// --- Email provider events (Resend webhook) ----------------------------------------------------

/**
 * Applies one signed Resend delivery event to the letter whose email it is. Returns false when no
 * letter matches (so the webhook can try other kinds of email). "Delivered" means the recipient's
 * mail server accepted it; a bounce or spam complaint flags the letter for the owner's follow-up,
 * and a bounce (or provider failure) also moves it to EMAIL_FAILED so it can be mailed by hand.
 * Repeated or out-of-order events never undo a bounce or move a letter backwards.
 */
export async function applyLetterEmailEvent(type: string, providerId: string, reason?: string | null, now = new Date()): Promise<boolean> {
  const l = await prisma.clientLetter.findFirst({ where: { emailProviderId: providerId } });
  if (!l) return false;
  const why = reason?.trim().slice(0, 200) || null;
  if (type === "email.delivered") {
    const r = await prisma.clientLetter.updateMany({ where: { id: l.id, emailDeliveredAt: null, emailBouncedAt: null }, data: { emailDeliveredAt: now } });
    if (r.count) await audit(prisma, { actorId: null, action: "client_letter.email_delivered", entityType: "ClientLetter", entityId: l.id, clientId: l.clientId });
  } else if (type === "email.bounced" || type === "email.failed") {
    const detail = type === "email.bounced" ? "Email bounced" : "The email service couldn't deliver the email";
    const r = await prisma.clientLetter.updateMany({
      where: { id: l.id, emailBouncedAt: null },
      data: { emailBouncedAt: now, emailBounceReason: why, followUpFlaggedAt: now, followUpReason: `${detail}${why ? ` (${why})` : ""}`.slice(0, 300), followUpClearedAt: null },
    });
    // Accepted is not delivered: a bounced letter is no longer "email accepted"; it can now be mailed by hand.
    await prisma.clientLetter.updateMany({ where: { id: l.id, status: "SENT" }, data: { status: "EMAIL_FAILED", emailError: `${detail}${why ? `: ${why}` : ""}`.slice(0, 300) } });
    if (r.count) await audit(prisma, { actorId: null, action: "client_letter.email_bounced", entityType: "ClientLetter", entityId: l.id, clientId: l.clientId, details: { type, reason: why } });
  } else if (type === "email.complained") {
    const r = await prisma.clientLetter.updateMany({
      where: { id: l.id, emailComplainedAt: null },
      data: { emailComplainedAt: now, followUpFlaggedAt: now, followUpReason: "The recipient marked the email as spam", followUpClearedAt: null },
    });
    if (r.count) await audit(prisma, { actorId: null, action: "client_letter.email_complained", entityType: "ClientLetter", entityId: l.id, clientId: l.clientId });
  }
  return true;
}

// --- The client's own login: first view and optional acknowledgment ---------------------------

/** Letters still waiting for a client (sent or filed, not in a draft or failed state). */
const CLIENT_VISIBLE: LetterStatus[] = ["SENT", "EMAIL_FAILED", "NO_EMAIL", "MAILED_MANUALLY"];

/**
 * Records the first time the client's OWN portal login opened a letter (its Message Center thread
 * or its filed PDF). Called only from the client portal (portal session) and the document route
 * when a portal login (not staff) opened the file. Staff "View as Client" never reaches here.
 */
export async function recordLetterViewed(portalUserId: string, clientId: string, ref: { messageIds?: string[]; documentId?: string }, now = new Date()) {
  const or = [
    ...(ref.messageIds?.length ? [{ messageId: { in: ref.messageIds } }] : []),
    ...(ref.documentId ? [{ documentId: ref.documentId }] : []),
  ];
  if (!or.length) return 0;
  const letters = await prisma.clientLetter.findMany({ where: { clientId, firstViewedAt: null, status: { in: CLIENT_VISIBLE }, OR: or }, select: { id: true, messageId: true } });
  let n = 0;
  for (const l of letters) {
    const via = ref.messageIds?.includes(l.messageId ?? "") ? "MESSAGE" : "DOCUMENT";
    const r = await prisma.clientLetter.updateMany({ where: { id: l.id, firstViewedAt: null }, data: { firstViewedAt: now, firstViewedByPortalUserId: portalUserId, firstViewedVia: via } });
    if (r.count) {
      n++;
      await audit(prisma, { actorId: null, action: "client_letter.first_viewed", entityType: "ClientLetter", entityId: l.id, clientId, details: { portalUserId, via } });
    }
  }
  return n;
}

/** Letters carried by these portal messages, for the client's own Message Center (no staff details). */
export async function portalLettersForMessages(user: PortalActor, clientId: string, messageIds: string[]) {
  await requireClientAccess(user.id, clientId, "message");
  if (!messageIds.length) return [];
  return prisma.clientLetter.findMany({
    where: { clientId, messageId: { in: messageIds }, status: { in: CLIENT_VISIBLE } },
    select: { id: true, messageId: true, acknowledgedAt: true },
  });
}

/**
 * "I have read this notice" (optional; nothing depends on it). The client's own login only, for a
 * letter to an account they can open. Idempotent: the first acknowledgment is kept.
 */
export async function acknowledgeClientLetter(user: PortalActor, letterId: string, now = new Date()) {
  const l = await prisma.clientLetter.findUnique({ where: { id: letterId }, select: { id: true, clientId: true, status: true, messageId: true, acknowledgedAt: true } });
  if (!l || !CLIENT_VISIBLE.includes(l.status as LetterStatus) || !l.messageId) throw new ValidationError("Letter not found.");
  await requireClientAccess(user.id, l.clientId, "message");
  const r = await prisma.clientLetter.updateMany({ where: { id: l.id, acknowledgedAt: null }, data: { acknowledgedAt: now, acknowledgedByPortalUserId: user.id } });
  if (!r.count) return { already: true };
  await audit(prisma, { actorId: null, action: "client_letter.acknowledged", entityType: "ClientLetter", entityId: l.id, clientId: l.clientId, details: { portalUserId: user.id } });
  return { already: false };
}

// --- What happened, for the owner ---------------------------------------------------------------

export type LetterFlag = "NEEDS_PHYSICAL_DELIVERY" | "EMAIL_BOUNCED" | "EMAIL_COMPLAINT" | "EMAIL_NOT_SENT" | "NOT_VIEWED";
export const FLAG_LABEL: Record<LetterFlag, string> = {
  NEEDS_PHYSICAL_DELIVERY: "Needs physical delivery",
  EMAIL_BOUNCED: "Email bounced",
  EMAIL_COMPLAINT: "Marked as spam",
  EMAIL_NOT_SENT: "Email not sent",
  NOT_VIEWED: `Not viewed after ${NOT_VIEWED_DAYS} days`,
};

type FactsInput = Pick<ClientLetter, "status" | "excluded" | "sentAt" | "documentId" | "messageId" | "filedAt" | "portalPostedAt" | "emailedAt" | "emailDeliveredAt" | "emailBouncedAt" | "emailComplainedAt" | "followUpFlaggedAt" | "followUpClearedAt" | "firstViewedAt" | "acknowledgedAt" | "mailedOn"> & Partial<Pick<ClientLetter, "templateVersion">>;

/** Each step with its date (null = hasn't happened / not reported), the email state, and the flags. */
export function letterFacts(l: FactsInput, opts: { now?: Date; superseded?: boolean } = {}) {
  const now = opts.now ?? new Date();
  const filedAt = l.filedAt ?? (l.documentId ? l.sentAt : null);
  const portalPostedAt = l.portalPostedAt ?? (l.messageId ? l.sentAt : null);
  const email: "NONE" | "NOT_SENT" | "ACCEPTED" | "DELIVERED" | "BOUNCED" =
    l.emailBouncedAt ? "BOUNCED" : l.emailDeliveredAt ? "DELIVERED" : l.emailedAt ? "ACCEPTED" : l.status === "NO_EMAIL" ? "NONE" : l.status === "EMAIL_FAILED" ? "NOT_SENT" : "NONE";
  const flags: LetterFlag[] = [];
  const live = !l.excluded && !opts.superseded && CLIENT_VISIBLE.includes(l.status as LetterStatus);
  const open = !!l.followUpFlaggedAt && !l.followUpClearedAt;
  if (live && l.status !== "MAILED_MANUALLY") {
    if (l.status === "NO_EMAIL") flags.push("NEEDS_PHYSICAL_DELIVERY");
    if (l.emailBouncedAt) flags.push("EMAIL_BOUNCED");
    else if (l.status === "EMAIL_FAILED") flags.push("EMAIL_NOT_SENT");
    if (l.emailComplainedAt && open) flags.push("EMAIL_COMPLAINT");
  }
  // An announcement is the email itself (no portal copy to open), so "not opened" doesn't apply.
  const announcement = !!(l.templateVersion && LETTER_TEMPLATES[l.templateVersion]?.emailCarriesLetter);
  if (live && !announcement && l.sentAt && !l.firstViewedAt && !l.acknowledgedAt && l.status !== "MAILED_MANUALLY" && now.getTime() - l.sentAt.getTime() > NOT_VIEWED_DAYS * 86_400_000) flags.push("NOT_VIEWED");
  return { filedAt, portalPostedAt, email, emailAcceptedAt: l.emailedAt, emailDeliveredAt: l.emailDeliveredAt, emailBouncedAt: l.emailBouncedAt, emailComplainedAt: l.emailComplainedAt, firstViewedAt: l.firstViewedAt, acknowledgedAt: l.acknowledgedAt, mailedOn: l.mailedOn, flags };
}

// --- Page data ----------------------------------------------------------------------------------

export async function clientLettersView(actor: Actor, opts: { clientId?: string | null } = {}) {
  await assertOwner(actor);
  const batches = await prisma.clientLetterBatch.findMany({
    orderBy: { createdAt: "desc" },
    take: 20,
    include: { letters: { orderBy: [{ businessName: "asc" }, { createdAt: "asc" }], include: { client: { select: { id: true, displayName: true } } } } },
  });
  const hasPortal = new Set(
    (await prisma.portalAccess.findMany({ where: { revokedAt: null, portalUser: { active: true }, clientId: { in: [...new Set(batches.flatMap((b) => b.letters.map((l) => l.clientId)))] } }, select: { clientId: true } })).map((a) => a.clientId),
  );
  const people = await prisma.user.findMany({ where: { id: { in: [...new Set(batches.flatMap((b) => [b.preparedById, b.sentById]).filter((x): x is string => !!x))] } }, select: { id: true, name: true } });
  const nameOf = new Map(people.map((p) => [p.id, p.name]));
  const clientRecord = opts.clientId
    ? await prisma.clientLetter.findMany({ where: { clientId: opts.clientId }, orderBy: { createdAt: "desc" }, include: { client: { select: { displayName: true } } } })
    : null;
  // A letter re-sent later is superseded by the newer row (its flags move to the new one).
  const resentIds = new Set(batches.flatMap((b) => b.letters.map((l) => l.resendOfId)).filter((x): x is string => !!x));
  const now = new Date();
  const flagged = batches
    .filter((b) => b.status === "SENT")
    .flatMap((b) => b.letters.map((l) => ({ l, facts: letterFacts(l, { now, superseded: resentIds.has(l.id) }) })))
    .filter((x) => x.facts.flags.length);
  const draft = batches.find((b) => b.status === "DRAFT" || b.status === "SENDING") ?? null;
  // Addresses on more than one client record: "Already a client? Activate your portal" can't tell
  // those records apart, so the request goes to the office's review instead of emailing a link.
  const { selfServiceAvailable } = await import("./client-signup");
  const sharedActivation = new Set<string>();
  if (draft) {
    const emails = [...new Set(draft.letters.map((l) => l.email).filter((e): e is string => !!e))];
    const [onClients, onContacts] = await Promise.all([
      prisma.client.findMany({ where: { emailNormalized: { in: emails }, archivedAt: null }, select: { id: true, emailNormalized: true } }),
      prisma.contact.findMany({ where: { emailNormalized: { in: emails }, client: { archivedAt: null } }, select: { clientId: true, emailNormalized: true } }),
    ]);
    const records = new Map<string, Set<string>>();
    for (const c of onClients) if (c.emailNormalized) records.set(c.emailNormalized, (records.get(c.emailNormalized) ?? new Set()).add(c.id));
    for (const c of onContacts) if (c.emailNormalized) records.set(c.emailNormalized, (records.get(c.emailNormalized) ?? new Set()).add(c.clientId));
    for (const [e, ids] of records) if (ids.size > 1) sharedActivation.add(e);
  }
  return {
    rolloutAuthorized: await clientRolloutAuthorized(),
    announcement: CLIENT_CONNECT_WELCOME_V1,
    draftTemplate: draft ? letterTemplate(draft.templateVersion) : null,
    activationReady: await selfServiceAvailable(),
    sharedActivation,
    resentIds,
    flagged,
    current: CURRENT_LETTER,
    draft,
    history: batches.filter((b) => b.status === "SENT"),
    hasPortal,
    nameOf,
    clientRecord,
  };
}
