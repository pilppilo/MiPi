/** What the bench reports of a sample, and which of it decides. */
import type { Measured } from "./protocol.ts";
import type { TurnSample } from "./session.ts";
import type { MetricDefinition } from "./verdict.ts";

export type Metric = MetricDefinition & {
  /** Every value of one sample. The round's value is their median. */
  readonly read: (sample: Measured) => readonly (number | null)[];
};

/** Provisional (MIPI-263): a warm turn may differ this much without being called a change. A noisier host raises it. */
export const WARM_TOLERANCE_MS = 5;

const warm = (read: (turn: TurnSample) => number | null) => (sample: Measured) =>
  sample.warm.map(read);

export const METRICS: readonly Metric[] = [
  {
    name: "warm turn: question to stored answer",
    unit: "ms",
    decides: true,
    tolerance: WARM_TOLERANCE_MS,
    read: warm(({ completeMs }) => completeMs),
  },
  {
    name: "warm turn: question to first model request",
    unit: "ms",
    decides: true,
    tolerance: WARM_TOLERANCE_MS,
    read: warm(({ requestMs }) => requestMs),
  },
  // Counts and bytes repeat exactly, so they are facts about the two builds. They are shown and never fail a run: a
  // longer prompt is often the point of a change.
  {
    name: "warm turn: model request bytes",
    unit: "bytes",
    decides: false,
    tolerance: 0,
    read: warm(({ requests }) => requests.reduce((sum, { bytes }) => sum + bytes, 0)),
  },
  {
    name: "warm turn: web socket bytes",
    unit: "bytes",
    decides: false,
    tolerance: 200,
    read: warm(({ socketBytes }) => socketBytes),
  },
  {
    name: "streamed turn: question to first text",
    unit: "ms",
    decides: false,
    tolerance: 10,
    read: ({ streamed }) => streamed.map(({ firstTextMs }) => firstTextMs),
  },
  {
    name: "session check, agent not woken",
    unit: "ms",
    decides: false,
    tolerance: 2,
    read: ({ sessionCheckMs }) => sessionCheckMs,
  },
  // One value per round: far too few to decide by.
  {
    name: "fresh: harness and workerd process start",
    unit: "ms",
    decides: false,
    tolerance: 50,
    read: ({ processStartMs }) => [processStartMs],
  },
  {
    name: "fresh: first request, Worker start",
    unit: "ms",
    decides: false,
    tolerance: 20,
    read: ({ workerStartMs }) => [workerStartMs],
  },
  {
    name: "fresh: connect to first snapshot, agent start",
    unit: "ms",
    decides: false,
    tolerance: 20,
    read: ({ firstSnapshotMs }) => [firstSnapshotMs],
  },
  {
    name: "fresh: first turn",
    unit: "ms",
    decides: false,
    tolerance: 20,
    read: ({ first }) => [first.completeMs],
  },
];

/** Nobody measured these. Listed in every report, so a missing number is never read as zero. */
export const UNAVAILABLE = [
  "CPU time",
  "storage rows read and written",
  "memory",
  "P99 (needs far more samples)",
  "reconnects and idle periods",
  "deployed Cloudflare, real network and live model providers",
] as const;
