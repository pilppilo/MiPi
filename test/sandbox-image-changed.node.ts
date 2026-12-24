/**
 * When `check.yml` builds the sandbox image (`scripts/sandbox-image-changed.ts`, MIPI-197), over real git merges like
 * the one GitHub checks out for a pull request.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  imageDecision,
  mergedFiles,
  SANDBOX_IMAGE_PATHS,
} from "../scripts/sandbox-image-changed.ts";

const IMAGE = "src/extensions/optional/cloudflare-sandbox/image/Dockerfile";

/** A repo on `main` with one commit, and helpers to add to it. */
function repo(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "mipi-image-changed-"));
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
    git("commit", "-m", path);
  };
  git("init", "-q", "-b", "main");
  commit(IMAGE, "FROM scratch\n");
  return { dir, git, commit };
}

test("a pull request that changes nothing of the image skips it, whatever main changed meanwhile", (t) => {
  const { dir, git, commit } = repo(t);
  git("checkout", "-q", "-b", "pr");
  commit("docs/a page.md", "hello\n");
  git("checkout", "-q", "main");
  commit(IMAGE, "FROM scratch\n# newer\n");
  git("merge", "-q", "--no-ff", "-m", "merge", "pr");
  assert.deepEqual(mergedFiles(dir), ["docs/a page.md"]);
  assert.equal(imageDecision("pull_request", () => mergedFiles(dir)).build, false);
});

test("a pull request that changes the image, or moves a file out of it, builds it", (t) => {
  const { dir, git, commit } = repo(t);
  git("checkout", "-q", "-b", "pr");
  git("mv", IMAGE, "Dockerfile");
  git("commit", "-q", "-m", "move");
  git("checkout", "-q", "main");
  commit("README.md", "main\n");
  git("merge", "-q", "--no-ff", "-m", "merge", "pr");
  assert.deepEqual(mergedFiles(dir), ["Dockerfile", IMAGE]);
  assert.equal(imageDecision("pull_request", () => mergedFiles(dir)).build, true);
});

test("builds whenever the changes can't be told: no merge commit, no git, nothing found", (t) => {
  const { dir, commit } = repo(t);
  commit("README.md", "one\n");
  assert.equal(imageDecision("pull_request", () => mergedFiles(dir)).build, true);
  rmSync(join(dir, ".git"), { recursive: true, force: true });
  assert.equal(imageDecision("pull_request", () => mergedFiles(dir)).build, true);
  assert.equal(imageDecision("pull_request", () => []).build, true);
});

test("a push builds without looking, and each of the image's own files counts", () => {
  const unread = () => assert.fail("a push doesn't need the changed files");
  assert.equal(imageDecision("push", unread).build, true);
  assert.equal(imageDecision(undefined, unread).build, true);
  for (const path of SANDBOX_IMAGE_PATHS) {
    // A renamed file would never match again, and the image would quietly stop being built.
    assert.ok(existsSync(new URL(`../${path}`, import.meta.url)), path);
    const file = path.endsWith("/") ? `${path}image/start.sh` : path;
    assert.equal(imageDecision("pull_request", () => ["README.md", file]).build, true, file);
  }
  const near = ["src/extensions/optional/cloudflare-sandbox.ts", "docs/wrangler.jsonc"];
  assert.equal(imageDecision("pull_request", () => near).build, false);
});
