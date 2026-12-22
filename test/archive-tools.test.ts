/**
 * The archive tools (MIPI-183): `archive_bot` and `archive_cobot` put away only what is idle, and never cancel work.
 * On MiPi's real harness options, with a faux model.
 */
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import {
  type Conversation,
  type ConversationId,
  Harness,
  InboxDoc,
  LiveDoc,
  MemoryStorage,
} from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { approvalsIn } from "../src/agent/approvals.ts";
import { restoreBot, routeSchedule } from "../src/agent/archive.ts";
import { BOT_REPLY_KIND } from "../src/agent/bot-hops.ts";
import { admitBotInput, BotReplies, deliverBotReplies } from "../src/agent/bot-messages.ts";
import { createBot, createCobot, ensureBots } from "../src/agent/bots.ts";
import { composeMipi } from "../src/agent/composition.ts";
import { Bots, ConversationMeta } from "../src/agent/conversations.ts";
import { reconcileAnswers } from "../src/agent/proactive.ts";
import { Spend } from "../src/agent/spend.ts";
import { markInputUntrusted } from "../src/agent/untrusted.ts";
import {
  beginWorkerControl,
  finishWorkerControl,
  replacementOf,
  WorkerControlDoc,
} from "../src/agent/worker-control.ts";
import { bumpWorkerEpoch } from "../src/agent/worker-epochs.ts";
import { ScheduledReminder } from "../src/extensions/builtin/reminders/reminder-task.ts";
import { KeyedSerialQueue } from "../src/lib/serial.ts";
import { WORK_CANCELLED_KIND } from "../src/protocol.ts";

const tool = (name: string, args: Record<string, string> = {}) =>
  fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });

/** MiPi, its bot Garden, and Garden's cobot Seeds. Work that says "hang" runs until it is aborted. */
async function open() {
  const results: string[] = [];
  /** What the bots' models were sent. */
  const prompts: string[] = [];
  const faux = fauxProvider();
  faux.setResponses(
    Array.from(
      { length: 100 },
      () =>
        (
          { messages }: { messages: readonly { role: string; content: unknown }[] },
          options?: { signal?: AbortSignal },
        ) => {
          const last = messages.at(-1)!;
          const text = JSON.stringify(last.content);
          if (last.role === "toolResult") {
            results.push(text);
            return fauxAssistantMessage([fauxText("Done.")]);
          }
          if (text === '"archive bot"') return tool("archive_bot", { name: "Garden" });
          if (text === '"archive its cobot"')
            return tool("archive_bot", { name: "Garden", cobot: "Seeds" });
          if (text === '"archive MiPi"') return tool("archive_bot", { name: "MiPi" });
          if (text === '"stop bot"') return tool("stop_bot_run", { name: "Garden" });
          if (text === '"stop cobot"') return tool("stop_cobot_run", { name: "Seeds" });
          if (text === '"archive cobot"') return tool("archive_cobot", { name: "Seeds" });
          prompts.push(JSON.stringify(messages));
          if (text === '"ask first"')
            return tool("create_cobot", { name: "New", purpose: "Help.", profile: "empty" });
          if (!text.includes("hang")) return fauxAssistantMessage([fauxText("Answer.")]);
          return new Promise<never>((_resolve, reject) => {
            const abort = () => reject(new DOMException("Request interrupted", "AbortError"));
            if (options?.signal?.aborted) abort();
            else options?.signal?.addEventListener("abort", abort, { once: true });
          });
        },
    ) as Parameters<typeof faux.setResponses>[0],
  );
  const models = createModels();
  models.setProvider(faux.provider);
  const { options, profiles, connectors } = composeMipi({
    models,
    model: { provider: "faux", modelId: "faux-1" },
  });
  const harness = await Harness.open(new MemoryStorage(), options, ctx);
  await ensureBots(harness, profiles, Date.now());
  const conversation = async (id: ConversationId) => (await harness.conversation(id, ctx))!;
  const main = await conversation((await harness.snapshot(Bots, ctx))!.mainId as ConversationId);
  const garden = await conversation(
    await harness.commit(
      (tx) =>
        createBot(
          tx,
          {
            kind: "bot",
            name: "Garden",
            purpose: "Grow.",
            profile: "default",
            createdBy: "owner",
          },
          profiles,
        ),
      ctx,
    ),
  );
  const seeds = await conversation(
    await harness.commit(
      (tx) =>
        createCobot(tx, garden.id, { name: "Seeds", purpose: "Sort.", profile: "empty" }, profiles),
      ctx,
    ),
  );
  let calls = 0;
  /** Sends the owner's words, and returns what the tool they lead to said. */
  const say = async (to: Conversation, content: string) => {
    const submission = await to.submit(
      { type: "input", requestId: `web:call-${++calls}`, content },
      ctx,
    );
    expect((await submission.wait(ctx)).status).toBe("done");
    return results.at(-1)!;
  };
  return {
    harness,
    profiles,
    connectors,
    prompts,
    main,
    garden,
    seeds,
    say,
    /** Starts work that hangs, and waits until it runs. */
    hang: async (to: Conversation, content = "hang on the owner's private plan") => {
      await to.submit({ type: "input", requestId: `web:hang-${to.id}`, content }, ctx);
      await expect
        .poll(async () => (await harness.snapshot(LiveDoc, to.id, ctx))?.run !== undefined)
        .toBe(true);
    },
    /** Hands `to` work from `from`, whose answer goes back there. */
    assign: (from: Conversation, to: Conversation, text: string, name: string) =>
      harness.commit(
        (tx) =>
          admitBotInput(
            tx,
            to,
            {
              requestId: `bot:${from.id}:${text}`,
              sender: "Parent",
              text,
              hop: 1,
              assignmentId: "A",
              destination: { kind: BOT_REPLY_KIND, conversationId: from.id, name, hop: 1 },
            },
            Date.now(),
          ),
        ctx,
      ),
    archived: async (of: Conversation) =>
      (await harness.snapshot(ConversationMeta, of.id, ctx))?.archivedAt !== undefined,
  };
}

type Agent = Awaited<ReturnType<typeof open>>;

async function withAgent(run: (agent: Agent) => Promise<void>) {
  const agent = await open();
  try {
    await run(agent);
  } finally {
    await agent.harness.close(ctx);
  }
}

/** The three ways to archive, and who each one puts away. */
const WAYS = [
  { way: "archive_bot", from: "main", words: "archive bot", busy: "garden", line: "- Garden: " },
  {
    way: "archive_bot, for a busy cobot under it",
    from: "main",
    words: "archive bot",
    busy: "seeds",
    line: "- cobot Seeds: ",
  },
  {
    way: "archive_bot with cobot",
    from: "main",
    words: "archive its cobot",
    busy: "seeds",
    line: "- cobot Seeds: ",
  },
  {
    way: "archive_cobot",
    from: "garden",
    words: "archive cobot",
    busy: "seeds",
    line: "- cobot Seeds: ",
  },
] as const;

/** Nothing was archived, and the refusal says who is busy and why. */
async function expectRefused(agent: Agent, text: string, line: string) {
  expect(text).toContain("Nothing was archived");
  expect(text).toContain(line);
  expect(text).toContain("Tell the owner what is still open and wait for the answer.");
  expect(await agent.archived(agent.garden)).toBe(false);
  expect(await agent.archived(agent.seeds)).toBe(false);
}

describe("archiving only what is idle (MIPI-183)", () => {
  it.each(WAYS)("$way: leaves running work alone, however often it is called", async (row) => {
    await withAgent(async (agent) => {
      const { harness, say } = agent;
      const busy = agent[row.busy];
      await agent.hang(busy);
      const before = (await harness.snapshot(LiveDoc, busy.id, ctx))!.run!.inputs;
      for (let attempt = 0; attempt < 2; attempt++) {
        const text = await say(agent[row.from], row.words);
        await expectRefused(agent, text, `${row.line}running`);
        // Whose work it is and what it says stays there (MIPI-177).
        expect(text).not.toContain("private plan");
      }
      expect((await harness.snapshot(LiveDoc, busy.id, ctx))?.run?.inputs).toEqual(before);
    });
  });

  it.each(WAYS)("$way: leaves queued work alone", async (row) => {
    await withAgent(async (agent) => {
      const busy = agent[row.busy];
      await agent.hang(busy);
      const queued = await busy.submit(
        { type: "input", requestId: "relay:kept", content: "Water it", onAbort: "keep" },
        ctx,
      );
      // Idle, with the input still queued, as after a Stop cut short.
      await busy.abort(ctx);
      await expectRefused(
        agent,
        await agent.say(agent[row.from], row.words),
        `${row.line}work queued`,
      );
      expect(await queued.status(ctx)).toMatchObject({ status: "queued" });
    });
  });

  it.each(WAYS.slice(2))("$way: puts an idle cobot away", async (row) => {
    await withAgent(async (agent) => {
      expect(await agent.say(agent[row.from], row.words)).toContain("Archived ");
      expect(await agent.archived(agent.seeds)).toBe(true);
      expect(await agent.archived(agent.garden)).toBe(false);
    });
  });

  it("puts an idle cobot away while its bot is busy", async () => {
    await withAgent(async (agent) => {
      await agent.hang(agent.garden);
      expect(await agent.say(agent.main, "archive its cobot")).toContain("Archived Garden's cobot");
      expect(await agent.archived(agent.seeds)).toBe(true);
      expect((await agent.harness.snapshot(LiveDoc, agent.garden.id, ctx))?.run).toBeDefined();
    });
  });

  it.each([
    { from: "main", stop: "stop bot", archive: "archive_bot", name: "Garden" },
    { from: "garden", stop: "stop cobot", archive: "archive_cobot", name: "Seeds" },
  ] as const)(
    "$stop with nothing to stop: settles the request, and never points at $archive",
    async ({ from, stop, archive, name }) => {
      await withAgent(async (agent) => {
        for (let attempt = 0; attempt < 2; attempt++) {
          const text = await agent.say(agent[from], stop);
          expect(text).toContain("there was nothing to stop");
          expect(text).toContain(`tell the owner ${name} has nothing of yours to stop`);
          expect(text).toContain("Don't archive it for this");
        }
        expect(await agent.archived(agent.garden)).toBe(false);
        expect(await agent.archived(agent.seeds)).toBe(false);
        const { tools } = await agent[from].agent(ctx);
        expect(tools.find((offered) => offered.name === archive)?.description).toContain(
          "Never use it for a request to stop",
        );
      });
    },
  );

  it("never archives MiPi", async () => {
    await withAgent(async (agent) => {
      expect(await agent.say(agent.main, "archive MiPi")).toContain("MiPi can't be archived.");
    });
  });

  it("says when a bot waits for the owner's approval, and leaves the card", async () => {
    await withAgent(async (agent) => {
      const { harness, garden } = agent;
      await harness.commit((tx) => markInputUntrusted(tx, garden.id, "web:ask"), ctx);
      await garden.submit({ type: "input", requestId: "web:ask", content: "ask first" }, ctx);
      const cards = async () => {
        const graph = await harness.observeTaskGraph({ advance() {}, end() {} }, ctx);
        graph.detach();
        return approvalsIn(graph.value).length;
      };
      await expect.poll(cards).toBe(1);
      await expectRefused(
        agent,
        await agent.say(agent.main, "archive bot"),
        "- Garden: waiting for the owner's approval",
      );
      expect(await cards()).toBe(1);
    });
  });

  it("keeps a Redirect's replacement that hasn't started yet, until a newer Stop drops it", async () => {
    await withAgent(async (agent) => {
      const { harness, main, garden } = agent;
      const queue = new KeyedSerialQueue<number>();
      const pause = (paused: boolean) =>
        harness.commit(async (tx) => {
          (await tx.doc(Spend)).paused = paused;
        }, ctx);
      const control = async (kind: "stop" | "redirect") => {
        const requestId = `bot:${main.id}:${kind}`;
        const destination = {
          kind: BOT_REPLY_KIND,
          conversationId: main.id,
          name: "Garden",
          hop: 1,
        };
        await harness.commit(
          (tx) =>
            beginWorkerControl(
              tx,
              {
                requestId,
                kind,
                parent: main.id,
                worker: garden.id,
                ...(kind === "stop"
                  ? {}
                  : {
                      expectedAssignmentId: "A",
                      replacement: replacementOf("B", {
                        sender: "MiPi",
                        text: "new work",
                        hop: 1,
                        destination,
                      }),
                    }),
              },
              Date.now(),
            ),
          ctx,
        );
        return finishWorkerControl(harness, requestId, ctx, { queue });
      };
      await agent.assign(main, garden, "hang on it", "Garden");
      await expect
        .poll(async () => (await harness.snapshot(LiveDoc, garden.id, ctx))?.run !== undefined)
        .toBe(true);
      await pause(true);
      expect(await control("redirect")).toMatchObject({ phase: "admitting" });
      // No run and no queued input: the replacement waits only in the control's record.
      expect((await harness.snapshot(LiveDoc, garden.id, ctx))?.run).toBeUndefined();
      await pause(false);
      await expectRefused(
        agent,
        await agent.say(main, "archive bot"),
        "- Garden: being redirected to new work",
      );
      await control("stop");
      expect((await harness.snapshot(WorkerControlDoc, ctx))?.records[0]?.phase).toBe("admitting");
      expect(await agent.say(main, "archive bot")).toContain("Archived Garden.");
    });
  });

  it("waits for an answer still on its way to the bot, settled or not", async () => {
    await withAgent(async (agent) => {
      const { harness, connectors, main, garden, seeds } = agent;
      const id = await agent.assign(garden, seeds, "Sort them", "Seeds");
      await (await harness.submission(id, ctx))!.wait(ctx);
      await harness.waitForIdle(ctx);
      const waiting = "- Garden: a reply waiting for it";
      await expectRefused(agent, await agent.say(main, "archive bot"), waiting);
      await harness.commit((tx) => reconcileAnswers(tx, Date.now(), connectors), ctx);
      const pending = (await harness.snapshot(BotReplies, ctx))!.pending;
      expect(pending).toHaveLength(1);
      await expectRefused(agent, await agent.say(main, "archive bot"), waiting);
      // The cobot that sent it is idle: its answer is delivered whether it is archived or not.
      expect(await agent.say(main, "archive its cobot")).toContain("Archived ");
      await deliverBotReplies(harness, pending, connectors.delivery, Date.now());
      await harness.waitForIdle(ctx);
      expect(await agent.say(main, "archive bot")).toContain("Archived Garden.");
    });
  });

  it.each(["before", "after"] as const)(
    "doesn't wait for an answer whose work was cancelled %s it settled",
    async (when) => {
      await withAgent(async (agent) => {
        const { harness, connectors, main, garden, seeds } = agent;
        const id = await agent.assign(garden, seeds, "Sort them", "Seeds");
        await (await harness.submission(id, ctx))!.wait(ctx);
        await harness.waitForIdle(ctx);
        if (when === "after") {
          await harness.commit((tx) => reconcileAnswers(tx, Date.now(), connectors), ctx);
          expect((await harness.snapshot(BotReplies, ctx))?.pending).toHaveLength(1);
        }
        await harness.commit((tx) => bumpWorkerEpoch(tx, seeds.id, garden.id), ctx);
        expect(await agent.say(main, "archive bot")).toContain("Archived Garden.");
      });
    },
  );

  it("puts away an idle bot with a reminder still to come, which then holds", async () => {
    await withAgent(async (agent) => {
      const { harness, connectors, main, garden } = agent;
      const reminder = await harness.commit(
        (tx) =>
          tx.createTask(
            ScheduledReminder,
            {
              id: "reminder:water",
              instruction: "Water",
              first: Date.now() + 3_600_000,
              conversationId: garden.id,
              zone: "America/Chicago",
              destination: connectors.delivery.transcriptOf(garden.id),
            },
            {
              ownership: { kind: "conversation" },
              conversationId: garden.id,
              background: true,
            },
          ),
        ctx,
      );
      const status = async () => (await harness.getTask(reminder, ctx))?.state.status;
      // A new harness starts its tasks with its first run.
      await agent.say(garden, "Hello");
      await expect.poll(status).toBe("sleeping");
      expect(await agent.say(main, "archive bot")).toContain("Archived Garden.");
      expect(await status()).toBe("sleeping");
      expect(await harness.commit((tx) => routeSchedule(tx, garden.id), ctx)).toEqual({
        kind: "held",
      });
    });
  });

  it("keeps the note that work was cancelled through an archive and a restore", async () => {
    await withAgent(async (agent) => {
      const { harness, garden, profiles } = agent;
      await agent.hang(garden);
      await harness.commit(
        (tx) =>
          garden.admit(tx, {
            type: "write",
            entry: {
              kind: WORK_CANCELLED_KIND,
              model: [{ role: "user", content: "That was cancelled.", timestamp: 1 }],
            },
          }),
        ctx,
      );
      await garden.abort(ctx);
      const queued = async () =>
        (await harness.snapshot(InboxDoc, garden.id, ctx))?.items.map(({ mode }) => mode);
      expect(await queued()).toEqual(["write"]);
      expect(await agent.say(agent.main, "archive bot")).toContain("Archived Garden.");
      expect(await agent.archived(agent.seeds)).toBe(true);
      expect(await queued()).toEqual(["write"]);
      await harness.commit((tx) => restoreBot(tx, garden.id, profiles), ctx);
      await agent.say(garden, "What now?");
      expect(agent.prompts.at(-1)).toContain("That was cancelled.");
    });
  });
});
