/** One arm of one round, in its own Node process and its own workerd: prints one JSON object. */
import { writeFile } from "node:fs/promises";
import { openArm, type Fault, type Turn } from "./session.ts";
const spec = JSON.parse(process.argv[2]!) as { repo: string; dist: string; fault: Fault; delayMs: number; warmup: number; turns: number; out: string };
const session = await openArm(spec);
const cold = await session.oneTurn();
const all: Turn[] = [];
for (let i = 0; i < spec.warmup + spec.turns; i++) all.push(await session.oneTurn());
await writeFile(spec.out, JSON.stringify({ processStartMs: session.processStartMs, firstSnapshotMs: session.firstSnapshotMs, cold, warmup: all.slice(0, spec.warmup), turns: all.slice(spec.warmup), refused: session.refused }));
await session.close();
process.exit(0);
