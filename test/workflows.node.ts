/** What the GitHub workflows may do from which branch (MDIST-30, docs/mdist.md). */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";

interface Job {
  readonly uses?: string;
  readonly needs?: string | readonly string[];
  readonly if?: string;
  readonly environment?: string;
  readonly concurrency?: unknown;
  readonly steps?: readonly { readonly run?: string }[];
}
interface Workflow {
  readonly on: Readonly<Record<string, unknown>>;
  readonly concurrency?: unknown;
  readonly jobs: Readonly<Record<string, Job>>;
}

const dir = ".github/workflows";
const texts = new Map(
  readdirSync(dir)
    .filter((name) => name.endsWith(".yml"))
    .map((name) => [name.slice(0, -".yml".length), readFileSync(join(dir, name), "utf8")]),
);
const workflow = (name: string): Workflow => parse(texts.get(name) ?? "") as Workflow;
const GUARD = "./.github/workflows/main-only.yml";

test("every workflow that can be started by hand goes through main-only first", () => {
  const manual = [...texts.keys()].filter((name) => "workflow_dispatch" in workflow(name).on);
  assert.deepEqual(manual.sort(), [
    "canary",
    "deploy",
    "evals",
    "heartbeat",
    "release",
    "restore",
    "rollback",
    "spike-probe",
  ]);
  for (const name of manual) {
    const { jobs, concurrency } = workflow(name);
    const { "main-only": guard, ...rest } = jobs;
    assert.equal(guard?.uses, GUARD, name);
    // A refused run would otherwise replace one waiting in the same queue.
    assert.equal(concurrency, undefined, `${name}: concurrency belongs on the job`);
    for (const [id, job] of Object.entries(rest)) {
      assert.ok([job.needs].flat().includes("main-only"), `${name}: ${id} needs main-only`);
      // With one of these a job runs although main-only failed.
      assert.doesNotMatch(job.if ?? "", /always\(|failure\(|cancelled\(/, `${name}: ${id}`);
    }
  }
});

test(
  "main-only refuses a manual run from another branch or a tag, and nothing else",
  { skip: process.platform === "win32" && "the step runs on Linux" },
  () => {
    const script = workflow("main-only").jobs.guard?.steps?.[0]?.run ?? "";
    const status = (event: string, ref: string) =>
      spawnSync("bash", ["-e", "-c", script], {
        env: { ...process.env, GITHUB_EVENT_NAME: event, GITHUB_REF: ref },
      }).status;
    assert.equal(status("workflow_dispatch", "refs/heads/main"), 0);
    for (const ref of [
      "refs/heads/mdist",
      "refs/heads/main-2",
      "refs/tags/main",
      "refs/tags/0.1.0",
    ])
      assert.equal(status("workflow_dispatch", ref), 1, ref);
    for (const event of ["workflow_run", "schedule", "push"])
      assert.equal(status(event, "refs/heads/main"), 0, event);
  },
);

test("a push to main and the Sunday run deploy staging, and nothing on mdist does", () => {
  const deploy = workflow("deploy");
  assert.deepEqual(deploy.on.workflow_run, {
    workflows: ["check"],
    types: ["completed"],
    branches: ["main"],
  });
  // A schedule always runs from the default branch. This one rebuilds the cloud browser's image (MIPI-232).
  assert.deepEqual(deploy.on.schedule, [{ cron: "17 10 * * 0" }]);
  // An upstream sync's head can be `main` itself, so its check run passes the branch filter: only a push may deploy.
  assert.equal(
    deploy.jobs.deploy?.if,
    "github.event_name == 'workflow_dispatch' || github.event_name == 'schedule' || (github.event.workflow_run.conclusion == 'success' && github.event.workflow_run.event == 'push')",
  );
  // The guard has the same condition, so a run that won't deploy starts no runner.
  assert.equal(deploy.jobs["main-only"]?.if, deploy.jobs.deploy?.if);
  assert.deepEqual(workflow("check").on, { pull_request: null, push: { branches: ["main"] } });
  assert.deepEqual(workflow("release").on.push, { branches: ["main"], paths: ["package.json"] });
});

test("the Cloudflare credentials are only read by jobs with an environment", () => {
  const readers = [...texts].filter(([, text]) => text.includes("secrets.CLOUDFLARE_"));
  assert.ok(readers.length > 0);
  for (const [name] of readers) {
    for (const [id, job] of Object.entries(workflow(name).jobs)) {
      if (id !== "main-only") assert.ok(job.environment, `${name}: ${id} has no environment`);
    }
  }
});

test("a changed title, description or target branch is checked again", () => {
  assert.deepEqual(workflow("pr-target").on.pull_request, {
    types: ["opened", "edited", "synchronize", "reopened"],
  });
});
