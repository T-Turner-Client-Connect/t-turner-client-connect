import "server-only";
import { prisma } from "@/lib/prisma";
import { audit } from "@/lib/audit";
import type { Actor } from "@/lib/auth/actor";
import { ValidationError } from "./clients";
import { assertManagedBusiness, normDesc, parseCents, reconcileAccount, todayCentral, toDate, usd, ymdOf } from "./ledger";
import { assertCanManageBanking, assertCanViewBanking, assertTabithaApproves } from "./bk-permissions";

/**
 * Banking & Credit Card Connections: the business's registry of bank, card, line-of-credit and
 * loan accounts, how each one is connected and fed, and one reconciliation per account per month.
 *
 * Model (nothing duplicated):
 * - BookkeepingAccount is the REGISTRY entry the office and the client recognize: institution,
 *   nickname, type, last 4 only, opening balance + date, statement closing day, sub-cards.
 *   It never stores usernames, passwords, full numbers or security codes.
 * - LedgerAccount is its GL account (BookkeepingAccount.ledgerAccountId): an ASSET for checking
 *   and savings; a LIABILITY for credit cards, lines of credit and loans.
 * - BankConnectionAccount is the Plaid side (one per account Plaid exposes). It feeds the GL
 *   account; several employee / authorized-user cards on ONE shared credit account feed that
 *   one liability account (sharedWithId), so nothing is counted twice.
 * - AccountReconciliation is one per registry account per month.
 */

export const REGISTRY_TYPES = {
  CHECKING: { label: "Checking", gl: "BANK", glType: "ASSET", from: 1010, to: 1099 },
  SAVINGS: { label: "Savings", gl: "BANK", glType: "ASSET", from: 1010, to: 1099 },
  CREDIT_CARD: { label: "Credit card", gl: "CREDIT_CARD", glType: "LIABILITY", from: 2110, to: 2199 },
  LINE_OF_CREDIT: { label: "Line of credit", gl: "LINE_OF_CREDIT", glType: "LIABILITY", from: 2300, to: 2399 },
  LOAN: { label: "Loan", gl: "LOAN", glType: "LIABILITY", from: 2510, to: 2599 },
  MERCHANT: { label: "Merchant / payment processor", gl: null, glType: null, from: 0, to: 0 },
  OTHER: { label: "Other", gl: null, glType: null, from: 0, to: 0 },
} as const;
export type RegistryType = keyof typeof REGISTRY_TYPES;
export const isLiabilityType = (t: string) => REGISTRY_TYPES[t as RegistryType]?.glType === "LIABILITY";
export const reconciles = (t: string) => !!REGISTRY_TYPES[t as RegistryType]?.gl;

// Anything that looks like a credential or a full account number is refused outright.
const SECRET = /\b(password|passcode|pwd|pin|username|user ?id|login|security (code|question|answer)|cvv|cvc|csc|routing|one[- ]time code|otp)\b/i;
const LONG_NUMBER = /\d[\d\s-]{6,}\d/;
const clean = (v: string | null | undefined, n: number) => v?.replace(/\s+/g, " ").trim().slice(0, n) || null;

export function checkText(...vals: (string | null | undefined)[]) {
  for (const v of vals) {
    if (!v) continue;
    if (SECRET.test(v)) throw new ValidationError("Don't save usernames, passwords, PINs, security codes or routing numbers. Only the institution, a nickname and the last 4 digits are kept.");
    if (LONG_NUMBER.test(v)) throw new ValidationError("Don't save full account or card numbers. Enter only the last 4 digits.");
  }
}

export type RegisterInput = {
  institution: string;
  accountType: string;
  nickname?: string | null;
  last4?: string | null;
  openingBalance?: string | null;
  openingBalanceDate?: string | null;
  statementDay?: number | null;
  /** "NEW" creates the GL account, "NONE" leaves it unassigned, otherwise an existing ledger account id. */
  gl?: string | null;
  parentAccountId?: string | null;
  cardholderLabel?: string | null;
  monitored?: boolean;
};

async function nextCode(clientId: string, from: number, to: number) {
  const used = new Set((await prisma.ledgerAccount.findMany({ where: { clientId }, select: { code: true } })).map((a) => a.code));
  for (let c = from; c <= to; c++) if (!used.has(String(c))) return String(c);
  throw new ValidationError("No free account numbers left in that range. Add the GL account in the chart of accounts and assign it.");
}

export const registryLabel = (a: { institution: string; nickname?: string | null; accountType: string; last4: string | null }) =>
  `${a.nickname || a.institution}${a.last4 ? ` ••${a.last4}` : ""}`;

/** Assigns (or creates) the GL account for a registry entry: an asset for bank accounts, a liability for cards, LOC and loans. */
async function assignGl(clientId: string, type: RegistryType, gl: string | null | undefined, name: string, institution: string, last4: string | null, keepId?: string | null) {
  const def = REGISTRY_TYPES[type];
  if (!def.gl || !gl || gl === "NONE") return null;
  const book = await prisma.ledgerBook.findUnique({ where: { clientId } });
  if (!book) return null; // GL is assigned once the books are set up.
  if (gl === "NEW") {
    const code = await nextCode(clientId, def.from, def.to);
    const a = await prisma.ledgerAccount.create({ data: { clientId, code, name: name.slice(0, 120), type: def.glType!, subtype: def.gl, institution: institution.slice(0, 80), last4 } });
    return a.id;
  }
  const a = await prisma.ledgerAccount.findFirst({ where: { id: gl, clientId, active: true }, include: { registryAccount: { select: { id: true } } } });
  if (!a) throw new ValidationError("Choose one of this business's own GL accounts.");
  if (a.subtype !== def.gl) throw new ValidationError(`A ${def.label.toLowerCase()} posts to a ${def.glType === "ASSET" ? "bank (asset)" : "liability"} GL account of the same kind.`);
  if (a.registryAccount && a.registryAccount.id !== keepId) throw new ValidationError("That GL account already belongs to another registered account.");
  return a.id;
}

/**
 * Which existing GL account is this registered account's? Evidence first, never a guess:
 *   - its ending (last 4) is on the GL account (its last4 field or its name), and the bank on the GL
 *     account, if any, is the same bank: that GL account, even if it already holds transactions
 *     (it IS this account's history; a new one would split it in two);
 *   - otherwise, when this is the business's only registered account of its kind and the business has
 *     exactly one unlinked GL account of that kind that names no other bank or ending: that one.
 * Two or more GL accounts fitting equally is AMBIGUOUS: nothing is linked or created.
 */
export async function findGlMatch(clientId: string, registryId: string): Promise<{ kind: "MATCH"; id: string; why: string } | { kind: "AMBIGUOUS"; why: string } | { kind: "NONE" }> {
  const r = await prisma.bookkeepingAccount.findFirstOrThrow({ where: { id: registryId, clientId } });
  const def = REGISTRY_TYPES[r.accountType as RegistryType];
  if (!def?.gl) return { kind: "NONE" };
  const { sameBank, sameEnding } = await import("./bank-reference");
  const pool = await prisma.ledgerAccount.findMany({ where: { clientId, subtype: def.gl, active: true, registryAccount: null }, orderBy: { code: "asc" } });
  const endingOf = (a: { last4: string | null; name: string }) => a.last4 || /(?:••|\*|x|#|ending\s*|acct\.?\s*)(\d{2,6})\b/i.exec(a.name)?.[1] || /\b(\d{4})\s*$/.exec(a.name)?.[1] || null;
  const bankFits = (a: { institution: string | null; name: string }) => !a.institution || sameBank(a.institution, r.institution);
  if (r.last4) {
    const hits = pool.filter((a) => sameEnding(endingOf(a), r.last4) && bankFits(a));
    if (hits.length === 1) return { kind: "MATCH", id: hits[0].id, why: `GL ${hits[0].code} ${hits[0].name} carries the same ending (••${r.last4})` };
    if (hits.length > 1) return { kind: "AMBIGUOUS", why: `${hits.length} GL accounts carry the ending ••${r.last4}: ${hits.map((h) => h.code).join(", ")}` };
  }
  // No ending to go by: only when there is no doubt which account it is.
  // Checking and savings share one kind of GL account (bank): both count.
  const kinds = Object.entries(REGISTRY_TYPES).filter(([, d]) => d.gl === def.gl).map(([k]) => k);
  const sameKind = await prisma.bookkeepingAccount.count({ where: { clientId, active: true, parentAccountId: null, accountType: { in: kinds } } });
  const plain = pool.filter((a) => !endingOf(a) && bankFits(a));
  if (sameKind === 1 && plain.length === 1) return { kind: "MATCH", id: plain[0].id, why: `GL ${plain[0].code} ${plain[0].name} is the business's only ${def.label.toLowerCase()} GL account, and this is its only registered ${def.label.toLowerCase()}` };
  if (plain.length > 1 && sameKind === 1) return { kind: "AMBIGUOUS", why: `${plain.length} ${def.label.toLowerCase()} GL accounts could be it: ${plain.map((h) => h.code).join(", ")}` };
  return { kind: "NONE" };
}

/**
 * Gives a registered account its General Ledger account when it has none: the GL account that is
 * already its (findGlMatch, even one that holds history), else a new one. A generic GL account
 * (e.g. the standard "1000 Business Checking") is taken only when it can't be another account's.
 * When two GL accounts could equally be it, nothing is linked or created (returns null).
 * Returns null too when the books aren't set up or the account type has no GL account.
 */
export async function ensureGlLink(clientId: string, registryId: string, actorId: string | null = null): Promise<string | null> {
  const r = await prisma.bookkeepingAccount.findFirst({ where: { id: registryId, clientId } });
  if (!r) return null;
  if (r.ledgerAccountId) return r.ledgerAccountId;
  if (r.parentAccountId) return (await prisma.bookkeepingAccount.findUnique({ where: { id: r.parentAccountId }, select: { ledgerAccountId: true } }))?.ledgerAccountId ?? null;
  const def = REGISTRY_TYPES[r.accountType as RegistryType];
  if (!def?.gl) return null;
  if (!(await prisma.ledgerBook.count({ where: { clientId } }))) return null;
  const m = await findGlMatch(clientId, r.id);
  if (m.kind === "AMBIGUOUS") return null;
  let glId: string | null = m.kind === "MATCH" ? m.id : null;
  let reason = m.kind === "MATCH" ? m.why : "";
  if (!glId) {
    glId = await assignGl(clientId, r.accountType as RegistryType, "NEW", registryLabel(r), r.institution, r.last4);
    reason = "no GL account of its own existed: a new one was created";
  }
  if (!glId) return null;
  await prisma.bookkeepingAccount.update({ where: { id: r.id }, data: { ledgerAccountId: glId } });
  await audit(prisma, { actorId, action: "banking.account_gl_linked", entityType: "BookkeepingAccount", entityId: r.id, clientId, details: { ledgerAccountId: glId, reason } });
  return glId;
}

export type GlMatchOutcome = "ALREADY" | "LINKED_EXISTING" | "CREATED" | "AMBIGUOUS" | "NOT_VERIFIED" | "IN_QUESTION" | "NO_BOOKS";

/**
 * Coetha, across every bookkeeping client (or one): every registered bank, card, line-of-credit and
 * loan account without a GL account gets its existing GL account (by evidence), or a new one, but
 * only when the account is verified (its statement, or its own bank through Plaid with the same
 * ending). An account in question, or one that could be either of two GL accounts, is reported and
 * left alone. Transactions and reconciliations aren't touched; only the link is added.
 */
export async function matchGlAccounts(actor: Actor | null, opts: { clientId?: string } = {}) {
  const rows = await prisma.bookkeepingAccount.findMany({
    where: { ledgerAccountId: null, parentAccountId: null, active: true, ...(opts.clientId ? { clientId: opts.clientId } : {}), client: { archivedAt: null, bookkeepingProfile: { is: { active: true } } } },
    include: { client: { select: { displayName: true, businessName: true } } },
    orderBy: { createdAt: "asc" },
  });
  const out: { clientId: string; client: string; account: string; outcome: GlMatchOutcome; detail: string }[] = [];
  for (const r of rows) {
    const def = REGISTRY_TYPES[r.accountType as RegistryType];
    if (!def?.gl) continue;
    const label = registryLabel(r);
    const client = r.client.businessName || r.client.displayName;
    const push = (outcome: GlMatchOutcome, detail: string) => out.push({ clientId: r.clientId, client, account: label, outcome, detail });
    if (!(await prisma.ledgerBook.count({ where: { clientId: r.clientId } }))) { push("NO_BOOKS", "The books aren't set up yet."); continue; }
    if (r.ownershipStatus === "IN_QUESTION") { push("IN_QUESTION", r.ownershipNote ?? "Whose account it is is in question."); continue; }
    const bankConfirmed = r.last4 ? await prisma.bankConnectionAccount.count({ where: { mask: { endsWith: r.last4.slice(-4) }, connection: { clientId: r.clientId, status: { not: "DISCONNECTED" } } } }) : 0;
    if (r.ownershipStatus !== "VERIFIED" && !bankConfirmed) { push("NOT_VERIFIED", "Not verified yet: no statement on file shows it, and it isn't connected through Plaid."); continue; }
    const m = await findGlMatch(r.clientId, r.id);
    if (m.kind === "AMBIGUOUS") { push("AMBIGUOUS", m.why); continue; }
    const before = await prisma.ledgerAccount.count({ where: { clientId: r.clientId } });
    const gl = await ensureGlLink(r.clientId, r.id, actor?.id ?? null);
    if (!gl) { push("AMBIGUOUS", "No GL account could be chosen without guessing."); continue; }
    const created = (await prisma.ledgerAccount.count({ where: { clientId: r.clientId } })) > before;
    const a = await prisma.ledgerAccount.findUniqueOrThrow({ where: { id: gl }, select: { code: true, name: true } });
    push(created ? "CREATED" : "LINKED_EXISTING", `${created ? "Created" : "Linked to"} GL ${a.code} ${a.name}`);
  }
  if (out.length) await audit(prisma, { actorId: actor?.id ?? null, action: "banking.gl_matching_ran", entityType: "Client", entityId: opts.clientId ?? "all", clientId: opts.clientId ?? null, details: Object.fromEntries((["LINKED_EXISTING", "CREATED", "AMBIGUOUS", "NOT_VERIFIED", "IN_QUESTION", "NO_BOOKS"] as const).map((k) => [k, out.filter((o) => o.outcome === k).length])) });
  return out;
}

/** Links every registered account that has no GL account yet (run when the books are set up). */
export async function linkRegisteredAccounts(clientId: string, actorId: string | null = null) {
  const rows = await prisma.bookkeepingAccount.findMany({ where: { clientId, ledgerAccountId: null, parentAccountId: null, active: true }, orderBy: { createdAt: "asc" }, select: { id: true } });
  for (const r of rows) await ensureGlLink(clientId, r.id, actorId);
}

/** Registers one account (unlimited per business). Authorized staff only. */
export async function registerAccount(actor: Actor, clientId: string, input: RegisterInput) {
  await assertCanManageBanking(actor, clientId);
  await assertManagedBusiness(clientId);
  if (!(input.accountType in REGISTRY_TYPES)) throw new ValidationError("Choose the account type.");
  const type = input.accountType as RegistryType;
  const institution = clean(input.institution, 120);
  if (!institution) throw new ValidationError("Enter the bank or card company.");
  const last4 = input.last4?.replace(/[\s-]/g, "") || null;
  if (last4 && !/^\d{2,6}$/.test(last4)) throw new ValidationError("Enter only the account's ending as the bank prints it (2 to 6 digits).");
  const nickname = clean(input.nickname, 80);
  const cardholderLabel = clean(input.cardholderLabel, 80);
  checkText(institution, nickname, cardholderLabel);
  if (input.statementDay != null && (!Number.isInteger(input.statementDay) || input.statementDay < 1 || input.statementDay > 31)) throw new ValidationError("Statement closing day: 1–31.");
  const opening = input.openingBalance?.trim() ? parseCents(input.openingBalance, "opening balance") : null;
  if (opening != null && !input.openingBalanceDate) throw new ValidationError("Enter the date of the opening balance.");
  let parent = null;
  if (input.parentAccountId) {
    parent = await prisma.bookkeepingAccount.findFirst({ where: { id: input.parentAccountId, clientId, active: true } });
    if (!parent || parent.accountType !== "CREDIT_CARD" || parent.parentAccountId) throw new ValidationError("An employee card belongs under one of this business's own credit card accounts.");
    if (type !== "CREDIT_CARD") throw new ValidationError("Only a card can be an employee card on a shared account.");
  }
  // An account is entered only once: the same bank, type and ending already registered is refused.
  if (last4) {
    const instKey = (x: string) => x.toLowerCase().replace(/[^a-z0-9]+/g, " ").replace(/\b(the|of|na|n a|bank|inc|co)\b/g, " ").replace(/\s+/g, " ").trim();
    const twin = (await prisma.bookkeepingAccount.findMany({ where: { clientId, active: true, last4, accountType: type, parentAccountId: parent?.id ?? null }, select: { institution: true, nickname: true, ledgerAccount: { select: { code: true, name: true } } } }))
      .find((x) => instKey(x.institution) === instKey(institution));
    if (twin) throw new ValidationError(`${twin.nickname || twin.institution} ••${last4} is already registered${twin.ledgerAccount ? ` (GL ${twin.ledgerAccount.code} ${twin.ledgerAccount.name})` : ""}. An account is entered only once; to repair its bank connection, use Reconnect.`);
  }
  const name = `${nickname || institution}${last4 ? ` ••${last4}` : ""}`;
  // An employee card has no GL account of its own: its charges belong to the shared liability.
  const ledgerAccountId = parent ? null : await assignGl(clientId, type, input.gl ?? "NEW", name, institution, last4);
  const a = await prisma.bookkeepingAccount.create({
    data: {
      clientId, institution, accountType: type, last4, nickname, accessStatus: "NOT_REQUESTED", updatedById: actor.id,
      ledgerAccountId, openingBalanceCents: parent ? null : opening, openingBalanceDate: !parent && input.openingBalanceDate ? toDate(input.openingBalanceDate) : null,
      statementDay: input.statementDay ?? null, monitored: input.monitored ?? true, parentAccountId: parent?.id ?? null, cardholderLabel,
    },
  });
  await audit(prisma, { actorId: actor.id, action: "banking.account_registered", entityType: "BookkeepingAccount", entityId: a.id, clientId, details: { type, institution, last4, ledgerAccountId, parentAccountId: parent?.id ?? null } });
  return a;
}

export async function updateRegistryAccount(actor: Actor, clientId: string, id: string, input: Partial<RegisterInput> & { active?: boolean }) {
  await assertCanManageBanking(actor, clientId);
  const a = await prisma.bookkeepingAccount.findFirst({ where: { id, clientId } });
  if (!a) throw new ValidationError("Account not found.");
  const nickname = input.nickname !== undefined ? clean(input.nickname, 80) : a.nickname;
  const cardholderLabel = input.cardholderLabel !== undefined ? clean(input.cardholderLabel, 80) : a.cardholderLabel;
  checkText(nickname, cardholderLabel);
  const last4 = input.last4 !== undefined ? input.last4?.replace(/[\s-]/g, "") || null : a.last4;
  if (last4 && !/^\d{2,6}$/.test(last4)) throw new ValidationError("Enter only the account's ending as the bank prints it (2 to 6 digits).");
  const opening = input.openingBalance !== undefined ? (input.openingBalance?.trim() ? parseCents(input.openingBalance, "opening balance") : null) : a.openingBalanceCents;
  let ledgerAccountId = a.ledgerAccountId;
  if (input.gl !== undefined && !a.parentAccountId) ledgerAccountId = input.gl === "NONE" ? null : await assignGl(clientId, a.accountType as RegistryType, input.gl, `${nickname || a.institution}${last4 ? ` ••${last4}` : ""}`, a.institution, last4, a.id);
  const updated = await prisma.bookkeepingAccount.update({
    where: { id },
    data: {
      nickname, cardholderLabel, last4, ledgerAccountId, openingBalanceCents: opening,
      ...(input.openingBalanceDate !== undefined ? { openingBalanceDate: input.openingBalanceDate ? toDate(input.openingBalanceDate) : null } : {}),
      ...(input.statementDay !== undefined ? { statementDay: input.statementDay } : {}),
      ...(input.monitored !== undefined ? { monitored: input.monitored } : {}),
      ...(input.active !== undefined ? { active: input.active } : {}),
      updatedById: actor.id,
    },
  });
  await audit(prisma, { actorId: actor.id, action: "banking.account_updated", entityType: "BookkeepingAccount", entityId: id, clientId, details: { before: { last4: a.last4, ledgerAccountId: a.ledgerAccountId, monitored: a.monitored, active: a.active }, after: { last4: updated.last4, ledgerAccountId: updated.ledgerAccountId, monitored: updated.monitored, active: updated.active } } });
  return updated;
}

// --- Shared credit accounts (employee / authorized-user cards) -----------------------------------

export type PlaidSide = { id: string; type: string; subtype: string | null; mask: string | null; name: string; currentBalanceCents: number | null; creditLimitCents: number | null };

/**
 * Detects employee / authorized-user cards that Plaid reports as separate accounts but that are
 * really ONE shared credit account. A pure rule, explained to staff:
 *   credit-card accounts in the same bank login with the SAME credit limit AND the SAME current
 *   balance (to the cent) and the same product name (ignoring card digits) are one account.
 * The first card (lowest mask) is the primary; the rest are suggested as its sub-cards. Staff
 * confirm the suggestion or mark a card "separate account" (override); nothing is merged silently.
 * When Plaid reports only one account for a shared line (the common case), the employee cards
 * are registered by hand as sub-cards of that account instead.
 */
export function detectSharedCards(accounts: PlaidSide[]): { id: string; sharedWithId: string; reason: string }[] {
  const cards = accounts.filter((a) => a.type === "credit" && (a.subtype ?? "credit card") === "credit card" && a.creditLimitCents != null && a.currentBalanceCents != null);
  const key = (a: PlaidSide) => `${a.name.toUpperCase().replace(/[^A-Z]+/g, " ").trim()}|${a.creditLimitCents}|${a.currentBalanceCents}`;
  const groups = new Map<string, PlaidSide[]>();
  for (const c of cards) groups.set(key(c), [...(groups.get(key(c)) ?? []), c]);
  const out: { id: string; sharedWithId: string; reason: string }[] = [];
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    const [primary, ...rest] = [...g].sort((a, b) => (a.mask ?? "").localeCompare(b.mask ?? ""));
    for (const r of rest) out.push({ id: r.id, sharedWithId: primary.id, reason: `Same credit limit (${usd(r.creditLimitCents!)}) and same balance (${usd(r.currentBalanceCents!)}) as ••${primary.mask ?? "?"} — looks like an employee card on one shared account.` });
  }
  return out;
}

/** Applies detection to one connection's accounts (after linking or refreshing balances). Staff decisions are kept. */
export async function applySharedCardDetection(connectionId: string) {
  const accts = await prisma.bankConnectionAccount.findMany({ where: { connectionId } });
  const found = detectSharedCards(accts);
  for (const f of found) {
    const ca = accts.find((a) => a.id === f.id)!;
    if (ca.sharedStatus === "SEPARATE" || ca.sharedStatus === "CONFIRMED") continue;
    await prisma.bankConnectionAccount.update({ where: { id: f.id }, data: { sharedWithId: f.sharedWithId, sharedStatus: "SUGGESTED", sharedReason: f.reason } });
  }
  return found.length;
}

/** Staff confirm a detected employee card (one shared liability) or override it as a separate account. */
export async function decideSharedCard(actor: Actor, clientId: string, connectionAccountId: string, decision: "CONFIRM" | "SEPARATE") {
  await assertCanManageBanking(actor, clientId);
  const ca = await prisma.bankConnectionAccount.findFirst({ where: { id: connectionAccountId, connection: { clientId } } });
  if (!ca || !ca.sharedWithId) throw new ValidationError("That card isn't marked as part of a shared account.");
  const primary = await prisma.bankConnectionAccount.findUniqueOrThrow({ where: { id: ca.sharedWithId } });
  await prisma.bankConnectionAccount.update({
    where: { id: ca.id },
    data: decision === "CONFIRM" ? { sharedStatus: "CONFIRMED", ledgerAccountId: primary.ledgerAccountId } : { sharedStatus: "SEPARATE", ledgerAccountId: null },
  });
  await audit(prisma, { actorId: actor.id, action: decision === "CONFIRM" ? "banking.shared_card_confirmed" : "banking.shared_card_separated", entityType: "BankConnectionAccount", entityId: ca.id, clientId, details: { primary: primary.id, mask: ca.mask } });
}

/** True when this Plaid account's transactions belong to another card's (shared) liability account. */
export const feedsShared = (ca: { sharedWithId: string | null; sharedStatus: string | null }) => !!ca.sharedWithId && (ca.sharedStatus === "SUGGESTED" || ca.sharedStatus === "CONFIRMED");

/** Maps Plaid's account kind to a registry type. */
export function registryTypeOf(ca: { type: string; subtype: string | null }): RegistryType {
  const st = (ca.subtype ?? "").toLowerCase();
  if (ca.type === "depository") return st === "savings" || st === "money market" || st === "cd" ? "SAVINGS" : "CHECKING";
  if (ca.type === "credit") return st.includes("line of credit") ? "LINE_OF_CREDIT" : "CREDIT_CARD";
  if (ca.type === "loan") return st.includes("line of credit") ? "LINE_OF_CREDIT" : "LOAN";
  return "OTHER";
}

/**
 * "Coetha monitors this account": links a Plaid account to a registry account (or creates one,
 * with its GL account) so its transactions are retrieved into that GL account. null stops it.
 */
export async function monitorConnectionAccount(actor: Actor, clientId: string, connectionAccountId: string, registryId: string | "NEW" | null) {
  await assertCanManageBanking(actor, clientId);
  await assertManagedBusiness(clientId);
  const ca = await prisma.bankConnectionAccount.findFirst({ where: { id: connectionAccountId, connection: { clientId } }, include: { connection: true } });
  if (!ca) throw new ValidationError("Bank account not found.");
  let ledgerAccountId: string | null = null;
  let regId: string | null = null;
  // "New account" for an account already registered (same last 4 and type at this bank) reuses it: an account is entered once.
  if (registryId === "NEW" && ca.mask) {
    const instKey = (x: string | null) => (x ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").replace(/\b(the|of|na|n a|bank|inc|co)\b/g, " ").replace(/\s+/g, " ").trim();
    const same = (await prisma.bookkeepingAccount.findMany({ where: { clientId, active: true, parentAccountId: null, last4: ca.mask, accountType: registryTypeOf(ca) }, select: { id: true, institution: true } }))
      .filter((r) => { const x = instKey(r.institution), y = instKey(ca.connection.institutionName); return !x || !y || x === y || x.includes(y) || y.includes(x); });
    if (same.length === 1) registryId = same[0].id;
  }
  if (registryId === "NEW") {
    const r = await registerAccount(actor, clientId, { institution: ca.connection.institutionName ?? "Bank", accountType: registryTypeOf(ca), nickname: ca.name.slice(0, 80).replace(LONG_NUMBER, "").trim() || null, last4: ca.mask && /^\d{4}$/.test(ca.mask) ? ca.mask : null, gl: "NEW" });
    ledgerAccountId = r.ledgerAccountId;
    regId = r.id;
  } else if (registryId) {
    const r = await prisma.bookkeepingAccount.findFirst({ where: { id: registryId, clientId, active: true }, include: { parentAccount: true } });
    if (!r) throw new ValidationError("Choose one of this business's registered accounts.");
    ledgerAccountId = r.parentAccount?.ledgerAccountId ?? r.ledgerAccountId;
    regId = r.id;
    if (!ledgerAccountId && !r.parentAccountId) {
      // Coetha links its GL account here: the client's own bank, through Plaid, shows this account
      // with the same ending (or its statement already verified it). Never for an account in question.
      if (r.ownershipStatus === "IN_QUESTION") throw new ValidationError(`Whose account ${registryLabel(r)} is, is in question${r.ownershipNote ? `: ${r.ownershipNote}` : ""}. Resolve that before it is connected.`);
      const sameEnding = !!(r.last4 && ca.mask && r.last4.slice(-4) === ca.mask.slice(-4));
      if (r.ownershipStatus !== "VERIFIED" && !sameEnding) throw new ValidationError(`${registryLabel(r)} isn't verified, and the bank shows a different ending (••${ca.mask ?? "?"}). Choose the matching registered account, or "New account".`);
      ledgerAccountId = await ensureGlLink(clientId, r.id, actor.id);
      if (!ledgerAccountId) throw new ValidationError(`Two GL accounts could be ${registryLabel(r)}'s, so none was chosen. Assign it on Manage Accounts.`);
    }
    if (!ledgerAccountId) throw new ValidationError("Assign a GL account to that registered account first.");
  }
  if (ledgerAccountId && !feedsShared(ca)) {
    const taken = await prisma.bankConnectionAccount.findFirst({ where: { ledgerAccountId, NOT: { id: ca.id }, OR: [{ sharedWithId: null }, { sharedStatus: "SEPARATE" }] } });
    if (taken) throw new ValidationError("That account already receives another bank account's transactions.");
  }
  const newlyFed = !!ledgerAccountId && ledgerAccountId !== ca.ledgerAccountId;
  await prisma.bankConnectionAccount.update({ where: { id: ca.id }, data: { ledgerAccountId } });
  // Retrieval skips an account until it feeds a GL account, but the place it reached moves on; so
  // when an account starts feeding the books, the connection's history is retrieved again from the
  // start. Rows already stored (same Plaid transaction) or imported from statements aren't added twice.
  if (newlyFed) {
    await prisma.bankConnection.update({ where: { id: ca.connectionId }, data: { cursor: null } });
    await audit(prisma, { actorId: actor.id, action: "banking.history_reretrieval", entityType: "BankConnection", entityId: ca.connectionId, clientId, details: { reason: "an account started feeding the books", connectionAccountId: ca.id } });
  }
  // Detected employee cards follow their primary card into the same liability account.
  await prisma.bankConnectionAccount.updateMany({ where: { sharedWithId: ca.id, sharedStatus: { in: ["SUGGESTED", "CONFIRMED"] } }, data: { ledgerAccountId } });
  if (regId) await prisma.bookkeepingAccount.update({ where: { id: regId }, data: { accessStatus: "OFFICIAL_CONNECTION", accessMethod: "OFFICIAL_CONNECTION", monitored: true } });
  await audit(prisma, { actorId: actor.id, action: ledgerAccountId ? "banking.account_monitored" : "banking.account_unmonitored", entityType: "BankConnectionAccount", entityId: ca.id, clientId, details: { registryId: regId, ledgerAccountId } });
  // Retrieve right away (the same retrieval as the Retrieve button); a failure is recorded and retried later.
  if (newlyFed) {
    const { syncConnection } = await import("./banking");
    await syncConnection(ca.connectionId, "MANUAL", actor).catch(() => undefined);
  }
}

// --- Registry view -------------------------------------------------------------------------------

export type ConnStatus = "CONNECTED" | "NEEDS_REAUTH" | "ERROR" | "NOT_CONNECTED" | "MANUAL";
export const CONN_LABEL: Record<ConnStatus, string> = { CONNECTED: "Connected", NEEDS_REAUTH: "Client must sign in again", ERROR: "Last sync failed", NOT_CONNECTED: "Not connected", MANUAL: "Statements only" };

/** Everything the Banking & Credit Card Connections screen shows, for ONE business. */
export async function bankingRegistry(actor: Actor, clientId: string) {
  await assertCanViewBanking(actor, clientId);
  const [accounts, conns, ledger] = await Promise.all([
    prisma.bookkeepingAccount.findMany({ where: { clientId }, orderBy: [{ accountType: "asc" }, { institution: "asc" }, { last4: "asc" }], include: { ledgerAccount: { select: { id: true, code: true, name: true, type: true } } } }),
    prisma.bankConnection.findMany({ where: { clientId }, orderBy: { createdAt: "asc" }, include: { accounts: true } }),
    prisma.ledgerAccount.findMany({ where: { clientId, active: true }, orderBy: { code: "asc" }, select: { id: true, code: true, name: true, subtype: true, registryAccount: { select: { id: true } } } }),
  ]);
  const caRows = conns.flatMap((c) => c.accounts.map((a) => ({ ...a, connection: c })));
  const statusOf = (r: (typeof accounts)[number]) => {
    const lid = r.parentAccountId ? accounts.find((p) => p.id === r.parentAccountId)?.ledgerAccountId : r.ledgerAccountId;
    const fed = caRows.filter((ca) => lid && ca.ledgerAccountId === lid && ca.connection.status !== "DISCONNECTED");
    if (!fed.length) return { status: (r.accessStatus === "STATEMENTS_ONLY" ? "MANUAL" : "NOT_CONNECTED") as ConnStatus, lastSync: null as Date | null, feeds: fed };
    const c = fed[0].connection;
    const status: ConnStatus = c.status === "NEEDS_REAUTH" ? "NEEDS_REAUTH" : c.status === "ERROR" ? "ERROR" : "CONNECTED";
    return { status, lastSync: fed.map((f) => f.connection.lastSuccessAt).filter((d): d is Date => !!d).sort((a, b) => b.getTime() - a.getTime())[0] ?? null, feeds: fed };
  };
  // Retired entries (a duplicate removed by consolidation) stay on record but aren't listed as accounts.
  const top = accounts.filter((a) => !a.parentAccountId && a.active);
  const retired = accounts.filter((a) => !a.parentAccountId && !a.active);
  const rows = top.map((a) => ({ ...a, ...statusOf(a), subCards: accounts.filter((s) => s.parentAccountId === a.id && s.active).map((s) => ({ ...s })) }));
  const sharedSuggestions = caRows.filter((ca) => ca.sharedWithId && ca.sharedStatus === "SUGGESTED").map((ca) => ({ ...ca, primary: caRows.find((p) => p.id === ca.sharedWithId) ?? null }));
  const unmonitored = caRows.filter((ca) => !ca.ledgerAccountId && ca.connection.status !== "DISCONNECTED" && ca.sharedStatus !== "SUGGESTED" && ca.sharedStatus !== "CONFIRMED");
  const institutions = new Set(conns.filter((c) => c.status !== "DISCONNECTED").map((c) => c.institutionName ?? c.id)).size;
  return { rows, retired, ledger, connections: conns.map(({ accessTokenEnc: _t, cursor: _c, ...c }) => c), sharedSuggestions, unmonitored, institutions, connected: rows.filter((r) => r.status === "CONNECTED").length, lastSync: rows.map((r) => r.lastSync).filter((d): d is Date => !!d).sort((a, b) => b.getTime() - a.getTime())[0] ?? null };
}

// --- Monthly reconciliation ----------------------------------------------------------------------

const pad = (n: number) => String(n).padStart(2, "0");
const lastDayNum = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const prevYm = (y: number, m: number) => (m === 1 ? { y: y - 1, m: 12 } : { y, m: m - 1 });

/** The statement window for an account's month: (previous closing, this closing]. */
export function statementWindow(y: number, m: number, statementDay: number | null | undefined) {
  const close = (yy: number, mm: number) => `${yy}-${pad(mm)}-${pad(Math.min(statementDay ?? 31, lastDayNum(yy, mm)))}`;
  const p = prevYm(y, m);
  const end = close(y, m);
  const prevEnd = close(p.y, p.m);
  const start = ymdOf(new Date(toDate(prevEnd).getTime() + 86_400_000));
  return { start, end };
}

/**
 * Reconciliation arithmetic for one statement. Bank rows store money IN as positive.
 * - Bank (asset): expected ending = beginning + credits − debits.
 * - Card / LOC / loan (liability, balance = amount owed): payments and credits reduce what is
 *   owed and charges increase it: expected ending = beginning − (payments − charges).
 * Difference = statement ending − expected ending (0 = reconciled).
 */
export function reconMath(kind: "ASSET" | "LIABILITY", beginningCents: number | null, endingCents: number | null, amounts: number[]) {
  const credits = amounts.filter((a) => a > 0).reduce((n, a) => n + a, 0);
  const debits = -amounts.filter((a) => a < 0).reduce((n, a) => n + a, 0);
  const net = credits - debits;
  const expectedEnding = beginningCents == null ? null : kind === "ASSET" ? beginningCents + net : beginningCents - net;
  const differenceCents = endingCents == null || expectedEnding == null ? null : endingCents - expectedEnding;
  return { paymentsCreditsCents: credits, chargesDebitsCents: debits, expectedEnding, differenceCents };
}

const median = (xs: number[]) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};

/**
 * Coetha prepares (or refreshes) one account's reconciliation for a month from real data:
 * imported rows in the statement window, the statement on file, the previous month's ending
 * balance (or the registered opening balance), and the ending balance from the statement.
 * An APPROVED record is never changed. Exceptions are flagged for a person.
 */
export async function prepareReconciliation(clientId: string, registryId: string, year: number, month: number, opts: { today?: string; preparedById?: string | null; statementDocumentId?: string | null } = {}) {
  const r = await prisma.bookkeepingAccount.findFirst({ where: { id: registryId, clientId } });
  if (!r || r.parentAccountId || !reconciles(r.accountType)) return null;
  const existing = await prisma.accountReconciliation.findUnique({ where: { bookkeepingAccountId_year_month: { bookkeepingAccountId: r.id, year, month } } });
  if (existing?.status === "APPROVED") return existing;
  const today = opts.today ?? todayCentral();
  const w = statementWindow(year, month, r.statementDay);
  const kind = isLiabilityType(r.accountType) ? "LIABILITY" : "ASSET";
  const rows = r.ledgerAccountId
    ? await prisma.bankTransaction.findMany({ where: { clientId, accountId: r.ledgerAccountId, status: { not: "EXCLUDED" }, date: { gte: toDate(w.start), lte: toDate(w.end) } }, select: { amountCents: true, status: true, flag: true, description: true, date: true } })
    : [];
  // Entries that change this account's balance without a row on its own feed (a loan's interest, a
  // card's finance charge, an adjusting entry, or a row on ANOTHER account posted here, such as loan
  // proceeds deposited to checking) count too, so the prepared difference agrees with the ledger the
  // approval check uses. Left out: entries linked to a row on this account's own feed (that row is
  // already counted above) and the opening entry and its reversal. An entry that was reversed is
  // counted with its reversal, so the two net to zero. Cash-basis lines only; each in the bank rows'
  // sign: debit − credit (asset up / liability down).
  const entryLines = r.ledgerAccountId
    ? await prisma.journalLine.findMany({ where: { accountId: r.ledgerAccountId, entry: { clientId, source: { not: "OPENING" }, bankTransactions: { none: { accountId: r.ledgerAccountId } }, OR: [{ reversalOfId: null }, { reversalOf: { source: { not: "OPENING" } } }], basis: { in: ["BOTH", "CASH_ONLY"] }, date: { gte: toDate(w.start), lte: toDate(w.end) } } }, select: { debitCents: true, creditCents: true } })
    : [];
  const entryAmounts = entryLines.map((l) => l.debitCents - l.creditCents).filter((a) => a !== 0);
  const prev = prevYm(year, month);
  const before = await prisma.accountReconciliation.findUnique({ where: { bookkeepingAccountId_year_month: { bookkeepingAccountId: r.id, year: prev.y, month: prev.m } } });
  let beginning = existing?.beginningBalanceCents ?? before?.endingBalanceCents ?? null;
  if (beginning == null && r.openingBalanceCents != null && r.openingBalanceDate && ymdOf(r.openingBalanceDate) < w.start) beginning = r.openingBalanceCents;
  // Plaid Liabilities (when enabled): the issuer's last statement balance for this statement period.
  const liab = existing?.endingBalanceCents == null && kind === "LIABILITY" && r.ledgerAccountId
    ? await prisma.bankConnectionAccount.findFirst({ where: { ledgerAccountId: r.ledgerAccountId, liabilitiesAt: { not: null }, connection: { clientId, status: { not: "DISCONNECTED" } } }, orderBy: { liabilitiesAt: "desc" } })
    : null;
  const liabFits = !!liab?.lastStatementDate && liab.lastStatementBalanceCents != null && ymdOf(liab.lastStatementDate) >= w.start && ymdOf(liab.lastStatementDate) <= ymdOf(new Date(toDate(w.end).getTime() + 5 * 86_400_000));
  const ending = existing?.endingBalanceCents ?? (liabFits ? liab!.lastStatementBalanceCents : null);
  // The statement on file for this account and month (uploaded, retrieved, or sent against a request).
  const [y0, m0] = w.end.split("-").map(Number);
  // The statement chosen for this account (readable, its own account number) when the caller knows it.
  const statement = opts.statementDocumentId ? { id: opts.statementDocumentId } : await prisma.document.findFirst({
    where: { clientId, deletedAt: null, bookkeepingAccountId: r.id, docType: { in: ["BANK_STATEMENT", "CARD_STATEMENT"] }, OR: [{ periodEnd: { gte: toDate(w.start), lte: new Date(toDate(w.end).getTime() + 5 * 86_400_000) } }, { year: y0, month: m0 }] },
    orderBy: { createdAt: "desc" },
    select: { id: true },
  });
  const requested = statement ? null : await prisma.documentRequest.findFirst({ where: { clientId, bookkeepingAccountId: r.id, kind: "STATEMENT", status: { in: ["DRAFT", "OPEN", "SUBMITTED"] }, periodEnd: { gte: toDate(w.start), lte: toDate(w.end) } }, select: { id: true, status: true } });
  const statementStatus = statement ? "RECEIVED" : requested ? "REQUESTED" : "MISSING";
  const math = reconMath(kind, beginning, ending, [...rows.map((x) => x.amountCents), ...entryAmounts]);
  const unmatched = rows.filter((x) => x.status === "UNREVIEWED").length;
  const exceptions: string[] = [];
  if (math.differenceCents) exceptions.push(`Difference of ${usd(math.differenceCents)} between the statement and the imported activity${entryAmounts.length ? " and journal entries" : ""} — a transaction may be missing or duplicated.`);
  // A difference equal to a transaction that appears twice points at a duplicate (e.g. a deposit imported twice).
  if (math.differenceCents) {
    const dup = rows.find((x) => Math.abs(x.amountCents) === Math.abs(math.differenceCents!) && rows.some((y) => y !== x && y.amountCents === x.amountCents && Math.abs(y.date.getTime() - x.date.getTime()) <= 3 * 86_400_000));
    if (dup) exceptions.push(`The difference equals a ${usd(Math.abs(dup.amountCents))} ${kind === "ASSET" ? (dup.amountCents > 0 ? "deposit" : "withdrawal") : "transaction"} on ${ymdOf(dup.date)} that appears twice — one may be a duplicate.`);
  }
  // Each month must pick up where the last one ended.
  const gap = before?.endingBalanceCents != null && beginning != null && beginning !== before.endingBalanceCents;
  if (gap) exceptions.push(`This month's beginning balance (${usd(beginning!)}) doesn't match last month's ending balance (${usd(before!.endingBalanceCents!)}). A statement may be missing or a balance was entered wrong.`);
  if (!rows.length && today > w.end) exceptions.push("No transactions imported for this statement period. Check the bank feed or the statement.");
  if (liab?.liabilityOverdue) exceptions.push("The card issuer reports this account's payment as overdue.");
  const flagged = rows.filter((x) => x.flag).length;
  if (flagged) exceptions.push(`${flagged} transaction${flagged === 1 ? "" : "s"} flagged as possible duplicates or changed by the bank.`);
  const typical = median(rows.map((x) => Math.abs(x.amountCents)));
  const unusual = rows.filter((x) => Math.abs(x.amountCents) >= 100_000 && Math.abs(x.amountCents) >= typical * 5);
  // Whose account this is must be settled before its month can be reconciled.
  if (r.ownershipStatus === "IN_QUESTION") exceptions.unshift(`Ownership in question: ${r.ownershipNote ?? "the statements don't prove this is the business's account"}. Not reconciled until that is resolved.`);
  if (unusual.length) exceptions.push(`Unusual activity: ${unusual.slice(0, 3).map((x) => `${usd(x.amountCents)} “${x.description.slice(0, 40)}”`).join(", ")}${unusual.length > 3 ? "…" : ""}.`);
  let status: string;
  if (today <= w.end) status = "NOT_DUE";
  else if (r.ownershipStatus === "IN_QUESTION") status = "EXCEPTION";
  else if (ending == null || beginning == null) status = "AWAITING_DATA";
  else if (math.differenceCents !== 0 || gap) status = "EXCEPTION";
  else if (unmatched > 0 || flagged > 0) status = "IN_PROGRESS";
  else status = "READY";
  const data = {
    clientId, statementClosingDate: toDate(w.end), beginningBalanceCents: beginning, endingBalanceCents: ending,
    ...(existing?.endingBalanceCents == null && liabFits ? { balanceSource: "PLAID_LIABILITIES" } : {}),
    transactionsImported: rows.length, paymentsCreditsCents: math.paymentsCreditsCents, chargesDebitsCents: math.chargesDebitsCents,
    unmatchedCount: unmatched, differenceCents: math.differenceCents, statementStatus, statementDocumentId: statement?.id ?? null,
    status, exceptions, preparedAt: new Date(), preparedById: opts.preparedById ?? null,
  };
  const rec = await prisma.accountReconciliation.upsert({ where: { bookkeepingAccountId_year_month: { bookkeepingAccountId: r.id, year, month } }, create: { bookkeepingAccountId: r.id, year, month, ...data }, update: data });
  if (!existing || existing.status !== rec.status) await audit(prisma, { actorId: opts.preparedById ?? null, action: "banking.reconciliation_prepared", entityType: "AccountReconciliation", entityId: rec.id, clientId, details: { account: registryLabel(r), month: `${year}-${pad(month)}`, status: rec.status, differenceCents: rec.differenceCents } });
  return rec;
}

/** Staff enter the statement balances (when no statement could be retrieved automatically). */
export async function enterStatementBalances(actor: Actor, clientId: string, registryId: string, year: number, month: number, input: { beginning?: string | null; ending: string }) {
  await assertCanManageBanking(actor, clientId);
  const r = await prisma.bookkeepingAccount.findFirst({ where: { id: registryId, clientId } });
  if (!r) throw new ValidationError("Account not found.");
  const ending = parseCents(input.ending, "ending statement balance");
  const beginning = input.beginning?.trim() ? parseCents(input.beginning, "beginning statement balance") : undefined;
  const existing = await prisma.accountReconciliation.findUnique({ where: { bookkeepingAccountId_year_month: { bookkeepingAccountId: r.id, year, month } } });
  if (existing?.status === "APPROVED") throw new ValidationError("Tabitha already approved this reconciliation.");
  const w = statementWindow(year, month, r.statementDay);
  const data = { clientId, endingBalanceCents: ending, balanceSource: "STAFF_ENTRY", statementClosingDate: toDate(w.end), ...(beginning !== undefined ? { beginningBalanceCents: beginning } : {}) };
  await prisma.accountReconciliation.upsert({ where: { bookkeepingAccountId_year_month: { bookkeepingAccountId: r.id, year, month } }, create: { bookkeepingAccountId: r.id, year, month, ...data }, update: data });
  await audit(prisma, { actorId: actor.id, action: "banking.statement_balances_entered", entityType: "BookkeepingAccount", entityId: r.id, clientId, details: { month: `${year}-${pad(month)}`, endingCents: ending, beginningCents: beginning ?? null } });
  return prepareReconciliation(clientId, r.id, year, month, { preparedById: actor.id });
}

/**
 * Tabitha approves a finalized reconciliation. The ledger must agree with the statement to the
 * cent and every row through the closing date must be reviewed (the ledger's own rule); the
 * ledger's reconciled-through record is written at the same time.
 */
export async function approveReconciliation(actor: Actor, clientId: string, reconciliationId: string) {
  await assertTabithaApproves(actor, "a reconciliation");
  const rec = await prisma.accountReconciliation.findFirst({ where: { id: reconciliationId, clientId }, include: { bookkeepingAccount: true } });
  if (!rec) throw new ValidationError("Reconciliation not found.");
  if (rec.status === "APPROVED") return rec;
  if (rec.status !== "READY") throw new ValidationError("Only a balanced reconciliation with every transaction reviewed can be approved.");
  const lid = rec.bookkeepingAccount.ledgerAccountId;
  if (!lid || rec.endingBalanceCents == null || !rec.statementClosingDate) throw new ValidationError("This account has no GL account or statement balance yet.");
  const r = await reconcileAccount(actor, clientId, lid, { statementDate: ymdOf(rec.statementClosingDate), statementBalance: (rec.endingBalanceCents / 100).toFixed(2) });
  if (!r.reconciled) throw new ValidationError(`The books don't agree with the statement yet: ledger ${usd(r.ledgerCents)} vs statement ${usd(r.statementCents)}${r.unreviewed ? `, ${r.unreviewed} transaction(s) not reviewed` : ""}. Post the remaining transactions (and opening balances) first.`);
  const done = await prisma.accountReconciliation.update({ where: { id: rec.id }, data: { status: "APPROVED", approvedById: actor.id, approvedAt: new Date(), bankReconciliationId: r.id } });
  await audit(prisma, { actorId: actor.id, action: "banking.reconciliation_approved", entityType: "AccountReconciliation", entityId: rec.id, clientId, details: { account: registryLabel(rec.bookkeepingAccount), month: `${rec.year}-${pad(rec.month)}`, endingCents: rec.endingBalanceCents } });
  return done;
}

export type Light = "GREEN" | "RED" | "YELLOW" | "GRAY";
/**
 * Green = reconciled AND approved by Tabitha. Yellow = balanced but awaiting her approval, or in
 * progress / awaiting data. Red = missing information or an unresolved difference. Gray = not yet due.
 */
export function lightOf(rec: { status: string; statementStatus: string } | null): Light {
  if (!rec || rec.status === "NOT_DUE") return "GRAY";
  if (rec.status === "APPROVED") return "GREEN";
  if (rec.status === "EXCEPTION" || (rec.status === "AWAITING_DATA" && rec.statementStatus === "MISSING")) return "RED";
  return "YELLOW";
}
export const REC_LABEL: Record<string, string> = {
  NOT_DUE: "Not yet due", AWAITING_DATA: "Awaiting statement data", IN_PROGRESS: "In progress — transactions to review", EXCEPTION: "Issue — difference to resolve", READY: "Balanced — awaiting Tabitha's approval", APPROVED: "Reconciled and approved by Tabitha",
};

/** Consolidated monthly account progress: every account with its light, plus "X of Y accounts reconciled" (approved by Tabitha only). */
export async function monthlyAccountProgress(actor: Actor, clientId: string, year: number, month: number, opts: { today?: string; refresh?: boolean } = {}) {
  await assertCanViewBanking(actor, clientId);
  const accounts = await prisma.bookkeepingAccount.findMany({ where: { clientId, active: true, parentAccountId: null }, orderBy: [{ accountType: "asc" }, { institution: "asc" }, { last4: "asc" }], include: { subCards: { where: { active: true }, select: { id: true, last4: true, nickname: true, cardholderLabel: true } } } });
  const list = accounts.filter((a) => reconciles(a.accountType));
  const rows = [];
  for (const a of list) {
    const rec = opts.refresh === false
      ? await prisma.accountReconciliation.findUnique({ where: { bookkeepingAccountId_year_month: { bookkeepingAccountId: a.id, year, month } } })
      : await prepareReconciliation(clientId, a.id, year, month, { today: opts.today });
    rows.push({ account: a, rec, light: lightOf(rec) });
  }
  const due = rows.filter((r) => r.light !== "GRAY");
  const reconciled = rows.filter((r) => r.light === "GREEN").length;
  const counts = { GREEN: 0, RED: 0, YELLOW: 0, GRAY: 0 } as Record<Light, number>;
  for (const r of rows) counts[r.light]++;
  return { rows, reconciled, total: rows.length, due: due.length, counts, approved: reconciled, awaitingApproval: rows.filter((r) => r.rec?.status === "READY").length };
}

// --- Card payments are transfers, never expenses -------------------------------------------------

const PAY_WORDS = /\b(PAYMENT|PMT|AUTOPAY|AUTO PAY|EPAY|E PAY|ONLINE PMT|CARD PMT|CRCARDPMT|CC PMT|BILL PAY)\b/;
const THANKS = /\b(THANK YOU|PAYMENT RECEIVED|PAYMENT THANK|AUTOPAY PAYMENT|ONLINE PAYMENT)\b/;

export type CardRef = { ledgerAccountId: string; institution: string; nickname: string | null; last4: string | null; accountType: string };

/**
 * Which card / LOC / loan a payment out of a bank account is paying, from its description
 * (the card's last 4, its institution or nickname next to "payment"/"autopay"). Returns null
 * unless exactly one account fits. Used so a card payment posts as a TRANSFER (bank asset →
 * card liability) even when only the bank side is connected.
 */
export function cardPaymentTarget(description: string, amountCents: number, cards: CardRef[]): CardRef | null {
  if (amountCents >= 0) return null;
  const d = normDesc(description);
  if (!PAY_WORDS.test(d)) return null;
  const word = (s: string | null) => (s ? normDesc(s).split(" ").filter((w) => w.length >= 4 && !["BANK", "CARD", "CREDIT", "BUSINESS", "ACCOUNT"].includes(w)) : []);
  const hits = cards.filter((c) => (c.last4 && d.includes(c.last4)) || [...word(c.institution), ...word(c.nickname)].some((w) => d.includes(w)));
  if (hits.length === 1) return hits[0];
  if (!hits.length && cards.length === 1 && /\b(CARD|CREDIT|AMEX|VISA|MASTERCARD|DISCOVER)\b/.test(d)) return cards[0];
  return null;
}

/** A payment received on a card (money in on the liability) that came from the business's bank. */
export function isCardPaymentReceived(description: string, amountCents: number) {
  return amountCents > 0 && THANKS.test(normDesc(description));
}

/** Registry cards (and LOC/loans) with GL accounts, for one business. */
export async function cardRefs(clientId: string): Promise<CardRef[]> {
  const rows = await prisma.bookkeepingAccount.findMany({ where: { clientId, active: true, parentAccountId: null, accountType: { in: ["CREDIT_CARD", "LINE_OF_CREDIT", "LOAN"] }, ledgerAccountId: { not: null } }, select: { ledgerAccountId: true, institution: true, nickname: true, last4: true, accountType: true } });
  return rows.map((r) => ({ ...r, ledgerAccountId: r.ledgerAccountId! }));
}

// --- Duplicate GL accounts (audit of earlier links) --------------------------------------------------

const FEED_KINDS = ["BANK", "CREDIT_CARD", "LINE_OF_CREDIT", "LOAN"];

/**
 * Everything that records activity on a GL account, found from the database itself (every table
 * with a foreign key to LedgerAccount), except the two links that only point an account at it.
 */
async function glActivity(ledgerAccountId: string) {
  const refs = await prisma.$queryRaw<{ tbl: string; col: string }[]>`
    SELECT c.conrelid::regclass::text AS tbl, a.attname AS col
    FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
    WHERE c.contype = 'f' AND c.confrelid = '"LedgerAccount"'::regclass`;
  let n = 0;
  const what: string[] = [];
  for (const r of refs) {
    const tbl = r.tbl.replace(/^"|"$/g, "");
    if ((tbl === "BookkeepingAccount" || tbl === "BankConnectionAccount") && r.col === "ledgerAccountId") continue;
    if (tbl === "LedgerAccount") continue;
    // Identifiers come from the database catalog; the id is a bound parameter.
    const rows = await prisma.$queryRawUnsafe<{ n: bigint }[]>(`SELECT count(*)::bigint AS n FROM "${tbl}" WHERE "${r.col}" = $1`, ledgerAccountId);
    const k = Number(rows[0]?.n ?? 0);
    if (k) { n += k; what.push(`${k} ${tbl.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase()} row${k === 1 ? "" : "s"}`); }
  }
  return { n, what };
}

export type GlDuplicateFinding = {
  clientId: string;
  client: string;
  account: string;
  registryId: string;
  linkedTo: { id: string; code: string; name: string; activity: string[] };
  history: { id: string; code: string; name: string; activity: string[] };
  fixable: boolean;
  why: string;
};

/**
 * Registered accounts linked to one GL account while ANOTHER GL account carries the same ending at the
 * same bank and belongs to no registered account: most likely a duplicate the earlier linker made
 * (it skipped GL accounts with history). Read-only. Never matched on a generic number or name alone.
 */
export async function glDuplicateFindings(opts: { clientId?: string } = {}): Promise<GlDuplicateFinding[]> {
  const { sameBank, sameEnding } = await import("./bank-reference");
  const regs = await prisma.bookkeepingAccount.findMany({
    where: { ledgerAccountId: { not: null }, parentAccountId: null, active: true, last4: { not: null }, ...(opts.clientId ? { clientId: opts.clientId } : {}), client: { archivedAt: null, bookkeepingProfile: { is: { active: true } } } },
    include: { ledgerAccount: true, client: { select: { displayName: true, businessName: true } } },
  });
  const out: GlDuplicateFinding[] = [];
  for (const r of regs) {
    const linked = r.ledgerAccount!;
    const others = await prisma.ledgerAccount.findMany({ where: { clientId: r.clientId, id: { not: linked.id }, subtype: linked.subtype ?? undefined, active: true, registryAccount: null } });
    const endingOf = (a: { last4: string | null; name: string }) => a.last4 || /(?:••|\*|x|#|ending\s*|acct\.?\s*)(\d{2,6})\b/i.exec(a.name)?.[1] || /\b(\d{4})\s*$/.exec(a.name)?.[1] || null;
    const twins = others.filter((a) => FEED_KINDS.includes(a.subtype ?? "") && sameEnding(endingOf(a), r.last4) && (!a.institution || sameBank(a.institution, r.institution)));
    if (twins.length !== 1) continue;
    const hist = twins[0];
    const [la, ha] = await Promise.all([glActivity(linked.id), glActivity(hist.id)]);
    // An unlinked GL account with no activity holds no history to recover (e.g. an empty duplicate
    // already set aside): nothing to correct or decide.
    if (ha.n === 0) continue;
    const bankConfirmed = !!(await prisma.bankConnectionAccount.count({ where: { mask: { endsWith: r.last4!.slice(-4) }, connection: { clientId: r.clientId, status: { not: "DISCONNECTED" } } } }));
    const verified = r.ownershipStatus === "VERIFIED" || (bankConfirmed && r.ownershipStatus !== "IN_QUESTION");
    const fixable = verified && la.n === 0;
    const why = !verified
      ? "The account isn't verified (statement or the client's own bank through Plaid), so the link isn't changed."
      : la.n > 0
        ? `Both GL accounts hold activity; moving it would change the books. Proposed: move ${linked.code}'s ${la.what.join(", ")} to ${hist.code} with documented reclassifying entries (or keep both and mark ${linked.code} as this account's from a cut-off date), for your decision.`
        : `${linked.code} has no activity; ${hist.code} carries the same ending at the same bank and holds the account's history.`;
    out.push({ clientId: r.clientId, client: r.client.businessName || r.client.displayName, account: registryLabel(r), registryId: r.id, linkedTo: { id: linked.id, code: linked.code, name: linked.name, activity: la.what }, history: { id: hist.id, code: hist.code, name: hist.name, activity: ha.what }, fixable, why });
  }
  return out;
}

/**
 * Corrects the findings that are safe: the registered account (and its bank feed) points back to the
 * GL account that holds its history. The empty duplicate stays (nothing deleted or deactivated) and
 * is listed; its feed's history is retrieved again into the right account without doubling rows.
 */
export async function fixGlDuplicates(actor: Actor | null, opts: { clientId?: string } = {}) {
  const findings = await glDuplicateFindings(opts);
  const fixed: GlDuplicateFinding[] = [];
  for (const f of findings.filter((x) => x.fixable)) {
    const feeds = await prisma.bankConnectionAccount.findMany({ where: { ledgerAccountId: f.linkedTo.id }, select: { id: true, connectionId: true } });
    await prisma.$transaction(async (tx) => {
      await tx.bookkeepingAccount.update({ where: { id: f.registryId }, data: { ledgerAccountId: f.history.id } });
      for (const c of feeds) {
        await tx.bankConnectionAccount.update({ where: { id: c.id }, data: { ledgerAccountId: f.history.id } });
        await tx.bankConnection.update({ where: { id: c.connectionId }, data: { cursor: null } });
      }
    });
    await audit(prisma, { actorId: actor?.id ?? null, action: "banking.gl_duplicate_corrected", entityType: "BookkeepingAccount", entityId: f.registryId, clientId: f.clientId, details: { account: f.account, from: `${f.linkedTo.code} ${f.linkedTo.name}`, to: `${f.history.code} ${f.history.name}`, emptyDuplicateLeftInPlace: f.linkedTo.id, feedsMoved: feeds.length } });
    fixed.push(f);
  }
  return { fixed, proposals: findings.filter((x) => !x.fixable) };
}

// --- Bank feeds: link, recover, summarize ----------------------------------------------------------

const KIND_OF_FEED = (ca: { type: string; subtype: string | null }) => registryTypeOf(ca);

/**
 * For existing Plaid connections only (never connects a bank): a bank account the client's own bank
 * shows that feeds no GL account yet, whose ending matches exactly ONE registered account of the same
 * kind for that business, starts feeding that account's GL account (linked by evidence if needed).
 * Accounts in question and unclear matches are left for staff. Starting a feed re-retrieves the
 * connection's history (rows already stored aren't added twice).
 */
export async function autoMapConnectionAccounts(actor: Actor | null) {
  const books = (await prisma.client.findMany({ where: { archivedAt: null, bookkeepingProfile: { is: { active: true } } }, select: { id: true } })).map((c) => c.id);
  const cas = await prisma.bankConnectionAccount.findMany({
    where: { ledgerAccountId: null, sharedWithId: null, mask: { not: null }, connection: { status: { in: ["ACTIVE", "ERROR"] }, clientId: { in: books } } },
    include: { connection: { select: { id: true, clientId: true } } },
  });
  const out: { connectionAccountId: string; clientId: string; result: string }[] = [];
  for (const ca of cas) {
    const clientId = ca.connection.clientId;
    const kind = KIND_OF_FEED(ca);
    const regs = await prisma.bookkeepingAccount.findMany({ where: { clientId, active: true, parentAccountId: null, last4: { not: null } } });
    const hits = regs.filter((r) => r.last4!.slice(-4) === ca.mask!.slice(-4) && REGISTRY_TYPES[r.accountType as RegistryType]?.gl === REGISTRY_TYPES[kind as RegistryType]?.gl);
    if (hits.length !== 1) { out.push({ connectionAccountId: ca.id, clientId, result: hits.length ? "several registered accounts share this ending: left for staff" : "no registered account with this ending: left for staff" }); continue; }
    const r = hits[0];
    if (r.ownershipStatus === "IN_QUESTION") { out.push({ connectionAccountId: ca.id, clientId, result: "account in question: left for you" }); continue; }
    const gl = r.ledgerAccountId ?? (await ensureGlLink(clientId, r.id, actor?.id ?? null));
    if (!gl) { out.push({ connectionAccountId: ca.id, clientId, result: "two GL accounts could be its: left for staff" }); continue; }
    const taken = await prisma.bankConnectionAccount.findFirst({ where: { ledgerAccountId: gl, NOT: { id: ca.id }, OR: [{ sharedWithId: null }, { sharedStatus: "SEPARATE" }] } });
    if (taken) { out.push({ connectionAccountId: ca.id, clientId, result: "its GL account already receives another bank account: left for staff" }); continue; }
    await prisma.$transaction([
      prisma.bankConnectionAccount.update({ where: { id: ca.id }, data: { ledgerAccountId: gl } }),
      prisma.bankConnectionAccount.updateMany({ where: { sharedWithId: ca.id, sharedStatus: { in: ["SUGGESTED", "CONFIRMED"] } }, data: { ledgerAccountId: gl } }),
      prisma.bookkeepingAccount.update({ where: { id: r.id }, data: { accessStatus: "OFFICIAL_CONNECTION", accessMethod: "OFFICIAL_CONNECTION", monitored: true } }),
      prisma.bankConnection.update({ where: { id: ca.connectionId }, data: { cursor: null } }),
    ]);
    await audit(prisma, { actorId: actor?.id ?? null, action: "banking.account_monitored", entityType: "BankConnectionAccount", entityId: ca.id, clientId, details: { registryId: r.id, ledgerAccountId: gl, by: "Coetha: the bank's ending matches the registered account" } });
    await audit(prisma, { actorId: actor?.id ?? null, action: "banking.history_reretrieval", entityType: "BankConnection", entityId: ca.connectionId, clientId, details: { reason: "an account started feeding the books", connectionAccountId: ca.id } });
    out.push({ connectionAccountId: ca.id, clientId, result: `linked to ${registryLabel(r)} and its GL account; history re-retrieved` });
  }
  return out;
}

/**
 * The lost-history repair for connections made before it existed: an account that began feeding the
 * books AFTER a retrieval had already skipped rows, with no re-retrieval since, gets its connection's
 * history retrieved again from the start, once. Rows already stored aren't added twice.
 */
export async function recoverSkippedHistory(actor: Actor | null) {
  const conns = await prisma.bankConnection.findMany({ where: { status: { in: ["ACTIVE", "ERROR"] }, cursor: { not: null } }, include: { accounts: { where: { ledgerAccountId: { not: null } }, select: { id: true } } } });
  const recovered: string[] = [];
  for (const c of conns) {
    const skippedRun = await prisma.bankSyncRun.findFirst({ where: { connectionId: c.id, status: "OK", skipped: { gt: 0 } }, orderBy: { startedAt: "asc" } });
    if (!skippedRun) continue;
    const mappedLater = await prisma.auditLog.findFirst({ where: { action: { in: ["banking.account_mapped", "banking.account_monitored"] }, entityId: { in: c.accounts.map((a) => a.id) }, createdAt: { gt: skippedRun.startedAt } }, orderBy: { createdAt: "desc" } });
    if (!mappedLater) continue;
    const since = await prisma.auditLog.count({ where: { action: "banking.history_reretrieval", entityId: c.id, createdAt: { gte: mappedLater.createdAt } } });
    if (since) continue;
    await prisma.bankConnection.update({ where: { id: c.id }, data: { cursor: null } });
    await audit(prisma, { actorId: actor?.id ?? null, action: "banking.history_reretrieval", entityType: "BankConnection", entityId: c.id, clientId: c.clientId, details: { reason: "recovery: an account was mapped after a retrieval had skipped its rows" } });
    recovered.push(c.id);
  }
  return recovered;
}

/** Each connection, its accounts, the GL account each feeds, and what has arrived (for the owner's check). */
export async function bankFeedSummary() {
  const conns = await prisma.bankConnection.findMany({
    where: { status: { not: "DISCONNECTED" } },
    orderBy: { createdAt: "asc" },
    include: { accounts: { orderBy: { name: "asc" } }, runs: { orderBy: { startedAt: "desc" }, take: 1 } },
  });
  const names = new Map((await prisma.client.findMany({ where: { id: { in: conns.map((c) => c.clientId) } }, select: { id: true, displayName: true, businessName: true } })).map((c) => [c.id, c.businessName || c.displayName]));
  const out = [];
  for (const c of conns) {
    const accounts = [];
    for (const a of c.accounts) {
      const gl = a.ledgerAccountId ? await prisma.ledgerAccount.findUnique({ where: { id: a.ledgerAccountId }, select: { code: true, name: true } }) : null;
      const agg = await prisma.bankTransaction.aggregate({ where: { providerAccountId: a.providerAccountId, clientId: c.clientId, source: "PLAID" }, _count: true, _min: { date: true }, _max: { date: true } });
      const dupes = await prisma.$queryRaw<{ n: bigint }[]>`SELECT count(*)::bigint AS n FROM (SELECT "providerId" FROM "BankTransaction" WHERE "clientId" = ${c.clientId} AND "providerAccountId" = ${a.providerAccountId} AND "providerId" IS NOT NULL GROUP BY "accountId", "providerId" HAVING count(*) > 1) d`;
      // The prior year-end balance, derived: the bank's reported balance now, less the activity after
      // December 31 (an estimate until the bank's December statement confirms it; never posted).
      let yearEnd: { date: string; cents: number } | null = null;
      if (a.currentBalanceCents != null && a.balanceAsOf) {
        const y = a.balanceAsOf.getUTCFullYear() - 1;
        const after = await prisma.bankTransaction.aggregate({ where: { clientId: c.clientId, providerAccountId: a.providerAccountId, source: "PLAID", date: { gt: new Date(`${y}-12-31T00:00:00Z`), lte: a.balanceAsOf } }, _sum: { amountCents: true } });
        const liability = a.type === "credit" || a.type === "loan";
        // Bank rows: inflow positive. A card's reported balance is what's owed (charges raise it).
        const net = after._sum.amountCents ?? 0;
        yearEnd = { date: `${y}-12-31`, cents: liability ? a.currentBalanceCents + net : a.currentBalanceCents - net };
      }
      // The December 31 balance from the bank's own December statement (retrieved through Plaid), or why it isn't here.
      const prior = Number(new Date().toLocaleDateString("en-CA", { timeZone: "America/Chicago" }).slice(0, 4)) - 1;
      const reg = a.ledgerAccountId ? await prisma.bookkeepingAccount.findFirst({ where: { clientId: c.clientId, ledgerAccountId: a.ledgerAccountId }, select: { id: true, ownershipStatus: true, ownershipNote: true } }) : null;
      const { yearEndBalance } = await import("./coetha-year-end");
      const stmt = reg ? await yearEndBalance(reg.id, prior) : null;
      const miss = reg && !stmt ? await prisma.auditLog.findFirst({ where: { entityId: reg.id, action: { in: ["coetha.statement_unavailable", "coetha.year_end_unreadable"] }, OR: [{ details: { path: ["month"], equals: `${prior}-12` } }, { details: { path: ["year"], equals: prior } }] }, orderBy: { createdAt: "desc" }, select: { createdAt: true, details: true } }) : null;
      const book = await prisma.ledgerBook.findUnique({ where: { clientId: c.clientId }, select: { openingDate: true } });
      const yearEndStatement = { year: prior, cents: stmt?.endingCents ?? null, reason: miss ? (miss.details as { reason?: string }).reason ?? null : null, reasonAt: miss?.createdAt ?? null, registryId: reg?.id ?? null, ownership: reg?.ownershipStatus ?? null, ownershipNote: reg?.ownershipNote ?? null, openingPosted: !!book?.openingDate };
      accounts.push({ id: a.id, name: a.name, mask: a.mask, gl: gl ? `${gl.code} ${gl.name}` : null, rows: agg._count, earliest: agg._min.date, latest: agg._max.date, duplicates: Number(dupes[0]?.n ?? 0), balanceCents: a.currentBalanceCents, balanceAsOf: a.balanceAsOf, yearEnd, yearEndStatement });
    }
    // What this connection may use (Transactions, Statements...), straight from Plaid.
    let products: { consented: string[]; statements: "YES" | "NO" | "UNKNOWN"; error?: string } = { consented: [], statements: "UNKNOWN" };
    if (c.status !== "DISCONNECTED" && c.accessTokenEnc) {
      try {
        const { decryptSecret } = await import("@/lib/crypto");
        const { itemGet, currentPlaidMode, envOfMode } = await import("@/lib/plaid");
        if (envOfMode(await currentPlaidMode()) === c.environment) {
          const { item } = await itemGet(decryptSecret(c.accessTokenEnc));
          const consented = [...new Set([...(item.products ?? []), ...(item.consented_products ?? []), ...(item.billed_products ?? [])])];
          products = { consented, statements: consented.includes("statements") ? "YES" : "NO" };
        }
      } catch (err) {
        products = { consented: [], statements: "UNKNOWN", error: err instanceof Error ? err.message.slice(0, 160) : "Plaid didn't answer" };
      }
    }
    // Statements: how many were retrieved, and the latest reason one couldn't be.
    const regIds = (await prisma.bookkeepingAccount.findMany({ where: { clientId: c.clientId }, select: { id: true } })).map((r) => r.id);
    const [retrieved, lastMiss, lastRefresh] = await Promise.all([
      prisma.auditLog.count({ where: { clientId: c.clientId, action: "coetha.statement_retrieved" } }),
      prisma.auditLog.findFirst({ where: { action: "coetha.statement_unavailable", entityId: { in: regIds } }, orderBy: { createdAt: "desc" }, select: { createdAt: true, details: true } }),
      prisma.auditLog.findFirst({ where: { action: "banking.statements_refresh_requested", entityId: c.id }, orderBy: { createdAt: "desc" }, select: { createdAt: true } }),
    ]);
    const statements = { retrieved, lastMiss: lastMiss ? { at: lastMiss.createdAt, ...(lastMiss.details as { month?: string; reason?: string }) } : null, refreshRequestedAt: lastRefresh?.createdAt ?? null };
    out.push({ id: c.id, clientId: c.clientId, client: names.get(c.clientId) ?? "(client)", products, statements, institution: c.institutionName, environment: c.environment, status: c.status, lastSuccessAt: c.lastSuccessAt, lastError: c.lastError, lastRun: c.runs[0] ?? null, accounts });
  }
  return out;
}
