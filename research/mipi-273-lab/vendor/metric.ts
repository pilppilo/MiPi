// Adapted from earendil-works/pi apps/roam/bench/support/result.ts @ 6549fef, MIT © 2026 Earendil Inc. (see LICENSE-pi.txt)
// Lab change: only the types and `summary`; the recorder needs memory.ts, which imports Roam's server.
/** What a metric counts in. */
export type Unit = (typeof UNITS)[number];

/** Every unit a metric may count in. */
const UNITS = ["ms", "ns", "ops/s", "MiB", "bytes", "bytes/op", "count"] as const;

/** Which way a metric gets better. */
export type Better = "lower" | "higher";

/**
 * How far a metric may move the worse way before `bench:compare` counts the move: a share of the base's value or an
 * amount in the metric's unit. A move counts once it is above zero and reaches the threshold (+10 % exactly counts; an
 * amount of 0 counts any increase).
 */
export type Threshold =
	| { readonly kind: "relative"; readonly share: number }
	| { readonly kind: "absolute"; readonly amount: number };

/** One metric of one run of a bench, as the JSON holds it. */
export type Metric = {
	readonly name: string;
	readonly unit: Unit;
	readonly better: Better;
	readonly median: number;
	readonly min: number;
	readonly max: number;
	readonly n: number;
	/** The first (cold) run, measured apart from the others. */
	readonly cold?: number;
	readonly threshold: Threshold;
	/** A ceiling no value of the head may pass, whatever the base measured (a worker's 55 MiB, `performance.md`). */
	readonly budget?: number;
};

/** What one run of a bench writes: what ran where and when, and its metrics. */
export type BenchResult = {
	readonly format: 1;
	readonly bench: string;
	/** The bench's own arguments (`--release <dir>`, `--soak`). */
	readonly args: readonly string[];
	readonly node: string;
	readonly machine: string;
	readonly quick: boolean;
	readonly startedAt: string;
	/** The machine's load averages (1, 5 and 15 minutes) at the run's start and end. */
	readonly load: { readonly start: readonly number[]; readonly end: readonly number[] };
	readonly metrics: readonly Metric[];
};

/** The median (the upper middle of an even count), min, max and n of `values`. */
export function summary(values: readonly number[]): {
	readonly median: number;
	readonly min: number;
	readonly max: number;
	readonly n: number;
} {
	const sorted = values.toSorted((a, b) => a - b);
	return { median: sorted[Math.floor(sorted.length / 2)]!, min: sorted[0]!, max: sorted.at(-1)!, n: sorted.length };
}

