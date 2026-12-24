/**
 * What the model is told about the owner's Stop (MIPI-196), on MiPi's real harness options and a faux model that streams
 * slowly: the exact messages of the next request, once per Stop, whatever cuts the Stop short.
 */
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  type FauxResponseStep,
  fauxProvider,
  fauxText,
  fauxThinking,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import {
  type Conversation,
  type ConversationId,
  defineExtension,
  Harness,
  hook,
  InboxDoc,
  LiveDoc,
  MemoryStorage,
  ToolTask,
} from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { BOT_REPLY_KIND } from "../src/agent/bot-hops.ts";
import { admitBotInput } from "../src/agent/bot-messages.ts";
import { createBot, ensureBots } from "../src/agent/bots.ts";
import { composeMipi } from "../src/agent/composition.ts";
import { Bots } from "../src/agent/conversations.ts";
import type { MipiExtension } from "../src/agent/extensions.ts";
import { Origins } from "../src/agent/origin.ts";
import { CUT_NOTE, isPause } from "../src/agent/pauses.ts";
import { RunControl, RunControlDoc } from "../src/agent/run-control.ts";
import { Spend } from "../src/agent/spend.ts";
import { stampInput } from "../src/agent/stamp.ts";
import { cancelledNote, noteKind, STOPPED_NOTE } from "../src/agent/stop-notes.ts";
import { webDoor } from "../src/doors/web/index.ts";
import { BUILT_IN_EXTENSIONS } from "../src/extensions/builtins.ts";
import { KeyedSerialQueue } from "../src/lib/serial.ts";
import { parseStamp, QUEUE_RESUMED_KIND, WORK_CANCELLED_KIND } from "../src/protocol.ts";
import { ctx } from "./reminder-agent.ts";

/** Keeps the stored tables when a harness closes, for the next one. */
class ReopenableMemoryStorage extends MemoryStorage {
  override async close() {}
}

const DUNES = "DUNES ".repeat(3000);
const story = () => fauxAssistantMessage([fauxText(DUNES)]);
const ok = () => fauxAssistantMessage([fauxText("ok")]);
/** Writes the desert story when that is the last thing asked, and answers anything else at once. */
const desert = (last: string) => (last.includes("desert") ? story() : ok());

const textOf = (message: Message | undefined): string =>
  message === undefined
    ? ""
    : typeof message.content === "string"
      ? message.content
      : message.content
          .map((part) => (part.type === "text" ? part.text : `<${part.type}>`))
          .join("");

const control = (harness: Harness) =>
  new RunControl({
    harness,
    queue: new KeyedSerialQueue(),
    origins: new Origins(webDoor.origins ?? []),
    arm: async () => {},
  });

async function open(
  answer: (last: string) => AssistantMessage | Promise<AssistantMessage>,
  storage: MemoryStorage = new ReopenableMemoryStorage(),
  extensions: readonly MipiExtension[] = [],
) {
  const faux = fauxProvider({ tokensPerSecond: 400 });
  const requests: Message[][] = [];
  const step: FauxResponseStep = (request) => {
    requests.push(structuredClone(request.messages) as Message[]);
    return answer(textOf(request.messages.at(-1) as Message));
  };
  faux.setResponses(Array.from({ length: 40 }, () => step));
  const models = createModels();
  models.setProvider(faux.provider);
  const composition = composeMipi({
    models,
    model: { provider: "faux", modelId: "faux-1" },
    extensions: [...BUILT_IN_EXTENSIONS, ...extensions],
  });
  const settings = composition.options.settings;
  const harness = await Harness.open(
    storage,
    {
      ...composition.options,
      settings: {
        ...(typeof settings === "function" ? settings() : settings),
        // A failed answer fails its run at once; one a restart cut off is tried again soon.
        retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 },
      },
    },
    ctx,
  );
  harness.observeCommits({
    advance: (publication) => composition.pauses.observe(publication),
    end: () => {},
  });
  await ensureBots(harness, composition.profiles, Date.now());
  const mainId = (await harness.snapshot(Bots, ctx))!.mainId as ConversationId;
  const main = (await harness.conversation(mainId, ctx))!;
  const entries = async (chat: Conversation = main) =>
    (await chat.entries({ order: "ascending" }, 100, undefined, ctx)).items;
  return {
    ...composition,
    storage,
    harness,
    main,
    requests,
    runs: control(harness),
    entries,
    /** A message, as the web sends one; one another door sends outlasts a Stop (`keep`). */
    say: (text: string, options: { chat?: Conversation; keep?: boolean; steer?: boolean } = {}) =>
      (options.chat ?? main).submit(
        {
          type: "input",
          content: stampInput("jerome", text, undefined, Date.now()),
          requestId: `${options.keep ? "relay" : "web"}:${text}`,
          whenBusy: options.steer ? "steer" : "followUp",
          ...(options.keep ? { onAbort: "keep" as const } : {}),
        },
        ctx,
      ),
    /** Waits until the model is in the middle of `kind`. */
    until: async (kind: "text" | "thinking", chat: Conversation = main) => {
      for (;;) {
        const part = (
          await harness.snapshot(LiveDoc, chat.id, ctx)
        )?.generation?.message?.content.at(-1);
        if (part?.type === kind && JSON.stringify(part).length > 90) return;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    },
    /** The last request without the system prompt: who said what, without stamps, the story shortened. */
    asked: () =>
      (requests.at(-1) ?? [])
        .filter(({ role }) => role !== "system")
        .map((message) => [
          message.role,
          parseStamp(textOf(message)).text.replace(/^DUNES[DUNES ]*/, "DUNES…"),
        ]),
    /** What the Stops left in the chat: how many notes, and the edits of each write after an abort. */
    left: async (chat: Conversation = main) => {
      const all = await entries(chat);
      return {
        notes: all.filter(({ kind }) => kind === WORK_CANCELLED_KIND).length,
        edits: all.filter(({ kind }) => kind === QUEUE_RESUMED_KIND).map((e) => e.edits?.length),
      };
    },
    waiting: async () => (await harness.snapshot(InboxDoc, main.id, ctx))?.items.length ?? 0,
    pause: (paused: boolean) =>
      harness.commit(async (tx) => {
        (await tx.doc(Spend)).paused = paused;
      }, ctx),
  };
}

type Opened = Awaited<ReturnType<typeof open>>;

const withOpen = async (
  answer: Parameters<typeof open>[0],
  test: (agent: Opened) => Promise<void>,
) => {
  const agent = await open(answer);
  try {
    await test(agent);
  } finally {
    await agent.harness.close(ctx);
  }
};

/** `chat` as a Stop finds it when the object restarts just before or after the abort. */
const restartsAt = (chat: Conversation, when: "before" | "after"): Conversation =>
  new Proxy(chat, {
    get(target, key) {
      if (key === "abort") {
        return async () => {
          if (when === "after") await target.abort(ctx);
          throw new Error("Restarted.");
        };
      }
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

const STORY = [
  ["user", "a desert story"],
  ["assistant", "DUNES…"],
  ["user", STOPPED_NOTE],
];

describe("the next request after the owner's Stop (MIPI-196)", () => {
  it("has the stopped request, what was written, the note, and then the new message", () =>
    withOpen(desert, async (agent) => {
      await agent.say("a desert story");
      await agent.until("text");
      await agent.runs.stop(agent.main, "stop-1");
      expect(await agent.waiting()).toBe(0);
      await (await agent.say("a river")).wait(ctx);
      expect(agent.asked()).toEqual([...STORY, ["user", "a river"]]);
      const [first, second] = agent.requests as [Message[], Message[]];
      const half = second.find((m) => m.role === "assistant") as AssistantMessage;
      // The whole text the chat still shows, as an answer that ended there.
      const shown = (await agent.entries()).find(({ model }) => model?.[0]?.role === "assistant")!;
      expect(shown.model![0]).toMatchObject({ stopReason: "aborted" });
      expect(textOf(half)).toBe(textOf(shown.model![0] as Message));
      expect(half).toMatchObject({ stopReason: "stop", usage: { totalTokens: 0 } });
      // The prompt before the stopped answer is the same (cache), and what the Stop added stays as it is.
      expect(second.slice(0, first.length)).toEqual(first);
      await (await agent.say("and a hill")).wait(ctx);
      expect(agent.requests[2]!.slice(0, second.length)).toEqual(second);
    }));

  it("has the note alone when the model had only been thinking", () =>
    withOpen(
      (last) =>
        last.includes("desert")
          ? fauxAssistantMessage([fauxThinking("HMM ".repeat(3000)), fauxText("Done.")])
          : ok(),
      async (agent) => {
        await agent.say("a desert story");
        await agent.until("thinking");
        await agent.runs.stop(agent.main, "stop-1");
        expect(await agent.waiting()).toBe(0);
        expect(await agent.left()).toEqual({ notes: 1, edits: [0] });
        await (await agent.say("a river")).wait(ctx);
        expect(agent.asked()).toEqual([STORY[0], STORY[2], ["user", "a river"]]);
      },
    ));

  it("has the text alone when the model was also thinking and calling a tool", () =>
    withOpen(
      (last) =>
        last.includes("desert")
          ? fauxAssistantMessage(
              [
                fauxThinking("Hmm."),
                fauxText("DUNES"),
                fauxToolCall("schedule", { instruction: "x".repeat(9000) }),
              ],
              { stopReason: "toolUse" },
            )
          : ok(),
      async (agent) => {
        await agent.say("a desert story");
        for (;;) {
          const live = await agent.harness.snapshot(LiveDoc, agent.main.id, ctx);
          if (live?.generation?.message?.content.at(-1)?.type === "toolCall") break;
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        await agent.runs.stop(agent.main, "stop-1");
        await (await agent.say("a river")).wait(ctx);
        expect(agent.asked()).toEqual([...STORY, ["user", "a river"]]);
      },
    ));

  it("comes before what waited behind the Stop", () =>
    withOpen(desert, async (agent) => {
      await agent.say("a desert story");
      await agent.until("text");
      const kept = await agent.say("a river", { keep: true });
      await agent.runs.stop(agent.main, "stop-1");
      expect(await kept.wait(ctx)).toMatchObject({ status: "done" });
      expect(agent.requests).toHaveLength(2);
      expect(agent.asked()).toEqual([...STORY, ["user", "a river"]]);
    }));

  it("comes before the work another bot hands over next", () =>
    withOpen(desert, async (agent) => {
      const id = await agent.harness.commit(
        (tx) =>
          createBot(
            tx,
            {
              kind: "bot",
              name: "Writer",
              purpose: "Stories",
              profile: "empty",
              createdBy: "owner",
            },
            agent.profiles,
          ),
        ctx,
      );
      const writer = (await agent.harness.conversation(id, ctx))!;
      await agent.say("a desert story", { chat: writer });
      await agent.until("text", writer);
      await agent.runs.stop(writer, "stop-1");
      const work = await agent.harness.commit(
        (tx) =>
          admitBotInput(
            tx,
            writer,
            {
              requestId: `bot:${agent.main.id}:A`,
              sender: "MiPi",
              text: "a river story",
              hop: 1,
              assignmentId: "A",
              destination: {
                kind: BOT_REPLY_KIND,
                conversationId: agent.main.id,
                name: "Writer",
                hop: 1,
              },
            },
            Date.now(),
          ),
        ctx,
      );
      await (await agent.harness.submission(work, ctx))!.wait(ctx);
      const asked = agent.asked();
      expect(asked.slice(0, 3)).toEqual(STORY);
      expect(asked[3]![1]).toContain("a river story");
    }));
});

describe("one note and one half answer per Stop (MIPI-196)", () => {
  it("adds nothing for a retried command, an idle chat or a finished answer", () =>
    withOpen(desert, async (agent) => {
      await agent.runs.stop(agent.main, "idle");
      await (await agent.say("a river")).wait(ctx);
      await agent.runs.stop(agent.main, "finished");
      expect(await agent.left()).toEqual({ notes: 0, edits: [] });
      await agent.say("a desert story");
      await agent.until("text");
      await agent.runs.stop(agent.main, "stop-1");
      await agent.runs.stop(agent.main, "stop-1");
      await agent.runs.stop(agent.main, "stop-2");
      expect(await agent.left()).toEqual({ notes: 1, edits: [1] });
    }));

  it.each(["before", "after"] as const)(
    "finishes when a restart comes %s the abort",
    async (when) => {
      const agent = await open(desert);
      await agent.say("a desert story");
      await agent.until("text");
      const failing = restartsAt(agent.main, when);
      await expect(agent.runs.stop(failing, "stop-1")).rejects.toThrow("Restarted.");
      await agent.harness.close(ctx);

      const after = await open(desert, agent.storage);
      try {
        await after.runs.resume();
        expect(await after.left()).toEqual({ notes: 1, edits: [1] });
        expect(await after.waiting()).toBe(0);
        await after.runs.stop(after.main, "stop-1");
        await after.runs.resume();
        await (await after.say("a river")).wait(ctx);
        expect(after.asked()).toEqual([...STORY, ["user", "a river"]]);
        expect(await after.left()).toEqual({ notes: 1, edits: [1] });
      } finally {
        await after.harness.close(ctx);
      }
    },
  );

  it.each([1, 2, 3])(
    "keeps what a restart cut off when the owner stops before the model wrote again (restarts: %i)",
    async (restarts) => {
      let agent = await open(desert);
      await agent.say("a desert story");
      await agent.until("text");
      // From the first restart on the model only thinks, and each later one cuts that off too.
      for (let count = 0; count < restarts; count++) {
        await agent.harness.close(ctx);
        agent = await open(
          (last) =>
            last.includes("desert")
              ? fauxAssistantMessage([fauxThinking("HMM ".repeat(3000)), fauxText("Done.")])
              : ok(),
          agent.storage,
        );
        agent.harness.resume();
        // Asked again first: until then the chat still has the piece from before the restart.
        const { requests } = agent;
        await expect.poll(() => requests.length).toBe(1);
        await agent.until("thinking");
      }
      try {
        await agent.runs.stop(agent.main, "stop-1");
        const cut = (await agent.entries()).filter(({ model }) => model?.[0]?.role === "assistant");
        expect(cut).toHaveLength(restarts + 1);
        await (await agent.say("a river")).wait(ctx);
        expect(agent.asked()).toEqual([...STORY, ["user", "a river"]]);
      } finally {
        await agent.harness.close(ctx);
      }
    },
  );

  it("gives back nothing of an answer the model finished in the same run", () =>
    withOpen(
      (last) =>
        last.includes("desert")
          ? fauxAssistantMessage([fauxText("DUNES"), fauxToolCall("schedule", {})], {
              stopReason: "toolUse",
            })
          : last.includes("river")
            ? ok()
            : fauxAssistantMessage([fauxThinking("HMM ".repeat(3000)), fauxText("Done.")]),
      async (agent) => {
        await agent.say("a desert story");
        await agent.until("thinking");
        await agent.runs.stop(agent.main, "stop-1");
        expect(await agent.left()).toEqual({ notes: 1, edits: [0] });
      },
    ));

  it("finishes while MiPi is paused when nothing else waits", () =>
    withOpen(desert, async (agent) => {
      await agent.say("a desert story");
      await agent.until("text");
      await agent.pause(true);
      await agent.runs.stop(agent.main, "stop-1");
      expect(await agent.waiting()).toBe(0);
      expect(await agent.left()).toEqual({ notes: 1, edits: [1] });
      expect((await agent.harness.snapshot(RunControlDoc, ctx))!.stops[0]!.phase).toBe("done");
      expect(agent.requests).toHaveLength(1);
    }));

  it("finishes after the pause when a message waits, which then reads both", () =>
    withOpen(desert, async (agent) => {
      await agent.say("a desert story");
      await agent.until("text");
      const kept = await agent.say("a river", { keep: true });
      await agent.pause(true);
      await agent.runs.stop(agent.main, "stop-1");
      expect(agent.requests).toHaveLength(1);
      await agent.pause(false);
      await agent.runs.resume();
      expect(await kept.wait(ctx)).toMatchObject({ status: "done" });
      expect(agent.asked()).toEqual([...STORY, ["user", "a river"]]);
    }));

  it("leaves both out when a reset waits, which takes the stopped request away", () =>
    withOpen(desert, async (agent) => {
      await agent.say("a desert story");
      await agent.until("text");
      await agent.main.submit({ type: "write", entry: { kind: "pi.reset", head: "self" } }, ctx);
      await agent.runs.stop(agent.main, "stop-1");
      expect(await agent.waiting()).toBe(0);
      expect(await agent.left()).toEqual({ notes: 0, edits: [0] });
      await (await agent.say("a river")).wait(ctx);
      expect(agent.asked()).toEqual([["user", "a river"]]);
    }));

  // A run has no inputs left once it answered and only its last tasks still run.
  it.each([
    ["answering", "answering"],
    ["answering", "answered"],
    ["answered", "answering"],
    ["answered", "answered"],
  ])("never stops a newer run (stopped while %s, the newer one is %s)", (then, state) =>
    withOpen(desert, async (agent) => {
      const first = await agent.say("a river");
      await first.wait(ctx);
      const newer = await agent.say("a desert story");
      await agent.until("text");
      // As stored by a Stop of the first run, whose answer came before the abort did.
      await agent.harness.commit(async (tx) => {
        if (state === "answered") (await tx.doc(LiveDoc, agent.main.id)).run!.inputs = [];
        (await tx.doc(RunControlDoc)).stops = [
          {
            requestId: "stop-1",
            conversationId: agent.main.id,
            at: Date.now(),
            withdrawn: [],
            aborts: then === "answered" ? [] : [first.id],
            first: 1,
            phase: "stopping",
          },
        ];
      }, ctx);
      await agent.runs.resume();
      expect(await newer.status(ctx)).toMatchObject({ status: "placed" });
      expect((await agent.harness.snapshot(LiveDoc, agent.main.id, ctx))?.run).toBeDefined();
      expect(await agent.left()).toEqual({ notes: 0, edits: [] });
      await agent.runs.stop(agent.main, "stop-2");
    }),
  );

  it("starts what a failed run left waiting, without a note", async () => {
    const release = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    await withOpen(
      async (last) => {
        if (!last.includes("fails")) return ok();
        started.resolve();
        await release.promise;
        return fauxAssistantMessage([], { stopReason: "error", errorMessage: "400 bad request" });
      },
      async (agent) => {
        await agent.say("this fails");
        await started.promise;
        const kept = await agent.say("a river", { keep: true });
        release.resolve();
        await agent.harness.waitForIdle(ctx);
        expect(await agent.waiting()).toBe(1);
        await agent.runs.stop(agent.main, "stop-1");
        expect(await kept.wait(ctx)).toMatchObject({ status: "done" });
        expect(await agent.left()).toEqual({ notes: 0, edits: [0] });
      },
    );
  });
});

describe("a note beside an answer cut to read a message (MIPI-196)", () => {
  const long = (last: string) => (last.includes("shorter") ? ok() : story());

  it("leaves what the model is told about the cut on the owner's message", () =>
    withOpen(long, async (agent) => {
      await agent.say("a desert story");
      await agent.until("text");
      // As when the owner stops a bot's work for this chat and then writes here.
      const note = stampInput("system", "The owner stopped work you handed Scout.", undefined, 1);
      await agent.main.submit(
        {
          type: "write",
          entry: {
            kind: WORK_CANCELLED_KIND,
            model: [{ role: "user", content: note, timestamp: 1 }],
          },
        },
        ctx,
      );
      await (await agent.say("shorter", { steer: true })).wait(ctx);
      expect(agent.asked()).toEqual([
        ["user", "a desert story"],
        ["assistant", "DUNES…"],
        ["user", "The owner stopped work you handed Scout."],
        ["user", `shorter\n\n${CUT_NOTE}`],
      ]);
    }));

  it("ends the cut answer when the owner stops before the message is read", async () => {
    // Holds the round that reads the message until the run is told to stop.
    const held = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    const hold: MipiExtension = {
      name: "test-hold",
      tier: "builtin",
      pi: defineExtension({
        name: "test-hold",
        hooks: [
          hook(ToolTask, {
            afterTool: async () => {
              reached.resolve();
              await held.promise;
              return undefined;
            },
          }),
        ],
      }),
    };
    const agent = await open(desert, undefined, [hold]);
    try {
      await agent.say("a desert story");
      await agent.until("text");
      await agent.say("shorter", { steer: true });
      await reached.promise;
      const stopping: Conversation = new Proxy(agent.main, {
        get(target, key) {
          if (key === "abort") {
            return () => {
              const aborted = target.abort(ctx);
              setTimeout(() => held.resolve(), 50);
              return aborted;
            };
          }
          const value: unknown = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      expect(await agent.runs.stop(stopping, "stop-1")).toEqual(["shorter"]);
      // It was the cut that ended the answer, not the abort: nothing to give back.
      expect((await agent.entries()).some(({ model }) => isPause(model?.[0] as Message))).toBe(
        true,
      );
      expect(await agent.left()).toEqual({ notes: 1, edits: [0] });
      await (await agent.say("a river")).wait(ctx);
      expect(agent.asked()).toEqual([...STORY, ["user", "a river"]]);
    } finally {
      held.resolve();
      await agent.harness.close(ctx);
    }
  });

  it("knows each note from what somebody wrote", () => {
    const said = (speaker: string, text: string) =>
      noteKind({ role: "user", content: stampInput(speaker, text, undefined, 1), timestamp: 1 });
    expect(said("system", STOPPED_NOTE)).toBe("stopped");
    expect(said("system", cancelledNote(["kites"], false))).toBe("cancelled");
    expect(said("system", cancelledNote([], true))).toBe("cancelled");
    expect(said("system", "The owner stopped work you handed Scout.")).toBe("other");
    expect(said("jerome", STOPPED_NOTE)).toBeUndefined();
    expect(noteKind({ role: "user", content: STOPPED_NOTE, timestamp: 1 })).toBeUndefined();
  });
});
