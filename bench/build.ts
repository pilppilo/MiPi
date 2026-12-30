/**
 * Builds a commit for the bench, away from the working copy: `vite build` empties `dist/` and `.wrangler/`, and
 * `.wrangler/` holds the data of `pnpm dev`. The commit's files are unpacked with `git archive` into the system's
 * temporary folder, installed from its own lockfile, built once and kept, so a second comparison starts faster.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { gzipSync } from "node:zlib";

export type Build = {
  readonly ref: string;
  readonly commit: string;
  /** The folder with the built Worker's `wrangler.json`. */
  readonly dist: string;
  /** Of the Worker's modules, names included. Two builds with one hash are the same program. */
  readonly sha256: string;
  readonly rawBytes: number;
  /** Each file gzipped alone, added up. Not Wrangler's own upload figure. */
  readonly gzipBytes: number;
  /** What the commit's lockfile pins. The bench runs both arms on its own Wrangler and workerd, not on these. */
  readonly versions: {
    readonly wrangler: string;
    readonly workerd: string;
    readonly piDurable: string;
  };
};

const WINDOWS = process.platform === "win32";
export const git = (...args: string[]): string =>
  execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** What a build or a run needs from the shell. Everything else stays out: a list of secrets' names is never complete. */
const PASSED_ON = new Set([
  "PATH",
  "HOME",
  "USER",
  "SHELL",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "TMP",
  "TEMP",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "PNPM_HOME",
  "COREPACK_HOME",
  // Windows
  "PATHEXT",
  "SYSTEMROOT",
  "SYSTEMDRIVE",
  "WINDIR",
  "COMSPEC",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMDATA",
  "PROGRAMFILES",
  // Reaching the npm registry from behind a proxy
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "NO_PROXY",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
]);

export function cleanEnvironment(from: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(
      Object.entries(from).filter(([name]) => PASSED_ON.has(name.toUpperCase())),
    ),
    // Else Wrangler and Vite's plugin may write the environment into the build and hand it to the Worker.
    CLOUDFLARE_INCLUDE_PROCESS_ENV: "false",
    WRANGLER_SEND_METRICS: "false",
  };
}

export function resolveCommit(ref: string): string {
  try {
    return git("rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`);
  } catch {
    throw new Error(
      `"${ref}" is not a commit in this checkout. Fetch it first: git fetch origin <branch>`,
    );
  }
}

/** The version of a package in a pnpm lockfile, without its peer suffix. */
export const lockedVersion = (lockfile: string, name: string): string =>
  new RegExp(`^  '?${name.replaceAll("/", "\\/")}@([^:('"]+)`, "m").exec(lockfile)?.[1] ??
  "unknown";

const filesIn = (folder: string): string[] =>
  readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(folder, join(entry.parentPath, entry.name)).split(sep).join("/"))
    .filter((file) => !file.split("/").includes(".wrangler"))
    .sort();

function hashOf(folder: string, files: readonly string[]): string {
  const hash = createHash("sha256");
  for (const file of files) {
    const bytes = readFileSync(join(folder, file));
    hash.update(`${file}\0${bytes.length}\0`).update(bytes);
  }
  return hash.digest("hex");
}

/** The Worker's modules, whatever their kind. `wrangler.json` holds the build's own path, so no two are alike. */
export function measureWorker(dist: string): Pick<Build, "sha256" | "rawBytes" | "gzipBytes"> {
  const files = filesIn(dist).filter(
    (file) => !/(^wrangler\.json|\.map|^\.dev\.vars.*)$/.test(file),
  );
  const contents = files.map((file) => readFileSync(join(dist, file)));
  return {
    sha256: hashOf(dist, files),
    rawBytes: contents.reduce((sum, bytes) => sum + bytes.length, 0),
    gzipBytes: contents.reduce((sum, bytes) => sum + gzipSync(bytes).length, 0),
  };
}

/** The lines of a failed command that say why: stack traces push them out of a plain tail. */
export function whyFailed(output: string): string {
  const lines = output.split(/\r?\n/).filter((line) => line.trim() !== "" && !/^\s+at /.test(line));
  return (lines.length <= 40 ? lines : [...lines.slice(0, 10), "…", ...lines.slice(-30)]).join(
    "\n",
  );
}

/** The built Worker's folder: Vite names it after the Worker. */
function workerFolder(checkout: string): string {
  const dist = join(checkout, "dist");
  const found = readdirSync(dist).filter((name) => existsSync(join(dist, name, "wrangler.json")));
  if (found.length !== 1)
    throw new Error(`Expected one built Worker in ${dist}, found ${found.length}.`);
  return join(dist, found[0]!);
}

/** `copy`: a second build of the same commit, for comparing identical builds. */
export function buildCommit(ref: string, copy: "a" | "b" = "a"): Build {
  const commit = resolveCommit(ref);
  const checkout = join(tmpdir(), "mipi-bench", `${commit}-${copy}`);
  const done = join(checkout, ".bench-built");
  const built = join(checkout, "dist");
  // Kept only when the files still are what was built: a temporary folder may be cleaned file by file.
  const intact = (): boolean => {
    try {
      return readFileSync(done, "utf8") === hashOf(built, filesIn(built));
    } catch {
      return false;
    }
  };
  if (!intact()) {
    console.error(`Building ${ref} (${commit.slice(0, 7)}, copy ${copy})…`);
    rmSync(checkout, { recursive: true, force: true, maxRetries: 3 });
    mkdirSync(checkout, { recursive: true });
    git("archive", "--format=tar", "-o", join(checkout, "source.tar"), commit);
    // A name without a drive letter: GNU tar takes `C:` for another host.
    execFileSync("tar", ["-xf", "source.tar"], { cwd: checkout });
    rmSync(join(checkout, "source.tar"));
    const pnpm = (...args: string[]) => {
      try {
        // On Windows, pnpm is a .cmd shim, which only runs through a shell.
        execFileSync("pnpm", args, {
          cwd: checkout,
          env: cleanEnvironment(),
          encoding: "utf8",
          shell: WINDOWS,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (error) {
        const { stdout, stderr } = error as { stdout?: string; stderr?: string };
        throw new Error(
          `pnpm ${args.join(" ")} failed at ${ref}:\n${whyFailed(`${stdout ?? ""}
${stderr ?? ""}`)}`,
        );
      }
    };
    pnpm("install", "--frozen-lockfile");
    pnpm("build");
    writeFileSync(done, hashOf(built, filesIn(built)));
  }
  const dist = workerFolder(checkout);
  const lockfile = readFileSync(join(checkout, "pnpm-lock.yaml"), "utf8");
  return {
    ref,
    commit,
    dist,
    ...measureWorker(dist),
    versions: {
      wrangler: lockedVersion(lockfile, "wrangler"),
      workerd: lockedVersion(lockfile, "workerd"),
      piDurable: lockedVersion(lockfile, "@earendil-works/pi-durable"),
    },
  };
}
