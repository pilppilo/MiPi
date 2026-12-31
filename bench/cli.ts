/**
 * MiPi Bench (MIPI-263): did a change make MiPi slower, bigger or chattier? How to use it is in bench/README.md.
 *
 *   pnpm bench doctor
 *   pnpm bench verify
 *   pnpm bench quick   [--base origin/main] [--head HEAD] [--case garden-plain]
 *   pnpm bench plugs   --base <ref> [--head HEAD] [--out <file.json>]
 *   pnpm bench upgrade --base <ref> [--head HEAD] [--one-way] [--out <file.json>]
 *   pnpm bench compare --base <ref> [--head HEAD] [--case garden-plain] [--rounds 10] [--out <file.json>]
 *
 * Exit: 0 no regression (or every check passed), 1 regressed, invalid or an error, 2 withheld.
 */
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { buildCommit, git, resolveCommit } from "./build.ts";
import { killRunning, runNode } from "./child.ts";
import { type CaseId, CASES, isCaseId } from "./cases.ts";
import { controlProblems, CONTROLS, ROUNDS } from "./controls.ts";
import { MIN_PAIRS } from "./interval.ts";
import { WARM_TOLERANCE_MS } from "./metrics.ts";
import {
  floorOf,
  forgetNoise,
  LOCAL,
  MAX_FLOOR_MS,
  readTolerance,
  saveNoise,
  toleranceFor,
} from "./noise.ts";
import { renderReport } from "./report.ts";
import { type CheckSpec, type Finding, renderFindings } from "./plug-checks.ts";
import { renderUpgrade, type UpgradeSpec, type UpgradeStep } from "./upgrade-checks.ts";
import {
  compareBuilds,
  environment,
  judge,
  machineLoad,
  offlineEnvironment,
  type Report,
  type Sample,
} from "./run.ts";

const WINDOWS = process.platform === "win32";

const markdownOf = (path: string): string => path.replace(/(\.json)?$/, ".md");

/**
 * Where a report goes. Opened before anything is built, so a run never ends with nowhere to write, and never over a file
 * that is there. Each sample is added to `<file>.partial.jsonl` as it ends; the finished report replaces that.
 */
function openReport(file: string) {
  const path = resolve(file);
  const partial = `${path}.partial.jsonl`;
  for (const taken of [path, markdownOf(path)])
    if (existsSync(taken)) throw new Error(`${taken} exists. Choose another --out.`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(partial, "", { flag: "wx" });
  return {
    keep: (sample: Sample) => appendFileSync(partial, `${JSON.stringify(sample)}\n`),
    save: (report: Report) => {
      writeFileSync(path, `${JSON.stringify(report, null, 1)}\n`, { flag: "wx" });
      writeFileSync(markdownOf(path), renderReport(report), { flag: "wx" });
      rmSync(partial);
    },
    /** For a run that failed: the partial file goes only when it holds no sample. */
    discard: () => {
      if (readFileSync(partial, "utf8") === "") rmSync(partial);
    },
  };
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
  let delayed: Report | undefined;
  let failed = 0;
  for (const control of CONTROLS) {
    console.error(control.name);
    const file = openReport(join(folder, `${control.name}.json`));
    const report = await compareBuilds({
      kind: "verify",
      keep: file.keep,
      base,
      head,
      caseId: control.caseId,
      rounds: control.rounds,
      warmToleranceMs: WARM_TOLERANCE_MS,
      noise: `${WARM_TOLERANCE_MS} ms for a warm turn, provisional`,
      headFault: control.fault,
    });
    file.save(report);
    if (control.fault.kind === "delay") delayed = report;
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
  const toleranceMs = toleranceFor(floorMs);
  const refuse = (why: string): false => {
    forgetNoise();
    console.log(`${why} Don't trust a comparison here.`);
    return false;
  };
  if (failed > 0) return refuse(`${failed} of ${CONTROLS.length} controls failed.`);
  if (floorMs > MAX_FLOOR_MS)
    return refuse(
      `Identical builds were up to ${floorMs.toFixed(1)} ms apart, and more than ${MAX_FLOOR_MS} ms is too noisy. Close other programs and run it again.`,
    );
  // The known wait must still be found at the tolerance `compare` will use, not only at the one it was run with.
  if (
    delayed === undefined ||
    judge(delayed.samples, delayed.protocol.rounds, toleranceMs).outcome !== "regressed"
  )
    return refuse(`At this host's tolerance of ${toleranceMs} ms the known wait isn't found.`);
  saveNoise(await environment(), floorMs);
  console.log(
    `All ${CONTROLS.length} controls passed. Identical builds were up to ${floorMs.toFixed(1)} ms apart, so this host's tolerance is ${toleranceMs} ms.`,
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
  const out = options.out ?? join(LOCAL, "results", `${stamp()}-${kind}.json`);
  const commits = [options.base, options.head].map(resolveCommit);
  const file = openReport(out);
  let report: Report;
  try {
    // Both before any timing, so neither arm runs beside a build. One commit twice still gets two builds of its own.
    const base = buildCommit(options.base);
    const head = buildCommit(options.head, commits[0] === commits[1] ? "b" : "a");
    const { warmToleranceMs, noise } = readTolerance(await environment());
    report = await compareBuilds({
      kind,
      keep: file.keep,
      base,
      head,
      caseId: options.caseId,
      rounds: options.rounds,
      warmToleranceMs,
      noise,
    });
  } catch (error) {
    file.discard();
    throw error;
  }
  file.save(report);
  console.log(renderReport(report));
  console.log(`Raw samples: ${resolve(out)}`);
  if (report.outcome === "invalid") return 1;
  if (kind === "quick") return 0;
  return report.outcome === "regressed" ? 1 : report.outcome === "withheld" ? 2 : 0;
}

/** What both builds do with a plug when things go wrong (`plug-checks.ts`). Untimed: no verdict on speed. */
async function plugs(baseRef: string, headRef: string, out: string | undefined): Promise<number> {
  const file = resolve(out ?? join(LOCAL, "results", `${stamp()}-plugs.json`));
  if (existsSync(file) || existsSync(markdownOf(file)))
    throw new Error(`${file} exists. Choose another --out.`);
  const arms = [];
  for (const [i, ref] of [baseRef, headRef].entries()) {
    const build = buildCommit(
      ref,
      i === 1 && resolveCommit(baseRef) === resolveCommit(ref) ? "b" : "a",
    );
    console.error(`${ref} (${build.commit.slice(0, 7)})`);
    const spec: CheckSpec = {
      dist: build.dist,
      out: join(LOCAL, `plugs-${process.pid}-${i}.json`),
    };
    mkdirSync(LOCAL, { recursive: true });
    try {
      await runNode(
        [join(import.meta.dirname, "plug-sample.ts"), JSON.stringify(spec)],
        offlineEnvironment(),
        300_000,
      );
      const findings = JSON.parse(readFileSync(spec.out, "utf8")) as Finding[];
      arms.push({ name: `${ref} (${build.commit.slice(0, 7)})`, build, findings });
    } finally {
      rmSync(spec.out, { force: true });
    }
  }
  const [base, head] = arms as [(typeof arms)[0], (typeof arms)[0]];
  const report = renderFindings(base, head);
  mkdirSync(dirname(file), { recursive: true });
  const harness = { commit: git("rev-parse", "HEAD"), dirty: git("status", "--porcelain") !== "" };
  writeFileSync(
    file,
    `${JSON.stringify({ schema: "mipi-bench-plugs/1", harness, environment: await environment(), base, head }, null, 1)}\n`,
    { flag: "wx" },
  );
  writeFileSync(markdownOf(file), report, { flag: "wx" });
  console.log(report);
  console.log(`Report: ${file}`);
  return arms.some(({ findings }) => findings.some(({ problems }) => problems.length > 0)) ? 1 : 0;
}

/** Whether plugs survive base → head → base → head on one stored database (`upgrade-checks.ts`). Untimed. */
async function upgrade(
  baseRef: string,
  headRef: string,
  oneWay: boolean,
  out: string | undefined,
): Promise<number> {
  const file = resolve(out ?? join(LOCAL, "results", `${stamp()}-upgrade.json`));
  if (existsSync(file) || existsSync(markdownOf(file)))
    throw new Error(`${file} exists. Choose another --out.`);
  const base = buildCommit(baseRef);
  const head = buildCommit(headRef);
  mkdirSync(LOCAL, { recursive: true });
  const spec: UpgradeSpec = {
    base: base.dist,
    head: head.dist,
    oneWay,
    out: join(LOCAL, `upgrade-${process.pid}.json`),
  };
  let steps: UpgradeStep[];
  try {
    await runNode(
      [join(import.meta.dirname, "upgrade-sample.ts"), JSON.stringify(spec)],
      offlineEnvironment(),
      300_000,
    );
    steps = JSON.parse(readFileSync(spec.out, "utf8")) as UpgradeStep[];
  } finally {
    rmSync(spec.out, { force: true });
  }
  const nameOf = ({ ref, commit }: typeof base) => `${ref} (${commit.slice(0, 7)})`;
  const report = renderUpgrade({ base: nameOf(base), head: nameOf(head), oneWay }, steps);
  mkdirSync(dirname(file), { recursive: true });
  const harness = { commit: git("rev-parse", "HEAD"), dirty: git("status", "--porcelain") !== "" };
  writeFileSync(
    file,
    `${JSON.stringify({ schema: "mipi-bench-upgrade/1", harness, environment: await environment(), base, head, oneWay, steps }, null, 1)}\n`,
    { flag: "wx" },
  );
  writeFileSync(markdownOf(file), report, { flag: "wx" });
  console.log(report);
  console.log(`Report: ${file}`);
  return steps.length === 0 || steps.some(({ problems }) => problems.length > 0) ? 1 : 0;
}

async function main(): Promise<number> {
  // `pnpm bench -- compare` passes the dashes on.
  const argv = process.argv.slice(2);
  const { positionals, values } = parseArgs({
    args: argv[0] === "--" ? argv.slice(1) : argv,
    allowPositionals: true,
    options: {
      base: { type: "string" },
      head: { type: "string" },
      case: { type: "string" },
      rounds: { type: "string" },
      out: { type: "string" },
      "one-way": { type: "boolean" },
    },
  });
  const [command, ...extra] = positionals;
  if (extra.length > 0) throw new Error(`Unexpected: ${extra.join(" ")}`);
  // An option that would be ignored is refused, so nobody reads a run as something it wasn't.
  const TAKES: Record<string, readonly string[]> = {
    doctor: [],
    verify: [],
    quick: ["base", "head", "case", "out"],
    compare: ["base", "head", "case", "rounds", "out"],
    plugs: ["base", "head", "out"],
    upgrade: ["base", "head", "one-way", "out"],
  };
  const takes = TAKES[command ?? ""] ?? [];
  const ignored = Object.keys(values).filter((name) => !takes.includes(name));
  if (command !== undefined && Object.hasOwn(TAKES, command) && ignored.length > 0)
    throw new Error(`${command} takes no --${ignored.join(", --")}.`);
  const caseId = values.case ?? "garden-plain";
  if (!isCaseId(caseId))
    throw new Error(`No case "${caseId}". There are ${Object.keys(CASES).join(" and ")}.`);
  const shared = { head: values.head ?? "HEAD", caseId, out: values.out };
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
      const rounds = Number(values.rounds ?? ROUNDS);
      // An even number, so each order runs as often as the other.
      if (!Number.isInteger(rounds) || rounds < MIN_PAIRS || rounds % 2 !== 0 || rounds > 100)
        throw new Error(`--rounds is an even number from ${MIN_PAIRS} to 100.`);
      return compare("compare", { ...shared, base: values.base, rounds });
    }
    case "plugs":
      if (values.base === undefined) throw new Error("plugs needs --base <ref>.");
      return plugs(values.base, shared.head, shared.out);
    case "upgrade":
      if (values.base === undefined) throw new Error("upgrade needs --base <ref>.");
      return upgrade(values.base, shared.head, values["one-way"] === true, shared.out);
    default:
      throw new Error(
        "Use one of: doctor, verify, quick, compare, plugs, upgrade. See bench/README.md.",
      );
  }
}

// Stopped by hand: end the running sample too. What was measured stays in the partial file.
for (const [signal, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
] as const)
  process.on(signal, () => {
    killRunning();
    process.exit(code);
  });

try {
  process.exitCode = await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
