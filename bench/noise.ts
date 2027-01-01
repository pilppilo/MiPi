/**
 * The host's noise floor (MIPI-263): how far two identical builds were apart here. `verify` measures it and `compare`
 * reads it. It can only raise the tolerance, and it is fixed before a comparison starts, never fitted to its result.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WARM_TOLERANCE_MS } from "./metrics.ts";
import type { Environment, Report } from "./run.ts";

/** Results and the noise floor. Ignored by git. */
export const LOCAL = join(import.meta.dirname, "..", ".bench");
const FILE = join(LOCAL, "noise.json");

type Noise = { readonly host: string; readonly floorMs: number; readonly measuredAt: string };

/** What a noise floor holds for: another CPU, Node or workerd needs its own. */
const hostOf = (env: Environment): string =>
  [env.cpu, env.cores, env.platform, env.arch, `node ${env.node}`, `workerd ${env.workerd}`].join(
    ", ",
  );

/** Above this a host is too noisy to use: a tolerance has to stay far below the 50 ms control. */
export const MAX_FLOOR_MS = 15;

/** The furthest any deciding time's interval reached from zero, over runs of identical builds. */
export const floorOf = (identical: readonly Pick<Report, "rows">[]): number =>
  Math.max(
    0,
    ...identical.flatMap(({ rows }) =>
      rows.flatMap(({ metric, change }) =>
        metric.decides && metric.unit === "ms" && change !== undefined
          ? [Math.abs(change.low), Math.abs(change.high)]
          : [],
      ),
    ),
  );

/** Rounded up to a tenth, and never below the provisional tolerance. */
export const toleranceFor = (floorMs: number): number =>
  Math.max(WARM_TOLERANCE_MS, Math.ceil(floorMs * 10) / 10);

export function saveNoise(env: Environment, floorMs: number): void {
  const noise: Noise = { host: hostOf(env), floorMs, measuredAt: new Date().toISOString() };
  mkdirSync(LOCAL, { recursive: true });
  writeFileSync(FILE, `${JSON.stringify(noise, null, 2)}\n`);
}

/** A host whose controls failed isn't calibrated, whatever it was before. */
export const forgetNoise = (): void => rmSync(FILE, { force: true });

export function readTolerance(env: Environment): {
  readonly calibrated: boolean;
  readonly warmToleranceMs: number;
  readonly noise: string;
} {
  let saved: Noise | undefined;
  try {
    saved = JSON.parse(readFileSync(FILE, "utf8")) as Noise;
  } catch {
    // Never measured here, or not readable: the provisional tolerance, and the report says so.
  }
  if (saved === undefined || saved.host !== hostOf(env)) {
    return {
      calibrated: false,
      warmToleranceMs: WARM_TOLERANCE_MS,
      noise: `${WARM_TOLERANCE_MS} ms for a warm turn, provisional: this host's noise floor was never measured (pnpm bench verify)`,
    };
  }
  const warmToleranceMs = toleranceFor(saved.floorMs);
  return {
    calibrated: true,
    warmToleranceMs,
    noise: `${warmToleranceMs} ms for a warm turn. Identical builds were up to ${saved.floorMs.toFixed(1)} ms apart on this host (${saved.measuredAt.slice(0, 10)})`,
  };
}
