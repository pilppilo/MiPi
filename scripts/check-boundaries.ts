/**
 * Fails when one extension imports another, when the web session core (`src/client/session/`) imports React,
 * PartySocket or the rest of the client, or when a script a workflow runs without `pnpm install` loads anything
 * outside `scripts/`, when Worker-side code asks fetch for `redirect: "error"`, when core outside the model seam names an
 * optional extension, or when an extension decides for itself whether to ask the owner (`scripts/boundaries.ts`). Part of
 * `pnpm check`.
 *
 *   node scripts/check-boundaries.ts
 */
import { readdirSync } from "node:fs";
import { join } from "node:path";
import {
  boundaryProblems,
  type BoundaryProblem,
  coreProviderProblems,
  permissionProblems,
  redirectErrorProblems,
  sessionCoreProblems,
  standaloneProblems,
  WORKER_SOURCE_DIRS,
} from "./boundaries.ts";
import { extractRepo, formatDiagnostic } from "./ts-extract.ts";

/** Scripts a workflow job runs with Node alone, with no `pnpm install` step (`heartbeat.yml`, `plane-sync.yml`, `check.yml`, `pr-target.yml`). */
const STANDALONE_SCRIPTS = [
  "scripts/heartbeat.ts",
  "scripts/plane-sync.ts",
  "scripts/pr-target.ts",
  "scripts/sandbox-image-changed.ts",
  // Copied out of `main` by `rollback.yml` and run in an old release's checkout.
  "scripts/sandbox-image.ts",
];

// One extraction for every check, the same one `pnpm arch:map` draws (`scripts/ts-extract.ts`).
const extraction = extractRepo(".");
if (extraction.diagnostics.length > 0) {
  for (const diagnostic of extraction.diagnostics) console.error(formatDiagnostic(diagnostic));
  console.error(
    `${extraction.diagnostics.length} file(s) the TypeScript compiler can't read for the checks.`,
  );
  process.exit(1);
}
const all = [...extraction.files.values()];
const under = (prefix: string) => all.filter((file) => file.path.startsWith(prefix));

function report(problems: readonly BoundaryProblem[], what: string, ok: string): void {
  for (const { file, line, specifier, reason } of problems) {
    console.error(`${file}${line === undefined ? "" : `:${line}`}: "${specifier}": ${reason}`);
  }
  if (problems.length > 0) {
    console.error(`${problems.length} ${what} problem(s).`);
    process.exit(1);
  }
  console.log(ok);
}

const extensionFiles = under("src/extensions/");
report(
  boundaryProblems(extensionFiles),
  "extension boundary",
  `Extension boundaries hold (${extensionFiles.length} files).`,
);

report(
  permissionProblems(extensionFiles),
  "permission",
  "No extension outside the allowed ones asks the owner itself.",
);

const sessionFiles = under("src/client/session/");
report(
  sessionCoreProblems(sessionFiles),
  "session core boundary",
  `The session core imports no host (${sessionFiles.length} files).`,
);

report(
  standaloneProblems(STANDALONE_SCRIPTS, extraction.files),
  "standalone script",
  `Standalone scripts load only node: modules and scripts/ (${STANDALONE_SCRIPTS.join(", ")}).`,
);

const workerFiles = all.filter((file) =>
  WORKER_SOURCE_DIRS.some((dir) => file.path.startsWith(dir)),
);
report(
  redirectErrorProblems(workerFiles),
  "Worker fetch redirect",
  `No Worker code asks fetch for redirect "error" (${workerFiles.length} files).`,
);

const optional = readdirSync(join("src", "extensions", "optional"), { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name);
report(
  coreProviderProblems(workerFiles, optional),
  "core provider",
  `Core names no optional extension outside the model seam (${optional.join(", ")}).`,
);
