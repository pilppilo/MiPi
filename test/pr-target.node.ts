/** Which branch a pull request may go into (`scripts/pr-target.ts`, MDIST-30), over a real git history. */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import {
  BOOTSTRAP_BRANCH,
  crossedCommits,
  lineOf,
  targetProblem,
  type PullRequest,
} from "../scripts/pr-target.ts";

const pr = (changes: Partial<PullRequest>): PullRequest => ({
  title: "Example",
  body: null,
  head: "topic",
  base: "main",
  sameRepository: true,
  ...changes,
});

test("work goes into its own line, and a pull request that names no issue into either", () => {
  for (const ok of [
    pr({ title: "MIPI-1: Example", head: "mipi-1-example", body: "Fixes MIPI-1" }),
    pr({ title: "MDIST-6: Example", head: "mdist-6-example", base: "mdist" }),
    pr({ title: "MIPI-1: Part two", head: "mipi-1-two", base: "mipi-1-example" }),
    pr({ title: "MDIST-6: Part two", head: "mdist-6-two", base: "mdist-6-example" }),
    pr({ title: "Bump dependencies", head: "dependabot/npm_and_yarn/x" }),
    pr({ title: "Fix a typo", base: "mdist" }),
    // Only a closing line counts in the body.
    pr({ title: "MDIST-6: Example", body: "Follows MIPI-250.", base: "mdist" }),
  ]) {
    assert.equal(targetProblem(ok, 0), undefined, JSON.stringify(ok));
  }
});

test("a MIPI issue in the title, the branch or a closing line is refused on mdist", () => {
  for (const base of ["mdist", "mdist-6-example"]) {
    for (const wrong of [
      { title: "MIPI-94: Example" },
      { head: "mipi-94-example" },
      { body: "Fixes MIPI-94" },
      { title: "MDIST-6: Example", body: "Closes [MIPI-94](https://plane.example/MIPI-94)" },
    ]) {
      assert.match(targetProblem(pr({ ...wrong, base }), 0) ?? "", /names MIPI-94/);
    }
  }
});

test("an MDIST issue is refused on main and its feature branches", () => {
  for (const base of ["main", "mipi-1-example"]) {
    for (const wrong of [
      { title: "MDIST-6: Example" },
      { head: "mdist-6-example" },
      { body: "Implements MDIST-6" },
    ]) {
      assert.match(targetProblem(pr({ ...wrong, base }), 0) ?? "", /names MDIST-6/);
    }
  }
});

test("mdist never goes into main, and only the bootstrap branch is excepted, from this repository", () => {
  assert.match(targetProblem(pr({ head: "mdist" }), 0) ?? "", /never goes back/);
  assert.match(targetProblem(pr({ head: "topic" }), 2) ?? "", /2 commit\(s\) from mdist/);

  const bootstrap = pr({ title: "MDIST-30: Example", head: BOOTSTRAP_BRANCH });
  assert.equal(targetProblem(bootstrap, 0), undefined);
  assert.match(targetProblem(bootstrap, 1) ?? "", /names MDIST-30/);
  assert.match(targetProblem({ ...bootstrap, sameRepository: false }, 0) ?? "", /names MDIST-30/);
  assert.match(targetProblem({ ...bootstrap, head: "mdist-30-more" }, 0) ?? "", /names MDIST-30/);
});

test("an upstream sync may name MIPI issues, but only when it brings main", () => {
  const body = "Fixes MIPI-94\nFixes MIPI-250";
  for (const head of ["main", "mdist-sync-2026-12-28"]) {
    const sync = pr({ title: "Bring main into mdist (MIPI-250)", body, head, base: "mdist" });
    assert.equal(targetProblem(sync, 3), undefined);
    assert.match(targetProblem(sync, 0) ?? "", /brings no commit from main/);
    // A fork can give its branch any name.
    assert.match(targetProblem({ ...sync, sameRepository: false }, 3) ?? "", /names MIPI-250/);
  }
  const plain = pr({ title: "MDIST-6: Example", head: "mdist-6-example", base: "mdist" });
  assert.match(targetProblem(plain, 3) ?? "", /3 commit\(s\) from main/);
});

test("the line of a target branch", () => {
  assert.deepEqual(
    ["main", "mipi-1-x", "topic", "mdist", "mdist-6-x"].map((base) => lineOf(base)),
    ["main", "main", "main", "mdist", "mdist"],
  );
});

/** A clone's view: `origin/main` and, once `split` ran, `origin/mdist`, with one commit of its own on each. */
function history(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "mipi-pr-target-"));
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
    ).trim();
  const commit = (message: string) => {
    git("commit", "--quiet", "--allow-empty", "-m", message);
    return git("rev-parse", "HEAD");
  };
  const publish = (branch: string) => git("update-ref", `refs/remotes/origin/${branch}`, branch);
  git("init", "--quiet", "--initial-branch=main");
  commit("start");
  publish("main");
  const split = () => {
    git("branch", "mdist", "main");
    git("checkout", "--quiet", "mdist");
    commit("distribution work");
    publish("mdist");
    git("checkout", "--quiet", "main");
    commit("personal work");
    publish("main");
  };
  const branch = (name: string, from: string) => git("checkout", "--quiet", "-b", name, from);
  return { dir, git, commit, publish, split, branch };
}

test("before mdist exists nothing can cross over", (t) => {
  const { dir, git, branch, commit } = history(t);
  branch("topic", "main");
  const head = commit("work");
  assert.equal(crossedCommits(dir, head, "main"), 0);
  // Stacked on a branch like mdist-30-isolate-mdist.
  assert.equal(crossedCommits(dir, head, "mdist"), 0);

  // Without main the history can't be judged, so the check fails instead of passing.
  git("update-ref", "refs/remotes/origin/mdist", head);
  git("update-ref", "-d", "refs/remotes/origin/main");
  assert.throws(() => crossedCommits(dir, head, "main"));
});

test("commits that come from the other line are found, whatever the branch is called", (t) => {
  const { dir, branch, commit, split } = history(t);
  split();
  branch("from-main", "main");
  const fromMain = commit("work");
  branch("from-mdist", "mdist");
  const fromMdist = commit("work");

  assert.equal(crossedCommits(dir, fromMain, "main"), 0);
  assert.equal(crossedCommits(dir, fromMdist, "mdist"), 0);
  assert.equal(crossedCommits(dir, fromMdist, "main"), 1);
  assert.equal(crossedCommits(dir, fromMain, "mdist"), 1);
});

test("after a sync merged as a merge commit, both lines go on cleanly", (t) => {
  const { dir, git, branch, commit, publish, split } = history(t);
  split();
  branch("mdist-sync-1", "mdist");
  git("merge", "--quiet", "--no-ff", "-m", "Bring main into mdist", "main");
  assert.equal(crossedCommits(dir, git("rev-parse", "HEAD"), "mdist"), 1);
  git("checkout", "--quiet", "mdist");
  git("merge", "--quiet", "--no-ff", "-m", "Merge the sync", "mdist-sync-1");
  publish("mdist");

  branch("next-mdist", "mdist");
  assert.equal(crossedCommits(dir, commit("work"), "mdist"), 0);
  branch("next-main", "main");
  assert.equal(crossedCommits(dir, commit("work"), "main"), 0);
});

test("the command fails with the reason, and passes a right target", (t) => {
  const { dir, branch, commit, split } = history(t);
  split();
  branch("mdist-6-example", "mdist");
  const sha = commit("work");
  const run = (title: string) => {
    const path = join(dir, "event.json");
    const full_name = "pilppilo/MiPi";
    writeFileSync(
      path,
      JSON.stringify({
        repository: { full_name },
        pull_request: {
          title,
          body: null,
          head: { ref: "mdist-6-example", sha, repo: { full_name } },
          base: { ref: "mdist" },
        },
      }),
    );
    return spawnSync(process.execPath, [resolve("scripts/pr-target.ts")], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, GITHUB_EVENT_PATH: path },
    });
  };
  const right = run("MDIST-6: Example");
  assert.equal(right.status, 0, right.stderr);
  const wrong = run("MIPI-94: Example");
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /::error::Wrong target branch \(mdist\).*MIPI-94/);
});
