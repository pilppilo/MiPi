/**
 * Whether `check.yml` has to run `pnpm bench upgrade`, and how (MIPI-279): always for a push to `main`, which deploys to
 * staging, and for a pull request only when it changes a file that ends up in the Worker, or the check itself. Whenever
 * it can't tell, the check runs.
 *
 *   node scripts/plug-upgrade-changed.ts      (writes `run=true|false` and `flags=…` to `$GITHUB_OUTPUT`)
 *
 * A change whose changeset says that older builds can't roll back past it is checked without going back.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { mergedFiles } from "./sandbox-image-changed.ts";

/** Wide on purpose: what a plug needs is stored, sent and kept by most of the Worker. A folder ends in `/`. */
export const UPGRADE_PATHS = [
  "src/",
  "bench/",
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "vite.config.ts",
  "wrangler.jsonc",
  ".node-version",
  ".github/workflows/check.yml",
  "scripts/plug-upgrade-changed.ts",
] as const;
/** The web app alone: no part of the Worker, and the check doesn't open it. */
const NOT_THE_WORKER = "src/client/";

export function upgradeDecision(
  event: string | undefined,
  changed: () => readonly string[],
): { readonly run: boolean; readonly why: string } {
  if (event !== "pull_request") return { run: true, why: "not a pull request" };
  let files: readonly string[];
  try {
    files = changed();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { run: true, why: `the changed files can't be read: ${reason}` };
  }
  // A pull request changes something, so an empty list is a wrong one.
  if (files.length === 0) return { run: true, why: "no changed files were found" };
  const hit = files.find(
    (file) =>
      !file.startsWith(NOT_THE_WORKER) &&
      UPGRADE_PATHS.some((path) => (path.endsWith("/") ? file.startsWith(path) : file === path)),
  );
  return hit === undefined
    ? { run: false, why: `none of the ${files.length} changed files is the Worker's` }
    : { run: true, why: `${hit} changed` };
}

/**
 * Whether the checked-out commit adds a one-way warning (`scripts/check-changesets.ts` holds its exact form). Unreadable
 * counts as no: then going back is checked, which is the stricter of the two.
 */
export function addsOneWay(cwd: string): boolean {
  try {
    return execFileSync(
      "git",
      ["diff", "--no-color", "--unified=0", "HEAD^1", "HEAD", "--", ".changeset"],
      { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    )
      .split("\n")
      .some((line) => line.startsWith("+") && line.includes("**One-way:**"));
  } catch {
    return false;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { run, why } = upgradeDecision(process.env.GITHUB_EVENT_NAME, () =>
    mergedFiles(process.cwd()),
  );
  const oneWay = addsOneWay(process.cwd());
  console.log(`${run ? "Running" : "Skipping"} the upgrade check: ${why}.`);
  if (run && oneWay) console.log("A changeset says one-way, so going back isn't checked.");
  const output = process.env.GITHUB_OUTPUT;
  if (output) appendFileSync(output, `run=${run}\nflags=${oneWay ? "--one-way" : ""}\n`);
}
