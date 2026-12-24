/**
 * The owner's computers, headless (MIPI-153): pair a PC, check it, set its roots, revoke or remove it, through the
 * lane's admin API with the deploy credentials (the Access service token, or `ADMIN_TOKEN` before Access).
 *
 *   node scripts/computers.ts on     --url https://mipi-staging.<you>.workers.dev   (the master switch, off on a new lane)
 *   node scripts/computers.ts off    --url …                                          (pauses every PC, keeps the pairings)
 *   node scripts/computers.ts list   --url …
 *   node scripts/computers.ts pair   --url … [--name "Desk PC"] [--computer <id>]   (with --computer: re-pair it)
 *   node scripts/computers.ts check  --url … --computer <id>
 *   node scripts/computers.ts folders --url … --computer <id> [<folder>]            (folder names in it; default: home)
 *   node scripts/computers.ts roots  --url … --computer <id> [<folder> …]           (no folder: none allowed)
 *   node scripts/computers.ts revoke --url … --computer <id>
 *   node scripts/computers.ts remove --url … --computer <id>
 *   node scripts/computers.ts audit  --url … [--computer <id>] [--limit <n>] [--before <row id>]   (what happened, newest first)
 *
 * `--url` may be left out when `MIPI_URL` is set, so one shell needs it once. The credentials come from the
 * environment: `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`, or `ADMIN_TOKEN`. A wrong command line or missing
 * credentials print one line and exit (2 for usage, 1 otherwise), never a stack trace.
 * Setup and the install commands: docs/computers.md.
 */
import { parseArgs } from "node:util";
import { installCommands } from "../src/lib/computer-install.ts";
import { AdminError, adminClientFromEnv } from "./admin-client.ts";

const COMMANDS = [
  "on",
  "off",
  "list",
  "pair",
  "check",
  "folders",
  "roots",
  "revoke",
  "remove",
  "audit",
] as const;
type Command = (typeof COMMANDS)[number];
const BASE = "/api/admin/gateways/computers";

const usage = `Usage: node scripts/computers.ts <${COMMANDS.join("|")}> [--url <lane URL>] [--computer <id>] [--name <name>] [--limit <n>] [--before <row id>] [<folder> …]
  --url may be left out when MIPI_URL is set.`;

/** Prints a usage problem and exits 2. */
function usageError(problem: string): never {
  console.error(`${problem}\n${usage}`);
  process.exit(2);
}

/** The command line: parseArgs throws on an unknown option or a missing value, which is a usage problem too. */
function readArgs(): ReturnType<typeof parseCommandLine> {
  try {
    return parseCommandLine();
  } catch (error) {
    return usageError(error instanceof Error ? error.message : String(error));
  }
}

function parseCommandLine() {
  return parseArgs({
    allowPositionals: true,
    options: {
      url: { type: "string" },
      computer: { type: "string" },
      name: { type: "string" },
      limit: { type: "string" },
      before: { type: "string" },
    },
  });
}

const { values, positionals } = readArgs();
const isCommand = (value: string): value is Command =>
  (COMMANDS as readonly string[]).includes(value);
const [given, ...folders] = positionals;
if (given === undefined) usageError("No command given.");
if (!isCommand(given)) usageError(`Unknown command: ${given}`);
const command: Command = given;
// An empty value counts as unset, like the deploy's secrets.
const url = values.url || process.env.MIPI_URL || undefined;
if (url === undefined) usageError("No lane URL: pass --url <lane URL> or set MIPI_URL.");
const needsComputer =
  command !== "list" &&
  command !== "pair" &&
  command !== "on" &&
  command !== "off" &&
  command !== "audit";
if (needsComputer && values.computer === undefined) {
  usageError(`${command} needs --computer <id> (list shows the ids)`);
}

/** The commands to run on the PC, for the code `pair` made. The code carries the name. */
function installHelp(reply: { code: string; expiresAt: string; gateway: string }): string {
  const commands = installCommands(reply.gateway, reply.code);
  return [
    `Pairing code: ${reply.code} (one use, until ${reply.expiresAt})`,
    "",
    "On Linux:",
    `  ${commands.linux}`,
    "",
    "On Windows, in PowerShell (Git for Windows must be installed):",
    `  ${commands.windows}`,
    "",
    "Then: pnpm computers list (it shows online once the PC connects), and check.",
  ].join("\n");
}

try {
  // Inside the try: missing credentials are an AdminError, printed as one line.
  const call = adminClientFromEnv(url, process.env);
  const computer = values.computer;
  switch (command) {
    case "on":
    case "off":
      console.log(
        JSON.stringify(
          await call("POST", `${BASE}/switch`, { enabled: command === "on" }),
          null,
          2,
        ),
      );
      break;
    case "list":
      console.log(JSON.stringify(await call("GET", `${BASE}/computers`), null, 2));
      break;
    case "pair": {
      const reply = await call<{
        code: string;
        expiresAt: string;
        gateway: string;
      }>("POST", `${BASE}/pair`, {
        ...(values.name === undefined ? {} : { name: values.name }),
        ...(computer === undefined ? {} : { computer }),
      });
      console.log(installHelp(reply));
      break;
    }
    case "check": {
      const result = await call<{
        hello?: { version?: unknown; expectedVersion?: unknown };
      }>("POST", `${BASE}/check`, { computer });
      console.log(JSON.stringify(result, null, 2));
      const version = result.hello?.version;
      const expectedVersion = result.hello?.expectedVersion;
      if (
        typeof version === "string" &&
        typeof expectedVersion === "string" &&
        version !== expectedVersion
      ) {
        console.error(
          `Warning: pi-env ${version} differs from expected ${expectedVersion}. Re-run the install command to update.`,
        );
      }
      break;
    }
    case "revoke":
    case "remove":
      console.log(JSON.stringify(await call("POST", `${BASE}/${command}`, { computer }), null, 2));
      break;
    case "folders":
      if (folders.length > 1) usageError("folders takes at most one folder.");
      console.log(
        JSON.stringify(
          await call("POST", `${BASE}/folders`, {
            computer,
            ...(folders[0] === undefined ? {} : { path: folders[0] }),
          }),
          null,
          2,
        ),
      );
      break;
    case "roots":
      console.log(
        JSON.stringify(await call("POST", `${BASE}/roots`, { computer, roots: folders }), null, 2),
      );
      break;
    case "audit": {
      // The lane checks each one, so a wrong value is its message.
      const query = new URLSearchParams();
      if (computer !== undefined) query.set("computer", computer);
      if (values.limit !== undefined) query.set("limit", values.limit);
      if (values.before !== undefined) query.set("before", values.before);
      const search = query.size === 0 ? "" : `?${query}`;
      console.log(JSON.stringify(await call("GET", `${BASE}/audit${search}`), null, 2));
      break;
    }
    default: {
      const _: never = command;
      throw new Error(`Unhandled command: ${String(_)}`);
    }
  }
} catch (error) {
  console.error(error instanceof AdminError ? error.message : String(error));
  process.exit(1);
}
