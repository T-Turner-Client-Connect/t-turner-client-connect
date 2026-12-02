/**
 * Approved client letters, as versioned constants. Pure data (no database, no "server-only") so
 * the PDF builder, the Owner's Office page and the tests read the same text.
 *
 * The wording of a version never changes. Any change to the text, however small, is a NEW
 * version id; every letter sent records the version it used (ClientLetter.templateVersion).
 * Only the bracketed fields change per client: the date, the business name, the owner's name
 * and first name.
 */

export type LetterBlock =
  /** A paragraph, optionally opening with a bold lead-in ("Why we're making this change."). */
  | { lead?: string; text: string }
  /** A bold lead-in on its own line, followed by bullet points. */
  | { lead: string; bullets: string[] };

export type LetterTemplate = {
  version: string;
  /** Title of the filed copy in the client's Document Vault. */
  documentTitle: string;
  /** Short label for the Owner's Office. */
  label: string;
  letterhead: { name: string; lines: string[] };
  reLine: string;
  blocks: LetterBlock[];
  closing: string;
  signature: string;
  /** Lines printed under the signature (e.g. the company name). */
  signatureLines?: string[];
  /**
   * Who the letter is prepared for. BOOKKEEPING (the default): every active client on the Bookkeeping
   * list. ALL_ACTIVE: every active client (tax-only and bookkeeping), one email per unique address.
   */
  audience?: "BOOKKEEPING" | "ALL_ACTIVE";
  /** A fixed greeting ("Dear Valued Client,") instead of the client's name and address lines. */
  salutation?: string;
  /**
   * An announcement: the email itself carries the whole letter (it holds nothing confidential), and
   * nothing is filed in the Document Vault or posted to the Message Center.
   */
  emailCarriesLetter?: boolean;
  /** The short email and portal message that carry the letter. */
  email: { subject: string; heading: string };
};

export type LetterFields = {
  /** The send date, already formatted ("November 6, 2026"). */
  date: string;
  businessName: string;
  ownerName: string;
  ownerFirstName: string;
};

export const BK_PORTAL_COETHA_V1: LetterTemplate = {
  version: "bk-portal-coetha-2026-11-v1",
  documentTitle: "Client letter: Bookkeeping portal & Coetha (Nov 2026)",
  label: "Bookkeeping portal & Coetha notice (November 2026)",
  letterhead: {
    name: "T. Turner & Associates, LLC",
    lines: ["1 Perimeter Park S, Suite 465S", "Birmingham, AL 35243", "205-639-1000", "info@tturnerassociates.com"],
  },
  reLine: "Re: Your bookkeeping, all in one place, and introducing Coetha",
  blocks: [
    { text: "Thank you for trusting T. Turner & Associates with your bookkeeping. We're making some improvements we think you'll appreciate." },
    {
      lead: "Why we're making this change.",
      text: "We are building a complete accounting system so everything for your business is kept in one place: TTurner Client Connect, your secure client portal. Going forward, your financial statements, documents, requests, messages and billing will all be in Client Connect, available at your fingertips whenever you need them. You'll no longer need to call, text or email to request a document or check on your books. You can see it all in your portal, any time. Of course, you are always welcome to call us.",
    },
    {
      lead: "Introducing Coetha.",
      text: "As part of this system, we'd like to introduce Coetha, the AI senior accountant assistant that helps our team keep your books accurate and on time. Coetha was built by our firm and set up for each client using that client's own bookkeeping history and our firm's rules, so the work stays consistent from month to month. Coetha runs on secure AI technology from Anthropic. It helps us sort your transactions into the right categories, prepare draft entries and spot items in your bank and credit card accounts that need attention.",
    },
    {
      lead: "What Coetha does not do.",
      text: "Coetha does not prepare, review or file tax returns. Your tax returns are prepared and filed by our firm, as always. Coetha cannot move money or make changes to your bank accounts.",
    },
    {
      lead: "How your information is protected.",
      bullets: [
        "Before any information goes to Coetha's AI service, your name is left out. Email addresses, phone numbers and Social Security or EIN-format numbers are removed, and account numbers are shortened to their last four digits.",
        "Coetha receives transaction amounts, dates and descriptions. Descriptions may include the names of businesses you paid or were paid by.",
        "Your books are handled separately from every other client's.",
        "Nothing Coetha prepares is final. Our team reviews every draft, and your financial statements are approved by our firm before they are released to you.",
      ],
    },
    {
      lead: "Getting started.",
      text: "Sign in at client.tturnerassociates.com. If you haven't set up your portal account yet, use \"Already a client? Activate your portal\" on the sign-in page, or call us and we'll help.",
    },
    {
      text: "You can read more in our Privacy Policy at client.tturnerassociates.com/privacy-policy. If you have any questions, please call us at 205-639-1000 or email info@tturnerassociates.com.",
    },
  ],
  closing: "Sincerely,",
  signature: "The T. Turner & Associates Team",
  email: {
    subject: "A letter from T. Turner & Associates about your bookkeeping",
    heading: "A letter about your bookkeeping",
  },
};

const PORTAL = "https://client.tturnerassociates.com";

export const CLIENT_CONNECT_WELCOME_V1: LetterTemplate = {
  version: "client-connect-welcome-2026-12-v1",
  documentTitle: "Client Connect welcome announcement (December 2026)",
  label: "Season's Greetings & Client Connect announcement: all active clients (December 2026)",
  letterhead: BK_PORTAL_COETHA_V1.letterhead,
  reLine: "Re: Season's Greetings, and introducing Client Connect, your secure client portal",
  audience: "ALL_ACTIVE",
  salutation: "Dear Valued Client,",
  emailCarriesLetter: true,
  blocks: [
    { text: "As we enter this holiday season, I want to take a moment to thank you for your continued trust and support of T. Turner & Associates, LLC. We truly appreciate you!" },
    { text: "We are excited to introduce Client Connect, your secure online client portal. Our goal is to make managing your account, accounting, bookkeeping, tax documents and communication with our office easier, faster and more convenient." },
    {
      lead: "How to access your Client Connect portal.",
      bullets: [
        `Visit ${PORTAL}.`,
        "At the bottom of the page, select \u201cAlready a client? Activate your portal.\u201d Please don't select \u201cCreate Client Account\u201d; that is for new clients and won't connect to your existing file.",
        "Enter the email address we have on file for you. We'll send a secure activation link to that address. Open the link to create your password.",
        "If the link doesn't arrive, or your email address has changed, please contact our office. We'll verify your identity and help you get set up.",
        "Already set up? Simply sign in with your email address and password.",
      ],
    },
    {
      lead: "What you'll find in your portal.",
      bullets: [
        "Copies of your available tax returns. If you were a client of T. Turner & Associates during tax years 2022 through 2025, the returns available for those years can be found in your portal once you activate your account.",
        "Your available tax and financial documents.",
        "Bookkeeping information and banking updates, for our bookkeeping clients.",
        "Messages, announcements, updates and requests from our office.",
        "A secure place to upload documents and respond to requests, including audit-related requests.",
      ],
    },
    {
      lead: "Important change to document submissions.",
      text: "Going forward, please upload all tax documents, bank statements, financial statements, receipts, audit-related documents and other requested records directly through Client Connect rather than emailing them. I will be retrieving and reviewing newly submitted client documents through the secure portal. Submitting through your account protects your confidential information, keeps your records organized and reduces the chance of a missing document.",
    },
    {
      lead: "Coming soon: secure bank connections.",
      text: "We are preparing to introduce secure bank connections through Plaid. Once available, eligible bookkeeping clients will be able to securely connect their business bank accounts and credit cards, reducing the need to send monthly transaction information. The connection is read-only: it does not allow our office to withdraw, transfer or move funds. We'll send instructions when this service becomes available.",
    },
    {
      lead: "Please check your portal first.",
      text: "We want Client Connect to be your first stop whenever you need something from our office. Before calling or emailing to request a tax return, financial document, account update or other available information, please check your client portal.",
    },
    {
      lead: "Need assistance?",
      text: "If you have any difficulty activating your account, creating your password or finding your way around the portal, please call us at 205-639-1000 or email info@tturnerassociates.com. I'll gladly help.",
    },
    { text: "Thank you again for being a valued client. Wishing you and your family a safe, joyful and prosperous holiday season!" },
  ],
  closing: "Warm regards,",
  signature: "Tabitha Turner",
  signatureLines: ["T. Turner & Associates, LLC", `Client Portal: ${PORTAL}`],
  email: {
    subject: "Season's Greetings from T. Turner & Associates, and introducing Client Connect",
    heading: "Season's Greetings!",
  },
};

/** Every approved version, by id. A retired version stays here so letters sent with it can be re-read. */
export const LETTER_TEMPLATES: Record<string, LetterTemplate> = {
  [BK_PORTAL_COETHA_V1.version]: BK_PORTAL_COETHA_V1,
  [CLIENT_CONNECT_WELCOME_V1.version]: CLIENT_CONNECT_WELCOME_V1,
};

/** The letter the Client Letters page prepares now. */
export const CURRENT_LETTER = BK_PORTAL_COETHA_V1;

export function letterTemplate(version: string): LetterTemplate {
  const t = LETTER_TEMPLATES[version];
  if (!t) throw new Error(`Unknown letter version ${version}`);
  return t;
}

/** The letterhead as one line, exactly as approved. */
export const letterheadLine = (t: LetterTemplate) => [t.letterhead.name, ...t.letterhead.lines].join(" · ");

/** The whole letter as plain text for one client (used for checks and the text fallback). */
export function letterText(t: LetterTemplate, f: LetterFields): string {
  const out = t.salutation
    ? [letterheadLine(t), "", f.date, "", t.reLine, "", t.salutation, ""]
    : [letterheadLine(t), "", f.date, "", f.businessName, `Attn: ${f.ownerName}`, "", t.reLine, "", `Dear ${f.ownerFirstName},`, ""];
  for (const b of t.blocks) {
    if ("bullets" in b) out.push(b.lead, ...b.bullets.map((x) => `• ${x}`), "");
    else out.push(b.lead ? `${b.lead} ${b.text}` : b.text, "");
  }
  out.push(t.closing, "", t.signature, ...(t.signatureLines ?? []));
  return out.join("\n");
}

/** Today in the office's time zone, as a calendar date (UTC midnight, the way @db.Date stores it). */
export function officeDay(now = new Date()): Date {
  const [m, d, y] = new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", month: "2-digit", day: "2-digit", year: "numeric" }).format(now).split("/");
  return new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)));
}

/** "November 6, 2026" for a calendar date (from officeDay or a @db.Date column). */
export function letterDateText(day: Date): string {
  return new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "long", day: "numeric", year: "numeric" }).format(day);
}
