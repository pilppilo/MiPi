/**
 * The bench's decision rule (MIPI-263): decide only when the uncertainty of the paired change is on one side of the
 * tolerance, else withhold.
 *
 * The paired round differences are sorted, and a distribution-free interval for their median is read off the order
 * statistics. It assumes independent rounds and nothing else. 6 pairs give the lowest and highest difference 96.9 %
 * coverage; 10 pairs drop one from each end (97.9 %). Fewer than 6 can't reach 95 %, so they never decide.
 */
export type Interval = {
  readonly pairs: number;
  readonly median: number;
  readonly low: number;
  readonly high: number;
  /** The interval's coverage, 0 to 1. */
  readonly confidence: number;
};

export type Decision = "regressed" | "improved" | "unchanged" | "withheld";

export const MIN_PAIRS = 6;

/** The mean of the two middle values for an even count, so the result doesn't depend on which way is better. */
export function median(values: readonly number[]): number {
  const sorted = values.toSorted((a, b) => a - b);
  const half = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[half]! : (sorted[half - 1]! + sorted[half]!) / 2;
}

export function intervalOf(differences: readonly number[]): Interval {
  if (differences.length === 0) throw new Error("An interval needs at least one pair.");
  const sorted = differences.toSorted((a, b) => a - b);
  const n = sorted.length;
  // The narrowest symmetric pair of order statistics that still covers at least 95 %.
  let cut = 0;
  let tail = 0.5 ** n; // P(Binomial(n, 1/2) <= cut)
  let choose = 1;
  for (let k = 1; k < n / 2; k++) {
    choose = (choose * (n - k + 1)) / k;
    const next = tail + choose * 0.5 ** n;
    if (1 - 2 * next < 0.95) break;
    tail = next;
    cut = k;
  }
  return {
    pairs: n,
    median: median(sorted),
    low: sorted[cut]!,
    high: sorted[n - 1 - cut]!,
    confidence: 1 - 2 * tail,
  };
}

/** Lower is better for every metric. A change counts only when the whole interval is past the tolerance. */
export function decide(interval: Interval, tolerance: number): Decision {
  if (interval.confidence < 0.95) return "withheld";
  if (interval.low > tolerance) return "regressed";
  if (interval.high < -tolerance) return "improved";
  if (interval.low >= -tolerance && interval.high <= tolerance) return "unchanged";
  return "withheld";
}
