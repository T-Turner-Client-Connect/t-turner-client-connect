import "server-only";
import type { Actor } from "@/lib/auth/actor";
import { ForbiddenError } from "@/lib/auth/actor";
import { ValidationError } from "./clients";
import { saidByTabitha } from "./coetha-decisions";

/**
 * The decisions Tabitha makes in her conversation with Coetha, carried out through the same
 * services (and safeguards) as the buttons on their pages: approving or returning a month's
 * statements (approval publishes them), recording the business's tax classification, a dated
 * election, or an owner, and closing a payroll report issue. Tabitha only. Each needs her own words
 * from her current message, quoted exactly: Coetha never decides these herself.
 */
const quoteProp = { type: "string", description: "Tabitha's words from her current message that make this decision, copied exactly" };

export const OWNER_DECISION_TOOLS = [
  {
    name: "approve_statements",
    description: "Tabitha approves one month's financial statements: they are finalized and published to the client's portal (the client gets one notice), exactly like Approve on the Statements approval page. Refused (nothing published) if the month isn't reconciled any more or the books changed after the statements were built. Only when her current message says to approve that month.",
    input_schema: { type: "object" as const, properties: { month: { type: "string", description: "YYYY-MM" }, quote: quoteProp }, required: ["month", "quote"] },
  },
  {
    name: "return_statements",
    description: "Tabitha sends one month's statements back for correction (nothing is published). Then make the corrections she asked for and prepare them again.",
    input_schema: { type: "object" as const, properties: { month: { type: "string", description: "YYYY-MM" }, note: { type: "string", description: "What to correct, in her words" }, quote: quoteProp }, required: ["month", "note", "quote"] },
  },
  {
    name: "record_tax_classification",
    description: "Record how the business files, as Tabitha states it: SCHEDULE_C (sole proprietor / single-member LLC), FORM_1065 (partnership / multi-member LLC), FORM_1120S (S corporation), or OTHER_REVIEW. This is the classification in force now; a FUTURE change (an S-corp election effective next year) is record_tax_election instead. Never infer it yourself.",
    input_schema: { type: "object" as const, properties: { classification: { type: "string", enum: ["SCHEDULE_C", "FORM_1065", "FORM_1120S", "OTHER_REVIEW"] }, basis: { type: "string", enum: ["CASH", "ACCRUAL"] }, quote: quoteProp }, required: ["classification", "quote"] },
  },
  {
    name: "record_tax_election",
    description: "Record a dated tax election Tabitha states (e.g. S-corporation effective 2027-01-01). It applies from its effective date only; earlier months keep the classification in force then, and nothing posted is reclassified.",
    input_schema: { type: "object" as const, properties: { classification: { type: "string", enum: ["FORM_1065", "FORM_1120S", "SCHEDULE_C"] }, effectiveDate: { type: "string", description: "YYYY-MM-DD" }, note: { type: "string" }, quote: quoteProp }, required: ["classification", "effectiveDate", "quote"] },
  },
  {
    name: "record_business_owner",
    description: "Add an owner of the business to its record (Owner's Office → Business access), as Tabitha states it: name, ownership percent, title. Other names on a bank account are NOT owners unless Tabitha says so. Nothing is sent to the owner.",
    input_schema: { type: "object" as const, properties: { name: { type: "string" }, ownership: { type: "string", description: "e.g. 100%" }, title: { type: "string", description: "e.g. OWNER, MEMBER, PRESIDENT" }, quote: quoteProp }, required: ["name", "quote"] },
  },
  {
    name: "confirm_account_ownership",
    description: "Tabitha confirms that one of this client's bank or card accounts is the business's own (e.g. \"8352 is the business's account\"), exactly like \"It's the business's account\" on Owner's Office → Account verification. No document is needed: her word is the decision, recorded in the audit log. Identify the account by its last 4 digits (or its account id from verify_accounts). Then post and reconcile its supported activity in the same answer.",
    input_schema: { type: "object" as const, properties: { last4: { type: "string", description: "The account's last 4 digits" }, accountId: { type: "string" }, quote: quoteProp }, required: ["quote"] },
  },
  {
    name: "payroll_exceptions",
    description: "List the payroll reports you couldn't import cleanly and the pay runs held from posting, each with why. Read-only.",
    input_schema: { type: "object" as const, properties: {} },
  },
  {
    name: "resolve_payroll_report",
    description: "Close a payroll report issue Tabitha has dealt with or told you to set aside (by the report's document id from payroll_exceptions), with her note.",
    input_schema: { type: "object" as const, properties: { documentId: { type: "string" }, note: { type: "string" }, quote: quoteProp }, required: ["documentId", "note", "quote"] },
  },
  {
    name: "payroll_audit",
    description: "List payroll withdrawals already posted straight from the bank to wage, officer-compensation or payroll-tax expense in months the payroll register covers (each is misclassified or would count payroll twice; owner payroll waits while any owner entry is open). Read-only.",
    input_schema: { type: "object" as const, properties: {} },
  },
  {
    name: "review_payroll_audit",
    description: "Record Tabitha's answer on the payroll audit: outcome 'keep' (the entries stay as posted) or 'corrected' (after the correcting entry is prepared with prepare_decisions). txnIds from payroll_audit; leave empty for all of them. Nothing posted is changed or deleted by this.",
    input_schema: { type: "object" as const, properties: { outcome: { type: "string", enum: ["keep", "corrected"] }, txnIds: { type: "array", items: { type: "string" } }, note: { type: "string" }, quote: quoteProp }, required: ["outcome", "note", "quote"] },
  },
];
export const OWNER_DECISION_TOOL_NAMES = new Set(OWNER_DECISION_TOOLS.map((t) => t.name));

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const ymOf = (v: unknown) => { const m = /^(\d{4})-(\d{2})$/.exec(str(v)); return m && Number(m[2]) >= 1 && Number(m[2]) <= 12 ? [Number(m[1]), Number(m[2])] as const : null; };

export async function runOwnerDecisionTool(actor: Actor, clientId: string, name: string, input: unknown, currentQuestion?: string) {
  const { isPrimaryOwner } = await import("@/lib/auth/permissions");
  if (!(await isPrimaryOwner(actor.id))) return { done: false, problem: "Only Tabitha makes this decision." };
  const i = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  if (name === "payroll_exceptions") {
    const { payrollExceptions } = await import("./payroll-auto");
    return { items: await payrollExceptions(clientId) };
  }
  if (name === "payroll_audit") {
    const { directPayrollPostings } = await import("./payroll-evidence");
    return { items: await directPayrollPostings(clientId) };
  }
  const quote = str(i.quote);
  if (!currentQuestion || !saidByTabitha(quote, [currentQuestion])) return { done: false, problem: "Nothing was recorded: quote Tabitha's own words from her current message that make this decision. If she hasn't said it, ask her." };
  try {
    switch (name) {
      case "approve_statements": {
        const ym = ymOf(i.month);
        if (!ym) return { done: false, problem: "Give the month as YYYY-MM." };
        const { approveMonthStatements } = await import("./statement-approvals");
        const r = await approveMonthStatements(actor, clientId, ym[0], ym[1]);
        return { done: true, published: r.published, month: r.month, note: "Finalized and published to the client's portal; the client got one notice." };
      }
      case "return_statements": {
        const ym = ymOf(i.month);
        if (!ym) return { done: false, problem: "Give the month as YYYY-MM." };
        const { returnMonthStatements } = await import("./statement-approvals");
        const r = await returnMonthStatements(actor, clientId, ym[0], ym[1], str(i.note));
        return { done: true, returned: r.returned, note: "Returned; nothing was published. Make the corrections, then prepare them again." };
      }
      case "record_tax_classification": {
        const { setTaxClassification } = await import("./tax-classification");
        await setTaxClassification(actor, clientId, { classification: str(i.classification), basis: str(i.basis) || null });
        return { done: true, note: "Recorded. Payroll and owner items waiting on the classification are checked again on my next pass." };
      }
      case "record_tax_election": {
        const { recordTaxElection } = await import("./tax-classification");
        const e = await recordTaxElection(actor, clientId, { classification: str(i.classification), effectiveDate: str(i.effectiveDate), note: str(i.note) || null });
        return { done: true, id: e.id, note: "Recorded as a dated election; earlier months are unchanged." };
      }
      case "record_business_owner": {
        const { listBusinessOwners, saveBusinessOwner } = await import("./business-owners");
        const nm = str(i.name);
        const existing = (await listBusinessOwners(clientId)).owners.find((o) => o.contact.name.trim().toLowerCase() === nm.toLowerCase());
        if (existing) return { done: false, problem: `${existing.contact.name} is already recorded as an owner.` };
        await saveBusinessOwner(actor, clientId, null, { name: nm, ownership: str(i.ownership) || null, title: str(i.title) || null });
        return { done: true, note: "Recorded on the business's owners; nothing was sent to them." };
      }
      case "confirm_account_ownership": {
        const { prisma } = await import("@/lib/prisma");
        const last4 = str(i.last4).replace(/\D/g, "").slice(-4);
        const id = str(i.accountId);
        const matches = await prisma.bookkeepingAccount.findMany({ where: { clientId, active: true, ...(id ? { id } : last4.length === 4 ? { last4 } : { id: "__none__" }) }, select: { id: true, institution: true, last4: true } });
        if (matches.length !== 1) return { done: false, problem: matches.length ? `More than one of this client's accounts ends in ${last4}; name it by account id.` : "No account of this client matches; give its last 4 digits." };
        const { decideAccountOwnership } = await import("./account-ownership");
        await decideAccountOwnership(actor, matches[0].id, "VERIFIED", "confirmed by Tabitha in the Coetha chat");
        return { done: true, account: `${matches[0].institution} ••${matches[0].last4 ?? "?"}`, note: "Verified as the business's own account on Tabitha's word (audited). Its activity can be posted and reconciled now." };
      }
      case "resolve_payroll_report": {
        const { resolveReportIssue } = await import("./payroll-auto");
        await resolveReportIssue(actor, clientId, str(i.documentId), str(i.note));
        return { done: true };
      }
      case "review_payroll_audit": {
        const outcome = str(i.outcome);
        if (outcome !== "keep" && outcome !== "corrected") return { done: false, problem: "Say whether the entries stay as posted (keep) or were corrected." };
        const { reviewDirectPostings } = await import("./payroll-evidence");
        const ids = Array.isArray(i.txnIds) ? i.txnIds.map(String) : [];
        const n = await reviewDirectPostings(actor, clientId, ids, outcome, str(i.note));
        return { done: true, reviewed: n, note: "Recorded. Owner payroll from the register resumes on my next pass once nothing is left to review." };
      }
    }
    return { done: false, problem: "Unknown decision." };
  } catch (err) {
    if (err instanceof ValidationError || err instanceof ForbiddenError) return { done: false, problem: err.message };
    const { recordTechnicalProblem } = await import("./technical-reports");
    await recordTechnicalProblem({ clientId, area: `Coetha: ${name}`, what: "Carrying out Tabitha's decision failed in the software.", error: err, by: "COETHA", actorId: actor.id }).catch(() => {});
    return { done: false, problem: "The software failed while recording this; it has been reported to IT. Nothing was changed." };
  }
}
