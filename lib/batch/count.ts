// Isomorphic: used by the landing-page stepper and by the API validation.

export const PAPER_COUNT = { min: 1, max: 20, default: 3 } as const;

/** Spare topics beyond the requested count, so removed ones can be replaced. */
export const SPARE_TOPICS = 5;
export const MIN_TOPICS = 8;

/** Clamp any input (typed text, NaN, out of range) to a whole number of papers from 1 to 20. */
export function clampPaperCount(value: unknown): number {
  const n = typeof value === "number" ? value : Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(n)) return PAPER_COUNT.default;
  return Math.min(PAPER_COUNT.max, Math.max(PAPER_COUNT.min, Math.round(n)));
}

/** Step the count by ±1 (or any delta) while staying in range. */
export function stepPaperCount(current: number, delta: number): number {
  return clampPaperCount(clampPaperCount(current) + delta);
}

/** How many topics to ask for: the requested count plus 5 spares, and never fewer than 8. */
export function topicsToRequest(paperCount: number): number {
  return Math.max(clampPaperCount(paperCount) + SPARE_TOPICS, MIN_TOPICS);
}
