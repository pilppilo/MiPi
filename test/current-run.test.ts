/**
 * MIPI-224: on the owner's own turns, reminders, memory, bots and work for them are judged by what the current run read,
 * not by everything the chat ever read. Every other turn is refused (MIPI-246).
 */
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  type FauxResponseStep,
} from "@earendil-works/pi-ai/providers/faux";
import {
  type Conversation,
  type ConversationId,
  Harness,
  LiveDoc,
  MemoryStorage,
} from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { approvalsIn, describeApproval, resolveApproval } from "../src/agent/approvals.ts";
import { createBot, ensureBots, liveBots } from "../src/agent/bots.ts";
import { composeMipi } from "../src/agent/composition.ts";
import { Bots } from "../src/agent/conversations.ts";
import { mergeOrigins } from "../src/agent/egress-lock.ts";
import { contextTouched, markInputUntrusted, UntrustedMark } from "../src/agent/untrusted.ts";
import { Proactive } from "../src/agent/proactive.ts";
import { MemoryDoc } from "../src/extensions/builtin/memory/memory.ts";
import { ScheduledReminder } from "../src/extensions/builtin/reminders/reminder-task.ts";

const PAGE = { url: "file:///test.txt" };
const say = (text: string) => fauxAssistantMessage([fauxText(text)]);
const calls = (...list: [string, Record<string, unknown>][]) =>
  fauxAssistantMessage(
    list.map(([name, args]) => fauxToolCall(name, args as never)),
    { stopReason: "toolUse" },
  );
const SCHEDULE: [string, Record<string, unknown>] = [
  "schedule",
  { instruction: "Call the dentist", delaySeconds: 600 },
];

/** Keeps its tables when a harness closes, so another opens on them. */
class ReopenableMemoryStorage extends MemoryStorage {
  override async close() {}
}

async function open(steps: readonly FauxResponseStep[], bare = false) {
  const storage = new ReopenableMemoryStorage();
  const faux = fauxProvider();
  faux.setResponses([...steps]);
  const models = createModels();
  models.setProvider(faux.provider);
  const composition = composeMipi({
    models,
    model: { provider: "faux", modelId: "faux-1" },
    ...(bare ? { extensions: [] } : {}),
  });
  const harness = await Harness.open(storage, composition.options, ctx);
  await ensureBots(harness, composition.profiles, Date.now());
  const mainId = (await harness.snapshot(Bots, ctx))!.mainId as ConversationId;
  const main = (await harness.conversation(mainId, ctx))!;
  return { ...composition, storage, harness, main };
}

async function send(chat: Conversation, requestId: string | undefined, content = "go") {
  const submission = await chat.submit(
    { type: "input", content, ...(requestId === undefined ? {} : { requestId }) },
    ctx,
  );
  expect((await submission.wait(ctx)).status).toBe("done");
}

const cards = async (harness: Harness) => {
  const observation = await harness.observeTaskGraph({ advance() {}, end() {} }, ctx);
  observation.detach();
  return { graph: observation.value, refs: approvalsIn(observation.value) };
};

/** Waits for the one card and denies it; returns its logged reason. */
async function denyCard(agent: Pick<Awaited<ReturnType<typeof open>>, "extensions">, on: Harness) {
  await expect.poll(async () => (await cards(on)).refs.length).toBe(1);
  const { graph, refs } = await cards(on);
  const card = await describeApproval(on, refs[0]!, agent.extensions.tools, ctx);
  const answer = { decision: "deny", decidedBy: "web" } as const;
  await resolveApproval(on, graph, refs[0]!.id, answer, Date.now(), ctx);
  return card;
}

const results = async (chat: Conversation) =>
  (await chat.entries({ order: "ascending" }, 200, undefined, ctx)).items.flatMap((entry) =>
    (entry.model ?? []).flatMap((message) =>
      message.role === "toolResult" ? [JSON.stringify(message.content)] : [],
    ),
  );

const reminders = (harness: Harness) =>
  harness.commit(
    async (tx) =>
      (await tx.scanTasks({ kind: ScheduledReminder.definition.name }, 10)).items.length,
    ctx,
  );

const addBot = (agent: Awaited<ReturnType<typeof open>>, name: string) =>
  agent.harness.commit(
    (tx) =>
      createBot(
        tx,
        { kind: "bot", name, purpose: "Notes", profile: "empty", createdBy: "owner" },
        agent.profiles,
      ),
    ctx,
  );

describe("the owner's turns are judged by the current run (MIPI-224)", () => {
  it("does everything asked for, with no card, after a page and private data in earlier turns", async () => {
    const agent = await open([
      calls(["web_fetch", PAGE]),
      say("Read."),
      calls(
        SCHEDULE,
        ["remember", { text: "The owner likes tea." }],
        ["create_bot", { name: "Garden", purpose: "Plants", profile: "empty" }],
        ["bind_door", { name: "PiDu", channel: "relay:pidu" }],
        ["archive_bot", { name: "Old" }],
        ["message_bot", { name: "PiDu", text: "Water the roses." }],
      ),
      say("Done."),
      say("Done."),
      calls(["forget", { id: "m1" }]),
      say("Forgotten."),
    ]);
    const { harness, main, extensions } = agent;
    try {
      const pidu = await addBot(agent, "PiDu");
      await addBot(agent, "Old");
      await send(main, "web:read");
      await harness.commit((tx) => mergeOrigins(tx, main.id, ["plane.example"]), ctx);
      await send(main, "web:ask");
      await harness.waitForIdle(ctx);
      const said = await results(main);
      expect(said.join("\n")).not.toContain("Not done");
      expect(await reminders(harness)).toBe(1);
      expect((await harness.snapshot(MemoryDoc, ctx))?.lessons).toHaveLength(1);
      const names = (await harness.commit((tx) => liveBots(tx), ctx)).map(({ name }) => name);
      expect(names).toContain("Garden");
      expect(names).not.toContain("Old");
      expect(said.join("\n")).toContain("Bound relay:pidu to PiDu.");
      expect((await cards(harness)).refs).toEqual([]);
      // The old page leaves no mark on the bot that got the work.
      const touched = (id: ConversationId) =>
        harness.commit((tx) => contextTouched(tx, id, extensions.untrustedTools), ctx);
      expect(await touched(main.id)).toBe(true);
      expect(await touched(pidu as ConversationId)).toBe(false);
      await send(main, "web:forget");
      expect((await harness.snapshot(MemoryDoc, ctx))?.lessons).toEqual([]);
    } finally {
      await harness.close(ctx);
    }
  });

  it("asks when the same run read a page, for the page and not for the private data", async () => {
    const agent = await open([calls(["web_fetch", PAGE]), calls(SCHEDULE), say("Not scheduled.")]);
    const { harness, main } = agent;
    try {
      await harness.commit((tx) => mergeOrigins(tx, main.id, ["plane.example"]), ctx);
      const submission = await main.submit(
        { type: "input", requestId: "web:both", content: "read and remind me" },
        ctx,
      );
      const card = await denyCard(agent, harness);
      expect(card?.reasonCode).toBe("outside-content");
      expect(card?.summary).not.toContain("plane.example");
      await submission.wait(ctx);
      expect(await reminders(harness)).toBe(0);
    } finally {
      await harness.close(ctx);
    }
  });

  it("refuses a new bot in the run that read a page, and makes it on the next message", async () => {
    const make = calls(["create_bot", { name: "Garden", purpose: "Plants", profile: "empty" }]);
    const agent = await open([
      calls(["web_fetch", PAGE]),
      make,
      say("Ask again."),
      make,
      say("Made."),
    ]);
    const { harness, main } = agent;
    try {
      await send(main, "web:first");
      expect((await results(main)).at(-1)).toContain("ask for it again in a new message");
      await send(main, "web:again");
      expect((await results(main)).at(-1)).toContain("Created Garden");
    } finally {
      await harness.close(ctx);
    }
  });

  it("counts an input that brings outside content, also for a bot with no such tools", async () => {
    const message = calls(["message_bot", { name: "PiDu", text: "Water the roses." }]);
    const agent = await open(
      [message, say("Done."), say("Sent."), message, say("Done."), say("Sent.")],
      true,
    );
    const { harness, main } = agent;
    try {
      expect(agent.extensions.untrustedTools.size).toBe(0);
      const pidu = (await addBot(agent, "PiDu")) as ConversationId;
      const marks = async () => {
        const mark = await harness.snapshot(UntrustedMark, pidu, ctx);
        return (mark?.taintRequests ?? []).length + (mark?.taintEntries ?? []).length;
      };
      await harness.commit((tx) => markInputUntrusted(tx, main.id, "web:marked"), ctx);
      await send(main, "web:marked");
      await harness.waitForIdle(ctx);
      // The work goes on with no card, and the mark goes with it (MIPI-246).
      expect(await marks()).toBe(1);
      // The next message brought nothing.
      await send(main, "web:next");
      await harness.waitForIdle(ctx);
      expect((await results(main)).filter((text) => text.includes("Sent work"))).toHaveLength(2);
      expect(await marks()).toBe(1);
      expect((await cards(harness)).refs).toEqual([]);
    } finally {
      await harness.close(ctx);
    }
  });

  it.each([true, false])(
    "keeps to the run across a restart in the middle of it (page in this run: %s)",
    async (sameRun) => {
      const entered = Promise.withResolvers<void>();
      const hang: FauxResponseStep = async (_context, options) => {
        entered.resolve();
        return new Promise((_resolve, reject) => {
          const stop = () => reject(new DOMException("Closed", "AbortError"));
          if (options?.signal?.aborted) stop();
          else options?.signal?.addEventListener("abort", stop, { once: true });
        });
      };
      const agent = await open([
        calls(["web_fetch", PAGE]),
        ...(sameRun ? [] : [say("Read.")]),
        hang,
        calls(SCHEDULE),
        say("Answered."),
      ]);
      const { main, storage, options } = agent;
      try {
        if (!sameRun) await send(main, "web:read");
        await main.submit({ type: "input", requestId: "web:ask", content: "remind me" }, ctx);
        await entered.promise;
      } finally {
        await agent.harness.close(ctx);
      }
      const harness = await Harness.open(storage, options, ctx);
      try {
        await harness.resume();
        if (sameRun) await denyCard(agent, harness);
        const chat = (await harness.conversation(main.id, ctx))!;
        await expect.poll(async () => (await results(chat)).length).toBe(2);
        expect((await cards(harness)).refs).toEqual([]);
        expect(await reminders(harness)).toBe(sameRun ? 0 : 1);
      } finally {
        await harness.close(ctx);
      }
    },
  );

  it.each([true, false])(
    "keeps to the run across a compaction (page in this run: %s)",
    async (sameRun) => {
      let placed = async () => false;
      let compact = async () => {};
      let started = false;
      let pageRead = false;
      const answer: FauxResponseStep = async ({ messages }) => {
        const last = messages.at(-1)!;
        const text = JSON.stringify(last.content);
        // The summary's own request, made while the run goes on.
        if (text.includes("context checkpoint summary")) return say("The page said hello.");
        if (!pageRead) {
          pageRead = true;
          return calls(["web_fetch", PAGE]);
        }
        if (!sameRun && !started && !JSON.stringify(messages).includes("remind me"))
          return say("Read.");
        if (!started) {
          started = true;
          await compact();
        }
        if (text.includes("Scheduled") || text.includes("Denied")) return say("Answered.");
        // Rounds go by until the summary is in place, in the middle of this run.
        return (await placed()) ? calls(SCHEDULE) : calls(["list_bots", {}]);
      };
      const agent = await open(Array.from({ length: 60 }, () => answer));
      const { harness, main } = agent;
      const kinds = async () =>
        (await main.entries({ order: "ascending" }, 300, undefined, ctx)).items.map(
          ({ kind }) => kind,
        );
      placed = async () => (await kinds()).includes("pi.compaction");
      compact = async () => {
        await main.compact(undefined, ctx);
      };
      try {
        await main.configure({ compaction: { keepRecentTokens: 1 } }, ctx);
        if (!sameRun) await send(main, "web:read", "read it");
        const submission = await main.submit(
          { type: "input", requestId: "web:ask", content: "remind me" },
          ctx,
        );
        if (sameRun) await denyCard(agent, harness);
        await submission.wait(ctx);
        expect(await placed()).toBe(true);
        expect(await reminders(harness)).toBe(sameRun ? 0 : 1);
      } finally {
        await harness.close(ctx);
      }
    },
  );
});

describe("a reminder's or a plug's wake is judged by its own run too (MIPI-224)", () => {
  it.each(["sched:1", "plug:1"])(
    "works with no card on %s after an earlier page and private data, but never makes a bot",
    async (requestId) => {
      const agent = await open([
        calls(["web_fetch", PAGE]),
        say("Read."),
        calls(
          ["remember", { text: "The owner likes tea." }],
          ["message_bot", { name: "PiDu", text: "Water the roses." }],
          ["create_bot", { name: "Garden", purpose: "Plants", profile: "empty" }],
        ),
        say("Done."),
        say("Done."),
      ]);
      const { harness, main } = agent;
      try {
        await addBot(agent, "PiDu");
        await send(main, "web:read");
        await harness.commit((tx) => mergeOrigins(tx, main.id, ["plane.example"]), ctx);
        await send(main, requestId);
        await harness.waitForIdle(ctx);
        expect((await cards(harness)).refs).toEqual([]);
        // Results come in the order the tools finished, not the order they were called.
        const said = (await results(main)).slice(-3).join("\n");
        expect(said).toContain("Remembered: The owner likes tea.");
        expect(said).toContain("Sent work to PiDu.");
        expect(said).toContain("requires an owner-only turn");
        const names = (await harness.commit((tx) => liveBots(tx), ctx)).map(({ name }) => name);
        expect(names).not.toContain("Garden");
      } finally {
        await harness.close(ctx);
      }
    },
  );

  it("asks on a plug's wake that brings outside content", async () => {
    const agent = await open([
      calls(["remember", { text: "The owner likes tea." }]),
      say("Not saved."),
    ]);
    const { harness, main } = agent;
    try {
      await harness.commit((tx) => markInputUntrusted(tx, main.id, "plug:1"), ctx);
      const submission = await main.submit(
        { type: "input", requestId: "plug:1", content: "go" },
        ctx,
      );
      expect((await denyCard(agent, harness))?.reasonCode).toBe("outside-content");
      await submission.wait(ctx);
      expect((await harness.snapshot(MemoryDoc, ctx))?.lessons ?? []).toEqual([]);
    } finally {
      await harness.close(ctx);
    }
  });
});

describe("a run with no recorded start (MIPI-224)", () => {
  it.each([true, false])(
    "is read from the owner's first message in it, not the whole chat (page in this run: %s)",
    async (sameRun) => {
      let forgetStart = async () => {};
      const agent = await open([
        calls(["web_fetch", PAGE]),
        ...(sameRun ? [] : [say("Read.")]),
        async () => {
          // A second message joins after the page, so the last one isn't where the run began.
          await forgetStart();
          return calls(["list_bots", {}]);
        },
        calls(SCHEDULE),
        say("Answered."),
      ]);
      const { harness, main } = agent;
      forgetStart = async () => {
        await harness.commit(async (tx) => {
          delete (await tx.doc(LiveDoc, main.id)).run!.first;
        }, ctx);
        await main.submit(
          { type: "input", requestId: "web:joins", content: "and soon", whenBusy: "steer" },
          ctx,
        );
      };
      try {
        if (!sameRun) await send(main, "web:read");
        const submission = await main.submit(
          { type: "input", requestId: "web:ask", content: "remind me" },
          ctx,
        );
        if (sameRun) await denyCard(agent, harness);
        await submission.wait(ctx);
        expect((await cards(harness)).refs).toEqual([]);
        expect(await reminders(harness)).toBe(sameRun ? 0 : 1);
      } finally {
        await harness.close(ctx);
      }
    },
  );
});

describe("every other turn is refused, with no card (MIPI-246)", () => {
  it.each(["relay:1", "bot:reply:1", "strange:1", undefined])(
    "refuses to hand on work, or set a reminder, on a turn from %s",
    async (requestId) => {
      const agent = await open([
        calls(["message_bot", { name: "PiDu", text: "Water the roses." }], SCHEDULE),
        say("Not sent."),
      ]);
      const { harness, main } = agent;
      try {
        await addBot(agent, "PiDu");
        await send(main, requestId);
        const said = await results(main);
        expect(said).toHaveLength(2);
        expect(said.every((text) => /includes a relay message|reminder/i.test(text))).toBe(true);
        expect((await harness.snapshot(Proactive, ctx))?.pending ?? []).toEqual([]);
        expect(await reminders(harness)).toBe(0);
        expect((await cards(harness)).refs).toEqual([]);
      } finally {
        await harness.close(ctx);
      }
    },
  );

  it("refuses memory and reminders on a turn of unknown origin", async () => {
    const agent = await open([
      calls(["remember", { text: "The owner likes tea." }], ["forget", { id: "m1" }], SCHEDULE),
      say("Refused."),
    ]);
    const { harness, main } = agent;
    try {
      await harness.commit((tx) => mergeOrigins(tx, main.id, ["plane.example"]), ctx);
      await send(main, "strange:1");
      const said = await results(main);
      expect(said[0]).toContain("Memory cannot be written");
      expect(said[1]).toContain("Memory cannot be changed");
      expect(said[2]).toContain("includes a relay message");
    } finally {
      await harness.close(ctx);
    }
  });
});
