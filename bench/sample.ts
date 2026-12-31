/**
 * One arm of one round, in a Node process and a workerd of its own: `node bench/sample.ts <spec as JSON>`. Writes what
 * it measured to `spec.out`, turns that went wrong included. `run.ts` starts it; nobody runs it by hand.
 */
import { writeFile } from "node:fs/promises";
import { CASES } from "./cases.ts";
import { type Measured, PROTOCOL, type SampleSpec } from "./protocol.ts";
import { openSession } from "./session.ts";

const spec = JSON.parse(process.argv[2]!) as SampleSpec;
const session = await openSession(spec.dist, CASES[spec.caseId], spec.fault);
const times = async <T>(count: number, one: () => Promise<T>): Promise<T[]> => {
  const all: T[] = [];
  for (let i = 0; i < count; i++) all.push(await one());
  return all;
};
const measured: Measured = {
  processStartMs: session.processStartMs,
  workerStartMs: session.workerStartMs,
  firstSnapshotMs: session.firstSnapshotMs,
  startingConversations: session.startingConversations,
  first: await session.runTurn(),
  warmup: await times(PROTOCOL.warmupTurns, () => session.runTurn()),
  warm: await times(PROTOCOL.measuredTurns, () => session.runTurn()),
  streamed: await times(PROTOCOL.streamedTurns, () =>
    session.runTurn({ gapMs: PROTOCOL.streamGapMs }),
  ),
  sessionCheckMs: await times(PROTOCOL.sessionChecks, session.checkSession),
};
await writeFile(spec.out, JSON.stringify(measured));
await session.close();
process.exit(0);
