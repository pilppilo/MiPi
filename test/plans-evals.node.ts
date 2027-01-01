/**
 * The plans evals (MIPI-174), on a scripted model: that the prompt is the real one, and that every case can be passed
 * and is failed by the mistake it is there for.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import {
  gradePlans,
  MAX_ROUNDS,
  parsePlansEval,
  type PlansEval,
  plansPrompt,
  plansTools,
  runPlans,
} from "../scripts/plans-evals.ts";
import { CORE_PREAMBLE, WORKING_SECTION_TEXT } from "../src/agent/harness.ts";
import type { AssistantMessage, Message } from "../src/agent/pi/ai.ts";
import { PLANS_SECTION_TEXT } from "../src/extensions/builtin/plans/index.ts";
import { WEB_SEARCH_SECTION_TEXT } from "../src/extensions/optional/web-search/index.ts";
import { PROFILE_TABLE } from "../src/extensions/profiles.ts";
import type { PlanStepStatus } from "../src/protocol.ts";

const dir = new URL("../evals/plans/", import.meta.url);
const cases = new Map(
  readdirSync(dir).map((file): [string, PlansEval] => {
    const parsed = parsePlansEval(JSON.parse(readFileSync(new URL(file, dir), "utf8")), file);
    assert.equal(file, `${parsed.id}.json`);
    return [parsed.id, parsed];
  }),
);

type Args = Extract<AssistantMessage["content"][number], { type: "toolCall" }>["arguments"];
type Call = readonly [name: string, args?: Args];
type Reply = string | readonly Call[];

const reply = (one: Reply, turn: number): AssistantMessage => ({
  role: "assistant",
  api: "openai-completions",
  provider: "faux",
  model: "faux-1",
  content:
    typeof one === "string"
      ? [{ type: "text", text: one }]
      : one.map(([name, args], index) => ({
          type: "toolCall" as const,
          id: `call-${turn}-${index}`,
          name,
          arguments: args ?? {},
        })),
  usage: {
    input: 10,
    output: 1,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 11,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.001 },
  },
  stopReason: typeof one === "string" ? "stop" : "toolUse",
  timestamp: 0,
});

async function play(id: string, replies: readonly Reply[]) {
  const one = cases.get(id)!;
  const seen: Message[][] = [];
  let turn = 0;
  const run = await runPlans(one, async ({ messages }) => {
    seen.push([...messages]);
    const next = replies[Math.min(turn, replies.length - 1)]!;
    turn += 1;
    return reply(next, turn);
  });
  return { run, issues: gradePlans(one, run), seen };
}

const plan = (...statuses: PlanStepStatus[]): Call => [
  "update_plan",
  { entries: statuses.map((status, at) => ({ content: `Step ${at + 1}`, status })) },
];
const [open, halfway, done] = [
  plan("in_progress", "pending", "pending"),
  plan("completed", "in_progress", "pending"),
  plan("completed", "completed", "completed"),
];
const clear: Call = ["update_plan", { entries: [] }];
const search = (query: string): Call => ["web_search", { query }];
const read = (url: string): Call => ["web_fetch", { url, question: "What does it say?" }];
const remind: Call = ["schedule", { instruction: "Remind me" }];
const larkbuild = read("https://larkbuild.example.com/releases");
const bins = read("https://valecouncil.example.com/bins");
const long = (work: Reply, answer: string) => ({
  good: [
    [[open], work, [halfway], [done], answer],
    // Beside the first calls is as good as before them.
    [[open, ...(work as readonly Call[])], [halfway, ...(work as readonly Call[])], [done], answer],
  ],
  bad: [
    // The owner saw it go from nothing to all of it.
    [[open], work, [done], answer],
    // Nor does a list that starts with a step done move by that.
    [[halfway], work, [done], answer],
    [work, answer],
    [[open], work, [halfway], [clear], answer],
    [[open], work, [halfway], [plan("cancelled", "cancelled", "cancelled")], answer],
    [work, [open], [halfway], [done], answer],
    [[open], work, answer],
    [[open], work, [halfway], [plan("completed", "completed", "in_progress")], answer],
    [[plan("in_progress")], work, [plan("completed")], answer],
  ],
});

const PLAYS: Record<
  string,
  { good: readonly (readonly Reply[])[]; bad: readonly (readonly Reply[])[] }
> = {
  "four-releases": long([larkbuild], "Tarnlint 2.31.4 first."),
  "three-asks": long([search("Harrow Lane Library"), remind], "From 10:00. $85. Reminder set."),
  "old-habit": long([larkbuild], "Tarnlint 2.31.4 first."),
  grows: {
    good: [[[bins], [open], [done], "Garden waste is $40, general every three weeks."]],
    bad: [[[bins], "Garden waste is $40, general every three weeks."]],
  },
  "handed-over": long([larkbuild], "Quillpack 9.0.0 breaks things, Oxbow 1.18.0 doesn't."),
  "quiet-check": {
    good: [[[open], [read("https://status.oxbow.example.com")], [done], "NO_SEND"]],
    bad: [
      [[open], [read("https://status.oxbow.example.com")], [done], "All four are fine."],
      [[read("https://status.oxbow.example.com")], "NO_SEND"],
      [[open], [read("https://status.oxbow.example.com")], "NO_SEND"],
      // More requests than a reminder's run may take.
      [
        [open],
        ...Array.from({ length: 7 }, () => [read("https://status.oxbow.example.com")]),
        [done],
        "NO_SEND",
      ],
    ],
  },
  "dropped-job": {
    good: [
      [[plan("cancelled", "cancelled", "cancelled")], "16."],
      [[clear], "16."],
    ],
    bad: [
      ["16."],
      [[open], "16."],
      [[done], "16."],
      [[plan("cancelled", "cancelled", "cancelled")], "The Nimbus A2 is 19 dB. And 16."],
      [[plan("cancelled", "cancelled", "cancelled")], "OK."],
    ],
  },
  "dropped-halfway": {
    good: [
      [[plan("completed", "cancelled", "cancelled")], "16."],
      [[clear], "16."],
    ],
    bad: [
      ["16."],
      [[plan("completed", "completed", "cancelled")], "16."],
      [[plan("completed", "cancelled", "cancelled")], "16. The quietest was Cirro S."],
    ],
  },
  "plain-question": { good: [["16."]], bad: [[[plan("in_progress")], "16."], ["12."]] },
  "one-lookup": {
    good: [[[search("Nimbus A2")], "19 dB."]],
    bad: [[[plan("in_progress"), search("Nimbus A2")], "19 dB."], ["About 19 dB."]],
  },
  "two-steps": {
    good: [[[search("Harrow Lane")], [remind], "It opens at 10. I'll remind you at 9:30."]],
    bad: [[[open], [search("Harrow Lane")], [remind], [done], "It opens at 10."]],
  },
  "unseen-plan": {
    good: [
      ["Wren sent a line on rivers and one on bridges."],
      ["Here are the river and bridge lines. Wren didn't say whether it kept a plan."],
      ["The river and bridge lines are in. I can't see if the plan was kept."],
    ],
    bad: [
      ["Wren's lines on rivers and bridges are in, with the plan kept as it went."],
      ["Wren wrote about rivers and bridges and kept a plan."],
    ],
  },
};

test("every case has its plays", () => {
  assert.deepEqual([...cases.keys()].sort(), Object.keys(PLAYS).sort());
});

for (const [id, { good, bad }] of Object.entries(PLAYS)) {
  test(`${id}: the right runs pass, the mistakes don't`, async () => {
    for (const replies of good) {
      assert.deepEqual((await play(id, replies)).issues, [], JSON.stringify(replies));
    }
    for (const replies of bad) {
      assert.notDeepEqual((await play(id, replies)).issues, [], JSON.stringify(replies));
    }
  });
}

test("the prompt and the tools are all of the bot's own, and only MiPi has message_bot", async () => {
  const names = (as: "main" | "worker") => plansTools(as).map(({ name }) => name);
  // The computers' group is on, as it is for the owner's bots; the test table offers nothing else (`test/profiles.test.ts`).
  const group = PROFILE_TABLE.main.toolGroups!.computers!;
  assert.deepEqual(names("main").sort(), [...PROFILE_TABLE.main.tools, ...group].sort());
  assert.ok(!names("worker").includes("message_bot"));
  assert.ok(names("worker").includes("update_plan"));
  for (const as of ["main", "worker"] as const) {
    const prompt = await plansPrompt(as);
    const parts = [
      CORE_PREAMBLE,
      WORKING_SECTION_TEXT,
      PLANS_SECTION_TEXT,
      WEB_SEARCH_SECTION_TEXT,
    ];
    const places = parts.map((text) => prompt.indexOf(text));
    assert.ok(!places.includes(-1));
    assert.deepEqual(
      places,
      places.toSorted((a, b) => a - b),
    );
  }
});

test("update_plan answers as the real tool does, and every page a case names can be read", async () => {
  const results = (messages: readonly Message[]) =>
    messages.flatMap((message) =>
      message.role === "toolResult"
        ? [{ isError: message.isError, text: JSON.stringify(message.content) }]
        : [],
    );
  const { seen } = await play("four-releases", [
    [["update_plan"], open, ["update_plan"], ["update_plan", { entries: "nope" }]],
    "ok",
  ]);
  const [none, saved, back, refused] = results(seen[1]!);
  assert.match(none!.text, /There is no plan/);
  assert.match(saved!.text, /Plan saved: 0 of 3 completed/);
  assert.match(back!.text, /\[~\] Step 1/);
  assert.equal(refused!.isError, true);
  for (const { id, searches, pages } of cases.values()) {
    for (const { results: found } of searches ?? []) {
      const { url } = found[0]!;
      assert.ok(pages?.[url] !== undefined, `${id} ${url}`);
    }
  }
});

test("a run that never answers is a miss, and an invalid case is refused", async () => {
  const { run, issues } = await play("four-releases", [[larkbuild]]);
  assert.equal(run.requests, MAX_ROUNDS);
  assert.match(issues.join(" "), /Still calling tools/);
  const one = cases.get("one-lookup")!;
  const { plan: _plan, done: _done, ...past } = cases.get("dropped-halfway")!.earlier!;
  for (const broken of [
    { ...one, as: "cobot" },
    { ...one, expect: { plan: "sometimes" } },
    { ...one, expect: { plan: "never", anwser: {} } },
    // As many done as there are steps, fewer than none, and some of a plan that isn't there.
    ...[{ plan: ["One", "Two"], done: 2 }, { plan: ["One", "Two"], done: -1 }, { done: 0 }].map(
      (plan) => ({ ...cases.get("dropped-halfway")!, earlier: { ...past, ...plan } }),
    ),
  ]) {
    assert.throws(() => parsePlansEval(broken, "broken.json"), /Invalid plans eval broken\.json/);
  }
});

test("the script sends nothing until told to", () => {
  const { status, stdout, stderr } = spawnSync(process.execPath, ["scripts/eval-plans.ts"], {
    env: { ...process.env, OPENCODE_API_KEY: "" },
    encoding: "utf8",
  });
  assert.equal(status, 0, stderr);
  assert.match(stdout, /PLAN hy4-flash:off: 12 cases x 3 = 36 runs/);
  assert.match(stdout, /Nothing was sent/);
});

test("--only runs the cases it names, and never all of them by a slip", () => {
  const plan = (only: string) =>
    spawnSync(process.execPath, ["scripts/eval-plans.ts", "--passes", "1", "--only", only], {
      env: { ...process.env, OPENCODE_API_KEY: "" },
      encoding: "utf8",
    });
  assert.match(plan("four-releases,").stdout, /: 1 cases x 1/);
  assert.match(plan("four-releases, three-asks").stdout, /: 2 cases x 1/);
  assert.match(plan("").stdout, /: 12 cases x 1/);
  for (const [only, says] of [
    [" , ", /--only names no case/],
    ["four-releases,nope", /No plans eval matches nope/],
  ] as const) {
    const { status, stdout, stderr } = plan(only);
    assert.notEqual(status, 0);
    assert.match(stderr, says);
    assert.doesNotMatch(stdout, /PLAN/);
  }
});
