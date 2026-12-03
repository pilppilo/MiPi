/**
 * Removes build and local Wrangler output (`.wrangler`, `dist`). Cross-platform replacement for `shx rm -rf`.
 *
 *   node scripts/clean.ts
 */
import { rmSync } from "node:fs";

for (const directory of [".wrangler", "dist"]) {
  rmSync(new URL(`../${directory}`, import.meta.url), {
    recursive: true,
    force: true,
    maxRetries: 3,
  });
}
