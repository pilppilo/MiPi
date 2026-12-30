/** MiPi's turn as a bench of the unmodified Roam runner: records through Roam's own `result.ts`. */
import { pathToFileURL } from "node:url";
import { openArm } from "./session.ts";
export async function turnBench(delayMs: number) {
  const { LAB_PI, LAB_MIPI, LAB_DIST } = process.env as Record<string, string>;
  const { benchResults } = await import(pathToFileURL(`${LAB_PI}/apps/roam/bench/support/result.ts`).href);
  const results = benchResults("turn");
  const s = await openArm({ repo: LAB_MIPI!, dist: LAB_DIST!, fault: delayMs > 0 ? "delay" : "none", delayMs });
  const cold = await s.oneTurn();
  for (let i = 0; i < 5; i++) await s.oneTurn();
  const turns = [];
  for (let i = 0; i < 20; i++) turns.push(await s.oneTurn());
  if (turns.some((t) => t.status !== "ok" || !t.answerOk)) throw new Error("a turn failed or gave the wrong answer");
  results.time("warm turn: send to stored answer", turns.map((t) => t.completeMs), { cold: cold.completeMs });
  results.count("warm turn: model requests", turns.map((t) => t.modelRequests));
  await results.write();
  await s.close();
  process.exit(0);
}
