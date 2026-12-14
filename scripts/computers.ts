/**
 * The owner's computers, headless (MIPI-153): pair a PC, check it, set its roots, revoke or remove it, through the
 * lane's admin API with the deploy credentials (the Access service token, or `ADMIN_TOKEN` before Access).
 *
 *   node scripts/computers.ts list   --url https://mipi-staging.<you>.workers.dev
 *   node scripts/computers.ts pair   --url … [--name "Desk PC"] [--computer <id>]   (with --computer: re-pair it)
 *   node scripts/computers.ts check  --url … --computer <id>
 *   node scripts/computers.ts roots  --url … --computer <id> [<folder> …]           (no folder: none allowed)
 *   node scripts/computers.ts revoke --url … --computer <id>
 *   node scripts/computers.ts remove --url … --computer <id>
 *
 * The credentials come from the environment: `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`, or `ADMIN_TOKEN`.
 * Setup and the install commands: docs/computers.md.
 */
import { parseArgs } from "node:util";
import { AdminError, adminClientFromEnv } from "./admin-client.ts";

const COMMANDS = ["list", "pair", "check", "roots", "revoke", "remove"] as const;
type Command = (typeof COMMANDS)[number];
const BASE = "/api/admin/gateways/computers";

const usage = `Usage: node scripts/computers.ts <${COMMANDS.join("|")}> --url <lane URL> [--computer <id>] [--name <name>] [<folder> …]`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    url: { type: "string" },
    computer: { type: "string" },
    name: { type: "string" },
  },
});
const [command, ...folders] = positionals;
if (!COMMANDS.includes(command as Command) || values.url === undefined) {
  console.error(usage);
  process.exit(2);
}
const needsComputer = command !== "list" && command !== "pair";
if (needsComputer && values.computer === undefined) {
  console.error(`${command} needs --computer <id> (list shows the ids)`);
  process.exit(2);
}

const call = adminClientFromEnv(values.url, process.env);

/** The commands to run on the PC, for the code `pair` made. */
function installHelp(reply: { code: string; expiresAt: string; gateway: string }): string {
  const name = values.name === undefined ? "" : ` --name "${values.name}"`;
  return [
    `Pairing code: ${reply.code} (one use, until ${reply.expiresAt})`,
    "",
    "On Linux (pi-env 1.10.0, from the npm package @earendil-works/pi-env, bin/pi-env-linux-x64/pi-env):",
    `  printf '%s' '${reply.code}' | ./pi-env install --gateway ${reply.gateway} --code-stdin${name}`,
    "",
    "On Windows, in PowerShell (bin\\pi-env-windows-x64\\pi-env.exe; Git for Windows must be installed):",
    `  '${reply.code}' | .\\pi-env.exe install --gateway ${reply.gateway} --code-stdin${name}`,
    "",
    "Then: node scripts/computers.ts list --url … (it shows online once the PC connects), and check.",
  ].join("\n");
}

try {
  const computer = values.computer;
  switch (command as Command) {
    case "list":
      console.log(JSON.stringify(await call("GET", `${BASE}/computers`), null, 2));
      break;
    case "pair": {
      const reply = await call<{ code: string; expiresAt: string; gateway: string }>(
        "POST",
        `${BASE}/pair`,
        {
          ...(values.name === undefined ? {} : { name: values.name }),
          ...(computer === undefined ? {} : { computer }),
        },
      );
      console.log(installHelp(reply));
      break;
    }
    case "check":
    case "revoke":
    case "remove":
      console.log(JSON.stringify(await call("POST", `${BASE}/${command}`, { computer }), null, 2));
      break;
    case "roots":
      console.log(
        JSON.stringify(await call("POST", `${BASE}/roots`, { computer, roots: folders }), null, 2),
      );
      break;
  }
} catch (error) {
  console.error(error instanceof AdminError ? error.message : String(error));
  process.exit(1);
}
