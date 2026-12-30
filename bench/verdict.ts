// Adapted from earendil-works/pi apps/roam/bench/compare/verdict.ts @ 6549fef, MIT © 2026 Earendil Inc. (see LICENSES/pi.txt)
/**
 * Compares a case's rounds metric by metric, through the pairs: per round the head's median less the base's, so a load
 * that hits both arms of a round cancels out. What Roam's file gave: the pairing, and telling a metric one side stopped
 * reporting (incomplete, new, gone) from one that didn't change. What MiPi changed is in bench/UPSTREAM.md; above all,
 * the interval (interval.ts) replaces Roam's "4 of 5 rounds agree".
 */
import { decide, type Interval, intervalOf } from "./interval.ts";

export type Unit = "ms" | "count" | "bytes";

export type MetricDefinition = {
  readonly name: string;
  readonly unit: Unit;
  /** Whether it can fail or withhold a comparison. The others are shown only. */
  readonly decides: boolean;
  /** A change this size or smaller, in `unit`, is never called one. */
  readonly tolerance: number;
};

/** One arm's run of a round: its value (the round's median) for each metric it reported, by name. */
export type ArmValues = ReadonlyMap<string, number>;

/** One round; an arm is missing when its run failed. */
export type Round = { readonly base?: ArmValues; readonly head?: ArmValues };

export type Verdict =
  | { readonly kind: "regressed" }
  | { readonly kind: "improved" }
  | { readonly kind: "unchanged" }
  /** The interval crosses the tolerance, or there are too few pairs. */
  | { readonly kind: "withheld" }
  /** A side didn't report the metric in these rounds (1-based), though it did in others. */
  | {
      readonly kind: "incomplete";
      readonly base: readonly number[];
      readonly head: readonly number[];
    }
  /** Only the head measured it. */
  | { readonly kind: "new" }
  /** Only the base measured it, or neither did. */
  | { readonly kind: "gone" };

export type Row = {
  readonly metric: MetricDefinition;
  readonly change?: Interval;
  readonly verdict: Verdict;
};

export function compareRounds(
  definitions: readonly MetricDefinition[],
  rounds: readonly Round[],
): Row[] {
  return definitions.map((metric) => {
    const values = rounds.map(({ base, head }) => ({
      base: base?.get(metric.name),
      head: head?.get(metric.name),
    }));
    if (values.every(({ head }) => head === undefined))
      return { metric, verdict: { kind: "gone" } };
    if (values.every(({ base }) => base === undefined)) return { metric, verdict: { kind: "new" } };
    const missing = (side: "base" | "head") =>
      values.flatMap((value, i) => (value[side] === undefined ? [i + 1] : []));
    const base = missing("base");
    const head = missing("head");
    if (base.length > 0 || head.length > 0) {
      return { metric, verdict: { kind: "incomplete", base, head } };
    }
    const change = intervalOf(values.map((value) => value.head! - value.base!));
    return { metric, change, verdict: { kind: decide(change, metric.tolerance) } };
  });
}

export type Outcome = "no regression" | "regressed" | "withheld" | "invalid";

/** Metrics that are only shown and got worse: they never change the outcome, so a report names them beside it. */
export const worseButShown = (
  rows: readonly {
    readonly metric: MetricDefinition;
    readonly verdict: { readonly kind: string };
  }[],
): string[] =>
  rows
    .filter(({ metric, verdict }) => !metric.decides && verdict.kind === "regressed")
    .map(({ metric }) => metric.name);

/** Validity comes first: an invalid run has no speed verdict, whatever its times say. */
export function outcomeOf(rows: readonly Row[], problems: readonly string[]): Outcome {
  if (problems.length > 0) return "invalid";
  const deciding = rows.filter(({ metric }) => metric.decides).map(({ verdict }) => verdict.kind);
  if (deciding.includes("regressed")) return "regressed";
  return deciding.every((kind) => kind === "unchanged" || kind === "improved")
    ? "no regression"
    : "withheld";
}
