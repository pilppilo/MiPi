/**
 * Reads the Pi Durable ledger and the `pi-ledger L<n>` comments in `src/`, `scripts/` and `test/`.
 *
 *   pnpm ledger           prints the open entries and where each lives in the code
 *   pnpm ledger --check   fails if comments and entries disagree (part of `pnpm check`)
 */
import { readFileSync } from "node:fs";
import {
  LEDGER_PATH,
  type LedgerEntry,
  type LedgerMarker,
  ledgerProblems,
  openEntriesReport,
  parseLedger,
} from "./ledger.ts";
import { extractRepo, formatDiagnostic } from "./ts-extract.ts";

/**
 * The ledger's entries and the markers in `src/`, `scripts/` and `test/`: the `pi-ledger` comments the TypeScript
 * scanner finds (`scripts/ts-extract.ts`), so an example in a string or a test fixture is never read as one.
 */
function readLedger(): { entries: LedgerEntry[]; markers: LedgerMarker[] } {
  const entries = parseLedger(readFileSync(LEDGER_PATH, "utf8"));
  const extraction = extractRepo(".");
  if (extraction.diagnostics.length > 0) {
    for (const diagnostic of extraction.diagnostics) console.error(formatDiagnostic(diagnostic));
    process.exit(1);
  }
  const markers = [...extraction.files.values()].flatMap((file) => file.markers);
  return { entries, markers };
}

if (process.argv.includes("--check")) {
  const { entries, markers } = readLedger();
  const problems = ledgerProblems(entries, markers);
  if (problems.length > 0) {
    console.error(
      `${LEDGER_PATH} and the code disagree:\n${problems.map((p) => `  - ${p}`).join("\n")}`,
    );
    process.exit(1);
  }
} else {
  const { entries, markers } = readLedger();
  console.log(openEntriesReport(entries, markers));
}
