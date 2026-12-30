/** Writes `vendor/` from a pinned pi checkout: `node vendor.ts <pi checkout>`. Refuses any other commit. */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const SHA = "6549fef836a13f6e9e8a073761c809616e5dd19a";
const pi = process.argv[2]!;
if (execFileSync("git", ["-C", pi, "rev-parse", "HEAD"], { encoding: "utf8" }).trim() !== SHA) throw new Error(`Check out ${SHA} first.`);
const read = (path: string) => readFileSync(join(pi, "apps/roam/bench", path), "utf8");
const from = (path: string, change: string) => `// Adapted from earendil-works/pi apps/roam/bench/${path} @ ${SHA.slice(0, 7)}, MIT © 2026 Earendil Inc. (see LICENSE-pi.txt)\n// Lab change: ${change}\n`;
const slice = (text: string, start: string, end: string) => { const at = text.indexOf(start), to = text.indexOf(end, at); if (at < 0 || to < 0) throw new Error(`Upstream moved: ${start}`); return text.slice(at, to); };
mkdirSync("vendor", { recursive: true });
const result = read("support/result.ts");
writeFileSync("vendor/metric.ts", from("support/result.ts", "only the types and `summary`; the recorder needs memory.ts, which imports Roam's server.") +
  slice(result, "/** What a metric counts in. */", "/** A metric's options") + slice(result, "/** The median (the upper middle", "/** `bytes` in MiB. */"));
writeFileSync("vendor/verdict.ts", from("compare/verdict.ts", "one import path.") + read("compare/verdict.ts").replace("../support/result.ts", "./metric.ts"));
writeFileSync("vendor/verdict.test.ts", from("test/verdict.test.ts", "two import paths.") + read("test/verdict.test.ts").replace("../compare/verdict.ts", "./verdict.ts").replace("../support/result.ts", "./metric.ts"));
writeFileSync("vendor/LICENSE-pi.txt", readFileSync(join(pi, "LICENSE")));
