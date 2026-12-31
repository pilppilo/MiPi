/**
 * A throwaway copy of MiPi at an address of its own, to try PR #296 with real sign-ins (MIPI-261). Never merge this file.
 * Run it from a checkout of this branch, on a machine where `wrangler login` was done:
 *
 *   node scripts/preview-worker.ts check --account <Cloudflare account ID>
 *   node scripts/preview-worker.ts up    --account <ID> --checkout <folder with a built MiPi>
 *   node scripts/preview-worker.ts up    --checkout <folder> --dry-run      (builds only: no account, no keys)
 *   node scripts/preview-worker.ts down  --account <ID>
 *
 * It can only ever deploy or delete the Worker named below. The checkout must be a plain `pnpm build`: that config names
 * the production Worker, so it is never handed to Wrangler. A copy is, with another name and nothing else of production's.
 *
 * Before it deploys or deletes, it checks who it is dealing with and asks:
 * - the account is the one named, the login reaches it, and MiPi's staging Worker lives there;
 * - if a Worker has this name already, every version of it that is deployed now carries the tag these keys belong to;
 * - then the Worker's name has to be typed, and what is deployed must still be the same.
 *
 * A build that binds another Worker's Durable Objects, or takes them over, is refused.
 *
 * The keys are made on the first deploy and kept in `.dev.vars.preview-296.json` (ignored by git), so that a second deploy
 * can open what the first one stored. They are deleted only once Cloudflare says that the Worker is gone: Wrangler ends
 * the same way whether a deletion was declined or done. The model key comes from OPENCODE_API_KEY.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const NAME = "mipi-preview-296";
/** A Worker only the right account has. Only ever looked up. */
const NEIGHBOR = "mipi-staging";
const ROOT = join(import.meta.dirname, "..");
/** What the copy may hold. Anything else in a built config stops the deploy: a route or a bucket could be production's. */
const TAKEN = [
  "compatibility_date",
  "compatibility_flags",
  "main",
  "no_bundle",
  "rules",
  "assets",
  "durable_objects",
  "exports",
  "observability",
] as const;
const SHARED = [
  "routes",
  "route",
  "r2_buckets",
  "kv_namespaces",
  "d1_databases",
  "services",
  "containers",
  "queues",
];

type Answer = { readonly status: number; readonly out: string; readonly err: string };

/** What the script reaches the world through, so that a test can stand in for all of it. */
export type World = {
  /** Runs Wrangler in `account` and shows it to the person; what it exits with. */
  readonly show: (args: readonly string[], account?: string) => number;
  /** Runs Wrangler and reads what it says. */
  readonly read: (args: readonly string[], account?: string) => Answer;
  /** What the person types; undefined where nobody can answer. */
  readonly ask: (question: string) => Promise<string | undefined>;
  readonly say: (line: string) => void;
  readonly keysFile: string;
  readonly modelKey: string | undefined;
};

/** The keys file. `account` and `tag` say which Worker the secrets belong to. */
type Kept = {
  readonly account: string;
  readonly tag: string;
  readonly secrets: Readonly<Record<string, string>>;
};

const readKept = (file: string): Kept | undefined =>
  existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Kept) : undefined;

type Found =
  | { readonly kind: "gone" }
  /** What answers its address now: every version of the current deployment, with its tag if it has one. */
  | { readonly kind: "there"; readonly live: readonly Live[]; readonly since: string }
  /** No clear answer: never taken for gone. */
  | { readonly kind: "unknown"; readonly why: string };
type Live = { readonly version: string; readonly tag: string | undefined };

/** Wrangler's answer as JSON, or why there is none. */
function json(world: World, args: readonly string[], account: string) {
  const { status, out, err } = world.read([...args, "--json"], account);
  if (status !== 0)
    // 10007 and 10090 are Cloudflare's codes for a Worker that doesn't exist.
    return {
      missing: /\[code: (?:10007|10090)\]/.test(err + out),
      why: (err || out).trim().slice(-600),
    };
  try {
    return { value: JSON.parse(out) as unknown };
  } catch {
    return { missing: false, why: "Wrangler's answer isn't JSON." };
  }
}

/**
 * The Worker as it is deployed now. Its older versions say nothing: somebody may have deployed something else over this
 * script's, and that is what a deploy would replace and a deletion would remove.
 */
export function find(world: World, account: string, name: string): Found {
  const deployed = json(world, ["deployments", "status", "--name", name], account);
  if (deployed.value === undefined)
    return deployed.missing === true
      ? { kind: "gone" }
      : { kind: "unknown", why: deployed.why ?? "Wrangler said nothing." };
  const { created_on: since, versions } = deployed.value as {
    readonly created_on?: string;
    readonly versions?: readonly { readonly version_id?: string }[];
  };
  if (!Array.isArray(versions) || versions.length === 0)
    return { kind: "unknown", why: "Wrangler named no deployed version." };
  const live: Live[] = [];
  // More than one during a gradual rollout: each of them serves.
  for (const { version_id: version } of versions) {
    if (version === undefined) return { kind: "unknown", why: "A deployed version has no ID." };
    const seen = json(world, ["versions", "view", version, "--name", name], account);
    const { id, annotations } = (seen.value ?? {}) as {
      readonly id?: string;
      readonly annotations?: Readonly<Record<string, string>>;
    };
    if (id !== version)
      return {
        kind: "unknown",
        why: seen.why ?? `Wrangler showed another version than ${version}.`,
      };
    live.push({ version, tag: annotations?.["workers/tag"] });
  }
  return { kind: "there", live, since: since ?? "at an unknown time" };
}

const isOwn = (found: Found, kept: Kept | undefined): boolean =>
  found.kind === "there" && kept !== undefined && found.live.every(({ tag }) => tag === kept.tag);

/** The account and the Worker, both checked, or an error that says what doesn't fit. */
function identify(world: World, account: string | undefined) {
  if (account === undefined || !/^[0-9a-f]{32}$/.test(account))
    throw new Error(
      "Pass --account with the 32-character account ID: Cloudflare dashboard → Workers & Pages → Account details.",
    );
  const who = world.read(["whoami", "--json"]);
  if (who.status !== 0)
    throw new Error("Not signed in to Cloudflare. Run: pnpm exec wrangler login");
  const { email, accounts = [] } = JSON.parse(who.out) as {
    readonly email?: string;
    readonly accounts?: readonly { readonly id: string; readonly name: string }[];
  };
  const mine = accounts.find(({ id }) => id === account);
  if (mine === undefined)
    throw new Error(
      `This login can't reach account ${account}. It reaches: ${accounts.map(({ id, name }) => `${name} (${id})`).join(", ") || "none"}.`,
    );
  const neighbor = find(world, account, NEIGHBOR);
  if (neighbor.kind !== "there")
    throw new Error(
      `${mine.name} has no ${NEIGHBOR} Worker that this login can see, so it doesn't look like MiPi's account.`,
    );
  const kept = readKept(world.keysFile);
  if (kept !== undefined && kept.account !== account)
    throw new Error(
      `The keys in ${world.keysFile} belong to account ${kept.account}, not ${account}.`,
    );
  const found = find(world, account, NAME);
  if (found.kind === "unknown") throw new Error(`Can't tell whether ${NAME} exists:\n${found.why}`);
  if (found.kind === "there" && !isOwn(found, kept))
    throw new Error(
      `${mine.name} already has a Worker named ${NAME}, and ${kept === undefined ? "there are no keys for it here" : "what is deployed there now isn't what this script deployed with these keys"}. Nothing was changed.`,
    );
  world.say(`Signed in as  ${email ?? "an API token"}`);
  world.say(`Account       ${mine.name} (${account})`);
  world.say(
    `Worker        ${NAME}, ${found.kind === "gone" ? "which doesn't exist yet" : `deployed by this script ${found.since} (version ${found.live.map(({ version }) => version).join(", ")}, tag ${kept!.tag})`}`,
  );
  return { account, kept, found };
}

/** Whether the same versions are still deployed. A question can wait for a long time, and others can deploy meanwhile. */
function unchanged(world: World, account: string, before: Found): boolean {
  const now = find(world, account, NAME);
  const versions = (found: Found) =>
    found.kind === "there" ? found.live.map(({ version }) => version).join() : found.kind;
  if (now.kind !== "unknown" && versions(now) === versions(before)) return true;
  world.say(`${NAME} isn't what it was when you were asked. Nothing was changed. Run this again.`);
  return false;
}

async function confirmed(world: World, what: string): Promise<boolean> {
  const typed = await world.ask(`${what} Type ${NAME} to go on: `);
  if (typed?.trim() === NAME) return true;
  world.say(typed === undefined ? "Nobody is here to confirm." : "Not confirmed.");
  return false;
}

function newKeys(world: World, account: string): Kept {
  if (world.modelKey === undefined || world.modelKey === "")
    throw new Error("Set OPENCODE_API_KEY first.");
  const made: Kept = {
    account,
    tag: `preview-${randomBytes(6).toString("hex")}`,
    secrets: {
      OPENCODE_API_KEY: world.modelKey,
      MIPI_SPIKE_TOKEN: randomBytes(32).toString("hex"),
      ADMIN_TOKEN: randomBytes(32).toString("hex"),
      MIPI_VAULT_KEY: randomBytes(32).toString("base64"),
    },
  };
  // `wx`: never over keys that are there.
  writeFileSync(world.keysFile, `${JSON.stringify(made, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  return made;
}

const isFilled = (value: unknown): boolean =>
  value !== undefined &&
  value !== null &&
  (typeof value !== "object" || JSON.stringify(value).replace(/[[\]{}]|"\w+":|,/g, "") !== "");

const only = (value: object, ...names: string[]): boolean =>
  Object.keys(value).every((name) => names.includes(name));

/**
 * Durable Objects that aren't the copy's own. A binding with `script_name` reaches another Worker's objects and their
 * data: with `mipi`, production's. An export can also take over another Worker's objects (`transfer_from`). So only the
 * plainest form of each passes, and anything this script doesn't know is refused.
 */
export function foreignObjects(built: Readonly<Record<string, unknown>>): string[] {
  const { bindings = [] } = (built["durable_objects"] ?? {}) as {
    readonly bindings?: readonly Readonly<Record<string, unknown>>[];
  };
  const exports = (built["exports"] ?? {}) as Readonly<
    Record<string, Readonly<Record<string, unknown>>>
  >;
  const plain = (name: string): boolean => {
    const entry = Object.hasOwn(exports, name) ? exports[name] : undefined;
    return (
      entry !== undefined &&
      only(entry, "type", "storage") &&
      entry["type"] === "durable-object" &&
      entry["storage"] === "sqlite"
    );
  };
  return [
    ...bindings.flatMap((binding) =>
      only(binding, "name", "class_name") && plain(String(binding["class_name"]))
        ? []
        : [`binding ${JSON.stringify(binding)}`],
    ),
    ...Object.keys(exports).flatMap((name) =>
      plain(name) ? [] : [`export ${name} ${JSON.stringify(exports[name])}`],
    ),
  ];
}

/** Writes the copy of the built config that Wrangler gets, and says where. */
export function previewConfig(checkout: string, account?: string): string {
  const dist = join(resolve(checkout), "dist");
  const found = readdirSync(dist).filter((name) => existsSync(join(dist, name, "wrangler.json")));
  if (found.length !== 1 || found[0] !== "mipi")
    throw new Error(
      `Expected dist/mipi from a plain "pnpm build", found ${found.join(", ") || "nothing"}.`,
    );
  const folder = join(dist, "mipi");
  const built = JSON.parse(readFileSync(join(folder, "wrangler.json"), "utf8")) as Record<
    string,
    unknown
  >;
  const shared = SHARED.filter((name) => isFilled(built[name]));
  if (shared.length > 0)
    throw new Error(`The build uses ${shared.join(", ")}, which this copy must not share.`);
  const foreign = foreignObjects(built);
  if (foreign.length > 0)
    throw new Error(
      `The copy may only use Durable Objects of its own, with storage of its own:\n${foreign.map((one) => `- ${one}`).join("\n")}`,
    );
  const config = join(folder, "wrangler.preview-296.json");
  const copy = {
    ...Object.fromEntries(TAKEN.flatMap((name) => (name in built ? [[name, built[name]]] : []))),
    name: NAME,
    ...(account === undefined ? {} : { account_id: account }),
    workers_dev: true,
    preview_urls: false,
    vars: { ...(built["vars"] as object), MIPI_ENV: "preview" },
  };
  writeFileSync(config, `${JSON.stringify(copy, null, 2)}\n`);
  return config;
}

/** Exit code: 0 done, 1 not done. */
async function up(world: World, checkout: string, account: string | undefined, dryRun: boolean) {
  if (dryRun) {
    const config = previewConfig(checkout);
    return world.show(["deploy", "--config", config, "--name", NAME, "--dry-run"]) === 0 ? 0 : 1;
  }
  const known = identify(world, account);
  const config = previewConfig(checkout, known.account);
  world.say(`Build         ${resolve(checkout)}`);
  if (!(await confirmed(world, "This deploys that build there."))) return 1;
  if (!unchanged(world, known.account, known.found)) return 1;
  const kept = known.kept ?? newKeys(world, known.account);
  const folder = mkdtempSync(join(tmpdir(), "mipi-preview-secrets-"));
  try {
    const secrets = join(folder, "secrets.json");
    writeFileSync(secrets, JSON.stringify(kept.secrets), { mode: 0o600 });
    const args = [
      "deploy",
      "--config",
      config,
      "--name",
      NAME,
      "--tag",
      kept.tag,
      "--secrets-file",
      secrets,
    ];
    if (world.show(args, known.account) !== 0) {
      world.say(`The deploy failed. The keys stay in ${world.keysFile}.`);
      return 1;
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
  world.say(`Unlock it with MIPI_SPIKE_TOKEN from ${world.keysFile}`);
  return 0;
}

async function down(world: World, account: string | undefined) {
  const { account: known, found, kept } = identify(world, account);
  if (found.kind === "there") {
    if (!(await confirmed(world, "This deletes that Worker and everything stored in it."))) {
      world.say(`Nothing was deleted. The keys stay in ${world.keysFile}.`);
      return 1;
    }
    if (!unchanged(world, known, found)) {
      world.say(`The keys stay in ${world.keysFile}.`);
      return 1;
    }
    // Wrangler asks once more. Declined there, it exits with 0 as well, so its exit code says nothing here.
    world.show(["delete", NAME], known);
    const after = find(world, known, NAME);
    if (after.kind !== "gone") {
      world.say(
        `${after.kind === "there" ? `${NAME} is still there` : `Can't tell whether ${NAME} is gone`}. The keys stay in ${world.keysFile}. Run down again to finish.`,
      );
      return 1;
    }
  }
  if (kept !== undefined) rmSync(world.keysFile);
  world.say(`${NAME} is gone${kept === undefined ? "" : ", and so are its keys"}.`);
  return 0;
}

export async function main(argv: readonly string[], world: World): Promise<number> {
  const { positionals, values } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      account: { type: "string" },
      checkout: { type: "string" },
      "dry-run": { type: "boolean", default: false },
    },
  });
  const [command, ...rest] = positionals;
  if (rest.length > 0) throw new Error(`Unexpected: ${rest.join(" ")}`);
  if (values["dry-run"] && command !== "up") throw new Error("Only up has --dry-run.");
  switch (command) {
    case "check":
      identify(world, values.account);
      return 0;
    case "up":
      if (values.checkout === undefined) throw new Error("up needs --checkout <folder>.");
      return up(world, values.checkout, values.account, values["dry-run"]);
    case "down":
      return down(world, values.account);
    default:
      throw new Error("Use check, up or down.");
  }
}

/** Wrangler from an empty folder: in the repository it would find a config that names the production Worker. */
function wrangler(args: readonly string[], account: string | undefined, stdio: "inherit" | "pipe") {
  const bin = join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");
  const away = mkdtempSync(join(tmpdir(), "mipi-preview-"));
  const { CLOUDFLARE_ENV: _env, CLOUDFLARE_ACCOUNT_ID: _account, ...env } = process.env;
  try {
    return spawnSync(process.execPath, [bin, ...args], {
      cwd: away,
      stdio,
      encoding: "utf8",
      env: { ...env, ...(account === undefined ? {} : { CLOUDFLARE_ACCOUNT_ID: account }) },
    });
  } finally {
    rmSync(away, { recursive: true, force: true });
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const world: World = {
    show: (args, account) => wrangler(args, account, "inherit").status ?? 1,
    read: (args, account) => {
      const { status, stdout, stderr } = wrangler(args, account, "pipe");
      return { status: status ?? 1, out: stdout ?? "", err: stderr ?? "" };
    },
    ask: async (question) => {
      if (!process.stdin.isTTY) return undefined;
      const line = createInterface({ input: process.stdin, output: process.stdout });
      try {
        return await line.question(question);
      } finally {
        line.close();
      }
    },
    say: (line) => console.log(line),
    keysFile: join(ROOT, ".dev.vars.preview-296.json"),
    modelKey: process.env["OPENCODE_API_KEY"],
  };
  try {
    process.exitCode = await main(process.argv.slice(2), world);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
