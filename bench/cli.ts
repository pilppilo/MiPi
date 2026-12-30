/**
 * MiPi Bench (MIPI-263): did a change make MiPi slower, bigger or chattier? How to use it is in bench/README.md.
 *
 *   pnpm bench doctor
 *   pnpm bench verify
 *   pnpm bench quick   [--base origin/main] [--head HEAD] [--case garden-plain]
 *   pnpm bench compare --base <ref> [--head HEAD] [--case garden-plain] [--rounds 10] [--out <file.json>]
 *
 * Exit: 0 no regression (or every check passed), 1 regressed, invalid or an error, 2 withheld.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { buildCommit, cleanEnvironment, git } from "./build.ts";
import { type CaseId, CASES, isCaseId } from "./cases.ts";
import { controlProblems, CONTROLS, ROUNDS } from "./controls.ts";
import { MIN_PAIRS } from "./interval.ts";
import { WARM_TOLERANCE_MS } from "./metrics.ts";
import { floorOf, LOCAL, readTolerance, saveNoise, toleranceFor } from "./noise.ts";
import { renderReport } from "./report.ts";
import { compareBuilds, environment, machineLoad, type Report } from "./run.ts";

const WINDOWS = process.platform === "win32";

/** Writes the JSON and, beside it, the same report as Markdown. */
function save(report: Report, file: string): void {
  const path = resolve(file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(report, null, 1)}\n`);
  writeFileSync(path.replace(/(\.json)?$/, ".md"), renderReport(report));
}

const stamp = () => new Date().toISOString().replaceAll(/[:.]/g, "-");

async function doctor(): Promise<boolean> {
  const lines: { readonly level: "ok" | "warning" | "problem"; readonly text: string }[] = [];
  const check = (name: string, test: () => string) => {
    try {
      lines.push({ level: "ok", text: `${name}: ${test()}` });
    } catch (error) {
      lines.push({ level: "problem", text: `${name}: ${(error as Error).message.split("\n")[0]}` });
    }
  };
  const run = (command: string, args: readonly string[], shell = false) =>
    execFileSync(command, args, { encoding: "utf8", shell, stdio: ["ignore", "pipe", "pipe"] })
      .trim()
      .split("\n")[0]!;
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    packageManager: string;
  };
  const wantedNode = readFileSync(new URL("../.node-version", import.meta.url), "utf8").trim();
  check("Node", () => {
    const major = wantedNode.replace(/^v/, "").split(".")[0];
    if (process.versions.node.split(".")[0] !== major)
      throw new Error(`${process.versions.node}, but this repository uses Node ${wantedNode}`);
    return process.versions.node;
  });
  check("pnpm", () => {
    const version = run("pnpm", ["--version"], WINDOWS);
    if (`pnpm@${version}` !== pkg.packageManager.split("+")[0])
      throw new Error(`${version}, but package.json wants ${pkg.packageManager}`);
    return version;
  });
  check("git", () => run("git", ["--version"]));
  check("tar", () => run("tar", ["--version"]));
  check("workerd", () => {
    // Wrangler's own copy: the one both arms run on.
    const wrangler = createRequire(createRequire(import.meta.url).resolve("wrangler/package.json"));
    return run((wrangler("workerd") as { default: string }).default, ["--version"]);
  });
  if (git("status", "--porcelain") !== "")
    lines.push({
      level: "warning",
      text: "Uncommitted changes: only commits are built and measured, but the bench itself runs from these files.",
    });
  const load = machineLoad();
  const env = await environment();
  if (load === null)
    lines.push({ level: "warning", text: "This system reports no load. Close other programs." });
  else if (load > env.cores / 4)
    lines.push({
      level: "warning",
      text: `Load is ${load.toFixed(2)} on ${env.cores} cores. Wait until the machine is idle.`,
    });
  const kept = cleanEnvironment();
  const dropped = Object.keys(process.env).filter((name) => !Object.hasOwn(kept, name));
  if (dropped.length > 0)
    lines.push({ level: "ok", text: `Not passed on to a run: ${dropped.join(", ")}` });
  const { calibrated, noise } = readTolerance(env);
  lines.push({ level: calibrated ? "ok" : "warning", text: `Tolerance: ${noise}` });
  for (const { level, text } of lines) console.log(`${level.padEnd(8)}${text}`);
  return lines.every(({ level }) => level !== "problem");
}

/** Every control, with nothing to choose. Measures this host's noise floor on the way. */
async function verify(): Promise<boolean> {
  const base = buildCommit("HEAD", "a");
  const head = buildCommit("HEAD", "b");
  if (base.sha256 !== head.sha256)
    throw new Error("Two builds of one commit differ, so no pair is identical.");
  const folder = join(LOCAL, "results", `${stamp()}-verify`);
  const identical: Report[] = [];
  let failed = 0;
  for (const control of CONTROLS) {
    console.error(control.name);
    const report = await compareBuilds({
      kind: "verify",
      base,
      head,
      caseId: control.caseId,
      rounds: control.rounds,
      warmToleranceMs: WARM_TOLERANCE_MS,
      noise: `${WARM_TOLERANCE_MS} ms for a warm turn, provisional`,
      headFault: control.fault,
    });
    save(report, join(folder, `${control.name}.json`));
    if (control.fault.kind === "none") identical.push(report);
    const problems = controlProblems(control, report);
    if (problems.length > 0) failed += 1;
    const change = report.rows[0]?.change;
    console.log(
      `${problems.length === 0 ? "PASS" : "FAIL"} ${control.name}: ${report.outcome}` +
        (report.outcome === "invalid"
          ? ` (${report.problems[0]})`
          : change === undefined
            ? ""
            : `, warm turn ${change.median.toFixed(1)} ms [${change.low.toFixed(1)}, ${change.high.toFixed(1)}]`) +
        problems.map((problem) => `\n     ${problem}`).join(""),
    );
  }
  const floorMs = floorOf(identical);
  console.log(`\nReports: ${folder}`);
  if (failed > 0) {
    console.log(`${failed} of ${CONTROLS.length} controls failed. Don't trust a comparison here.`);
    return false;
  }
  saveNoise(await environment(), floorMs);
  console.log(
    `All ${CONTROLS.length} controls passed. Identical builds were up to ${floorMs.toFixed(1)} ms apart, so this host's tolerance is ${toleranceFor(floorMs)} ms.`,
  );
  return true;
}

async function compare(
  kind: "compare" | "quick",
  options: {
    readonly base: string;
    readonly head: string;
    readonly caseId: CaseId;
    readonly rounds: number;
    readonly out: string | undefined;
  },
): Promise<number> {
  // Both before any timing, so neither arm runs beside a build.
  const base = buildCommit(options.base);
  // The same commit twice still gets two builds of its own.
  const head = buildCommit(
    options.head,
    git("rev-parse", `${options.head}^{commit}`) === base.commit ? "b" : "a",
  );
  const { warmToleranceMs, noise } = readTolerance(await environment());
  const report = await compareBuilds({
    kind,
    base,
    head,
    caseId: options.caseId,
    rounds: options.rounds,
    warmToleranceMs,
    noise,
  });
  const out = options.out ?? join(LOCAL, "results", `${stamp()}-${kind}.json`);
  save(report, out);
  console.log(renderReport(report));
  console.log(`Raw samples: ${resolve(out)}`);
  if (report.outcome === "invalid") return 1;
  if (kind === "quick") return 0;
  return report.outcome === "regressed" ? 1 : report.outcome === "withheld" ? 2 : 0;
}

async function main(): Promise<number> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      base: { type: "string" },
      head: { type: "string", default: "HEAD" },
      case: { type: "string", default: "garden-plain" },
      rounds: { type: "string", default: String(ROUNDS) },
      out: { type: "string" },
    },
  });
  // `pnpm bench -- compare` passes the dashes on.
  const [command, ...extra] = positionals;
  if (extra.length > 0) throw new Error(`Unexpected: ${extra.join(" ")}`);
  const caseId = values.case;
  if (!isCaseId(caseId))
    throw new Error(`No case "${caseId}". There are ${Object.keys(CASES).join(" and ")}.`);
  const shared = { head: values.head, caseId, out: values.out };
  switch (command) {
    case "doctor":
      return (await doctor()) ? 0 : 1;
    case "verify":
      return (await verify()) ? 0 : 1;
    case "quick":
      return compare("quick", {
        ...shared,
        base: values.base ?? "origin/main",
        rounds: MIN_PAIRS,
      });
    case "compare": {
      if (values.base === undefined) throw new Error("compare needs --base <ref>.");
      const rounds = Number(values.rounds);
      // An even number, so each order runs as often as the other.
      if (!Number.isInteger(rounds) || rounds < MIN_PAIRS || rounds % 2 !== 0 || rounds > 100)
        throw new Error(`--rounds is an even number from ${MIN_PAIRS} to 100.`);
      return compare("compare", { ...shared, base: values.base, rounds });
    }
    default:
      throw new Error("Use one of: doctor, verify, quick, compare. See bench/README.md.");
  }
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
