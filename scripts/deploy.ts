/**
 * Backup, restore, and rollback checks for a deployed MiPi, used by the GitHub workflows (deploy, rollback, restore).
 * Talks to the Worker's admin API with `ADMIN_TOKEN` from the environment (and `ADMIN_TOKEN_PREVIOUS`, if set, while
 * a lane's token is being rotated).
 *
 *   node scripts/deploy.ts status          --url https://mipi.example.workers.dev
 *   node scripts/deploy.ts version         --url …   (prints the deployed MiPi version)
 *   node scripts/deploy.ts backup          --url … --out backup.json
 *   node scripts/deploy.ts restore         --url … --file backup.json --confirm <export's MiPi version>
 *   node scripts/deploy.ts restore-bookmark --url … --bookmark <bookmark>
 *   node scripts/deploy.ts check-rollback  --from <deployed version> --to <target version> [--force]
 *                                           [--include-unreleased]   (count `.changeset/` one-way changes too)
 *   node scripts/deploy.ts vault-check     --url …   (refuses a deploy whose MIPI_VAULT_KEY would lock bot secrets,
 *                                                     or whose MIPI_PC_TOKEN_KEY isn't a key)
 *
 * A backup pauses the agent for as long as the export takes (its harness is closed and doors answer 503), then
 * reopens it. A restore wipes the agent first; the startup guard then decides whether the running build may open it.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { adminClientFromEnv, hasAgentToBackUp } from "./admin-client.ts";
import { readChangesets } from "./changesets.ts";
import { oneWayChangesets, oneWayReleasesCrossed, parseChangelog } from "./release-notes.ts";
import { type DeployedVault, pcTokenKeyCheck, vaultDeployCheck } from "./vault-check.ts";

interface ExportRow {
  readonly table: string;
  readonly rowid: number;
  readonly values: Record<string, unknown>;
}

interface Backup {
  readonly header: {
    readonly meta: { readonly app_version?: string };
    readonly exportedAt: string;
  };
  readonly rows: readonly ExportRow[];
  readonly counts: Readonly<Record<string, number>>;
  readonly status: { readonly bookmark?: string; readonly meta: Record<string, string> };
}

const { positionals, values: flags } = parseArgs({
  allowPositionals: true,
  options: {
    url: { type: "string" },
    out: { type: "string" },
    file: { type: "string" },
    confirm: { type: "string" },
    bookmark: { type: "string" },
    from: { type: "string" },
    to: { type: "string" },
    force: { type: "boolean", default: false },
    "include-unreleased": { type: "boolean", default: false },
  },
});

function required(name: keyof typeof flags): string {
  const value = flags[name];
  if (typeof value !== "string" || value.length === 0) throw new Error(`--${name} is required`);
  return value;
}

/**
 * The admin API with this lane's `ADMIN_TOKEN` (falling back to `ADMIN_TOKEN_PREVIOUS` during a rotation) and, once
 * Cloudflare Access is on, its service token (`CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET`).
 */
const adminClient = (url: string) => adminClientFromEnv(url, process.env);

const countsOf = (rows: readonly ExportRow[]): Record<string, number> => {
  const counts: Record<string, number> = {};
  for (const { table } of rows) counts[table] = (counts[table] ?? 0) + 1;
  return counts;
};

async function exportOnce(call: ReturnType<typeof adminClient>): Promise<Backup | undefined> {
  const status = await call<Backup["status"]>("GET", "/api/admin/status");
  const header = await call<Backup["header"]>("POST", "/api/admin/export/begin");
  const rows: ExportRow[] = [];
  let failure: unknown;
  try {
    let cursor: string | undefined;
    do {
      const query = cursor === undefined ? "" : `?cursor=${encodeURIComponent(cursor)}`;
      const page = await call<{ rows: ExportRow[]; next?: unknown }>(
        "GET",
        `/api/admin/export/page${query}`,
      );
      rows.push(...page.rows);
      cursor = page.next === undefined ? undefined : JSON.stringify(page.next);
    } while (cursor !== undefined);
  } catch (error) {
    failure = error;
  }
  // Always end the export (which reopens the agent), even if a page failed; then report the failure.
  const { consistent } = await call<{ consistent: boolean }>("POST", "/api/admin/export/end");
  if (failure !== undefined) throw failure;
  if (!consistent) return undefined;
  return { header, rows, counts: countsOf(rows), status };
}

async function backup(): Promise<void> {
  const url = required("url");
  const out = required("out");
  const call = adminClient(url);
  // Only a first deploy (404) goes ahead without a backup; a wrong token or a failing Worker stops the deploy.
  if (!(await hasAgentToBackUp(call))) {
    console.log(`No backup: ${url} has no agent yet (404)`);
    return;
  }
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const result = await exportOnce(call);
    if (result !== undefined) {
      writeFileSync(out, JSON.stringify(result));
      console.log(
        `Backup of MiPi ${result.header.meta.app_version ?? "?"}: ${result.rows.length} rows ` +
          `${JSON.stringify(result.counts)} → ${out}` +
          (result.status.bookmark === undefined ? "" : `; bookmark ${result.status.bookmark}`),
      );
      return;
    }
    console.log(`Export attempt ${attempt} saw a write while exporting; retrying.`);
  }
  throw new Error("Could not take a consistent backup");
}

async function restore(): Promise<void> {
  const url = required("url");
  const data = JSON.parse(readFileSync(required("file"), "utf8")) as Backup;
  const confirm = required("confirm");
  const call = adminClient(url);
  console.log(
    `Restoring ${data.rows.length} rows from MiPi ${data.header.meta.app_version} (${data.header.exportedAt})`,
  );
  await call("POST", "/api/admin/restore/begin", { header: data.header, confirm });
  const batch = 200;
  for (let index = 0; index < data.rows.length; index += batch) {
    await call("POST", "/api/admin/restore/rows", { rows: data.rows.slice(index, index + batch) });
  }
  const status = await call<{ state: unknown; rows: unknown }>("POST", "/api/admin/restore/end", {
    rows: data.counts,
  });
  console.log(
    `Restored. Agent state: ${JSON.stringify(status.state)}; rows ${JSON.stringify(status.rows)}`,
  );
}

async function restoreBookmark(): Promise<void> {
  const bookmark = required("bookmark");
  const result = await adminClient(required("url"))("POST", "/api/admin/restore-bookmark", {
    bookmark,
    confirm: bookmark.slice(0, 8),
  });
  console.log(`Bookmark restore requested: ${JSON.stringify(result)}`);
}

/** Prints the deployed build's MiPi version (the deploy's health check and the rollback's check use it). */
async function version(): Promise<void> {
  const result = await adminClient(required("url"))<{ build: { mipi: string } }>(
    "GET",
    "/api/admin/status",
  );
  console.log(result.build.mipi);
}

async function status(): Promise<void> {
  console.log(
    JSON.stringify(await adminClient(required("url"))("GET", "/api/admin/status"), null, 2),
  );
}

/**
 * Before `wrangler deploy` (COD-255): the key this deploy ships (`MIPI_VAULT_KEY`, and `MIPI_VAULT_KEY_PREVIOUS` while
 * rotating, from the environment) against what the running agent stored. A lane with no agent yet passes. First, with
 * no call to the lane, the computers relay's key (`MIPI_PC_TOKEN_KEY`, MIPI-153) must be a key if it is set.
 */
async function vaultCheck(): Promise<void> {
  const pcKey = pcTokenKeyCheck(process.env.MIPI_PC_TOKEN_KEY);
  if (!pcKey.ok) throw new Error(`Key check refused the deploy: ${pcKey.reason}`);
  console.log(`Key check: ${pcKey.message}`);
  const call = adminClient(required("url"));
  // A new lane (404) has no vault yet, but its key is still checked: a malformed one would lock it from the start.
  const status = (await hasAgentToBackUp(call))
    ? await call<{ vault?: DeployedVault }>("GET", "/api/admin/status")
    : {};
  const result = await vaultDeployCheck(status.vault, {
    current: process.env.MIPI_VAULT_KEY,
    previous: process.env.MIPI_VAULT_KEY_PREVIOUS,
  });
  if (!result.ok) throw new Error(`Vault check refused the deploy: ${result.reason}`);
  console.log(`Vault check: ${result.message}`);
}

function checkRollback(): void {
  const from = required("from");
  const to = required("to");
  const crossed = oneWayReleasesCrossed(
    parseChangelog(readFileSync("CHANGELOG.md", "utf8")),
    from,
    to,
    flags["include-unreleased"],
  ).map(({ version }) => version);
  // A lane deployed from main (staging always, production by hand) carries the changesets no release has taken in yet.
  // When the deployed version is main's, a rollback may cross those too, even back to that same version's tag.
  const main = JSON.parse(readFileSync("package.json", "utf8")) as { version: string };
  if (flags["include-unreleased"] && from === main.version) {
    const unreleased = oneWayChangesets(readChangesets()).map((name) => `${name} (unreleased)`);
    crossed.unshift(...unreleased);
  }
  if (crossed.length === 0) {
    console.log(`Rollback ${from} → ${to} crosses no one-way release.`);
    return;
  }
  const list = crossed.join(", ");
  if (!flags.force) {
    throw new Error(
      `Rollback ${from} → ${to} crosses one-way release(s) ${list}: ${to} can't read data written since. ` +
        "Restore a backup taken before them first, then roll back with --force.",
    );
  }
  console.log(
    `Rolling back across one-way release(s) ${list} (--force): restore a pre-upgrade backup next.`,
  );
}

const commands: Record<string, () => void | Promise<void>> = {
  status,
  version,
  backup,
  restore,
  "restore-bookmark": restoreBookmark,
  "check-rollback": checkRollback,
  "vault-check": vaultCheck,
};

const command = commands[positionals[0] ?? ""];
if (command === undefined) {
  console.error(`Usage: node scripts/deploy.ts <${Object.keys(commands).join("|")}> [options]`);
  process.exit(2);
}
try {
  await command();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
