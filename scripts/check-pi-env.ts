/**
 * Offline drift check for the pinned `pi-env` binary in `src/extensions/optional/computers/install.ts`: asserts
 * `PI_ENV_VERSION` matches `package.json`'s `@earendil-works/pi-durable` and `PI_ENV_INTEGRITY` is a canonical
 * 64-byte base64 SHA-512 digest. Makes no network calls. Part of `pnpm check`.
 *
 *   node scripts/check-pi-env.ts
 */
import { readFileSync } from "node:fs";
import { PI_ENV_INSTALL_PATH, piEnvPinProblems, readPiEnvPin } from "./pi-upgrade.ts";
import { PI_DURABLE_PACKAGE } from "./pi-version.ts";

const packageJsonRaw = readFileSync("package.json", "utf8");
const installTsRaw = readFileSync(PI_ENV_INSTALL_PATH, "utf8");
const problems = piEnvPinProblems(packageJsonRaw, installTsRaw);

if (problems.length > 0) {
  console.error(
    `pi-env pin check failed:\n${problems.map((problem) => `  - ${problem}`).join("\n")}`,
  );
  process.exit(1);
}

const { version } = readPiEnvPin(installTsRaw);
console.log(`pi-env pin matches ${PI_DURABLE_PACKAGE} (${version}).`);
