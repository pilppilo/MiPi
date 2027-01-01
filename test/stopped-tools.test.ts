/**
 * What a stopped tool call says it may have done (MIPI-157 PR 5a-1), on MiPi's real harness options and a faux model: the
 * owner's Stop, a parent's Stop and Redirect of a worker, and the calls that say nothing of the kind.
 */
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  type FauxResponseStep,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import {
  type Conversation,
  defineExtension,
  Harness,
  LiveDoc,
  MemoryStorage,
} from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { approvalsIn, awaitApproval, resolveApproval } from "../src/agent/approvals.ts";
import { BOT_REPLY_KIND } from "../src/agent/bot-hops.ts";
import { admitBotInput } from "../src/agent/bot-messages.ts";
import { createBot, createCobot, ensureBots } from "../src/agent/bots.ts";
import { composeMipi } from "../src/agent/composition.ts";
import { Bots } from "../src/agent/conversations.ts";
import type { MipiExtension } from "../src/agent/extensions.ts";
import { Origins } from "../src/agent/origin.ts";
import { BACKGROUND_CONTEXT } from "../src/agent/pi/context.ts";
import type { ConversationId, ToolRegistration } from "../src/agent/pi/durable.ts";
import type { ProfileTable } from "../src/agent/profiles.ts";
import { RunControl } from "../src/agent/run-control.ts";
import { outcomeUnknownSince } from "../src/agent/stopped-tools.ts";
import {
  beginWorkerControl,
  finishWorkerControl,
  WorkerControlDoc,
  type WorkerControlHost,
} from "../src/agent/worker-control.ts";
import { readWorkers } from "../src/agent/worker-status.ts";
import { stoppingConversations } from "../src/client/session/stopping.ts";
import { KeyedSerialQueue } from "../src/lib/serial.ts";
import { webDoor } from "../src/doors/web/index.ts";
import { PROFILE_TABLE } from "../src/extensions/profiles.ts";
import { BUILT_IN_EXTENSIONS } from "../src/extensions/builtins.ts";

const ctx = BACKGROUND_CONTEXT;
const TOOLS = ["lingers", "acts", "writes", "reads", "asks", "asksItself"];
const object = { type: "object", properties: {}, additionalProperties: false } as const;

/** Keeps the stored tables when a harness closes, for the next one. */
class ReopenableMemoryStorage extends MemoryStorage {
  override async close() {}
}

/** Tools that hang until they are stopped, and two that wait for the owner's yes: by core's gate, or on their own. */
function tools() {
  const started = Promise.withResolvers<void>();
  const hangs = (name: string, replay: "safe" | "unsafe"): ToolRegistration => ({
    name,
    description: name,
    parameters: object as never,
    replay,
    execute: (_args, api, context) => {
      api.output("Half of it is out.");
      started.resolve();
      return new Promise((_resolve, reject) => {
        const stop = () => reject(new DOMException("Stopped", "AbortError"));
        if (context.abortSignal?.aborted) stop();
        else context.abortSignal?.addEventListener("abort", stop, { once: true });
      });
    },
  });
  /** Goes on for a while after it is told to stop. */
  const lingering = Promise.withResolvers<void>();
  const lingers: ToolRegistration = {
    ...hangs("lingers", "safe"),
    execute: async () => {
      started.resolve();
      await lingering.promise;
      throw new DOMException("Stopped", "AbortError");
    },
  };
  const describe = () => ({ summary: "Do it", reason: "It acts" });
  const asks: ToolRegistration = {
    ...hangs("asks", "unsafe"),
    approval: { kind: "gate", describe },
  };
  const act = hangs("asksItself", "unsafe");
  const asksItself: ToolRegistration = {
    ...act,
    approval: { kind: "self", describe },
    execute: async (args, api, context) => {
      const step = await awaitApproval(api, context);
      if (step.kind === "park") return step.park;
      if (step.kind !== "approved") throw new Error("Refused.");
      return act.execute(args, api, context);
    },
  };
  const extension: MipiExtension = {
    name: "test-hanging",
    tier: "builtin",
    pi: defineExtension({
      name: "test-hanging",
      tools: [
        hangs("acts", "unsafe"),
        hangs("writes", "unsafe"),
        hangs("reads", "safe"),
        lingers,
        asks,
        asksItself,
      ],
    }),
  };
  return { extension, started: started.promise, release: () => lingering.resolve() };
}

async function open(
  /** What the model calls when told to "use the tool": one, or several in one answer. */
  tool: string | readonly string[],
  /** What a parent told to "call it off" does. */
  callOff?: readonly [string, Parameters<typeof fauxToolCall>[1]],
  storage: MemoryStorage = new MemoryStorage(),
) {
  const { extension, started, release: letGo } = tools();
  const faux = fauxProvider();
  const requests: string[] = [];
  const asked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const answer: FauxResponseStep = async (request) => {
    const last = JSON.stringify(request.messages.at(-1));
    requests.push(JSON.stringify(request.messages));
    if (last.includes("take your time")) {
      asked.resolve();
      await release.promise;
    }
    if (callOff !== undefined && last.includes("call it off")) {
      return fauxAssistantMessage([fauxToolCall(...callOff)], { stopReason: "toolUse" });
    }
    if (last.includes("write it down") && !last.includes("was cancelled")) {
      return fauxAssistantMessage([fauxToolCall("writes", {})], { stopReason: "toolUse" });
    }
    // The note about cancelled work quotes it.
    return last.includes("use the tool") && !last.includes("was cancelled")
      ? fauxAssistantMessage(
          [tool].flat().map((name) => fauxToolCall(name, {})),
          { stopReason: "toolUse" },
        )
      : fauxAssistantMessage([fauxText("ok")]);
  };
  faux.setResponses(Array.from({ length: 40 }, () => answer));
  const models = createModels();
  models.setProvider(faux.provider);
  const composition = composeMipi({
    models,
    model: { provider: "faux", modelId: "faux-1" },
    extensions: [...BUILT_IN_EXTENSIONS, extension],
    profiles: Object.fromEntries(
      Object.entries(PROFILE_TABLE).map(([name, entry]) => [
        name,
        name === "empty" ? entry : { ...entry, tools: [...entry.tools, ...TOOLS] },
      ]),
    ) as unknown as ProfileTable,
  });
  const harness = await Harness.open(storage, composition.options, ctx);
  await ensureBots(harness, composition.profiles, Date.now());
  const mainId = (await harness.snapshot(Bots, ctx))!.mainId as ConversationId;
  const main = (await harness.conversation(mainId, ctx))!;
  /** A model told to "take your time" answers only once released. */
  const slow = { asked: asked.promise, release: () => release.resolve() };
  return { harness, main, started, slow, requests, release: letGo, ...composition };
}

const results = async (chat: Conversation) =>
  (await chat.entries({ order: "ascending" }, 100, undefined, ctx)).items.flatMap((entry) => {
    const message = entry.model?.[0];
    return message?.role === "toolResult" ? [JSON.stringify(message.content)] : [];
  });

const taskGraph = async (harness: Harness) => {
  const observation = await harness.observeTaskGraph({ advance() {}, end() {} }, ctx);
  observation.detach();
  return observation.value;
};

const runControl = (harness: Harness) =>
  new RunControl({
    harness,
    queue: new KeyedSerialQueue(),
    origins: new Origins(webDoor.origins ?? []),
    arm: async () => {},
  });

const stop = (harness: Harness, chat: Conversation) => runControl(harness).stop(chat, "stop-1");

describe("a tool call the owner stops", () => {
  it("marks the whole turn as ending while the tool is slow to stop, for every tab (MIPI-178)", async () => {
    const { harness, main, started, release } = await open("lingers");
    try {
      await main.submit({ type: "input", content: "use the tool", requestId: "web:1" }, ctx);
      await started;
      const stopped = stop(harness, main);
      await expect
        .poll(async () => [...stoppingConversations(new Set(), await taskGraph(harness), [])])
        .toEqual([main.id]);
      release();
      await stopped;
      expect(stoppingConversations(new Set(), await taskGraph(harness), []).size).toBe(0);
    } finally {
      release();
      await harness.close(ctx);
    }
  });

  it("says its outcome is unknown when it can't safely run again, and keeps what it reported", async () => {
    const { harness, main, started, requests } = await open("acts");
    try {
      await main.submit({ type: "input", content: "use the tool", requestId: "web:1" }, ctx);
      await started;
      await stop(harness, main);
      const [result] = await results(main);
      expect(result).toContain("Tool acts was stopped while it was running");
      expect(result).toContain("may have happened anyway");
      expect(result).toContain("Half of it is out.");
      expect(result).not.toContain("was aborted");
      // The model reads it with the owner's next message.
      await (
        await main.submit({ type: "input", content: "did it work?", requestId: "web:2" }, ctx)
      ).wait(ctx);
      expect(requests.at(-1)).toContain("may have happened anyway");
      // Then that the owner stopped it (MIPI-196), after the tool's result.
      const asked = (JSON.parse(requests.at(-1)!) as { role: string; content: unknown }[]).filter(
        ({ role }) => role !== "system",
      );
      expect(asked.map(({ role }) => role)).toEqual([
        "user",
        "assistant",
        "toolResult",
        "user",
        "user",
      ]);
      expect(asked[3]!.content).toContain("The owner stopped your reply");
    } finally {
      await harness.close(ctx);
    }
  });

  it("claims nothing for a tool that is safe to run again", async () => {
    const { harness, main, started } = await open("reads");
    try {
      await main.submit({ type: "input", content: "use the tool", requestId: "web:1" }, ctx);
      await started;
      await stop(harness, main);
      expect((await results(main))[0]).toContain("Tool reads was aborted");
    } finally {
      await harness.close(ctx);
    }
  });

  it("says it for each of several tools stopped in one round, and only for those", async () => {
    const { harness, main } = await open(["acts", "reads", "writes"]);
    try {
      await main.submit({ type: "input", content: "use the tool", requestId: "web:1" }, ctx);
      await expect
        .poll(async () =>
          (await harness.snapshot(LiveDoc, main.id, ctx))?.tools?.map(({ status }) => status),
        )
        .toEqual(["running", "running", "running"]);
      await stop(harness, main);
      const said = (await results(main)).join("\n");
      expect(said).toContain("Tool acts was stopped while it was running");
      expect(said).toContain("Tool writes was stopped while it was running");
      expect(said).toContain("Tool reads was aborted");
    } finally {
      await harness.close(ctx);
    }
  });

  it.each(["asks", "asksItself"])("says it for %s, stopped after the owner's yes", async (tool) => {
    const { harness, main, started } = await open(tool);
    try {
      await main.submit({ type: "input", content: "use the tool", requestId: "web:1" }, ctx);
      await expect.poll(async () => approvalsIn(await taskGraph(harness)).length).toBe(1);
      const graph = await taskGraph(harness);
      expect(
        await resolveApproval(
          harness,
          graph,
          approvalsIn(graph)[0]!.id,
          { decision: "approve", decidedBy: "owner" },
          Date.now(),
          ctx,
        ),
      ).toEqual({ kind: "resolved" });
      await started;
      await stop(harness, main);
      expect((await results(main))[0]).toContain(`Tool ${tool} was stopped while it was running`);
    } finally {
      await harness.close(ctx);
    }
  });

  // `asks` waits at core's gate, before it runs; `asksItself` runs, then sleeps until the owner answers.
  it.each(["asks", "asksItself"])(
    "claims nothing for %s, still waiting for a yes",
    async (tool) => {
      const { harness, main } = await open(tool);
      try {
        await main.submit({ type: "input", content: "use the tool", requestId: "web:1" }, ctx);
        await expect
          .poll(async () =>
            (await harness.inspect(ctx)).tasks.some(
              ({ record }) => record.kind === "pi.tool" && record.state.status === "sleeping",
            ),
          )
          .toBe(true);
        await stop(harness, main);
        expect((await results(main))[0]).toContain(`Tool ${tool} was aborted`);
      } finally {
        await harness.close(ctx);
      }
    },
  );
});

describe("a tool call a parent stops on its worker", () => {
  const stops = ["stop_cobot_run", { name: "Scout" }] as const;
  const redirects = [
    "message_cobot",
    { name: "Scout", text: "other work", mode: "redirect", expectedAssignmentId: "A" },
  ] as const;

  it.each([
    ["a Stop", stops, "acts", true],
    ["a Redirect", redirects, "acts", true],
    ["a Stop", stops, "reads", false],
  ] as const)("%s says what may have gone through (%#)", async (_what, call, tool, unknown) => {
    const { harness, started, profiles } = await open(tool, call);
    try {
      const parentId = await harness.commit(
        (tx) =>
          createBot(
            tx,
            { kind: "bot", name: "Porter", profile: "default", createdBy: "owner" },
            profiles,
          ),
        ctx,
      );
      const workerId = await harness.commit(
        (tx) =>
          createCobot(
            tx,
            parentId,
            { name: "Scout", purpose: "Study notes", profile: "default" },
            profiles,
          ),
        ctx,
      );
      const parent = (await harness.conversation(parentId, ctx))!;
      const worker = (await harness.conversation(workerId, ctx))!;
      await harness.commit(
        (tx) =>
          admitBotInput(
            tx,
            worker,
            {
              requestId: `bot:${parentId}:work`,
              sender: "Porter",
              text: "use the tool",
              hop: 1,
              destination: {
                kind: BOT_REPLY_KIND,
                conversationId: parentId,
                name: "Scout",
                hop: 1,
              },
              assignmentId: "A",
            },
            Date.now(),
          ),
        ctx,
      );
      await started;
      await (
        await parent.submit({ type: "input", content: "call it off", requestId: "web:1" }, ctx)
      ).wait(ctx);
      const [said] = await results(parent);
      expect(said).toContain("Cancelled assignment IDs: A.");
      if (unknown) {
        expect(said).toContain(`in the middle of using ${tool}`);
        expect((await results(worker))[0]).toContain("may have happened anyway");
      } else {
        expect(said).not.toContain("in the middle of using");
      }
    } finally {
      await harness.close(ctx);
    }
  });

  // After the abort, the call has ended. Before it (just before, or as soon as the Stop is stored), whichever comes first
  // ends the call: the Stop, taken up again, or the tool's own recovery, in Pi Durable's words.
  it.each([
    ["after the abort", "the Stop"],
    ["before the abort", "the Stop"],
    ["before the abort", "the tool"],
    ["once it is stored", "the Stop"],
    ["once it is stored", "the tool"],
  ] as const)(
    "still knows what may have gone through when a restart comes %s, and %s goes on first",
    async (when, first) => {
      const storage = new ReopenableMemoryStorage();
      const { harness, main, started, options, profiles } = await open("acts", undefined, storage);
      const workerId = await harness.commit(
        (tx) =>
          createCobot(
            tx,
            main.id,
            { name: "Scout", purpose: "Study notes", profile: "default" },
            profiles,
          ),
        ctx,
      );
      const worker = (await harness.conversation(workerId, ctx))!;
      await harness.commit(
        (tx) =>
          admitBotInput(
            tx,
            worker,
            {
              requestId: `bot:${main.id}:work`,
              sender: "MiPi",
              text: "use the tool",
              hop: 1,
              destination: {
                kind: BOT_REPLY_KIND,
                conversationId: main.id,
                name: "Scout",
                hop: 1,
              },
              assignmentId: "A",
            },
            Date.now(),
          ),
        ctx,
      );
      await started;
      const requestId = `bot:${main.id}:stop`;
      await harness.commit(
        (tx) =>
          beginWorkerControl(
            tx,
            { requestId, kind: "stop", parent: main.id, worker: workerId },
            Date.now(),
          ),
        ctx,
      );
      let aborted = false;
      const cutShort: WorkerControlHost = {
        commit: (change, context) =>
          aborted ? Promise.reject(new Error("Restarted.")) : harness.commit(change, context),
        conversation: async () => ({
          id: workerId,
          admit: (...args: Parameters<Conversation["admit"]>) => worker.admit(...args),
          abort: async (...args: Parameters<Conversation["abort"]>) => {
            const result =
              when === "after the abort" ? await worker.abort(...args) : { withdrawn: [] };
            aborted = true;
            if (when === "before the abort") throw new Error("Restarted.");
            return result;
          },
        }),
      };
      if (when !== "once it is stored") {
        await expect(
          finishWorkerControl(cutShort, requestId, ctx, { queue: new KeyedSerialQueue() }),
        ).rejects.toThrow("Restarted.");
      }
      await harness.close(ctx);

      const reopened = await Harness.open(storage, options, ctx);
      try {
        reopened.resume();
        if (first === "the tool") await reopened.waitForIdle(ctx);
        await runControl(reopened).resume();
        const [record] = (await reopened.snapshot(WorkerControlDoc, ctx))!.records;
        expect(record).toMatchObject({ requestId, phase: "done", uncertain: ["acts"] });
      } finally {
        await reopened.close(ctx);
      }
    },
  );
});

describe("a tool call the owner stops on a bot that works for another (MIPI-157 PR 4)", () => {
  const working = async (tool: string) => {
    const agent = await open(tool);
    const { harness, main, profiles } = agent;
    const id = await harness.commit(
      (tx) =>
        createBot(
          tx,
          { kind: "bot", name: "Porter", profile: "default", createdBy: "owner" },
          profiles,
        ),
      ctx,
    );
    const worker = (await harness.conversation(id, ctx))!;
    await harness.commit(
      (tx) =>
        admitBotInput(
          tx,
          worker,
          {
            requestId: `bot:${main.id}:work`,
            sender: "MiPi",
            text: "use the tool",
            hop: 1,
            destination: { kind: BOT_REPLY_KIND, conversationId: main.id, name: "Porter", hop: 1 },
            assignmentId: "A",
          },
          Date.now(),
        ),
      ctx,
    );
    return { ...agent, worker };
  };
  const activity = async (harness: Harness) =>
    (await harness.commit((tx) => readWorkers(tx), ctx)).map((row) => row.activity);

  it.each([
    ["acts", true],
    ["reads", false],
  ] as const)("tells the parent what may have gone through (%s)", async (tool, unknown) => {
    const { harness, main, worker, started } = await working(tool);
    try {
      await started;
      expect(await activity(harness)).toEqual([{ kind: "tools", names: [tool] }]);
      await runControl(harness).stopWorker(worker, main.id, "stop-1");
      const notes = JSON.stringify((await main.entries({}, 20, undefined, ctx)).items);
      expect(notes).toContain("The owner stopped work you handed Porter");
      if (unknown) expect(notes).toContain(`in the middle of using ${tool}`);
      else expect(notes).not.toContain("in the middle of using");
      expect(await activity(harness)).toEqual([]);
    } finally {
      await harness.close(ctx);
    }
  });

  it.each(["asks", "asksItself"])("shows %s as waiting for approval", async (tool) => {
    const { harness, main, worker } = await working(tool);
    try {
      await expect.poll(() => activity(harness)).toEqual([{ kind: "approval" }]);
      await runControl(harness).stopWorker(worker, main.id, "stop-1");
      expect(approvalsIn(await taskGraph(harness))).toEqual([]);
      expect(await activity(harness)).toEqual([]);
    } finally {
      await harness.close(ctx);
    }
  });
});

describe("what an earlier Stop is told about", () => {
  it.each(["the owner", "a parent"])(
    "tells both parents of a run only about that run's tools, stopped by %s (MIPI-177)",
    async (by) => {
      const { harness, main, started, slow, profiles } = await open("acts");
      try {
        const make = async (name: string) => {
          const id = await harness.commit(
            (tx) =>
              createBot(
                tx,
                { kind: "bot", name, profile: "default", createdBy: "owner" },
                profiles,
              ),
            ctx,
          );
          return (await harness.conversation(id, ctx))!;
        };
        const worker = await make("Porter");
        const other = await make("Planner");
        const assign = (parent: Conversation, text: string) =>
          harness.commit(
            (tx) =>
              admitBotInput(
                tx,
                worker,
                {
                  requestId: `bot:${parent.id}:${text}`,
                  sender: "A bot",
                  text,
                  hop: 1,
                  destination: {
                    kind: BOT_REPLY_KIND,
                    conversationId: parent.id,
                    name: "Porter",
                    hop: 1,
                  },
                  assignmentId: text,
                },
                Date.now(),
              ),
            ctx,
          );
        const run = async () => (await harness.snapshot(LiveDoc, worker.id, ctx))?.run;
        await assign(main, "take your time");
        await slow.asked;
        // Both wait, so one run takes them.
        const both = [
          await assign(main, "use the tool here"),
          await assign(other, "use the tool there"),
        ];
        slow.release();
        await started;
        expect((await run())?.inputs).toEqual(both);
        await assign(main, "write it down");
        // The second parent's part is held up. Were the next work to start meanwhile, its tool would be stopped here.
        const slowly = new Proxy(harness, {
          get(target, key) {
            if (key === "conversation") {
              return async (id: ConversationId) => {
                if (id === other.id) {
                  await new Promise((resolve) => setTimeout(resolve, 100));
                  if ((await run()) !== undefined) await worker.abort(ctx);
                }
                return target.conversation(id, ctx);
              };
            }
            const value: unknown = Reflect.get(target, key, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
        const owners = by === "the owner";
        if (owners) await stop(slowly, worker);
        else {
          const requestId = `bot:${main.id}:stop`;
          await harness.commit(
            (tx) =>
              beginWorkerControl(
                tx,
                {
                  requestId,
                  kind: "stop",
                  parent: main.id,
                  worker: worker.id,
                  expectedAssignmentId: "use the tool here",
                },
                Date.now(),
              ),
            ctx,
          );
          const record = await finishWorkerControl(slowly, requestId, ctx, {
            queue: new KeyedSerialQueue(),
          });
          // The parent that stopped it hears it from its tool.
          expect(record?.uncertain).toEqual(["acts"]);
        }
        for (const parent of owners ? [main, other] : [other]) {
          const notes = JSON.stringify((await parent.entries({}, 20, undefined, ctx)).items);
          expect(notes).toContain(
            owners ? "The owner stopped work you handed Porter" : "MiPi stopped that",
          );
          expect(notes).toContain("in the middle of using acts:");
          expect(notes).not.toContain("writes");
        }
        // The next work runs, and its tool with it.
        await expect
          .poll(async () => (await harness.snapshot(LiveDoc, worker.id, ctx))?.tools?.[0]?.name)
          .toBe("writes");
      } finally {
        await harness.close(ctx);
      }
    },
  );

  it("leaves out a later run's tool when the work it meant had answered by itself first", async () => {
    const { harness, main, started } = await open("acts");
    try {
      const first = await main.submit({ type: "input", content: "hello", requestId: "web:1" }, ctx);
      const { answer } = (await first.wait(ctx)) as { answer: number };
      await main.submit({ type: "input", content: "use the tool", requestId: "web:2" }, ctx);
      await started;
      await stop(harness, main);
      const names = (end?: number) =>
        harness.commit((tx) => outcomeUnknownSince(tx, main.id, 0, end), ctx);
      expect(await names()).toEqual(["acts"]);
      expect(await names(answer)).toEqual([]);
      // A run that a cap ended has its last tool calls as its answer: what they did is still told.
      const calls = (await main.entries({ order: "ascending" }, 100, undefined, ctx)).items.find(
        (entry) => entry.model?.[0]?.role === "assistant" && entry.id > answer,
      );
      expect(await names(Number(calls!.id))).toEqual(["acts"]);
    } finally {
      await harness.close(ctx);
    }
  });

  it("names nothing from the next work, stopped before the earlier Stop was finished", async () => {
    const { harness, main, started, slow, profiles } = await open("acts");
    try {
      const workerId = await harness.commit(
        (tx) =>
          createCobot(
            tx,
            main.id,
            { name: "Scout", purpose: "Study notes", profile: "default" },
            profiles,
          ),
        ctx,
      );
      const worker = (await harness.conversation(workerId, ctx))!;
      const assignment = await harness.commit(
        (tx) =>
          admitBotInput(
            tx,
            worker,
            {
              requestId: `bot:${main.id}:work`,
              sender: "MiPi",
              text: "take your time",
              hop: 1,
              destination: {
                kind: BOT_REPLY_KIND,
                conversationId: main.id,
                name: "Scout",
                hop: 1,
              },
              assignmentId: "A",
            },
            Date.now(),
          ),
        ctx,
      );
      await slow.asked;
      const requestId = `bot:${main.id}:stop`;
      await harness.commit(
        (tx) =>
          beginWorkerControl(
            tx,
            { requestId, kind: "stop", parent: main.id, worker: workerId },
            Date.now(),
          ),
        ctx,
      );
      // The work ends by itself before the Stop gets to it, and the owner's own next work is stopped too.
      slow.release();
      expect(await (await harness.submission(assignment, ctx))!.wait(ctx)).toMatchObject({
        status: "done",
      });
      await worker.submit({ type: "input", content: "use the tool", requestId: "web:1" }, ctx);
      await started;
      await stop(harness, worker);
      expect((await results(worker))[0]).toContain("may have happened anyway");
      const record = await finishWorkerControl(harness, requestId, ctx, {
        queue: new KeyedSerialQueue(),
      });
      expect(record).toMatchObject({ phase: "done", aborts: [assignment] });
      expect(record).not.toHaveProperty("uncertain");
    } finally {
      await harness.close(ctx);
    }
  });
});
