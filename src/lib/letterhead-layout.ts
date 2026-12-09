/**
 * Where the firm's letterhead sits on a financial statement page (US Letter, 612 × 792 points).
 *
 * The logo mark, the firm name and the tagline all sit ABOVE the gold rule, with clear space
 * between the bottom of the mark and the rule; the firm name is centred on the mark's height. The
 * mark is sized by height (it is taller than it is wide), so its proportions never push it onto
 * the rule whatever image is used.
 */
export type LetterheadLayout = {
  logo: { x: number; y: number; width: number; height: number };
  firmName: { x: number; y: number; size: number };
  firmSecondLine: { x: number; y: number; size: number };
  tagline: { right: number; y: number; size: number };
  rule: { x1: number; x2: number; y: number; thickness: number };
};

export const LETTERHEAD = { left: 60, right: 552, ruleY: 712, gap: 10, logoHeight: 40 } as const;

export function letterheadLayout(logoPixelWidth: number, logoPixelHeight: number): LetterheadLayout {
  const { left, right, ruleY, gap, logoHeight } = LETTERHEAD;
  const height = logoHeight;
  const width = (logoPixelWidth / logoPixelHeight) * height;
  const bottom = ruleY + gap;
  const middle = bottom + height / 2;
  const textX = left + width + 10;
  return {
    logo: { x: left, y: bottom, width, height },
    // Two lines ("TTURNER" / "& ASSOCIATES") centred together on the mark.
    firmName: { x: textX, y: middle + 2, size: 15 },
    firmSecondLine: { x: textX, y: middle - 10, size: 7.5 },
    tagline: { right, y: middle - 3, size: 8.5 },
    rule: { x1: left, x2: right, y: ruleY, thickness: 1.2 },
  };
}
