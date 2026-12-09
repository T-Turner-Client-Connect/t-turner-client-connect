"use server";

import { revalidatePath } from "next/cache";
import { requireUser } from "@/lib/auth/session";
import { run, str, type ActionState } from "@/lib/action";
import { approveOwnershipFromEvidence, checkAllAccounts, decideAccountOwnership } from "@/lib/services/account-ownership";
import { isPrimaryOwner } from "@/lib/auth/permissions";
import { ValidationError } from "@/lib/services/clients";

export async function checkAllAccountsAction(_prev: ActionState): Promise<ActionState> {
  const actor = await requireUser();
  return run(async () => {
    if (!(await isPrimaryOwner(actor.id))) throw new ValidationError("Only Tabitha runs this check.");
    const r = await checkAllAccounts({ budgetMs: 20_000, actor, staleHours: 0 });
    revalidatePath("/owner/account-verification");
    return `Checked ${r.checked} account${r.checked === 1 ? "" : "s"}: ${r.inQuestion} in question.${r.more ? " More remain; run it again or let the hourly check finish." : ""}`;
  });
}

export async function decideAccountAction(accountId: string, decision: "VERIFIED" | "IN_QUESTION" | "RECHECK", _prev: ActionState): Promise<ActionState> {
  const actor = await requireUser();
  return run(async () => {
    const r = await decideAccountOwnership(actor, accountId, decision);
    revalidatePath("/owner/account-verification");
    return r.note ?? "Saved.";
  });
}

export async function uploadBankingListAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  const actor = await requireUser();
  return run(async () => {
    const f = fd.get("file");
    if (!(f instanceof File) || !f.size) throw new ValidationError("Choose the banking list PDF.");
    if (f.size > 5_000_000) throw new ValidationError("That file is too large.");
    const { importBankingList } = await import("@/lib/services/bank-reference");
    const r = await importBankingList(actor, new Uint8Array(await f.arrayBuffer()));
    revalidatePath("/owner/account-verification");
    const fixed = r.applied.reduce((n, a) => n + a.corrected.length, 0);
    const flagged = r.applied.reduce((n, a) => n + a.inQuestion.length + a.flagged.length, 0);
    const verified = r.applied.reduce((n, a) => n + a.verified, 0);
    return `Read the list for ${r.matched} client${r.matched === 1 ? "" : "s"}: ${fixed} account${fixed === 1 ? "" : "s"} corrected or added; ${verified} verified from statements; ${flagged} flagged.${r.unmatched.length ? ` Not matched to a bookkeeping client: ${r.unmatched.join("; ")}.` : ""}`;
  });
}

/** Owner verification from evidence Tabitha reviewed; then Coetha's bookkeeping runs for the client at once. */
export async function approveOwnershipAction(clientId: string, accountId: string, _prev: ActionState, fd: FormData): Promise<ActionState> {
  const actor = await requireUser();
  return run(async () => {
    await approveOwnershipFromEvidence(actor, accountId, { documentId: str(fd, "documentId") ?? "", legalOwner: str(fd, "legalOwner") ?? "", reviewed: fd.get("reviewed") === "on" });
    let posted = "";
    try {
      const { runDailyCoethaBookkeeping } = await import("@/lib/services/coetha-daily");
      const d = await runDailyCoethaBookkeeping(new Date(), { clientIds: [clientId], force: true, budgetMs: 20_000 });
      posted = "skipped" in d ? ` Coetha didn't run now (${d.skipped}).` : d.ran ? ` Coetha posted ${d.posted} supported transaction${d.posted === 1 ? "" : "s"} now; exceptions stay in Exceptions.` : " Coetha's next run processes its transactions.";
    } catch { posted = " Coetha's next run processes its transactions."; }
    for (const p of [`/bookkeeping/${clientId}/banking`, `/bookkeeping/${clientId}`, `/bookkeeping/${clientId}/coetha/ask`, "/owner/account-verification"]) revalidatePath(p);
    return `Ownership verified and recorded.${posted}`;
  });
}

/** Tabitha confirms an account on her own word (no upload), on the client's Banking page; Coetha then processes it at once. */
export async function confirmOwnershipAction(clientId: string, accountId: string, _prev: ActionState): Promise<ActionState> {
  const actor = await requireUser();
  return run(async () => {
    const { prisma } = await import("@/lib/prisma");
    if (!(await prisma.bookkeepingAccount.count({ where: { id: accountId, clientId } }))) throw new ValidationError("That account isn't one of this client's.");
    await decideAccountOwnership(actor, accountId, "VERIFIED", "confirmed by Tabitha on the client's Banking page");
    let posted = "";
    try {
      const { runDailyCoethaBookkeeping } = await import("@/lib/services/coetha-daily");
      const d = await runDailyCoethaBookkeeping(new Date(), { clientIds: [clientId], force: true, budgetMs: 20_000 });
      posted = "skipped" in d ? ` Coetha didn't run now (${d.skipped}).` : d.ran ? ` Coetha posted ${d.posted} supported transaction${d.posted === 1 ? "" : "s"} now; exceptions stay in Exceptions.` : " Coetha's next run processes its transactions.";
    } catch { posted = " Coetha's next run processes its transactions."; }
    for (const p of [`/bookkeeping/${clientId}/banking`, `/bookkeeping/${clientId}`, `/bookkeeping/${clientId}/coetha/ask`, "/owner/account-verification"]) revalidatePath(p);
    return `Confirmed as the business's account.${posted}`;
  });
}

/** Tabitha retires empty starter accounts (1000 Business Checking / 2100 Business Credit Card) left beside a client's real account. */
export async function retirePlaceholdersAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  const actor = await requireUser();
  return run(async () => {
    const { retirePlaceholders } = await import("@/lib/services/placeholder-accounts");
    const ids = fd.getAll("gl").map(String).filter(Boolean);
    const r = await retirePlaceholders(actor, ids);
    revalidatePath("/owner/account-verification");
    revalidatePath("/bookkeeping", "layout");
    return `Retired ${r.retired} empty placeholder account${r.retired === 1 ? "" : "s"}.${r.skipped ? ` ${r.skipped} skipped because records were found in them; nothing was changed for those.` : ""}`;
  });
}
