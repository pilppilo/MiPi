/** When `check.yml` runs the upgrade check, and when it leaves out going back (`scripts/plug-upgrade-changed.ts`, MIPI-279). */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { addsOneWay, UPGRADE_PATHS, upgradeDecision } from "../scripts/plug-upgrade-changed.ts";

const decide = (...files: string[]) => upgradeDecision("pull_request", () => files).run;

test("a change to the Worker or the check runs it, and one to the web app or the docs alone doesn't", () => {
  assert.equal(decide("src/extensions/optional/plugs/oauth.ts"), true);
  assert.equal(decide("docs/plugs.md", "src/agent/vault.ts"), true);
  assert.equal(decide("bench/plug-server.ts"), true);
  assert.equal(decide("src/client/SettingsPlugsSection.tsx", "docs/plugs.md"), false);
  assert.equal(decide("src/client/keys.ts", "src/protocol.ts"), true);
  for (const path of UPGRADE_PATHS) assert.ok(existsSync(join(import.meta.dirname, "..", path)));
});

test("runs on a push, and whenever the changes can't be told", () => {
  assert.equal(upgradeDecision("push", () => []).run, true);
  assert.equal(decide(), true);
  const unreadable = () => {
    throw new Error("no merge");
  };
  assert.equal(upgradeDecision("pull_request", unreadable).run, true);
});

test("only a one-way warning the commit itself adds leaves out going back", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "mipi-one-way-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.com",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd: dir, encoding: "utf8", stdio: "pipe" },
    );
  const commit = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
    git("add", "-A");
    git("commit", "-q", "-m", path);
  };
  git("init", "-q", "-b", "main");
  commit(".changeset/old.md", "> **One-way:** an earlier one\n");
  // The first commit has nothing before it to compare with.
  assert.equal(addsOneWay(dir), false);
  commit("docs/notes.md", "**One-way:** is how a changeset says it\n");
  assert.equal(addsOneWay(dir), false);
  commit(".changeset/new.md", "> **One-way:** older builds can't read this\n");
  assert.equal(addsOneWay(dir), true);
});

test("the workflow compares with the commit before, and passes the flags on", () => {
  const workflow = readFileSync(
    join(import.meta.dirname, "..", ".github", "workflows", "check.yml"),
    "utf8",
  );
  assert.match(
    workflow,
    /bench upgrade --base HEAD\^1 --head HEAD \$\{\{ steps\.upgrade\.outputs\.flags \}\}/,
  );
});
