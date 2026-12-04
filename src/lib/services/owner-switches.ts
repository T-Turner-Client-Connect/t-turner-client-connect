import "server-only";
import { prisma } from "@/lib/prisma";
import { audit } from "@/lib/audit";
import { ownerAudit } from "@/lib/auth/owner";
import { ForbiddenError, type Actor } from "@/lib/auth/actor";
import { isReportApprover } from "./bookkeeping-clients";

/**
 * Tabitha's own on/off switches for features that touch real financial data. Each one is a
 * database setting (default OFF), changed only by the primary owner, and every change is
 * written to both the office audit log and the Owner's Office log.
 */

export type OwnerSwitch = "liveBanking" | "coetha" | "coethaAutoSend" | "coethaAutoPost" | "portalInvites" | "taxSummaryAutoSend" | "clientRollout" | "clientBankBalances" | "identityNotices";

export const SWITCH_LABEL: Record<OwnerSwitch, string> = { liveBanking: "Live bank connections", coetha: "Coetha AI", coethaAutoSend: "Coetha sends routine document requests automatically", coethaAutoPost: "Coetha's standing authorization (posts supported entries and corrections)", portalInvites: "Portal invitations authorized", taxSummaryAutoSend: "Send tax summaries automatically", clientRollout: "Client letters and announcements authorized", clientBankBalances: "Show office-entered bank balances to clients", identityNotices: "Missing identity document notices to clients" };
const LABEL = SWITCH_LABEL;
const ACTION: Record<OwnerSwitch, string> = { liveBanking: "banking.live_connections", coetha: "coetha.enabled", coethaAutoSend: "coetha.auto_send_requests", coethaAutoPost: "coetha.auto_post", portalInvites: "portal_invites.authorized", taxSummaryAutoSend: "tax.summary_auto_send", clientRollout: "client_letters.rollout_authorized", clientBankBalances: "banking.client_balances_visible", identityNotices: "identity.client_notices" };

export async function ownerSwitches() {
  const s = await prisma.integrationSettings.findUnique({ where: { id: "default" } });
  return {
    liveBanking: { on: s?.liveBankingEnabled ?? false, changedAt: s?.liveBankingChangedAt ?? null, changedById: s?.liveBankingChangedById ?? null },
    coetha: { on: s?.coethaEnabled ?? false, changedAt: s?.coethaChangedAt ?? null, changedById: s?.coethaChangedById ?? null },
    coethaAutoSend: { on: s?.coethaAutoSendRequests === true && !!s?.coethaAutoSendChangedAt, changedAt: s?.coethaAutoSendChangedAt ?? null, changedById: s?.coethaAutoSendChangedById ?? null },
    coethaAutoPost: { on: s?.coethaAutoPost === true, changedAt: s?.coethaAutoPostChangedAt ?? null, changedById: s?.coethaAutoPostChangedById ?? null },
    portalInvites: { on: s?.portalInvitesAuthorized === true, changedAt: s?.portalInvitesChangedAt ?? null, changedById: s?.portalInvitesChangedById ?? null },
    taxSummaryAutoSend: { on: s?.taxSummaryAutoSend === true, changedAt: s?.taxSummaryAutoSendAt ?? null, changedById: s?.taxSummaryAutoSendById ?? null },
    clientRollout: { on: s?.clientRolloutAuthorized === true, changedAt: s?.clientRolloutChangedAt ?? null, changedById: s?.clientRolloutChangedById ?? null },
    clientBankBalances: { on: s?.clientBankBalancesVisible === true, changedAt: s?.clientBankBalancesChangedAt ?? null, changedById: s?.clientBankBalancesChangedById ?? null },
    identityNotices: { on: s?.identityNoticesOn === true, changedAt: s?.identityNoticesChangedAt ?? null, changedById: s?.identityNoticesChangedById ?? null },
  };
}

export async function liveBankingOn(): Promise<boolean> {
  return (await prisma.integrationSettings.findUnique({ where: { id: "default" }, select: { liveBankingEnabled: true } }))?.liveBankingEnabled ?? false;
}

/**
 * Tabitha's setting: Coetha's ROUTINE document requests go to clients without a staff click.
 * Off unless Tabitha herself turned it on (the column's old default of "on" no longer counts), and
 * even then only for clients Tabitha has opened for bookkeeping questions (see askClientOpen).
 */
export async function coethaAutoSendOn(): Promise<boolean> {
  const s = await prisma.integrationSettings.findUnique({ where: { id: "default" }, select: { coethaAutoSendRequests: true, coethaAutoSendChangedAt: true } });
  return s?.coethaAutoSendRequests === true && !!s.coethaAutoSendChangedAt;
}

/** Tabitha's switch: clients are told when identity documents are missing. Separate from bookkeeping communication; off by default. */
export async function identityNoticesOn(): Promise<boolean> {
  return (await prisma.integrationSettings.findUnique({ where: { id: "default" }, select: { identityNoticesOn: true } }))?.identityNoticesOn === true;
}

/** Whether Tabitha has opened this client for bookkeeping questions (Ask Client). One client at a time. */
export async function askClientOpen(clientId: string): Promise<boolean> {
  return !!(await prisma.client.findUnique({ where: { id: clientId }, select: { askClientOpenAt: true } }))?.askClientOpenAt;
}

/** Tabitha opens (or closes) one client for bookkeeping questions. Only she can. */
export async function setAskClientOpen(actor: Actor, clientId: string, open: boolean) {
  if (!(await isReportApprover(actor))) throw new ForbiddenError("Only Tabitha can open a client for bookkeeping questions.");
  const c = await prisma.client.findUniqueOrThrow({ where: { id: clientId }, select: { askClientOpenAt: true, displayName: true } });
  await prisma.client.update({ where: { id: clientId }, data: open ? { askClientOpenAt: c.askClientOpenAt ?? new Date(), askClientOpenById: actor.id } : { askClientOpenAt: null, askClientOpenById: actor.id } });
  const action = open ? "ask_client.opened" : "ask_client.closed";
  const details = { client: c.displayName, from: !!c.askClientOpenAt, to: open };
  await audit(prisma, { actorId: actor.id, action, entityType: "Client", entityId: clientId, clientId, details });
  await ownerAudit(actor.id, action, "Client", clientId, details);
}

/** The clients open for bookkeeping questions (for the Owner's Office). */
export async function askClientOpenClients() {
  return prisma.client.findMany({ where: { askClientOpenAt: { not: null }, archivedAt: null }, orderBy: { displayName: "asc" }, select: { id: true, displayName: true, askClientOpenAt: true } });
}

/** Tabitha's setting: Coetha posts routine bookkeeping herself. OFF by default; only Tabitha turns it on. */
export async function coethaAutoPostOn(): Promise<boolean> {
  return (await prisma.integrationSettings.findUnique({ where: { id: "default" }, select: { coethaAutoPost: true } }))?.coethaAutoPost === true;
}

/** Tabitha's safety lock on Prepared invitations: batches can be prepared and approved, but Send is refused until she authorizes it. Off by default. */
export async function portalInvitesAuthorized(): Promise<boolean> {
  return (await prisma.integrationSettings.findUnique({ where: { id: "default" }, select: { portalInvitesAuthorized: true } }))?.portalInvitesAuthorized === true;
}

/** Tabitha's switch "Send tax summaries automatically". Off by default (null or false). */
export async function taxSummaryAutoSendOn(): Promise<boolean> {
  return (await prisma.integrationSettings.findUnique({ where: { id: "default" }, select: { taxSummaryAutoSend: true } }))?.taxSummaryAutoSend === true;
}

/** Tabitha's safety lock on Client Letters: sending is refused until she authorizes the client rollout. Off by default. */
export async function clientRolloutAuthorized(): Promise<boolean> {
  return (await prisma.integrationSettings.findUnique({ where: { id: "default" }, select: { clientRolloutAuthorized: true } }))?.clientRolloutAuthorized === true;
}

/** Tabitha's switch: clients see balances entered by our office. Off by default (null or false). */
export async function clientBankBalancesVisible(): Promise<boolean> {
  return (await prisma.integrationSettings.findUnique({ where: { id: "default" }, select: { clientBankBalancesVisible: true } }))?.clientBankBalancesVisible === true;
}

export async function coethaOn(): Promise<boolean> {
  return (await prisma.integrationSettings.findUnique({ where: { id: "default" }, select: { coethaEnabled: true } }))?.coethaEnabled ?? false;
}

/** Only the primary owner (Tabitha) may flip these. Staff Admins and delegated owners cannot. */
export async function setOwnerSwitch(actor: Actor, which: OwnerSwitch, on: boolean) {
  if (!(await isReportApprover(actor))) throw new ForbiddenError(`Only Tabitha can turn ${LABEL[which]} on or off.`);
  const now = new Date();
  const data =
    which === "liveBanking"
      ? { liveBankingEnabled: on, liveBankingChangedById: actor.id, liveBankingChangedAt: now, updatedById: actor.id }
      : which === "coetha"
        ? { coethaEnabled: on, coethaChangedById: actor.id, coethaChangedAt: now, updatedById: actor.id }
        : which === "coethaAutoSend"
          ? { coethaAutoSendRequests: on, coethaAutoSendChangedById: actor.id, coethaAutoSendChangedAt: now, updatedById: actor.id }
          : which === "coethaAutoPost"
          ? { coethaAutoPost: on, coethaAutoPostChangedById: actor.id, coethaAutoPostChangedAt: now, updatedById: actor.id }
          : which === "portalInvites"
            ? { portalInvitesAuthorized: on, portalInvitesChangedById: actor.id, portalInvitesChangedAt: now, updatedById: actor.id }
            : which === "taxSummaryAutoSend"
              ? { taxSummaryAutoSend: on, taxSummaryAutoSendById: actor.id, taxSummaryAutoSendAt: now, updatedById: actor.id }
              : which === "clientRollout"
                ? { clientRolloutAuthorized: on, clientRolloutChangedById: actor.id, clientRolloutChangedAt: now, updatedById: actor.id }
                : which === "identityNotices"
                  ? { identityNoticesOn: on, identityNoticesChangedById: actor.id, identityNoticesChangedAt: now, updatedById: actor.id }
                  : { clientBankBalancesVisible: on, clientBankBalancesChangedById: actor.id, clientBankBalancesChangedAt: now, updatedById: actor.id };
  const before = await ownerSwitches();
  await prisma.integrationSettings.upsert({ where: { id: "default" }, create: { id: "default", ...data }, update: data });
  const action = `${ACTION[which]}_${on ? "on" : "off"}`;
  const details = { switch: LABEL[which], from: before[which].on, to: on };
  await audit(prisma, { actorId: actor.id, action, entityType: "IntegrationSettings", entityId: "default", details });
  await ownerAudit(actor.id, action, "IntegrationSettings", "default", details);
}
