/**
 * The owner's daily caps (MIPI-180): the owner's over the lane's, a second notice the same day after a raise, the
 * release of replies a cap held, and the command's shape on the wire.
 */
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import { type ConversationId, Harness, MemoryStorage, type Tx } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { AnswerSettlement } from "../src/agent/answers.ts";
import { BotReplies } from "../src/agent/bot-messages.ts";
import { composeMipi } from "../src/agent/composition.ts";
import { ensureBots } from "../src/agent/bots.ts";
import { Bots } from "../src/agent/conversations.ts";
import { tellHeld, warnOwnerOverCap } from "../src/agent/gates.ts";
import { Proactive, setRunCap } from "../src/agent/proactive.ts";
import { setSpendCap, Spend } from "../src/agent/spend.ts";
import { TelegramOutbox } from "../src/doors/telegram/outbox.ts";
import { TelegramChannel } from "../src/doors/telegram/state.ts";
import { WebPushOutbox } from "../src/doors/web-push/outbox.ts";
import { WebPushSubscriptions } from "../src/doors/web-push/state.ts";
import { chicagoDay } from "../src/lib/cap-day.ts";
import { parseClientCommand } from "../src/protocol.ts";

const NOON = Date.UTC(2026, 11, 21, 18);
const DAY = 24 * 60 * 60_000;
const CHAT = 4242;

async function open() {
  const faux = fauxProvider();
  faux.setResponses(Array.from({ length: 20 }, () => fauxAssistantMessage([fauxText("Noted.")])));
  const models = createModels();
  models.setProvider(faux.provider);
  const composition = composeMipi({
    models,
    model: { provider: "faux", modelId: "faux-1" },
    webPushEnabled: () => true,
  });
  const harness = await Harness.open(new MemoryStorage(), composition.options, ctx);
  await ensureBots(harness, composition.profiles, NOON);
  const commit = <T>(change: (tx: Tx) => Promise<T>) => harness.commit(change, ctx);
  return { harness, commit, connectors: composition.connectors };
}

describe("the owner's caps over the lane's", () => {
  it("keeps the round cap whatever the lane says, until it is reset", async () => {
    const { harness, commit } = await open();
    const limits = async () => {
      const state = await harness.snapshot(Proactive, ctx);
      return [state?.limit, state?.limitOverride];
    };
    try {
      await commit((tx) => setRunCap(tx, 50, NOON));
      expect(await limits()).toEqual([50, undefined]);
      // Without an own cap the lane's is followed, as before.
      await commit((tx) => setRunCap(tx, 60, NOON));
      expect(await limits()).toEqual([60, undefined]);
      await commit((tx) => setRunCap(tx, 60, NOON, { kind: "value", value: 0 }));
      await commit((tx) => setRunCap(tx, 70, NOON + DAY));
      expect(await limits()).toEqual([0, 0]);
      await commit((tx) => setRunCap(tx, 70, NOON, { kind: "default" }));
      expect(await limits()).toEqual([70, undefined]);
    } finally {
      await harness.close(ctx);
    }
  });

  it("tells a spend cap turned off from one that follows the lane", async () => {
    const { harness, commit } = await open();
    const limits = async () => {
      const state = await harness.snapshot(Spend, ctx);
      return [state?.limit, state?.limitOverride];
    };
    try {
      await commit((tx) => setSpendCap(tx, 1, NOON, { kind: "off" }));
      await commit((tx) => setSpendCap(tx, 1, NOON));
      expect(await limits()).toEqual([undefined, null]);
      await commit((tx) => setSpendCap(tx, 1, NOON, { kind: "value", value: 0 }));
      expect(await limits()).toEqual([0, 0]);
      await commit((tx) => setSpendCap(tx, undefined, NOON, { kind: "default" }));
      expect(await limits()).toEqual([undefined, undefined]);
    } finally {
      await harness.close(ctx);
    }
  });
});

describe("a raised cap reached again the same day", () => {
  it("tells the owner again, under a new id, only when the new cap left room", async () => {
    const { harness, commit, connectors } = await open();
    const { delivery } = connectors;
    const day = chicagoDay(NOON);
    const ids = async () =>
      (await harness.snapshot(TelegramOutbox, ctx))?.replies.map(({ id }) => id) ?? [];
    /** The cap notices queued for the owner's device; the owner's own warning goes only where they wrote. */
    const pushes = async () =>
      (await harness.snapshot(WebPushOutbox, ctx))?.items.map(({ id }) => id) ?? [];
    /** All three notices, each as a door or a held run asks for it. */
    const tell = async (now: number) => {
      await commit(async (tx) => {
        await tellHeld(tx, delivery, "run-cap", undefined, now);
        await tellHeld(tx, delivery, "spend-cap", undefined, now);
      });
      await commit((tx) =>
        warnOwnerOverCap(tx, delivery, { kind: "telegram", chatId: CHAT } as never, now),
      );
    };
    const caps = (rounds: number, dollars: number) =>
      commit(async (tx) => {
        await setRunCap(tx, 50, NOON, { kind: "value", value: rounds });
        await setSpendCap(tx, 1, NOON, { kind: "value", value: dollars });
      });
    try {
      await commit(async (tx) => {
        (await tx.doc(TelegramChannel)).lastChat = CHAT;
        (await tx.doc(WebPushSubscriptions)).subscriptions = [
          {
            id: "phone",
            endpoint: "https://push.example/phone",
            p256dh: "key",
            auth: "auth",
            label: "Phone",
            createdAt: NOON,
          },
        ];
        (await tx.doc(Proactive)).cap = { day, count: 50, noticeSent: false };
        Object.assign(await tx.doc(Spend), { day, spent: 3, lastTotal: 0 });
      });
      await caps(50, 1);
      await tell(NOON);
      await tell(NOON);
      const first = [`cap:${day}`, `spend-cap:${day}`, `spend-owner:${day}`];
      expect(await ids()).toEqual(first);

      // Raised, but not past today's figures: nothing opened, so nothing new to say.
      await caps(49, 2);
      await tell(NOON);
      expect(await ids()).toEqual(first);

      await caps(60, 5);
      expect((await harness.snapshot(Proactive, ctx))?.cap).toMatchObject({
        count: 50,
        noticeSent: false,
      });
      await commit(async (tx) => {
        (await tx.doc(Proactive)).cap!.count = 60;
        (await tx.doc(Spend)).spent = 5;
      });
      await tell(NOON);
      const second = [`cap:${day}:1`, `spend-cap:${day}:1`, `spend-owner:${day}:1`];
      expect(await ids()).toEqual([...first, ...second]);
      expect(await pushes()).toEqual(
        [first[0], first[1], second[0], second[1]].map((id) => `${id}@phone`),
      );

      // The next day starts with plain ids.
      const next = chicagoDay(NOON + DAY);
      await commit(async (tx) => {
        (await tx.doc(Proactive)).cap = { day: next, count: 60, noticeSent: false };
        Object.assign(await tx.doc(Spend), { day: next, spent: 5 });
      });
      await tell(NOON + DAY);
      expect((await ids()).slice(6)).toEqual([
        `cap:${next}`,
        `spend-cap:${next}`,
        `spend-owner:${next}`,
      ]);
    } finally {
      await harness.close(ctx);
    }
  });
});

describe("replies a cap held", () => {
  /** A settlement over MiPi with one finished worker's reply waiting, at a reached or zero round cap. */
  async function held(limit: number) {
    const opened = await open();
    const { harness, commit, connectors } = opened;
    const mainId = (await harness.snapshot(Bots, ctx))!.mainId as ConversationId;
    await commit(async (tx) => {
      const proactive = await tx.doc(Proactive);
      proactive.limit = limit;
      proactive.cap = { day: chicagoDay(Date.now()), count: limit, noticeSent: true };
      (await tx.doc(BotReplies)).pending = [
        { id: "answer:1", target: mainId, name: "Walker", text: "Done.", hop: 1 },
      ] as never;
    });
    const alarms: Array<number | undefined> = [];
    const look = { fails: false };
    const reached = Promise.withResolvers<void>();
    const go = Promise.withResolvers<void>();
    /** Stops a look after it read the old cap and before it stores the time it holds the reply until. */
    const paused = new Proxy(harness, {
      get(target, key) {
        if (key === "commit") {
          return async (change: (tx: Tx) => unknown, context: typeof ctx) => {
            if (look.fails) throw new Error("Storage is busy");
            const result = await target.commit(change, context);
            if (typeof result === "number" && result > Date.now()) {
              reached.resolve();
              await go.promise;
            }
            return result;
          };
        }
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const answers: AnswerSettlement = new AnswerSettlement({
      harness: paused,
      connectors,
      onWakeChange: () => void alarms.push(answers.wake().at),
      report: (message, error) => {
        throw new Error(message, { cause: error });
      },
    });
    const waiting = async () => (await harness.snapshot(BotReplies, ctx))?.pending.length;
    return {
      ...opened,
      answers,
      alarms,
      look,
      reached,
      go,
      waiting,
      close: async () => {
        answers.close();
        await harness.waitForIdle(ctx);
        await harness.close(ctx);
      },
    };
  }

  it("go at once when a cap changes, even while a look under the old cap is in flight", async () => {
    const agent = await held(1);
    try {
      const looking = agent.answers.reconcile();
      await agent.reached.promise;
      await agent.commit((tx) => setRunCap(tx, 50, Date.now(), { kind: "default" }));
      const released = agent.answers.releaseHeldReplies();
      agent.go.resolve();
      await Promise.all([looking, released]);
      expect(await agent.waiting()).toBe(0);
      expect(agent.answers.wake().at).toBeUndefined();
    } finally {
      await agent.close();
    }
  });

  it.each([1, 0])("have the alarm come back when the look after a cap of %i fails", async (cap) => {
    const agent = await held(cap);
    agent.go.resolve();
    try {
      await agent.answers.reconcile();
      // Held until midnight at a reached cap, and with no time at all at 0.
      if (cap === 0) expect(agent.answers.wake().at).toBeUndefined();
      else expect(agent.alarms.at(-1)).toBeGreaterThan(Date.now());
      await agent.commit((tx) => setRunCap(tx, 50, Date.now(), { kind: "default" }));
      agent.look.fails = true;
      await expect(agent.answers.releaseHeldReplies()).rejects.toThrow("Storage is busy");
      // What the alarm was last set for, not only what this instance remembers.
      expect(agent.alarms.at(-1)).toBeLessThanOrEqual(Date.now());
      expect(agent.answers.wake().at).toBeLessThanOrEqual(Date.now());
      agent.look.fails = false;
      await agent.answers.run();
      expect(await agent.waiting()).toBe(0);
      // Nothing waits any more, so nothing keeps the alarm.
      expect(agent.answers.wake().at).toBeUndefined();
    } finally {
      await agent.close();
    }
  });

  it.each([1, 0])("tell the owner once that they wait at a cap of %i, never at 0", async (cap) => {
    const agent = await held(cap);
    agent.go.resolve();
    try {
      await agent.commit(async (tx) => {
        (await tx.doc(TelegramChannel)).lastChat = CHAT;
        (await tx.doc(Proactive)).cap!.noticeSent = false;
      });
      await agent.answers.reconcile();
      await agent.answers.releaseHeldReplies();
      expect(await agent.waiting()).toBe(1);
      const replies = (await agent.harness.snapshot(TelegramOutbox, ctx))?.replies ?? [];
      expect(replies.map(({ id }) => id)).toEqual(
        cap === 0 ? [] : [`cap:${chicagoDay(Date.now())}`],
      );
    } finally {
      await agent.close();
    }
  });

  it("go when a cap of 0 is raised, and wait on when the change leaves no room", async () => {
    const agent = await held(0);
    agent.go.resolve();
    try {
      await agent.answers.reconcile();
      await agent.answers.releaseHeldReplies();
      expect(await agent.waiting()).toBe(1);
      await agent.commit((tx) => setRunCap(tx, 0, Date.now(), { kind: "value", value: 1 }));
      await agent.answers.releaseHeldReplies();
      expect(await agent.waiting()).toBe(0);
    } finally {
      await agent.close();
    }
  });
});

describe("usage.caps.update on the wire", () => {
  const parse = (body: object) =>
    parseClientCommand(JSON.stringify({ type: "usage.caps.update", requestId: "r-1", ...body }));

  it("takes one cap or both, by kind", () => {
    const both = { dailyRunCap: { kind: "value", value: 0 }, dailySpendCap: { kind: "off" } };
    expect(parse(both)).toEqual({ type: "usage.caps.update", requestId: "r-1", ...both });
    expect(parse({ dailyRunCap: { kind: "default" } })).toEqual({
      type: "usage.caps.update",
      requestId: "r-1",
      dailyRunCap: { kind: "default" },
    });
  });

  it.each([
    {},
    { dailyRunCap: null },
    { dailyRunCap: 5 },
    { dailyRunCap: { kind: "off" } },
    // JSON's NaN and Infinity.
    { dailyRunCap: { kind: "value", value: null } },
    { dailySpendCap: { kind: "value", value: "5" } },
    { dailySpendCap: { kind: "default", value: 5 } },
    { dailySpendCap: { kind: "off" }, paused: false },
  ])("refuses %j", (body) => {
    expect(() => parse(body)).toThrow();
  });
});
