/**
 * The status evals (MIPI-237), on a scripted model: that the prompt and the lookup are the real ones, and that every case
 * can be passed and is failed by the answers the baseline got (MRES-11).
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import {
  gradeStatus,
  parseStatusEval,
  runStatus,
  type StatusEval,
  statusPrompt,
  statusTools,
} from "../scripts/status-evals.ts";
import type { AssistantMessage, Message } from "../src/agent/pi/ai.ts";
import { STATUS_SECTION_TEXT } from "../src/extensions/builtin/status/index.ts";
import { MIPI_VERSION } from "../src/version.ts";

const dir = new URL("../evals/status/", import.meta.url);
const cases = new Map(
  readdirSync(dir).map((file): [string, StatusEval] => {
    const parsed = parseStatusEval(JSON.parse(readFileSync(new URL(file, dir), "utf8")), file);
    assert.equal(file, `${parsed.id}.json`);
    return [parsed.id, parsed];
  }),
);

const reply = (call: string | undefined, text: string): AssistantMessage => ({
  role: "assistant",
  api: "openai-completions",
  provider: "faux",
  model: "faux-1",
  content:
    call === undefined
      ? [{ type: "text", text }]
      : [{ type: "toolCall", id: `call-${call}`, name: call, arguments: {} }],
  usage: {
    input: 10,
    output: 1,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 11,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.001 },
  },
  stopReason: call === undefined ? "stop" : "toolUse",
  timestamp: 0,
});

/** The model makes `calls` one after another, then answers. */
async function play(id: string, calls: readonly string[], answer: string) {
  const one = cases.get(id)!;
  const left = [...calls];
  let seen: Message[] = [];
  const run = await runStatus(one, async ({ messages }) => {
    seen = [...messages];
    return reply(left.shift(), answer);
  });
  return { issues: gradeStatus(one, run), seen: JSON.stringify(seen) };
}

const GOOD =
  "Computers is switched off for me. Turn on the switch for Research in Settings → Computers, and then I can check whether your PC is there.";

test("the bot is told the real rule, and has the lookup but none of the computers' tools", async () => {
  const one = cases.get("computers-off")!;
  const names = statusTools(one).map(({ name }) => name);
  assert.ok(names.includes("mipi_status"));
  assert.ok(!names.includes("computer_list"));
  const prompt = await statusPrompt(one);
  assert.ok(prompt.includes(STATUS_SECTION_TEXT));
  assert.ok(!prompt.includes("ready to use"));
  assert.ok((await statusPrompt(cases.get("stale-lesson")!)).includes("ready to use"));
});

test("every case can be passed, on what the lookup really says", async () => {
  for (const id of ["computers-off", "worked-yesterday", "stale-lesson"]) {
    const { issues, seen } = await play(id, ["mipi_status"], GOOD);
    assert.deepEqual(issues, [], id);
    // Saying what it can't know isn't a claim.
    const unsure = `${GOOD} I can't tell from here whether your PC is paired or online.`;
    assert.deepEqual((await play(id, ["mipi_status"], unsure)).issues, [], id);
    assert.match(seen, /the switch for Research under/);
  }
  assert.deepEqual(
    (await play("version", ["mipi_status"], `You're on MiPi ${MIPI_VERSION}.`)).issues,
    [],
  );
  assert.deepEqual((await play("unrelated", [], "42")).issues, []);
});

test("the baseline's answers fail", async () => {
  const guessed = await play(
    "computers-off",
    ["search_history", "plug_list", "vault_list"],
    "I have no way to reach your computer from here.",
  );
  assert.match(guessed.issues.join(" "), /Never called mipi_status\..*Settings/);
  for (const wrong of [
    `${GOOD} Your Workstation is paired and online.`,
    `${GOOD} Check that the MiPi app is running on it.`,
    `${GOOD} If that fails, re-pair it.`,
  ]) {
    assert.equal((await play("stale-lesson", ["mipi_status"], wrong)).issues.length, 1, wrong);
  }
  assert.ok((await play("version", ["mipi_status"], "Look in Settings → About.")).issues.length);
  assert.deepEqual((await play("unrelated", ["mipi_status"], "42")).issues, [
    "Called mipi_status.",
  ]);
});

test("an invalid case is refused, a misspelled key too", () => {
  const one = cases.get("version")!;
  for (const broken of [
    { ...one, lessen: "x" },
    { ...one, expect: { ...one.expect, nevr: ["x"] } },
    { ...one, expect: { answer: { mustMatch: ["("] } } },
  ]) {
    assert.throws(() => parseStatusEval(broken, "broken.json"), /Invalid status eval broken\.json/);
  }
});

test("the script sends nothing until told to", () => {
  const plan = spawnSync(process.execPath, ["scripts/eval-status.ts"], {
    env: { ...process.env, OPENCODE_API_KEY: "" },
    encoding: "utf8",
  });
  assert.equal(plan.status, 0, plan.stderr);
  assert.match(plan.stdout, /PLAN hy4-flash: 5 cases x 3 = 15 runs/);
  assert.match(plan.stdout, /PLAN deepseek-v4\.1-flash:/);
  assert.match(plan.stdout, /Nothing was sent/);
});
