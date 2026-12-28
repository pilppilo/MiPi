/**
 * The cloud browser's image at Cloudflare (MIPI-232): built and uploaded only when its files change, deployed by its
 * digest, and cleaned up afterwards. Without this, `wrangler deploy` uploads a full new copy on every merge and keeps it.
 *
 *   node scripts/sandbox-image.ts ensure [--rebuild]   after `pnpm build`, before `wrangler deploy`
 *   node scripts/sandbox-image.ts prune                after a healthy deploy
 *
 * `ensure` points the built config (`dist/mipi/wrangler.json`, never `wrangler.jsonc`) at the newest stored copy built
 * from the same files, and builds and pushes one only when there is none. `--rebuild` always builds, with today's
 * packages, and smoke-tests that very image before pushing it. With no container in the config it does nothing.
 *
 * `prune` keeps the deployed copy and the newest others, five in all. It only sees tags this script made
 * (`h-<hash>-<time>`): a copy that Wrangler named itself (`wrangler-…`) is never deleted here.
 *
 * Needs `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN`. Node's own modules only and no other file of the repo:
 * `rollback.yml` copies this one file out of `main` and runs it in an old release's checkout.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const REGISTRY = "registry.cloudflare.com";
/** How many of this script's copies stay stored, the deployed one included. */
export const KEEP = 5;

const MINUTE = 60_000;
/** Each step's own limit, so a slow Cloudflare fails the step by name and not the whole job without a word. */
const LIMITS = {
  lookup: 1 * MINUTE,
  build: 5 * MINUTE,
  "smoke test": 5 * MINUTE,
  push: 10 * MINUTE,
  cleanup: 3 * MINUTE,
} as const;

// --- The rules -------------------------------------------------------------------------------------------------------

/** First 12 characters of a SHA-256 over the folder's file names and contents: the same on Windows and Linux. */
export function imageHash(folder: string): string {
  const files = readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => {
      const path = join(entry.parentPath, entry.name);
      // A link's target could change without the hash noticing.
      if (!entry.isFile()) throw new Error(`${path} is not a regular file`);
      return { path, name: relative(folder, path).split(sep).join("/") };
    })
    // By code unit, not by locale, which differs between machines.
    .sort((a, b) => (a.name < b.name ? -1 : 1));
  if (files.length === 0) throw new Error(`${folder} holds no files`);
  const hash = createHash("sha256");
  for (const { path, name } of files) {
    // A checkout with CRLF line endings is still the same image. latin1 maps each byte to one character, so nothing else
    // is changed before hashing. Only the hash sees this: the image is built from the files as they are.
    const content = readFileSync(path, "latin1").replaceAll("\r\n", "\n");
    hash.update(`${name}\0${content.length}\0`).update(content, "latin1");
  }
  return hash.digest("hex").slice(0, 12);
}

/** `h-<hash>-<YYYYMMDDHHMMSS>`, in UTC. The time tells a rebuild of the same files from the copy before it. */
export function imageTag(hash: string, now: Date): string {
  return `h-${hash}-${now.toISOString().slice(0, 19).replaceAll(/[-:T]/g, "")}`;
}

export interface StoredTag {
  readonly tag: string;
  readonly hash: string;
  readonly time: string;
}

/** This script's own tags among `tags`, newest first. Every other tag is left out. */
export function ownTags(tags: readonly string[]): StoredTag[] {
  return tags
    .flatMap((tag) => {
      const match = /^h-([0-9a-f]{12})-(\d{14})$/.exec(tag);
      return match === null ? [] : [{ tag, hash: match[1]!, time: match[2]! }];
    })
    .sort((a, b) => (a.time === b.time ? (a.tag < b.tag ? 1 : -1) : a.time < b.time ? 1 : -1));
}

/** The tags of `repository` in what `wrangler containers images list --json` prints. */
export function tagsOf(json: string, repository: string): string[] {
  const listed: unknown = JSON.parse(json);
  const wrong = () => new Error("wrangler containers images list printed an unknown shape");
  if (!Array.isArray(listed)) throw wrong();
  return (listed as { name?: unknown; tags?: unknown }[])
    .filter((entry) => entry.name === repository)
    .flatMap(({ tags }) => {
      if (!Array.isArray(tags) || !tags.every((tag) => typeof tag === "string")) throw wrong();
      return tags as string[];
    });
}

export interface StoredCopy {
  readonly tag: string;
  readonly digest: string;
}

/**
 * Which copies to delete, given this script's copies newest first. The deployed one always stays, however old. A copy
 * with the same digest as one that stays is left alone too: deleting its tag could take the shared image with it.
 */
export function copiesToDelete(copies: readonly StoredCopy[], deployed: string): StoredCopy[] {
  const live = copies.filter(({ digest }) => digest === deployed);
  if (live.length === 0) {
    throw new Error(`the deployed image ${deployed} is not among the stored copies: deleted none`);
  }
  const others = copies.filter(({ digest }) => digest !== deployed);
  const kept = new Set(
    others.slice(0, Math.max(0, KEEP - live.length)).map(({ digest }) => digest),
  );
  return others.filter(({ digest }) => !kept.has(digest));
}

type ImageEntry = Record<string, unknown>;

export interface BuiltConfig {
  readonly name: string;
  readonly containers?: { class_name: string; images?: Record<string, ImageEntry> }[];
}

export type ConfigImage =
  | { readonly kind: "none" }
  /** Wrangler would build it. `dockerfile` is relative to the built config. */
  | { readonly kind: "dockerfile"; readonly repository: string; readonly dockerfile: string }
  | { readonly kind: "stored"; readonly repository: string; readonly digest: string };

/** The one container image a built config names. Refuses anything it would otherwise build differently than Wrangler. */
export function configImage(config: BuiltConfig): ConfigImage {
  const containers = config.containers ?? [];
  if (containers.length === 0) return { kind: "none" };
  const images = containers.flatMap((container) =>
    Object.entries(container.images ?? {}).map(([name, entry]) => ({
      // The name Wrangler itself gives the repository, so old and new copies sit together.
      repository: `${config.name}-${container.class_name}-${name}`
        .toLowerCase()
        .replaceAll(/[^a-z0-9._-]+/g, "-")
        .replaceAll(/^-+|-+$/g, ""),
      entry,
    })),
  );
  const [only] = images;
  if (only === undefined || images.length > 1) {
    throw new Error(
      `expected one named container image in the built config, found ${images.length}`,
    );
  }
  const { repository, entry } = only;
  const { dockerfile, image, ...rest } = entry;
  if (Object.keys(rest).length > 0) {
    throw new Error(
      `the container image sets ${Object.keys(rest).join(", ")}, which is unsupported`,
    );
  }
  if (typeof dockerfile === "string") return { kind: "dockerfile", repository, dockerfile };
  const digest = typeof image === "string" ? /@(sha256:[0-9a-f]{64})$/.exec(image)?.[1] : undefined;
  if (digest === undefined)
    throw new Error("the container image names no Dockerfile and no digest");
  return { kind: "stored", repository, digest };
}

/** The same config with its one image replaced by a stored copy. */
export function withStoredImage(config: BuiltConfig, image: string): BuiltConfig {
  return {
    ...config,
    containers: config.containers?.map((container) => ({
      ...container,
      images: Object.fromEntries(
        Object.keys(container.images ?? {}).map((name) => [name, { image }]),
      ),
    })),
  };
}

// --- The commands ----------------------------------------------------------------------------------------------------

/** What the commands reach outside this process for, so the tests need no Docker, network or secrets. */
export interface Tools {
  /** Runs a command to its end and returns what it printed; with `show`, prints it instead. Ends it on `signal`. */
  readonly run: (
    command: string,
    args: readonly string[],
    options: { readonly signal: AbortSignal; readonly show?: boolean },
  ) => Promise<string>;
  readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
  readonly now: () => Date;
  readonly log: (line: string) => void;
  readonly limits: Readonly<Record<keyof typeof LIMITS, number>>;
}

async function limited<T>(
  tools: Tools,
  step: keyof typeof LIMITS,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const limit = tools.limits[step];
  const timer = setTimeout(() => controller.abort(), limit);
  try {
    return await work(controller.signal);
  } catch (error) {
    const reason = controller.signal.aborted
      ? `stopped after its limit of ${limit / MINUTE} minute(s)`
      : error instanceof Error
        ? error.message
        : String(error);
    throw new Error(`Browser image ${step}: ${reason}`, { cause: error });
  } finally {
    clearTimeout(timer);
  }
}

const wrangler = (tools: Tools, args: readonly string[], signal: AbortSignal, show = false) =>
  tools.run("pnpm", ["exec", "wrangler", "containers", ...args], { signal, show });

async function listOwn(tools: Tools, repository: string, signal: AbortSignal) {
  const json = await wrangler(tools, ["images", "list", "--filter", repository, "--json"], signal);
  return ownTags(tagsOf(json, repository));
}

/** Never says what it was given: a `JSON.parse` error quotes its input, which holds the password. */
function registryPassword(json: string): string {
  let password: unknown;
  try {
    ({ password } = JSON.parse(json) as { password?: unknown });
  } catch {
    // Reported below.
  }
  if (typeof password !== "string") throw new Error("Wrangler printed no registry password");
  return password;
}

/** Reads digests as Wrangler's own delete does. `undefined`: the registry has no image under that tag. */
async function digestReader(
  tools: Tools,
  account: string,
  repository: string,
  signal: AbortSignal,
): Promise<(tag: string) => Promise<string | undefined>> {
  const json = await wrangler(
    tools,
    ["registries", "credentials", REGISTRY, "--pull", "--json"],
    signal,
  );
  const password = registryPassword(json);
  const authorization = `Basic ${Buffer.from(`v1:${password}`).toString("base64")}`;
  return async (tag) => {
    const response = await tools.fetch(
      `https://${REGISTRY}/v2/${account}/${repository}/manifests/${tag}`,
      {
        method: "HEAD",
        headers: {
          Authorization: authorization,
          Accept:
            "application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json",
        },
        signal,
      },
    );
    if (response.status === 404) return undefined;
    if (!response.ok) throw new Error(`the registry answered ${response.status} for ${tag}`);
    const digest = response.headers.get("Docker-Content-Digest") ?? "";
    if (!/^sha256:[0-9a-f]{64}$/.test(digest)) throw new Error(`no digest for ${tag}`);
    return digest;
  };
}

interface Lane {
  readonly path: string;
  readonly config: BuiltConfig;
}

/** The config `wrangler deploy` will use: the build leaves its path in `.wrangler/deploy/config.json`. */
function readLane(root: string): Lane {
  const redirect = join(root, ".wrangler/deploy/config.json");
  const { configPath } = JSON.parse(readFileSync(redirect, "utf8")) as { configPath: string };
  const path = resolve(dirname(redirect), configPath);
  return { path, config: JSON.parse(readFileSync(path, "utf8")) as BuiltConfig };
}

export async function ensure(
  tools: Tools,
  { root, account, rebuild }: { root: string; account: string; rebuild: boolean },
): Promise<void> {
  const { path, config } = readLane(root);
  const image = configImage(config);
  if (image.kind === "none") {
    tools.log("Browser image: this build has no container, nothing to do.");
    return;
  }
  if (image.kind === "stored") {
    throw new Error(
      "Browser image: the built config already names a stored copy; run pnpm build first",
    );
  }
  const { repository } = image;
  const dockerfile = resolve(dirname(path), image.dockerfile);
  const folder = dirname(dockerfile);
  const hash = imageHash(folder);
  const use = ({ tag, digest }: StoredCopy) => {
    const reference = `${REGISTRY}/${account}/${repository}@${digest}`;
    writeFileSync(path, JSON.stringify(withStoredImage(config, reference)));
    tools.log(`Browser image: deploying ${repository}:${tag} (${digest}).`);
  };

  if (!rebuild) {
    const stored = await limited(
      tools,
      "lookup",
      async (signal): Promise<StoredCopy | undefined> => {
        const same = (await listOwn(tools, repository, signal)).filter((tag) => tag.hash === hash);
        if (same.length === 0) return undefined;
        const digestOf = await digestReader(tools, account, repository, signal);
        for (const { tag } of same) {
          const digest = await digestOf(tag);
          if (digest !== undefined) return { tag, digest };
        }
        return undefined;
      },
    );
    if (stored !== undefined) {
      tools.log("Browser image: its files are unchanged, no build and no upload.");
      use(stored);
      return;
    }
    tools.log(`Browser image: no stored copy of these files (${hash}), building one.`);
  }

  const tag = imageTag(hash, tools.now());
  const local = `${repository}:${tag}`;
  // The flags Wrangler builds with. An attestation would turn the pushed image into an index of two.
  const flags = ["--load", "--platform", "linux/amd64", "--provenance=false"];
  if (rebuild) flags.push("--no-cache", "--pull");
  await limited(tools, "build", (signal) =>
    tools.run("docker", ["build", ...flags, "-t", local, "-f", dockerfile, folder], {
      signal,
      show: true,
    }),
  );
  if (rebuild) {
    const smoke = join(root, "test/sandbox-image-smoke.mjs");
    await limited(tools, "smoke test", (signal) =>
      tools.run(process.execPath, [smoke, "--image", local], { signal, show: true }),
    );
  }
  await limited(tools, "push", (signal) => wrangler(tools, ["push", local], signal, true));
  const digest = await limited(tools, "lookup", async (signal) =>
    (await digestReader(tools, account, repository, signal))(tag),
  );
  if (digest === undefined)
    throw new Error(`Browser image lookup: ${local} is missing after its push`);
  use({ tag, digest });
}

export async function prune(
  tools: Tools,
  { root, account }: { root: string; account: string },
): Promise<void> {
  const image = configImage(readLane(root).config);
  if (image.kind === "none") {
    tools.log("Browser image: this build has no container, nothing to clean up.");
    return;
  }
  if (image.kind === "dockerfile") {
    throw new Error("Browser image cleanup: the built config names no stored copy; deleted none");
  }
  const { repository } = image;
  const remove = await limited(tools, "lookup", async (signal) => {
    const own = await listOwn(tools, repository, signal);
    const digestOf = await digestReader(tools, account, repository, signal);
    const copies: StoredCopy[] = [];
    for (const { tag } of own) {
      const digest = await digestOf(tag);
      if (digest !== undefined) copies.push({ tag, digest });
    }
    return copiesToDelete(copies, image.digest);
  });
  await limited(tools, "cleanup", async (signal) => {
    for (const { tag } of remove) {
      const args = ["images", "delete", `${repository}:${tag}`, "--skip-confirmation"];
      await wrangler(tools, args, signal, true);
    }
  });
  tools.log(`Browser image: deleted ${remove.length} old copies, at most ${KEEP} stay.`);
}

const run: Tools["run"] = (command, args, { signal, show = false }) =>
  new Promise((done, fail) => {
    const windows = process.platform === "win32";
    const child = spawn(command, args, {
      // A group of its own, so that the limit also ends what the command started (pnpm → wrangler → docker).
      detached: !windows,
      // On Windows, pnpm is a .cmd shim, which only runs through a shell.
      shell: windows && command === "pnpm",
      stdio: ["ignore", show ? "inherit" : "pipe", "inherit"],
    });
    let printed = "";
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => (printed += chunk));
    const stop = () => {
      if (child.pid === undefined || windows) child.kill("SIGKILL");
      else {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          // It ended by itself meanwhile.
        }
      }
    };
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
    child.on("error", fail);
    child.on("close", (code) => {
      signal.removeEventListener("abort", stop);
      if (code === 0) done(printed);
      // Never `printed`: it can hold the registry password.
      else
        fail(new Error(`${command} ${args.slice(0, 5).join(" ")} … failed (${code ?? "killed"})`));
    });
  });

// `realpath`: Node resolves links in `import.meta.url`, and a silent no-op here would deploy a new copy.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const tools: Tools = { run, fetch, now: () => new Date(), log: console.log, limits: LIMITS };
  try {
    const { positionals, values } = parseArgs({
      allowPositionals: true,
      options: { rebuild: { type: "boolean", default: false } },
    });
    const account = process.env.CLOUDFLARE_ACCOUNT_ID;
    if (!account) throw new Error("CLOUDFLARE_ACCOUNT_ID is required");
    const lane = { root: process.cwd(), account };
    if (positionals[0] === "ensure") await ensure(tools, { ...lane, rebuild: values.rebuild });
    else if (positionals[0] === "prune") await prune(tools, lane);
    else throw new Error("Usage: node scripts/sandbox-image.ts <ensure [--rebuild]|prune>");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // `prune` runs after a good deploy, which its failure doesn't undo.
    const level = process.argv[2] === "prune" ? "warning" : "error";
    console.error(process.env.GITHUB_ACTIONS ? `::${level}::${message}` : message);
    process.exitCode = 1;
  }
}
