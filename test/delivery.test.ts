/**
 * Delivery (COD-210): core sends through the doors' adapters, inside the caller's commit. A notice and the state change
 * it belongs to are stored together, so a crash between them drops neither and repeats neither; destinations that
 * can't push (the web) get nothing, and the owner is told where the doors say they are.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { AnswerSettlement } from "../src/agent/answers.ts";
import { bumpWorkerEpoch } from "../src/agent/worker-epochs.ts";
import { composeMipi } from "../src/agent/composition.ts";
import { Delivery, type DeliveryAdapter } from "../src/agent/delivery.ts";
import { tellHeld } from "../src/agent/gates.ts";
import { BotHops } from "../src/agent/bot-hops.ts";
import { BotReplies } from "../src/agent/bot-messages.ts";
import { CAP_NOTICE, Proactive, reconcileAnswers } from "../src/agent/proactive.ts";
import { Spend, SPEND_NOTICE } from "../src/agent/spend.ts";
import { chicagoDay } from "../src/lib/cap-day.ts";
import { TelegramOutbox } from "../src/doors/telegram/outbox.ts";
import { TelegramChannel } from "../src/doors/telegram/state.ts";
import { WebPushOutbox } from "../src/doors/web-push/outbox.ts";
import { WebPushSubscriptions } from "../src/doors/web-push/state.ts";

const ctx = BACKGROUND_CONTEXT;
const CHAT = 4242;
/** Noon in Chicago: no test crosses the caps' midnight. */
const NOON = Date.UTC(2026, 10, 23, 18, 0);

const pushing = (kind: string, sent: string[], owner?: string): DeliveryAdapter => ({
  kind,
  canPush: true,
  key: (destination) => String(destination.id),
  describe: () => kind,
  send: async (_tx, destination, message) => {
    sent.push(`${kind}:${String(destination.id)}:${message.id}`);
  },
  ...(owner === undefined ? {} : { ownerDestination: async () => ({ kind, id: owner }) }),
});

describe("delivery", () => {
  it("sends only where a destination can push, and tells the owner where a door knows them", async () => {
    const sent: string[] = [];
    const delivery = new Delivery(
      [
        { kind: "web", canPush: false, key: (d) => String(d.id), describe: () => "web" },
        pushing("quiet", sent),
        pushing("chat", sent, "owner"),
      ],
      (conversationId) => ({ kind: "web", id: conversationId }),
    );
    const tx = {} as never;
    expect(await delivery.send(tx, { kind: "web", id: 1 }, { id: "a", text: "x" }, 0)).toBe(false);
    expect(await delivery.send(tx, { kind: "gone", id: 1 }, { id: "b", text: "x" }, 0)).toBe(false);
    expect(await delivery.send(tx, { kind: "quiet", id: 7 }, { id: "c", text: "x" }, 0)).toBe(true);
    // At the preferred place where it can push, and at every other door that knows where the owner is (MIPI-134).
    expect(await delivery.tellOwner(tx, { id: "d", text: "x" }, 0, { kind: "quiet", id: 8 })).toBe(
      true,
    );
    expect(await delivery.tellOwner(tx, { id: "e", text: "x" }, 0, { kind: "web", id: 1 })).toBe(
      true,
    );
    expect(sent).toEqual(["quiet:7:c", "quiet:8:d", "chat:owner:d", "chat:owner:e"]);
    expect(delivery.transcriptOf(3)).toEqual({ kind: "web", id: 3 });
    expect(delivery.canPush({ kind: "web", id: 1 })).toBe(false);
    // Nobody to tell: nothing sent, and the caller knows.
    expect(await new Delivery([]).tellOwner(tx, { id: "f", text: "x" }, 0)).toBe(false);
    expect(() => new Delivery([pushing("chat", sent), pushing("chat", sent)])).toThrow(/twice/);
  });

  it("alerts every door that alerts with a summary, and never sends an alert as a message (MIPI-134)", async () => {
    const sent: string[] = [];
    const alerts: string[] = [];
    const alerting = (kind: string, devices: boolean): DeliveryAdapter => ({
      kind,
      canPush: false,
      key: () => "owner",
      describe: () => kind,
      notify: async (_tx, id, summary) => {
        if (!devices) return false;
        alerts.push(`${kind}:${id}:${summary.kind}`);
        return true;
      },
    });
    const tx = {} as never;
    const delivery = new Delivery([
      alerting("push", true),
      alerting("none", false),
      pushing("chat", sent, "owner"),
    ]);
    const push = { kind: "notice" as const, label: "Daily run cap reached" };
    expect(await delivery.tellOwner(tx, { id: "cap", text: "Capped", push }, 0)).toBe(true);
    expect(sent).toEqual(["chat:owner:cap"]);
    expect(alerts).toEqual(["push:cap:notice"]);
    // Without a summary, no alert; with one, alerted even where no chat knows the owner.
    await delivery.tellOwner(tx, { id: "plain", text: "x" }, 0);
    expect(alerts).toHaveLength(1);
    const alertOnly = new Delivery([alerting("push", true)]);
    expect(await alertOnly.tellOwner(tx, { id: "only", text: "x", push }, 0)).toBe(true);
    expect(await alertOnly.notify(tx, "web", { kind: "reminder", conversationId: 3 }, 0)).toBe(
      true,
    );
    expect(
      await new Delivery([alerting("none", false)]).tellOwner(tx, { id: "z", text: "x", push }, 0),
    ).toBe(false);
    // A summary is never a message: the chat got the notices' text, and no alert-only id.
    expect(sent).toEqual(["chat:owner:cap", "chat:owner:plain"]);
  });

  it("describes and keys Telegram and web destinations as the doors register them", () => {
    const { delivery } = composeMipi().connectors;
    expect(delivery.kinds()).toEqual(["web", "telegram", "web-push", "bot"]);
    // Web Push alerts and is never a place a message goes (MIPI-134).
    expect(delivery.canPush({ kind: "web-push" })).toBe(false);
    expect(delivery.canPush({ kind: "telegram", chatId: CHAT })).toBe(true);
    expect(delivery.canPush({ kind: "web", conversationId: 1 })).toBe(false);
    expect(delivery.key({ kind: "telegram", chatId: CHAT })).toBe(String(CHAT));
    expect(delivery.describe({ kind: "telegram", chatId: CHAT })).toBe("this Telegram chat");
    expect(delivery.describe({ kind: "web", conversationId: 1 })).toBe("this conversation");
    expect(delivery.transcriptOf(5)).toEqual({ kind: "web", conversationId: 5 });
  });

  it("neither drops nor repeats a notice when the commit with its state change fails", async () => {
    const composition = composeMipi({
      models: createModels(),
      model: { provider: "faux", modelId: "faux-1" },
    });
    const { delivery } = composition.connectors;
    const harness = await Harness.open(new MemoryStorage(), composition.options, ctx);
    try {
      await harness.commit(async (tx) => {
        (await tx.doc(TelegramChannel)).lastChat = CHAT;
        // The run cap used up and the spend cap reached, both today.
        const proactive = await tx.doc(Proactive);
        proactive.limit = 1;
        proactive.cap = { day: chicagoDay(NOON), count: 1, noticeSent: false };
        Object.assign(await tx.doc(Spend), { day: chicagoDay(NOON), spent: 2, limit: 1 });
      }, ctx);

      // A crash after the notice was enqueued, before the commit ends: nothing of it is stored.
      await expect(
        harness.commit(async (tx) => {
          await tellHeld(tx, delivery, "run-cap", undefined, NOON);
          await tellHeld(tx, delivery, "spend-cap", undefined, NOON);
          throw new Error("crash");
        }, ctx),
      ).rejects.toThrow("crash");
      expect((await harness.snapshot(TelegramOutbox, ctx))?.replies ?? []).toEqual([]);
      expect((await harness.snapshot(Proactive, ctx))?.cap?.noticeSent).toBe(false);
      expect((await harness.snapshot(Spend, ctx))?.noticeDay).toBeUndefined();

      // The retry tells once, and every later held run tells nothing more today.
      for (let attempt = 0; attempt < 3; attempt++) {
        await harness.commit(async (tx) => {
          await tellHeld(tx, delivery, "run-cap", undefined, NOON);
          await tellHeld(tx, delivery, "spend-cap", undefined, NOON);
          await tellHeld(tx, delivery, "paused", undefined, NOON);
        }, ctx);
      }
      const replies = (await harness.snapshot(TelegramOutbox, ctx))?.replies ?? [];
      expect(replies.map(({ id, chatId, chunks }) => [id, chatId, chunks[0]?.text])).toEqual([
        [`cap:${chicagoDay(NOON)}`, CHAT, CAP_NOTICE],
        [`spend-cap:${chicagoDay(NOON)}`, CHAT, SPEND_NOTICE],
      ]);
      expect((await harness.snapshot(Proactive, ctx))?.cap?.noticeSent).toBe(true);
      expect((await harness.snapshot(Spend, ctx))?.noticeDay).toBe(chicagoDay(NOON));
    } finally {
      await harness.close(ctx);
    }
  });

  it("waits to tell if Web Push is off, even with a saved device", async () => {
    const composition = composeMipi({
      models: createModels(),
      model: { provider: "faux", modelId: "faux-1" },
    });
    const { delivery } = composition.connectors;
    const harness = await Harness.open(new MemoryStorage(), composition.options, ctx);
    try {
      await harness.commit(async (tx) => {
        const proactive = await tx.doc(Proactive);
        proactive.limit = 1;
        (await tx.doc(WebPushSubscriptions)).subscriptions = [
          {
            id: "wps_0000000000000001",
            endpoint: "https://push.example.com/device",
            p256dh: `B${"A".repeat(86)}`,
            auth: "AAAAAAAAAAAAAAAAAAAAAA",
            label: "Phone",
            createdAt: NOON,
          },
        ];
        // No chat has written, and the held bot work answers on the web.
        await tellHeld(tx, delivery, "run-cap", { kind: "web", conversationId: 1 }, NOON);
      }, ctx);
      expect((await harness.snapshot(TelegramOutbox, ctx))?.replies ?? []).toEqual([]);
      expect((await harness.snapshot(WebPushOutbox, ctx))?.items ?? []).toEqual([]);
      expect((await harness.snapshot(Proactive, ctx))?.cap?.noticeSent).toBe(false);
    } finally {
      await harness.close(ctx);
    }
  });
});

describe("answer settlement", () => {
  it("does nothing more once closed mid-start: no watch, no reconcile, no alarm", async () => {
    const composition = composeMipi({
      models: createModels(),
      model: { provider: "faux", modelId: "faux-1" },
    });
    const harness = await Harness.open(new MemoryStorage(), composition.options, ctx);
    try {
      // A reminder waits for its answer, and its record is gone: a reconcile would settle it and send a notice.
      await harness.commit(async (tx) => {
        (await tx.doc(TelegramChannel)).lastChat = CHAT;
        (await tx.doc(Proactive)).pending = [
          {
            submissionId: 999,
            reminderId: "reminder:x",
            instruction: "Stretch",
            conversationId: 1,
            destination: { kind: "telegram", chatId: CHAT },
          },
        ];
      }, ctx);
      let wakeChanges = 0;
      const answers = new AnswerSettlement({
        harness,
        connectors: composition.connectors,
        onWakeChange: () => {
          wakeChanges += 1;
        },
        report: (message, error) => {
          throw new Error(`${message}: ${String(error)}`);
        },
      });
      // Maintenance closes it while its first read is in flight (`void answers.start()` in the agent).
      const started = answers.start();
      answers.close();
      await started;
      await answers.reconcile();
      answers.refresh();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(wakeChanges).toBe(0);
      expect(answers.wake()).toEqual({ active: false });
      expect((await harness.snapshot(Proactive, ctx))?.pending).toHaveLength(1);
      expect((await harness.snapshot(TelegramOutbox, ctx))?.replies ?? []).toEqual([]);

      // Open, the same input is settled and its notice queued.
      const open = new AnswerSettlement({
        harness,
        connectors: composition.connectors,
        onWakeChange: () => {},
        report: () => {},
      });
      await open.start();
      open.close();
      expect((await harness.snapshot(Proactive, ctx))?.pending).toEqual([]);
      expect(
        ((await harness.snapshot(TelegramOutbox, ctx))?.replies ?? []).map(({ id }) => id),
      ).toEqual([`unanswered:999:${CHAT}`]);
    } finally {
      await harness.close(ctx);
    }
  });

  it("keeps the stops of different chats apart when their runs end unanswered together (MIPI-213)", async () => {
    const { options, connectors } = composeMipi({
      models: createModels(),
      model: { provider: "faux", modelId: "faux-1" },
    });
    const harness = await Harness.open(new MemoryStorage(), options, ctx);
    const parent = 1;
    /** Work of MiPi's on a worker. Its record is gone, so it settles unanswered. */
    const work = (submissionId: number, worker: number, assignmentId: string, hop = 1) => ({
      submissionId,
      reminderId: `bot:${parent}:${assignmentId}`,
      instruction: assignmentId,
      conversationId: worker,
      destination: { kind: "bot", conversationId: parent, name: `Worker ${worker}`, hop },
      assignmentId,
      assignmentEpoch: 0,
    });
    try {
      await harness.commit(async (tx) => {
        const proactive = await tx.doc(Proactive);
        proactive.pending = [
          // One run of worker 11 with two assignments, the second further along the hops.
          work(901, 11, "a-one"),
          work(902, 11, "a-two", 3),
          work(903, 12, "b-one"),
          // It failed for another reason: no part of worker 12's stop.
          work(904, 12, "b-failed"),
          {
            submissionId: 905,
            reminderId: "reminder:x",
            instruction: "Stretch",
            conversationId: 13,
            destination: { kind: "telegram", chatId: CHAT },
          },
          // One run of a reminder and work its parent cancelled since: it still had the bot's 20 rounds.
          {
            submissionId: 906,
            reminderId: "reminder:y",
            instruction: "Water",
            conversationId: 14,
            destination: { kind: "telegram", chatId: CHAT },
          },
          work(907, 14, "c-cancelled"),
        ];
        // Where the owner is told of a bot's stopped work.
        (await tx.doc(TelegramChannel)).lastChat = CHAT;
        await bumpWorkerEpoch(tx, 14, parent);
        proactive.stopped = [901, 902, 903, 905, 906, 907].map((submissionId) => ({
          submissionId,
          reason: "run-limit" as const,
        }));
        Object.assign(await tx.doc(BotHops), { 901: 1, 902: 3, 903: 1, 904: 1 });
      }, ctx);
      await harness.commit((tx) => reconcileAnswers(tx, NOON, connectors), ctx);

      const replies = (await harness.snapshot(BotReplies, ctx))?.pending ?? [];
      expect(
        replies.map(({ from, assignmentId, alsoAnswers, hop, text }) => ({
          from,
          assignmentId,
          alsoAnswers: alsoAnswers ?? [],
          hop,
          text,
        })),
      ).toEqual([
        {
          from: 11,
          assignmentId: "a-one",
          alsoAnswers: ["a-two"],
          hop: 3,
          text: "The bot's work stopped after 20 rounds.",
        },
        {
          from: 12,
          assignmentId: "b-one",
          alsoAnswers: [],
          hop: 1,
          text: "The bot's work stopped after 20 rounds.",
        },
        {
          from: 12,
          assignmentId: "b-failed",
          alsoAnswers: [],
          hop: 1,
          text: "The bot couldn't answer (its record is gone).",
        },
      ]);
      const sent = (await harness.snapshot(TelegramOutbox, ctx))?.replies ?? [];
      expect(sent.flatMap(({ chunks }) => chunks.map(({ text }) => text))).toEqual([
        // Once for each worker's run, however many assignments it answered.
        "The bot's work stopped after 20 rounds.",
        "The bot's work stopped after 20 rounds.",
        'Your reminder "Stretch" stopped after 8 rounds.',
        'Your reminder "Water" stopped after 20 rounds.',
      ]);
    } finally {
      await harness.close(ctx);
    }
  });
});
