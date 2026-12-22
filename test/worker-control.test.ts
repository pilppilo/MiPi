/**
 * Worker Stop and Redirect (MIPI-157 PR 3) on MiPi's real harness options, a faux model and Durable Object SQLite: what
 * a parent's Stop cancels and what it leaves queued, that a Redirect never loses its replacement or delivers the answer
 * it replaced, and that both finish once across a restart.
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
  InboxDoc,
  LiveDoc,
  MemoryStorage,
  type SubmissionId,
} from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { AnswerSettlement } from "../src/agent/answers.ts";
import { BOT_REPLY_KIND } from "../src/agent/bot-hops.ts";
import { admitBotInput, BotReplies, deliverBotReplies } from "../src/agent/bot-messages.ts";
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
import { RunControl } from "../src/agent/run-control.ts";
import {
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
import { webDoor } from "../src/doors/web/index.ts";
import { queuedInputs, WORK_CANCELLED_KIND } from "../src/protocol.ts";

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

        // Two assignments and none named: it stops nothing, and gives the parent what it needs to ask which.
        await send(main, "web:stop", "stop");
        expect(results.at(-1)).toContain("Nothing was stopped: Scout has 2 assignments from you.");
        expect(results.at(-1)).toContain("ask the owner which of these to stop");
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
      const begin = (askedIn: number) =>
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
                askedIn,
              },
              Date.now(),
            ),
          ctx,
        );
      expect(await begin(1)).toMatchObject({ kind: "unlisted" });
      const began = await begin(2);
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

  it("asks before a Redirect when the chat read a page or holds private data, and carries both to the replacement", async () => {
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
      if (text === '"taint"') return say("Read.");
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
      await harness.commit((tx) => markInputUntrusted(tx, main.id, "web:taint"), ctx);
      await send(main, "web:taint", "taint");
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
      expect(card?.summary).toContain("mail.example");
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

/** A cobot of MiPi's, and short ways to hand it work and to control it, as the tools do. */
async function scout(answer: FauxResponseStep, storage?: MemoryStorage) {
  const agent = await open(answer, storage);
  const { harness, main, profiles, connectors } = agent;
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
      target: Pick<WorkerControlRequest, "expectedAssignmentId" | "all" | "askedIn">,
      replacement?: string,
      now = Date.now(),
    ) =>
      harness.commit(async (tx) => {
        // A named Stop without `askedIn` is one whose list was shown already: what it cancels is under test.
        const named =
          replacement === undefined && target.askedIn === undefined
            ? target.expectedAssignmentId
            : undefined;
        if (named !== undefined) {
          const ids = [
            ...(await openAssignments(tx, workerId, main.id)).map(({ id }) => id),
            ...(await tx.doc(Proactive)).pending.flatMap(({ assignmentId }) => assignmentId ?? []),
            named,
          ];
          (await tx.doc(WorkerControlDoc)).listed = {
            [`${workerId}:${main.id}`]: { ids, at: now, askedIn: 1 },
          };
        }
        return beginWorkerControl(
          tx,
          {
            requestId: `bot:${main.id}:${call}`,
            kind: replacement === undefined ? "stop" : "redirect",
            parent: main.id,
            worker: workerId,
            ...target,
            ...(named === undefined ? {} : { askedIn: 2 }),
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
      expect(await agent.begin("stop-unseen", { all: true, askedIn: 1 })).toEqual({
        kind: "confirm",
        assignments: [
          { id: "B", state: "running", text: "work B", together: ["C"] },
          { id: "C", state: "running", text: "work C", together: ["B"] },
        ],
      });
      expect(await agent.begin("stop-all", { all: true, askedIn: 2 })).toMatchObject({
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
      expect(await agent.begin("stop-any", { askedIn: 1 })).toMatchObject({ kind: "merged" });
      for (const replacement of [undefined, "R"]) {
        expect(
          await agent.begin("stop-b", { expectedAssignmentId: "B", askedIn: 1 }, replacement),
        ).toMatchObject({ kind: "merged", assignments: [{ id: "B" }, { id: "C" }] });
      }
      expect(await agent.begin("stop-all", { all: true, askedIn: 2 })).toMatchObject({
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

describe("stopping everything only after the list was shown (MIPI-157 PR 3b)", () => {
  it.each(["bot", "cobot"] as const)(
    "refuses all on a %s with two assignments until an earlier answer got the list",
    async (kind) => {
      const started = Promise.withResolvers<void>();
      const results: string[] = [];
      const stop = kind === "bot" ? "stop_bot_run" : "stop_cobot_run";
      const { harness, main, profiles, connectors } = await open(({ messages }, options) => {
        const text = lastText(messages);
        if (text.includes("[bot:MiPi")) {
          started.resolve();
          return untilAborted(options?.signal);
        }
        if (messages.at(-1)?.role === "toolResult") {
          // Both results of an answer with two calls, not just the last.
          const from = messages.findLastIndex(({ role }) => role === "assistant");
          results.push(...allText(messages.slice(from + 1)));
          return say("Which one?");
        }
        if (text === '"stop Walker"') return tool(stop, { name: "Walker", all: true });
        if (text === '"stop Walker twice"') {
          return fauxAssistantMessage(
            [
              fauxToolCall(stop, { name: "Walker" }),
              fauxToolCall(stop, { name: "Walker", all: true }),
            ],
            { stopReason: "toolUse" },
          );
        }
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
                    name: "Walker",
                    purpose: "Study notes",
                    profile: "empty",
                    createdBy: "owner",
                  },
                  profiles,
                )
              : createCobot(
                  tx,
                  main.id,
                  { name: "Walker", purpose: "Study notes", profile: "empty" },
                  profiles,
                ),
          ctx,
        );
        const worker = (await harness.conversation(workerId, ctx))!;
        const assign = (id: string) =>
          harness.commit(
            (tx) =>
              admitBotInput(
                tx,
                worker,
                {
                  requestId: `bot:${main.id}:${id}`,
                  sender: "MiPi",
                  text: `work ${id}`,
                  hop: 1,
                  destination: {
                    kind: BOT_REPLY_KIND,
                    conversationId: main.id,
                    name: "Walker",
                    hop: 1,
                  },
                  assignmentId: id,
                },
                Date.now(),
              ),
            ctx,
          );
        const untouched = async (...ids: string[]) => {
          expect((await harness.snapshot(WorkerControlDoc, ctx))?.records ?? []).toEqual([]);
          expect(
            (await workerPending(harness, workerId)).map(({ assignmentId }) => assignmentId),
          ).toEqual(ids);
        };
        await assign("A");
        await started.promise;
        await assign("B");

        // Two calls in one answer: the list the first gets can't confirm the second, written before it was read.
        await send(main, "web:twice", "stop Walker twice");
        expect(results).toHaveLength(2);
        for (const text of results) expect(text).toContain("Nothing was stopped");
        expect(results[1]).toContain("ask the owner which of these to stop");
        expect(results[1]).toContain("A (running)");
        expect(results[1]).toContain("B (queued)");
        await untouched("A", "B");

        // Work added since the list isn't on it: asked again, with the new list.
        await assign("C");
        await send(main, "web:stop-1", "stop Walker");
        expect(results.at(-1)).toContain("all would cancel 3 assignments");
        expect(results.at(-1)).toContain("C (queued)");
        await untouched("A", "B", "C");

        await send(main, "web:stop-2", "stop Walker");
        expect(results.at(-1)).toContain("Stopped Walker's work from you.");
        await harness.commit((tx) => reconcileAnswers(tx, Date.now(), connectors), ctx);
        expect(await workerPending(harness, workerId)).toEqual([]);

        // The list was used up: the next pair is asked about again.
        await assign("D");
        await assign("E");
        await send(main, "web:stop-3", "stop Walker");
        expect(results.at(-1)).toContain("all would cancel 2 assignments");
      } finally {
        started.resolve();
        await harness.close(ctx);
      }
    },
  );

  it("stops everything at once when there is only one assignment, and when the listed ones only got fewer", async () => {
    const run = hangsOn("work A");
    const agent = await scout(run.step);
    try {
      await agent.assign("A", "work A");
      await run.started;
      await agent.assign("B", "work B");
      expect(await agent.begin("list", { all: true, askedIn: 1 })).toMatchObject({
        kind: "confirm",
      });
      await agent.assign("C", "work C");
      expect(await agent.begin("relist", { all: true, askedIn: 2 })).toMatchObject({
        kind: "confirm",
        assignments: [{ id: "A" }, { id: "B" }, { id: "C" }],
      });
      // One is gone by the time of the yes, taken back by its own door: nothing new to show.
      await agent.harness.commit(async (tx) => {
        const proactive = await tx.doc(Proactive);
        const id = proactive.pending.find(({ assignmentId }) => assignmentId === "C")!.submissionId;
        settleWithdrawn(tx, await takeQueuedInputs(tx, agent.workerId, (queued) => queued === id));
      }, ctx);
      expect(await agent.begin("all", { all: true, askedIn: 3 })).toMatchObject({
        kind: "begun",
        record: { superseded: ["A", "B"] },
      });
      await agent.finish("all");
      await agent.assign("Z", "work A again");
      expect(await agent.begin("only", { all: true })).toMatchObject({ kind: "begun" });
      await agent.finish("only");
    } finally {
      await agent.harness.close(ctx);
    }
  });

  it("lists again after the caller's chat was reset, which took the list out of its context", async () => {
    const run = hangsOn("work A");
    const agent = await scout(run.step);
    try {
      await agent.assign("A", "work A");
      await run.started;
      await agent.assign("B", "work B");
      const newest = async () =>
        Number((await agent.main.entries({}, 1, undefined, ctx)).items[0]!.id);
      await send(agent.main, "web:one", "hello");
      const before = await newest();
      await agent.begin("list", { all: true, askedIn: before });
      await agent.main.submit({ type: "write", entry: { kind: "pi.reset", head: "self" } }, ctx);
      await send(agent.main, "web:two", "hello again");
      const after = await newest();
      expect(after).toBeGreaterThan(before);
      expect(await agent.begin("unseen", { all: true, askedIn: after })).toMatchObject({
        kind: "confirm",
      });
      // Listed in the new context, it counts.
      expect(await agent.begin("seen", { all: true, askedIn: after + 1 })).toMatchObject({
        kind: "begun",
      });
      await agent.finish("seen");
    } finally {
      await agent.harness.close(ctx);
    }
  });

  it("forgets a list nobody answered: it no longer counts, and other lists don't pile up", async () => {
    const run = hangsOn("work A");
    const agent = await scout(run.step);
    const hour = 60 * 60_000;
    const lists = async () =>
      Object.keys((await agent.harness.snapshot(WorkerControlDoc, ctx))?.listed ?? {});
    try {
      await agent.assign("A", "work A");
      await run.started;
      await agent.assign("B", "work B");
      const now = Date.now();
      // Another worker's, never answered, from before.
      await agent.harness.commit(async (tx) => {
        (await tx.doc(WorkerControlDoc)).listed = {
          "999:1": { ids: ["X", "Y"], at: now - 2 * hour, askedIn: 1 },
        };
      }, ctx);
      await agent.begin("list", { all: true, askedIn: 1 }, undefined, now);
      expect(await lists()).toEqual([`${agent.workerId}:${agent.main.id}`]);
      expect(
        await agent.begin("late", { all: true, askedIn: 2 }, undefined, now + hour),
      ).toMatchObject({ kind: "confirm" });
      expect(
        await agent.begin("soon", { all: true, askedIn: 3 }, undefined, now + hour + 60_000),
      ).toMatchObject({ kind: "begun" });
      await agent.finish("soon");
      expect(await lists()).toEqual([]);
    } finally {
      await agent.harness.close(ctx);
    }
  });

  it("counts the list a Redirect was refused with before any approval card", async () => {
    const run = hangsOn("work A");
    const second = Promise.withResolvers<void>();
    const agent = await scout((request, options, ...rest) => {
      if (lastText(request.messages).includes("work C")) {
        second.resolve();
        return untilAborted(options?.signal);
      }
      return typeof run.step === "function" ? run.step(request, options, ...rest) : run.step;
    });
    try {
      await agent.assign("A", "work A");
      await run.started;
      await agent.assign("B", "work B");
      await agent.assign("C", "work C");
      await agent.begin("stop-a", { expectedAssignmentId: "A" });
      await agent.finish("stop-a");
      await second.promise;
      expect(
        await agent.harness.commit(
          (tx) => workerTargetRefusal(tx, agent.workerId, agent.main.id, "B", 1, Date.now()),
          ctx,
        ),
      ).toMatchObject({ kind: "merged", assignments: [{ id: "B" }, { id: "C" }] });
      expect(await agent.begin("all", { all: true, askedIn: 2 })).toMatchObject({
        kind: "begun",
        record: { superseded: ["B", "C"] },
      });
      await agent.finish("all");
    } finally {
      await agent.harness.close(ctx);
    }
  });
});

describe("a vague stop never works through a worker's assignments (MIPI-182)", () => {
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
      it("lists running and queued work with its text, only the caller's, and that list confirms no stop", async () => {
        const agent = await walker(kind);
        try {
          await agent.assign("X", 999_999);
          const [list, refused] = await agent.turn(
            [agent.names.list],
            agent.stop({ expectedAssignmentId: "A" }),
          );
          expect(list).toContain('- assignment A (active): \\"work A\\"');
          expect(list).toContain('- assignment B (queued): \\"work B\\"');
          expect(list).not.toContain("work X");
          expect(refused).toContain("Nothing was stopped yet: Walker has 2 assignments from you.");
          expect(refused).toContain("ask the owner which of these to stop");
          expect(await agent.cancelled()).toEqual([]);
        } finally {
          await agent.close();
        }
      });

      it.each<Record<string, string | boolean>>([{ expectedAssignmentId: "B" }, { all: true }])(
        "stops one of two, then refuses a second stop in the same turn (%o) until the owner writes again",
        async (second) => {
          const agent = await walker(kind);
          try {
            // The staging failure: list, stop A by its ID (now refused once), then stop what is left.
            const [, , stopped, again, once] = await agent.turn(
              [agent.names.list],
              agent.stop({ expectedAssignmentId: "A" }),
              agent.stop({ expectedAssignmentId: "A" }),
              agent.stop(second),
              agent.stop(second),
            );
            expect(stopped).toContain("Stopped Walker's work from you.");
            expect(stopped).toContain(
              "Your other work there goes on: B. Leave it running unless the owner asks to stop it.",
            );
            for (const text of [again, once]) {
              expect(text).toContain("Nothing more was stopped");
              expect(text).toContain("- B (");
            }
            expect(await agent.cancelled()).toEqual([["A"]]);

            const [after] = await agent.turn(agent.stop(second));
            expect(after).toContain("Stopped Walker's work from you.");
            expect(await agent.cancelled()).toEqual([["A"], ["B"]]);
          } finally {
            await agent.close();
          }
        },
      );

      it("lets a second stop through once the owner's message joins the running turn", async () => {
        const agent = await walker(kind);
        try {
          await agent.turn(
            agent.stop({ expectedAssignmentId: "A" }),
            agent.stop({ expectedAssignmentId: "A" }),
            async () => {
              // Placed after this answer's tool round: this stop is still refused, the next one isn't.
              await agent.parent.submit(
                {
                  type: "input",
                  requestId: "web:steer",
                  content: "stop the other too",
                  whenBusy: "steer",
                },
                ctx,
              );
              return agent.stop({ expectedAssignmentId: "B" });
            },
            agent.stop({ expectedAssignmentId: "B" }),
          );
          expect(await agent.cancelled()).toEqual([["A"], ["B"]]);
        } finally {
          await agent.close();
        }
      });

      it("stops the one the owner named, or everything, within one turn", async () => {
        const named = await walker(kind);
        try {
          const [, stopped] = await named.turn(
            named.stop({ expectedAssignmentId: "B" }),
            named.stop({ expectedAssignmentId: "B" }),
          );
          expect(stopped).toContain("Stopped Walker's work from you.");
          expect(await named.cancelled()).toEqual([["B"]]);
        } finally {
          await named.close();
        }
        const all = await walker(kind);
        try {
          const [asked, stopped] = await all.turn(all.stop({ all: true }), all.stop({ all: true }));
          expect(asked).toContain("all would cancel 2 assignments");
          expect(stopped).toContain("Stopped Walker's work from you.");
          expect(await all.cancelled()).toEqual([["A", "B"]]);
        } finally {
          await all.close();
        }
      });

      it("runs only one of two stops made in the same answer", async () => {
        const agent = await walker(kind);
        try {
          await agent.turn(agent.stop({ expectedAssignmentId: "A" }), {
            together: [
              agent.stop({ expectedAssignmentId: "A" }),
              agent.stop({ expectedAssignmentId: "B" }),
            ],
          });
          expect(await agent.cancelled()).toHaveLength(1);
          expect((await agent.cancelled())[0]).toHaveLength(1);
        } finally {
          await agent.close();
        }
      });

      it("says which of what is left is answered together when it refuses a second stop", async () => {
        const agent = await walker(kind);
        try {
          await agent.assign("C");
          const results = await agent.turn(
            agent.stop({ expectedAssignmentId: "A" }),
            agent.stop({ expectedAssignmentId: "A" }),
            async () => {
              // B and C, queued behind A, start as one run.
              await eventually(
                async () =>
                  (await agent.harness.snapshot(LiveDoc, agent.workerId, ctx))?.run?.inputs
                    .length === 2,
                "B and C to run together",
              );
              return agent.stop({ expectedAssignmentId: "B" });
            },
          );
          expect(results.at(-1)).toContain("Nothing more was stopped");
          expect(results.at(-1)).toContain("- B (running, answered together with C)");
          expect(results.at(-1)).toContain("- C (running, answered together with B)");
          expect(await agent.cancelled()).toEqual([["A"]]);
        } finally {
          await agent.close();
        }
      });

      it.each<Record<string, string | boolean>>([{}, { expectedAssignmentId: "A" }])(
        "never turns a stop refused without all (%o) into all before a new message, however often it asks",
        async (first) => {
          const agent = await walker(kind);
          try {
            // The second staging failure: "make Walker stop", refused with the list, then all in the next answer.
            const [refused, ...waits] = await agent.turn(
              agent.stop(first),
              agent.stop({ all: true }),
              agent.stop({ all: true }),
              // Work added since doesn't bring back `confirm`, which says to ask for all again.
              async () => {
                await agent.assign("C");
                return agent.stop({ all: true });
              },
            );
            expect(refused).toContain("all is refused until a new message arrives");
            expect(waits).toHaveLength(3);
            for (const text of waits) {
              expect(text).toContain("Nothing was stopped: all is refused");
              expect(text).toContain("wait for the answer");
              expect(text).toContain("- B (queued)");
            }
            expect(waits.at(-1)).toContain("- C (queued)");
            expect(await agent.cancelled()).toEqual([]);

            // The owner's "all of them": the list was shown, so the first call does it.
            const [stopped] = await agent.turn(agent.stop({ all: true }));
            expect(stopped).toContain("Stopped Walker's work from you.");
            expect(await agent.cancelled()).toEqual([["A", "B", "C"]]);
          } finally {
            await agent.close();
          }
        },
      );

      it.each<Record<string, string | boolean>>([{}, { all: true }, { expectedAssignmentId: "A" }])(
        "asks again about a new vague stop (%o) after the owner said to keep the work going",
        async (stop) => {
          const agent = await walker(kind);
          try {
            // Staging, on #212's build: asked which, "never mind, keep them all going", then "stop" cancelled them all.
            await agent.turn(agent.stop(stop));
            await agent.turn();
            const [refused] = await agent.turn(agent.stop({ all: true }));
            expect(refused).toContain("all would cancel 2 assignments");
            expect(await agent.cancelled()).toEqual([]);
            await agent.turn();
            const [named] = await agent.turn(agent.stop({ expectedAssignmentId: "B" }));
            expect(named).toContain("Nothing was stopped yet: Walker has 2 assignments from you.");
            expect(await agent.cancelled()).toEqual([]);

            // That is a new list: the owner's answer to it, in the next message, stops the one meant at once.
            const [stopped] = await agent.turn(agent.stop({ expectedAssignmentId: "B" }));
            expect(stopped).toContain("Stopped Walker's work from you.");
            expect(await agent.cancelled()).toEqual([["B"]]);
          } finally {
            await agent.close();
          }
        },
      );

      it("takes the owner's choice sent in two messages that one turn answers", async () => {
        const agent = await walker(kind);
        const { parent } = agent;
        try {
          let choice: Promise<unknown> | undefined;
          await agent.turn(
            agent.stop({}),
            async () => {
              // Both wait for this turn to end, and start the next one together.
              const [first, second] = await Promise.all(
                ["all", "of them"].map((content) =>
                  parent.submit(
                    {
                      type: "input",
                      requestId: `web:choice-${content}`,
                      content,
                      whenBusy: "followUp",
                    },
                    ctx,
                  ),
                ),
              );
              choice = Promise.all([first!.wait(ctx), second!.wait(ctx)]);
              return [agent.names.list];
            },
            "done",
            agent.stop({ all: true }),
          );
          await choice;
          expect(await agent.cancelled()).toEqual([["A", "B"]]);
        } finally {
          await agent.close();
        }
      });

      it("lets all through once the owner's message joins the turn that was refused it", async () => {
        const agent = await walker(kind);
        try {
          let before: unknown;
          await agent.turn(
            agent.stop({}),
            async () => {
              // Placed after this answer's tool round: this one still waits, the next one doesn't.
              await agent.parent.submit(
                {
                  type: "input",
                  requestId: "web:steer",
                  content: "all of them",
                  whenBusy: "steer",
                },
                ctx,
              );
              return agent.stop({ all: true });
            },
            async () => {
              before = await agent.cancelled();
              return agent.stop({ all: true });
            },
          );
          expect(before).toEqual([]);
          expect(await agent.cancelled()).toEqual([["A", "B"]]);
        } finally {
          await agent.close();
        }
      });

      it("still stops the one the owner named after a call that named none", async () => {
        const agent = await walker(kind);
        try {
          await agent.turn(agent.stop({}), agent.stop({ expectedAssignmentId: "B" }));
          expect(await agent.cancelled()).toEqual([["B"]]);
        } finally {
          await agent.close();
        }
      });

      it("refuses all beside a call that names none in the same answer, and when only one is left", async () => {
        const agent = await walker(kind);
        try {
          const [together, left] = await agent.turn(
            { together: [agent.stop({}), agent.stop({ all: true })] },
            async () => {
              await agent.withdraw("B");
              return agent.stop({ all: true });
            },
          );
          expect(together).toContain("Nothing was stopped: all is refused");
          expect(left).toContain("Nothing was stopped: all is refused");
          expect(left).not.toContain("- B (");
          expect(await agent.cancelled()).toEqual([]);
        } finally {
          await agent.close();
        }
      });

      it("keeps all waiting after a Redirect that went through in the same turn", async () => {
        const agent = await walker(kind);
        try {
          const results = await agent.turn(
            agent.stop({}),
            agent.redirect("A"),
            agent.stop({ all: true }),
            agent.stop({ all: true }),
          );
          expect(results[1]).toContain("Redirected Walker to the new work.");
          for (const text of results.slice(2)) {
            expect(text).toContain("Nothing was stopped: all is refused");
          }
          expect(await agent.cancelled()).toEqual([["A"]]);
        } finally {
          await agent.close();
        }
      });

      it.each(["stop", "redirect", "redirect before its card"] as const)(
        "keeps all waiting after a %s of work answered together, and lists the rest too",
        async (how) => {
          const agent = await walker(kind);
          try {
            await agent.assign("C");
            await agent.turn(
              agent.stop({ expectedAssignmentId: "A" }),
              agent.stop({ expectedAssignmentId: "A" }),
            );
            // B and C, queued behind A, start as one run.
            await eventually(
              async () =>
                (await agent.harness.snapshot(LiveDoc, agent.workerId, ctx))?.run?.inputs.length ===
                2,
              "B and C to run together",
            );
            await agent.assign("D");
            if (how === "redirect before its card") {
              await agent.harness.commit(
                (tx) => markInputUntrusted(tx, agent.parent.id, "web:taint"),
                ctx,
              );
            }
            const [merged, ...waits] = await agent.turn(
              how === "stop" ? agent.stop({ expectedAssignmentId: "B" }) : agent.redirect("B"),
              agent.stop({ all: true }),
              agent.stop({ all: true }),
            );
            expect(merged).toContain("Walker answers several of these together");
            expect(merged).toContain("- B (running, answered together with C)");
            expect(merged).toContain("- D (queued)");
            expect(waits).toHaveLength(2);
            for (const text of waits) {
              expect(text).toContain("Nothing was stopped: all is refused");
            }
            expect(await agent.cancelled()).toEqual([["A"]]);

            await agent.turn(agent.stop({ all: true }));
            expect(await agent.cancelled()).toEqual([["A"], ["B", "C", "D"]]);
          } finally {
            await agent.close();
          }
        },
      );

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

  it("lists again before a stop by ID when work was added since the list", async () => {
    const run = hangsOn("work A");
    const agent = await scout(run.step);
    try {
      await agent.assign("A", "work A");
      await run.started;
      await agent.assign("B", "work B");
      expect(await agent.begin("vague", { askedIn: 1 })).toMatchObject({ kind: "choose" });
      await agent.assign("C", "work C");
      expect(await agent.begin("unseen", { expectedAssignmentId: "A", askedIn: 2 })).toMatchObject({
        kind: "unlisted",
        assignments: [{ id: "A" }, { id: "B" }, { id: "C" }],
      });
      expect(await agent.begin("seen", { expectedAssignmentId: "A", askedIn: 3 })).toMatchObject({
        kind: "begun",
        record: { superseded: ["A"], continuing: ["B", "C"] },
      });
      // Outside a run of the parent's there is no turn to hold a second Stop in.
      expect((await agent.harness.snapshot(WorkerControlDoc, ctx))?.stoppedIn).toBeUndefined();
      await agent.finish("seen");
    } finally {
      await agent.harness.close(ctx);
    }
  });

  it("lists first when all that is left is several answers not delivered yet", async () => {
    const agent = await scout(({ messages }) => say(`Answer to ${lastText(messages)}`));
    try {
      await settled(agent.harness, await agent.assign("A", "work A"));
      await settled(agent.harness, await agent.assign("B", "work B"));
      expect(await agent.begin("unseen", { expectedAssignmentId: "A", askedIn: 1 })).toMatchObject({
        kind: "unlisted",
        assignments: [{ id: "A" }, { id: "B" }],
      });
      expect(await agent.begin("seen", { expectedAssignmentId: "A", askedIn: 2 })).toMatchObject({
        kind: "begun",
        record: { superseded: [], dropped: ["A"] },
      });
      await agent.finish("seen");
    } finally {
      await agent.harness.close(ctx);
    }
  });

  it("lists a finished, undelivered answer beside the open work, in each list that comes before all", async () => {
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
      expect(await agent.begin("unseen", { all: true, askedIn: 1 })).toMatchObject({
        kind: "confirm",
        assignments,
      });
      expect(await agent.begin("all", { all: true, askedIn: 2 })).toMatchObject({
        kind: "begun",
        record: { superseded: ["A", "B"], dropped: ["F"] },
      });
      await agent.finish("all");
    } finally {
      await agent.harness.close(ctx);
    }
  });
});
