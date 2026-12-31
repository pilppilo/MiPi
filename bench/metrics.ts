/** What the bench reports of a sample, and which of it decides. */
import type { Measured } from "./protocol.ts";
import type { TurnSample } from "./session.ts";
import type { MetricDefinition } from "./verdict.ts";

export type Metric = MetricDefinition & {
  readonly read: (sample: Measured) => readonly (number | null)[];
  /** How a sample's values become the round's one value. Their median, unless it says otherwise. */
  readonly combine?: (values: readonly number[]) => number;
  /** Left out of a report whose case doesn't have it. Absent: every case does. */
  readonly needs?: "tool" | "plug" | "cpu";
};

/** Provisional (MIPI-263): a warm turn may differ this much without being called a change. A noisier host raises it. */
export const WARM_TOLERANCE_MS = 5;

const warm = (read: (turn: TurnSample) => number | null) => (sample: Measured) =>
  sample.warm.map(read);

const SLOWEST = 5;
const mean = (values: readonly number[]): number =>
  values.reduce((sum, value) => sum + value, 0) / values.length;

export const METRICS: readonly Metric[] = [
  {
    name: "warm turn: question to stored answer",
    unit: "ms",
    decides: true,
    tolerance: WARM_TOLERANCE_MS,
    read: warm(({ completeMs }) => completeMs),
  },
  {
    // A median can't see a change that slows fewer than half of the turns.
    name: `warm turn: slowest ${SLOWEST}, question to stored answer`,
    unit: "ms",
    decides: true,
    tolerance: WARM_TOLERANCE_MS,
    read: ({ warm: turns }) =>
      turns.some(({ completeMs }) => completeMs === null)
        ? []
        : turns
            .map(({ completeMs }) => completeMs!)
            .toSorted((a, b) => b - a)
            .slice(0, SLOWEST),
    combine: mean,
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
    name: "warm turn: tool call, first model request to second",
    unit: "ms",
    decides: false,
    tolerance: 2,
    needs: "tool",
    read: warm(({ toolMs }) => toolMs),
  },
  {
    name: "warm turn: requests to the plug",
    unit: "count",
    decides: false,
    tolerance: 0,
    needs: "plug",
    read: warm(({ plugWire }) => plugWire.length),
  },
  {
    name: "warm turn: workerd CPU, this machine's",
    unit: "ms",
    decides: false,
    tolerance: 2,
    needs: "cpu",
    read: ({ cpu }) => [cpu?.warmTurnMs ?? null],
  },
  {
    name: "fresh: workerd CPU to first snapshot, this machine's",
    unit: "ms",
    decides: false,
    tolerance: 20,
    needs: "cpu",
    read: ({ cpu }) => [cpu?.startMs ?? null],
  },
  {
    name: "fresh: plug's first handshake and tool list",
    unit: "ms",
    decides: false,
    tolerance: 5,
    needs: "plug",
    read: ({ plugConnect }) => [plugConnect?.ms ?? null],
  },
  {
    name: "fresh: requests for that",
    unit: "count",
    decides: false,
    tolerance: 0,
    needs: "plug",
    read: ({ plugConnect }) => [plugConnect?.wire.length ?? null],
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
  // One value per round, not a median of many, and mostly the harness and workerd: shown only. A report names those
  // that got worse beside its outcome.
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
  "Cloudflare CPU time (workerd's on this machine is shown on Linux)",
  "storage rows read and written",
  "memory",
  "P99 (needs far more samples)",
  "reconnects and idle periods",
  "deployed Cloudflare, real network and live model providers",
] as const;
