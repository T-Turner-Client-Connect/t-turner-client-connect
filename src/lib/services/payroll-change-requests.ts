import "server-only";
import { prisma } from "@/lib/prisma";
import { audit } from "@/lib/audit";
import { ForbiddenError, type Actor } from "@/lib/auth/actor";
import { requireClientAccess } from "@/lib/portal/access";
import { brandedEmailHtml, sendEmail } from "@/lib/email";
import { appUrl } from "@/lib/integrations";
import { ValidationError } from "./clients";
import { assertPayrollWork } from "./payroll";
import {
  cleanChangeText, PAYROLL_CHANGE_KINDS, PAYROLL_CHANGE_STATUS, payrollChangeRecipients,
  type PayrollChangeKind, type PayrollChangeStatus,
} from "@/lib/payroll-ytd";

/**
 * Payroll change requests from the client portal. A client with payroll access asks for a change
 * (a new hire, a pay rate, hours, a bonus, withholding, the schedule); the office is emailed at
 * once (Tabitha and the payroll preparer) and makes the change in ADP. The request and its status
 * stay visible to the client. Nothing here changes a pay run, the books or the provider.
 */

export type ChangeInput = { kind?: unknown; employeeName?: unknown; effectiveDate?: unknown; details?: unknown };

/** Same people who may send hours for this business: its payroll uploaders and payroll approvers. */
async function assertMayRequest(portalUserId: string, clientId: string) {
  const { mayUploadHours } = await import("./payroll-taxes");
  if (!(await mayUploadHours(portalUserId, clientId))) throw new ForbiddenError("Your login can't send payroll changes for this business. The account owner can ask our office to add payroll access.");
}

export function parseChange(input: ChangeInput) {
  const kind = String(input.kind ?? "") as PayrollChangeKind;
  if (!(kind in PAYROLL_CHANGE_KINDS)) throw new ValidationError("Choose what kind of change this is.");
  const details = cleanChangeText(input.details);
  if (details.length < 5) throw new ValidationError("Tell us what should change.");
  const employeeName = cleanChangeText(input.employeeName, 120) || null;
  const d = String(input.effectiveDate ?? "").trim();
  if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new ValidationError("Enter the date as YYYY-MM-DD.");
  return { kind, details, employeeName, effectiveDate: d || null };
}

/** The client sends a change request; the office is emailed right away. */
export async function submitPayrollChange(portalUserId: string, clientId: string, input: ChangeInput) {
  await requireClientAccess(portalUserId, clientId);
  await assertMayRequest(portalUserId, clientId);
  const c = parseChange(input);
  const [client, who] = await Promise.all([
    prisma.client.findUniqueOrThrow({ where: { id: clientId }, select: { displayName: true, businessName: true } }),
    prisma.portalUser.findUnique({ where: { id: portalUserId }, select: { name: true } }).catch(() => null),
  ]);
  const to = payrollChangeRecipients();
  const req = await prisma.payrollChangeRequest.create({
    data: {
      clientId, kind: c.kind, employeeName: c.employeeName, details: c.details,
      effectiveDate: c.effectiveDate ? new Date(`${c.effectiveDate}T00:00:00Z`) : null,
      submittedByPortalId: portalUserId, submittedByName: who?.name ?? null, notifiedTo: to,
    },
  });
  const business = client.businessName || client.displayName;
  const subject = `Payroll change request — ${business}: ${PAYROLL_CHANGE_KINDS[c.kind]}`;
  const lines = [
    `${who?.name ?? "The client"} asked for a payroll change for ${business}.`,
    `What: ${PAYROLL_CHANGE_KINDS[c.kind]}${c.employeeName ? ` — ${c.employeeName}` : ""}${c.effectiveDate ? `, effective ${c.effectiveDate}` : ""}.`,
    `Details: ${c.details}`,
  ];
  const url = `${appUrl().replace(/\/$/, "")}/bookkeeping/${clientId}/payroll`;
  let delivered = 0;
  for (const addr of to) {
    const r = await sendEmail({ to: addr, subject, text: `${lines.join("\n\n")}\n\nOpen it in Client Connect: ${url}`, html: brandedEmailHtml({ heading: "Payroll change request", paragraphs: lines, button: { label: "Open in Client Connect", url } }), idempotencyKey: `payroll-change-${req.id}-${addr}`, tags: { kind: "payroll_change" } }).catch(() => ({ ok: false as const }));
    if (r.ok) delivered++;
  }
  await prisma.payrollChangeRequest.update({ where: { id: req.id }, data: { notifiedOk: delivered === to.length && to.length > 0 } });
  await audit(prisma, { actorId: null, action: "payroll.change_requested", entityType: "PayrollChangeRequest", entityId: req.id, clientId, details: { portalUserId, kind: c.kind, emailed: delivered, of: to.length } });
  return { id: req.id, emailed: delivered };
}

const view = (r: { id: string; kind: string; employeeName: string | null; effectiveDate: Date | null; details: string; status: string; createdAt: Date; submittedByName: string | null; officeNote: string | null; handledAt: Date | null; notifiedOk: boolean }) => ({
  id: r.id,
  kind: PAYROLL_CHANGE_KINDS[r.kind as PayrollChangeKind] ?? r.kind,
  employeeName: r.employeeName,
  effectiveDate: r.effectiveDate ? r.effectiveDate.toISOString().slice(0, 10) : null,
  details: r.details,
  status: r.status as PayrollChangeStatus,
  statusLabel: PAYROLL_CHANGE_STATUS[r.status as PayrollChangeStatus] ?? r.status,
  sentAt: r.createdAt,
  by: r.submittedByName,
  officeNote: r.officeNote,
  handledAt: r.handledAt,
  emailed: r.notifiedOk,
});

/** The business's change requests, newest first (the client's page and the office's payroll page). */
export async function payrollChangesFor(clientId: string, take = 20) {
  const rows = await prisma.payrollChangeRequest.findMany({ where: { clientId }, orderBy: { createdAt: "desc" }, take });
  return rows.map(view);
}

/** The office records progress on a request; the client sees the new status and note. */
export async function setPayrollChangeStatus(actor: Actor, clientId: string, requestId: string, status: PayrollChangeStatus, note?: string | null) {
  await assertPayrollWork(actor, clientId);
  if (!(status in PAYROLL_CHANGE_STATUS) || status === "SUBMITTED") throw new ValidationError("Choose In progress, Done or Not made.");
  const officeNote = note ? cleanChangeText(note, 500) || null : null;
  if (status === "DECLINED" && !officeNote) throw new ValidationError("Say why the change wasn't made; the client sees this note.");
  const r = await prisma.payrollChangeRequest.updateMany({ where: { id: requestId, clientId }, data: { status, officeNote, handledById: actor.id, handledAt: new Date() } });
  if (!r.count) throw new ValidationError("That request wasn't found for this business.");
  await audit(prisma, { actorId: actor.id, action: "payroll.change_status", entityType: "PayrollChangeRequest", entityId: requestId, clientId, details: { status } });
}
