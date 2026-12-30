/**
 * The lab's own decision rule, for MIPI-263's "withhold when uncertainty crosses the tolerance". The paired round
 * differences are sorted and a distribution-free interval for their median is read off the order statistics: with 6
 * pairs the lowest and highest difference cover the true median with 1 - 2 / 2^6 = 96.9 % confidence (independent
 * pairs, no other assumption). Fewer than 6 pairs can't reach 95 %, so they never decide.
 */
export type Interval = { readonly pairs: number; readonly median: number; readonly low: number; readonly high: number; readonly confidence: number };
export type Decision = "regressed" | "improved" | "unchanged" | "withheld";

export function intervalOf(differences: readonly number[]): Interval {
  const d = differences.toSorted((a, b) => a - b);
  const n = d.length;
  const middle = n % 2 === 1 ? d[(n - 1) / 2]! : (d[n / 2 - 1]! + d[n / 2]!) / 2;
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
  return { pairs: n, median: middle, low: d[cut]!, high: d[n - 1 - cut]!, confidence: 1 - 2 * tail };
}

/** For a lower-is-better metric: decided only when the whole interval is on one side of the tolerance. */
export function decide(interval: Interval, tolerance: number): Decision {
  if (interval.confidence < 0.95) return "withheld";
  if (interval.low > tolerance) return "regressed";
  if (interval.high < -tolerance) return "improved";
  if (interval.low >= -tolerance && interval.high <= tolerance) return "unchanged";
  return "withheld";
}
