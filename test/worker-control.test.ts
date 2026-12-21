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
import { mergeOriginEntries, readOriginEntries } from "../src/agent/egress-lock.ts";
import { Halts } from "../src/agent/halts.ts";
import { Spend } from "../src/agent/spend.ts";
import { markInputUntrusted, UntrustedMark } from "../src/agent/untrusted.ts";
import { Origins } from "../src/agent/origin.ts";
import { Proactive, reconcileAnswers } from "../src/agent/proactive.ts";
import { RunControl } from "../src/agent/run-control.ts";
import {
  beginWorkerControl,
  finishWorkerControl,
  replacementOf,
  WorkerControlDoc,
} from "../src/agent/worker-control.ts";
import { WorkerEpochs } from "../src/agent/worker-epochs.ts";
import { webDoor } from "../src/doors/web/index.ts";

const tool = (name: string, args: Record<string, string> = {}) =>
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

const control = (harness: Harness) =>
  new RunControl({ harness, origins: new Origins(webDoor.origins ?? []), arm: async () => {} });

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
        if (text.includes("assignment A")) {
          started.resolve();
          return untilAborted(options?.signal);
        }
        if (text.includes("assignment B")) return say("B done.");
        if (text.includes("relay task")) return say("Relay done.");
        if (text.includes("other parent task")) return say("Other done.");
        if (text.includes("assignment C")) return say("C done.");
        if (messages.at(-1)?.role === "toolResult") {
          results.push(text);
          return say("Acknowledged.");
        }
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

        await send(main, "web:stop", "stop");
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
    "redirects a %s: cancels the assignment and what is queued behind it, and answers only the replacement",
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
        expect(results.at(-1)).toContain("Withdrew 1 queued message.");
        expect(await settled(harness, a!.submissionId)).toMatchObject({ reason: "aborted" });
        expect(await settled(harness, b!.submissionId)).toMatchObject({ reason: "aborted" });
        const replacement = (await workerPending(harness, workerId)).at(-1)!;
        expect(replacement.assignmentId).not.toBe(target);
        expect(replacement.assignmentEpoch).toBe(1);
        expect(results.at(-1)).toContain(`Assignment ID: ${replacement.assignmentId}.`);
        expect((await settled(harness, replacement.submissionId)).status).toBe("done");
        // Only the replacement's answer goes back to MiPi.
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
      const began = await harness.commit(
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
      // An idle worker is no miss: its answer may still be on the way, and the Stop drops it.
      expect(began).toMatchObject({ kind: "begun", record: { epoch: 1, aborts: [] } });
      expect((await harness.snapshot(BotReplies, ctx))!.pending).toEqual([]);
      await harness.close(ctx);

      reopened = await Harness.open(storage, options, ctx);
      await reopened.resume();
      await control(reopened).resume();
      expect((await reopened.snapshot(WorkerControlDoc, ctx))!.records).toEqual([
        expect.objectContaining({ requestId, phase: "done" }),
      ]);
      // Settled after the Stop: superseded, so nothing goes back to MiPi.
      await reopened.commit((tx) => reconcileAnswers(tx, Date.now(), connectors), ctx);
      expect((await reopened.snapshot(BotReplies, ctx))!.pending).toEqual([]);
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
        await finishWorkerControl(reopened, requestId, ctx);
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
      const record = await finishWorkerControl(harness, requestId, ctx);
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
      expect(await finishWorkerControl(harness, "bot:1:waiting", ctx)).toMatchObject({
        phase: "admitting",
      });
      expect(await admitted("bot:1:waiting")).toBeUndefined();
      await pause(false);
      await control(harness).resume();
      const first = await admitted("bot:1:waiting");
      expect(first).toBeDefined();
      expect(await finishWorkerControl(harness, "bot:1:waiting", ctx)).toMatchObject({
        phase: "done",
        submission: first!.id,
      });
      await harness.waitForIdle(ctx);

      // Paused again, and a newer Stop moves the epoch on before the Redirect could start its work.
      await pause(true);
      await begin("bot:1:older", "redirect");
      expect(await finishWorkerControl(harness, "bot:1:older", ctx)).toMatchObject({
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
      const record = await finishWorkerControl(harness, requestId, ctx);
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
      expect(await finishWorkerControl(harness, requestId, ctx)).toMatchObject({ phase: "done" });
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
        'Redirect Scout: "replacement work" (replacing assignment A)',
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
      // Two calls of one turn, begun while the original still runs: both name it among their aborts.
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
        finishWorkerControl(harness, `bot:${main.id}:stop`, ctx),
        finishWorkerControl(harness, `bot:${main.id}:redirect`, ctx),
      ]);
      expect(stop).toMatchObject({ phase: "done", aborts: [original] });
      expect(redirect).toMatchObject({ phase: "done", aborts: [original] });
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
