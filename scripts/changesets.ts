/**
 * Reads the changesets waiting in `.changeset/` for the next release (not its README or config, and not `pre/`).
 * Node built-ins only: the rollback workflow runs `deploy.ts check-rollback` before `pnpm install`.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Changeset } from "./release-notes.ts";

export function readChangesets(dir = ".changeset"): readonly Changeset[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md") && entry.name !== "README.md")
    .map(({ name }) => ({ name, body: readFileSync(join(dir, name), "utf8") }))
    .sort((a, b) => a.name.localeCompare(b.name));
}
