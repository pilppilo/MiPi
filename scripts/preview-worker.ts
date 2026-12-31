/**
 * A throwaway copy of MiPi at an address of its own, to try PR #296 with real sign-ins (MIPI-261). Never merge this file.
 * Run it from a checkout of this branch, on a machine where `wrangler login` was done:
 *
 *   node scripts/preview-worker.ts up   --checkout <folder with a built MiPi> [--dry-run]
 *   node scripts/preview-worker.ts down [--dry-run]
 *
 * It can only ever deploy or delete the Worker named below. The checkout must be a plain `pnpm build`: that config names
 * the production Worker, so it is never handed to Wrangler. A copy is, with another name and nothing else of production's.
 * The keys are made on the first run and kept in `.dev.vars.preview-296.json` (ignored by git), so that a second deploy
 * can open what the first one stored. The model key comes from OPENCODE_API_KEY.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const NAME = "mipi-preview-296";
const ROOT = join(import.meta.dirname, "..");
const KEYS = join(ROOT, ".dev.vars.preview-296.json");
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

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { checkout: { type: "string" }, "dry-run": { type: "boolean", default: false } },
});

function wrangler(...args: string[]): void {
  const bin = join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");
  // From an empty folder: in the repository, Wrangler would find a config that names the production Worker.
  const away = mkdtempSync(join(tmpdir(), "mipi-preview-"));
  const { status } = spawnSync(process.execPath, [bin, ...args], { cwd: away, stdio: "inherit" });
  rmSync(away, { recursive: true, force: true });
  if (status !== 0) throw new Error(`wrangler ${args[0]} failed.`);
}

function keys(): Record<string, string> {
  if (existsSync(KEYS)) return JSON.parse(readFileSync(KEYS, "utf8")) as Record<string, string>;
  const model = process.env["OPENCODE_API_KEY"];
  if (model === undefined || model === "") throw new Error("Set OPENCODE_API_KEY first.");
  const made = {
    OPENCODE_API_KEY: model,
    MIPI_SPIKE_TOKEN: randomBytes(32).toString("hex"),
    ADMIN_TOKEN: randomBytes(32).toString("hex"),
    MIPI_VAULT_KEY: randomBytes(32).toString("base64"),
  };
  writeFileSync(KEYS, `${JSON.stringify(made, null, 2)}\n`, { mode: 0o600 });
  return made;
}

const isFilled = (value: unknown): boolean =>
  value !== undefined &&
  value !== null &&
  (typeof value !== "object" || JSON.stringify(value).replace(/[[\]{}]|"\w+":|,/g, "") !== "");

function up(checkout: string): void {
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
  const config = join(folder, "wrangler.preview-296.json");
  const copy = {
    ...Object.fromEntries(TAKEN.flatMap((name) => (name in built ? [[name, built[name]]] : []))),
    name: NAME,
    workers_dev: true,
    preview_urls: false,
    vars: { ...(built["vars"] as object), MIPI_ENV: "preview" },
  };
  writeFileSync(config, `${JSON.stringify(copy, null, 2)}\n`);
  if (!values["dry-run"]) keys();
  // `--name` again, so that Wrangler uses this name whatever it reads.
  wrangler(
    "deploy",
    "--config",
    config,
    "--name",
    NAME,
    ...(values["dry-run"] ? ["--dry-run"] : ["--secrets-file", KEYS]),
  );
  if (!values["dry-run"]) console.log(`\nUnlock it with MIPI_SPIKE_TOKEN from ${KEYS}`);
}

switch (positionals[0]) {
  case "up":
    if (values.checkout === undefined) throw new Error("up needs --checkout <folder>.");
    up(values.checkout);
    break;
  case "down":
    // Wrangler asks before it deletes. The Worker's storage goes with it.
    wrangler("delete", NAME, ...(values["dry-run"] ? ["--dry-run"] : []));
    if (!values["dry-run"]) rmSync(KEYS, { force: true });
    break;
  default:
    throw new Error("Use up or down.");
}
