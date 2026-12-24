/**
 * Whether `check.yml` has to build and smoke-test the sandbox image (MIPI-197): always for a push to `main`, which
 * deploys to staging, and for a pull request only when it changes a file the image or its smoke test is made of.
 * Whenever it can't tell, the image is built.
 *
 *   node scripts/sandbox-image-changed.ts      (writes `build=true|false` to `$GITHUB_OUTPUT`)
 *
 * For a pull request GitHub checks out the merge of the pull request into its base, so what that commit changes against
 * its first parent is the pull request alone: commits that only `main` has don't count, and a clone of depth 2 holds
 * both sides. Runs without `pnpm install`: Node's own modules only.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** What the image and its smoke test are made of. A folder ends in `/`. */
export const SANDBOX_IMAGE_PATHS = [
  "src/extensions/optional/cloudflare-sandbox/",
  "test/sandbox-image-smoke.mjs",
  "test/sandbox-desktop-smoke.mjs",
  "wrangler.jsonc",
  ".node-version",
  // What decides whether to build, and how.
  ".github/workflows/check.yml",
  "scripts/sandbox-image-changed.ts",
] as const;

export interface ImageDecision {
  readonly build: boolean;
  readonly why: string;
}

/** `changed` lists the pull request's files; it may throw. */
export function imageDecision(
  event: string | undefined,
  changed: () => readonly string[],
): ImageDecision {
  if (event !== "pull_request") return { build: true, why: "not a pull request" };
  let files: readonly string[];
  try {
    files = changed();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { build: true, why: `the changed files can't be read: ${reason}` };
  }
  // A pull request changes something, so an empty list is a wrong one.
  if (files.length === 0) return { build: true, why: "no changed files were found" };
  const hit = files.find((file) =>
    SANDBOX_IMAGE_PATHS.some((path) =>
      path.endsWith("/") ? file.startsWith(path) : file === path,
    ),
  );
  return hit === undefined
    ? { build: false, why: `none of the ${files.length} changed files is the image's` }
    : { build: true, why: `${hit} changed` };
}

/** The files the checked-out merge commit in `cwd` changes against its first parent. Throws on any other commit. */
export function mergedFiles(cwd: string): string[] {
  // Git's own complaint goes into the error, and so into the reason, instead of straight to the log.
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  // Fails when the checked-out commit is no merge, whose first parent would be just the commit before it.
  git("rev-parse", "--verify", "--quiet", "HEAD^2^{commit}");
  // `--no-renames` names both ends of a move, so a file moved out of the image's folder counts.
  return git("diff", "--name-only", "--no-renames", "-z", "HEAD^1", "HEAD")
    .split("\0")
    .filter((file) => file !== "");
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { build, why } = imageDecision(process.env.GITHUB_EVENT_NAME, () =>
    mergedFiles(process.cwd()),
  );
  console.log(`${build ? "Building" : "Skipping"} the sandbox image: ${why}.`);
  const output = process.env.GITHUB_OUTPUT;
  if (output) appendFileSync(output, `build=${build}\n`);
}
