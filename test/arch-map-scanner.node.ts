import { execFileSync } from "node:child_process";
import { doesNotMatch, match } from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../scripts/arch-map.ts", import.meta.url));

function fixture(t: TestContext): { repo: string; outside: string } {
  const root = mkdtempSync(join(tmpdir(), "mipi-arch-map-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  const outside = join(root, "outside");
  mkdirSync(join(repo, "src"), { recursive: true });
  mkdirSync(join(repo, "docs"));
  mkdirSync(outside);
  writeFileSync(join(repo, "src", "regular.ts"), "export {};\n");
  const marker = ["pi", "ledger"].join("-");
  writeFileSync(join(outside, "outside.ts"), `// ${marker} L1\nexport {};\n`);
  writeFileSync(join(repo, "docs", "architecture.md"), "# Architecture\n");
  writeFileSync(join(repo, "docs", "pi-durable-ledger.md"), "## Open\n\n### L1 · Fixture\n");
  writeFileSync(join(repo, "package.json"), '{"version":"0.0.0-test","dependencies":{}}\n');
  return { repo, outside };
}

function generate(repo: string): string {
  execFileSync(process.execPath, [script, "--partial"], {
    cwd: repo,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return readFileSync(join(repo, ".arch-map", "index.html"), "utf8");
}

test("architecture map skips linked source directories, including scan roots", (t) => {
  const { repo, outside } = fixture(t);
  const directoryLink = process.platform === "win32" ? "junction" : "dir";
  symlinkSync(outside, join(repo, "src", "linked-dir"), directoryLink);
  symlinkSync(outside, join(repo, "scripts"), directoryLink);

  const page = generate(repo);
  match(page, /data-path="src\/regular\.ts"/);
  doesNotMatch(page, /linked-dir|outside\.ts/);
});

test("architecture map skips linked source files", (t) => {
  const { repo, outside } = fixture(t);
  try {
    symlinkSync(join(outside, "outside.ts"), join(repo, "src", "linked-file.ts"), "file");
  } catch (error) {
    if (
      process.platform === "win32" &&
      error instanceof Error &&
      "code" in error &&
      error.code === "EPERM"
    ) {
      t.skip("Creating file symlinks requires Windows Developer Mode or elevated privileges.");
      return;
    }
    throw error;
  }

  const page = generate(repo);
  match(page, /data-path="src\/regular\.ts"/);
  doesNotMatch(page, /linked-file\.ts/);
});
