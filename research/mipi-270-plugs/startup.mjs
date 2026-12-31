// Worker startup CPU: `wrangler check startup`, 10 AB/BA pairs. Active time in the profile (everything but idle).
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { intervalOf } from "/home/claude/mcp/bench/interval.ts";
const root = "/tmp/mipi-bench/";
const arms = { base: root + "629c849270e67a4da5b181830c92ca61257dc87d-a", head: root + "38640cd11628bb39d46d8db878f92f4dbf7e5c64-a" };
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/proxy/i.test(k)));
Object.assign(env, { WRANGLER_SEND_METRICS: "false", CLOUDFLARE_CF_FETCH_ENABLED: "false" });
const one = (arm) => {
  const out = `/home/claude/st/${arm}.cpuprofile`; rmSync(out, { force: true });
  execFileSync("/home/claude/mcp/node_modules/.bin/wrangler", ["check", "startup", "--cwd", arms[arm], "--outfile", out], { env, stdio: "pipe" });
  const p = JSON.parse(readFileSync(out, "utf8")); const names = new Map(p.nodes.map((n) => [n.id, n.callFrame.functionName]));
  let active = 0, gc = 0, program = 0;
  p.samples.forEach((id, i) => { const n = names.get(id), d = p.timeDeltas[i]; if (n === "(idle)") return; active += d; if (n === "(garbage collector)") gc += d; if (n === "(program)") program += d; });
  return { activeMs: active / 1000, gcMs: gc / 1000, programMs: program / 1000 };
};
const rows = [];
for (let r = 1; r <= 10; r++) { const o = r % 2 ? ["base", "head"] : ["head", "base"]; const row = { round: r }; for (const a of o) row[a] = one(a); rows.push(row); }
const med = (v) => intervalOf(v).median;
const out = { tool: "wrangler check startup 4.171.0", base: "629c849", head: "38640cd", baseMedianMs: med(rows.map((r) => r.base.activeMs)), headMedianMs: med(rows.map((r) => r.head.activeMs)), change: intervalOf(rows.map((r) => r.head.activeMs - r.base.activeMs)), changeWithoutProgram: intervalOf(rows.map((r) => r.head.activeMs - r.head.programMs - r.base.activeMs + r.base.programMs)), rows };
writeFileSync("/home/claude/mcp/.bench/results/startup-cpu.json", JSON.stringify(out, null, 1) + "\n");
console.log(JSON.stringify({ ...out, rows: rows.map((r) => [r.base.activeMs, r.head.activeMs, r.base.programMs, r.head.programMs].map((x) => +x.toFixed(1))) }, null, 1));
