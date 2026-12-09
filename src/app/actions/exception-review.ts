"use server";

import { revalidatePath } from "next/cache";
import { requireUser } from "@/lib/auth/session";
import { run, str, type ActionState } from "@/lib/action";
import { ValidationError } from "@/lib/services/clients";
import { consolidateReasons } from "@/lib/services/payroll-evidence";
import { approveRows, askClientAbout, confirmNotDuplicate, saveVendorRule } from "@/lib/services/exception-review";

const refresh = (clientId: string) => {
  revalidatePath(`/bookkeeping/${clientId}/exceptions`);
  revalidatePath("/owner/bookkeeping-operations");
};
const summary = (res: { ok: boolean; message: string }[]) => {
  const ok = res.filter((r) => r.ok).length;
  const refused = res.filter((r) => !r.ok);
  const why = consolidateReasons(refused.map((r) => r.message)).slice(0, 4).join(" · ");
  return `Posted ${ok} of ${res.length}.${refused.length ? ` Not posted (${refused.length}): ${why}` : ""}`;
};

/**
 * The selected rows: Approve & post them (each with the category chosen on its row, or the one set
 * for all), or ask the client about them (a draft, or sent now).
 */
export async function bulkExceptionsAction(clientId: string, _prev: ActionState, fd: FormData): Promise<ActionState> {
  const actor = await requireUser();
  return run(async () => {
    const ids = fd.getAll("ids").filter((v): v is string => typeof v === "string");
    const intent = str(fd, "intent");
    if (intent === "ask-draft" || intent === "ask-send") {
      const r = await askClientAbout(actor, clientId, { txnIds: ids, question: str(fd, "question"), send: intent === "ask-send" });
      refresh(clientId);
      revalidatePath(`/bookkeeping/${clientId}/ask-client`);
      return r.sent ? "Sent to the client." : r.notSent ? `Added to Ask Client as a draft; not sent: ${r.notSent}` : "Added to Ask Client as a draft. Nothing has been sent.";
    }
    const all = str(fd, "allAccountId");
    const res = await approveRows(actor, clientId, ids.map((id) => ({ txnId: id, accountId: all || str(fd, `acct:${id}`) || null })));
    refresh(clientId);
    return summary(res);
  });
}

export async function approveOneAction(clientId: string, txnId: string, _prev: ActionState, fd: FormData): Promise<ActionState> {
  const actor = await requireUser();
  return run(async () => {
    const res = await approveRows(actor, clientId, [{ txnId, accountId: str(fd, "accountId") || null }]);
    refresh(clientId);
    if (!res[0].ok) throw new ValidationError(res[0].message);
    return "Posted.";
  });
}

export async function saveRuleAction(clientId: string, txnId: string, _prev: ActionState, fd: FormData): Promise<ActionState> {
  const actor = await requireUser();
  return run(async () => {
    const r = await saveVendorRule(actor, clientId, { txnId, accountId: str(fd, "accountId"), matchText: str(fd, "matchText") || null });
    refresh(clientId);
    return `Rule saved: “${r.rule.matchText}”. Coetha applies it from now on. Applied now: ${r.posted} posted${r.refused.length ? `, ${r.refused.length} not posted (${[...new Set(r.refused.map((x) => x.message))].slice(0, 2).join(" · ")})` : ""}.`;
  });
}

export async function notDuplicateAction(clientId: string, txnId: string, _prev: ActionState, fd: FormData): Promise<ActionState> {
  const actor = await requireUser();
  return run(async () => {
    await confirmNotDuplicate(actor, clientId, txnId, str(fd, "note"));
    refresh(clientId);
    return "Marked as not a duplicate (your note is recorded). It can now be approved.";
  });
}

/** Tabitha resolved a payroll report issue herself: it leaves the exceptions list (audited). */
export async function resolvePayrollReportAction(clientId: string, documentId: string, _prev: ActionState, fd: FormData): Promise<ActionState> {
  const actor = await requireUser();
  return run(async () => {
    const { resolveReportIssue } = await import("@/lib/services/payroll-auto");
    await resolveReportIssue(actor, clientId, documentId, str(fd, "note"));
    refresh(clientId);
    return "Marked resolved (your note is recorded).";
  });
}
