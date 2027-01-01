/** What one sample measures, and what `run.ts` and `sample.ts` hand each other. */
import type { CaseId, Fault } from "./cases.ts";
import type { TurnSample } from "./session.ts";

/** Fixed, so two people never measure different things. The answer's pause outlasts MiPi's 100 ms view throttle. */
export const PROTOCOL = {
  warmupTurns: 5,
  measuredTurns: 20,
  streamedTurns: 5,
  streamGapMs: 200,
  sessionChecks: 20,
} as const;

export type SampleSpec = {
  readonly dist: string;
  readonly caseId: CaseId;
  readonly fault: Fault;
  readonly out: string;
};

export type Measured = {
  readonly processStartMs: number;
  readonly workerStartMs: number;
  readonly firstSnapshotMs: number;
  readonly startingConversations: number;
  readonly first: TurnSample;
  readonly warmup: readonly TurnSample[];
  readonly warm: readonly TurnSample[];
  readonly streamed: readonly TurnSample[];
  readonly sessionCheckMs: readonly number[];
  /** The plug's first handshake and tool list, asked for from Settings. Only for a case with a plug. */
  readonly plugConnect?: { readonly ms: number; readonly wire: readonly string[] };
  /** workerd's CPU time, all threads: until the first snapshot, and per warm turn. Linux only. */
  readonly cpu?: { readonly startMs: number; readonly warmTurnMs: number };
};
