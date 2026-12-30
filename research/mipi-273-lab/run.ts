/**
 * The lab's paired comparison (MIPI-273). Every round runs both arms, AB then BA, each in a fresh Node process and a
 * fresh workerd; the parent only spawns and judges. Raw samples are kept whatever the verdict.
 *
 *   node run.ts --mipi <checkout> --base <dist> --head <dist> --fault none|delay|extra-request|missing-output|wrong-answer
 *               [--delay 50] [--rounds 6] [--warmup 5] [--turns 20] --out <file.json>
 *
 * Exit: 0 nothing got worse, 1 regressed or invalid, 2 withheld.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { cpus, loadavg, platform, release, tmpdir, totalmem } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { gzipSync } from "node:zlib";
import { decide, intervalOf } from "./interval.ts";
import { compareBench, type Round } from "./vendor/verdict.ts";
import { type BenchResult, type Metric, summary, type Threshold, type Unit } from "./vendor/metric.ts";

const run = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const { values: v } = parseArgs({ options: { mipi: { type: "string" }, base: { type: "string" }, head: { type: "string" }, fault: { type: "string", default: "none" },
  delay: { type: "string", default: "50" }, rounds: { type: "string", default: "6" }, warmup: { type: "string", default: "5" }, turns: { type: "string", default: "20" }, out: { type: "string" } } });
if (!v.mipi || !v.base || !v.head || !v.out) throw new Error("--mipi, --base, --head and --out are needed.");
const repo = resolve(v.mipi);
const git = async (...args: string[]) => (await run("git", ["-C", repo, ...args])).stdout.trim();
const files = async (dist: string) => (await readdir(join(dist, "mipi"), { recursive: true })).filter((f) => f.endsWith(".js")).sort();
async function build(dist: string) {
  const hash = createHash("sha256"); let raw = 0, gzip = 0;
  for (const file of await files(dist)) { const bytes = await readFile(join(dist, "mipi", file)); hash.update(file).update(bytes); raw += bytes.length; gzip += gzipSync(bytes).length; }
  return { sha256: hash.digest("hex"), rawBytes: raw, gzipBytes: gzip };
}
const lock = await readFile(join(repo, "pnpm-lock.yaml"), "utf8");
const version = (name: string) => new RegExp(`^  '?${name}@([^:('"]+)`, "m").exec(lock)?.[1] ?? "unknown";
const arms = { base: { dist: resolve(v.base), fault: "none" }, head: { dist: resolve(v.head), fault: v.fault } } as const;
const builds = { base: await build(arms.base.dist), head: await build(arms.head.dist) };
const tmp = await mkdtemp(join(tmpdir(), "mipi-bench-"));
const samples: any[] = [];
const started = new Date().toISOString();
const env = { ...process.env, CLOUDFLARE_CF_FETCH_ENABLED: "false" } as NodeJS.ProcessEnv;
for (const name of ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"]) delete env[name];
for (let round = 1; round <= Number(v.rounds); round++) {
  const order = round % 2 === 1 ? (["base", "head"] as const) : (["head", "base"] as const);
  for (const [position, arm] of order.entries()) {
    const out = join(tmp, `${round}-${arm}.json`);
    const load = loadavg()[0];
    const spec = { repo, dist: arms[arm].dist, fault: arms[arm].fault, delayMs: Number(v.delay), warmup: Number(v.warmup), turns: Number(v.turns), out };
    try {
      await run(process.execPath, [join(here, "sample.ts"), JSON.stringify(spec)], { env, timeout: 300_000 });
      samples.push({ round, arm, position, load, status: "ran", ...JSON.parse(await readFile(out, "utf8")) });
    } catch (error) { samples.push({ round, arm, position, load, status: "failed", error: String(error).slice(0, 2000) }); }
  }
  console.error(`round ${round}/${v.rounds} ${order.join(" then ")}`);
}
await rm(tmp, { recursive: true, force: true });

// Validity first: a fast wrong answer is never a speedup.
const invalid: string[] = [];
for (const s of samples) {
  if (s.status !== "ran") { invalid.push(`round ${s.round} ${s.arm}: the run failed`); continue; }
  const measured = [s.cold, ...s.warmup, ...s.turns];
  const bad = measured.filter((t: any) => t.status !== "ok" || !t.answerOk).length;
  if (bad > 0) invalid.push(`round ${s.round} ${s.arm}: ${bad} of ${measured.length} turns failed or gave the wrong answer`);
  if (s.refused.length > 0) invalid.push(`round ${s.round} ${s.arm}: unexpected outbound ${s.refused[0]}`);
}
const behavior = (arm: string) => JSON.stringify([...new Set(samples.filter((s) => s.arm === arm && s.status === "ran").flatMap((s) => s.turns.map((t: any) => `${t.toolsOffered} tools offered, ${t.toolCalls} called`)))].sort());
if (behavior("base") !== behavior("head")) invalid.push(`tool counts differ: base ${behavior("base")}, head ${behavior("head")}`);

const relative = (share: number): Threshold => ({ kind: "relative", share });
const absolute = (amount: number): Threshold => ({ kind: "absolute", amount });
const defs: { name: string; unit: Unit; threshold: Threshold; tolerance: number; decides: boolean; read: (s: any) => number[] }[] = [
  { name: "warm turn: send to stored answer", unit: "ms", threshold: relative(0.1), tolerance: 5, decides: true, read: (s) => s.turns.map((t: any) => t.completeMs) },
  { name: "warm turn: send to provider request", unit: "ms", threshold: relative(0.1), tolerance: 5, decides: true, read: (s) => s.turns.map((t: any) => t.providerMs) },
  { name: "warm turn: model requests", unit: "count", threshold: absolute(0), tolerance: 0, decides: true, read: (s) => s.turns.map((t: any) => t.modelRequests) },
  { name: "warm turn: request body", unit: "bytes", threshold: relative(0.1), tolerance: 500, decides: true, read: (s) => s.turns.map((t: any) => t.requestBytes) },
  { name: "fresh: process start (harness included)", unit: "ms", threshold: relative(0.1), tolerance: 50, decides: false, read: (s) => [s.processStartMs] },
  { name: "fresh: connect to first snapshot", unit: "ms", threshold: relative(0.1), tolerance: 20, decides: false, read: (s) => [s.firstSnapshotMs] },
  { name: "fresh: first turn", unit: "ms", threshold: relative(0.1), tolerance: 20, decides: false, read: (s) => [s.cold.completeMs] },
];
const finite = (values: number[]) => values.filter(Number.isFinite);
const metric = (def: (typeof defs)[number], s: any): Metric[] => {
  const values = finite(def.read(s));
  return values.length === 0 ? [] : [{ name: def.name, unit: def.unit, better: "lower", ...summary(values), threshold: def.threshold }];
};
const result = (s: any): BenchResult => ({ format: 1, bench: "turn", args: [], node: process.versions.node, machine: "lab", quick: false, startedAt: started, load: { start: [0, 0, 0], end: [0, 0, 0] }, metrics: defs.flatMap((d) => metric(d, s)) });
const pairs = Array.from({ length: Number(v.rounds) }, (_, i) => {
  const of = (arm: string) => samples.find((s) => s.round === i + 1 && s.arm === arm && s.status === "ran");
  return { base: of("base"), head: of("head") };
});
const upstream = compareBench("turn", pairs.map(({ base, head }): Round => ({ ...(base ? { base: result(base) } : {}), ...(head ? { head: result(head) } : {}) })));
const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length;
const median = (values: number[]) => { const s = values.toSorted((a, b) => a - b); return s.length % 2 ? s[(s.length - 1) / 2]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2; };
const p95 = (values: number[]) => values.toSorted((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1]!;
const metrics = defs.map((def) => {
  const complete = pairs.filter(({ base, head }) => base && head && finite(def.read(base)).length > 0 && finite(def.read(head)).length > 0);
  const interval = intervalOf(complete.map(({ base, head }) => median(finite(def.read(head))) - median(finite(def.read(base)))));
  const side = (arm: string) => { const all = finite(samples.filter((s) => s.arm === arm && s.status === "ran").flatMap(def.read)); return { n: all.length, median: median(all), mean: mean(all), min: Math.min(...all), max: Math.max(...all), ...(all.length >= 100 ? { p95: p95(all) } : {}) }; };
  const row = upstream.find((r) => r.metric === def.name);
  return { name: def.name, unit: def.unit, decides: def.decides, tolerance: def.tolerance, base: side("base"), head: side("head"), paired: interval,
    verdict: invalid.length > 0 ? "invalid" : complete.length < pairs.length ? "withheld" : decide(interval, def.tolerance), roamVerdict: row?.verdict.kind, roamChange: row?.change };
});
const deciding = metrics.filter((m) => m.decides);
const outcome = invalid.length > 0 ? "invalid" : deciding.some((m) => m.verdict === "regressed") ? "regressed" : deciding.some((m) => m.verdict === "withheld") ? "withheld" : "no regression";
const report = {
  schema: "mipi-bench/1", kind: "compare", startedAt: started, finishedAt: new Date().toISOString(), command: process.argv.slice(2),
  protocol: { rounds: Number(v.rounds), order: "AB, BA alternating", warmupTurns: Number(v.warmup), measuredTurns: Number(v.turns), fixture: "purpose bot Garden; Bench question <n>? -> Bench answer <n>", delayMs: v.fault === "delay" ? Number(v.delay) : 0 },
  source: { commit: await git("rev-parse", "HEAD"), dirty: (await git("status", "--porcelain")) !== "" },
  environment: { node: process.versions.node, platform: platform(), release: release(), cpu: cpus()[0]?.model, cores: cpus().length, memoryBytes: totalmem(), wrangler: version("wrangler"), workerd: version("workerd"), piDurable: version("@earendil-works/pi-durable"), network: "none: mocked in-process" },
  arms: { base: { ...arms.base, build: builds.base }, head: { ...arms.head, build: builds.head } },
  unavailable: ["CPU time", "storage rows read and written", "time to first token (the mock answers in one burst)", "P99"],
  outcome, invalid, metrics, samples,
};
await writeFile(v.out, `${JSON.stringify(report, null, 1)}\n`);
const f = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1));
console.log(`fault=${v.fault} outcome=${outcome}`);
for (const line of invalid.slice(0, 4)) console.log(`  INVALID ${line}`);
console.log("| metric | base | head | paired median [interval] | lab verdict | Roam rule |\n| --- | --- | --- | --- | --- | --- |");
for (const m of metrics) console.log(`| ${m.name}${m.decides ? "" : " *"} | ${f(m.base.median)} | ${f(m.head.median)} | ${f(m.paired.median)} [${f(m.paired.low)}, ${f(m.paired.high)}] ${m.unit} | ${m.verdict} | ${m.roamVerdict} |`);
console.log("* shown, never decides");
process.exitCode = outcome === "no regression" ? 0 : outcome === "withheld" ? 2 : 1;
