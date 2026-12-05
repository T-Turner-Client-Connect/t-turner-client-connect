import { timingSafeEqual } from "node:crypto";
import { heartbeat } from "@/lib/services/documents";
import { runAutomaticStatements } from "@/lib/services/coetha-statements";

// Builds each month's P&L, Balance Sheet and Financial Statements Package as drafts once the
// month's books are done (see runAutomaticStatements). Called hourly by
// netlify/functions/statements-cron.mts with CRON_SECRET. Drafts only; nothing is released.
export const maxDuration = 30;

export async function POST(req: Request) {
  const secret = process.env.CRON_SECRET;
  const given = req.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
  if (!secret || given.length !== secret.length || !timingSafeEqual(Buffer.from(given), Buffer.from(secret))) {
    await heartbeat("cron:refused", { route: "statements", secretSet: !!secret }).catch(() => {});
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  // First: statements uploaded since the last run are recognized, matched to their account and month
  // by what they print, and Coetha's bookkeeping continues for those businesses.
  const intake = await (await import("@/lib/services/statement-intake")).processNewStatements({ budgetMs: 5_000 }).catch(() => ({ results: [], more: false }));
  // Then: each month's readable statement, proven by its account number, linked to its account.
  const { linkStatementsOnFile } = await import("@/lib/services/statement-choice");
  const links = await linkStatementsOnFile({ budgetMs: 6_000 }).catch((err) => ({ linked: [], skipped: { error: 1, [`error:${err instanceof Error ? err.name : "unknown"}`]: 1 } as Record<string, number>, more: false }));
  // Whose account each registered bank and card account is, from its statements (once a day per account).
  const owned = await (await import("@/lib/services/account-ownership")).checkAllAccounts({ budgetMs: 4_000 }).catch(() => ({ checked: 0, inQuestion: 0, more: false }));
  // Then: every verified account without a GL account gets its own (existing by evidence, or new), so Plaid can feed it.
  const bankAccounts = await import("@/lib/services/bank-accounts");
  // First, links an earlier version made to an empty duplicate GL account go back to the account's history.
  await bankAccounts.fixGlDuplicates(null).catch(() => null);
  const gl = await bankAccounts.matchGlAccounts(null).catch(() => []);
  const r = await runAutomaticStatements({ budgetMs: 10_000 });
  await heartbeat("statements:auto", { built: "built" in r ? r.built.length : 0, failed: "failed" in r ? r.failed?.length ?? 0 : 0 }).catch(() => {});
  return Response.json({ statementsRecognized: intake.results.filter((x) => x.outcome === "RECOGNIZED").length, statementsUnrecognized: intake.results.filter((x) => x.outcome === "UNRECOGNIZED").length, glLinked: gl.filter((g) => g.outcome === "LINKED_EXISTING" || g.outcome === "CREATED").length, accountsChecked: owned.checked, accountsInQuestion: owned.inQuestion, linked: links.linked.length, linkSkipped: links.skipped, built: r.built.length, failed: "failed" in r ? r.failed : [], more: "more" in r ? r.more : false });
}
