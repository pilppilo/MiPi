/**
 * Moves MiPi to another Pi Durable release: bumps the lockstep Pi packages together (pi-durable pins
 * those siblings exactly, so a mismatch installs two copies), installs, prints Pi Durable's changelog for the
 * range, and re-stamps `src/version.ts`. Then fix `src/agent/pi/` until `pnpm check` and `pnpm test` pass.
 *
 *   node scripts/upgrade-pi.ts 1.7.0
 *   node scripts/upgrade-pi.ts 1.6.0   (same version: a dry run of the whole procedure)
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import {
  parseNpmIntegrity,
  PI_ENV_INSTALL_PATH,
  rewritePackageManifest,
  rewritePiEnvPin,
  rewriteWorkspaceConfig,
} from "./pi-upgrade.ts";
import { isPiVersion, PI_ENV_PACKAGE } from "./pi-version.ts";
import { upstreamChanges } from "./release-notes.ts";

const target = process.argv[2];
if (target === undefined || !isPiVersion(target)) {
  console.error("Usage: node scripts/upgrade-pi.ts <version>   e.g. 1.7.0");
  process.exit(2);
}

// On Windows, pnpm is a .cmd shim, which only runs through a shell.
const run = (command: string, args: string[]) =>
  execFileSync(command, args, { stdio: "inherit", shell: process.platform === "win32" });

const manifest = rewritePackageManifest(readFileSync("package.json", "utf8"), target);
// New lockstep releases need exact exceptions to pnpm's minimum release age.
const workspace = rewriteWorkspaceConfig(readFileSync("pnpm-workspace.yaml", "utf8"), target);
const rawIntegrity = execFileSync(
  "npm",
  ["view", `${PI_ENV_PACKAGE}@${target}`, "dist.integrity"],
  { encoding: "utf8", shell: process.platform === "win32" },
);
const install = rewritePiEnvPin(
  readFileSync(PI_ENV_INSTALL_PATH, "utf8"),
  target,
  parseNpmIntegrity(rawIntegrity),
);
const { current } = manifest;
console.log(`Pi Durable ${current} → ${target} (${manifest.updated.join(", ")})`);
console.log(`pi-env ${install.current} → ${target} (${PI_ENV_INSTALL_PATH})`);
if (manifest.preserved.length > 0) {
  console.log("Preserved package.json pins: " + manifest.preserved.join(", "));
}
if (workspace.preserved.length > 0) {
  console.log("Preserved pnpm release-age exceptions: " + workspace.preserved.join(", "));
}

writeFileSync("package.json", manifest.content);
writeFileSync("pnpm-workspace.yaml", workspace.content);
writeFileSync(PI_ENV_INSTALL_PATH, install.content);

// The manifest changed on purpose, including when the caller is running in CI.
run("pnpm", ["install", "--no-frozen-lockfile"]);
run("node", ["scripts/stamp-version.ts"]);

const changelog = readFileSync("node_modules/@earendil-works/pi-durable/CHANGELOG.md", "utf8");
const changes = upstreamChanges(changelog, current, target);
console.log(
  changes.length > 0
    ? `\n===== Pi Durable changes ${current} → ${target} =====\n\n${changes}\n`
    : `\nNo Pi Durable changelog entries between ${current} and ${target}.\n`,
);
console.log(`\n===== Built-in model catalog (pi-ai) against the pin =====\n`);
run("node", ["scripts/model-catalog.ts"]);
console.log(`\n===== Pi Durable ledger: recheck each open entry against the changes above =====\n`);
run("node", ["scripts/ledger-cli.ts"]);
console.log(`\nNext:
  1. Fix src/agent/pi/ until \`pnpm check\` and \`pnpm test\` pass (test/contract.test.ts names what moved).
  2. If the catalog changed: name removed models in the changeset (chats on them move to the default, ledger L17),
     then \`node scripts/model-catalog.ts --write\`.
  3. Update docs/pi-durable-ledger.md: close entries this release fixed (and delete their code), add new ones.
  4. \`pnpm changeset\`: a **Pi Durable** note (naming ledger entries added or closed), and a **Migration** note. If storage or task versions changed,
     add a "> [!WARNING]" line with **One-way:** so rollbacks past it are refused.
  5. Merge: it deploys to staging. Use it there for a day, then run the deploy workflow for production.`);
