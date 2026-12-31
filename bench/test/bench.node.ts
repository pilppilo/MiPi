/** What the bench accepts as a turn, and what it reports (MIPI-263). Nothing here starts workerd or checks a time. */
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { ConversationView, EntryRecord } from "../../src/agent/pi/shared.ts";
import { cleanEnvironment, lockedVersion, whyFailed } from "../build.ts";
import { runNode } from "../child.ts";
import { answerOf, CASES, expectedTurn, questionOf, scriptOf } from "../cases.ts";
import { floorOf, toleranceFor } from "../noise.ts";
import { type PlugRequest, PlugServer, READ_TOOL, wireProblems } from "../plug-server.ts";
import type { Measured } from "../protocol.ts";
import { judge, type Sample, sideOf } from "../run.ts";
import type { TurnSample } from "../session.ts";
import { leaksOf, renderUpgrade } from "../upgrade-checks.ts";
import { worseButShown } from "../verdict.ts";
import {
  type ChatMessage,
  contextProblem,
  modelProblems,
  type ModelRequest,
  type ObservedTurn,
  offeredProblems,
  storedTurn,
  TurnEntries,
  turnProblems,
} from "../turn.ts";

const PLAIN = CASES["garden-plain"];
const TOOL = CASES["garden-tool"];
const TOOLS = ["remember", "list_cobots"];

/** Entries as the chat stores them. Only the fields the bench reads. */
const entry = (id: number, message: object) =>
  ({ id, conversationId: 22, kind: "pi.test", model: [message] }) as unknown as EntryRecord;
const asked = (id: number, turn: number) =>
  entry(id, {
    role: "user",
    content: `[bench · Wed, Dec 30, 2026, 16:53 CST]\n${questionOf(turn)}`,
  });
const answered = (id: number, text: string, stopReason = "stop") =>
  entry(id, { role: "assistant", content: [{ type: "text", text }], stopReason });
const called = (id: number, ...names: string[]) =>
  entry(id, {
    role: "assistant",
    content: names.map((name) => ({ type: "toolCall", id: "c", name, arguments: {} })),
    stopReason: "toolUse",
  });
const returned = (id: number, name: string, text: string, isError = false) =>
  entry(id, { role: "toolResult", toolName: name, content: [{ type: "text", text }], isError });
const request = (
  toolsOffered: readonly string[] = TOOLS,
  more: Partial<ModelRequest> = {},
): ModelRequest => ({
  model: "m",
  problem: null,
  toolsOffered,
  toolsHash: "h",
  bytes: 100,
  ...more,
});

const observed = (
  entries: readonly EntryRecord[],
  more: Partial<ObservedTurn> = {},
): ObservedTurn => ({
  stored: storedTurn(entries),
  requests: [request()],
  approvals: 0,
  refused: [],
  ...more,
});
const plain = (turn: ObservedTurn) => turnProblems(turn, expectedTurn(PLAIN, 3));
const tool = (turn: ObservedTurn) => turnProblems(turn, expectedTurn(TOOL, 3));

describe("a turn's answer", () => {
  test("the exact answer passes", () =>
    assert.deepEqual(plain(observed([asked(1, 3), answered(2, answerOf(3))])), []));
  test("no answer, an empty one and another turn's are refused", () => {
    assert.match(plain(observed([asked(1, 3)]))[0]!, /no answer/);
    assert.match(plain(observed([asked(1, 3), answered(2, "")]))[0]!, /no answer/);
    assert.match(plain(observed([asked(1, 3), answered(2, answerOf(2))]))[0]!, /wrong answer/);
  });
  test("the expected words inside a longer answer are refused", () =>
    assert.match(
      plain(observed([asked(1, 3), answered(2, `${answerOf(3)} Check the soil first.`)]))[0]!,
      /wrong answer/,
    ));
  test("the expected words in history, a tool's result or an earlier message are refused", () => {
    // An earlier turn's entries never reach the turn.
    const entries = new TurnEntries(2);
    entries.add({
      entries: [asked(1, 3), answered(2, answerOf(3)), asked(3, 3), answered(4, "I don't know.")],
      docs: {},
    } as unknown as ConversationView);
    assert.match(plain({ ...observed([]), stored: entries.read() })[0]!, /wrong answer/);
    const viaTool = observed(
      [
        asked(1, 3),
        called(2, "list_cobots"),
        returned(3, "list_cobots", answerOf(3)),
        answered(4, "Done."),
      ],
      { requests: [request(), request()] },
    );
    assert.deepEqual(tool(viaTool), ['wrong answer: "Done."']);
    assert.match(
      plain(observed([asked(1, 3), answered(2, answerOf(3)), answered(3, "Done.")]))[0]!,
      /wrong answer/,
    );
  });
  test("another message with text beside the right answer is refused", () =>
    assert.match(
      plain(observed([asked(1, 3), answered(2, "Never water."), answered(3, answerOf(3))]))[0]!,
      /2 messages with text/,
    ));
  test("an answer cut off or failed is refused", () =>
    assert.match(
      plain(observed([asked(1, 3), answered(2, answerOf(3), "length")]))[0]!,
      /ended with length/,
    ));
  test("a second question in the turn is refused", () =>
    assert.match(
      plain(observed([asked(1, 3), asked(2, 3), answered(3, answerOf(3))]))[0]!,
      /2 questions/,
    ));
  test("entries that left the view's window still count", () => {
    const entries = new TurnEntries(0);
    const view = (from: EntryRecord[], running: boolean) =>
      ({
        entries: from,
        docs: running ? { "pi.live": { run: { taskId: 1 } } } : {},
      }) as unknown as ConversationView;
    entries.add(view([asked(1, 3), called(2, "list_cobots")], false));
    assert.equal(entries.finished, false, "a message that called a tool isn't the end");
    entries.add(view([answered(4, answerOf(3))], true));
    assert.equal(entries.finished, false, "the run still goes on");
    entries.add(view([answered(4, answerOf(3))], false));
    assert.equal(entries.finished, true);
    assert.deepEqual(entries.read().toolCalls, [{ name: "list_cobots", arguments: {} }]);
  });
});

describe("a turn's requests and tools", () => {
  const good = [
    asked(1, 3),
    called(2, "list_cobots"),
    returned(3, "list_cobots", "None."),
    answered(4, answerOf(3)),
  ];
  const two = { requests: [request(), request()] };
  test("the case's own tool call passes", () => assert.deepEqual(tool(observed(good, two)), []));
  test("an extra or missing model request is refused", () => {
    const entries = [asked(1, 3), answered(2, answerOf(3))];
    assert.match(plain(observed(entries, two))[0]!, /2 model requests, expected 1/);
    assert.match(plain(observed(entries, { requests: [] }))[0]!, /0 model requests, expected 1/);
  });
  test("an extra, missing or other tool call is refused", () => {
    const calls = (...names: string[]) =>
      observed(
        [asked(1, 3), ...(names.length ? [called(2, ...names)] : []), answered(4, answerOf(3))],
        two,
      );
    assert.match(tool(calls())[0]!, /tools called: none; expected list_cobots\(\{\}\)/);
    assert.match(tool(calls("list_cobots", "list_cobots"))[0]!, /tools called/);
    assert.match(tool(calls("remember"))[0]!, /tools called/);
  });
  test("calls moved from one turn to another are refused in both, though the total is right", () => {
    const [odd, even] = [3, 4].map((turn) => scriptOf(TOOL, turn, { kind: "moved-calls" }));
    assert.equal(odd!.steps.length + even!.steps.length, 2 * TOOL.steps.length);
    for (const [turn, script] of [
      [3, odd!],
      [4, even!],
    ] as const) {
      const entries = [
        asked(1, turn),
        ...script.steps.map((step, i) => called(2 + i, step.name)),
        answered(9, answerOf(turn)),
      ];
      const requests = Array.from({ length: script.steps.length + 1 }, () => request());
      const problems = turnProblems(observed(entries, { requests }), expectedTurn(TOOL, turn));
      assert.ok(problems.some((problem) => /tools called/.test(problem)));
    }
  });
  test("other arguments, and a result that is missing or another tool's, are refused", () => {
    const other = good.with(
      1,
      entry(2, {
        role: "assistant",
        content: [{ type: "toolCall", id: "c", name: "list_cobots", arguments: { all: true } }],
        stopReason: "toolUse",
      }),
    );
    assert.match(tool(observed(other, two))[0]!, /tools called: list_cobots\(\{"all":true\}\)/);
    assert.match(tool(observed(good.toSpliced(2, 1), two))[0]!, /tools that answered: none/);
    assert.match(
      tool(observed(good.with(2, returned(3, "remember", "None.")), two))[0]!,
      /tools that answered: remember/,
    );
  });
  test("a request that lost the system prompt, the chat or its order is refused", () => {
    const user = (turn: number): ChatMessage => ({
      role: "user",
      content: `[x · y]\n${questionOf(turn)}`,
    });
    const bot = (turn: number): ChatMessage => ({ role: "assistant", content: answerOf(turn) });
    const system: ChatMessage = { role: "system", content: "You are Garden." };
    const call: ChatMessage = { role: "assistant", content: "", tool_calls: [{}] };
    assert.equal(contextProblem([system, user(1), bot(1), user(2)], 2), null);
    assert.equal(contextProblem([system, user(1), call, bot(1), user(2), call], 2), null);
    assert.match(contextProblem([user(1), bot(1), user(2)], 2)!, /no system prompt/);
    assert.match(contextProblem([system, user(2)], 2)!, /questions so far/);
    assert.match(contextProblem([system, user(1), bot(1), user(1)], 2)!, /questions so far/);
    assert.match(contextProblem([system, user(1), user(2)], 2)!, /answers so far/);
    const lost = [asked(1, 3), answered(2, answerOf(3))];
    assert.deepEqual(plain(observed(lost, { requests: [request(TOOLS, { problem: "lost" })] })), [
      "lost",
    ]);
  });
  test("two models are refused", () => {
    assert.deepEqual(modelProblems([request(), request()]), []);
    assert.match(modelProblems([request(), request(TOOLS, { model: "n" })])[0]!, /m, n/);
  });
  test("a refused tool, an approval card and an unexpected address are refused", () => {
    const failed = good.with(2, returned(3, "list_cobots", "Refused.", true));
    assert.deepEqual(tool(observed(failed, two)), ["tools refused or failed: list_cobots"]);
    assert.match(tool(observed(good, { ...two, approvals: 1 }))[0]!, /approval/);
    assert.match(tool(observed(good, { ...two, refused: ["GET https://x.test/"] }))[0]!, /x\.test/);
  });
  test("offered tools must be the same, in the same order, in every request of both arms", () => {
    const from = (...lists: (readonly string[])[]) =>
      offeredProblems(lists.map((toolsOffered, i) => ({ where: `turn ${i + 1}`, toolsOffered })));
    assert.deepEqual(from(TOOLS, TOOLS, TOOLS), []);
    assert.match(from(TOOLS, [...TOOLS, "bash"])[0]!, /added bash, removed none/);
    assert.match(from(TOOLS, ["remember"])[0]!, /added none, removed list_cobots/);
    assert.match(from(TOOLS, ["remember", "bash"])[0]!, /added bash, removed list_cobots/);
    assert.match(from(TOOLS, TOOLS.toReversed())[0]!, /another order/);
    assert.match(from(TOOLS, [...TOOLS, "remember"])[0]!, /repeated/);
  });
});

describe("what a turn sent its plug", () => {
  const got = (...wire: (readonly [string, number])[]): PlugRequest[] =>
    wire.map(([method, status]) => ({ http: "POST", path: "/mcp", method, status, problem: null }));
  const CALL = ["tools/call", 200] as const;
  const warm = { calls: [200], handshake: false };
  const stale = { calls: [404, 200], handshake: true };
  const OLDER = [
    ["initialize", 200],
    ["notifications/initialized", 202],
  ] as const;

  test("one call on a kept session passes; none, two and a failed one are refused", () => {
    assert.deepEqual(wireProblems(got(CALL), warm), []);
    assert.match(wireProblems([], warm)[0]!, /got: none; expected 200/);
    assert.match(wireProblems(got(CALL, CALL), warm)[0]!, /got: 200, 200; expected 200/);
    assert.match(wireProblems(got(["tools/call", 502]), warm)[0]!, /got: 502/);
  });
  test("a handshake is refused where a session is open, and needed where it is gone", () => {
    assert.match(wireProblems(got(...OLDER, CALL), warm)[0]!, /also got: initialize/);
    const gone = ["tools/call", 404] as const;
    assert.deepEqual(wireProblems(got(gone, ...OLDER, CALL), stale), []);
    // Another client may ask for the newest protocol first.
    assert.deepEqual(wireProblems(got(gone, ["server/discover", 400], ...OLDER, CALL), stale), []);
    assert.match(wireProblems(got(gone, CALL), stale)[0]!, /no handshake/);
    assert.match(wireProblems(got(gone, ...OLDER, ...OLDER, CALL), stale)[0]!, /sent twice/);
    assert.match(
      wireProblems(got(gone, ...OLDER, ["tools/list", 200], CALL), stale)[0]!,
      /also got: tools\/list/,
    );
  });

  test("the server objects to a missing key, session or version, and to a listening stream", async () => {
    const server = new PlugServer({ host: "a.example", auth: { kind: "key", key: "k" } });
    const post = (method: string, headers: Record<string, string> = {}) =>
      server.handle(
        new Request(server.url, {
          method: "POST",
          headers: { Authorization: "Bearer k", ...headers },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method,
            params: { name: READ_TOOL, arguments: { plant: "beans" } },
          }),
        }),
      );
    assert.equal((await post("initialize", { Authorization: "" }))!.status, 401);
    const session = (await post("initialize"))!.headers.get("Mcp-Session-Id")!;
    const kept = { "Mcp-Session-Id": session, "MCP-Protocol-Version": "2025-11-25" };
    assert.equal((await post("tools/call"))!.status, 400);
    assert.equal((await post("tools/call", kept))!.status, 200);
    assert.equal((await post("tools/call", { "Mcp-Session-Id": session }))!.status, 200);
    server.forget();
    assert.equal((await post("tools/call", kept))!.status, 404);
    assert.equal((await server.handle(new Request(server.url)))!.status, 405);
    assert.deepEqual(
      server.seen.map(({ problem }) => problem),
      [
        "came without the key",
        null,
        "tools/call came without a session",
        null,
        "tools/call came without the agreed protocol version",
        null,
        "sent GET",
      ],
    );
    assert.equal(server.worked.length, 2);
    assert.equal(await server.handle(new Request("https://other.example/mcp")), undefined);
  });
});

/** A sample whose warm turns all took `ms`. */
function sample(
  arm: "base" | "head",
  round: number,
  ms: number,
  change: Partial<TurnSample> = {},
): Sample {
  const turn = (n: number, more: Partial<TurnSample> = {}): TurnSample => ({
    turn: n,
    status: "ok",
    problems: [],
    ackMs: 1,
    requestMs: 10,
    firstTextMs: 100,
    completeMs: ms,
    toolMs: null,
    requests: [request()],
    plugWire: [],
    socketBytes: 1000,
    socketFrames: 10,
    ...more,
  });
  const measured: Measured = {
    processStartMs: 700,
    workerStartMs: 30,
    firstSnapshotMs: 70,
    startingConversations: 1,
    first: turn(1),
    warmup: [turn(2, change)],
    warm: Array.from({ length: 20 }, (_, i) => turn(3 + i)),
    streamed: [turn(23)],
    sessionCheckMs: [5],
  };
  const about = { runId: "r", commit: "c", case: "garden-plain", order: "AB", load: 0 } as const;
  return { ...about, arm, round, status: "ran", measured };
}
const both = (rounds: number, head: number, change: Partial<TurnSample> = {}) =>
  Array.from({ length: rounds }, (_, i) => [
    sample("base", i + 1, 20),
    sample("head", i + 1, head, i === 0 ? change : {}),
  ]).flat();

describe("an upgrade", () => {
  const step = { phase: "2. head", step: "oauth: call", problems: [], note: "tools/call 200" };
  const names = { base: "main", head: "branch", oneWay: false };

  test("one failed step fails the report, and says why", () => {
    assert.match(renderUpgrade(names, [step]), /^\*\*passed\*\*: 1 of 1 steps/);
    const report = renderUpgrade(names, [step, { ...step, problems: ["no | answer\nat all"] }]);
    assert.match(report, /^\*\*FAILED\*\*: 1 of 2 steps/);
    assert.match(renderUpgrade({ ...names, oneWay: true }, [step]), /going back wasn't checked/);
    assert.ok(report.includes("**no \\| answer at all**"));
  });
  test("a secret is found in any place, and never repeated", () => {
    const places = { "the model": ["fine"], "the browser": ["fine", "a key-1 b"] };
    assert.deepEqual(leaksOf(["key-1", "key-2"], places), ["the browser got a key or a token"]);
    assert.deepEqual(leaksOf(["key-2"], places), []);
  });
  test("the service renews only for a proper request with the newest refresh token", async () => {
    const server = new PlugServer({ host: "shed.example", auth: { kind: "oauth" } });
    const ask = async (form: Record<string, string>) =>
      (await server.handle(
        new Request("https://auth.shed.example/token", {
          method: "POST",
          body: new URLSearchParams(form),
        }),
      ))!.status;
    const code = { grant_type: "authorization_code", code: "bench-code", code_verifier: "v" };
    assert.equal(await ask(code), 200);
    const refresh = server.tokens[1]!;
    assert.equal(await ask({ grant_type: "refresh", refresh_token: refresh }), 400);
    assert.equal(await ask({ grant_type: "refresh_token", refresh_token: refresh }), 200);
    assert.equal(await ask({ grant_type: "refresh_token", refresh_token: refresh }), 400);
  });
});

describe("a report", () => {
  test("judges valid rounds", () => {
    assert.equal(judge(both(10, 20), 10, 5).outcome, "no regression");
    assert.equal(judge(both(10, 70), 10, 5).outcome, "regressed");
    assert.equal(judge(both(10, 27), 10, 8).outcome, "no regression", "a noisier host's tolerance");
  });
  test("a slowdown in a third of the turns is found, though the medians agree", () => {
    const samples = both(10, 20).map((one): Sample => {
      if (one.status === "failed" || one.arm === "base") return one;
      const warm = one.measured.warm.map((turn, i) =>
        i % 3 === 0 ? { ...turn, completeMs: 320 } : turn,
      );
      return { ...one, measured: { ...one.measured, warm } };
    });
    const { rows, outcome } = judge(samples, 10, 5);
    assert.equal(rows[0]!.verdict.kind, "unchanged");
    assert.equal(outcome, "regressed");
  });
  test("a shown metric that got worse is named beside the outcome", () => {
    const samples = both(10, 20).map((one): Sample =>
      one.status === "failed" || one.arm === "base"
        ? one
        : { ...one, measured: { ...one.measured, firstSnapshotMs: 1070 } },
    );
    const { rows, outcome } = judge(samples, 10, 5);
    assert.equal(outcome, "no regression");
    assert.deepEqual(worseButShown(rows), ["fresh: connect to first snapshot, agent start"]);
  });
  test("one wrong warmup turn leaves no verdict in any row, however fast the head was", () => {
    const wrong = { status: "invalid", problems: ["wrong answer"] } as const;
    const { outcome, rows, problems } = judge(both(10, 5, wrong), 10, 5);
    assert.equal(outcome, "invalid");
    assert.match(problems[0]!, /round 1 head: 1 of 23 turns were wrong; turn 2: wrong answer/);
    assert.deepEqual([...new Set(rows.map(({ verdict }) => verdict.kind))], ["invalid"]);
  });
  test("a tool offered in one warmup turn only is found", () => {
    const { problems } = judge(both(6, 20, { requests: [request(["bash"])] }), 6, 5);
    assert.match(problems[0]!, /tools offered in round 1 head turn 2 differ/);
  });
  test("plug requests moved from one turn to another are found", () => {
    const { problems, outcome } = judge(both(10, 100, { plugWire: ["tools/call 200"] }), 10, 5);
    assert.equal(outcome, "invalid");
    assert.match(problems[0]!, /turns sent the plug different requests/);
  });
  test("a run that failed invalidates the report and names the round", () => {
    const samples = both(6, 20);
    const { runId, commit, order, load } = samples[1]!;
    samples[1] = {
      runId,
      commit,
      order,
      load,
      case: "garden-plain",
      arm: "head",
      round: 1,
      status: "failed",
      error: "workerd stopped",
    };
    const { outcome, problems } = judge(samples, 6, 5);
    assert.equal(outcome, "invalid");
    assert.match(problems[0]!, /round 1 head: the run failed: workerd stopped/);
  });
  test("P95 needs 100 values, and an unmeasured side stays missing", () => {
    assert.equal(sideOf(Array.from({ length: 99 }, (_, i) => i))!.p95, undefined);
    assert.equal(sideOf(Array.from({ length: 100 }, (_, i) => i + 1))!.p95, 95);
    assert.equal(sideOf([]), undefined);
  });
  test("a noise floor raises the tolerance and never lowers it", () => {
    assert.equal(floorOf([judge(both(6, 20), 6, 5)]), 0);
    assert.equal(floorOf([judge(both(6, 27), 6, 5)]), 7);
    assert.equal(toleranceFor(0.4), 5);
    assert.equal(toleranceFor(7.01), 7.1);
  });
});

describe("a case", () => {
  test("gives both arms the same words, and every turn its own answer", () => {
    const turns = Array.from({ length: 40 }, (_, i) => i + 1);
    assert.deepEqual(turns.map(answerOf), turns.map(answerOf));
    assert.equal(new Set(turns.map(answerOf)).size, 40);
    assert.ok(new Set(turns.map((turn) => answerOf(turn).split(" ").at(-1))).size > 3);
  });
  test("asks too little for MiPi to have the model name the chat", () => {
    // `wantsTitle` (src/lib/titles.ts): from 9 words on, the first turn makes a second model request.
    for (let turn = 1; turn <= 40; turn++) assert.ok(questionOf(turn).split(" ").length < 9);
  });
});

describe("a sample's process", () => {
  // A child that starts another one, which would outlive it, as workerd does.
  const parent = (end: string) =>
    `const c = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1e3)"], { stdio: "ignore" });
     require("node:fs").writeFileSync(process.env.TMPDIR + "/pid", String(c.pid)); ${end}`;
  const run = async (end: string, ms: number) => {
    const folder = mkdtempSync(join(tmpdir(), "bench-child-"));
    try {
      await assert.rejects(
        runNode(["-e", parent(end)], { ...process.env, TMPDIR: folder }, ms),
        (error: Error) => {
          assert.match(
            error.message,
            ms < 5000 ? /stopped after/ : /ended (by SIGKILL|with code 1)/,
          );
          return true;
        },
      );
      return Number(readFileSync(join(folder, "pid"), "utf8"));
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  };
  const gone = async (pid: number) => {
    for (let i = 0; i < 50; i++) {
      try {
        process.kill(pid, 0);
      } catch {
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return false;
  };
  test("a timeout ends what it started too", async () =>
    assert.ok(await gone(await run("setInterval(() => {}, 1e3)", 1500))));
  test(
    "a kill from outside leaves nothing behind and says how it ended",
    { skip: process.platform === "win32" ? "Windows can't find a dead process's children" : false },
    async () => assert.ok(await gone(await run('process.kill(process.pid, "SIGKILL")', 20_000))),
  );
});

describe("a build", () => {
  test("passes on only what it knows it needs", () => {
    const secrets = ["OPENCODE_API_KEY", "AWS_ACCESS_KEY_ID", "GH_PAT", "TOKEN", "DATABASE_URL"];
    const switches = ["MIPI_OWNER", "CLOUDFLARE_ENV", "NODE_OPTIONS", "MINIFLARE_WORKERD_PATH"];
    const kept = cleanEnvironment({
      Path: "/bin",
      CLOUDFLARE_INCLUDE_PROCESS_ENV: "true",
      ...Object.fromEntries([...secrets, ...switches].map((name) => [name, "x"])),
    });
    assert.deepEqual(kept, {
      Path: "/bin",
      CLOUDFLARE_INCLUDE_PROCESS_ENV: "false",
      WRANGLER_SEND_METRICS: "false",
    });
  });
  test("a failed command says why, without the stack", () => {
    const trace = Array.from({ length: 200 }, (_, i) => `    at step${i} (x.js:1:1)`).join("\n");
    assert.equal(whyFailed(`Error: no such binding\n${trace}\n`), "Error: no such binding");
  });
  test("reads versions from a lockfile", () => {
    const lock = "packages:\n\n  '@a/b@1.12.0':\n    x: y\n\n  workerd@1.2.3:\n    x: y\n";
    assert.equal(lockedVersion(lock, "@a/b"), "1.12.0");
    assert.equal(lockedVersion(lock, "workerd"), "1.2.3");
    assert.equal(lockedVersion(lock, "absent"), "unknown");
  });
  test("nothing that ships imports the bench", () => {
    const root = join(import.meta.dirname, "../..");
    const files = readdirSync(join(root, "src"), { recursive: true, encoding: "utf8" });
    const importing = files.filter(
      (file) =>
        /\.tsx?$/.test(file) &&
        /["'`][^"'`\n]*\/bench\/[^"'`\n]*["'`]/.test(readFileSync(join(root, "src", file), "utf8")),
    );
    assert.deepEqual(importing, []);
  });
});
