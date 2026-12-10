import { describe, expect, it } from "vitest";
import { placeholdersAmong, type GlFacts } from "@/lib/services/placeholder-accounts";

// Fictional chart rows only.
const gl = (over: Partial<GlFacts>): GlFacts => ({ id: "x", code: "1000", name: "Business Checking", subtype: "BANK", active: true, transactions: 0, journalLines: 0, reconciliations: 0, feeds: 0, registry: [], ...over });

describe("Empty starter accounts beside a real account", () => {
  const starter = gl({ id: "g1000", registry: [{ id: "r1", last4: null, institution: "Pretend Bank", nickname: null, documents: 0 }] });
  const real = gl({ id: "g1010", code: "1010", name: "Pretend Advantage Checking ••8352", transactions: 195, feeds: 1, registry: [{ id: "r2", last4: "8352", institution: "Pretend Bank", nickname: null, documents: 0 }] });

  it("lists the empty starter 1000 when the real checking account holds the records", () => {
    expect(placeholdersAmong([starter, real]).map((p) => [p.gl.id, p.realAccounts.map((r) => r.id)])).toEqual([["g1000", ["g1010"]]]);
  });

  it("never lists an account with any record: a transaction, an entry, a reconciliation or a feed", () => {
    for (const k of ["transactions", "journalLines", "reconciliations", "feeds"] as const) expect(placeholdersAmong([gl({ ...starter, [k]: 1 }), real])).toEqual([]);
  });

  it("never lists one that is the only account of its kind, or one registered with a last 4 or documents", () => {
    expect(placeholdersAmong([starter])).toEqual([]);
    expect(placeholdersAmong([gl({ ...starter, registry: [{ id: "r1", last4: "4417", institution: "Pretend Bank", nickname: null, documents: 0 }] }), real])).toEqual([]);
    expect(placeholdersAmong([gl({ ...starter, registry: [{ id: "r1", last4: null, institution: "Pretend Bank", nickname: null, documents: 2 }] }), real])).toEqual([]);
  });

  it("never lists one with a monthly reconciliation on its bank entry, or manual balances or filed statements against it", () => {
    expect(placeholdersAmong([gl({ ...starter, registry: [{ id: "r1", last4: null, institution: "Pretend Bank", nickname: null, documents: 0, monthlyReconciliations: 1 }] }), real])).toEqual([]);
    expect(placeholdersAmong([gl({ ...starter, manualBalances: 1 }), real])).toEqual([]);
    // A real account whose only records are manual balances still counts as the real account.
    expect(placeholdersAmong([starter, gl({ id: "g1020", code: "1020", name: "Pretend Savings ••0002", manualBalances: 3, registry: [] })]).map((p) => p.gl.id)).toEqual(["g1000"]);
  });

  it("keeps cards and checking apart, and ignores accounts already retired", () => {
    const card = gl({ id: "g2100", code: "2100", name: "Business Credit Card", subtype: "CREDIT_CARD" });
    expect(placeholdersAmong([card, real])).toEqual([]);
    const realCard = gl({ id: "g2110", code: "2110", name: "Pretend Card ••1111", subtype: "CREDIT_CARD", journalLines: 4 });
    expect(placeholdersAmong([card, realCard]).map((p) => p.gl.id)).toEqual(["g2100"]);
    expect(placeholdersAmong([gl({ ...starter, active: false }), real])).toEqual([]);
  });
});
