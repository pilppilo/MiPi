import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { seedStorageBenchmark, seedStorageWriteBenchmark, STORAGE_READ_BENCHMARKS, STORAGE_WRITE_BENCHMARKS } from "@earendil-works/pi-durable/testing";
import { expect, it } from "vitest";
it("runs Pi Durable's published storage scenarios on Durable Object SQLite", async () => {
  const rows = await runInDurableObject(env.AGENT.getByName("lab-storage"), async (_i, state) => {
    const storage = await openDurableObjectSqliteStorage(state.storage, { prefix: "lab_" });
    const data = await seedStorageBenchmark(storage);
    const out: object[] = [];
    const time = async (name: string, runs: number, one: () => Promise<number>, want: number) => {
      const ms: number[] = [];
      for (let i = 0; i < runs; i++) { const t = performance.now(); const got = await one(); ms.push(performance.now() - t); expect(got).toBe(want); }
      ms.sort((a, b) => a - b); out.push({ name, runs, medianMs: ms[runs >> 1], minMs: ms[0], maxMs: ms.at(-1) });
    };
    for (const s of STORAGE_READ_BENCHMARKS) await time(s.name, 50, () => s.run(storage, data), s.expected(data));
    const w = await openDurableObjectSqliteStorage(state.storage, { prefix: "labw_" });
    await seedStorageWriteBenchmark(w);
    for (const s of STORAGE_WRITE_BENCHMARKS) await time(s.name, 50, () => s.run(w), s.expected);
    return out;
  });
  await env.FIXTURES.fetch("http://x/lab.json", { method: "PUT", body: JSON.stringify(rows, null, 1) });
}, 120_000);
