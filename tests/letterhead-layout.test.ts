import { describe, expect, it } from "vitest";
import { LETTERHEAD, letterheadLayout } from "@/lib/letterhead-layout";

// The firm's logo mark (229 × 256 px) used on the P&L and Balance Sheet PDFs.
const MARK = { w: 229, h: 256 };

describe("Statement letterhead", () => {
  const lay = letterheadLayout(MARK.w, MARK.h);

  it("keeps the logo mark entirely above the gold rule, with clear space", () => {
    expect(lay.logo.y).toBeGreaterThanOrEqual(lay.rule.y + 8);
  });

  it("keeps the mark's proportions", () => {
    expect(lay.logo.width / lay.logo.height).toBeCloseTo(MARK.w / MARK.h, 5);
  });

  it("stays above the rule for any logo shape, even a tall one", () => {
    for (const [w, h] of [[100, 400], [400, 100], [256, 256]]) {
      const l = letterheadLayout(w, h);
      expect(l.logo.y).toBeGreaterThan(l.rule.y);
      expect(l.logo.y + l.logo.height).toBeLessThan(792 - 20);
    }
  });

  it("places the firm name and tagline above the rule, beside the mark", () => {
    expect(lay.firmSecondLine.y).toBeGreaterThan(lay.rule.y + 4);
    expect(lay.tagline.y).toBeGreaterThan(lay.rule.y + 4);
    expect(lay.firmName.x).toBeGreaterThan(lay.logo.x + lay.logo.width);
    expect(lay.firmName.y).toBeGreaterThan(lay.firmSecondLine.y);
  });

  it("leaves room for the statement title below the rule (body starts at 690)", () => {
    expect(LETTERHEAD.ruleY - 690).toBeGreaterThanOrEqual(16);
  });
});
