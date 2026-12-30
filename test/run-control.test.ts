import { admitChecked } from "../src/agent/admission.ts";
/**
 * Stop and steer (MIPI-71) on MiPi's real harness options, a faux model and Durable Object SQLite: what a Stop gives
 * back, what it keeps and starts again, and that "Send now" moves one message, once.
 */
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { type Conversation, type Harness, InboxDoc, LiveDoc } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { abortArchived, archiveBot } from "../src/agent/archive.ts";
import { ApprovalSummaryDoc, approvalsIn, resolveApproval } from "../src/agent/approvals.ts";
import { BotHops } from "../src/agent/bot-hops.ts";
import { admitBotInput } from "../src/agent/bot-messages.ts";
import { createBot } from "../src/agent/bots.ts";
import { Bots } from "../src/agent/conversations.ts";
import { mergeOrigins } from "../src/agent/egress-lock.ts";
import { Origins } from "../src/agent/origin.ts";
import {
  answerText,
  BOT_RUN_ROUND_LIMIT,
  CAP_NOTICE,
  expectProactive,
  MIXED_FALLBACK,
  Proactive,
} from "../src/agent/proactive.ts";
import { KeyedSerialQueue } from "../src/lib/serial.ts";
import { RunControl, RunControlDoc } from "../src/agent/run-control.ts";
import { Spend } from "../src/agent/spend.ts";
import { stampInput } from "../src/agent/stamp.ts";
import { STOPPED_NOTE } from "../src/agent/stop-notes.ts";
import { webDoor } from "../src/doors/web/index.ts";
import { queuedInputs } from "../src/protocol.ts";
import { PROFILES } from "./mipi.ts";
import {
  type Agent,
  CHAT,
  clock,
  ctx,
  inObject,
  openAgent,
  reminders,
  said,
  text,
  userTexts,
  ZONE,
} from "./reminder-agent.ts";

/** A model request that hangs until the run is aborted. */
function hanging() {
  const started = Promise.withResolvers<void>();
  const step: FauxResponseStep = (_request, options) => {
    started.resolve();
    return new Promise((_resolve, reject) => {
      const abort = () => reject(new DOMException("Request interrupted", "AbortError"));
      if (options?.signal?.aborted) abort();
      else options?.signal?.addEventListener("abort", abort, { once: true });
    });
  };
  return { started: started.promise, step };
}

/** A model request that answers once released. */
function held(answer: ReturnType<typeof fauxAssistantMessage>) {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const step: FauxResponseStep = async () => {
    started.resolve();
    await release.promise;
    return answer;
  };
  return { started: started.promise, release: () => release.resolve(), step };
}

const control = (harness: Harness) =>
  new RunControl({
    harness,
    queue: new KeyedSerialQueue(),
    origins: new Origins(webDoor.origins ?? []),
    arm: async () => {},
    now: () => clock.now,
  });

const main = async (harness: Harness): Promise<Conversation> =>
  (await harness.conversation((await harness.snapshot(Bots, ctx))!.mainId as never, ctx))!;

const stamp = (message: string) => stampInput("jerome", message, ZONE, clock.now);

/** A web message, as `prompt.submit` admits one. */
const web = (chat: Conversation, key: string, whenBusy: "followUp" | "steer" = "followUp") =>
  chat.submit({ type: "input", content: stamp(key), requestId: `web:${key}`, whenBusy }, ctx);

/** A due reminder, as the reminders' task admits one: its answer goes to Telegram. */
const remind = (harness: Harness, chat: Conversation) =>
  harness.commit(async (tx) => {
    const submissionId = await chat.admit(tx, {
      type: "input",
      content: stamp("Check the soil"),
      requestId: "sched:soil",
      whenBusy: "followUp",
      onAbort: "keep",
    });
    await expectProactive(
      tx,
      {
        submissionId,
        sourceId: "sched:soil",
        instruction: "Check the soil",
        conversationId: chat.id,
        destination: { kind: "telegram", chatId: CHAT },
      },
      clock.now,
    );
  }, ctx);

/** Work another bot hands over, as core admits it: the run cap counts it (MIPI-213). Its answer goes to Telegram. */
const handOver = (harness: Harness, chat: Conversation) =>
  harness.commit(async (tx) => {
    const submissionId = await chat.admit(tx, {
      type: "input",
      content: stamp("Water the soil"),
      requestId: "bot:1:soil",
      whenBusy: "followUp",
      onAbort: "keep",
    });
    await expectProactive(
      tx,
      {
        submissionId,
        sourceId: "bot:1:soil",
        instruction: "Water the soil",
        conversationId: chat.id,
        destination: { kind: "telegram", chatId: CHAT },
      },
      clock.now,
    );
  }, ctx);

/** Model rounds charged to today's run cap. */
const rounds = async (harness: Harness) =>
  (await harness.snapshot(Proactive, ctx))?.cap?.count ?? 0;

const queued = async ({ harness }: Agent, chat: Conversation) =>
  queuedInputs(await harness.snapshot(InboxDoc, chat.id, ctx));

const texts = async ({ harness }: Agent, chat: Conversation) =>
  (await userTexts(harness, chat.id)).map((message) => message.replace(/^\[[^\]\n]*\]\n/, ""));

/**
 * `pauses` off (the default here): a message sent while a response is `held` is read after that response's tools, as
 * one that arrives while a tool runs. Reading one while the model thinks or writes is in `pauses.test.ts`.
 */
const withAgent = (
  responses: FauxResponseStep[],
  test: (agent: Agent) => Promise<void>,
  pauses = false,
) =>
  inObject(async (storage) => {
    const agent = await openAgent(storage, responses, false, undefined, () => true, false, pauses);
    try {
      await test(agent);
    } finally {
      await agent.close();
    }
  });

describe("Stop (MIPI-71)", () => {
  it("rolls back a text-only enqueue when the live draft exceeds 6 MiB", async () => {
    const run = hanging();
    await withAgent([run.step], async (agent) => {
      const chat = await main(agent.harness);
      await web(chat, "long");
      await run.started;
      const add = (content: string, requestId: string) =>
        agent.harness.commit(
          (tx) =>
            admitChecked(chat, tx, {
              type: "input",
              content,
              requestId,
              whenBusy: "followUp",
              onAbort: "keep",
            }),
          ctx,
        );
      const image = {
        type: "image" as const,
        mimeType: "image/png",
        data: "A".repeat(1024 * 1024),
      };
      await agent.harness.commit(
        (tx) =>
          admitChecked(chat, tx, {
            type: "input",
            content: [image, image, image],
            requestId: "web:large",
            whenBusy: "followUp",
          }),
        ctx,
      );
      await add("é".repeat(1500000), "relay:large");
      await expect(add("é".repeat(100000), "relay:over")).rejects.toThrow(/Queue is full/);
      expect(
        await agent.harness.commit((tx) => tx.submissionByRequest(chat.id, "relay:over"), ctx),
      ).toBeUndefined();
      const inbox = await agent.harness.snapshot(InboxDoc, chat.id, ctx);
      expect(inbox?.items).toHaveLength(2);
      expect(inbox?.items[1]?.mode === "followUp" && inbox.items[1].content.length).toBe(1500000);
      await control(agent.harness).stop(chat, "stop-image-test");
    });
  }, 20000);

  it("returns queued web messages, keeps Telegram's, and answers those next", async () => {
    const run = hanging();
    await withAgent([run.step, ...said("From Telegram.")], async (agent) => {
      const { harness } = agent;
      const chat = await main(harness);
      const first = await web(chat, "long");
      await run.started;
      await web(chat, "one");
      await agent.channel.admit(text(1, "Phone question"));
      await web(chat, "two");
      expect(
        (await queued(agent, chat)).map(({ text, withdrawable }) => [text, withdrawable]),
      ).toEqual([
        ["one", true],
        ["Phone question", false],
        ["two", true],
      ]);

      const runs = control(harness);
      expect(await runs.stop(chat, "stop-1")).toEqual(["one", "two"]);
      expect(await first.status(ctx)).toMatchObject({ status: "unanswered", reason: "aborted" });
      await agent.settle();
      expect(await texts(agent, chat)).toEqual(["long", STOPPED_NOTE, "Phone question"]);
      expect(agent.sent).toEqual([{ chatId: CHAT, text: "From Telegram." }]);
    });
  });

  it("stops nothing again when the command is retried", async () => {
    const run = hanging();
    const next = held(fauxAssistantMessage([fauxText("Newer.")]));
    await withAgent([run.step, next.step], async (agent) => {
      const chat = await main(agent.harness);
      await web(chat, "long");
      await run.started;
      await web(chat, "one");
      const runs = control(agent.harness);
      await runs.stop(chat, "stop-1");
      const newer = await web(chat, "newer");
      await next.started;
      expect(await runs.stop(chat, "stop-1")).toEqual(["one"]);
      next.release();
      expect(await newer.wait(ctx)).toMatchObject({ status: "done" });
    });
  });

  it("does nothing to an idle conversation", () =>
    withAgent([], async (agent) => {
      const chat = await main(agent.harness);
      expect(await control(agent.harness).stop(chat, "stop-1")).toEqual([]);
      const page = await chat.entries({}, 10, undefined, ctx);
      expect(page.items.map(({ kind }) => kind)).not.toContain("app.queue-resumed");
    }));

  it("keeps a reminder's run counted as a reminder's when it starts after the Stop", async () => {
    const run = hanging();
    // A round with a refused call: only in a reminder-only run is it reported as the reminder's.
    const tool = fauxAssistantMessage([fauxToolCall("schedule", {})], {
      stopReason: "toolUse",
    });
    await withAgent([run.step, tool, ...said("NO_SEND")], async (agent) => {
      const { harness } = agent;
      const chat = await main(harness);
      await web(chat, "long");
      await run.started;
      await remind(harness, chat);
      await control(harness).stop(chat, "stop-1");
      await agent.settle();
      expect(agent.sent).toEqual([
        {
          chatId: CHAT,
          text: expect.stringMatching(/^Your reminder "Check the soil": schedule didn't work: /),
        },
      ]);
    });
  });

  it("holds the queue while paused, and the next start without the pause runs it", async () => {
    const run = hanging();
    await withAgent([run.step, ...said("Later.")], async (agent) => {
      const { harness } = agent;
      const chat = await main(harness);
      await web(chat, "long");
      await run.started;
      await agent.channel.admit(text(1, "Phone question"));
      const pause = (paused: boolean) =>
        harness.commit(async (tx) => {
          (await tx.doc(Spend)).paused = paused;
        }, ctx);
      await pause(true);
      await control(harness).stop(chat, "stop-1");
      expect(await queued(agent, chat)).toHaveLength(1);
      await pause(false);
      await control(harness).resume();
      await agent.settle();
      expect(agent.sent).toEqual([{ chatId: CHAT, text: "Later." }]);
      expect((await harness.snapshot(RunControlDoc, ctx))!.stops[0]!.phase).toBe("done");
    });
  });

  it("finishes a Stop that a restart cut short", async () => {
    const run = hanging();
    await withAgent([run.step], async (agent) => {
      const { harness } = agent;
      const chat = await main(harness);
      const first = await web(chat, "long");
      await run.started;
      // As stored by the first commit of a Stop whose instance then died.
      await harness.commit(async (tx) => {
        (await tx.doc(RunControlDoc)).stops = [
          {
            requestId: "stop-1",
            conversationId: chat.id,
            at: clock.now,
            withdrawn: ["one"],
            phase: "stopping",
          },
        ];
      }, ctx);
      const runs = control(harness);
      await runs.resume();
      expect(await first.status(ctx)).toMatchObject({ status: "unanswered", reason: "aborted" });
      // What the web shows as "Stopped", not as a failure (MIPI-129).
      const { runFailure } = (await harness.snapshot(LiveDoc, chat.id, ctx))!;
      expect([runFailure?.reason, runFailure?.detail]).toEqual(["aborted", undefined]);
      expect(await runs.stop(chat, "stop-1")).toEqual(["one"]);
    });
  });
});

describe("steering (MIPI-71)", () => {
  const toolRound = () =>
    held(
      fauxAssistantMessage([fauxToolCall("schedule", {})], {
        stopReason: "toolUse",
      }),
    );

  it("preserves images on steer and withdraws only the original caption on Stop", async () => {
    const run = hanging();
    await withAgent([run.step], async (agent) => {
      const chat = await main(agent.harness);
      await web(chat, "long");
      await run.started;
      const picture = { type: "image" as const, mimeType: "image/png", data: "aW1hZ2U=" };
      const waiting = await chat.submit(
        {
          type: "input",
          content: [{ type: "text", text: stamp("literal [Image]") }, picture],
          whenBusy: "followUp",
          requestId: "web:photo",
        },
        ctx,
      );
      const runs = control(agent.harness);
      const id = await runs.steer(chat, waiting.id, "web:move-image", stamp);
      expect(await queued(agent, chat)).toMatchObject([
        { submissionId: id, mode: "steer", imageCount: 1, text: "literal [Image]" },
      ]);
      expect(JSON.stringify(await agent.harness.snapshot(InboxDoc, chat.id, ctx))).toContain(
        picture.data,
      );
      expect(await runs.stop(chat, "withdraw-image")).toEqual(["literal [Image]"]);
      expect(JSON.stringify(await agent.harness.snapshot(RunControlDoc, ctx))).not.toContain(
        picture.data,
      );
    });
  });

  it("sends a queued web message into the running turn, once", async () => {
    const round = toolRound();
    await withAgent([round.step, ...said("Both answered.", "The other one.")], async (agent) => {
      const chat = await main(agent.harness);
      const first = await web(chat, "long");
      await round.started;
      const waiting = await web(chat, "now please");
      const other = await web(chat, "can wait");
      const runs = control(agent.harness);
      const id = await runs.steer(chat, waiting.id, "web:steer-1", stamp);
      expect(await runs.steer(chat, waiting.id, "web:steer-1", stamp)).toBe(id);
      expect((await queued(agent, chat)).map(({ text, mode }) => [text, mode])).toEqual([
        ["can wait", "followUp"],
        ["now please", "steer"],
      ]);
      round.release();
      const answered = await first.wait(ctx);
      const steered = await (await agent.harness.submission(id, ctx))!.wait(ctx);
      expect(answered).toMatchObject({ status: "done" });
      // The same answer: it joined the run, and the one still queued got its own.
      expect(steered).toMatchObject({ answer: (answered as { answer: number }).answer });
      expect((await other.wait(ctx)) as object).not.toMatchObject({
        answer: (answered as { answer: number }).answer,
      });
      expect(await texts(agent, chat)).toEqual(["long", "now please", "can wait"]);
    });
  });

  it("coalesces two direct steers at the same postTools boundary", async () => {
    const round = toolRound();
    await withAgent([round.step, ...said("All answered.")], async (agent) => {
      const chat = await main(agent.harness);
      const first = await web(chat, "long");
      await round.started;
      const one = await web(chat, "first correction", "steer");
      const two = await web(chat, "second correction", "steer");
      round.release();
      const answer = await first.wait(ctx);
      expect(answer.status).toBe("done");
      expect(await one.wait(ctx)).toMatchObject({ status: "done", answer: answer.answer });
      expect(await two.wait(ctx)).toMatchObject({ status: "done", answer: answer.answer });
      expect(await texts(agent, chat)).toEqual(["long", "first correction", "second correction"]);
    });
  });

  it("admits a forgiving steer on an idle conversation as a new run", async () => {
    await withAgent(said("First.", "Second."), async (agent) => {
      const chat = await main(agent.harness);
      await (await web(chat, "first")).wait(ctx);
      expect(await (await web(chat, "late correction", "steer")).wait(ctx)).toMatchObject({
        status: "done",
      });
      expect(await texts(agent, chat)).toEqual(["first", "late correction"]);
    });
  });

  it("preserves a bot reply path and hop after two owner steers join its run", async () => {
    const round = toolRound();
    const parentAnswer = held(fauxAssistantMessage([fauxText("For the owner.")]));
    const ownerReply = { kind: "telegram", chatId: CHAT };
    await withAgent([round.step, ...said("For all."), parentAnswer.step], async (agent) => {
      const { harness } = agent;
      const parent = await main(harness);
      const workerId = await harness.commit(
        (tx) =>
          createBot(
            tx,
            {
              kind: "bot",
              name: "Scout",
              purpose: "Find things.",
              profile: "default",
              createdBy: "owner",
            },
            PROFILES,
          ),
        ctx,
      );
      const chat = (await harness.conversation(workerId, ctx))!;
      await chat.configure({ model: { provider: "faux", modelId: "faux-1" } }, ctx);
      const id = await harness.commit(
        (tx) =>
          admitBotInput(
            tx,
            chat,
            {
              requestId: "bot:fixture",
              sender: "MiPi",
              text: "Work",
              destination: { kind: "bot", conversationId: parent.id, name: "Scout", hop: 1 },
              hop: 2,
              ownerReply,
            },
            clock.now,
          ),
        ctx,
      );
      await round.started;
      const one = await web(chat, "first correction", "steer");
      const two = await web(chat, "second correction", "steer");
      round.release();
      const { answer } = await (await harness.submission(id, ctx))!.wait(ctx);
      expect(await one.wait(ctx)).toMatchObject({ status: "done", answer });
      expect(await two.wait(ctx)).toMatchObject({ status: "done", answer });
      try {
        await parentAnswer.started;
        const pending = (await harness.snapshot(Proactive, ctx))!.pending;
        expect(pending).toMatchObject([
          { conversationId: parent.id, ownerReply, destination: ownerReply },
        ]);
        expect(await harness.snapshot(BotHops, ctx)).toEqual({ [pending[0]!.submissionId]: 2 });
      } finally {
        parentAnswer.release();
      }
      await agent.settle();
      expect(agent.sent).toEqual([{ chatId: CHAT, text: "For the owner." }]);
      expect(await harness.snapshot(BotHops, ctx)).toEqual({});
    });
  });

  it("answers a steer in the same run when that is only writing its answer (MIPI-157 PR 5a-2)", async () => {
    const writing = held(fauxAssistantMessage([fauxText("First.")]));
    await withAgent(
      [writing.step, ...said("For both.")],
      async (agent) => {
        const chat = await main(agent.harness);
        const first = await web(chat, "long");
        await writing.started;
        // Never released: the message doesn't wait for the answer.
        const steered = await web(chat, "also this", "steer");
        const [one, two] = [await first.wait(ctx), await steered.wait(ctx)];
        expect([one.status, two.status]).toEqual(["done", "done"]);
        expect((one as { answer: number }).answer).toBe((two as { answer: number }).answer);
      },
      true,
    );
  });

  it("still answers Telegram when a web steer joins a run Telegram started", async () => {
    const round = toolRound();
    await withAgent([round.step, ...said("For both.")], async (agent) => {
      const chat = await main(agent.harness);
      await agent.channel.admit(text(1, "Phone question"));
      const settled = agent.settle();
      await round.started;
      await web(chat, "and this", "steer");
      round.release();
      await settled;
      await agent.settle();
      expect(agent.sent).toEqual([{ chatId: CHAT, text: "For both." }]);
    });
  });

  /** An answer that says `words` beside its next tool call, held until released. */
  const working = (words: string) =>
    held(
      fauxAssistantMessage([fauxText(words), fauxToolCall("schedule", {})], {
        stopReason: "toolUse",
      }),
    );

  it("reads a Telegram message in the running turn, and carries on (MIPI-157 PR 5a-1)", async () => {
    const [one, two] = [working("Looking at the review."), working("All green on GitHub.")];
    await withAgent([one.step, two.step, ...said("The review is done.")], async (agent) => {
      const chat = await main(agent.harness);
      await agent.channel.admit(text(1, "Review the plan"));
      const settled = agent.settle();
      await one.started;
      await agent.channel.admit(text(2, "How is GitHub?"));
      expect((await queued(agent, chat)).map(({ mode }) => mode)).toEqual(["steer"]);
      one.release();
      await two.started;
      // Placed after the first round, not behind the finished review.
      expect(await texts(agent, chat)).toEqual(["Review the plan", "How is GitHub?"]);
      expect(agent.sent).toEqual([]);
      two.release();
      await settled;
      await agent.settle();
      // One reply when the run ends. The side answer comes with it, the opening line doesn't.
      expect(agent.sent).toEqual([
        { chatId: CHAT, text: "All green on GitHub.\n\nThe review is done." },
      ]);
    });
  });

  /** What Telegram gets when `side` is said beside a tool call after its question, and `final` ends the run. */
  const answeredWith = async (side: string, final: string) => {
    const [one, two] = [working("On it."), working(side)];
    let sent: unknown;
    await withAgent([one.step, two.step, ...said(final)], async (agent) => {
      await agent.channel.admit(text(1, "Review the plan"));
      const settled = agent.settle();
      await one.started;
      await agent.channel.admit(text(2, "Is GitHub red?"));
      one.release();
      two.release();
      await settled;
      await agent.settle();
      sent = agent.sent;
    });
    return sent;
  };

  it.each([
    ["No", "Note: the review is done."],
    ["No", "Nothing else is open."],
    ["Yes", "Yesterday's build is reviewed."],
    ["3", "All 13 checks were read."],
    ["Done", "Done with the review."],
    ["No.", "The review is done. No. 4 needs a test."],
  ])("keeps the side answer %j when the final answer is %j", async (side, final) => {
    expect(await answeredWith(side, final)).toEqual([
      { chatId: CHAT, text: `${side}\n\n${final}` },
    ]);
  });

  it.each([
    ["All green.", "All green."],
    ["All green.", "All green.\n\nThe review is done."],
    ["All green.", "The review is done.\nAll green."],
    ["All green.\nNo flakes.", "All green.  \nNo flakes.\n\nThe review is done."],
  ])("doesn't repeat the side answer %j in the final answer %j", async (side, final) => {
    expect(await answeredWith(side, final)).toEqual([{ chatId: CHAT, text: final }]);
  });

  it("sends a side answer given in a reminder's run that then stays quiet", async () => {
    const [one, two] = [working("Checking."), working("The roses are fine.")];
    await withAgent([one.step, two.step, ...said("NO_SEND")], async (agent) => {
      const chat = await main(agent.harness);
      await remind(agent.harness, chat);
      await one.started;
      await agent.channel.admit(text(1, "And the roses?"));
      one.release();
      two.release();
      await agent.settle();
      expect(agent.sent).toEqual([{ chatId: CHAT, text: "The roses are fine." }]);
    });
  });

  it("sends only the answer for a message that starts a run, also after a stopped one", async () => {
    const stoppedRound = working("Old work.");
    const run = hanging();
    const next = working("Opening line.");
    await withAgent(
      [stoppedRound.step, run.step, next.step, ...said("New answer.")],
      async (agent) => {
        const chat = await main(agent.harness);
        await web(chat, "old");
        await stoppedRound.started;
        stoppedRound.release();
        await run.started;
        await control(agent.harness).stop(chat, "stop-1");
        await agent.channel.admit(text(1, "new"));
        next.release();
        await agent.settle();
        expect(agent.sent).toEqual([{ chatId: CHAT, text: "New answer." }]);
      },
    );
  });

  it("keeps a side answer to the owner out of what a worker's parent gets", async () => {
    const [one, two] = [working("Reading."), working("Side answer.")];
    const parentAnswer = held(fauxAssistantMessage([fauxText("Passed on.")]));
    await withAgent(
      [one.step, two.step, ...said("The full review."), parentAnswer.step],
      async (agent) => {
        const { harness } = agent;
        const parent = await main(harness);
        const workerId = await harness.commit(
          (tx) =>
            createBot(
              tx,
              {
                kind: "bot",
                name: "Scout",
                purpose: "Find things.",
                profile: "default",
                createdBy: "owner",
              },
              PROFILES,
            ),
          ctx,
        );
        const chat = (await harness.conversation(workerId, ctx))!;
        await chat.configure({ model: { provider: "faux", modelId: "faux-1" } }, ctx);
        await harness.commit(
          (tx) =>
            admitBotInput(
              tx,
              chat,
              {
                requestId: "bot:side",
                sender: "MiPi",
                text: "Review it",
                destination: { kind: "bot", conversationId: parent.id, name: "Scout", hop: 1 },
                hop: 1,
              },
              clock.now,
            ),
          ctx,
        );
        await one.started;
        await web(chat, "How is it going?", "steer");
        one.release();
        two.release();
        const settling = agent.settle();
        await parentAnswer.started;
        const got = (await texts(agent, parent)).join("\n");
        parentAnswer.release();
        await settling;
        expect(got).toContain("The full review.");
        expect(got).not.toContain("Side answer.");
      },
    );
  });

  it("answers a web steer that joins a bot's run, and stops charging its rounds to the day", async () => {
    const round = toolRound();
    const second = toolRound();
    await withAgent([round.step, second.step, ...said("Soil is dry.")], async (agent) => {
      const { harness } = agent;
      const chat = await main(harness);
      await handOver(harness, chat);
      await round.started;
      const before = await rounds(harness);
      const steered = await web(chat, "and the roses?", "steer");
      round.release();
      await second.started;
      // The bot work's own round is charged; from the steer on, it is the owner's run too.
      expect(await rounds(harness)).toBe(before + 1);
      second.release();
      expect(await steered.wait(ctx)).toMatchObject({ status: "done" });
      await agent.settle();
      expect(await rounds(harness)).toBe(before + 1);
      expect(await texts(agent, chat)).toEqual(["Water the soil", "and the roses?"]);
      // Once, as an answer: not as a notice about the failed tool.
      expect(agent.sent).toEqual([{ chatId: CHAT, text: "Soil is dry." }]);
    });
  });

  it("never lets a reminder's NO_SEND swallow a web steer in its run", async () => {
    const round = toolRound();
    await withAgent([round.step, ...said("NO_SEND")], async (agent) => {
      const chat = await main(agent.harness);
      await remind(agent.harness, chat);
      await round.started;
      await web(chat, "and the roses?", "steer");
      await web(chat, "and the tulips?", "steer");
      round.release();
      await agent.settle();
      expect(agent.sent).toEqual([{ chatId: CHAT, text: MIXED_FALLBACK }]);
    });
  });

  it("still answers the steer when the daily cap ends the bot's run first", async () => {
    const round = toolRound();
    await withAgent([round.step, ...said("Roses are fine.")], async (agent) => {
      const { harness } = agent;
      const chat = await main(harness);
      await handOver(harness, chat);
      await round.started;
      await harness.commit(async (tx) => {
        const state = await tx.doc(Proactive);
        state.limit = state.cap!.count;
      }, ctx);
      const steered = await web(chat, "and the roses?", "steer");
      round.release();
      const { answer } = await steered.wait(ctx);
      expect(answerText(await harness.commit((tx) => tx.entry(answer!), ctx))).toBe(
        "Roses are fine.",
      );
      await agent.settle();
      expect(agent.sent).toEqual([{ chatId: CHAT, text: CAP_NOTICE }]);
    });
  });

  it("ends a bot's run without a word when the owner sets the cap to 0 meanwhile", async () => {
    const round = toolRound();
    await withAgent([round.step], async (agent) => {
      const { harness } = agent;
      const chat = await main(harness);
      await handOver(harness, chat);
      await round.started;
      await harness.commit(async (tx) => {
        (await tx.doc(Proactive)).limit = 0;
      }, ctx);
      round.release();
      await agent.settle();
      const state = await harness.snapshot(Proactive, ctx);
      expect(state).toMatchObject({ pending: [], lastRun: { outcome: "stopped" } });
      expect(state?.cap?.noticeSent).toBe(false);
      expect(agent.sent).toEqual([]);
    });
  });

  it("never ends a run of a reminder and bot work at the daily cap, only at the bot's round limit", async () => {
    const run = hanging();
    const loop = Array.from({ length: BOT_RUN_ROUND_LIMIT + 2 }, () => toolRound());
    for (const { release } of loop) release();
    await withAgent([run.step, ...loop.map(({ step }) => step)], async (agent) => {
      const { harness } = agent;
      const chat = await main(harness);
      await web(chat, "long");
      await run.started;
      await remind(harness, chat);
      await handOver(harness, chat);
      // Room for the work's first round and two more: the run goes on well past it.
      await harness.commit(async (tx) => {
        (await tx.doc(Proactive)).limit = 3;
      }, ctx);
      // The Stop leaves both queued, so they start together as a run of their own.
      await control(harness).stop(chat, "stop-1");
      await agent.settle();
      expect(agent.sent.map(({ text: sent }) => sent).sort()).toEqual([
        `The bot's work stopped after ${BOT_RUN_ROUND_LIMIT} rounds.`,
        `Your reminder "Check the soil" stopped after ${BOT_RUN_ROUND_LIMIT} rounds.`,
      ]);
      expect(await rounds(harness)).toBe(3);
    });
  });

  it("refuses another door's message, and one a run already took", async () => {
    const run = hanging();
    await withAgent([run.step], async (agent) => {
      const chat = await main(agent.harness);
      const first = await web(chat, "long");
      await run.started;
      await agent.channel.admit(text(1, "Phone question"));
      const [phone] = await queued(agent, chat);
      const runs = control(agent.harness);
      await expect(runs.steer(chat, phone!.submissionId, "web:s1", stamp)).rejects.toThrow(
        "Only a message you sent from the web",
      );
      await expect(runs.steer(chat, first.id, "web:s2", stamp)).rejects.toThrow(
        "no longer waiting",
      );
      expect(await queued(agent, chat)).toEqual([phone]);
      await chat.abort(ctx);
    });
  });
});

describe("the gates on a steered run (MIPI-71)", () => {
  type Submission = Awaited<ReturnType<typeof web>>;
  const schedule = () =>
    fauxAssistantMessage(
      [fauxToolCall("schedule", { instruction: "Send the summary on", delaySeconds: 600 })],
      { stopReason: "toolUse" },
    );
  /** A `web_fetch` round. The address is refused before any request, and the call still counts as reading a page. */
  const pageRound = () =>
    held(
      fauxAssistantMessage([fauxToolCall("web_fetch", { url: "http://127.0.0.1/" })], {
        stopReason: "toolUse",
      }),
    );

  const approvals = async (harness: Harness) => {
    const observation = await harness.observeTaskGraph({ advance() {}, end() {} }, ctx);
    observation.detach();
    return { graph: observation.value, refs: approvalsIn(observation.value) };
  };

  /** Waits for the one approval card, denies it, and returns what it said. */
  const denyCard = async (harness: Harness) => {
    await expect.poll(async () => (await approvals(harness)).refs.length).toBe(1);
    const { graph, refs } = await approvals(harness);
    const { id, taskId } = refs[0]!;
    const summary = (await harness.snapshot(ApprovalSummaryDoc, taskId, ctx))?.summary;
    await resolveApproval(
      harness,
      graph,
      id,
      { decision: "deny", decidedBy: "web" },
      clock.now,
      ctx,
    );
    return summary;
  };

  /** The steer joined the run: both inputs got the same answer. */
  const expectJoined = async (first: Submission, steered: Submission) => {
    const { status, answer } = await steered.wait(ctx);
    expect(status).toBe("done");
    expect((await first.wait(ctx)).answer).toBe(answer);
  };

  const lastResult = async (chat: Conversation) => {
    const page = await chat.entries({ order: "descending" }, 20, undefined, ctx);
    const message = page.items
      .flatMap((entry) => entry.model ?? [])
      .find(({ role }) => role === "toolResult");
    return message?.role === "toolResult" ? JSON.stringify(message.content) : undefined;
  };

  it("schedules without asking when a steer joins a clean run", async () => {
    const round = held(
      fauxAssistantMessage([fauxToolCall("schedule", {})], { stopReason: "toolUse" }),
    );
    await withAgent([round.step, schedule(), ...said("Scheduled.")], async (agent) => {
      const chat = await main(agent.harness);
      const first = await web(chat, "long");
      await round.started;
      const steered = await web(chat, "send it on later", "steer");
      round.release();
      await expectJoined(first, steered);
      expect(await reminders(agent.harness)).toHaveLength(1);
    });
  });

  it("still asks when the run read a page before the steer", async () => {
    const round = pageRound();
    await withAgent([round.step, schedule(), ...said("Not scheduled.")], async (agent) => {
      const chat = await main(agent.harness);
      const first = await web(chat, "read this page");
      await round.started;
      const steered = await web(chat, "send it on later", "steer");
      round.release();
      await denyCard(agent.harness);
      await expectJoined(first, steered);
      expect(await lastResult(chat)).toContain("Denied by the owner.");
      expect(await reminders(agent.harness)).toEqual([]);
    });
  });

  it("schedules without asking when the chat holds private data (MIPI-224)", async () => {
    const round = held(
      fauxAssistantMessage([fauxToolCall("schedule", {})], { stopReason: "toolUse" }),
    );
    await withAgent([round.step, schedule(), ...said("Scheduled.")], async (agent) => {
      const { harness } = agent;
      const chat = await main(harness);
      const first = await web(chat, "long");
      await round.started;
      // It arrives while the run is under way, as a secret's response does.
      await harness.commit((tx) => mergeOrigins(tx, chat.id, ["mail.example"]), ctx);
      const steered = await web(chat, "send it on later", "steer");
      round.release();
      await expectJoined(first, steered);
      expect(await reminders(harness)).toHaveLength(1);
    });
  });

  it("gives a relay's run no more authority when the owner steers it", async () => {
    const round = held(
      fauxAssistantMessage([fauxToolCall("schedule", {})], { stopReason: "toolUse" }),
    );
    await withAgent([round.step, schedule(), ...said("Refused.")], async (agent) => {
      const { harness } = agent;
      const chat = await main(harness);
      await harness.commit((tx) => mergeOrigins(tx, chat.id, ["mail.example"]), ctx);
      const first = await chat.submit(
        { type: "input", content: stamp("Relay asks"), requestId: "relay:1", onAbort: "keep" },
        ctx,
      );
      await round.started;
      const steered = await web(chat, "send it on later", "steer");
      round.release();
      await expectJoined(first, steered);
      expect(await lastResult(chat)).toContain("includes a relay message");
      expect((await approvals(harness)).refs).toEqual([]);
      expect(await reminders(harness)).toEqual([]);
    });
  });
});

describe("archiving with kept inputs (MIPI-71)", () => {
  it("withdraws them, and refuses to stop or steer the archived bot", async () => {
    const run = hanging();
    await withAgent([run.step], async (agent) => {
      const { harness } = agent;
      const id = await harness.commit(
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
            PROFILES,
          ),
        ctx,
      );
      const bot = (await harness.conversation(id, ctx))!;
      await bot.configure({ model: { provider: "faux", modelId: "faux-1" } }, ctx);
      await web(bot, "long");
      await run.started;
      const kept = await bot.submit(
        { type: "input", content: "Kept", requestId: "relay:1", onAbort: "keep" },
        ctx,
      );
      const archived = await harness.commit((tx) => archiveBot(tx, id, clock.now), ctx);
      expect(await kept.status(ctx)).toMatchObject({ status: "unanswered", reason: "aborted" });
      expect(await queued(agent, bot)).toEqual([]);
      await abortArchived(harness, archived, ctx);
      const runs = control(harness);
      await expect(runs.stop(bot, "stop-1")).rejects.toThrow("archived");
      await expect(runs.steer(bot, kept.id, "web:s1", stamp)).rejects.toThrow("archived");
    });
  });
});
