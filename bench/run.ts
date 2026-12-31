/**
 * The paired comparison (MIPI-263). Both commits are built before anything is timed. Every round then runs both arms,
 * AB and BA in turn, each in a fresh Node process and a fresh workerd; this process only starts them and judges. Every
 * sample stays in the report, failed and slow ones too.
 */
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { mkdtemp, readFile } from "node:fs/promises";
import { cpus, loadavg, release, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { type Build, cleanEnvironment, git, lockedVersion } from "./build.ts";
import { runNode } from "./child.ts";
import { type CaseId, CASES, type Fault, SEED } from "./cases.ts";
import { type Interval, median } from "./interval.ts";
import { METRICS, UNAVAILABLE } from "./metrics.ts";
import { type Measured, PROTOCOL, type SampleSpec } from "./protocol.ts";
import type { TurnSample } from "./session.ts";
import { type ModelRequest, modelProblems, offeredProblems } from "./turn.ts";
import {
  type ArmValues,
  compareRounds,
  type MetricDefinition,
  type Outcome,
  outcomeOf,
  type Round,
  type Verdict,
} from "./verdict.ts";

export type ArmName = "base" | "head";

export type Sample = {
  readonly runId: string;
  readonly commit: string;
  readonly case: CaseId;
  readonly arm: ArmName;
  readonly round: number;
  readonly order: "AB" | "BA";
  /** The machine's load just before; null where the system doesn't say (Windows). */
  readonly load: number | null;
} & (
  | { readonly status: "ran"; readonly measured: Measured }
  | { readonly status: "failed"; readonly error: string }
);

export type Side = {
  readonly n: number;
  readonly median: number;
  readonly min: number;
  readonly max: number;
  /** The middle half's width. */
  readonly spread: number;
  /** Only from 100 values on. */
  readonly p95?: number;
};

export type ReportRow = {
  readonly metric: MetricDefinition;
  readonly base?: Side;
  readonly head?: Side;
  readonly change?: Interval;
  /** "invalid": a turn went wrong. "none": a quick run. Neither is a verdict. */
  readonly verdict: Verdict | { readonly kind: "invalid" | "none" };
};

export type Environment = {
  readonly node: string;
  readonly platform: string;
  readonly arch: string;
  readonly release: string;
  readonly cpu: string;
  readonly cores: number;
  readonly memoryBytes: number;
  readonly wrangler: string;
  readonly workerd: string;
  readonly network: string;
};

export type Report = {
  readonly schema: "mipi-bench/1";
  readonly runId: string;
  readonly kind: "compare" | "quick" | "verify";
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly protocol: typeof PROTOCOL & {
    readonly rounds: number;
    readonly order: string;
    readonly case: CaseId;
    readonly seed: number;
    readonly headFault: Fault;
  };
  readonly harness: { readonly commit: string; readonly dirty: boolean };
  readonly environment: Environment;
  /** Where the deciding tolerance comes from. */
  readonly noise: string;
  readonly arms: Readonly<Record<ArmName, Build>>;
  readonly outcome: Outcome | "diagnostic";
  readonly problems: readonly string[];
  readonly notes: readonly string[];
  readonly unavailable: readonly string[];
  readonly rows: readonly ReportRow[];
  readonly samples: readonly Sample[];
};

export async function environment(): Promise<Environment> {
  const lockfile = await readFile(new URL("../pnpm-lock.yaml", import.meta.url), "utf8");
  return {
    node: process.versions.node,
    platform: process.platform,
    arch: process.arch,
    release: release(),
    cpu: cpus()[0]?.model ?? "unknown",
    cores: cpus().length,
    memoryBytes: totalmem(),
    wrangler: lockedVersion(lockfile, "wrangler"),
    workerd: lockedVersion(lockfile, "workerd"),
    network: "none: outbound requests are answered or refused in this process",
  };
}

export const machineLoad = (): number | null =>
  process.platform === "win32" ? null : loadavg()[0]!;

const numbers = (values: readonly (number | null)[]): number[] =>
  values.filter((value): value is number => value !== null);

export function sideOf(values: readonly number[]): Side | undefined {
  if (values.length === 0) return undefined;
  const sorted = values.toSorted((a, b) => a - b);
  const at = (share: number) => sorted[Math.max(0, Math.ceil(sorted.length * share) - 1)]!;
  return {
    n: sorted.length,
    median: median(sorted),
    min: sorted[0]!,
    max: sorted.at(-1)!,
    spread: at(0.75) - at(0.25),
    ...(sorted.length >= 100 ? { p95: at(0.95) } : {}),
  };
}

const turnsOf = ({ first, warmup, warm, streamed }: Measured): TurnSample[] => [
  first,
  ...warmup,
  ...warm,
  ...streamed,
];

/** Every reason not to read the times, over warmup and first turns too. */
export function sampleProblems(samples: readonly Sample[]): string[] {
  const problems: string[] = [];
  const requests: (ModelRequest & { readonly where: string })[] = [];
  for (const sample of samples) {
    const where = `round ${sample.round} ${sample.arm}`;
    if (sample.status === "failed") {
      problems.push(`${where}: the run failed: ${sample.error.slice(0, 300)}`);
      continue;
    }
    const { measured } = sample;
    if (measured.startingConversations !== 1)
      problems.push(
        `${where}: started with ${measured.startingConversations} chats, not a fresh agent`,
      );
    const turns = turnsOf(measured);
    // A handshake may differ between the arms, never between two turns of one.
    const wires = new Set(turns.map(({ plugWire }) => plugWire.join(", ")));
    if (wires.size > 1)
      problems.push(`${where}: turns sent the plug different requests: ${[...wires].join(" | ")}`);
    const bad = turns.filter(({ status }) => status !== "ok");
    if (bad.length > 0)
      problems.push(
        `${where}: ${bad.length} of ${turns.length} turns were wrong; turn ${bad[0]!.turn}: ${bad[0]!.problems.join("; ")}`,
      );
    for (const turn of turns)
      for (const request of turn.requests)
        requests.push({ ...request, where: `${where} turn ${turn.turn}` });
  }
  return [...problems, ...modelProblems(requests), ...offeredProblems(requests)];
}

export function judge(
  samples: readonly Sample[],
  rounds: number,
  warmToleranceMs: number,
): { readonly rows: ReportRow[]; readonly outcome: Outcome; readonly problems: string[] } {
  const problems = sampleProblems(samples);
  const ran = samples.flatMap((sample) => (sample.status === "ran" ? [sample.measured] : []));
  // Judged by the samples, both arms together: one arm that stopped reporting still shows as incomplete.
  const has = {
    tool: ran.some(({ warm }) => warm.some(({ toolMs }) => toolMs !== null)),
    plug: ran.some(({ plugConnect }) => plugConnect !== undefined),
    cpu: ran.some(({ cpu }) => cpu !== undefined),
  };
  const definitions = METRICS.filter(({ needs }) => needs === undefined || has[needs]).map(
    ({ read, combine = median, name, unit, decides, tolerance }) => ({
      read,
      combine,
      metric: {
        name,
        unit,
        decides,
        tolerance: decides && unit === "ms" ? warmToleranceMs : tolerance,
      },
    }),
  );
  const measuredOf = (arm: ArmName, round?: number) =>
    samples.flatMap((sample) =>
      sample.status === "ran" &&
      sample.arm === arm &&
      (round === undefined || sample.round === round)
        ? [sample.measured]
        : [],
    );
  const valuesOf = (arm: ArmName, round: number): ArmValues | undefined => {
    const [measured] = measuredOf(arm, round);
    if (measured === undefined) return undefined;
    return new Map(
      definitions.flatMap(({ metric, read, combine }) => {
        const values = numbers(read(measured));
        return values.length === 0 ? [] : [[metric.name, combine(values)] as const];
      }),
    );
  };
  const paired = Array.from({ length: rounds }, (_, i): Round => {
    const base = valuesOf("base", i + 1);
    const head = valuesOf("head", i + 1);
    return { ...(base ? { base } : {}), ...(head ? { head } : {}) };
  });
  const compared = compareRounds(
    definitions.map(({ metric }) => metric),
    paired,
  );
  const rows = compared.map((row, i): ReportRow => {
    const side = (arm: ArmName) =>
      sideOf(measuredOf(arm).flatMap((m) => numbers(definitions[i]!.read(m))));
    const base = side("base");
    const head = side("head");
    return {
      ...row,
      ...(base ? { base } : {}),
      ...(head ? { head } : {}),
      verdict: problems.length > 0 ? { kind: "invalid" } : row.verdict,
    };
  });
  return { rows, outcome: outcomeOf(compared, problems), problems };
}

/** The Worker's requests go to the mock, so a proxy would only break the local ones. The rest keeps workerd offline. */
export const offlineEnvironment = (): NodeJS.ProcessEnv =>
  Object.fromEntries(
    Object.entries({ ...cleanEnvironment(), CLOUDFLARE_CF_FETCH_ENABLED: "false" }).filter(
      ([name]) => !/^(https?|no)_proxy$/i.test(name),
    ),
  );

export async function compareBuilds(options: {
  readonly kind: Report["kind"];
  readonly base: Build;
  readonly head: Build;
  readonly caseId: CaseId;
  readonly rounds: number;
  readonly warmToleranceMs: number;
  readonly noise: string;
  readonly headFault?: Fault;
  /** Called with each sample as it ends, so a run that is stopped loses none. */
  readonly keep?: (sample: Sample) => void;
}): Promise<Report> {
  const { base, head, caseId, rounds, headFault = { kind: "none" } } = options;
  const runId = randomUUID();
  const startedAt = new Date().toISOString();
  const folder = await mkdtemp(join(tmpdir(), "mipi-bench-run-"));
  // A run that is stopped exits without reaching `finally`.
  const clear = () => rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
  process.once("exit", clear);
  const env = offlineEnvironment();
  const samples: Sample[] = [];
  try {
    for (let round = 1; round <= rounds; round++) {
      const order = round % 2 === 1 ? "AB" : "BA";
      for (const arm of order === "AB"
        ? (["base", "head"] as const)
        : (["head", "base"] as const)) {
        const build = arm === "base" ? base : head;
        const out = join(folder, `${round}-${arm}.json`);
        const spec: SampleSpec = {
          dist: build.dist,
          caseId,
          fault: arm === "head" ? headFault : { kind: "none" },
          out,
        };
        const about = {
          runId,
          commit: build.commit,
          case: caseId,
          arm,
          round,
          order,
          load: machineLoad(),
        } as const;
        try {
          await runNode(
            [join(import.meta.dirname, "sample.ts"), JSON.stringify(spec)],
            env,
            300_000,
          );
          const measured = JSON.parse(await readFile(out, "utf8")) as Measured;
          samples.push({ ...about, status: "ran", measured });
        } catch (error) {
          samples.push({ ...about, status: "failed", error: (error as Error).message });
        }
        options.keep?.(samples.at(-1)!);
      }
      console.error(`  round ${round} of ${rounds} (${order})`);
    }
  } finally {
    process.off("exit", clear);
    clear();
  }
  const here = await environment();
  const notes: string[] = [];
  if (base.sha256 === head.sha256) notes.push("Both arms are the same program.");
  for (const [arm, { versions }] of [
    ["base", base],
    ["head", head],
  ] as const) {
    if (versions.workerd !== here.workerd)
      notes.push(
        `${arm} pins workerd ${versions.workerd}, but both arms ran on ${here.workerd}: a change of runtime is not measured.`,
      );
  }
  const hashes = (arm: ArmName) =>
    new Set(
      samples.flatMap((sample) =>
        sample.status === "ran" && sample.arm === arm
          ? turnsOf(sample.measured).flatMap(({ requests }) => requests.map((r) => r.toolsHash))
          : [],
      ),
    );
  const [baseTools, headTools] = [hashes("base"), hashes("head")];
  if (baseTools.size !== headTools.size || [...baseTools].some((hash) => !headTools.has(hash)))
    notes.push("The arms describe their tools differently to the model (descriptions or schemas).");
  const judged = judge(samples, rounds, options.warmToleranceMs);
  // Six rounds are for looking, so not even the JSON holds a verdict.
  const quick = options.kind === "quick" && judged.outcome !== "invalid";
  return {
    schema: "mipi-bench/1",
    runId,
    kind: options.kind,
    startedAt,
    finishedAt: new Date().toISOString(),
    protocol: {
      ...PROTOCOL,
      rounds,
      order: "AB, BA alternating",
      case: CASES[caseId].id,
      seed: SEED,
      headFault,
    },
    harness: { commit: git("rev-parse", "HEAD"), dirty: git("status", "--porcelain") !== "" },
    environment: here,
    noise: options.noise,
    arms: { base, head },
    ...judged,
    ...(quick
      ? {
          outcome: "diagnostic" as const,
          rows: judged.rows.map((row) => ({ ...row, verdict: { kind: "none" as const } })),
        }
      : {}),
    notes,
    unavailable: UNAVAILABLE,
    samples,
  };
}
