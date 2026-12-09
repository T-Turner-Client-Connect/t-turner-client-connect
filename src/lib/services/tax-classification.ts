import "server-only";
import { prisma } from "@/lib/prisma";
import { audit } from "@/lib/audit";
import type { Actor } from "@/lib/auth/actor";
import { ValidationError } from "./clients";
import { assertTabithaApproves } from "./bk-permissions";

/**
 * Business Tax Classification (internal profile). Tabitha sets it at setup and can edit it;
 * Coetha reads it to apply the right equity and compensation rules and may only RECOMMEND a
 * change (a CLASSIFICATION proposal that Tabitha approves or rejects).
 *
 * Nothing is duplicated: the accounting method is BookkeepingProfile.accountingBasis (kept in
 * step with LedgerBook.basis), the fiscal year end is Client.fiscalYearEnd (kept in step with
 * LedgerBook.fiscalYearStartMonth), the tax year is BookkeepingProfile.workingYear, and
 * Client.entityType is kept consistent with the classification.
 */

export const TAX_CLASSIFICATIONS = {
  FORM_1065: { label: "Form 1065 — Partnership / Multi-Member LLC", entityType: "PARTNERSHIP" },
  FORM_1120S: { label: "Form 1120-S — S Corporation", entityType: "S_CORP" },
  SCHEDULE_C: { label: "Form 1040 Schedule C — Sole Proprietor / Disregarded Single-Member LLC", entityType: "SOLE_PROPRIETOR" },
  OTHER_REVIEW: { label: "Other / Requires Review", entityType: null },
} as const;
export type TaxClassification = keyof typeof TAX_CLASSIFICATIONS;
export const isTaxClassification = (s: string | null | undefined): s is TaxClassification => !!s && s in TAX_CLASSIFICATIONS;

/** What each classification means for Coetha's equity and compensation rules (also sent in her prompt). */
export const CLASSIFICATION_RULES: Record<TaxClassification, string> = {
  FORM_1065: "Partnership (Form 1065): money the partners take out is a partner draw against each partner's capital account (equity), never an expense. Fixed payments to a partner for services are guaranteed payments (deductible, reported to that partner), not wages; partners are not on payroll. Each partner needs a separate capital account.",
  FORM_1120S: "S corporation (Form 1120-S): owners who work in the business must be paid reasonable compensation through payroll (W-2). Other money taken out is a shareholder distribution (equity), never an expense and never 'owner draws'. Distributions with no officer payroll are a reasonable-compensation risk to flag.",
  SCHEDULE_C: "Sole proprietor / disregarded single-member LLC (Schedule C): money the owner takes out is an owner draw (equity) and money put in is an owner contribution. The owner is not on payroll and owner draws are never an expense.",
  OTHER_REVIEW: "Classification needs review: don't assume an entity type; flag owner withdrawals and compensation for Tabitha.",
};

export type ClassificationInput = { classification: string; basis?: string | null; fiscalYearEnd?: number | null; taxYear?: number | null };

/** Tabitha only. Keeps the profile, client and books consistent and audits the change. */
export async function setTaxClassification(actor: Actor, clientId: string, input: ClassificationInput, opts: { via?: "OWNER" | "COETHA_PROPOSAL"; proposalId?: string } = {}) {
  await assertTabithaApproves(actor, "or change a business's tax classification");
  if (!isTaxClassification(input.classification)) throw new ValidationError("Choose the tax classification.");
  if (input.basis && !["CASH", "ACCRUAL"].includes(input.basis)) throw new ValidationError("Choose cash or accrual.");
  if (input.fiscalYearEnd != null && (!Number.isInteger(input.fiscalYearEnd) || input.fiscalYearEnd < 1 || input.fiscalYearEnd > 12)) throw new ValidationError("Choose the fiscal year-end month.");
  if (input.taxYear != null && (!Number.isInteger(input.taxYear) || input.taxYear < 2000 || input.taxYear > 2100)) throw new ValidationError("Choose the tax year.");
  const profile = await prisma.bookkeepingProfile.findUnique({ where: { clientId } });
  if (!profile) throw new ValidationError("Add this business as a Bookkeeping Client first.");
  const client = await prisma.client.findUniqueOrThrow({ where: { id: clientId }, select: { entityType: true, fiscalYearEnd: true } });
  const before = { classification: profile.taxClassification, basis: profile.accountingBasis, fiscalYearEnd: client.fiscalYearEnd, taxYear: profile.workingYear, entityType: client.entityType };
  const entityType = TAX_CLASSIFICATIONS[input.classification].entityType ?? client.entityType;
  await prisma.$transaction(async (tx) => {
    await tx.bookkeepingProfile.update({
      where: { clientId },
      data: { taxClassification: input.classification, taxClassificationById: actor.id, taxClassificationAt: new Date(), ...(input.basis ? { accountingBasis: input.basis } : {}), ...(input.taxYear != null ? { workingYear: input.taxYear } : {}), updatedById: actor.id },
    });
    await tx.client.update({ where: { id: clientId }, data: { entityType, ...(input.fiscalYearEnd != null ? { fiscalYearEnd: input.fiscalYearEnd } : {}) } });
    const book = await tx.ledgerBook.findUnique({ where: { clientId } });
    if (book) await tx.ledgerBook.update({ where: { clientId }, data: { ...(input.basis ? { basis: input.basis } : {}), ...(input.fiscalYearEnd != null ? { fiscalYearStartMonth: (input.fiscalYearEnd % 12) + 1 } : {}) } });
    await audit(tx, { actorId: actor.id, action: "business.tax_classification_set", entityType: "Client", entityId: clientId, clientId, details: { before, after: { classification: input.classification, basis: input.basis ?? before.basis, fiscalYearEnd: input.fiscalYearEnd ?? before.fiscalYearEnd, taxYear: input.taxYear ?? before.taxYear, entityType }, via: opts.via ?? "OWNER", proposalId: opts.proposalId ?? null } });
  });
}

// --- Every client on one page (Owner's Office → Tax classifications) -------------------------------

/** What the client record's entity type already says, as a classification (null when it says nothing usable). */
export function suggestedClassification(entityType: string | null | undefined): TaxClassification | null {
  return entityType === "SOLE_PROPRIETOR" ? "SCHEDULE_C" : entityType === "S_CORP" ? "FORM_1120S" : entityType === "PARTNERSHIP" ? "FORM_1065" : null;
}

/** Every active bookkeeping client: the classification on record, and a suggestion from its entity type when none is set. */
export async function classificationReport() {
  const rows = await prisma.bookkeepingProfile.findMany({ where: { active: true }, select: { clientId: true, taxClassification: true, client: { select: { displayName: true, businessName: true, entityType: true, archivedAt: true } } } });
  return rows
    .filter((r) => !r.client.archivedAt)
    .map((r) => {
      const current = isTaxClassification(r.taxClassification) ? r.taxClassification : null;
      return { clientId: r.clientId, name: r.client.businessName || r.client.displayName, current, suggested: current ? null : suggestedClassification(r.client.entityType) };
    })
    .sort((a, b) => Number(!!a.current) - Number(!!b.current) || a.name.localeCompare(b.name));
}

/**
 * Tabitha saves several clients' classifications at once (only the ones that change). Each goes
 * through setTaxClassification: hers alone, kept consistent and audited one client at a time.
 */
export async function setClassifications(actor: Actor, choices: { clientId: string; classification: string }[]) {
  await assertTabithaApproves(actor, "or change a business's tax classification");
  const wanted = choices.filter((c) => c.classification);
  for (const c of wanted) if (!isTaxClassification(c.classification)) throw new ValidationError("Choose the tax classification.");
  const current = new Map((await prisma.bookkeepingProfile.findMany({ where: { clientId: { in: wanted.map((c) => c.clientId) } }, select: { clientId: true, taxClassification: true } })).map((p) => [p.clientId, p.taxClassification]));
  let saved = 0;
  for (const c of wanted) {
    if (!current.has(c.clientId) || current.get(c.clientId) === c.classification) continue;
    await setTaxClassification(actor, c.clientId, { classification: c.classification });
    saved++;
  }
  return saved;
}

/**
 * The tax profile as of a date (default: today, Central time). `classification` is the one in
 * force on that date: the profile's own classification, unless a dated election (TaxElection)
 * took effect on or before it. `recorded` is the profile's classification itself; `elections`
 * are the dated elections, planned or in effect (cancelled ones left out).
 */
export async function taxProfile(clientId: string, asOf?: Date | string) {
  const [p, c, book, elections] = await Promise.all([
    prisma.bookkeepingProfile.findUnique({ where: { clientId }, select: { taxClassification: true, taxClassificationAt: true, accountingBasis: true, workingYear: true } }),
    prisma.client.findUnique({ where: { id: clientId }, select: { fiscalYearEnd: true, entityType: true } }),
    prisma.ledgerBook.findUnique({ where: { clientId }, select: { basis: true } }),
    activeElections(clientId),
  ]);
  const recorded = isTaxClassification(p?.taxClassification) ? p!.taxClassification as TaxClassification : null;
  const on = ymdOf(asOf ?? todayYmd());
  const classification = classificationAt(recorded, elections, on);
  return {
    classification, recorded, asOf: on,
    label: classification ? TAX_CLASSIFICATIONS[classification].label : null, setAt: p?.taxClassificationAt ?? null, basis: p?.accountingBasis ?? book?.basis ?? null, fiscalYearEnd: c?.fiscalYearEnd ?? 12, taxYear: p?.workingYear ?? null, entityType: c?.entityType ?? null,
    elections: elections.map((e) => ({ id: e.id, classification: e.classification as TaxClassification, label: TAX_CLASSIFICATIONS[e.classification as TaxClassification]?.label ?? e.classification, effectiveDate: ymdOf(e.effectiveDate), inEffect: ymdOf(e.effectiveDate) <= on, note: e.note, priorClassification: e.priorClassification })),
  };
}

// --- Dated elections ------------------------------------------------------------------------

const todayYmd = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
const ymdOf = (d: Date | string) => (typeof d === "string" ? d.slice(0, 10) : d.toISOString().slice(0, 10));

async function activeElections(clientId: string) {
  return prisma.taxElection.findMany({ where: { clientId, cancelledAt: null }, orderBy: { effectiveDate: "asc" } });
}

function classificationAt(recorded: TaxClassification | null, elections: { classification: string; effectiveDate: Date }[], ymd: string): TaxClassification | null {
  let cls = recorded;
  for (const e of elections) if (ymdOf(e.effectiveDate) <= ymd && isTaxClassification(e.classification)) cls = e.classification;
  return cls;
}

/**
 * The classification in force on any date, for posting checks over many rows: the profile's
 * classification before the earliest election, each election from its effective date on.
 * Never retroactive: an election changes nothing dated before it.
 */
export async function classificationTimeline(clientId: string) {
  const [p, elections] = await Promise.all([prisma.bookkeepingProfile.findUnique({ where: { clientId }, select: { taxClassification: true } }), activeElections(clientId)]);
  const recorded = isTaxClassification(p?.taxClassification) ? (p!.taxClassification as TaxClassification) : null;
  return (d: Date | string) => classificationAt(recorded, elections, ymdOf(d));
}

/**
 * Records a dated election (Tabitha only), e.g. S-corporation treatment effective 2027-01-01. The
 * profile's classification is left as is (it stays in force before the effective date) and
 * nothing already posted is reclassified.
 */
export async function recordTaxElection(actor: Actor, clientId: string, input: { classification: string; effectiveDate: string; note?: string | null }) {
  await assertTabithaApproves(actor, "or record a business's tax election");
  if (!isTaxClassification(input.classification) || input.classification === "OTHER_REVIEW") throw new ValidationError("Choose the classification elected.");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.effectiveDate) || Number.isNaN(Date.parse(`${input.effectiveDate}T00:00:00Z`))) throw new ValidationError("Enter the effective date.");
  const profile = await prisma.bookkeepingProfile.findUnique({ where: { clientId }, select: { taxClassification: true } });
  if (!profile) throw new ValidationError("Add this business as a Bookkeeping Client first.");
  if (await prisma.taxElection.count({ where: { clientId, cancelledAt: null, effectiveDate: new Date(`${input.effectiveDate}T00:00:00Z`) } })) throw new ValidationError(`An election effective ${input.effectiveDate} is already recorded. Cancel it first to change it.`);
  return prisma.$transaction(async (tx) => {
    const e = await tx.taxElection.create({ data: { clientId, classification: input.classification, effectiveDate: new Date(`${input.effectiveDate}T00:00:00Z`), priorClassification: profile.taxClassification, note: input.note?.trim().slice(0, 300) || null, createdById: actor.id } });
    await audit(tx, { actorId: actor.id, action: "business.tax_election_recorded", entityType: "TaxElection", entityId: e.id, clientId, details: { classification: input.classification, effectiveDate: input.effectiveDate, classificationBefore: profile.taxClassification, note: e.note } });
    return e;
  });
}

/** Cancels a recorded election (kept, with the reason). Tabitha only. */
export async function cancelTaxElection(actor: Actor, clientId: string, electionId: string, reason: string) {
  await assertTabithaApproves(actor, "or cancel a business's tax election");
  if (!reason.trim()) throw new ValidationError("Say why the election is cancelled.");
  const e = await prisma.taxElection.findFirst({ where: { id: electionId, clientId, cancelledAt: null } });
  if (!e) throw new ValidationError("Election not found.");
  await prisma.$transaction(async (tx) => {
    await tx.taxElection.update({ where: { id: e.id }, data: { cancelledAt: new Date(), cancelledById: actor.id, cancelReason: reason.trim().slice(0, 300) } });
    await audit(tx, { actorId: actor.id, action: "business.tax_election_cancelled", entityType: "TaxElection", entityId: e.id, clientId, details: { classification: e.classification, effectiveDate: ymdOf(e.effectiveDate), reason: reason.trim().slice(0, 300) } });
  });
}

/** The classification the recorded entity type implies (used by Coetha's consistency check). */
export function classificationForEntity(entityType: string | null): TaxClassification | null {
  for (const [k, v] of Object.entries(TAX_CLASSIFICATIONS)) if (v.entityType && v.entityType === entityType) return k as TaxClassification;
  return null;
}
