/**
 * Runs every control and says whether the lab still tells them apart. One command, no choices to make:
 *   node verify.ts --mipi <checkout> --base <dist> --head <dist> --out <folder>
 * Exit 0 when every control gave the expected outcome.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
const { values: v } = parseArgs({ options: { mipi: { type: "string" }, base: { type: "string" }, head: { type: "string" }, out: { type: "string" } } });
if (!v.mipi || !v.base || !v.head || !v.out) throw new Error("--mipi, --base, --head and --out are needed.");
mkdirSync(v.out, { recursive: true });
// An identical pair may be withheld on a noisy machine; it must never be called faster, slower or invalid.
const controls: [name: string, args: string[], expected: string[]][] = [
  ["1-identical", ["--fault", "none"], ["no regression", "withheld"]],
  ["2-identical", ["--fault", "none"], ["no regression", "withheld"]],
  ["3-identical", ["--fault", "none"], ["no regression", "withheld"]],
  ["4-delay-50ms", ["--fault", "delay", "--delay", "50"], ["regressed"]],
  ["5-extra-request", ["--fault", "extra-request"], ["invalid"]],
  ["6-missing-output", ["--fault", "missing-output"], ["invalid"]],
  ["7-wrong-answer", ["--fault", "wrong-answer"], ["invalid"]],
];
let failed = 0;
for (const [name, args, expected] of controls) {
  const out = join(v.out, `${name}.json`);
  const ran = spawnSync(process.execPath, [join(import.meta.dirname, "run.ts"), "--mipi", v.mipi, "--base", v.base, "--head", v.head, ...args, "--out", out], { encoding: "utf8" });
  const report = JSON.parse(readFileSync(out, "utf8"));
  const requests = report.metrics.find((m: any) => m.name === "warm turn: model requests");
  const ok = expected.includes(report.outcome) && !report.metrics.some((m: any) => m.decides && m.verdict === "improved") && (name !== "5-extra-request" || requests.paired.median === 1);
  if (!ok) failed += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: ${report.outcome} (expected ${expected.join(" or ")})\n${ran.stdout}`);
}
console.log(failed === 0 ? "Every control behaved." : `${failed} controls did not behave.`);
process.exitCode = failed === 0 ? 0 : 1;
