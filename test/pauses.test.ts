/**
 * Reading a message while the model thinks or writes (MIPI-157 PR 5a-2), on MiPi's real harness options and a faux model
 * that streams slowly: the run goes on, everyone it answers gets one whole answer, and no provider sees the made-up call.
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
import type { AssistantMessage, AssistantMessageEvent, Message } from "@earendil-works/pi-ai";
import {
  type Conversation,
  type ConversationView,
  Harness,
  LiveDoc,
  MemoryStorage,
  ProviderDoc,
} from "@earendil-works/pi-durable";
import { env } from "cloudflare:workers";
import { applyImmutable, type Op } from "@earendil-works/chord/delta";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { BOT_REPLY_KIND } from "../src/agent/bot-hops.ts";
import { admitBotInput, BotReplies } from "../src/agent/bot-messages.ts";
import { createCobot, ensureBots } from "../src/agent/bots.ts";
import { composeMipi } from "../src/agent/composition.ts";
import { Bots } from "../src/agent/conversations.ts";
import { Halts } from "../src/agent/halts.ts";
import { Origins } from "../src/agent/origin.ts";
import { CUT_NOTE, isPause, Pauses, withoutPauses } from "../src/agent/pauses.ts";
import { cuttableStream } from "../src/agent/pi/cut-stream.ts";
import type { ConversationId } from "../src/agent/pi/durable.ts";
import { answerText, Proactive, reconcileAnswers } from "../src/agent/proactive.ts";
import { RunControl } from "../src/agent/run-control.ts";
import { Spend } from "../src/agent/spend.ts";
import { stampInput } from "../src/agent/stamp.ts";
import { cancelledNote, STOPPED_NOTE } from "../src/agent/stop-notes.ts";
import { RelayDoc } from "../src/doors/relay/relay.ts";
import { TelegramChannel } from "../src/doors/telegram/state.ts";
import { webDoor } from "../src/doors/web/index.ts";
import { BUILT_IN_EXTENSIONS } from "../src/extensions/builtins.ts";
import { KeyedSerialQueue } from "../src/lib/serial.ts";
import { PAUSE_CALL } from "../src/protocol.ts";
import { CHAT, ctx, inObject, openAgent, said, text } from "./reminder-agent.ts";

/** Keeps the stored tables when a harness closes, for the next one. */
class ReopenableMemoryStorage extends MemoryStorage {
  override async close() {}
}

const LONG = "LONG ".repeat(4000);
const long = (): AssistantMessage => fauxAssistantMessage([fauxText(LONG)]);
const thinking = (): AssistantMessage =>
  fauxAssistantMessage([fauxThinking("HMM ".repeat(4000)), fauxText("Done.")]);

async function open(
  answer: (messages: string, count: number) => AssistantMessage,
  storage: MemoryStorage = new MemoryStorage(),
) {
  // Slow enough to be caught mid-answer, fast enough for a test.
  const faux = fauxProvider({ tokensPerSecond: 400 });
  const requests: Message[][] = [];
  const step: FauxResponseStep = (request) => {
    requests.push(structuredClone(request.messages) as Message[]);
    const said = request.messages.filter(({ role }) => role !== "system");
    return answer(JSON.stringify(said), requests.length);
  };
  faux.setResponses(Array.from({ length: 40 }, () => step));
  const models = createModels();
  models.setProvider(faux.provider);
  const composition = composeMipi({
    models,
    model: { provider: "faux", modelId: "faux-1" },
    extensions: BUILT_IN_EXTENSIONS,
  });
  const harness = await Harness.open(storage, composition.options, ctx);
  harness.observeCommits({
    advance: (publication) => composition.pauses.observe(publication),
    end: () => {},
  });
  await ensureBots(harness, composition.profiles, Date.now());
  const mainId = (await harness.snapshot(Bots, ctx))!.mainId as ConversationId;
  const main = (await harness.conversation(mainId, ctx))!;
  const entries = async (chat: Conversation) =>
    (await chat.entries({ order: "ascending" }, 100, undefined, ctx)).items;
  return {
    ...composition,
    harness,
    main,
    requests,
    entries,
    /** The owner's message, as the web and Telegram send one to a busy chat. */
    say: (chat: Conversation, content: string, whenBusy: "steer" | "followUp" = "steer") =>
      chat.submit({ type: "input", content, requestId: `web:${content}`, whenBusy }, ctx),
    cobot: async () => {
      const id = await harness.commit(
        (tx) =>
          createCobot(
            tx,
            mainId,
            { name: "Scout", purpose: "Notes", profile: "default" },
            composition.profiles,
          ),
        ctx,
      );
      return (await harness.conversation(id, ctx))!;
    },
    work: (worker: Conversation, assignmentId: string, words: string, steer = false) =>
      harness.commit(
        (tx) =>
          admitBotInput(
            tx,
            worker,
            {
              requestId: `bot:${mainId}:${assignmentId}${steer ? ":steer" : ""}`,
              sender: "MiPi",
              text: words,
              hop: 1,
              ...(steer
                ? { mode: "steer" as const, expectedAssignmentId: assignmentId }
                : { assignmentId }),
              destination: { kind: BOT_REPLY_KIND, conversationId: mainId, name: "Scout", hop: 1 },
            },
            Date.now(),
          ),
        ctx,
      ),
    /** Waits until the model is in the middle of `kind`. */
    until: async (chat: Conversation, kind: "text" | "thinking" | "toolCall") => {
      for (;;) {
        const part = (
          await harness.snapshot(LiveDoc, chat.id, ctx)
        )?.generation?.message?.content.at(-1);
        if (part?.type === kind && JSON.stringify(part).length > 90) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    },
    /** What the parent is sent once everything settled. */
    replies: async () => {
      await harness.commit((tx) => reconcileAnswers(tx, Date.now(), composition.connectors), ctx);
      return ((await harness.snapshot(BotReplies, ctx))?.pending ?? []).map(
        ({ text: reply, assignmentId }) => [assignmentId, reply],
      );
    },
    rounds: async () => (await harness.snapshot(Proactive, ctx))?.cap?.count,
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
    // The made-up call reached no provider, in any test here.
    expect(JSON.stringify(agent.requests)).not.toContain(PAUSE_CALL);
    await agent.harness.close(ctx);
  }
};

const status = (agent: Opened, id: number) =>
  agent.harness.commit((tx) => tx.submission(id as never), ctx);

describe("a message while the model writes", () => {
  it("is read in the same run, and the model is told where it stopped", async () => {
    await withOpen(
      (messages) =>
        messages.includes("shorter") ? fauxAssistantMessage([fauxText("Short.")]) : long(),
      async (agent) => {
        const first = await agent.say(agent.main, "Write an essay");
        await agent.until(agent.main, "text");
        const sent = Date.now();
        const settled = await (await agent.say(agent.main, "shorter")).wait(ctx);
        // The whole answer takes ten seconds or more.
        expect(Date.now() - sent).toBeLessThan(3000);
        expect(await first.wait(ctx)).toMatchObject({
          status: "done",
          answer: (settled as { answer: number }).answer,
        });
        // Not a halt: what the owner allowed for a while stays allowed.
        expect((await agent.harness.snapshot(Halts, agent.main.id, ctx))?.count ?? 0).toBe(0);
        expect(
          (await agent.harness.snapshot(LiveDoc, agent.main.id, ctx))!.runFailure,
        ).toBeUndefined();
        const seen = agent.requests.at(-1)!.filter(({ role }) => role !== "system");
        expect(seen.map(({ role }) => role)).toEqual(["user", "assistant", "user"]);
        // Its own words as they were, with nothing added to them; the message that cut them says so.
        expect((seen[1] as AssistantMessage).content).toEqual([
          { type: "text", text: expect.stringMatching(/^(LONG ?)+[LONG]*$/) },
        ]);
        expect(seen[2]!.content).toBe(`shorter\n\n${CUT_NOTE}`);
        // What is stored, and shown, is the message as it was sent.
        expect(JSON.stringify(await agent.entries(agent.main))).not.toContain(CUT_NOTE);
      },
    );
  });

  it("keeps every request a continuation of the one before, for the prompt cache", async () => {
    await withOpen(
      (messages) =>
        messages.includes("third") ? fauxAssistantMessage([fauxText("Done.")]) : long(),
      async (agent) => {
        await agent.say(agent.main, "first");
        await agent.until(agent.main, "text");
        await agent.say(agent.main, "second");
        while (agent.requests.length < 2) await new Promise((r) => setTimeout(r, 10));
        await agent.until(agent.main, "text");
        await (await agent.say(agent.main, "third")).wait(ctx);
        await (await agent.say(agent.main, "fourth, third")).wait(ctx);
        const sent = agent.requests.map((messages) => messages.map((m) => JSON.stringify(m)));
        expect(sent).toHaveLength(4);
        for (const [index, before] of sent.slice(0, -1).entries())
          expect(sent[index + 1]!.slice(0, before.length)).toEqual(before);
      },
    );
  });

  it("waits its turn when it only queues, as the relay's and a reminder's do", async () => {
    await withOpen(
      (messages) =>
        messages.includes("later")
          ? fauxAssistantMessage([fauxText("Then this.")])
          : fauxAssistantMessage([fauxText("LONG ".repeat(300))]),
      async (agent) => {
        const first = await agent.say(agent.main, "write");
        await agent.until(agent.main, "text");
        const later = await agent.say(agent.main, "later", "followUp");
        const [one, two] = [await first.wait(ctx), await later.wait(ctx)];
        expect((one as { answer: number }).answer).not.toBe((two as { answer: number }).answer);
        expect((await agent.entries(agent.main)).some((e) => isPause(e.model?.[0]))).toBe(false);
      },
    );
  });

  it("ends cleanly when the owner stops right after", async () => {
    await withOpen(long, async (agent) => {
      const asked = await agent.say(agent.main, "write");
      await agent.until(agent.main, "text");
      const next = await agent.say(agent.main, "more");
      const control = new RunControl({
        harness: agent.harness,
        queue: new KeyedSerialQueue(),
        origins: new Origins(webDoor.origins ?? []),
        arm: async () => {},
      });
      await control.stop(agent.main, "stop-1");
      expect(await asked.wait(ctx)).toMatchObject({ status: "unanswered", reason: "aborted" });
      expect(await next.wait(ctx)).toMatchObject({ status: "unanswered" });
      const live = (await agent.harness.snapshot(LiveDoc, agent.main.id, ctx))!;
      expect([live.run, live.generation, live.tools]).toEqual([undefined, undefined, undefined]);
    });
  });

  it("still ends a bot's run when MiPi was paused meanwhile", async () => {
    await withOpen(thinking, async (agent) => {
      const worker = await agent.cobot();
      const assignment = await agent.work(worker, "A", "Write an essay");
      await agent.until(worker, "thinking");
      await agent.harness.commit(async (tx) => {
        (await tx.doc(Spend)).paused = true;
      }, ctx);
      await agent.work(worker, "A", "shorter", true);
      await (await agent.harness.submission(assignment, ctx))!.wait(ctx);
      expect((await agent.harness.snapshot(Proactive, ctx))!.stopped).toContainEqual({
        submissionId: assignment,
        reason: "paused",
      });
    });
  });
});

/**
 * What a real model may do with a message that lands in the middle of its answer. It is the model's choice, so nothing
 * here may depend on it: the staging failure of MIPI-157 was `goes on`, which no test had tried.
 */
describe("whatever the model does next", () => {
  const section = (n: number) => `## Section ${n}\n${`body${n} `.repeat(25)}\n\n`;
  const sections = (from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, index) => section(from + index)).join("");
  const headings = (text: string) =>
    [...text.matchAll(/## Section (\d+)/g)].map(([, number]) => Number(number));
  const upTo = (n: number) => Array.from({ length: n }, (_, index) => index + 1);
  const WHOLE = 14;

  const behaviours = [
    ["goes on", "Biggest kite festival? Then carry on.", `Weifang.\n\n${sections(5, WHOLE)}`],
    ["starts again", "Biggest kite festival?", `Weifang.\n\n${sections(1, WHOLE)}`],
    ["changes subject", "Scratch that, write about tea", "Tea it is."],
    ["stops", "stop", "Stopped."],
  ] as const;

  /** Waits until the model is writing section 4. */
  const midway = async (agent: Opened, chat: Conversation) => {
    for (;;) {
      const part = (
        await agent.harness.snapshot(LiveDoc, chat.id, ctx)
      )?.generation?.message?.content.at(-1);
      if (part?.type === "text" && part.text.includes("## Section 4\nbody4")) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  const shown = async (agent: Opened, chat: Conversation) =>
    (await agent.entries(chat)).flatMap(({ model }) =>
      model?.[0]?.role === "assistant"
        ? model[0].content.flatMap((part) => (part.type === "text" ? [part.text] : []))
        : [],
    );
  const answers = (next: string) => (_: string, count: number) =>
    fauxAssistantMessage([fauxText(count === 1 ? sections(1, WHOLE) : next)]);

  it.each(behaviours)("in a chat, keeps what was written and what follows: %s", async (...row) => {
    const [, message, next] = row;
    await withOpen(answers(next), async (agent) => {
      await agent.say(agent.main, "Write it");
      await midway(agent, agent.main);
      await (await agent.say(agent.main, message)).wait(ctx);
      const [before, after, ...more] = await shown(agent, agent.main);
      expect(headings(before!)).toEqual([1, 2, 3, 4]);
      expect(after).toBe(next);
      expect(more).toEqual([]);
      // Only a model that doesn't do as the note says writes a section twice.
      if (next === behaviours[0][2]) expect(headings(before! + after!)).toEqual(upTo(WHOLE));
      expect(agent.requests).toHaveLength(2);
      expect(agent.requests[1]!.at(-1)!.content).toBe(`${message}\n\n${CUT_NOTE}`);
    });
  });

  it.each(behaviours)("a bot's answer to another bot arrives whole: %s", async (...row) => {
    const [, message, next] = row;
    await withOpen(answers(next), async (agent) => {
      const worker = await agent.cobot();
      const assignment = await agent.work(worker, "A", "Write it");
      await midway(agent, worker);
      const asked = await agent.say(worker, message);
      await asked.wait(ctx);
      expect(await status(agent, assignment)).toMatchObject({ status: "done" });
      const [[id, reply] = [], ...others] = await agent.replies();
      expect([id, others]).toEqual(["A", []]);
      expect(headings(reply!)).toEqual(upTo(WHOLE));
      // Nothing of what the owner asked on the side, and the owner's answer came right after.
      expect(reply).not.toContain(next);
      expect((await shown(agent, worker)).at(-1)).toBe(next);
      expect((await agent.entries(worker)).some((e) => isPause(e.model?.[0]))).toBe(false);
      expect(JSON.stringify(agent.requests)).not.toContain(CUT_NOTE);
      expect((await agent.harness.snapshot(Proactive, ctx))!.toolErrors).toEqual([]);
    });
  });

  it("reads a parent's correction right after the answer it was too late for", async () => {
    await withOpen(answers("Kites only."), async (agent) => {
      const worker = await agent.cobot();
      await agent.work(worker, "A", "Kites and trains");
      await midway(agent, worker);
      const steer = await agent.work(worker, "A", "only the kites", true);
      await (await agent.harness.submission(steer, ctx))!.wait(ctx);
      const replies = await agent.replies();
      expect(replies.map(([id]) => id)).toEqual(["A", "A"]);
      expect(headings(replies[0]![1]!)).toEqual(upTo(WHOLE));
      expect(replies[1]![1]).toBe("Kites only.");
    });
  });

  it.each(["telegram", "relay"])("an answer that goes out by %s arrives whole", async (door) => {
    await withOpen(answers("Weifang."), async (agent) => {
      const conversationId = Number(agent.main.id);
      // In one commit, as the doors do: the answer never starts before its door is known.
      const id = await agent.harness.commit(async (tx) => {
        const submissionId = Number(
          await agent.main.admit(tx, {
            type: "input",
            content: "Write it",
            requestId: `${door === "telegram" ? "tg" : "relay"}:1`,
            whenBusy: "followUp",
          }),
        );
        if (door === "telegram") {
          const state = await tx.doc(TelegramChannel);
          state.inputs = [{ updateId: 1, chatId: CHAT, conversationId, submissionId }];
        } else {
          const state = await tx.doc(RelayDoc);
          state.receipts = [{ key: "1", hash: "h", conversationId, submissionId, at: 1 }];
        }
        return submissionId;
      }, ctx);
      await midway(agent, agent.main);
      const asked = await agent.say(agent.main, "Biggest kite festival?");
      await asked.wait(ctx);
      const { answer } = (await status(agent, id)) as unknown as { answer: number };
      const entries = await agent.entries(agent.main);
      expect(headings(answerText(entries.find((entry) => Number(entry.id) === answer)))).toEqual(
        upTo(WHOLE),
      );
      expect(entries.some((entry) => isPause(entry.model?.[0]))).toBe(false);
      expect(JSON.stringify(agent.requests)).not.toContain(CUT_NOTE);
    });
  });

  it("cuts a chat's own answer about what another bot sent it", async () => {
    await withOpen(answers("Weifang."), async (agent) => {
      await agent.harness.commit(
        (tx) =>
          admitBotInput(
            tx,
            agent.main,
            {
              requestId: "bot:reply:answer:1",
              sender: "Scout",
              text: "Here is the essay",
              hop: 1,
              assignmentId: null,
              destination: agent.connectors.delivery.transcriptOf(agent.main.id),
            },
            Date.now(),
          ),
        ctx,
      );
      await midway(agent, agent.main);
      await (await agent.say(agent.main, "Biggest kite festival?")).wait(ctx);
      expect((await agent.entries(agent.main)).some((e) => isPause(e.model?.[0]))).toBe(true);
    });
  });
});

describe("a message while the model thinks", () => {
  it("is read at once, and the unfinished thinking is dropped", async () => {
    await withOpen(
      (messages) =>
        messages.includes("I meant 178")
          ? fauxAssistantMessage([fauxText("Got it, 178.")])
          : fauxAssistantMessage([fauxThinking("HMM ".repeat(4000)), fauxText("176 is fine.")]),
      async (agent) => {
        const first = await agent.say(agent.main, "review 176");
        await agent.until(agent.main, "thinking");
        const sent = Date.now();
        const asked = await agent.say(agent.main, "wait, I meant 178");
        const settled = await asked.wait(ctx);
        expect(Date.now() - sent).toBeLessThan(3000);
        // One run answered both.
        expect(await first.wait(ctx)).toMatchObject({
          status: "done",
          answer: (settled as { answer: number }).answer,
        });
        const seen = agent.requests.at(-1)!.filter(({ role }) => role !== "system");
        expect(seen.map(({ role }) => role)).toEqual(["user", "user"]);
        expect(JSON.stringify(await agent.entries(agent.main))).not.toContain("HMM");
      },
    );
  });

  it("is read at once also when the answer goes to another bot, which gets it whole", async () => {
    await withOpen(
      (messages) =>
        messages.includes("shorter") ? fauxAssistantMessage([fauxText("Short.")]) : thinking(),
      async (agent) => {
        const worker = await agent.cobot();
        const assignment = await agent.work(worker, "A", "Write an essay");
        await agent.until(worker, "thinking");
        const sent = Date.now();
        await (await agent.say(worker, "shorter")).wait(ctx);
        expect(Date.now() - sent).toBeLessThan(3000);
        expect(await status(agent, assignment)).toMatchObject({ status: "done" });
        expect(await agent.replies()).toEqual([["A", "Short."]]);
        // One round for the work: reading the message wasn't charged.
        expect(await agent.rounds()).toBe(1);
        expect((await agent.harness.snapshot(Proactive, ctx))!.toolErrors).toEqual([]);
        // Nothing had been written, so there is nothing to go on from.
        expect(JSON.stringify(agent.requests)).not.toContain(CUT_NOTE);
      },
    );
  });

  it("is read before the model has said anything at all", () =>
    inObject(async (storage) => {
      const started = Promise.withResolvers<void>();
      const silent: FauxResponseStep = () => {
        started.resolve();
        // A provider that sends nothing and doesn't react to being cut off either.
        return new Promise(() => {});
      };
      const agent = await openAgent(storage, [silent, ...said("Both read.")]);
      try {
        await agent.channel.admit(text(1, "First"));
        const settled = agent.settle();
        await started.promise;
        await agent.channel.admit(text(2, "Second"));
        await settled;
        await agent.settle();
        expect(agent.sent).toEqual([{ chatId: CHAT, text: "Both read." }]);
      } finally {
        await agent.close();
      }
    }));
});

describe("a chat without tools", () => {
  it("reads a message the same way", async () => {
    await withOpen(
      (messages) =>
        messages.includes("shorter") ? fauxAssistantMessage([fauxText("Short.")]) : long(),
      async (agent) => {
        await agent.main.configure({ tools: [] }, ctx);
        const first = await agent.say(agent.main, "write");
        await agent.until(agent.main, "text");
        const { answer } = await (await agent.say(agent.main, "shorter")).wait(ctx);
        expect(await first.wait(ctx)).toMatchObject({ status: "done", answer });
      },
    );
  });
});

describe("what Telegram gets", () => {
  const working = (words: string): FauxResponseStep =>
    fauxAssistantMessage([fauxText(words), fauxToolCall("schedule", {})], {
      stopReason: "toolUse",
    });

  it("is one reply, with the side answer given after the message and never a cut-off piece", () =>
    inObject(async (storage) => {
      const started = Promise.withResolvers<void>();
      const silent: FauxResponseStep = () => {
        started.resolve();
        return new Promise(() => {});
      };
      const agent = await openAgent(storage, [silent, working("All green."), ...said("Reviewed.")]);
      try {
        await agent.channel.admit(text(1, "Review the plan"));
        const settled = agent.settle();
        await started.promise;
        await agent.channel.admit(text(2, "How is GitHub?"));
        await settled;
        await agent.settle();
        expect(agent.sent).toEqual([{ chatId: CHAT, text: "All green.\n\nReviewed." }]);
      } finally {
        await agent.close();
      }
    }));
});

describe("a message once a tool call has begun", () => {
  it("lets the call through and is read after it", async () => {
    await withOpen(
      (messages, count) =>
        count === 1
          ? fauxAssistantMessage(
              [fauxText("On it."), fauxToolCall("schedule", { text: "WORD ".repeat(200) })],
              { stopReason: "toolUse" },
            )
          : fauxAssistantMessage([fauxText(messages.includes("and this") ? "Both." : "One.")]),
      async (agent) => {
        await agent.say(agent.main, "remind me");
        await agent.until(agent.main, "toolCall");
        await (await agent.say(agent.main, "and this")).wait(ctx);
        const entries = await agent.entries(agent.main);
        expect(entries.some((e) => isPause(e.model?.[0]))).toBe(false);
        expect(entries.map((e) => e.model?.[0]?.role).filter((role) => role !== "system")).toEqual([
          "user",
          "assistant",
          "toolResult",
          "user",
          "assistant",
        ]);
      },
    );
  });
});

describe("a restart in the middle", () => {
  it("reads the waiting message before it asks the model again", async () => {
    const storage = new ReopenableMemoryStorage();
    const answer = (messages: string) =>
      messages.includes("shorter") ? fauxAssistantMessage([fauxText("Short.")]) : long();
    const before = await open(answer, storage);
    const worker = await before.cobot();
    const assignment = await before.work(worker, "A", "Write an essay");
    await before.until(worker, "text");
    // Nobody looks at commits while it closes: the message is stored, and nothing cuts the answer.
    before.pauses.observe = () => {};
    const asked = await before.say(worker, "shorter");
    await before.harness.close(ctx);

    const after = await open(answer, storage);
    try {
      after.harness.resume();
      await (await after.harness.submission(asked.id, ctx))!.wait(ctx);
      // Never asked for the long answer again.
      expect(after.requests).toHaveLength(1);
      expect(JSON.stringify(after.requests)).not.toContain(PAUSE_CALL);
      expect(await status(after, assignment)).toMatchObject({ status: "done" });
      expect(await after.replies()).toEqual([["A", "Short."]]);
    } finally {
      await after.harness.close(ctx);
    }
  });
});

describe("what can't be cut", () => {
  it("leaves compaction and side calls alone, which use the chat's own session", async () => {
    await withOpen(
      () => fauxAssistantMessage([fauxText("LONG ".repeat(200))]),
      async (agent) => {
        await agent.say(agent.main, "write");
        await agent.until(agent.main, "text");
        const { models } = agent.options;
        const wrapped = typeof models === "function" ? models() : models;
        const { sessionId } = (await agent.harness.snapshot(ProviderDoc, agent.main.id, ctx))!;
        const side = wrapped.completeSimple(
          wrapped.getModel("faux", "faux-1")!,
          { messages: [{ role: "user", content: "Title?", timestamp: 0 }] },
          { sessionId },
        );
        await (await agent.say(agent.main, "hi")).wait(ctx);
        expect(await side).toMatchObject({ stopReason: "stop" });
      },
    );
  });
});

describe("what a provider gets", () => {
  const user = (content: string): Message => ({ role: "user", content, timestamp: 1 });
  const cut = (...content: AssistantMessage["content"]): AssistantMessage => ({
    ...fauxAssistantMessage([...content, fauxToolCall(PAUSE_CALL, {}, { id: `${PAUSE_CALL}_1` })], {
      stopReason: "toolUse",
    }),
  });
  const result: Message = {
    role: "toolResult",
    toolCallId: `${PAUSE_CALL}_1`,
    toolName: PAUSE_CALL,
    content: [{ type: "text", text: "x" }],
    isError: false,
    timestamp: 3,
  };

  it("is the same list when nothing was cut", () => {
    const messages = [user("a"), fauxAssistantMessage([fauxText("b")])];
    expect(withoutPauses(messages)).toBe(messages);
  });

  it("keeps the text said, and leaves out a response that said nothing", () => {
    const shown = withoutPauses([
      user("a"),
      cut(fauxText("b")),
      result,
      user("c"),
      cut(),
      result,
      user("d"),
    ]);
    expect(shown.map(({ role }) => role)).toEqual(["user", "assistant", "user", "user"]);
    expect(shown[1]).toMatchObject({ content: [{ type: "text", text: "b" }], stopReason: "stop" });
    // Said once, to the first message after the text: the second one cut nothing that was written.
    expect(shown.slice(2).map(({ content }) => content)).toEqual([`c\n\n${CUT_NOTE}`, "d"]);
  });

  it("says so after a message's images too", () => {
    const image = { type: "image" as const, data: "x", mimeType: "image/png" };
    const shown = withoutPauses([
      user("a"),
      cut(fauxText("b")),
      result,
      { role: "user", content: [image], timestamp: 1 },
    ]);
    expect(shown.at(-1)!.content).toEqual([image, { type: "text", text: CUT_NOTE }]);
  });

  it("never ends in the model's own words when the message was taken back", () => {
    expect(withoutPauses([user("a"), cut(fauxText("b")), result])).toEqual([user("a")]);
    // Also behind a second one that said nothing.
    expect(
      withoutPauses([user("a"), cut(fauxText("b")), result, cut(), result, cut(fauxText("c"))]),
    ).toEqual([user("a")]);
  });

  it("leaves a cut answer out for good when the model answered from the start after it", () => {
    const full = fauxAssistantMessage([fauxText("full")]);
    const before = withoutPauses([user("a"), cut(fauxText("b")), result]);
    const after = [user("a"), cut(fauxText("b")), result, full, user("c")];
    // The later message cut nothing, and the request still begins with the one before it.
    expect(withoutPauses(after)).toEqual([...before, full, user("c")]);
    // Cut again instead: only the answer the message did cut is there.
    const twice = [user("a"), cut(fauxText("b")), result, cut(fauxText("d")), result, user("c")];
    expect(withoutPauses(twice)).toEqual([
      user("a"),
      expect.objectContaining({ content: [{ type: "text", text: "d" }] }),
      user(`c\n\n${CUT_NOTE}`),
    ]);
  });

  it("leaves a cut answer out too when the model was only thinking again as a message came", () => {
    expect(
      withoutPauses([user("a"), cut(fauxText("b")), result, cut(), result, user("c")]),
    ).toEqual([user("a"), user("c")]);
  });

  it("never says a note of MiPi's own cut the answer (MIPI-196)", () => {
    const note = (words: string) => user(stampInput("system", words, undefined, 1));
    const half = expect.objectContaining({ content: [{ type: "text", text: "b" }] });
    const shown = (words: string) =>
      withoutPauses([user("a"), cut(fauxText("b")), result, note(words), user("c")]);
    // The owner's Stop came before the message was read: the answer stays as it was left, and nothing goes on.
    expect(shown(STOPPED_NOTE)).toEqual([user("a"), half, note(STOPPED_NOTE), user("c")]);
    // Another bot's work: nothing of it stays.
    const cancelled = cancelledNote(["kites"], false);
    expect(shown(cancelled)).toEqual([user("a"), note(cancelled), user("c")]);
    // Anything else was only placed first: the message after it is the one that cut.
    expect(shown("By the way.")).toEqual([
      user("a"),
      half,
      note("By the way."),
      user(`c\n\n${CUT_NOTE}`),
    ]);
  });

  it("never gets a result whose call is gone", () => {
    expect(withoutPauses([user("a"), result, user("b")])).toEqual([user("a"), user("b")]);
  });

  it("gets a call of that name back when the model made it itself, beside its real ones", () => {
    const own = fauxAssistantMessage(
      [fauxToolCall("schedule", {}, { id: "1" }), fauxToolCall(PAUSE_CALL, {}, { id: "2" })],
      { stopReason: "toolUse" },
    );
    const messages = [user("a"), own, { ...result, toolCallId: "2" }];
    expect(withoutPauses(messages)).toBe(messages);
  });
});

describe("a stream's own cut", () => {
  it("outlives an older stream of the same chat that ends late", async () => {
    const pauses = new Pauses(async () => false);
    const faux = fauxProvider({ tokensPerSecond: 400 });
    faux.setResponses([long(), long()]);
    const models = createModels();
    models.setProvider(faux.provider);
    const wrapped = pauses.wrap(models);
    const snapshot = async (token: unknown) =>
      token === ProviderDoc ? { sessionId: "chat" } : { items: [] };
    const [generation] = pauses.extension().hooks!;
    const { beforeRequest } = generation!.handlers as {
      beforeRequest: (request: object, api: object, context: object) => Promise<unknown>;
    };
    const begin = async (signal: AbortSignal) => {
      await beforeRequest({ messages: [] }, { conversationId: 1, snapshot }, ctx);
      const stream = wrapped.streamSimple(
        faux.getModel(),
        { messages: [{ role: "user", content: "write", timestamp: 1 }] },
        { sessionId: "chat", signal },
      );
      const writing = Promise.withResolvers<void>();
      void (async () => {
        for await (const event of stream) if (event.type === "text_delta") writing.resolve();
      })();
      await writing.promise;
      return stream;
    };
    const [older, newer] = [new AbortController(), new AbortController()];
    const first = await begin(older.signal);
    const second = await begin(newer.signal);
    older.abort();
    expect(await first.result()).toMatchObject({ stopReason: "aborted" });
    // Its own clean-up comes after its last event.
    await new Promise((resolve) => setTimeout(resolve, 20));
    pauses.observe({
      changes: [
        {
          type: "document",
          kind: "change",
          conversationId: 1,
          record: { kind: "pi.inbox" },
          value: { items: [{ mode: "steer" }] },
        },
      ],
    } as unknown as Parameters<Pauses["observe"]>[0]);
    expect(await second.result()).toMatchObject({ stopReason: "toolUse" });
  });

  it.each(["done", "error"] as const)(
    "leaves a response that ended as it is, when the message lands right after its %s",
    async (type) => {
      let cut: (() => void) | undefined;
      let request: AbortSignal | undefined;
      const message = fauxAssistantMessage([fauxText("Whole.")], {
        stopReason: type === "done" ? "stop" : "error",
      });
      const stream = cuttableStream(
        fauxProvider().getModel(),
        undefined,
        (signal) => {
          request = signal;
          return (async function* (): AsyncGenerator<AssistantMessageEvent> {
            yield { type: "text_start", contentIndex: 0, partial: message };
            const hook = cut;
            if (type === "done") yield { type, reason: "stop", message };
            else yield { type, reason: "error", error: message };
            // The provider's iterator is still winding down.
            hook?.();
            await new Promise((resolve) => setTimeout(resolve, 5));
          })();
        },
        {
          callName: PAUSE_CALL,
          listen: (next) => (cut = next),
          waiting: async () => false,
          whole: async () => false,
        },
      );
      const events: string[] = [];
      for await (const event of stream) events.push(event.type);
      expect(events).toEqual(["text_start", type]);
      expect(await stream.result()).toBe(message);
      // pi-ai drops what follows the end by itself; the request isn't cut off after it either.
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(request?.aborted).toBe(false);
    },
  );

  it("sends nothing when the message lands while it looks for one", async () => {
    let asked: (() => void) | undefined;
    let started = false;
    const stream = cuttableStream(
      fauxProvider().getModel(),
      undefined,
      () => {
        started = true;
        return (async function* () {})();
      },
      {
        callName: PAUSE_CALL,
        listen: (cut) => (asked = cut ?? asked),
        waiting: async () => {
          asked?.();
          return false;
        },
        whole: async () => false,
      },
    );
    expect(await stream.result()).toMatchObject({ stopReason: "toolUse" });
    expect(started).toBe(false);
  });
});

describe("in the Durable Object, with a real provider's client", () => {
  // pi-ai loads this client on the first model request. That took 2 seconds idle and over 7 on a busy machine, more
  // than a step below may take, so it is loaded before they are timed.
  beforeAll(async () => {
    await import("@earendil-works/pi-ai/api/openai-completions");
  }, 60_000);

  /** A chat completion as server-sent events. `open`: the stream never ends by itself. */
  const stream = (deltas: readonly object[], open: boolean, signal?: AbortSignal | null) => {
    const encoder = new TextEncoder();
    const event = (delta: object, finish: string | null = null) =>
      encoder.encode(
        `data: ${JSON.stringify({
          id: "c1",
          object: "chat.completion.chunk",
          created: 1,
          model: "m",
          choices: [{ index: 0, delta, finish_reason: finish }],
        })}\n\n`,
      );
    return new Response(
      new ReadableStream({
        start(controller) {
          for (const delta of deltas) controller.enqueue(event(delta));
          if (open) {
            signal?.addEventListener("abort", () => controller.error(signal.reason));
            return;
          }
          controller.enqueue(event({}, "stop"));
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  };

  it.each([
    ["writes", { content: "What I found about 176 so far" }],
    ["thinks", { reasoning_content: "Let me think about 176 and" }],
  ])("reads the owner's next message while the model %s", async (doing, delta) => {
    const bodies: string[] = [];
    let cutOff = false;
    const fetching = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const request = new Request(input as RequestInfo, init);
      if (!request.url.endsWith("/chat/completions")) return new Response("{}", { status: 404 });
      bodies.push(await request.text());
      const signal = init?.signal ?? request.signal;
      signal.addEventListener("abort", () => (cutOff = true));
      return bodies.length === 1
        ? stream([{ role: "assistant" }, delta], true, signal)
        : stream([{ role: "assistant" }, { content: "Got it, 178." }], false);
    });
    try {
      const response = await env.AGENT.getByName(`pauses-${doing}`).fetch(
        new Request(`https://example.com/api/sessions/pauses-${doing}?username=a&_pk=${doing}`, {
          headers: { Upgrade: "websocket" },
        }),
      );
      const socket = response.webSocket!;
      const views = new Map<number, ConversationView>();
      socket.addEventListener("message", (message) => {
        const frame = JSON.parse(String(message.data)) as {
          type: string;
          conversationId: number;
          view: ConversationView;
          ops: Op[];
        };
        if (frame.type === "conversation.view") views.set(frame.conversationId, frame.view);
        if (frame.type === "conversation.ops") {
          views.set(
            frame.conversationId,
            applyImmutable(views.get(frame.conversationId)!, frame.ops),
          );
        }
      });
      socket.accept();
      const soon = { timeout: 4000 };
      await expect.poll(() => views.size, soon).toBeGreaterThan(0);
      const [id] = [...views.keys()];
      const send = (content: string, mode?: "steer") =>
        socket.send(
          JSON.stringify({
            type: "prompt.submit",
            requestId: crypto.randomUUID(),
            conversationId: id,
            content,
            ...(mode === undefined ? {} : { mode }),
          }),
        );
      const said = () => JSON.stringify(views.get(id!)?.entries ?? []);
      send("review 176");
      await expect
        .poll(() => JSON.stringify(views.get(id!)!.docs["pi.live"]), soon)
        .toContain("about 176");
      // Without a mode too: a tab that hadn't heard yet that the run began.
      send("wait, I meant 178", doing === "writes" ? "steer" : undefined);
      await expect.poll(said, soon).toContain("Got it, 178.");
      expect(cutOff).toBe(true);
      expect(bodies).toHaveLength(2);
      expect(bodies[1]).not.toContain(PAUSE_CALL);
      const sent = (JSON.parse(bodies[1]!) as { messages: { role: string; content: unknown }[] })
        .messages;
      expect(sent.map(({ role }) => role).filter((role) => role !== "system")).toEqual(
        doing === "writes" ? ["user", "assistant", "user"] : ["user", "user"],
      );
      // On the wire: the message says that it cut the answer, only when there was one.
      expect(JSON.stringify(sent.at(-1)!.content).includes(CUT_NOTE)).toBe(doing === "writes");
      // What it had said is kept once, though the key guard rebuilds the text piece by piece.
      if (doing === "writes")
        expect(sent.at(-2)!.content).toMatch(/^What I found about 176 so fa?r?$/);
      socket.close(1000, "test complete");
    } finally {
      fetching.mockRestore();
    }
  });
});
