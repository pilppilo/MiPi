/**
 * Worker Stop and Redirect (MIPI-157 PR 3) on MiPi's real harness options, a faux model and Durable Object SQLite: what
 * a parent's Stop cancels and what it leaves queued, that a Redirect never loses its replacement or delivers the answer
 * it replaced, and that both finish once across a restart.
 */
import { REPLY_ONLY } from "../src/agent/bot-tools.ts";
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
  InboxDoc,
  LiveDoc,
  MemoryStorage,
  type SubmissionId,
} from "@earendil-works/pi-durable";
import { describe, expect, it, vi } from "vitest";
import { messageOrigin, sentTo } from "../src/lib/message-origin.ts";
import { AnswerSettlement } from "../src/agent/answers.ts";
import { BOT_REPLY_KIND } from "../src/agent/bot-hops.ts";
import {
  activeAssignmentIds,
  activeAssignmentsFrom,
  admitBotInput,
  BotReplies,
  deliverBotReplies,
} from "../src/agent/bot-messages.ts";
import { createBot, createCobot, ensureBots, liveBots, liveCobots } from "../src/agent/bots.ts";
import { composeMipi } from "../src/agent/composition.ts";
import { archiveBot } from "../src/agent/archive.ts";
import { approvalsIn, describeApproval, resolveApproval } from "../src/agent/approvals.ts";
import { Bots } from "../src/agent/conversations.ts";
import { settleWithdrawn, takeQueuedInputs } from "../src/agent/pi/durable.ts";
import { mergeOriginEntries, readOriginEntries } from "../src/agent/egress-lock.ts";
import { Halts } from "../src/agent/halts.ts";
import { Spend } from "../src/agent/spend.ts";
import { markInputUntrusted, UntrustedMark } from "../src/agent/untrusted.ts";
import { Origins } from "../src/agent/origin.ts";
import { Proactive, reconcileAnswers } from "../src/agent/proactive.ts";
import { KeyedSerialQueue } from "../src/lib/serial.ts";
import { RunControl, RunControlDoc } from "../src/agent/run-control.ts";
import { SeenAddresses } from "../src/agent/seen-addresses.ts";
import {
  beginOwnerStop,
  beginWorkerControl,
  finishWorkerControl,
  openAssignments,
  replacementOf,
  replacementSkip,
  workerTargetRefusal,
  type WorkerControlRequest,
  WorkerControlDoc,
} from "../src/agent/worker-control.ts";
import { WorkerEpochs } from "../src/agent/worker-epochs.ts";
import { readWorkers, WorkerWatch } from "../src/agent/worker-status.ts";
import { stampInput } from "../src/agent/stamp.ts";
import { STOPPED_NOTE } from "../src/agent/stop-notes.ts";
import { webDoor } from "../src/doors/web/index.ts";
import {
  QUEUE_RESUMED_KIND,
  queuedInputs,
  WORK_CANCELLED_KIND,
  type WorkerSummary,
} from "../src/protocol.ts";

const tool = (name: string, args: Record<string, string | boolean> = {}) =>
  fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
const say = (text: string) => fauxAssistantMessage([fauxText(text)]);

// Keep the same persisted tables when the first Harness closes and a new one opens.
class ReopenableMemoryStorage extends MemoryStorage {
  override async close() {}
}

/** Waits until the run is aborted (or the harness closes): a worker busy on an assignment. */
const untilAborted = (signal: AbortSignal | undefined) =>
  new Promise<never>((_resolve, reject) => {
    const abort = () => reject(new DOMException("Request interrupted", "AbortError"));
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
  });

async function open(answer: FauxResponseStep, storage = new MemoryStorage()) {
  const faux = fauxProvider();
  faux.setResponses(Array.from({ length: 200 }, () => answer));
  const models = createModels();
  models.setProvider(faux.provider);
  const composition = composeMipi({ models, model: { provider: "faux", modelId: "faux-1" } });
  const harness = await Harness.open(storage, composition.options, ctx);
  await ensureBots(harness, composition.profiles, Date.now());
  const mainId = (await harness.snapshot(Bots, ctx))!.mainId as ConversationId;
  const main = (await harness.conversation(mainId, ctx))!;
  return { ...composition, harness, main, storage };
}

/** One agent's run queue: what its tools and `RunControl` share. */
const queue = new KeyedSerialQueue<number>();

const control = (harness: Harness) =>
  new RunControl({
    harness,
    queue,
    origins: new Origins(webDoor.origins ?? []),
    arm: async () => {},
  });

async function send(conversation: Conversation, requestId: string, content: string) {
  const submission = await conversation.submit({ type: "input", requestId, content }, ctx);
  expect((await submission.wait(ctx)).status).toBe("done");
}

/** The text of a user message as the faux model sees it. */
const lastText = (messages: readonly { content: unknown }[]) =>
  JSON.stringify(messages.at(-1)?.content);

const settled = async (harness: Harness, id: number) =>
  (await harness.submission(id as SubmissionId, ctx))!.wait(ctx);

async function eventually(check: () => Promise<boolean>, what: string) {
  for (let attempt = 0; attempt < 400; attempt++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

const workerPending = async (harness: Harness, workerId: number) =>
  (await harness.snapshot(Proactive, ctx))!.pending.filter(
    (input) => input.conversationId === workerId,
  );

/** Who each tool call of a chat says its message went to, in order (MIPI-253). */
const sentIn = async (harness: Harness, chat: Conversation) => {
  const { items } = await (await harness.conversation(chat.id, ctx))!.entries(
    { order: "ascending" },
    200,
    undefined,
    ctx,
  );
  return items.flatMap(({ model }) => {
    const message = model?.[0];
    return message?.role === "toolResult" ? [sentTo(message.details)] : [];
  });
};

describe("what a bot sent, as its own chat learns it (MIPI-253)", () => {
  it("marks a steer and a cobot's first task, and nothing held, stale or failed", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const seen: string[] = [];
    let assignment = "";
    const { harness, main } = await open(async ({ messages }) => {
      const text = lastText(messages);
      seen.push(text);
      if (text.includes("[bot:MiPi")) {
        started.resolve();
        await release.promise;
        return say("Done.");
      }
      if (messages.at(-1)?.role === "toolResult") return say("Acknowledged.");
      const made = { purpose: "Dig", profile: "empty" };
      const steer = { name: "digger", text: "Deeper", mode: "steer" };
      switch (JSON.parse(text)) {
        case "make":
          return tool("create_cobot", { name: "Digger", ...made, task: "Dig here" });
        case "steer":
          return tool("message_cobot", { ...steer, expectedAssignmentId: assignment });
        case "stale":
          return tool("message_cobot", { ...steer, expectedAssignmentId: "gone" });
        case "nobody":
          return tool("message_cobot", { name: "Nobody", text: "Hello" });
        case "no task":
          return tool("create_cobot", { name: "Idler", ...made });
        case "held":
          return tool("message_cobot", { name: "Digger", text: "Later" });
        case "held task":
          return tool("create_cobot", { name: "Waiter", ...made, task: "Wait" });
        default:
          return say("?");
      }
    });
    try {
      await send(main, "web:make", "make");
      await started.promise;
      assignment = (await harness.snapshot(Proactive, ctx))!.pending.find(
        ({ assignmentId }) => assignmentId !== undefined,
      )!.assignmentId!;
      for (const content of ["steer", "stale", "nobody", "no task"]) {
        await send(main, `web:${content.replace(" ", "-")}`, content);
      }
      await harness.commit(async (tx) => {
        (await tx.doc(Proactive)).limit = 0;
      }, ctx);
      for (const content of ["held", "held task"]) {
        await send(main, `web:${content.replace(" ", "-")}`, content);
      }
      // By its real name, however the bot wrote it.
      const digger = { name: "Digger", conversationId: expect.any(Number) };
      expect(await sentIn(harness, main)).toEqual([
        digger,
        digger,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
      ]);
      // For the chat alone: the model never reads it.
      expect(seen.join()).not.toContain("sentTo");
    } finally {
      release.resolve();
      await harness.close(ctx);
    }
  });

  it.each([
    ["paused", "The new work starts once bot work resumes."],
    ["archived", "but the new work didn't start: Scout was archived first."],
  ] as const)(
    "doesn't mark a Redirect whose new work didn't go in: %s meanwhile",
    async (why, says) => {
      const started = Promise.withResolvers<void>();
      let assignment = "";
      let meanwhile = async () => {};
      const { harness, main, profiles } = await open(async ({ messages }, options) => {
        const text = lastText(messages);
        if (text.includes("[bot:MiPi")) {
          started.resolve();
          // As the Redirect stops this work, before the new work goes in.
          return untilAborted(options?.signal).catch(async (error: unknown) => {
            await meanwhile();
            throw error;
          });
        }
        if (messages.at(-1)?.role === "toolResult") return say("Acknowledged.");
        return text === '"start"'
          ? tool("message_bot", { name: "Scout", text: "Old work" })
          : tool("message_bot", {
              name: "Scout",
              text: "New work",
              mode: "redirect",
              expectedAssignmentId: assignment,
            });
      });
      try {
        const id = await harness.commit(
          (tx) =>
            createBot(
              tx,
              {
                kind: "bot",
                name: "Scout",
                purpose: "Notes",
                profile: "empty",
                createdBy: "owner",
              },
              profiles,
            ),
          ctx,
        );
        meanwhile = () =>
          harness.commit(async (tx) => {
            if (why === "paused") (await tx.doc(Spend)).paused = true;
            else await archiveBot(tx, id, Date.now());
          }, ctx);
        await send(main, "web:start", "start");
        await started.promise;
        assignment = (await workerPending(harness, id))[0]!.assignmentId!;
        const submission = await main.submit(
          { type: "input", requestId: "web:redirect", content: "redirect" },
          ctx,
        );
        await submission.wait(ctx);
        await eventually(async () => (await sentIn(harness, main)).length === 2, "the Redirect");
        expect(await sentIn(harness, main)).toEqual([
          { name: "Scout", conversationId: id },
          undefined,
        ]);
        const page = await main.entries({ order: "descending" }, 20, undefined, ctx);
        expect(JSON.stringify(page.items)).toContain(says);
      } finally {
        await harness.close(ctx);
      }
    },
  );
});

describe("worker Stop and Redirect (MIPI-157 PR 3)", () => {
  it.each(["bot", "cobot"] as const)(
    "stops a %s's work without archiving it, withdrawing only the parent's queued work",
    async (kind) => {
      const started = Promise.withResolvers<void>();
      const results: string[] = [];
      const { harness, main, profiles, connectors } = await open(async ({ messages }, options) => {
        const text = lastText(messages);
        // First: the list a Stop asks with quotes the work itself.
        if (messages.at(-1)?.role === "toolResult") {
          results.push(text);
          return say("Acknowledged.");
        }
        if (text.includes("assignment A")) {
          started.resolve();
          return untilAborted(options?.signal);
        }
        if (text.includes("assignment B")) return say("B done.");
        if (text.includes("relay task")) return say("Relay done.");
        if (text.includes("other parent task")) return say("Other done.");
        if (text.includes("assignment C")) return say("C done.");
        const message = kind === "bot" ? "message_bot" : "message_cobot";
        const stop = kind === "bot" ? "stop_bot_run" : "stop_cobot_run";
        if (text === '"start A"') return tool(message, { name: "Scout", text: "assignment A" });
        if (text === '"queue B"') return tool(message, { name: "Scout", text: "assignment B" });
        if (text === '"start C"') return tool(message, { name: "Scout", text: "assignment C" });
        if (text === '"stop stale"')
          return tool(stop, { name: "Scout", expectedAssignmentId: "finished-assignment" });
        if (text === '"stop blank"')
          return tool(stop, { name: "Scout", expectedAssignmentId: "   " });
        if (text === '"stop"') return tool(stop, { name: "Scout" });
        if (text === '"stop all"') return tool(stop, { name: "Scout", all: true });
        return say("?");
      });
      try {
        const workerId = await harness.commit(
          (tx) =>
            kind === "bot"
              ? createBot(
                  tx,
                  {
                    kind: "bot",
                    name: "Scout",
                    purpose: "Study notes",
                    profile: "empty",
                    createdBy: "owner",
                  },
                  profiles,
                )
              : createCobot(
                  tx,
                  main.id,
                  { name: "Scout", purpose: "Study notes", profile: "empty" },
                  profiles,
                ),
          ctx,
        );
        const worker = (await harness.conversation(workerId, ctx))!;
        await send(main, "web:start-a", "start A");
        await started.promise;
        await send(main, "web:queue-b", "queue B");
        const [a, b] = await workerPending(harness, workerId);
        expect(a?.assignmentId).toBeTruthy();
        expect(b?.assignmentId).toBeTruthy();
        // Queued behind A, and not MiPi's: another door's message (kept through an abort) and another sender's work.
        const relay = await worker.submit(
          {
            type: "input",
            requestId: "relay:keep",
            content: "relay task",
            whenBusy: "followUp",
            onAbort: "keep",
          },
          ctx,
        );
        const other = await harness.commit(
          (tx) =>
            admitBotInput(
              tx,
              worker,
              {
                requestId: "bot:999999:other",
                sender: "Other",
                text: "other parent task",
                hop: 1,
                destination: connectors.delivery.transcriptOf(main.id),
              },
              Date.now(),
            ),
          ctx,
        );
        // Aimed at an assignment the worker is no longer on, or at a blank one: nothing is stopped.
        for (const refused of ["stop stale", "stop blank"]) {
          await send(main, `web:${refused}`, refused);
          expect(results.at(-1)).toContain("already finished or changed");
          expect((await harness.snapshot(LiveDoc, workerId, ctx))?.run?.inputs).toContain(
            a!.submissionId,
          );
        }
        const halts = async () => (await harness.snapshot(Halts, workerId, ctx))?.count ?? 0;
        expect(await halts()).toBe(0);

        // Two assignments and none named: it stops nothing yet, and gives the parent the list to pick from.
        await send(main, "web:stop", "stop");
        expect(results.at(-1)).toContain(
          "Nothing was stopped yet: Scout has 2 assignments from you.",
        );
        expect(results.at(-1)).toContain("Ask only if you can't tell.");
        expect(results.at(-1)).toContain(`${a!.assignmentId} (running)`);
        expect(results.at(-1)).toContain(`${b!.assignmentId} (queued)`);
        expect(results.at(-1)).toContain("assignment B");
        expect(await halts()).toBe(0);
        expect((await harness.snapshot(WorkerControlDoc, ctx))?.records ?? []).toEqual([]);

        await send(main, "web:stop-all", "stop all");
        // Stopping a running worker ends what the owner allowed it for a while, as the web's Stop does.
        expect(await halts()).toBe(1);
        expect(results.at(-1)).toContain("Stopped Scout's work from you.");
        expect(results.at(-1)).toContain(a!.assignmentId);
        expect(results.at(-1)).toContain(b!.assignmentId);
        expect(results.at(-1)).toContain("Withdrew 1 queued message.");
        expect(results.at(-1)).toContain("stays available");
        expect(await settled(harness, a!.submissionId)).toMatchObject({
          status: "unanswered",
          reason: "aborted",
        });
        expect(await settled(harness, b!.submissionId)).toMatchObject({
          status: "unanswered",
          reason: "aborted",
        });
        // What wasn't MiPi's survives the Stop, and starts again on its own.
        expect((await relay.wait(ctx)).status).toBe("done");
        expect((await settled(harness, other)).status).toBe("done");
        // Live, not archived, with its epoch moved on and the control finished.
        const live =
          kind === "bot"
            ? (await harness.commit((tx) => liveBots(tx), ctx)).map(({ id }) => id)
            : (await harness.commit((tx) => liveCobots(tx, main.id), ctx)).map(({ id }) => id);
        expect(live).toContain(workerId);
        expect((await harness.snapshot(WorkerEpochs, ctx))?.epochs).toEqual({
          [`${workerId}:${main.id}`]: 1,
        });
        expect((await harness.snapshot(WorkerControlDoc, ctx))?.records).toEqual([
          expect.objectContaining({ kind: "stop", phase: "done", withdrawn: 1 }),
        ]);
        // The cancelled work goes quietly: no answer or "couldn't answer" notice is queued for MiPi.
        await harness.commit((tx) => reconcileAnswers(tx, Date.now(), connectors), ctx);
        expect((await harness.snapshot(BotReplies, ctx))?.pending ?? []).toEqual([]);
        expect(
          (await workerPending(harness, workerId)).map(({ submissionId }) => submissionId),
        ).not.toContain(a!.submissionId);
        // And it takes new work as before.
        await send(main, "web:start-c", "start C");
        const c = (await workerPending(harness, workerId)).at(-1)!;
        expect((await settled(harness, c.submissionId)).status).toBe("done");
        expect(c.assignmentEpoch).toBe(1);
      } finally {
        started.resolve();
        await harness.close(ctx);
      }
    },
  );

  it.each(["bot", "cobot"] as const)(
    "redirects a %s: cancels only the assignment named, and what was queued behind it goes on",
    async (kind) => {
      const started = Promise.withResolvers<void>();
      const results: string[] = [];
      let target = "";
      const delivered: string[] = [];
      const { harness, main, profiles, connectors } = await open(async ({ messages }, options) => {
        const text = lastText(messages);
        if (text.includes("[bot:MiPi") && text.includes("assignment A")) {
          started.resolve();
          return untilAborted(options?.signal);
        }
        if (text.includes("[bot:MiPi") && text.includes("assignment B")) return say("B done.");
        if (text.includes("[bot:MiPi") && text.includes("replacement work"))
          return say("Replacement done.");
        if (text.includes("[bot:Scout")) {
          delivered.push(text);
          return say("Scout finished.");
        }
        if (messages.at(-1)?.role === "toolResult") {
          results.push(text);
          return say("Acknowledged.");
        }
        const message = kind === "bot" ? "message_bot" : "message_cobot";
        if (text === '"start A"') return tool(message, { name: "Scout", text: "assignment A" });
        if (text === '"queue B"') return tool(message, { name: "Scout", text: "assignment B" });
        if (text === '"missing"')
          return tool(message, { name: "Scout", text: "replacement work", mode: "redirect" });
        if (text === '"stale"')
          return tool(message, {
            name: "Scout",
            text: "replacement work",
            mode: "redirect",
            expectedAssignmentId: "not-running",
          });
        if (text === '"redirect"')
          return tool(message, {
            name: "Scout",
            text: "replacement work",
            mode: "redirect",
            expectedAssignmentId: `  ${target}  `,
          });
        return say("?");
      });
      try {
        const workerId = await harness.commit(
          (tx) =>
            kind === "bot"
              ? createBot(
                  tx,
                  {
                    kind: "bot",
                    name: "Scout",
                    purpose: "Study notes",
                    profile: "empty",
                    createdBy: "owner",
                  },
                  profiles,
                )
              : createCobot(
                  tx,
                  main.id,
                  { name: "Scout", purpose: "Study notes", profile: "empty" },
                  profiles,
                ),
          ctx,
        );
        await send(main, "web:start-a", "start A");
        await started.promise;
        await send(main, "web:queue-b", "queue B");
        const [a, b] = await workerPending(harness, workerId);
        target = a!.assignmentId!;
        for (const refused of ["missing", "stale"]) {
          await send(main, `web:${refused}`, refused);
          expect(results.at(-1)).toContain("already finished or changed");
        }
        expect((await harness.snapshot(LiveDoc, workerId, ctx))?.run?.inputs).toContain(
          a!.submissionId,
        );
        expect(await workerPending(harness, workerId)).toHaveLength(2);

        await send(main, "web:redirect", "redirect");
        expect(results.at(-1)).toContain("Redirected Scout to the new work.");
        expect(results.at(-1)).toContain(REPLY_ONLY);
        expect(results.at(-1)).not.toContain("Withdrew");
        expect(results.at(-1)).toContain(`Your other work there goes on: ${b!.assignmentId}.`);
        expect(await settled(harness, a!.submissionId)).toMatchObject({ reason: "aborted" });
        // B was queued beside the replacement, so one run answers both.
        expect(await settled(harness, b!.submissionId)).toMatchObject({ status: "done" });
        const replacement = (await workerPending(harness, workerId)).at(-1)!;
        expect(replacement.assignmentId).not.toBe(target);
        expect(replacement.assignmentEpoch).toBe(1);
        expect(results.at(-1)).toContain(`Assignment ID: ${replacement.assignmentId}.`);
        expect((await settled(harness, replacement.submissionId)).status).toBe("done");
        // The cancelled work's answer never goes back to MiPi.
        const answers = new AnswerSettlement({
          harness,
          connectors,
          onWakeChange: () => {},
          report: (message, error) => {
            throw new Error(message, { cause: error });
          },
        });
        await answers.reconcile();
        await harness.waitForIdle(ctx);
        expect(delivered).toHaveLength(1);
        expect(delivered[0]).toContain("Replacement done.");
        // Each message says who sent it, the Redirect's new work and the reply too (MIPI-253).
        const sendersIn = async (id: number) => {
          const chat = (await harness.conversation(id as ConversationId, ctx))!;
          const { items } = await chat.entries({ order: "ascending" }, 100, undefined, ctx);
          return items.flatMap(({ kind: entryKind, data }) => {
            const origin = messageOrigin({ data, text: "" });
            return origin === undefined ? [] : [[entryKind, origin.type, origin.parts[0]!.from]];
          });
        };
        const work = ["pi.user", "work", { name: "MiPi", conversationId: main.id }];
        expect(await sendersIn(workerId)).toEqual([work, work, work]);
        expect(await sendersIn(main.id)).toEqual([
          ["pi.user", "reply", { name: "Scout", conversationId: workerId }],
        ]);
        // MiPi's own chat learns from each call's result which messages went out: A, B, not the two refused, the Redirect.
        const to = { name: "Scout", conversationId: workerId };
        expect(await sentIn(harness, main)).toEqual([to, to, undefined, undefined, to]);
        answers.close();
      } finally {
        started.resolve();
        await harness.close(ctx);
      }
    },
  );

  it("drops a worker's answer that finished just before a Stop, also across a restart", async () => {
    const { harness, main, profiles, connectors, options, storage } = await open(
      async ({ messages }) =>
        say(lastText(messages).includes("first") ? "First answer." : "Second answer."),
      new ReopenableMemoryStorage(),
    );
    const workerId = await harness.commit(
      (tx) =>
        createCobot(
          tx,
          main.id,
          { name: "Scout", purpose: "Study notes", profile: "empty" },
          profiles,
        ),
      ctx,
    );
    const worker = (await harness.conversation(workerId, ctx))!;
    const destination = { kind: BOT_REPLY_KIND, conversationId: main.id, name: "Scout", hop: 1 };
    const assign = (requestId: string, text: string, assignmentId: string) =>
      harness.commit(
        (tx) =>
          admitBotInput(
            tx,
            worker,
            { requestId, sender: "MiPi", text, hop: 1, destination, assignmentId },
            Date.now(),
          ),
        ctx,
      );
    let reopened: Harness | undefined;
    try {
      // The first answer is already queued for MiPi; the second has finished but isn't settled yet.
      const first = await assign(`bot:${main.id}:first`, "first", "first-assignment");
      await settled(harness, first);
      await harness.commit((tx) => reconcileAnswers(tx, Date.now(), connectors), ctx);
      expect((await harness.snapshot(BotReplies, ctx))!.pending).toEqual([
        expect.objectContaining({
          from: workerId,
          target: main.id,
          assignmentId: "first-assignment",
          assignmentEpoch: 0,
        }),
      ]);
      const second = await assign(`bot:${main.id}:second`, "second", "second-assignment");
      await settled(harness, second);

      const requestId = `bot:${main.id}:stop`;
      const begin = () =>
        harness.commit(
          (tx) =>
            beginWorkerControl(
              tx,
              {
                requestId,
                kind: "stop",
                parent: main.id,
                worker: workerId,
                expectedAssignmentId: "second-assignment",
              },
              Date.now(),
            ),
          ctx,
        );
      const began = await begin();
      // An idle worker is no miss: its answer may still be on the way, and the Stop drops it.
      expect(began).toMatchObject({ kind: "begun", record: { epoch: 1, aborts: [] } });
      // The first assignment's answer isn't the one stopped: it stays on its way, under the new epoch.
      const kept = [
        expect.objectContaining({ assignmentId: "first-assignment", assignmentEpoch: 1 }),
      ];
      expect((await harness.snapshot(BotReplies, ctx))!.pending).toEqual(kept);
      await harness.close(ctx);

      reopened = await Harness.open(storage, options, ctx);
      await reopened.resume();
      await control(reopened).resume();
      expect((await reopened.snapshot(WorkerControlDoc, ctx))!.records).toEqual([
        expect.objectContaining({ requestId, phase: "done" }),
      ]);
      // Settled after the Stop: superseded, so nothing goes back to MiPi.
      await reopened.commit((tx) => reconcileAnswers(tx, Date.now(), connectors), ctx);
      expect((await reopened.snapshot(BotReplies, ctx))!.pending).toEqual(kept);
      expect(await workerPending(reopened, workerId)).toEqual([]);
      // A reply queued before the Stop by a build that raced it is dropped at delivery, never admitted.
      await reopened.commit(async (tx) => {
        (await tx.doc(BotReplies)).pending = [
          {
            id: "late",
            target: main.id,
            name: "Scout",
            text: "Late answer.",
            hop: 1,
            from: workerId,
            assignmentId: "second-assignment",
            assignmentEpoch: 0,
          },
        ];
      }, ctx);
      const pending = (await reopened.snapshot(BotReplies, ctx))!.pending;
      expect(
        await deliverBotReplies(reopened, pending, connectors.delivery, Date.now()),
      ).toBeUndefined();
      expect((await reopened.snapshot(BotReplies, ctx))!.pending).toEqual([]);
      expect(
        await reopened.commit((tx) => tx.submissionByRequest(main.id, "bot:reply:late"), ctx),
      ).toBeUndefined();
    } finally {
      await (reopened ?? harness).close(ctx);
    }
  });

  it.each(["stopping", "admitting"] as const)(
    "finishes a Redirect a restart cut short (%s), once, without restarting the work it replaced",
    async (phase) => {
      const started = Promise.withResolvers<void>();
      let replacementRuns = 0;
      const { harness, main, profiles, options, storage } = await open(
        async ({ messages }, options) => {
          const text = lastText(messages);
          if (text.includes("replacement work")) {
            replacementRuns++;
            return untilAborted(options?.signal);
          }
          started.resolve();
          return untilAborted(options?.signal);
        },
        new ReopenableMemoryStorage(),
      );
      const workerId = await harness.commit(
        (tx) =>
          createCobot(
            tx,
            main.id,
            { name: "Scout", purpose: "Study notes", profile: "empty" },
            profiles,
          ),
        ctx,
      );
      const worker = (await harness.conversation(workerId, ctx))!;
      const destination = { kind: BOT_REPLY_KIND, conversationId: main.id, name: "Scout", hop: 1 };
      const requestId = `bot:${main.id}:redirect`;
      let reopened: Harness | undefined;
      try {
        const original = await harness.commit(
          (tx) =>
            admitBotInput(
              tx,
              worker,
              {
                requestId: `bot:${main.id}:original`,
                sender: "MiPi",
                text: "original work",
                hop: 1,
                destination,
                assignmentId: "original-assignment",
              },
              Date.now(),
            ),
          ctx,
        );
        await started.promise;
        const began = await harness.commit(
          (tx) =>
            beginWorkerControl(
              tx,
              {
                requestId,
                kind: "redirect",
                parent: main.id,
                worker: workerId,
                expectedAssignmentId: "original-assignment",
                replacement: replacementOf("replacement-assignment", {
                  sender: "MiPi",
                  text: "replacement work",
                  seenAddresses: ["seen-by-parent"],
                  hop: 1,
                  destination,
                }),
              },
              Date.now(),
            ),
          ctx,
        );
        expect(began).toMatchObject({ kind: "begun", record: { aborts: [original] } });
        if (phase === "admitting") {
          // Cut short after the abort, before the replacement was admitted.
          await (await harness.conversation(workerId, ctx))!.abort(ctx);
          await harness.commit(async (tx) => {
            const state = await tx.doc(WorkerControlDoc);
            state.records = state.records.map((record) => ({ ...record, phase: "admitting" }));
          }, ctx);
        }
        await harness.close(ctx);

        reopened = await Harness.open(storage, options, ctx);
        await reopened.resume();
        await control(reopened).resume();
        const replacement = await reopened.commit(
          (tx) => tx.submissionByRequest(workerId, requestId),
          ctx,
        );
        expect(replacement).toBeDefined();
        // What the parent had seen comes along, also when a restart admits it.
        expect((await reopened.snapshot(SeenAddresses, workerId, ctx))?.carried).toEqual([
          ["seen-by-parent", expect.any(Number)],
        ]);
        expect((await reopened.snapshot(WorkerControlDoc, ctx))!.records).toEqual([
          expect.objectContaining({ requestId, phase: "done", submission: replacement!.id }),
        ]);
        expect(await settled(reopened, original)).toMatchObject({ status: "unanswered" });
        await eventually(async () => replacementRuns > 0, "the replacement to start");
        expect((await reopened.snapshot(LiveDoc, workerId, ctx))?.run?.inputs).toEqual([
          replacement!.id,
        ]);
        expect(
          (await workerPending(reopened, workerId))
            .filter(({ submissionId }) => submissionId !== original)
            .map(({ assignmentId, assignmentEpoch }) => ({
              assignmentId,
              assignmentEpoch,
            })),
        ).toEqual([{ assignmentId: "replacement-assignment", assignmentEpoch: 1 }]);

        // Replayed: the same record, the same epoch, no second admission, and the replacement keeps running.
        const again = await reopened.commit(
          (tx) =>
            beginWorkerControl(
              tx,
              {
                requestId,
                kind: "redirect",
                parent: main.id,
                worker: workerId,
                expectedAssignmentId: "original-assignment",
                replacement: replacementOf("other", {
                  sender: "MiPi",
                  text: "replacement work",
                  hop: 1,
                  destination,
                }),
              },
              Date.now(),
            ),
          ctx,
        );
        expect(again).toMatchObject({ kind: "begun", record: { phase: "done", epoch: 1 } });
        await finishWorkerControl(reopened, requestId, ctx, { queue });
        await control(reopened).resume();
        expect((await reopened.snapshot(WorkerEpochs, ctx))?.epochs).toEqual({
          [`${workerId}:${main.id}`]: 1,
        });
        expect((await reopened.snapshot(LiveDoc, workerId, ctx))?.run?.inputs).toEqual([
          replacement!.id,
        ]);
        expect(
          (await workerPending(reopened, workerId)).filter(
            ({ submissionId }) => submissionId !== original,
          ),
        ).toHaveLength(1);
      } finally {
        await (reopened ?? harness).close(ctx);
      }
    },
  );

  it("keeps the replacement when the worker finishes just as a Redirect arrives, and drops the old answer", async () => {
    const { harness, main, profiles, connectors } = await open(async ({ messages }) =>
      say(lastText(messages).includes("replacement work") ? "Replacement answer." : "Old answer."),
    );
    try {
      const workerId = await harness.commit(
        (tx) =>
          createCobot(
            tx,
            main.id,
            { name: "Scout", purpose: "Study notes", profile: "empty" },
            profiles,
          ),
        ctx,
      );
      const worker = (await harness.conversation(workerId, ctx))!;
      const destination = { kind: BOT_REPLY_KIND, conversationId: main.id, name: "Scout", hop: 1 };
      const old = await harness.commit(
        (tx) =>
          admitBotInput(
            tx,
            worker,
            {
              requestId: `bot:${main.id}:old`,
              sender: "MiPi",
              text: "old work",
              hop: 1,
              destination,
              assignmentId: "old-assignment",
            },
            Date.now(),
          ),
        ctx,
      );
      // Finished before the Redirect, its answer not settled yet.
      expect((await settled(harness, old)).status).toBe("done");
      const requestId = `bot:${main.id}:redirect`;
      const began = await harness.commit(
        (tx) =>
          beginWorkerControl(
            tx,
            {
              requestId,
              kind: "redirect",
              parent: main.id,
              worker: workerId,
              expectedAssignmentId: "old-assignment",
              replacement: replacementOf("new-assignment", {
                sender: "MiPi",
                text: "replacement work",
                hop: 1,
                destination,
              }),
            },
            Date.now(),
          ),
        ctx,
      );
      expect(began).toMatchObject({ kind: "begun", record: { aborts: [] } });
      const record = await finishWorkerControl(harness, requestId, ctx, { queue });
      expect(record).toMatchObject({ phase: "done" });
      expect((await settled(harness, record!.submission!)).status).toBe("done");
      await harness.commit((tx) => reconcileAnswers(tx, Date.now(), connectors), ctx);
      expect((await harness.snapshot(BotReplies, ctx))!.pending).toEqual([
        expect.objectContaining({
          text: "Replacement answer.",
          assignmentId: "new-assignment",
          assignmentEpoch: 1,
        }),
      ]);
    } finally {
      await harness.close(ctx);
    }
  });

  it("finishes a paused Redirect once unpaused, and never starts one a newer Stop superseded (PR 3 review)", async () => {
    const { harness, main, profiles } = await open(() => say("Done."));
    try {
      const workerId = await harness.commit(
        (tx) =>
          createCobot(
            tx,
            main.id,
            { name: "Scout", purpose: "Study notes", profile: "empty" },
            profiles,
          ),
        ctx,
      );
      const destination = { kind: BOT_REPLY_KIND, conversationId: main.id, name: "Scout", hop: 1 };
      const pause = (paused: boolean) =>
        harness.commit(async (tx) => {
          (await tx.doc(Spend)).paused = paused;
        }, ctx);
      const begin = (requestId: string, kind: "stop" | "redirect") =>
        harness.commit(
          (tx) =>
            beginWorkerControl(
              tx,
              {
                requestId,
                kind,
                parent: main.id,
                worker: workerId,
                ...(kind === "redirect"
                  ? {
                      replacement: replacementOf(`${requestId}-assignment`, {
                        sender: "MiPi",
                        text: `work for ${requestId}`,
                        hop: 1,
                        destination,
                      }),
                    }
                  : {}),
              },
              Date.now(),
            ),
          ctx,
        );
      const admitted = (requestId: string) =>
        harness.commit((tx) => tx.submissionByRequest(workerId, requestId), ctx);

      // Paused: the Redirect waits in `admitting`, and the next unpaused start finishes it.
      await pause(true);
      await begin("bot:1:waiting", "redirect");
      expect(await finishWorkerControl(harness, "bot:1:waiting", ctx, { queue })).toMatchObject({
        phase: "admitting",
      });
      expect(await admitted("bot:1:waiting")).toBeUndefined();
      await pause(false);
      await control(harness).resume();
      const first = await admitted("bot:1:waiting");
      expect(first).toBeDefined();
      expect(await finishWorkerControl(harness, "bot:1:waiting", ctx, { queue })).toMatchObject({
        phase: "done",
        submission: first!.id,
      });
      await harness.waitForIdle(ctx);

      // Paused again, and a newer Stop moves the epoch on before the Redirect could start its work.
      await pause(true);
      await begin("bot:1:older", "redirect");
      expect(await finishWorkerControl(harness, "bot:1:older", ctx, { queue })).toMatchObject({
        phase: "admitting",
      });
      await begin("bot:1:newer", "stop");
      await pause(false);
      await control(harness).resume();
      const records = (await harness.snapshot(WorkerControlDoc, ctx))!.records;
      expect(records.find(({ requestId }) => requestId === "bot:1:older")).toMatchObject({
        phase: "done",
        skipped: "superseded",
      });
      expect(records.find(({ requestId }) => requestId === "bot:1:newer")).toMatchObject({
        phase: "done",
      });
      expect(await admitted("bot:1:older")).toBeUndefined();
      expect((await harness.snapshot(WorkerEpochs, ctx))?.epochs).toEqual({
        [`${workerId}:${main.id}`]: 3,
      });
    } finally {
      await harness.close(ctx);
    }
  });

  it("ends a Redirect without its replacement when the worker is archived first (PR 3 review)", async () => {
    const { harness, main, profiles } = await open(() => say("Done."));
    try {
      const workerId = await harness.commit(
        (tx) =>
          createCobot(
            tx,
            main.id,
            { name: "Scout", purpose: "Study notes", profile: "empty" },
            profiles,
          ),
        ctx,
      );
      const requestId = `bot:${main.id}:archived`;
      await harness.commit(
        (tx) =>
          beginWorkerControl(
            tx,
            {
              requestId,
              kind: "redirect",
              parent: main.id,
              worker: workerId,
              replacement: replacementOf("never-started", {
                sender: "MiPi",
                text: "replacement work",
                hop: 1,
                destination: {
                  kind: BOT_REPLY_KIND,
                  conversationId: main.id,
                  name: "Scout",
                  hop: 1,
                },
              }),
            },
            Date.now(),
          ),
        ctx,
      );
      await harness.commit((tx) => archiveBot(tx, workerId, Date.now()), ctx);
      const record = await finishWorkerControl(harness, requestId, ctx, { queue });
      expect(record).toMatchObject({ phase: "done", skipped: "archived" });
      expect(record?.submission).toBeUndefined();
      expect(
        await harness.commit((tx) => tx.submissionByRequest(workerId, requestId), ctx),
      ).toBeUndefined();
    } finally {
      await harness.close(ctx);
    }
  });

  it("stops a purpose bot's finished assignment while it runs another sender's turn, leaving that turn alone (PR 3 review)", async () => {
    const started = Promise.withResolvers<void>();
    const { harness, main, profiles, connectors } = await open(async ({ messages }, options) => {
      if (lastText(messages).includes("relay task")) {
        started.resolve();
        return untilAborted(options?.signal);
      }
      return say("A done.");
    });
    try {
      const workerId = await harness.commit(
        (tx) =>
          createBot(
            tx,
            {
              kind: "bot",
              name: "Scout",
              purpose: "Study notes",
              profile: "empty",
              createdBy: "owner",
            },
            profiles,
          ),
        ctx,
      );
      const worker = (await harness.conversation(workerId, ctx))!;
      const a = await harness.commit(
        (tx) =>
          admitBotInput(
            tx,
            worker,
            {
              requestId: `bot:${main.id}:a`,
              sender: "MiPi",
              text: "assignment A",
              hop: 1,
              destination: { kind: BOT_REPLY_KIND, conversationId: main.id, name: "Scout", hop: 1 },
              assignmentId: "A",
            },
            Date.now(),
          ),
        ctx,
      );
      expect((await settled(harness, a)).status).toBe("done");
      const relay = await worker.submit(
        { type: "input", requestId: "relay:busy", content: "relay task", onAbort: "keep" },
        ctx,
      );
      await started.promise;
      const requestId = `bot:${main.id}:stop-a`;
      const began = await harness.commit(
        (tx) =>
          beginWorkerControl(
            tx,
            {
              requestId,
              kind: "stop",
              parent: main.id,
              worker: workerId,
              expectedAssignmentId: "A",
            },
            Date.now(),
          ),
        ctx,
      );
      expect(began).toMatchObject({ kind: "begun", record: { aborts: [] } });
      expect(await finishWorkerControl(harness, requestId, ctx, { queue })).toMatchObject({
        phase: "done",
      });
      expect((await harness.snapshot(LiveDoc, workerId, ctx))?.run?.inputs).toContain(relay.id);
      // A's answer, settled after the Stop, goes nowhere.
      await harness.commit((tx) => reconcileAnswers(tx, Date.now(), connectors), ctx);
      expect((await harness.snapshot(BotReplies, ctx))?.pending ?? []).toEqual([]);
    } finally {
      started.resolve();
      await harness.close(ctx);
    }
  });

  it("asks before a Redirect when the run brought outside content, and carries it and the private-data hosts to the replacement", async () => {
    const started = Promise.withResolvers<void>();
    const results: string[] = [];
    const { harness, main, profiles, extensions } = await open(async ({ messages }, options) => {
      const text = lastText(messages);
      if (text.includes("[bot:MiPi") && text.includes("assignment A")) {
        started.resolve();
        return untilAborted(options?.signal);
      }
      if (text.includes("[bot:MiPi")) return say("Replacement done.");
      if (messages.at(-1)?.role === "toolResult") {
        results.push(text);
        return say("Acknowledged.");
      }
      return tool("message_cobot", {
        name: "Scout",
        text: "replacement work",
        mode: "redirect",
        expectedAssignmentId: text === '"stale"' ? "not-running" : "A",
      });
    });
    try {
      const workerId = await harness.commit(
        (tx) =>
          createCobot(
            tx,
            main.id,
            { name: "Scout", purpose: "Study notes", profile: "empty" },
            profiles,
          ),
        ctx,
      );
      const worker = (await harness.conversation(workerId, ctx))!;
      const source = { host: "mail.example", sourceId: "plg_mail", shareGroup: "owner-service" };
      await harness.commit((tx) => mergeOriginEntries(tx, main.id, [source]), ctx);
      await harness.commit((tx) => markInputUntrusted(tx, main.id, "web:redirect"), ctx);
      const a = await harness.commit(
        (tx) =>
          admitBotInput(
            tx,
            worker,
            {
              requestId: `bot:${main.id}:a`,
              sender: "MiPi",
              text: "assignment A",
              hop: 1,
              destination: { kind: BOT_REPLY_KIND, conversationId: main.id, name: "Scout", hop: 1 },
              assignmentId: "A",
            },
            Date.now(),
          ),
        ctx,
      );
      await started.promise;
      const pending = async () => {
        const observation = await harness.observeTaskGraph({ advance() {}, end() {} }, ctx);
        observation.detach();
        return { graph: observation.value, refs: approvalsIn(observation.value) };
      };
      // A stale target is refused before any card.
      await send(main, "web:stale", "stale");
      expect(results.at(-1)).toContain("already finished or changed");
      expect((await pending()).refs).toEqual([]);

      const submission = await main.submit(
        { type: "input", requestId: "web:redirect", content: "redirect" },
        ctx,
      );
      let asked = await pending();
      for (let attempt = 0; attempt < 400 && asked.refs.length === 0; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        asked = await pending();
      }
      expect(asked.refs).toHaveLength(1);
      const card = await describeApproval(harness, asked.refs[0]!, extensions.tools, ctx);
      expect(card?.summary).toContain(
        'Redirect the cobot Scout: "replacement work" (replacing assignment A)',
      );
      expect(card?.summary).not.toContain("mail.example");
      // Nothing is cancelled while the card waits.
      expect((await harness.snapshot(LiveDoc, workerId, ctx))?.run?.inputs).toContain(a);
      await resolveApproval(
        harness,
        asked.graph,
        asked.refs[0]!.id,
        { decision: "approve", decidedBy: "web" },
        Date.now(),
        ctx,
      );
      expect((await submission.wait(ctx)).status).toBe("done");
      expect(results.at(-1)).toContain("Redirected Scout to the new work.");
      expect(await settled(harness, a)).toMatchObject({ reason: "aborted" });
      const replacement = (await workerPending(harness, workerId)).find(
        ({ submissionId }) => submissionId !== a,
      )!;
      expect(replacement.assignmentEpoch).toBe(1);
      // The egress lock and the page's taint went with the replacement.
      expect(await harness.commit((tx) => readOriginEntries(tx, workerId), ctx)).toEqual([source]);
      expect((await harness.snapshot(UntrustedMark, workerId, ctx))?.taintRequests).toContain(
        replacement.reminderId,
      );
      expect((await settled(harness, replacement.submissionId)).status).toBe("done");
    } finally {
      started.resolve();
      await harness.close(ctx);
    }
  });

  it("purges a failed assignment's notice queued for the parent when the parent stops the worker (PR 3 review)", async () => {
    const { harness, main, profiles, connectors } = await open(() => {
      throw new Error("provider exploded");
    });
    try {
      const workerId = await harness.commit(
        (tx) =>
          createCobot(
            tx,
            main.id,
            { name: "Scout", purpose: "Study notes", profile: "empty" },
            profiles,
          ),
        ctx,
      );
      const worker = (await harness.conversation(workerId, ctx))!;
      const failing = await harness.commit(
        (tx) =>
          admitBotInput(
            tx,
            worker,
            {
              requestId: `bot:${main.id}:failing`,
              sender: "MiPi",
              text: "failing work",
              hop: 1,
              destination: { kind: BOT_REPLY_KIND, conversationId: main.id, name: "Scout", hop: 1 },
              assignmentId: "failing-assignment",
            },
            Date.now(),
          ),
        ctx,
      );
      expect(await settled(harness, failing)).toMatchObject({ status: "unanswered" });
      await harness.commit((tx) => reconcileAnswers(tx, Date.now(), connectors), ctx);
      expect((await harness.snapshot(BotReplies, ctx))!.pending).toEqual([
        expect.objectContaining({
          text: expect.stringContaining("couldn't answer"),
          from: workerId,
          assignmentId: "failing-assignment",
          assignmentEpoch: 0,
        }),
      ]);
      await harness.commit(
        (tx) =>
          beginWorkerControl(
            tx,
            { requestId: `bot:${main.id}:stop`, kind: "stop", parent: main.id, worker: workerId },
            Date.now(),
          ),
        ctx,
      );
      expect((await harness.snapshot(BotReplies, ctx))!.pending).toEqual([]);
    } finally {
      await harness.close(ctx);
    }
  });

  it("runs two controls of one worker one after the other, so the older never cancels the newer's replacement (PR 3 review)", async () => {
    const started = Promise.withResolvers<void>();
    const { harness, main, profiles } = await open(async ({ messages }, options) => {
      if (lastText(messages).includes("original work")) started.resolve();
      return untilAborted(options?.signal);
    });
    try {
      const workerId = await harness.commit(
        (tx) =>
          createCobot(
            tx,
            main.id,
            { name: "Scout", purpose: "Study notes", profile: "empty" },
            profiles,
          ),
        ctx,
      );
      const worker = (await harness.conversation(workerId, ctx))!;
      const destination = { kind: BOT_REPLY_KIND, conversationId: main.id, name: "Scout", hop: 1 };
      const original = await harness.commit(
        (tx) =>
          admitBotInput(
            tx,
            worker,
            {
              requestId: `bot:${main.id}:original`,
              sender: "MiPi",
              text: "original work",
              hop: 1,
              destination,
              assignmentId: "original-assignment",
            },
            Date.now(),
          ),
        ctx,
      );
      await started.promise;
      // Two calls of one turn, begun while the original still runs: the Stop is to abort it, the Redirect to follow.
      const begin = (requestId: string, kind: "stop" | "redirect") =>
        harness.commit(
          (tx) =>
            beginWorkerControl(
              tx,
              {
                requestId,
                kind,
                parent: main.id,
                worker: workerId,
                ...(kind === "redirect"
                  ? {
                      replacement: replacementOf("replacement-assignment", {
                        sender: "MiPi",
                        text: "replacement work",
                        hop: 1,
                        destination,
                      }),
                    }
                  : {}),
              },
              Date.now(),
            ),
          ctx,
        );
      await begin(`bot:${main.id}:stop`, "stop");
      await begin(`bot:${main.id}:redirect`, "redirect");
      const [stop, redirect] = await Promise.all([
        finishWorkerControl(harness, `bot:${main.id}:stop`, ctx, { queue }),
        finishWorkerControl(harness, `bot:${main.id}:redirect`, ctx, { queue }),
      ]);
      expect(stop).toMatchObject({ phase: "done", aborts: [original] });
      // The Stop cancelled the original first, so the Redirect has nothing of its own to abort.
      expect(redirect).toMatchObject({ phase: "done", aborts: [] });
      expect(await settled(harness, original)).toMatchObject({ reason: "aborted" });
      // The Stop came first in turn; the Redirect's replacement, admitted after it, still runs.
      expect((await harness.snapshot(LiveDoc, workerId, ctx))?.run?.inputs).toEqual([
        redirect!.submission,
      ]);
    } finally {
      started.resolve();
      await harness.close(ctx);
    }
  });

  it("refuses a blank caller-supplied assignment ID, which nothing could ever name", async () => {
    const agent = await scout(() => say("Done."));
    try {
      await expect(agent.assign("  ", "work A")).rejects.toThrow("isn't blank");
    } finally {
      await agent.harness.close(ctx);
    }
  });

  it("trims a caller-supplied assignment ID, as it trims a steer's target (PR 2 review)", async () => {
    const { harness, main, profiles, connectors } = await open(() => say("Done."));
    try {
      const workerId = await harness.commit(
        (tx) =>
          createCobot(
            tx,
            main.id,
            { name: "Scout", purpose: "Study notes", profile: "empty" },
            profiles,
          ),
        ctx,
      );
      const worker = (await harness.conversation(workerId, ctx))!;
      const id = await harness.commit(
        (tx) =>
          admitBotInput(
            tx,
            worker,
            {
              requestId: "bot:trim:1",
              sender: "MiPi",
              text: "task",
              hop: 1,
              destination: connectors.delivery.transcriptOf(main.id),
              assignmentId: "  padded-id  ",
            },
            Date.now(),
          ),
        ctx,
      );
      expect(
        (await workerPending(harness, workerId)).find(({ submissionId }) => submissionId === id)
          ?.assignmentId,
      ).toBe("padded-id");
      await harness.waitForIdle(ctx);
    } finally {
      await harness.close(ctx);
    }
  });
});

/** A bot of MiPi's (a cobot, unless told otherwise), and short ways to hand it work and to control it, as the tools do. */
async function scout(
  answer: FauxResponseStep,
  storage?: MemoryStorage,
  kind: "bot" | "cobot" = "cobot",
) {
  const agent = await open(answer, storage);
  const { harness, main, profiles, connectors } = agent;
  const made = { name: "Scout", purpose: "Study notes", profile: "empty" } as const;
  const workerId = await harness.commit(
    (tx) =>
      kind === "bot"
        ? createBot(tx, { kind, ...made, createdBy: "owner" }, profiles)
        : createCobot(tx, main.id, made, profiles),
    ctx,
  );
  const worker = (await harness.conversation(workerId, ctx))!;
  const destination = { kind: BOT_REPLY_KIND, conversationId: main.id, name: "Scout", hop: 1 };
  return {
    ...agent,
    workerId,
    worker,
    /** Hands it `text` as the assignment `id`, or steers that assignment with it. */
    assign: (id: string, text: string, mode: "followUp" | "steer" = "followUp") =>
      harness.commit(
        (tx) =>
          admitBotInput(
            tx,
            worker,
            {
              requestId: `bot:${main.id}:${text}`,
              sender: "MiPi",
              text,
              hop: 1,
              destination,
              mode,
              assignmentId: id,
              expectedAssignmentId: id,
            },
            Date.now(),
          ),
        ctx,
      ),
    begin: (
      call: string,
      target: Pick<WorkerControlRequest, "expectedAssignmentId" | "all">,
      replacement?: string,
      now = Date.now(),
    ) =>
      harness.commit((tx) => {
        return beginWorkerControl(
          tx,
          {
            requestId: `bot:${main.id}:${call}`,
            kind: replacement === undefined ? "stop" : "redirect",
            parent: main.id,
            worker: workerId,
            ...target,
            ...(replacement === undefined
              ? {}
              : {
                  replacement: replacementOf(replacement, {
                    sender: "MiPi",
                    text: `${replacement} work`,
                    hop: 1,
                    destination,
                  }),
                }),
          },
          now,
        );
      }, ctx),
    finish: (call: string) =>
      finishWorkerControl(harness, `bot:${main.id}:${call}`, ctx, { queue }),
    reconcile: () => harness.commit((tx) => reconcileAnswers(tx, Date.now(), connectors), ctx),
    replies: async () => (await harness.snapshot(BotReplies, ctx))?.pending ?? [],
    deliver: async () =>
      deliverBotReplies(
        harness,
        (await harness.snapshot(BotReplies, ctx))!.pending,
        connectors.delivery,
        Date.now(),
      ),
    pause: (paused: boolean) =>
      harness.commit(async (tx) => {
        (await tx.doc(Spend)).paused = paused;
      }, ctx),
  };
}

/** Hangs on work whose text says so until its run is aborted; answers anything else with its own text. */
const hangsOn = (hanging: string) => {
  const started = Promise.withResolvers<void>();
  const step: FauxResponseStep = ({ messages }, options) => {
    const text = lastText(messages);
    if (!text.includes(hanging)) return say(`Answer to ${text}`);
    started.resolve();
    return untilAborted(options?.signal);
  };
  return { step, started: started.promise };
};

describe("what a worker Stop or Redirect cancels (MIPI-157, the owner's rules)", () => {
  it("stops only the running assignment named: what is queued behind it runs, and answers", async () => {
    const run = hangsOn("work A");
    const agent = await scout(run.step);
    try {
      const a = await agent.assign("A", "work A");
      await run.started;
      const b = await agent.assign("B", "work B");
      expect(await agent.begin("stop", { expectedAssignmentId: "A" })).toMatchObject({
        kind: "begun",
        record: { aborts: [a], superseded: ["A"], continuing: ["B"], withdrawn: 0 },
      });
      await agent.finish("stop");
      expect(await settled(agent.harness, a)).toMatchObject({ reason: "aborted" });
      expect(await settled(agent.harness, b)).toMatchObject({ status: "done" });
      await agent.reconcile();
      expect(await agent.replies()).toEqual([
        expect.objectContaining({ assignmentId: "B", assignmentEpoch: 1 }),
      ]);
    } finally {
      await agent.harness.close(ctx);
    }
  });

  it("stops only the queued assignment named: the running one goes on", async () => {
    const run = hangsOn("work A");
    const agent = await scout(run.step);
    try {
      const a = await agent.assign("A", "work A");
      await run.started;
      const b = await agent.assign("B", "work B");
      expect(await agent.begin("stop", { expectedAssignmentId: "B" })).toMatchObject({
        kind: "begun",
        record: { aborts: [], superseded: ["B"], continuing: ["A"], withdrawn: 1 },
      });
      await agent.finish("stop");
      expect(await settled(agent.harness, b)).toMatchObject({ reason: "aborted" });
      expect((await agent.harness.snapshot(LiveDoc, agent.workerId, ctx))?.run?.inputs).toEqual([
        a,
      ]);
      expect((await agent.harness.snapshot(Halts, agent.workerId, ctx))?.count ?? 0).toBe(0);
    } finally {
      await agent.harness.close(ctx);
    }
  });

  it("asks when one run answers several assignments, and stops them only together", async () => {
    const first = hangsOn("work A");
    const second = Promise.withResolvers<void>();
    const agent = await scout((request, options, ...rest) => {
      if (lastText(request.messages).includes("work C")) {
        second.resolve();
        return untilAborted(options?.signal);
      }
      return typeof first.step === "function" ? first.step(request, options, ...rest) : first.step;
    });
    try {
      await agent.assign("A", "work A");
      await first.started;
      // Queued together behind A, so the next run takes both.
      const b = await agent.assign("B", "work B");
      const c = await agent.assign("C", "work C");
      await agent.begin("stop-a", { expectedAssignmentId: "A" });
      await agent.finish("stop-a");
      await second.promise;
      const live = async () =>
        (await agent.harness.snapshot(LiveDoc, agent.workerId, ctx))?.run?.inputs;
      expect(await live()).toEqual([b, c]);
      for (const refused of [
        await agent.begin("stop-b", { expectedAssignmentId: "B" }),
        await agent.begin("redirect-b", { expectedAssignmentId: "B" }, "R"),
      ]) {
        expect(refused).toMatchObject({
          kind: "merged",
          assignments: [
            { id: "B", state: "running", text: "work B" },
            { id: "C", state: "running", text: "work C" },
          ],
        });
      }
      // The same answer before a Redirect's approval card.
      expect(
        await agent.harness.commit(
          (tx) => workerTargetRefusal(tx, agent.workerId, agent.main.id, "B"),
          ctx,
        ),
      ).toMatchObject({ kind: "merged", assignments: [{ id: "B" }, { id: "C" }] });
      // None named, and they are all there is: asked at once whether to stop them together, never which one.
      expect(await agent.begin("stop-any", {})).toMatchObject({
        kind: "merged",
        assignments: [{ id: "B" }, { id: "C" }],
      });
      // With another beside them it does ask which, and says those two go together.
      const d = await agent.assign("D", "work D");
      expect(await agent.begin("stop-which", {})).toEqual({
        kind: "choose",
        assignments: [
          { id: "B", state: "running", text: "work B", together: ["C"] },
          { id: "C", state: "running", text: "work C", together: ["B"] },
          { id: "D", state: "queued", text: "work D" },
        ],
      });
      await agent.begin("stop-d", { expectedAssignmentId: "D" });
      await agent.finish("stop-d");
      expect(await settled(agent.harness, d)).toMatchObject({ reason: "aborted" });
      expect(await live()).toEqual([b, c]);
      expect(await agent.begin("stop-all", { all: true })).toMatchObject({
        kind: "begun",
        record: { aborts: [b, c], superseded: ["B", "C"] },
      });
      await agent.finish("stop-all");
      expect(await settled(agent.harness, b)).toMatchObject({ reason: "aborted" });
      expect(await settled(agent.harness, c)).toMatchObject({ reason: "aborted" });
    } finally {
      await agent.harness.close(ctx);
    }
  });

  it("refuses a late Stop of a delivered assignment, keeping the next one's undelivered answer", async () => {
    const agent = await scout(({ messages }) => say(`Answer to ${lastText(messages)}`));
    try {
      await settled(agent.harness, await agent.assign("A", "work A"));
      await agent.reconcile();
      await agent.deliver();
      await agent.harness.waitForIdle(ctx);
      await agent.reconcile();
      await settled(agent.harness, await agent.assign("B", "work B"));
      await agent.reconcile();
      const waiting = await agent.replies();
      expect(waiting).toEqual([expect.objectContaining({ assignmentId: "B" })]);
      for (const replacement of [undefined, "R"]) {
        expect(await agent.begin("late", { expectedAssignmentId: "A" }, replacement)).toEqual({
          kind: "stale",
        });
      }
      expect(await agent.replies()).toEqual(waiting);
    } finally {
      await agent.harness.close(ctx);
    }
  });

  it.each([undefined, "R"])(
    "refuses a steer into work already cancelled whose run isn't aborted yet (replacement: %s)",
    async (replacement) => {
      const run = hangsOn("work A");
      const agent = await scout(run.step);
      try {
        await agent.assign("A", "work A");
        await run.started;
        await agent.begin("control", { expectedAssignmentId: "A" }, replacement);
        await expect(agent.assign("A", "late correction", "steer")).rejects.toThrow(
          "already finished or changed",
        );
        const record = await agent.finish("control");
        if (record?.submission !== undefined) await settled(agent.harness, record.submission);
        await agent.harness.waitForIdle(ctx);
        await agent.reconcile();
        expect((await agent.replies()).map(({ assignmentId }) => assignmentId)).toEqual(
          replacement === undefined ? [] : [replacement],
        );
      } finally {
        await agent.harness.close(ctx);
      }
    },
  );

  it("counts work already cancelled as gone while its run is still ending", async () => {
    const run = hangsOn("work A");
    const agent = await scout(run.step);
    try {
      const a = await agent.assign("A", "work A");
      await run.started;
      await agent.begin("first", { expectedAssignmentId: "A" }, "R");
      expect((await agent.harness.snapshot(LiveDoc, agent.workerId, ctx))?.run?.inputs).toEqual([
        a,
      ]);
      // Named again before the abort: gone, so never a second replacement beside the first.
      expect(await agent.begin("again", { expectedAssignmentId: "A" }, "X")).toEqual({
        kind: "stale",
      });
      expect(await agent.begin("stop-a", { expectedAssignmentId: "A" })).toEqual({ kind: "stale" });
      // Unnamed: only the replacement is left, so there is nothing to ask.
      expect(await agent.begin("stop", {})).toMatchObject({
        kind: "begun",
        record: { superseded: ["R"], aborts: [] },
      });
      expect(await agent.finish("first")).toMatchObject({ skipped: "superseded" });
      await agent.finish("stop");
      expect(await settled(agent.harness, a)).toMatchObject({ reason: "aborted" });
    } finally {
      await agent.harness.close(ctx);
    }
  });

  it("asks about assignments that finished with one answer, before that answer is settled", async () => {
    const run = hangsOn("work A");
    const agent = await scout(run.step);
    try {
      await agent.assign("A", "work A");
      await run.started;
      const b = await agent.assign("B", "work B");
      const c = await agent.assign("C", "work C");
      await agent.begin("stop-a", { expectedAssignmentId: "A" });
      await agent.finish("stop-a");
      const answers = [await settled(agent.harness, b), await settled(agent.harness, c)];
      expect(answers[0]).toMatchObject({ status: "done" });
      expect(answers[1]).toMatchObject({ answer: (answers[0] as { answer: number }).answer });
      expect(await agent.begin("stop-any", {})).toMatchObject({ kind: "merged" });
      for (const replacement of [undefined, "R"]) {
        expect(
          await agent.begin("stop-b", { expectedAssignmentId: "B" }, replacement),
        ).toMatchObject({ kind: "merged", assignments: [{ id: "B" }, { id: "C" }] });
      }
      expect(await agent.begin("stop-all", { all: true })).toMatchObject({
        kind: "begun",
        record: { dropped: ["B", "C"] },
      });
      await agent.reconcile();
      expect(await agent.replies()).toEqual([]);
    } finally {
      await agent.harness.close(ctx);
    }
  });

  it("leaves a message any door queued on the worker, also one its door can take back", async () => {
    const run = hangsOn("work A");
    const agent = await scout(run.step);
    const { harness, worker, workerId } = agent;
    try {
      await agent.assign("A", "work A");
      await run.started;
      // As the web admits one: without `onAbort: "keep"`, so a bare abort would drop it.
      const typed = await worker.submit(
        { type: "input", requestId: "web:typed", content: "typed here", whenBusy: "followUp" },
        ctx,
      );
      await agent.begin("stop", { expectedAssignmentId: "A" });
      await agent.pause(true);
      await agent.finish("stop");
      // Paused, so it still waits: queued as before, and the owner can still take it back.
      expect(queuedInputs(await harness.snapshot(InboxDoc, workerId, ctx))).toEqual([
        expect.objectContaining({ text: "typed here", withdrawable: true }),
      ]);
      await agent.pause(false);
      await control(harness).resume();
      expect(await typed.wait(ctx)).toMatchObject({ status: "done" });
    } finally {
      await harness.close(ctx);
    }
  });

  it("takes back an answer already waiting in the parent's own queue, as the Stop says", async () => {
    const busy = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const results: string[] = [];
    const seen: string[] = [];
    const agent = await scout(async ({ messages }) => {
      const text = lastText(messages);
      if (messages.at(-1)?.role === "toolResult") {
        results.push(text);
        return say("Acknowledged.");
      }
      if (text.includes("[bot:Scout")) {
        seen.push(text);
        return say("Passed on.");
      }
      if (text === '"stop it"') {
        busy.resolve();
        await release.promise;
        return tool("stop_cobot_run", { name: "Scout" });
      }
      return say("Finished A.");
    });
    const { harness, main } = agent;
    try {
      const asked = await main.submit(
        { type: "input", requestId: "web:stop", content: "stop it" },
        ctx,
      );
      await busy.promise;
      await settled(harness, await agent.assign("A", "work A"));
      await agent.reconcile();
      await agent.deliver();
      expect((await harness.snapshot(InboxDoc, main.id, ctx))?.items).toHaveLength(1);
      release.resolve();
      await asked.wait(ctx);
      await harness.waitForIdle(ctx);
      expect(results.at(-1)).toContain("That work had already finished");
      expect(results.at(-1)).toContain("Dropped undelivered answers to: A.");
      expect(seen).toEqual([]);
      // It goes quietly: no "couldn't answer" notice about the withdrawn reply.
      await agent.reconcile();
      expect(await agent.replies()).toEqual([]);
      expect((await harness.snapshot(Proactive, ctx))?.pending).toEqual([]);
    } finally {
      release.resolve();
      await harness.close(ctx);
    }
  });

  it("says what goes on when the work it was asked to stop had already finished", async () => {
    const results: string[] = [];
    const started = Promise.withResolvers<void>();
    const agent = await scout(({ messages }, options) => {
      const text = lastText(messages);
      if (messages.at(-1)?.role === "toolResult") {
        results.push(text);
        return say("Acknowledged.");
      }
      if (text === '"stop A"')
        return tool("stop_cobot_run", { name: "Scout", expectedAssignmentId: "A" });
      if (!text.includes("work B")) return say("Finished A.");
      started.resolve();
      return untilAborted(options?.signal);
    });
    try {
      await settled(agent.harness, await agent.assign("A", "work A"));
      await agent.assign("B", "work B");
      await started.promise;
      await send(agent.main, "web:stop-a", "stop A");
      expect(results.at(-1)).toContain("That work had already finished");
      expect(results.at(-1)).toContain("Dropped undelivered answers to: A.");
      expect(results.at(-1)).toContain("Your other work there goes on: B.");
      expect(results.at(-1)).not.toContain("nothing was running");
      expect(results.at(-1)).not.toContain("nothing of yours to stop");
    } finally {
      await agent.harness.close(ctx);
    }
  });

  it("keeps a waiting Redirect's replacement when another assignment is stopped, and can stop it by its ID", async () => {
    const run = hangsOn("work A");
    const agent = await scout(run.step);
    try {
      await agent.assign("A", "work A");
      await run.started;
      await agent.assign("B", "work B");
      await agent.pause(true);
      await agent.begin("redirect", { expectedAssignmentId: "A" }, "R");
      expect(await agent.finish("redirect")).toMatchObject({ phase: "admitting" });
      expect(await agent.begin("stop-b", { expectedAssignmentId: "B" })).toMatchObject({
        kind: "begun",
        record: { superseded: ["B"], continuing: ["R"] },
      });
      await agent.pause(false);
      await control(agent.harness).resume();
      const record = await agent.finish("redirect");
      expect(record).toMatchObject({ phase: "done", submission: expect.any(Number) });
      expect(await settled(agent.harness, record!.submission!)).toMatchObject({ status: "done" });

      await agent.pause(true);
      await agent.reconcile();
      await agent.begin("again", { expectedAssignmentId: "R" }, "S");
      await agent.finish("again");
      expect(await agent.begin("stop-s", { expectedAssignmentId: "S" })).toMatchObject({
        kind: "begun",
        record: { superseded: ["S"] },
      });
      await agent.pause(false);
      await control(agent.harness).resume();
      expect(await agent.finish("again")).toMatchObject({ phase: "done", skipped: "superseded" });
    } finally {
      await agent.harness.close(ctx);
    }
  });

  it("ends a Redirect its worker's queue refuses, never starting it later, and starts what else waits", async () => {
    const run = hangsOn("work A");
    const agent = await scout(run.step);
    const { harness, worker, workerId } = agent;
    try {
      await agent.assign("A", "work A");
      await run.started;
      const b = await agent.assign("B", "work B");
      await agent.begin("redirect", { expectedAssignmentId: "A" }, "R");
      const full = new Proxy(harness, {
        get(target, key) {
          if (key === "conversation") {
            return async () => ({
              id: worker.id,
              abort: worker.abort.bind(worker),
              admit: (...args: Parameters<Conversation["admit"]>) => {
                if (args[1].type === "input") throw new Error("Queue is full.");
                return worker.admit(...args);
              },
            });
          }
          const value: unknown = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      expect(
        await finishWorkerControl(full, `bot:${agent.main.id}:redirect`, ctx, { queue }),
      ).toMatchObject({ phase: "done", skipped: "refused", reason: "Queue is full." });
      expect(await settled(harness, b)).toMatchObject({ status: "done" });
      await control(harness).resume();
      expect(
        await harness.commit(
          (tx) => tx.submissionByRequest(workerId, `bot:${agent.main.id}:redirect`),
          ctx,
        ),
      ).toBeUndefined();
    } finally {
      await harness.close(ctx);
    }
  });

  it.each(["paused", "archived"] as const)(
    "starts nothing after a refused replacement while %s, and the queue once it may",
    async (state) => {
      const run = hangsOn("work A");
      const agent = await scout(run.step);
      const { harness, worker, workerId } = agent;
      try {
        await agent.assign("A", "work A");
        await run.started;
        const b = await agent.assign("B", "work B");
        await agent.begin("redirect", { expectedAssignmentId: "A" }, "R");
        // The pause or the archive lands between the refused admission and what follows it.
        let refused = false;
        const full = new Proxy(harness, {
          get(target, key) {
            if (key === "conversation") {
              return async () => ({
                id: worker.id,
                abort: worker.abort.bind(worker),
                admit: (...args: Parameters<Conversation["admit"]>) => {
                  if (args[1].type !== "input") return worker.admit(...args);
                  refused = true;
                  throw new Error("Queue is full.");
                },
              });
            }
            if (key === "commit") {
              return async (...args: Parameters<Harness["commit"]>) => {
                if (refused) {
                  refused = false;
                  if (state === "paused") await agent.pause(true);
                  else await target.commit((tx) => archiveBot(tx, workerId, Date.now()), ctx);
                }
                return target.commit(...args);
              };
            }
            const value: unknown = Reflect.get(target, key, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
        expect(
          await finishWorkerControl(full, `bot:${agent.main.id}:redirect`, ctx, { queue }),
        ).toMatchObject({ skipped: "refused", reason: "Queue is full." });
        expect((await harness.snapshot(LiveDoc, workerId, ctx))?.run).toBeUndefined();
        if (state === "paused") {
          // Refused for good, so there is no replacement left to stop.
          expect(await agent.begin("stop-r", { expectedAssignmentId: "R" })).toEqual({
            kind: "stale",
          });
          await agent.pause(false);
          await control(harness).resume();
          expect(await settled(harness, b)).toMatchObject({ status: "done" });
        } else {
          expect(await settled(harness, b)).toMatchObject({ reason: "aborted" });
        }
        expect((await harness.snapshot(WorkerControlDoc, ctx))!.records).toEqual([
          expect.objectContaining({ phase: "done", skipped: "refused" }),
        ]);
      } finally {
        await harness.close(ctx);
      }
    },
  );

  it.each([{}, { all: true }])(
    "changes nothing when there is nothing to stop (%o), and leaves others' queued work as it is",
    async (target) => {
      const agent = await scout(() => say("Done."));
      const { harness, worker, workerId } = agent;
      try {
        await agent.pause(true);
        const entries = async () => (await worker.entries({}, 50, undefined, ctx)).items.length;
        const before = await entries();
        expect(await agent.begin("stop", target)).toEqual({ kind: "nothing" });
        expect(await agent.finish("stop")).toBeUndefined();
        expect((await harness.snapshot(WorkerControlDoc, ctx))?.records ?? []).toEqual([]);
        expect((await harness.snapshot(WorkerEpochs, ctx))?.epochs ?? {}).toEqual({});
        expect((await harness.snapshot(Halts, workerId, ctx))?.count ?? 0).toBe(0);
        expect(await entries()).toBe(before);
      } finally {
        await harness.close(ctx);
      }
    },
  );

  it("tells a late replay of a Redirect whether its replacement ever started, without its record", async () => {
    const agent = await scout(() => say("Done."));
    const { harness, workerId, main } = agent;
    const skip = (call: string) =>
      harness.commit(
        (tx) => replacementSkip(tx, workerId, `bot:${main.id}:${call}`, undefined),
        ctx,
      );
    try {
      await settled(harness, await agent.assign("A", "work A"));
      await agent.begin("ran", { expectedAssignmentId: "A" }, "R");
      await agent.finish("ran");
      expect(await skip("ran")).toBeUndefined();
      expect(await skip("never")).toMatchObject({ why: "refused" });
    } finally {
      await harness.close(ctx);
    }
  });

  it("finishes the other workers' controls when one fails, and reports the failure", async () => {
    const agent = await scout(() => say("Done."));
    const { harness, main, profiles, workerId } = agent;
    try {
      const other = await harness.commit(
        (tx) =>
          createCobot(
            tx,
            main.id,
            { name: "Second", purpose: "Study notes", profile: "empty" },
            profiles,
          ),
        ctx,
      );
      await agent.assign("A", "work A");
      await agent.begin("one", { all: true });
      const second = (await harness.conversation(other, ctx))!;
      await harness.commit(
        (tx) =>
          admitBotInput(
            tx,
            second,
            {
              requestId: `bot:${main.id}:second`,
              sender: "MiPi",
              text: "second work",
              hop: 1,
              destination: {
                kind: BOT_REPLY_KIND,
                conversationId: main.id,
                name: "Second",
                hop: 1,
              },
            },
            Date.now(),
          ),
        ctx,
      );
      await harness.commit(
        (tx) =>
          beginWorkerControl(
            tx,
            { requestId: "bot:1:two", kind: "stop", parent: main.id, worker: other, all: true },
            Date.now(),
          ),
        ctx,
      );
      const failing = new Proxy(harness, {
        get(target, key) {
          if (key === "conversation") {
            return (...args: Parameters<Harness["conversation"]>) => {
              if (args[0] === workerId) throw new Error("Storage failed.");
              return target.conversation(...args);
            };
          }
          const value: unknown = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      await expect(control(failing).resume()).rejects.toThrow("Storage failed.");
      const phases = async () =>
        (await harness.snapshot(WorkerControlDoc, ctx))!.records.map(({ phase }) => phase);
      expect(await phases()).toEqual(["stopping", "done"]);
      await control(harness).resume();
      expect(await phases()).toEqual(["done", "done"]);
    } finally {
      await harness.close(ctx);
    }
  });
});

/** Every text of a request, in order, as the faux model gets it. */
const allText = (messages: readonly { content: unknown }[]) =>
  messages.map(({ content }) => JSON.stringify(content));

describe("telling the worker its work was cancelled (MIPI-157 PR 3b)", () => {
  /** As `hangsOn`, and keeps what each later run was asked with. */
  const recording = (hanging: string) => {
    const run = hangsOn(hanging);
    const asked: string[][] = [];
    const step: FauxResponseStep = (request, options, ...rest) => {
      if (!lastText(request.messages).includes(hanging)) asked.push(allText(request.messages));
      return typeof run.step === "function" ? run.step(request, options, ...rest) : run.step;
    };
    return { step, started: run.started, asked };
  };
  const notes = async ({ worker }: Awaited<ReturnType<typeof scout>>) =>
    (await worker.entries({}, 50, undefined, ctx)).items.filter(
      ({ kind }) => kind === WORK_CANCELLED_KIND,
    );
  /** Where the cancelled request, the note and `next` stand in one request to the model. */
  const order = (texts: readonly string[], next: string) => [
    texts.findIndex((text) => text.includes("railways")),
    texts.findIndex((text) => text.includes("was cancelled before you finished it")),
    texts.findIndex((text) => text.includes(next)),
  ];

  it.each([undefined, "R"])(
    "puts a note after the cancelled request and before what runs next (replacement: %s)",
    async (replacement) => {
      const run = recording("railways");
      const agent = await scout(run.step);
      try {
        await agent.assign("A", "history of railways");
        await run.started;
        const b = await agent.assign("B", "history of kites");
        await agent.begin("control", { expectedAssignmentId: "A" }, replacement);
        const record = await agent.finish("control");
        expect(await settled(agent.harness, b)).toMatchObject({ status: "done" });
        if (record?.submission !== undefined) await settled(agent.harness, record.submission);
        await agent.harness.waitForIdle(ctx);
        const [request] = run.asked;
        const places = order(request!, "history of kites");
        expect(places).not.toContain(-1);
        expect(places).toEqual([...places].sort((x, y) => x - y));
        // It names the cancelled work, and only that.
        expect(request![places[1]!]).toContain("history of railways");
        expect(request![places[1]!]).not.toContain("kites");
        expect(await notes(agent)).toHaveLength(1);
      } finally {
        await agent.harness.close(ctx);
      }
    },
  );

  it("puts the note between the cancelled request and a replacement that nothing else waits beside", async () => {
    const run = recording("railways");
    const agent = await scout(run.step);
    try {
      await agent.assign("A", "history of railways");
      await run.started;
      await agent.begin("redirect", { expectedAssignmentId: "A" }, "R");
      const record = await agent.finish("redirect");
      expect(await settled(agent.harness, record!.submission!)).toMatchObject({ status: "done" });
      const places = order(run.asked[0]!, "R work");
      expect(places).not.toContain(-1);
      expect(places).toEqual([...places].sort((x, y) => x - y));
    } finally {
      await agent.harness.close(ctx);
    }
  });

  it("places the note at once when nothing else waits, so the chat isn't left busy, and new work sees it", async () => {
    const run = recording("railways");
    const agent = await scout(run.step);
    try {
      await agent.assign("A", "history of railways");
      await run.started;
      await agent.begin("stop", { expectedAssignmentId: "A" });
      await agent.finish("stop");
      expect((await agent.harness.snapshot(InboxDoc, agent.workerId, ctx))?.items).toEqual([]);
      expect(await notes(agent)).toHaveLength(1);
      // The note starts no run of its own.
      await agent.harness.waitForIdle(ctx);
      expect(run.asked).toEqual([]);
      await settled(agent.harness, await agent.assign("C", "history of kites"));
      const places = order(run.asked[0]!, "history of kites");
      expect(places).not.toContain(-1);
      expect(places).toEqual([...places].sort((x, y) => x - y));
    } finally {
      await agent.harness.close(ctx);
    }
  });

  it("leaves no note for work that never started, or that had finished", async () => {
    const run = recording("railways");
    const agent = await scout(run.step);
    try {
      const done = await agent.assign("D", "already done");
      await settled(agent.harness, done);
      await agent.begin("stop-done", { expectedAssignmentId: "D" });
      await agent.finish("stop-done");
      await agent.assign("A", "history of railways");
      await run.started;
      await agent.assign("B", "history of kites");
      await agent.begin("stop-queued", { expectedAssignmentId: "B" });
      await agent.finish("stop-queued");
      expect(await notes(agent)).toEqual([]);
      expect((await agent.harness.snapshot(InboxDoc, agent.workerId, ctx))?.items).toEqual([]);
    } finally {
      await agent.harness.close(ctx);
    }
  });

  it("writes the note once when a restart comes between it and the abort", async () => {
    const run = recording("railways");
    const agent = await scout(run.step, new ReopenableMemoryStorage());
    const failing = new Proxy(agent.harness, {
      get(target, key) {
        if (key === "conversation") {
          return async () => ({
            id: agent.workerId,
            admit: (...args: Parameters<Conversation["admit"]>) => agent.worker.admit(...args),
            abort: () => Promise.reject(new Error("Restarted.")),
          });
        }
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    await agent.assign("A", "history of railways");
    await run.started;
    const b = await agent.assign("B", "history of kites");
    await agent.begin("stop", { expectedAssignmentId: "A" });
    await expect(
      finishWorkerControl(failing, `bot:${agent.main.id}:stop`, ctx, { queue }),
    ).rejects.toThrow("Restarted.");
    await agent.harness.close(ctx);
    const reopened = await Harness.open(agent.storage, agent.options, ctx);
    try {
      await control(reopened).resume();
      expect(await settled(reopened, b)).toMatchObject({ status: "done" });
      const worker = (await reopened.conversation(agent.workerId, ctx))!;
      expect(await notes({ ...agent, worker })).toHaveLength(1);
      const places = order(run.asked.at(-1)!, "history of kites");
      expect(places).not.toContain(-1);
      expect(places).toEqual([...places].sort((x, y) => x - y));
    } finally {
      await reopened.close(ctx);
    }
  });

  it("leaves the note out when a reset waits, which takes the cancelled request away with it", async () => {
    const run = recording("railways");
    const agent = await scout(run.step);
    try {
      await agent.assign("A", "history of railways");
      await run.started;
      await agent.worker.submit({ type: "write", entry: { kind: "pi.reset", head: "self" } }, ctx);
      const b = await agent.assign("B", "history of kites");
      await agent.begin("stop", { expectedAssignmentId: "A" });
      await agent.finish("stop");
      expect(await settled(agent.harness, b)).toMatchObject({ status: "done" });
      expect(run.asked[0]!.join()).not.toContain("railways");
      expect(await notes(agent)).toEqual([]);
    } finally {
      await agent.harness.close(ctx);
    }
  });
});

describe("a stop does what it is asked, with no rules of its own (MIPI-184)", () => {
  type Call = Parameters<typeof tool>;
  /** One answer's tool call, or several calls in the same answer. */
  type Step = Call | { readonly together: readonly Call[] };

  /**
   * A parent with A running and B queued on Walker: MiPi with a purpose bot, or a purpose bot with its cobot. `turn`
   * sends one owner message and plays the parent's tool calls, one an answer; it returns each call's result.
   */
  async function walker(kind: "bot" | "cobot") {
    const names =
      kind === "bot"
        ? { list: "list_bots", stop: "stop_bot_run", message: "message_bot" }
        : { list: "list_cobots", stop: "stop_cobot_run", message: "message_cobot" };
    const started = Promise.withResolvers<void>();
    const results: string[] = [];
    /** `"done"` answers without a tool: what follows it plays in the next turn. */
    let script: (Step | "done" | (() => Promise<Step>))[] = [];
    const agent = await open(async ({ messages }, options) => {
      const text = lastText(messages);
      if (text.includes("work A")) {
        // A worker's own turn: its request names the work. The parent's results that quote it are tool results.
        if (messages.at(-1)?.role !== "toolResult") {
          started.resolve();
          return untilAborted(options?.signal);
        }
      } else if (messages.at(-1)?.role !== "toolResult" && text.includes("work ")) {
        return untilAborted(options?.signal);
      }
      if (messages.at(-1)?.role === "toolResult") results.push(text);
      const next = script.shift();
      if (next === undefined || next === "done") return say("Done.");
      const step = typeof next === "function" ? await next() : next;
      return Array.isArray(step)
        ? tool(...step)
        : fauxAssistantMessage(
            step.together.map(([name, args = {}]) => fauxToolCall(name, args)),
            { stopReason: "toolUse" },
          );
    });
    const { harness, main, profiles } = agent;
    const bot = (name: string) =>
      harness.commit(
        (tx) =>
          createBot(
            tx,
            { kind: "bot", name, purpose: "Study notes", profile: "default", createdBy: "owner" },
            profiles,
          ),
        ctx,
      );
    const parent = kind === "bot" ? main : (await harness.conversation(await bot("Porter"), ctx))!;
    const workerId =
      kind === "bot"
        ? await bot("Walker")
        : await harness.commit(
            (tx) =>
              createCobot(
                tx,
                parent.id,
                { name: "Walker", purpose: "Study notes", profile: "empty" },
                profiles,
              ),
            ctx,
          );
    const worker = (await harness.conversation(workerId, ctx))!;
    const assign = (id: string, from: number = parent.id) =>
      harness.commit(
        (tx) =>
          admitBotInput(
            tx,
            worker,
            {
              requestId: `bot:${from}:${id}`,
              sender: "Parent",
              text: `work ${id}`,
              hop: 1,
              destination: {
                kind: BOT_REPLY_KIND,
                conversationId: from,
                name: "Walker",
                hop: 1,
              },
              assignmentId: id,
            },
            Date.now(),
          ),
        ctx,
      );
    await assign("A");
    await started.promise;
    await assign("B");
    let turns = 0;
    return {
      ...agent,
      names,
      parent,
      workerId,
      assign,
      turn: async (...steps: typeof script) => {
        results.length = 0;
        script = steps;
        await send(parent, `web:turn-${turns++}`, "hello");
        return [...results];
      },
      stop: (args: Record<string, string | boolean>): Call => [
        names.stop,
        { name: "Walker", ...args },
      ],
      redirect: (id: string): Call => [
        names.message,
        { name: "Walker", text: "work R", mode: "redirect", expectedAssignmentId: id },
      ],
      /** Takes a queued assignment back, as its own door would. */
      withdraw: (id: string) =>
        harness.commit(async (tx) => {
          const { pending } = await tx.doc(Proactive);
          const taken = pending.find(({ assignmentId }) => assignmentId === id)!.submissionId;
          settleWithdrawn(tx, await takeQueuedInputs(tx, workerId, (queued) => queued === taken));
        }, ctx),
      /** What each finished or open control cancelled, oldest first. */
      cancelled: async () =>
        ((await harness.snapshot(WorkerControlDoc, ctx))?.records ?? []).map(
          ({ superseded }) => superseded,
        ),
      close: async () => {
        started.resolve();
        await harness.close(ctx);
      },
    };
  }

  for (const kind of ["bot", "cobot"] as const) {
    describe(`on a ${kind}`, () => {
      it("lists running and queued work with its text, only the caller's, then stops the one named", async () => {
        const agent = await walker(kind);
        try {
          await agent.assign("X", 999_999);
          const [list, stopped] = await agent.turn(
            [agent.names.list],
            agent.stop({ expectedAssignmentId: "A" }),
          );
          expect(list).toContain('- assignment A (active): \\"work A\\"');
          expect(list).toContain('- assignment B (queued): \\"work B\\"');
          expect(list).not.toContain("work X");
          expect(stopped).toContain("Stopped Walker's work from you.");
          expect(stopped).toContain("Your other work there goes on: B.");
          expect(await agent.cancelled()).toEqual([["A"]]);
        } finally {
          await agent.close();
        }
      });

      it.each<[Record<string, string | boolean>, string[]]>([
        [{ expectedAssignmentId: "B" }, ["B"]],
        [{ all: true }, ["A", "B"]],
      ])("gives the list when none is named, and takes %o in the same turn", async (pick, ids) => {
        const agent = await walker(kind);
        try {
          const [asked, stopped] = await agent.turn(agent.stop({}), agent.stop(pick));
          expect(asked).toContain("Nothing was stopped yet: Walker has 2 assignments from you.");
          expect(asked).toContain("Work out from the conversation which the owner means");
          expect(asked).toContain("- A (running)");
          expect(asked).toContain("- B (queued)");
          expect(stopped).toContain("Stopped Walker's work from you.");
          expect(await agent.cancelled()).toEqual([ids]);
        } finally {
          await agent.close();
        }
      });

      it("stops everything from the first call", async () => {
        const agent = await walker(kind);
        try {
          const [stopped] = await agent.turn(agent.stop({ all: true }));
          expect(stopped).toContain("Stopped Walker's work from you.");
          expect(await agent.cancelled()).toEqual([["A", "B"]]);
        } finally {
          await agent.close();
        }
      });

      it("stops two of three in one turn, and leaves the third running", async () => {
        const agent = await walker(kind);
        try {
          await agent.assign("C");
          await agent.turn(
            agent.stop({ expectedAssignmentId: "B" }),
            agent.stop({ expectedAssignmentId: "C" }),
          );
          expect(await agent.cancelled()).toEqual([["B"], ["C"]]);
          const live = (await agent.harness.snapshot(LiveDoc, agent.workerId, ctx))?.run?.inputs;
          expect(live).toHaveLength(1);
        } finally {
          await agent.close();
        }
      });

      it("drops one of two answered together by telling the bot, and the rest goes on", async () => {
        const agent = await walker(kind);
        try {
          await agent.assign("C");
          await agent.turn(agent.stop({ expectedAssignmentId: "A" }));
          const inputs = async () =>
            (await agent.harness.snapshot(LiveDoc, agent.workerId, ctx))?.run?.inputs ?? [];
          await eventually(async () => (await inputs()).length === 2, "B and C to run together");
          await agent.assign("D");
          const running = await inputs();
          const [merged, steered] = await agent.turn(agent.stop({ expectedAssignmentId: "B" }), [
            agent.names.message,
            {
              name: "Walker",
              text: "Drop work B, finish the rest",
              mode: "steer",
              expectedAssignmentId: "B",
            },
          ]);
          expect(merged).toContain("message Walker with mode steer");
          // Named, since a Redirect gets this text too, and the message tools have no `all`.
          expect(merged).toContain("Use the stop tool with all set to true only if");
          expect(steered).toContain("Steered Walker's work");
          // The run goes on with the message on its way to it, and D still waits behind it.
          expect(await agent.cancelled()).toEqual([["A"]]);
          expect(await inputs()).toEqual(running);
          const waiting = queuedInputs(
            await agent.harness.snapshot(InboxDoc, agent.workerId, ctx),
          ).map(({ mode, text }) => [mode, text]);
          expect(waiting).toEqual([
            ["followUp", expect.stringContaining("work D")],
            ["steer", expect.stringContaining("Drop work B, finish the rest")],
          ]);
        } finally {
          await agent.close();
        }
      });

      it("stops work answered together as one with all, in the same turn", async () => {
        const agent = await walker(kind);
        try {
          await agent.assign("C");
          await agent.turn(agent.stop({ expectedAssignmentId: "A" }));
          // B and C, queued behind A, start as one run.
          await eventually(
            async () =>
              (await agent.harness.snapshot(LiveDoc, agent.workerId, ctx))?.run?.inputs.length ===
              2,
            "B and C to run together",
          );
          const [merged, stopped] = await agent.turn(
            agent.stop({ expectedAssignmentId: "B" }),
            agent.stop({ all: true }),
          );
          expect(merged).toContain("Walker answers several of these together");
          expect(merged).toContain("- B (running, answered together with C)");
          expect(stopped).toContain("Stopped Walker's work from you.");
          expect(await agent.cancelled()).toEqual([["A"], ["B", "C"]]);
        } finally {
          await agent.close();
        }
      });

      it("never holds up a Redirect of one of several", async () => {
        const agent = await walker(kind);
        try {
          const [redirected] = await agent.turn(agent.redirect("A"));
          expect(redirected).toContain("Redirected Walker to the new work.");
          expect(await agent.cancelled()).toEqual([["A"]]);
        } finally {
          await agent.close();
        }
      });
    });
  }

  it("lists a finished, undelivered answer beside the open work, which all drops too", async () => {
    const run = hangsOn("work A");
    const agent = await scout(run.step);
    try {
      await settled(agent.harness, await agent.assign("F", "work F"));
      await agent.assign("A", "work A");
      await run.started;
      await agent.assign("B", "work B");
      const open = await agent.harness.commit(
        (tx) => openAssignments(tx, agent.workerId, agent.main.id),
        ctx,
      );
      expect(open.map(({ id, state }) => [id, state])).toEqual([
        ["A", "running"],
        ["B", "queued"],
      ]);
      const assignments = [{ id: "A" }, { id: "B" }, { id: "F", state: "finished" }];
      expect(await agent.begin("vague", {})).toMatchObject({ kind: "choose", assignments });
      expect(await agent.begin("all", { all: true })).toMatchObject({
        kind: "begun",
        record: { superseded: ["A", "B"], dropped: ["F"] },
      });
      await agent.finish("all");
    } finally {
      await agent.harness.close(ctx);
    }
  });
});

/** The owner's own message to a chat, as the web sends one that waits. */
const typed = (chat: Conversation, text: string) =>
  chat.submit(
    {
      type: "input",
      requestId: `web:${text}`,
      content: stampInput("jerome", text, undefined, Date.now()),
      whenBusy: "followUp",
    },
    ctx,
  );

/** The notes about stopped work in a chat, as its model reads them. */
const stopNotes = async (chat: Conversation) =>
  (await chat.entries({}, 100, undefined, ctx)).items
    .filter(({ kind }) => kind === WORK_CANCELLED_KIND)
    .map(({ model }) => JSON.stringify(model));

describe.each(["bot", "cobot"] as const)("the owner's own Stop on a %s (MIPI-157 PR 4)", (kind) => {
  const start = async (hanging: string, storage?: MemoryStorage) => {
    const run = hangsOn(hanging);
    const agent = await scout(run.step, storage, kind);
    return { ...agent, started: run.started, runs: control(agent.harness) };
  };

  it("ends all the parent's work from the parent's chat, gives the unread message back, and tells the parent", async () => {
    const agent = await start("railways");
    const { harness, main, worker, workerId, runs } = agent;
    try {
      const a = await agent.assign("A", "history of railways");
      await agent.started;
      const b = await agent.assign("B", "history of kites");
      const unread = await typed(worker, "Make it short");
      // Someone else's, which its sender can't take back: it stays, and runs next.
      const relay = await worker.submit(
        {
          type: "input",
          requestId: "relay:keep",
          content: "relay task",
          whenBusy: "followUp",
          onAbort: "keep",
        },
        ctx,
      );
      expect(await runs.stopWorker(worker, main.id, "stop-1")).toEqual(["Make it short"]);
      for (const id of [a, b, unread.id]) {
        expect(await settled(harness, id)).toMatchObject({
          status: "unanswered",
          reason: "aborted",
        });
      }
      expect((await relay.wait(ctx)).status).toBe("done");
      await harness.waitForIdle(ctx);
      // One note each: the bot's model leaves the work alone, and the parent waits for nothing.
      const [forWorker, ...moreForWorker] = await stopNotes(worker);
      expect(moreForWorker).toEqual([]);
      expect(forWorker).toContain("was cancelled before you finished it");
      expect(forWorker).toContain("history of railways");
      expect(forWorker).not.toContain("Make it short");
      const [forParent, ...moreForParent] = await stopNotes(main);
      expect(moreForParent).toEqual([]);
      expect(forParent).toContain("The owner stopped work you handed Scout");
      expect(forParent).toContain("history of railways");
      expect(forParent).toContain("history of kites");
      // The note starts no turn: nothing in the parent's chat but the note.
      expect(
        (await main.entries({}, 100, undefined, ctx)).items.map((entry) => entry.kind),
      ).toEqual(expect.not.arrayContaining(["pi.assistant"]));
      // Stopped once, counted once, still there, and nothing goes to the parent later.
      expect((await harness.snapshot(Halts, workerId, ctx))?.count).toBe(1);
      expect((await harness.snapshot(Bots, ctx))?.archived ?? {}).toEqual({});
      await agent.reconcile();
      expect(await agent.replies()).toEqual([]);

      // A retried command stops nothing new and gives the same text back.
      const c = await agent.assign("C", "history of railways again");
      expect(await runs.stopWorker(worker, main.id, "stop-1")).toEqual(["Make it short"]);
      expect((await harness.snapshot(LiveDoc, workerId, ctx))?.run?.inputs).toEqual([c]);
      expect(await stopNotes(main)).toHaveLength(1);
    } finally {
      await harness.close(ctx);
    }
  });

  it("ends the owner's own message too when one run answers both", async () => {
    const agent = await start("railways");
    const { harness, main, worker, runs } = agent;
    try {
      await typed(worker, "history of railways, for me");
      await agent.started;
      const a = await agent.assign("A", "history of kites");
      // Joined to the live run, as a message read between two steps is.
      await harness.commit(async (tx) => {
        const live = await tx.doc(LiveDoc, worker.id);
        live.run!.inputs = [...live.run!.inputs, a];
        const inbox = await tx.doc(InboxDoc, worker.id);
        inbox.items.splice(0, inbox.items.length);
      }, ctx);
      expect(await runs.stopWorker(worker, main.id, "stop-1")).toEqual([]);
      expect(await settled(harness, a)).toMatchObject({ reason: "aborted" });
      await harness.waitForIdle(ctx);
      expect((await harness.snapshot(LiveDoc, worker.id, ctx))?.run).toBeUndefined();
      expect((await stopNotes(main))[0]).toContain("history of kites");
    } finally {
      await harness.close(ctx);
    }
  });

  it("tells the bot that the other message it answered was stopped too, only when there was one (MIPI-196)", async () => {
    const OTHER = "the other message you were answering";
    const agent = await start("railways");
    const { harness, worker, workerId, runs } = agent;
    /** Puts an input that waits into the live run, as a message read between two steps is. */
    const join = (id: number) =>
      harness.commit(async (tx) => {
        const live = await tx.doc(LiveDoc, workerId);
        live.run!.inputs = [...live.run!.inputs, id as SubmissionId];
        const inbox = await tx.doc(InboxDoc, workerId);
        inbox.items.splice(0, inbox.items.length);
      }, ctx);
    const lastNote = async () => (await stopNotes(worker)).at(0);
    try {
      await agent.assign("A", "history of railways");
      await agent.started;
      await runs.stop(worker, "alone");
      expect(await lastNote()).toContain("history of railways");
      expect(await lastNote()).not.toContain(OTHER);

      const busy = async (text: string) => {
        await agent.assign(text, `history of railways, ${text}`);
        for (;;) {
          if ((await harness.snapshot(LiveDoc, workerId, ctx))?.run !== undefined) return;
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      };
      await busy("second");
      await join((await typed(worker, "how are you?")).id);
      await runs.stop(worker, "both");
      expect(await lastNote()).toContain("second");
      expect(await lastNote()).toContain(OTHER);

      // Another parent's work is named, so nothing is left to add.
      await busy("third");
      const other = await harness.commit(
        (tx) =>
          createBot(
            tx,
            {
              kind: "bot",
              name: "Planner",
              purpose: "Plans",
              profile: "empty",
              createdBy: "owner",
            },
            agent.profiles,
          ),
        ctx,
      );
      await join(
        await harness.commit(
          (tx) =>
            admitBotInput(
              tx,
              worker,
              {
                requestId: `bot:${other}:kites`,
                sender: "Planner",
                text: "history of kites",
                hop: 1,
                assignmentId: "K",
                destination: { kind: BOT_REPLY_KIND, conversationId: other, name: "Scout", hop: 1 },
              },
              Date.now(),
            ),
          ctx,
        ),
      );
      await runs.stop(worker, "two parents");
      expect(await lastNote()).toContain("third");
      expect(await lastNote()).toContain("history of kites");
      expect(await lastNote()).not.toContain(OTHER);

      // A parent's own Stop cancels nothing of the owner's.
      await busy("fourth");
      await join((await typed(worker, "and now?")).id);
      await agent.begin("own", { expectedAssignmentId: "fourth" });
      await agent.finish("own");
      expect(await lastNote()).toContain("fourth");
      expect(await lastNote()).not.toContain(OTHER);
    } finally {
      await harness.close(ctx);
    }
  });

  it("takes out only the parent's waiting work while the bot does something else", async () => {
    const agent = await start("railways");
    const { harness, main, worker, workerId, runs } = agent;
    try {
      const own = await typed(worker, "history of railways, for me");
      await agent.started;
      const a = await agent.assign("A", "history of kites");
      const unread = await typed(worker, "And make it short");
      expect(await runs.stopWorker(worker, main.id, "stop-1")).toEqual([]);
      expect(await settled(harness, a)).toMatchObject({ reason: "aborted" });
      // The owner's run and unread message stay, and nothing was halted there.
      expect((await harness.snapshot(LiveDoc, workerId, ctx))?.run?.inputs).toEqual([own.id]);
      expect((await harness.snapshot(InboxDoc, workerId, ctx))?.items.map(({ id }) => id)).toEqual([
        unread.id,
      ]);
      expect((await harness.snapshot(Halts, workerId, ctx))?.count ?? 0).toBe(0);
      expect(await stopNotes(worker)).toEqual([]);
      expect((await stopNotes(main))[0]).toContain("history of kites");
    } finally {
      await harness.close(ctx);
    }
  });

  it("stops nothing when the work finished first, and its answer still arrives", async () => {
    const agent = await start("railways");
    const { harness, main, worker, runs } = agent;
    try {
      await settled(harness, await agent.assign("A", "history of kites"));
      await harness.waitForIdle(ctx);
      expect(await runs.stopWorker(worker, main.id, "stop-1")).toEqual([]);
      expect(await stopNotes(main)).toEqual([]);
      await agent.reconcile();
      expect((await agent.replies()).map(({ assignmentId }) => assignmentId)).toEqual(["A"]);
      expect((await harness.snapshot(RunControlDoc, ctx))?.stops[0]?.phase).toBe("done");
    } finally {
      await harness.close(ctx);
    }
  });

  it("ends only what the bot is doing from its own chat: what waits behind it runs, and the parent knows both", async () => {
    const agent = await start("railways");
    const { harness, main, worker, workerId, runs } = agent;
    try {
      const a = await agent.assign("A", "history of railways");
      await agent.started;
      const b = await agent.assign("B", "history of kites");
      await typed(worker, "Make it short");
      expect(await runs.stop(worker, "stop-1")).toEqual(["Make it short"]);
      expect(await settled(harness, a)).toMatchObject({ reason: "aborted" });
      expect(await settled(harness, b)).toMatchObject({ status: "done" });
      await harness.waitForIdle(ctx);
      expect(await stopNotes(worker)).toHaveLength(1);
      const [note] = await stopNotes(main);
      expect(note).toContain("history of railways");
      expect(note).not.toContain("history of kites");
      expect(note).toContain("Your other work there goes on: B.");
      expect((await harness.snapshot(Halts, workerId, ctx))?.count).toBe(1);
      // Only the answer to what went on reaches the parent.
      await agent.reconcile();
      expect((await agent.replies()).map(({ assignmentId }) => assignmentId)).toEqual(["B"]);
    } finally {
      await harness.close(ctx);
    }
  });

  it("still ends the parent's waiting work when pressed while the bot is being stopped (#228 review)", async () => {
    const agent = await start("railways");
    const { harness, main, worker, workerId, runs } = agent;
    try {
      const own = await typed(worker, "history of railways, for me");
      await agent.started;
      const a = await agent.assign("A", "more history of railways");
      const [first, second] = [
        runs.stop(worker, "stop-1"),
        runs.stopWorker(worker, main.id, "stop-2"),
      ];
      await Promise.all([first, second]);
      for (const id of [own.id, a]) {
        expect(await settled(harness, id)).toMatchObject({ reason: "aborted" });
      }
      await harness.waitForIdle(ctx);
      expect((await harness.snapshot(LiveDoc, workerId, ctx))?.run).toBeUndefined();
      expect(await stopNotes(main)).toHaveLength(1);
    } finally {
      await harness.close(ctx);
    }
  });

  it.each([undefined, "R"])(
    "finishes a parent's Stop or Redirect it meets halfway, note and all (replacement: %s, #228 review)",
    async (replacement) => {
      const agent = await start("railways");
      const { harness, main, worker, workerId, runs } = agent;
      try {
        const a = await agent.assign("A", "history of railways");
        await agent.started;
        const b = await agent.assign("B", "history of kites");
        // Stored by the parent's tool, which hasn't had its turn to abort the run yet.
        await agent.begin("control", { expectedAssignmentId: "A" }, replacement);
        expect(await runs.stop(worker, "stop-1")).toEqual([]);
        expect(await settled(harness, a)).toMatchObject({ reason: "aborted" });
        expect(await settled(harness, b)).toMatchObject({ status: "done" });
        const record = await agent.finish("control");
        expect(record?.phase).toBe("done");
        if (replacement !== undefined) {
          expect(await settled(harness, record!.submission!)).toMatchObject({ status: "done" });
        }
        await harness.waitForIdle(ctx);
        const notes = await stopNotes(worker);
        expect(notes).toHaveLength(1);
        expect(notes[0]).toContain("history of railways");
        // The parent stopped it itself, and its tool says so.
        expect(await stopNotes(main)).toEqual([]);
        // The owner's Stop counts by itself: something allowed since the parent's ends with it.
        expect((await harness.snapshot(Halts, workerId, ctx))?.count).toBe(2);
      } finally {
        await harness.close(ctx);
      }
    },
  );

  it("is the ordinary Stop when the run answers no parent", async () => {
    const agent = await start("railways");
    const { harness, main, worker, workerId, runs } = agent;
    try {
      const own = await typed(worker, "history of railways, for me");
      await agent.started;
      const b = await agent.assign("B", "history of kites");
      expect(await runs.stop(worker, "stop-1")).toEqual([]);
      expect(await settled(harness, own.id)).toMatchObject({ reason: "aborted" });
      expect(await settled(harness, b)).toMatchObject({ status: "done" });
      // The note of an ordinary Stop (MIPI-196), not one about cancelled work.
      expect(await stopNotes(worker)).toEqual([expect.stringContaining(STOPPED_NOTE)]);
      expect(await stopNotes(main)).toEqual([]);
      expect((await harness.snapshot(Halts, workerId, ctx))?.count).toBe(1);
    } finally {
      await harness.close(ctx);
    }
  });

  it.each(["before", "after"] as const)(
    "finishes once when a restart comes %s the abort",
    async (when) => {
      const agent = await start("railways", new ReopenableMemoryStorage());
      const { harness, main, worker, workerId } = agent;
      const failing = new Proxy(harness, {
        get(target, key) {
          if (key === "conversation") {
            return async (id: ConversationId) => {
              if (id !== workerId) return target.conversation(id, ctx);
              return {
                id,
                admit: (...args: Parameters<Conversation["admit"]>) => worker.admit(...args),
                abort: async () => {
                  if (when === "after") await worker.abort(ctx);
                  throw new Error("Restarted.");
                },
              };
            };
          }
          const value: unknown = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const a = await agent.assign("A", "history of railways");
      await agent.started;
      const b = await agent.assign("B", "history of kites");
      await typed(worker, "Make it short");
      await expect(control(failing).stop(worker, "stop-1")).rejects.toThrow("Restarted.");
      await harness.close(ctx);
      const reopened = await Harness.open(agent.storage, agent.options, ctx);
      try {
        const runs = control(reopened);
        await runs.resume();
        const again = (await reopened.conversation(workerId, ctx))!;
        expect(await settled(reopened, a)).toMatchObject({ reason: "aborted" });
        expect(await settled(reopened, b)).toMatchObject({ status: "done" });
        await reopened.waitForIdle(ctx);
        expect(await stopNotes(again)).toHaveLength(1);
        expect(await stopNotes((await reopened.conversation(main.id, ctx))!)).toHaveLength(1);
        // The command, sent again after the reconnect, still gives the text back.
        expect(await runs.stop(again, "stop-1")).toEqual(["Make it short"]);
        expect((await reopened.snapshot(RunControlDoc, ctx))?.stops[0]?.phase).toBe("done");
      } finally {
        await reopened.close(ctx);
      }
    },
  );

  it("leaves what waits to the next start while MiPi is paused", async () => {
    const agent = await start("railways");
    const { harness, worker, runs } = agent;
    try {
      const a = await agent.assign("A", "history of railways");
      await agent.started;
      const b = await agent.assign("B", "history of kites");
      await agent.pause(true);
      await runs.stop(worker, "stop-1");
      expect(await settled(harness, a)).toMatchObject({ reason: "aborted" });
      expect(
        (await harness.snapshot(InboxDoc, worker.id, ctx))?.items.some(({ id }) => id === b),
      ).toBe(true);
      await agent.pause(false);
      await runs.resume();
      expect(await settled(harness, b)).toMatchObject({ status: "done" });
    } finally {
      await harness.close(ctx);
    }
  });
});

describe("a bot that works for several parents (MIPI-177)", () => {
  /**
   * Scout, answering MiPi's assignment M and one of each `others` in one run: they waited together behind work that was
   * stopped. Work that says "hang" goes on until it is aborted.
   */
  const shared = async (others: readonly string[] = ["Planner"], storage?: MemoryStorage) => {
    const asked: string[][] = [];
    const agent = await scout(
      async ({ messages }, options) => {
        asked.push(allText(messages));
        const text = lastText(messages);
        return text.includes("hang")
          ? untilAborted(options?.signal)
          : say(`Answer to ${text.slice(0, 60)}`);
      },
      storage,
      "bot",
    );
    const { harness, profiles, worker, workerId } = agent;
    const parents: Conversation[] = [];
    for (const name of others) {
      const id = await harness.commit(
        (tx) =>
          createBot(
            tx,
            { kind: "bot", name, purpose: "Plans", profile: "empty", createdBy: "owner" },
            profiles,
          ),
        ctx,
      );
      parents.push((await harness.conversation(id, ctx))!);
    }
    const from = (
      parent: Conversation,
      id: string,
      text: string,
      mode: "followUp" | "steer" = "followUp",
    ) =>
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
                name: "Scout",
                hop: 1,
              },
              mode,
              assignmentId: id,
              expectedAssignmentId: id,
            },
            Date.now(),
          ),
        ctx,
      );
    await agent.assign("first", "hang on first");
    await eventually(async () => asked.length === 1, "the first work");
    const mine = await agent.assign("M", "hang on railways");
    const theirs: number[] = [];
    for (const [at, parent] of parents.entries()) {
      theirs.push(await from(parent, `P${at}`, `hang on kites ${at}`));
    }
    await agent.begin("stop-first", { expectedAssignmentId: "first" });
    await agent.finish("stop-first");
    await eventually(async () => asked.length === 2, "the shared run");
    const live = async () => (await harness.snapshot(LiveDoc, workerId, ctx))?.run?.inputs;
    expect(await live()).toEqual([mine, ...theirs]);
    return { ...agent, asked, parents, from, mine, theirs, live };
  };
  const planner = ({ parents }: { parents: Conversation[] }) => parents[0]!;
  /** Fails where the harness would restart: before or after the abort lands. */
  const restarting = (harness: Harness, worker: Conversation, when: "before" | "after") =>
    new Proxy(harness, {
      get(target, key) {
        if (key === "conversation") {
          return async (id: ConversationId) =>
            id !== worker.id
              ? target.conversation(id, ctx)
              : {
                  id,
                  admit: (...args: Parameters<Conversation["admit"]>) => worker.admit(...args),
                  abort: async () => {
                    if (when === "after") await worker.abort(ctx);
                    throw new Error("Restarted.");
                  },
                };
        }
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

  it("shows each parent only its own work, and lets it steer or stop nothing else", async () => {
    const agent = await shared();
    const { harness, main, workerId, from, live } = agent;
    try {
      const before = await live();
      const read = <T>(work: (tx: Parameters<typeof activeAssignmentIds>[0]) => Promise<T>) =>
        harness.commit(work, ctx);
      expect(await read((tx) => activeAssignmentsFrom(tx, workerId, main.id))).toEqual(["M"]);
      expect(await read((tx) => activeAssignmentsFrom(tx, workerId, planner(agent).id))).toEqual([
        "P0",
      ]);
      // The bot itself is on both.
      expect(await read((tx) => activeAssignmentIds(tx, workerId))).toEqual(["M", "P0"]);
      expect(
        (await read((tx) => openAssignments(tx, workerId, planner(agent).id))).map(({ id }) => id),
      ).toEqual(["P0"]);
      await expect(from(planner(agent), "M", "do kites instead", "steer")).rejects.toThrow(
        "already finished or changed",
      );
      await expect(agent.assign("P0", "do railways instead", "steer")).rejects.toThrow(
        "already finished or changed",
      );
      for (const replacement of [undefined, "R"]) {
        expect(await agent.begin("theirs", { expectedAssignmentId: "P0" }, replacement)).toEqual({
          kind: "stale",
        });
      }
      expect(await live()).toEqual(before);
    } finally {
      await harness.close(ctx);
    }
  });

  it.each([undefined, "R"])(
    "tells the other parent once when a run they share is ended, and doesn't start its work again (replacement: %s)",
    async (replacement) => {
      const agent = await shared();
      const { harness, main, worker, from, theirs, asked } = agent;
      try {
        const other = planner(agent);
        // Sent just before: a correction of the work that ends, and separate work, which goes on.
        const steer = await from(other, "P0", "only red kites", "steer");
        const later = await from(other, "P-later", "count boats");
        const runs = asked.length;
        await agent.begin("own", { expectedAssignmentId: "M" }, replacement);
        const record = await agent.finish("own");
        expect(record?.phase).toBe("done");
        for (const id of [...theirs, steer]) {
          expect(await settled(harness, id)).toMatchObject({
            status: "unanswered",
            reason: "aborted",
          });
        }
        expect(await settled(harness, later)).toMatchObject({ status: "done" });
        await harness.waitForIdle(ctx);
        const [note, ...more] = await stopNotes(other);
        expect(more).toEqual([]);
        expect(note).toContain("Work you handed Scout ended before it was finished");
        expect(note).toContain(`MiPi ${replacement === undefined ? "stopped" : "replaced"} that`);
        expect(note).toContain("hang on kites 0");
        expect(note).toContain("Your other work there goes on: P-later.");
        // Never what the other parent's work was.
        expect(note).not.toContain("railways");
        // The one that stopped it hears of it from its tool.
        expect(await stopNotes(main)).toEqual([]);
        // The bot's model is told that both are off.
        const forWorker = (await stopNotes(worker)).find((text) => text.includes("railways"));
        expect(forWorker).toContain("hang on railways");
        expect(forWorker).toContain("hang on kites 0");
        expect(asked.slice(runs).flat().join()).not.toContain("only red kites");
        await agent.reconcile();
        expect((await agent.replies()).map(({ assignmentId }) => assignmentId)).not.toContain("P0");
        await agent.finish("own");
        expect(await stopNotes(other)).toHaveLength(1);
      } finally {
        await harness.close(ctx);
      }
    },
  );

  it("tells every other parent of a run that three share", async () => {
    const agent = await shared(["Planner", "Writer"]);
    try {
      await agent.begin("own", { expectedAssignmentId: "M" });
      await agent.finish("own");
      const [planned, written] = await Promise.all(agent.parents.map(stopNotes));
      expect(planned).toEqual([expect.stringContaining("hang on kites 0")]);
      expect(planned![0]).not.toContain("kites 1");
      expect(written).toEqual([expect.stringContaining("hang on kites 1")]);
    } finally {
      await agent.harness.close(ctx);
    }
  });

  it("writes no note twice when it is cut off between two of them", async () => {
    const agent = await shared(["Planner", "Writer"]);
    const { harness, main } = agent;
    try {
      const [first, second] = agent.parents;
      await agent.begin("own", { expectedAssignmentId: "M" });
      const failing = new Proxy(harness, {
        get(target, key) {
          if (key === "conversation") {
            return async (id: ConversationId) =>
              id !== second!.id
                ? target.conversation(id, ctx)
                : { id, admit: () => Promise.reject(new Error("Cut off.")) };
          }
          const value: unknown = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      await expect(
        finishWorkerControl(failing, `bot:${main.id}:own`, ctx, { queue }),
      ).rejects.toThrow("Cut off.");
      expect(await stopNotes(first!)).toHaveLength(1);
      expect(await stopNotes(second!)).toEqual([]);
      await control(harness).resume();
      expect(await stopNotes(first!)).toHaveLength(1);
      expect(await stopNotes(second!)).toHaveLength(1);
    } finally {
      await harness.close(ctx);
    }
  });

  it("tells the other parent too when the owner stops the bot from one parent's chat", async () => {
    const agent = await shared();
    const { harness, main, worker, from, theirs, asked } = agent;
    try {
      const other = planner(agent);
      const mine = await agent.assign("M-later", "count trains");
      const steer = await from(other, "P0", "only red kites", "steer");
      const later = await from(other, "P-later", "count boats");
      const runs = asked.length;
      await control(harness).stopWorker(worker, main.id, "stop-1");
      // All MiPi has there, and of the other's only what the run was on.
      for (const id of [mine, steer, ...theirs]) {
        expect(await settled(harness, id)).toMatchObject({ reason: "aborted" });
      }
      expect(await settled(harness, later)).toMatchObject({ status: "done" });
      await harness.waitForIdle(ctx);
      const [note, ...more] = await stopNotes(other);
      expect(more).toEqual([]);
      expect(note).toContain("The owner stopped work you handed Scout");
      expect(note).toContain("hang on kites 0");
      expect(note).toContain("Your other work there goes on: P-later.");
      expect(note).not.toContain("railways");
      expect(await stopNotes(main)).toHaveLength(1);
      expect(
        asked
          .slice(runs)
          .map((texts) => texts.at(-1))
          .join(),
      ).not.toContain("only red kites");
      await agent.reconcile();
      expect((await agent.replies()).map(({ assignmentId }) => assignmentId)).toEqual(["P-later"]);
    } finally {
      await harness.close(ctx);
    }
  });

  it.each([undefined, "R"])(
    "finishes the parent's own Stop or Redirect when the owner stops it from that chat meanwhile (replacement: %s)",
    async (replacement) => {
      const agent = await shared();
      const { harness, main, worker, workerId, mine, theirs, live } = agent;
      try {
        const other = planner(agent);
        const unread = await typed(worker, "Make it short");
        // Stored by the parent's tool, which hasn't had its turn to abort the run yet.
        await agent.begin("own", { expectedAssignmentId: "M" }, replacement);
        const halts = async () => (await harness.snapshot(Halts, workerId, ctx))?.count ?? 0;
        const before = await halts();
        // Back only once the run has ended, with the owner's unread message, as any Stop of that run.
        expect(await control(harness).stopWorker(worker, main.id, "stop-1")).toEqual([
          "Make it short",
        ]);
        expect(await live()).toBeUndefined();
        expect(await halts()).toBe(before + 1);
        for (const id of [mine, unread.id, ...theirs]) {
          expect(await settled(harness, id)).toMatchObject({ reason: "aborted" });
        }
        await agent.finish("own");
        await harness.waitForIdle(ctx);
        expect(await live()).toBeUndefined();
        expect(await stopNotes(other)).toHaveLength(1);
        expect(await agent.reconcile().then(agent.replies)).toEqual([]);
      } finally {
        await harness.close(ctx);
      }
    },
  );

  it("leaves the other parent's run alone when the owner stops work that only waits behind it", async () => {
    const agent = await shared();
    const { harness, worker, live } = agent;
    try {
      const other = planner(agent);
      const before = await live();
      const id = await agent.from(agent.main, "W", "count trains");
      const third = await harness.commit(
        (tx) =>
          createBot(
            tx,
            { kind: "bot", name: "Writer", purpose: "Texts", profile: "empty", createdBy: "owner" },
            agent.profiles,
          ),
        ctx,
      );
      const writer = (await harness.conversation(third, ctx))!;
      const waiting = await agent.from(writer, "T", "count planes");
      await control(harness).stopWorker(worker, writer.id, "stop-1");
      expect(await settled(harness, waiting)).toMatchObject({ reason: "aborted" });
      expect(await live()).toEqual(before);
      expect(await stopNotes(other)).toEqual([]);
      expect(
        (await workerPending(harness, worker.id)).map((input) => input.submissionId),
      ).toContain(id);
    } finally {
      await harness.close(ctx);
    }
  });

  it("says nothing to a parent that stopped its own part at the same time", async () => {
    const agent = await shared();
    const { harness, main, workerId } = agent;
    try {
      const other = planner(agent);
      await agent.begin("own", { expectedAssignmentId: "M" });
      const requestId = `bot:${other.id}:own`;
      await harness.commit(
        (tx) =>
          beginWorkerControl(
            tx,
            { requestId, kind: "stop", parent: other.id, worker: workerId },
            Date.now(),
          ),
        ctx,
      );
      await Promise.all([
        agent.finish("own"),
        finishWorkerControl(harness, requestId, ctx, { queue }),
      ]);
      expect(await agent.live()).toBeUndefined();
      expect(await stopNotes(other)).toEqual([]);
      expect(await stopNotes(main)).toEqual([]);
      // Only the first of the two found the run: its note names the work of both, or the model would answer the other's.
      const forWorker = (await stopNotes(agent.worker)).filter((text) => !text.includes("first"));
      expect(forWorker).toHaveLength(1);
      expect(forWorker[0]).toContain("hang on railways");
      expect(forWorker[0]).toContain("hang on kites 0");
    } finally {
      await harness.close(ctx);
    }
  });

  it.each(["before", "after"] as const)(
    "tells the other parent once when a restart comes %s the abort",
    async (when) => {
      const agent = await shared(["Planner"], new ReopenableMemoryStorage());
      const { harness, main, worker, theirs, asked } = agent;
      const other = planner(agent).id;
      await agent.begin("own", { expectedAssignmentId: "M" });
      await expect(
        finishWorkerControl(restarting(harness, worker, when), `bot:${main.id}:own`, ctx, {
          queue,
        }),
      ).rejects.toThrow("Restarted.");
      await harness.close(ctx);
      const reopened = await Harness.open(agent.storage, agent.options, ctx);
      try {
        await control(reopened).resume();
        await control(reopened).resume();
        await reopened.waitForIdle(ctx);
        expect(await settled(reopened, theirs[0]!)).toMatchObject({ reason: "aborted" });
        expect(await stopNotes((await reopened.conversation(other, ctx))!)).toHaveLength(1);
        expect(await stopNotes((await reopened.conversation(main.id, ctx))!)).toEqual([]);
        expect(asked.length).toBeLessThanOrEqual(3);
        // What it marked to outlast the abort is listed once, also when a restart had it marked again.
        const kept = (await reopened.snapshot(WorkerControlDoc, ctx))!.records.at(-1)?.kept ?? [];
        expect(new Set(kept).size).toBe(kept.length);
      } finally {
        await reopened.close(ctx);
      }
    },
  );

  it.each([undefined, "before", "after"] as const)(
    "ends the owner's Stop for both parents before what waits starts, once (restart: %s the abort)",
    async (when) => {
      const agent = await shared(["Planner"], new ReopenableMemoryStorage());
      const { harness, main, worker, workerId, asked } = agent;
      const other = planner(agent).id;
      const waiting = await agent.assign("W", "count boats");
      const resumed = async (chat: Conversation) =>
        (await chat.entries({}, 100, undefined, ctx)).items.filter(
          ({ kind }) => kind === QUEUE_RESUMED_KIND,
        ).length;
      const before = await resumed(worker);
      let current = harness;
      try {
        if (when === undefined) {
          // The second parent's part is held up: what waits must not start meanwhile.
          let early = false;
          const slow = new Proxy(harness, {
            get(target, key) {
              if (key === "conversation") {
                return async (id: ConversationId) => {
                  if (id === other) {
                    await new Promise((resolve) => setTimeout(resolve, 100));
                    early ||= asked.some((texts) => texts.at(-1)?.includes("count boats"));
                  }
                  return target.conversation(id, ctx);
                };
              }
              const value: unknown = Reflect.get(target, key, target);
              return typeof value === "function" ? value.bind(target) : value;
            },
          });
          await control(slow).stop(worker, "stop-1");
          expect(early).toBe(false);
        } else {
          await expect(
            control(restarting(harness, worker, when)).stop(worker, "stop-1"),
          ).rejects.toThrow("Restarted.");
          await harness.close(ctx);
          current = await Harness.open(agent.storage, agent.options, ctx);
          await control(current).resume();
        }
        expect(await settled(current, waiting)).toMatchObject({ status: "done" });
        await current.waitForIdle(ctx);
        expect(await resumed((await current.conversation(workerId, ctx))!)).toBe(before + 1);
        for (const [id, own, not] of [
          [main.id, "railways", "kites"],
          [other, "kites 0", "railways"],
        ] as const) {
          const notes = await stopNotes((await current.conversation(id, ctx))!);
          expect(notes).toHaveLength(1);
          expect(notes[0]).toContain("The owner stopped work you handed Scout");
          expect(notes[0]).toContain(own);
          expect(notes[0]).not.toContain(not);
        }
      } finally {
        await current.close(ctx);
      }
    },
  );
});

describe("what bots are doing for one another (MIPI-157 PR 4)", () => {
  const list = (harness: Harness) => harness.commit((tx) => readWorkers(tx), ctx);

  it("drops an archived bot at once, and keeps the task's words when only the Stop still has them (#228 review)", async () => {
    const run = hangsOn("railways");
    const agent = await scout(run.step, undefined, "bot");
    const { harness, workerId } = agent;
    const sent: (readonly WorkerSummary[])[] = [];
    const watch = new WorkerWatch({
      read: async () => ({ workers: await list(harness), plans: [] }),
      watched: () => true,
      onList: ({ workers }) => sent.push(workers),
      report: (error) => {
        throw error;
      },
    });
    harness.observeCommits({ advance: (commit) => void watch.observe(commit), end: () => {} });
    try {
      await agent.assign("A", "history of railways");
      await run.started;
      await harness.commit(async (tx) => {
        await beginOwnerStop(
          tx,
          { worker: workerId, parent: agent.main.id, requestId: "stop-1" },
          Date.now(),
        );
        (await tx.doc(Proactive)).pending = [];
      }, ctx);
      expect(await list(harness)).toMatchObject([
        { task: "history of railways", activity: { kind: "stopping" } },
      ]);
      await eventually(async () => sent.at(-1)?.length === 1, "the row");
      await harness.commit((tx) => archiveBot(tx, workerId, Date.now()), ctx);
      await eventually(async () => sent.at(-1)?.length === 0, "the archived bot to go");
    } finally {
      await harness.close(ctx);
    }
  });

  it("names the task and what the bot does, and leaves out what it does for anyone else", async () => {
    const run = hangsOn("railways");
    const agent = await scout(run.step, undefined, "bot");
    const { harness, main, worker, workerId } = agent;
    try {
      expect(await list(harness)).toEqual([]);
      // Busy with the owner: nothing of a parent's, so nothing to show.
      const own = await typed(worker, "history of railways, for me");
      await run.started;
      expect(await list(harness)).toEqual([]);
      const base = { conversationId: workerId, parentId: main.id };
      await agent.assign("A", `history\nof kites ${"and more ".repeat(40)}`);
      const [waiting] = await list(harness);
      expect(waiting).toMatchObject({ ...base, more: 0, activity: { kind: "queued" } });
      expect(waiting!.task).toMatch(/^history of kites and more/);
      expect(waiting!.task.length).toBeLessThanOrEqual(140);
      expect(waiting!.task).not.toContain("railways");
      await control(harness).stop(worker, "stop-own");
      await settled(harness, own.id);
      await harness.waitForIdle(ctx);
      expect(await list(harness)).toEqual([]);
    } finally {
      await harness.close(ctx);
    }
  });

  it("counts the parent's other tasks, and says it is stopping until the run has ended", async () => {
    const run = hangsOn("railways");
    const agent = await scout(run.step, undefined, "bot");
    const { harness } = agent;
    try {
      await agent.assign("A", "history of railways");
      await run.started;
      await agent.assign("B", "history of kites");
      expect(await list(harness)).toMatchObject([
        { task: "history of railways", more: 1, activity: { kind: "thinking" } },
      ]);
      await agent.begin("stop", { expectedAssignmentId: "A" });
      expect(await list(harness)).toMatchObject([
        { task: "history of railways", more: 1, activity: { kind: "stopping" } },
      ]);
      await agent.finish("stop");
      await harness.waitForIdle(ctx);
      expect(await list(harness)).toEqual([]);
    } finally {
      await harness.close(ctx);
    }
  });

  it("shows tools by id and an approval, never the call that reads a new message", async () => {
    const run = hangsOn("railways");
    const agent = await scout(run.step, undefined, "bot");
    const { harness, worker } = agent;
    try {
      await agent.assign("A", "history of railways");
      await run.started;
      const slots = (
        tools: { callId: string; name: string; status: "pending" | "running" | "done" }[],
      ) =>
        harness.commit(async (tx) => {
          (await tx.doc(LiveDoc, worker.id)).tools = tools;
        }, ctx);
      await slots([
        { callId: "1", name: "web_fetch", status: "done" },
        { callId: "2", name: "web_search", status: "running" },
        { callId: "3", name: "remember", status: "pending" },
      ]);
      expect((await list(harness))[0]?.activity).toEqual({ kind: "tools", names: ["web_search"] });
      await slots([{ callId: "mipi_pause_1", name: "mipi_pause", status: "running" }]);
      expect((await list(harness))[0]?.activity).toEqual({ kind: "thinking" });
    } finally {
      await harness.close(ctx);
    }
  });

  it("is sent when it changes, and never for text that streams", async () => {
    const run = hangsOn("railways");
    const agent = await scout(run.step, undefined, "bot");
    const { harness, worker } = agent;
    const sent: (readonly WorkerSummary[])[] = [];
    let reads = 0;
    let watched = true;
    const watch = new WorkerWatch({
      read: async () => {
        reads++;
        return { workers: await list(harness), plans: [] };
      },
      watched: () => watched,
      onList: ({ workers }) => sent.push(workers),
      report: (error) => {
        throw error;
      },
    });
    harness.observeCommits({ advance: (commit) => void watch.observe(commit), end: () => {} });
    try {
      await agent.assign("A", "history of railways");
      await run.started;
      await eventually(async () => sent.at(-1)?.[0]?.activity.kind === "thinking", "the row");
      await watch.refresh();
      const [before, frames] = [reads, sent.length];
      for (const text of ["Rail", "Railways", "Railways began"]) {
        await harness.commit(async (tx) => {
          const live = await tx.doc(LiveDoc, worker.id);
          live.tools = [{ callId: "1", name: "web_search", status: "running", output: text }];
        }, ctx);
      }
      await eventually(async () => sent.at(-1)?.[0]?.activity.kind === "tools", "the tool");
      await watch.refresh();
      // The tool starting, and the look just above: its output changed nothing.
      expect(reads - before).toBe(2);
      expect(sent.length - frames).toBe(1);
      await agent.begin("stop", { all: true });
      await agent.finish("stop");
      await eventually(async () => sent.at(-1)?.length === 0, "the row to go");
      watched = false;
      const last = reads;
      await agent.assign("B", "history of kites");
      expect(reads).toBe(last);
    } finally {
      await harness.close(ctx);
    }
  });

  it("sees a tool go on after an approval that was asked while nobody looked (#228 review)", async () => {
    const run = hangsOn("railways");
    const agent = await scout(run.step, undefined, "bot");
    const { harness, worker } = agent;
    const sent: (readonly WorkerSummary[])[] = [];
    let watched = true;
    const watch = new WorkerWatch({
      read: async () => ({ workers: await list(harness), plans: [] }),
      watched: () => watched,
      onList: ({ workers }) => sent.push(workers),
      report: (error) => {
        throw error;
      },
    });
    harness.observeCommits({ advance: (commit) => void watch.observe(commit), end: () => {} });
    const slot = (status: "running" | "sleeping", withList = false) =>
      harness.commit(async (tx) => {
        // The same commit may also change what the list is made from: neither hides the other.
        if (withList) (await tx.doc(Proactive)).lastRun = { at: Date.now(), outcome: "quiet" };
        (await tx.doc(LiveDoc, worker.id)).tools = [{ callId: "1", name: "web_fetch", status }];
      }, ctx);
    /** What was sent last, once nothing is being read any more. */
    const shown = async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return sent.at(-1)?.[0]?.activity;
    };
    // A made-up slot sleeps on no approval, so its row says the same either way: what counts is that it is read again.
    const reads = vi.fn();
    const original = watch.observe.bind(watch);
    watch.observe = (commit) => {
      const started = original(commit);
      if (started !== undefined) reads();
      return started;
    };
    try {
      await agent.assign("A", "history of railways");
      await run.started;
      await slot("running");
      expect(await shown()).toEqual({ kind: "tools", names: ["web_fetch"] });
      watched = false;
      await slot("sleeping");
      watched = true;
      await watch.refresh();
      reads.mockClear();
      await slot("running");
      expect(reads).toHaveBeenCalled();
      // And when the commit that parked it changed the list's documents too.
      await slot("sleeping", true);
      reads.mockClear();
      await slot("running");
      expect(reads).toHaveBeenCalled();
    } finally {
      await harness.close(ctx);
    }
  });
});
