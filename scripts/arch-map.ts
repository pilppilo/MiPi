/**
 * Writes the architecture map (MIPI-103): one self-contained HTML page drawn from the source (`scripts/arch.ts`), with
 * `docs/architecture.md` as its prose. Running it twice on the same code writes the same bytes.
 *
 *   pnpm arch:map              writes .arch-map/index.html
 *   pnpm arch:map <file>       writes <file>
 *
 * Publish the file as a Claude artifact, or open it in a browser. It reads only; it changes nothing in the repo.
 */
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { PROFILE_TABLE } from "../src/extensions/profiles.ts";
import { buildModel, renderPage } from "./arch.ts";
import type { SourceFile } from "./boundaries.ts";
import { LEDGER_PATH } from "./ledger.ts";

const OUTPUT = process.argv[2] ?? join(".arch-map", "index.html");

function sourceFiles(directory: string): string[] {
  let entries;
  try {
    if (!lstatSync(directory).isDirectory()) return [];
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((entry) => {
    if (entry.isSymbolicLink()) return [];
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === "fixtures" ? [] : sourceFiles(path);
    return entry.isFile() && /\.(ts|tsx)$/.test(entry.name) ? [path] : [];
  });
}

/** `https://github.com/<owner>/<repo>` from the origin remote, whether it is SSH or HTTPS; undefined without one. */
function repoUrl(): string | undefined {
  let remote: string;
  try {
    remote = execFileSync("git", ["remote", "get-url", "origin"], { encoding: "utf8" }).trim();
  } catch {
    return undefined;
  }
  const match = /github\.com[:/]([^/]+)\/(.+?)(?:\.git)?$/.exec(remote);
  return match === null ? undefined : `https://github.com/${match[1]}/${match[2]}`;
}

const files: SourceFile[] = ["src", "scripts", "test"]
  .flatMap((dir) => sourceFiles(dir))
  .map((path) => ({
    path: relative(".", path).split(sep).join("/"),
    // LF only, so a Windows checkout writes the same page.
    text: readFileSync(path, "utf8").replace(/\r\n/g, "\n"),
  }));

const pkg = JSON.parse(readFileSync("package.json", "utf8")) as {
  version: string;
  dependencies: Record<string, string>;
};

const model = buildModel({
  files,
  ledgerMarkdown: readFileSync(LEDGER_PATH, "utf8").replace(/\r\n/g, "\n"),
  profiles: PROFILE_TABLE,
  version: pkg.version,
  piVersion: pkg.dependencies["@earendil-works/pi-durable"] ?? "unknown",
});

const html = renderPage(model, {
  repoUrl: repoUrl(),
  branch: "main",
  architectureMarkdown: readFileSync(join("docs", "architecture.md"), "utf8").replace(
    /\r\n/g,
    "\n",
  ),
});

mkdirSync(dirname(OUTPUT), { recursive: true });
writeFileSync(OUTPUT, html);

const problems = model.checks.reduce((sum, check) => sum + check.problems.length, 0);
console.log(
  `Wrote ${OUTPUT}: ${model.files.length} files in ${model.areas.length} areas, ${model.edges.length} area imports, ` +
    `${model.tools.length} tools, ${model.ledger.filter((entry) => entry.open).length} open ledger entries` +
    (problems === 0 ? "." : `, ${problems} boundary problem(s): see the map.`),
);
