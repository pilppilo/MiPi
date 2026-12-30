import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { applyImmutable, type Op } from "@earendil-works/chord/delta";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import {
  type ConversationId,
  type ConversationView,
  createRegistry,
  type EntryRecord,
  Harness,
  type HarnessOptions,
  type InboxState,
  UsageDoc,
} from "@earendil-works/pi-durable";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { describe, expect, it, vi } from "vitest";
import { withSpikeToken } from "./spike.ts";
import { Bots, clearBotFields, ConversationMeta } from "../src/agent/conversations.ts";
import { createBot, createCobot } from "../src/agent/bots.ts";
import { PROFILES } from "./mipi.ts";
import { PlanDoc } from "../src/extensions/builtin/plans/plan.ts";
import { createHarnessOptions } from "../src/agent/composition.ts";
import { HEARTBEAT_MS } from "../src/agent/alarm.ts";
import { ProviderLimits } from "../src/agent/limits.ts";
import { BotReplies } from "../src/agent/bot-messages.ts";
import { Proactive } from "../src/agent/proactive.ts";
import { Spend } from "../src/agent/spend.ts";
import { AgentSettings } from "../src/agent/settings.ts";
import { capDay } from "../src/lib/cap-day.ts";
import { MEMORY_IDLE_MS } from "../src/extensions/builtin/memory/memory-pass.ts";
import worker from "../src/worker/index.ts";
import { SessionClient } from "../src/client/session/session-client.ts";
import {
  type CommandResult,
  type ConversationSummary,
  type ModelOptions,
  type ServerEvent,
  parseServerEventEnvelope,
  MAX_CLIENT_FRAME_CHARACTERS,
  queuedInputs,
} from "../src/protocol.ts";
import { DeliverScheduledInstruction } from "../src/extensions/builtin/reminders/schedule-task.ts";
import { MemoryDoc } from "../src/extensions/builtin/memory/memory.ts";
import { approvalsIn, noticeText } from "../src/agent/approvals.ts";
import { Vault } from "../src/agent/vault.ts";
import type { ApprovalSummary, VaultItem, VaultList } from "../src/protocol.ts";
import { clampThinkingLevel, goModels, MODEL_PROVIDER } from "../src/agent/pi/models.ts";
import { GO_MODELS_URL } from "../src/extensions/optional/opencode-go/models.ts";
import { GO_USAGE_URL } from "../src/extensions/optional/opencode-go/usage.ts";

/**
 * Opens a socket on a session's object directly. The Worker routes only the owner's id (tested on its own), and each
 * test here needs an object of its own.
 */
const openSession = (url: string): Promise<Response> => {
  const sessionId = decodeURIComponent(new URL(url).pathname.split("/").at(-1)!);
  return env.AGENT.getByName(sessionId).fetch(
    new Request(url, { headers: { Upgrade: "websocket" } }),
  );
};

type ProtocolMessage = {
  readonly type?: string;
  readonly conversationId?: number;
  readonly usernames?: readonly string[];
};

const userEntryText = (entry: EntryRecord): string | undefined => {
  const message = entry.model?.[0];
  if (message?.role !== "user") return undefined;
  if (typeof message.content === "string") return message.content;
  return message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
};

/** User texts in a view: entries of the window, and inputs queued in `pi.inbox`. */
/** `[speaker · local time]\ntext` → `[speaker]\ntext`: the stamp's time differs per run (stamp.ts has its own tests). */
const withoutTime = (text: string): string =>
  text.replace(/^\[([^\]\n]*?) · [^\]\n]*\]\n/, "[$1]\n");

const submittedTexts = (view: ConversationView | undefined): readonly string[] => [
  ...(view?.entries ?? []).flatMap((entry) => {
    const text = userEntryText(entry);
    return text === undefined ? [] : [withoutTime(text)];
  }),
  ...queuedInputs(view?.docs["pi.inbox"] as InboxState | undefined).map(({ text }) =>
    withoutTime(text),
  ),
];

const sessionSocketUrl = (sessionId: string, username: string, clientId: string): string => {
  const url = new URL(`https://example.com/api/sessions/${sessionId}`);
  url.searchParams.set("username", username);
  url.searchParams.set("_pk", clientId);
  return url.href;
};

const jsonMessages = (socket: WebSocket) => {
  const queued: unknown[] = [];
  const waiting: Array<(value: unknown) => void> = [];
  /** Each conversation's view as the frames received so far leave it. */
  const views = new Map<number, ConversationView>();
  socket.addEventListener("message", (event) => {
    const value: unknown = JSON.parse(String(event.data));
    const frame = value as {
      type?: string;
      conversationId?: number;
      view?: ConversationView;
      ops?: Op[];
    };
    if (frame.type === "conversation.view") views.set(frame.conversationId!, frame.view!);
    if (frame.type === "conversation.ops") {
      views.set(
        frame.conversationId!,
        applyImmutable(views.get(frame.conversationId!), frame.ops!),
      );
    }
    const resolve = waiting.shift();
    if (resolve === undefined) queued.push(value);
    else resolve(value);
  });
  const next = <T>(): Promise<T> => {
    const value = queued.shift();
    return value === undefined
      ? new Promise((resolve) => waiting.push((message) => resolve(message as T)))
      : Promise.resolve(value as T);
  };
  const nextMatching = async <T>(predicate: (value: T) => boolean): Promise<T> => {
    for (;;) {
      const value = await next<T>();
      if (predicate(value)) return value;
    }
  };
  return {
    views,
    next,
    nextMatching,
    /** Reads frames until the view of `conversationId` satisfies `predicate`. */
    untilView: async (
      conversationId: number,
      predicate: (view: ConversationView) => boolean,
    ): Promise<ConversationView> => {
      for (;;) {
        const view = views.get(conversationId);
        if (view !== undefined && predicate(view)) return view;
        await next();
      }
    },
    /**
     * Session snapshot, the pending approvals, the bots' looks and their work for one another, the bound bot's view
     * (MiPi's at first), and typing presence: the bot's id.
     */
    skipConnectFrames: async (): Promise<number> => {
      let opened: number | undefined;
      for (let index = 0; index < 6; index++) {
        const frame = await next<{ type?: string; conversationId?: number }>();
        if (frame.type === "conversation.view") opened = frame.conversationId;
      }
      if (opened === undefined) throw new Error("The session opened no conversation");
      return opened;
    },
  };
};

/**
 * Write state as an earlier process would have. The live Session keeps its own harness open, so seed through a
 * separate harness and then evict, letting the next request reopen the Session from storage.
 */
async function seedSession<T>(
  sessionId: string,
  options: HarnessOptions | ((sql: SqlStorage) => Promise<HarnessOptions>),
  seed: (harness: Harness) => Promise<T>,
): Promise<T> {
  const stub = env.AGENT.getByName(sessionId);
  const result = await runInDurableObject(stub, async (_instance, state) => {
    // Let the Session finish opening its harness before writing beside it.
    await state.blockConcurrencyWhile(async () => {});
    const storage = await openDurableObjectSqliteStorage(state.storage);
    const harness = await Harness.open(
      storage,
      typeof options === "function" ? await options(state.storage.sql) : options,
      BACKGROUND_CONTEXT,
    );
    try {
      return await seed(harness);
    } finally {
      await harness.close(BACKGROUND_CONTEXT);
    }
  });
  await evictDurableObject(stub);
  return result;
}

/**
 * Puts a conversation on a model that never answers, and returns its id: MiPi (which the web door opens) unless named,
 * or `root`, Pi Durable's root conversation, which stands for a chat from before bots.
 */
const configureOfflineModel = (
  sessionId: string,
  target: "main" | "root" | number = "main",
): Promise<number> =>
  seedSession(sessionId, createHarnessOptions(), async (harness) => {
    const id =
      target === "root"
        ? (await harness.root(BACKGROUND_CONTEXT)).id
        : target === "main"
          ? await harness.commit(async (tx) => (await tx.doc(Bots)).mainId, BACKGROUND_CONTEXT)
          : target;
    const conversation = await harness.conversation(id as ConversationId, BACKGROUND_CONTEXT);
    if (conversation === undefined) throw new Error(`Conversation ${id} is missing`);
    await conversation.configure(
      { model: { provider: "offline", modelId: "offline" }, tools: [] },
      BACKGROUND_CONTEXT,
    );
    return id!;
  });

/** A purpose bot named Garden, as `bot.create` makes it. */
const seedGarden = (harness: Harness): Promise<ConversationId> =>
  harness.commit(
    (tx) =>
      createBot(
        tx,
        {
          kind: "bot",
          name: "Garden",
          purpose: "Look after the garden.",
          profile: "default",
          createdBy: "owner",
        },
        PROFILES,
      ),
    BACKGROUND_CONTEXT,
  );

/** A cobot of `bot`, as its `create_cobot` leaves it (MIPI-136): only bots make cobots, never the web. */
const seedCobot = (
  harness: Harness,
  bot: ConversationId,
  name: string,
  profile: "default" | "empty",
): Promise<ConversationId> =>
  harness.commit(
    (tx) =>
      createCobot(
        tx,
        bot,
        { name, purpose: name === "Seedlings" ? "Raise seedlings." : "Work alone.", profile },
        PROFILES,
      ),
    BACKGROUND_CONTEXT,
  );

const seedUserEntry = (sessionId: string, content: string): Promise<number> => {
  const models = createModels();
  const faux = fauxProvider();
  faux.setResponses([fauxAssistantMessage([fauxText("Seeded")])]);
  models.setProvider(faux.provider);
  return seedSession(sessionId, { models, registry: createRegistry() }, async (harness) => {
    const root = await harness.root(BACKGROUND_CONTEXT, {
      agent: { model: { provider: "faux", modelId: "faux-1" }, tools: [] },
    });
    const submission = await root.submit(
      { type: "input", content, requestId: "seed" },
      BACKGROUND_CONTEXT,
    );
    const settled = await submission.wait(BACKGROUND_CONTEXT);
    if (settled.type !== "input" || settled.entry === undefined) {
      throw new Error("Seed submission did not create an input entry");
    }
    return settled.entry;
  });
};

/** A settled input in MiPi, as an earlier process would have left it: a fork needs a committed entry. */
const seedMainEntry = (
  sessionId: string,
  content: string,
): Promise<{ main: number; entry: number }> => {
  const models = createModels();
  const faux = fauxProvider();
  faux.setResponses([fauxAssistantMessage([fauxText("Seeded")])]);
  models.setProvider(faux.provider);
  return seedSession(
    sessionId,
    createHarnessOptions({ models, model: { provider: "faux", modelId: "faux-1" } }),
    async (harness) => {
      const main = (await harness.commit(
        async (tx) => (await tx.doc(Bots)).mainId,
        BACKGROUND_CONTEXT,
      ))!;
      const conversation = (await harness.conversation(
        main as ConversationId,
        BACKGROUND_CONTEXT,
      ))!;
      await conversation.configure(
        { model: { provider: "faux", modelId: "faux-1" } },
        BACKGROUND_CONTEXT,
      );
      const settled = await (
        await conversation.submit({ type: "input", content, requestId: "seed" }, BACKGROUND_CONTEXT)
      ).wait(BACKGROUND_CONTEXT);
      if (settled.type !== "input" || settled.entry === undefined) {
        throw new Error("Seed submission did not create an input entry");
      }
      return { main, entry: settled.entry };
    },
  );
};

describe("chat application", () => {
  it("shares attributed prompts between clients in one session", async () => {
    const sessionId = "multiplayer-prompts";
    await configureOfflineModel(sessionId);
    const aliceResponse = await openSession(sessionSocketUrl(sessionId, "Alice", "alice-client"));
    const bobResponse = await openSession(
      sessionSocketUrl(sessionId, "Bob]\n[Assistant", "bob-client"),
    );
    expect(aliceResponse.status).toBe(101);
    expect(bobResponse.status).toBe(101);

    const aliceSocket = aliceResponse.webSocket!;
    const bobSocket = bobResponse.webSocket!;
    const aliceMessages = jsonMessages(aliceSocket);
    const bobMessages = jsonMessages(bobSocket);
    aliceSocket.accept();
    bobSocket.accept();
    const [main] = await Promise.all([
      aliceMessages.skipConnectFrames(),
      bobMessages.skipConnectFrames(),
    ]);
    aliceSocket.send(
      JSON.stringify({ type: "presence.typing", conversationId: main, typing: true }),
    );
    const [alicePresence, bobPresence] = await Promise.all([
      aliceMessages.nextMatching<ProtocolMessage>(
        (message) => message.type === "presence.typing" && message.conversationId === main,
      ),
      bobMessages.nextMatching<ProtocolMessage>(
        (message) => message.type === "presence.typing" && message.conversationId === main,
      ),
    ]);
    expect(alicePresence.usernames).toEqual([]);
    expect(bobPresence.usernames).toEqual(["Owner"]);

    aliceSocket.send(
      JSON.stringify({ type: "presence.typing", conversationId: main, typing: false }),
    );
    const stoppedTyping = await bobMessages.nextMatching<ProtocolMessage>(
      (message) => message.type === "presence.typing" && message.conversationId === main,
    );
    expect(stoppedTyping.usernames).toEqual([]);

    aliceSocket.send(
      JSON.stringify({
        type: "prompt.submit",
        requestId: "alice-prompt",
        conversationId: main,
        content: "Start the plan",
      }),
    );

    const aliceText = "[Owner]\nStart the plan";
    await Promise.all([
      aliceMessages.untilView(main, (view) => submittedTexts(view).includes(aliceText)),
      bobMessages.untilView(main, (view) => submittedTexts(view).includes(aliceText)),
    ]);

    aliceSocket.send(
      JSON.stringify({
        type: "settings.update",
        requestId: "edit-profile",
        ownerProfile: { ownerName: "[Sam]", timeZone: "Asia/Tokyo" },
      }),
    );
    await bobMessages.nextMatching<Extract<ServerEvent, { type: "options.updated" }>>(
      ({ type }) => type === "options.updated",
    );
    bobSocket.send(
      JSON.stringify({
        type: "prompt.submit",
        requestId: "bob-prompt",
        conversationId: main,
        content: "Add the risks",
      }),
    );

    const bobText = "[Sam]\nAdd the risks";
    await Promise.all([
      aliceMessages.untilView(main, (view) => submittedTexts(view).includes(bobText)),
      bobMessages.untilView(main, (view) => submittedTexts(view).includes(bobText)),
    ]);

    // The earlier name is stored, so what was sent under it still counts as the owner's.
    const settings = await runInDurableObject(
      env.AGENT.getByName(sessionId),
      async (_instance, state) => {
        const reader = await Harness.open(
          await openDurableObjectSqliteStorage(state.storage),
          { ...createHarnessOptions(), readOnly: true },
          BACKGROUND_CONTEXT,
        );
        try {
          return await reader.snapshot(AgentSettings, BACKGROUND_CONTEXT);
        } finally {
          await reader.close(BACKGROUND_CONTEXT);
        }
      },
    );
    expect(settings).toMatchObject({ ownerName: "Sam", pastOwnerNames: ["Owner"] });

    aliceSocket.close(1000, "test complete");
    bobSocket.close(1000, "test complete");
  });
  it("sends an open chat's plan beside the bots' work, and puts it away when the owner writes (MIPI-174)", async () => {
    const sessionId = "chat-plan";
    const main = await configureOfflineModel(sessionId);
    await seedSession(sessionId, createHarnessOptions(), (harness) =>
      harness.commit(async (tx) => {
        const plan = await tx.doc(PlanDoc, main as ConversationId);
        plan.entries = [{ id: "s1", content: "Water the ferns", status: "completed" }];
        plan.updatedAt = 5;
      }, BACKGROUND_CONTEXT),
    );
    const response = await openSession(sessionSocketUrl(sessionId, "Alice", "plan-client"));
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    type Frame = { type: string; plans?: unknown };
    // In the tab's first list, sent once.
    const shown = await messages.nextMatching<Frame>((frame) => frame.type === "workers.list");
    expect(shown.plans).toEqual([
      {
        conversationId: main,
        entries: [{ id: "s1", content: "Water the ferns", status: "completed" }],
        updatedAt: 5,
      },
    ]);
    socket.send(
      JSON.stringify({ type: "conversation.open", requestId: "settled", conversationId: main }),
    );
    let again = 0;
    await messages.nextMatching<Frame & { requestId?: string }>((frame) => {
      if (frame.type === "workers.list") again++;
      return frame.requestId === "settled";
    });
    expect(again).toBe(0);
    // A second tab goes to another chat. The first one closes, and its chat's plan goes from the list.
    const second = await openSession(sessionSocketUrl(sessionId, "Alice", "plan-client-2"));
    const other = second.webSocket!;
    const otherMessages = jsonMessages(other);
    other.accept();
    await otherMessages.skipConnectFrames();
    other.send(JSON.stringify({ type: "chat.create", requestId: "side", name: "Side chat" }));
    await otherMessages.nextMatching<{ type: string; requestId?: string }>(
      (frame) => frame.type === "command.result" && frame.requestId === "side",
    );
    socket.close(1000, "closed");
    const pruned = await otherMessages.nextMatching<Frame>(
      (frame) => frame.type === "workers.list",
    );
    expect(pruned).toEqual({ type: "workers.list", workers: [] });
    // Back on the chat, its plan is there again.
    other.send(
      JSON.stringify({ type: "conversation.open", requestId: "back", conversationId: main }),
    );
    const back = await otherMessages.nextMatching<Frame>((frame) => frame.type === "workers.list");
    expect(back.plans).toEqual(shown.plans);
    // The agent restarts under the tab: the list comes again, once.
    await evictDurableObject(env.AGENT.getByName(sessionId));
    other.send(
      JSON.stringify({ type: "conversation.open", requestId: "woken", conversationId: main }),
    );
    const lists: Frame[] = [];
    await otherMessages.nextMatching<Frame & { requestId?: string }>((frame) => {
      if (frame.type === "workers.list") lists.push(frame);
      return frame.requestId === "woken";
    });
    expect(lists.map(({ plans }) => plans)).toEqual([shown.plans]);
    other.send(
      JSON.stringify({
        type: "prompt.submit",
        requestId: "next",
        conversationId: main,
        content: "Thanks",
      }),
    );
    const gone = await otherMessages.nextMatching<Frame>((frame) => frame.type === "workers.list");
    expect(gone).toEqual({ type: "workers.list", workers: [] });

    // A tab that stayed connected while the agent was evicted is told again, also that there is nothing any more.
    await evictDurableObject(env.AGENT.getByName(sessionId));
    other.send(JSON.stringify({ type: "presence.visible", visible: true }));
    const woken = await otherMessages.nextMatching<Frame>((frame) => frame.type === "workers.list");
    expect(woken).toEqual({ type: "workers.list", workers: [] });
    other.close(1000, "test complete");
  });
  it("replaces the heartbeat with the memory pass's wake once a submitted turn settles", async () => {
    const sessionId = "heartbeat-cleared";
    await configureOfflineModel(sessionId);
    const stub = env.AGENT.getByName(sessionId);
    const response = await openSession(sessionSocketUrl(sessionId, "Alice", "heartbeat-client"));
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    const main = await messages.skipConnectFrames();

    socket.send(
      JSON.stringify({
        type: "prompt.submit",
        requestId: "heartbeat-prompt",
        conversationId: main,
        content: "Answer and go idle",
      }),
    );
    await messages.nextMatching<{ type: string; requestId?: string }>(
      (message) => message.type === "command.result" && message.requestId === "heartbeat-prompt",
    );

    // Whatever the submit path armed, the 60-second heartbeat goes once nothing can run. What stays is the memory
    // pass's wake (M8), when the conversation will have been idle for `MEMORY_IDLE_MS`: no heartbeat while waiting.
    let alarm: number | null = null;
    for (let attempt = 0; attempt < 200; attempt++) {
      alarm = await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
      if (alarm !== null && alarm > Date.now() + 10 * HEARTBEAT_MS) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(alarm).toBeGreaterThan(Date.now() + MEMORY_IDLE_MS - 60_000);
    expect(alarm).toBeLessThanOrEqual(Date.now() + MEMORY_IDLE_MS);

    // A new name wakes nothing, so an idle agent stays idle.
    socket.send(
      JSON.stringify({
        type: "settings.update",
        requestId: "idle-rename",
        ownerProfile: { ownerName: "Sam", timeZone: "UTC" },
      }),
    );
    await messages.nextMatching<{ type: string; requestId?: string }>(
      (message) => message.type === "command.result" && message.requestId === "idle-rename",
    );
    expect(await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm())).toBe(
      alarm,
    );
    socket.close(1000, "test complete");
  });

  it("deduplicates a retried prompt by request ID", async () => {
    const sessionId = "retried-prompt";
    await configureOfflineModel(sessionId);
    const response = await openSession(sessionSocketUrl(sessionId, "Alice", "retry-client"));
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    const main = await messages.skipConnectFrames();

    const command = JSON.stringify({
      type: "prompt.submit",
      requestId: "stable-request",
      conversationId: main,
      content: "Only once",
    });
    socket.send(command);
    socket.send(command);

    type Acknowledgement = {
      type: string;
      requestId?: string;
      submissionId?: number;
    };
    const isAcknowledgement = (message: Acknowledgement): boolean =>
      message.type === "command.result" && message.requestId === "stable-request";
    const acknowledgements = [
      await messages.nextMatching<Acknowledgement>(isAcknowledgement),
      await messages.nextMatching<Acknowledgement>(isAcknowledgement),
    ];
    expect(acknowledgements[0]?.submissionId).toEqual(expect.any(Number));
    expect(acknowledgements[0]?.submissionId).toBe(acknowledgements[1]?.submissionId);

    const closed = new Promise<void>((resolve) =>
      socket.addEventListener("close", () => resolve(), { once: true }),
    );
    socket.close(1000, "reconnect test");
    await closed;
    await evictDurableObject(env.AGENT.getByName(sessionId));
    const reopened = await openSession(sessionSocketUrl(sessionId, "Alice", "retry-client-2"));
    const reopenedSocket = reopened.webSocket!;
    const reopenedMessages = jsonMessages(reopenedSocket);
    reopenedSocket.accept();
    expect(await reopenedMessages.skipConnectFrames()).toBe(main);
    expect(
      submittedTexts(reopenedMessages.views.get(main)).filter(
        (text) => text === "[Owner]\nOnly once",
      ),
    ).toHaveLength(1);
    reopenedSocket.close(1000, "test complete");
  });
  it("titles a conversation from its first message and switches its profile", async () => {
    const sessionId = "titles-and-profiles";
    // A chat from before bots (the root): MiPi's profile never changes (COD-197).
    const chat = await configureOfflineModel(sessionId, "root");
    const response = await openSession(sessionSocketUrl(sessionId, "Alice", "titles-client"));
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    await messages.skipConnectFrames();

    type Snapshot = {
      type: string;
      session?: { conversations: Array<{ id: number; title?: string; profile?: string }> };
    };
    type Result = { type: string; requestId?: string; ok?: boolean; error?: { message: string } };
    const root = (snapshot: Snapshot) =>
      snapshot.session?.conversations.find(({ id }) => id === chat);

    socket.send(
      JSON.stringify({
        type: "prompt.submit",
        requestId: "first",
        conversationId: chat,
        content: "Plan the week",
      }),
    );
    const titled = await messages.nextMatching<Snapshot>(
      (message) => message.type === "session.snapshot" && root(message)?.title !== undefined,
    );
    expect(root(titled)).toMatchObject({ title: "Plan the week" });

    socket.send(
      JSON.stringify({
        type: "conversation.configure",
        requestId: "to-empty",
        conversationId: chat,
        profile: "empty",
      }),
    );
    const switched = await messages.nextMatching<Snapshot>(
      (message) => message.type === "session.snapshot" && root(message)?.profile === "empty",
    );
    expect(root(switched)).toMatchObject({ title: "Plan the week", profile: "empty" });

    socket.send(
      JSON.stringify({
        type: "conversation.configure",
        requestId: "bad",
        conversationId: chat,
        profile: "coding",
      }),
    );
    const refused = await messages.nextMatching<Result>(
      (message) => message.type === "command.result" && message.requestId === "bad",
    );
    expect(refused).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining("not a profile") },
    });
    socket.close(1000, "test complete");
  });

  it("sets a bot's personality from its settings, only on MiPi and purpose bots (MIPI-147)", async () => {
    const response = await openSession(sessionSocketUrl("personality", "Alice", "personality-1"));
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    const main = (
      await messages.nextMatching<{ type: string; conversationId: number }>(
        ({ type }) => type === "conversation.view",
      )
    ).conversationId;
    type Summary = { id: number; personality?: unknown };
    type Snapshot = { type: string; session?: { conversations: Summary[] } };
    const send = async (command: Record<string, unknown>) => {
      const requestId = crypto.randomUUID();
      socket.send(JSON.stringify({ ...command, requestId }));
      return messages.nextMatching<{
        type: string;
        requestId?: string;
        ok?: boolean;
        conversationId?: number;
        error?: { message: string };
        message?: string;
      }>(
        (message) =>
          message.type === "error" ||
          (message.type === "command.result" && message.requestId === requestId),
      );
    };
    const summaryOf = (snapshot: Snapshot, id: number) =>
      snapshot.session?.conversations.find((summary) => summary.id === id);
    try {
      const bot = (
        await send({
          type: "bot.create",
          name: "Voice",
          purpose: "Test voices.",
          profile: "default",
        })
      ).conversationId!;
      // Invisible characters and outer spaces go; the preset and note come back on the summary. The agent sends the
      // snapshot before the command's result.
      const configured = async (conversationId: number, personality: unknown) => {
        const requestId = crypto.randomUUID();
        socket.send(
          JSON.stringify({
            type: "conversation.configure",
            requestId,
            conversationId,
            personality,
          }),
        );
        // The result and the snapshot with the change, in either order.
        let snapshot: Snapshot | undefined;
        let result: { type: string; requestId?: string; ok?: boolean } | undefined;
        while (snapshot === undefined || result === undefined) {
          const frame = await messages.next<Snapshot & { requestId?: string; ok?: boolean }>();
          if (frame.type === "session.snapshot" && summaryOf(frame, conversationId) !== undefined) {
            snapshot = frame;
          }
          if (frame.type === "command.result" && frame.requestId === requestId) result = frame;
        }
        expect(result).toMatchObject({ ok: true });
        return snapshot;
      };
      const set = await configured(bot, {
        preset: "warm",
        note: "  Dry\u200b humor\r\nShort replies  ",
      });
      expect(summaryOf(set, bot)?.personality).toEqual({
        preset: "warm",
        note: "Dry humor\nShort replies",
      });
      const formal = await configured(main, { preset: "formal" });
      expect(summaryOf(formal, main)?.personality).toEqual({ preset: "formal" });

      // A side chat has no bot voice of its own.
      const side = (await send({ type: "chat.create", name: "Side" })).conversationId!;
      expect(
        await send({
          type: "conversation.configure",
          conversationId: side,
          personality: { preset: "playful" },
        }),
      ).toMatchObject({
        ok: false,
        error: { message: expect.stringContaining("Only MiPi and purpose bots") },
      });
      // Back to the default: the summary carries none.
      const cleared = await configured(bot, null);
      expect(summaryOf(cleared, bot)).toBeDefined();
      expect(summaryOf(cleared, bot)?.personality).toBeUndefined();
      expect(summaryOf(cleared, main)?.personality).toEqual({ preset: "formal" });
    } finally {
      socket.close(1000, "test complete");
    }
  });

  it("turns a bot's tool groups on and off from the web, on its summary (MIPI-153)", async () => {
    const response = await openSession(sessionSocketUrl("tool-groups", "Alice", "tool-groups-1"));
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    type Summary = { id: number; toolGroups?: string[] };
    type Snapshot = {
      type: string;
      session?: { conversations: Summary[]; capabilities?: string[] };
    };
    const first = await messages.nextMatching<Snapshot>(({ type }) => type === "session.snapshot");
    expect(first.session?.capabilities).toEqual(
      expect.arrayContaining(["bot.toolGroups", "computers"]),
    );
    const main = (
      await messages.nextMatching<{ type: string; conversationId: number }>(
        ({ type }) => type === "conversation.view",
      )
    ).conversationId;
    const configure = async (toolGroups: Record<string, boolean>) => {
      const requestId = crypto.randomUUID();
      socket.send(
        JSON.stringify({
          type: "conversation.configure",
          requestId,
          conversationId: main,
          toolGroups,
        }),
      );
      let snapshot: Snapshot | undefined;
      let result: { type: string; requestId?: string; ok?: boolean } | undefined;
      while (snapshot === undefined || result === undefined) {
        const frame = await messages.next<Snapshot & { requestId?: string; ok?: boolean }>();
        if (frame.type === "session.snapshot") snapshot = frame;
        if (frame.type === "command.result" && frame.requestId === requestId) result = frame;
      }
      expect(result).toMatchObject({ ok: true });
      return snapshot.session?.conversations.find(({ id }) => id === main);
    };
    try {
      // Off for MiPi too until the owner turns it on.
      expect(
        first.session?.conversations.find(({ id }) => id === main)?.toolGroups,
      ).toBeUndefined();
      expect((await configure({ computers: true }))?.toolGroups).toEqual(["computers"]);
      expect((await configure({ computers: false }))?.toolGroups).toBeUndefined();
      // A bot on "Just chat" moved to default and given the group in one command: the profile applies first.
      const created = crypto.randomUUID();
      socket.send(
        JSON.stringify({
          type: "bot.create",
          requestId: created,
          name: "Plain",
          purpose: "Chat.",
          profile: "empty",
        }),
      );
      const plain = (
        await messages.nextMatching<{ type: string; requestId?: string; conversationId?: number }>(
          (message) => message.type === "command.result" && message.requestId === created,
        )
      ).conversationId!;
      const both = crypto.randomUUID();
      socket.send(
        JSON.stringify({
          type: "conversation.configure",
          requestId: both,
          conversationId: plain,
          profile: "default",
          toolGroups: { computers: true },
        }),
      );
      expect(
        await messages.nextMatching<{ type: string; requestId?: string }>(
          (message) => message.type === "command.result" && message.requestId === both,
        ),
      ).toMatchObject({ ok: true });
    } finally {
      socket.close(1000, "test complete");
    }
  });

  it("refuses a personality for a cobot, a fork and an archived bot, and keeps the bot's (MIPI-147 review)", async () => {
    const sessionId = "personality-refusals";
    const { garden, cobot, fork, archived } = await seedSession(
      sessionId,
      createHarnessOptions(),
      async (harness) => {
        const garden = await seedGarden(harness);
        await harness.commit(async (tx) => {
          (await tx.doc(ConversationMeta, garden)).personality = { preset: "warm", note: "Dry." };
        }, BACKGROUND_CONTEXT);
        const cobot = await seedCobot(harness, garden, "Seedlings", "default");
        // A fork's meta, as `conversation.fork` leaves it: a bot's meta with `clearBotFields` applied.
        const fork = await harness.commit(async (tx) => {
          const id = await createBot(
            tx,
            {
              kind: "bot",
              name: "Forked",
              purpose: "Fork me.",
              profile: "default",
              createdBy: "owner",
            },
            PROFILES,
          );
          clearBotFields(await tx.doc(ConversationMeta, id));
          return id;
        }, BACKGROUND_CONTEXT);
        const archived = await harness.commit(
          (tx) =>
            createBot(
              tx,
              {
                kind: "bot",
                name: "Old",
                purpose: "Archive me.",
                profile: "default",
                createdBy: "owner",
              },
              PROFILES,
            ),
          BACKGROUND_CONTEXT,
        );
        return { garden, cobot, fork, archived };
      },
    );
    const response = await openSession(
      sessionSocketUrl(sessionId, "Alice", "personality-refusals"),
    );
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    await messages.skipConnectFrames();
    const send = async (command: Record<string, unknown>) => {
      const requestId = crypto.randomUUID();
      socket.send(JSON.stringify({ ...command, requestId }));
      return messages.nextMatching<{ type: string; requestId?: string; ok?: boolean }>(
        (message) => message.type === "command.result" && message.requestId === requestId,
      );
    };
    const configure = (conversationId: number) =>
      send({
        type: "conversation.configure",
        conversationId,
        personality: { preset: "playful" },
      });
    try {
      expect(await send({ type: "bot.archive", conversationId: archived })).toMatchObject({
        ok: true,
      });
      for (const id of [cobot, fork]) {
        expect(await configure(id), String(id)).toMatchObject({
          ok: false,
          error: { message: expect.stringContaining("Only MiPi and purpose bots") },
        });
      }
      expect(await configure(archived)).toMatchObject({
        ok: false,
        error: { message: expect.stringContaining("archived") },
      });
    } finally {
      socket.close(1000, "test complete");
    }
    // Nothing changed: the cobot keeps the copy it was made with, and the others have none.
    const kept = await seedSession(sessionId, createHarnessOptions(), (harness) =>
      harness.commit(
        async (tx) =>
          Promise.all(
            [garden, cobot, fork, archived].map(async (id) => {
              const personality = (await tx.doc(ConversationMeta, id)).personality;
              return personality === undefined ? undefined : { ...personality };
            }),
          ),
        BACKGROUND_CONTEXT,
      ),
    );
    expect(kept).toEqual([
      { preset: "warm", note: "Dry." },
      { preset: "warm", note: "Dry." },
      undefined,
      undefined,
    ]);
  });

  it("publishes and persists model defaults and configures a bot through the session protocol", async () => {
    const sessionId = "model-settings";
    const catalog = goModels();
    const initial = { provider: MODEL_PROVIDER, modelId: env.MIPI_MODEL! };
    const selected = catalog.find(({ id }) => id !== initial.modelId)!;
    const alternate = { provider: selected.provider, modelId: selected.id };
    const fallbackEffort = clampThinkingLevel(selected, "max");
    const defaults = { enabled: false, reserveTokens: 8_000 };
    const fetcher = globalThis.fetch;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
      input === GO_MODELS_URL
        ? Promise.resolve(
            Response.json({ data: [{ id: initial.modelId }, { id: alternate.modelId }] }),
          )
        : fetcher(input, init),
    );
    const sockets: WebSocket[] = [];
    const open = async (clientId: string) => {
      const response = await openSession(sessionSocketUrl(sessionId, "Alice", clientId));
      const socket = response.webSocket!;
      sockets.push(socket);
      const messages = jsonMessages(socket);
      socket.accept();
      const main = (
        await messages.nextMatching<{ type: string; conversationId: number }>(
          ({ type }) => type === "conversation.view",
        )
      ).conversationId;
      const run = async (command: Record<string, unknown>) => {
        const requestId = crypto.randomUUID();
        socket.send(JSON.stringify({ ...command, requestId }));
        const frame = await messages.nextMatching<
          CommandResult | Extract<ServerEvent, { type: "error" }>
        >(
          (message) =>
            message.type === "error" ||
            (message.type === "command.result" && message.requestId === requestId),
        );
        const result = parseServerEventEnvelope(JSON.stringify(frame));
        if (result.type === "command.result" && result.ok) return result;
        throw new Error("Command failed: " + JSON.stringify(result));
      };
      return { socket, messages, main, run };
    };
    try {
      const first = await open("model-settings-1");
      const second = await open("model-settings-2");
      const initialOptions = (await first.run({ type: "options.list" })).options;
      expect(initialOptions).toMatchObject({
        ownerProfile: { ownerName: "Owner", timeZone: "UTC" },
        defaultModel: initial,
        defaultThinkingLevel: clampThinkingLevel(
          catalog.find(({ id }) => id === initial.modelId)!,
          "low",
        ),
        providers: [{ id: MODEL_PROVIDER, name: "OpenCode Go", authSource: "env" }],
        profiles: expect.arrayContaining([
          { id: "empty", label: "Just chat", name: expect.any(String) },
        ]),
        tools: expect.arrayContaining([
          { id: "web_fetch", label: "Web pages", name: expect.any(String) },
        ]),
        models: expect.arrayContaining([
          expect.objectContaining({
            provider: alternate.provider,
            id: alternate.modelId,
            api: selected.api,
            contextWindow: selected.contextWindow,
            maxTokens: selected.maxTokens,
            reasoning: selected.reasoning,
            input: selected.input,
            supportedThinkingLevels: expect.arrayContaining([fallbackEffort]),
            source: "builtin",
          }),
        ]),
      });
      const updated = await first.run({
        type: "settings.update",
        defaultModel: alternate,
        defaultThinkingLevel: "max",
        compaction: defaults,
      });
      expect(updated.options).toMatchObject({
        defaultModel: alternate,
        defaultThinkingLevel: fallbackEffort,
        compaction: defaults,
      });
      const broadcast = await second.messages.nextMatching<
        Extract<ServerEvent, { type: "options.updated" }>
      >(({ type }) => type === "options.updated");
      expect(broadcast.options).toEqual(updated.options);
      expect(first.messages.views.get(first.main)?.docs["pi.agent"]).toMatchObject({
        model: initial,
      });

      const bot = (
        await first.run({
          type: "bot.create",
          name: "Model settings bot",
          purpose: "Test model settings.",
          profile: "default",
        })
      ).conversationId!;
      await first.run({ type: "conversation.open", conversationId: bot });
      expect(first.messages.views.get(bot)?.docs["pi.agent"]).toMatchObject({
        model: alternate,
        thinkingLevel: fallbackEffort,
      });
      const effort = clampThinkingLevel(
        catalog.find(({ id }) => id === initial.modelId)!,
        "off",
      );
      await first.run({
        type: "conversation.configure",
        conversationId: bot,
        model: initial,
        thinkingLevel: "off",
        compaction: { enabled: true, reserveTokens: 2_000 },
        profile: "empty",
      });
      const changed = await first.messages.untilView(
        bot,
        ({ docs }) =>
          (docs["pi.agent"] as { model?: { modelId?: string } })?.model?.modelId ===
          initial.modelId,
      );
      expect(changed.docs["pi.agent"]).toMatchObject({
        model: initial,
        thinkingLevel: effort,
        tools: [],
      });
      expect(changed.docs["pi.agent"]).toHaveProperty("compaction", {
        enabled: true,
        reserveTokens: 2_000,
        modelOverrides: {
          [initial.provider + "/" + initial.modelId]: { reserveTokens: 2_000 },
        },
      });
      const cobot = (await first.run({ type: "chat.create", name: "Side chat" })).conversationId!;
      await first.run({
        type: "conversation.configure",
        conversationId: cobot,
        profile: "default",
      });
      await first.run({ type: "conversation.configure", conversationId: cobot, profile: null });
      await first.run({ type: "conversation.open", conversationId: cobot });
      // A side chat falls back to everyday tools, never the vault's (MIPI-136).
      expect(first.messages.views.get(cobot)?.docs["pi.agent"]).toMatchObject({
        tools: [
          "schedule",
          "search_history",
          "remember",
          "forget",
          "web_fetch",
          "web_search",
          "update_plan",
        ],
      });
      await first.run({ type: "conversation.open", conversationId: bot });
      await first.run({
        type: "conversation.configure",
        conversationId: bot,
        model: null,
        thinkingLevel: null,
        profile: null,
      });
      const cleared = await first.messages.untilView(
        bot,
        ({ docs }) =>
          (docs["pi.agent"] as { model?: { modelId?: string } })?.model?.modelId ===
          alternate.modelId,
      );
      expect(cleared.docs["pi.agent"]).toMatchObject({
        model: alternate,
        thinkingLevel: fallbackEffort,
      });
      expect(cleared.docs["pi.agent"]).toHaveProperty("compaction", {
        enabled: true,
        reserveTokens: 2_000,
        modelOverrides: {
          [alternate.provider + "/" + alternate.modelId]: { reserveTokens: 2_000 },
        },
      });
      await first.run({ type: "conversation.configure", conversationId: bot, compaction: null });
      await first.run({ type: "conversation.open", conversationId: bot });
      expect(first.messages.views.get(bot)?.docs["pi.agent"]).not.toHaveProperty("compaction");

      // Maintenance closes the harness and reopens it from Durable Object SQLite.
      await runInDurableObject(env.AGENT.getByName(sessionId), async (instance) => {
        await instance.exportBegin();
        await instance.exportEnd();
      });
      const restarted = await open("model-settings-restarted");
      const options = (await restarted.run({ type: "options.list" })).options as ModelOptions;
      expect(options).toEqual(updated.options);
      const reset = await restarted.run({
        type: "settings.update",
        defaultModel: null,
        defaultThinkingLevel: null,
        compaction: null,
      });
      expect(reset.options).toMatchObject({
        defaultModel: initial,
        compaction:
          initialOptions && "compaction" in initialOptions ? initialOptions.compaction : undefined,
      });
    } finally {
      for (const socket of sockets)
        if (socket.readyState === WebSocket.OPEN) socket.close(1000, "test complete");
      vi.unstubAllGlobals();
    }
  });

  it("adds a custom provider and model, uses it in a conversation, and keeps it across a restart", async () => {
    const sessionId = "provider-settings";
    const initial = { provider: MODEL_PROVIDER, modelId: env.MIPI_MODEL! };
    const fetcher = globalThis.fetch;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
      input === GO_MODELS_URL
        ? Promise.resolve(Response.json({ data: [{ id: initial.modelId }] }))
        : fetcher(input, init),
    );
    const sockets: WebSocket[] = [];
    const open = async (clientId: string) => {
      const response = await openSession(sessionSocketUrl(sessionId, "Alice", clientId));
      const socket = response.webSocket!;
      sockets.push(socket);
      const messages = jsonMessages(socket);
      socket.accept();
      const main = (
        await messages.nextMatching<{ type: string; conversationId: number }>(
          ({ type }) => type === "conversation.view",
        )
      ).conversationId;
      const send = async (command: Record<string, unknown>) => {
        const requestId = crypto.randomUUID();
        socket.send(JSON.stringify({ ...command, requestId }));
        const frame = await messages.nextMatching<
          CommandResult | Extract<ServerEvent, { type: "error" }>
        >(
          (message) =>
            message.type === "error" ||
            (message.type === "command.result" && message.requestId === requestId),
        );
        return parseServerEventEnvelope(JSON.stringify(frame));
      };
      const run = async (command: Record<string, unknown>) => {
        const result = await send(command);
        if (result.type === "command.result" && result.ok) return result;
        throw new Error("Command failed: " + JSON.stringify(result));
      };
      const refused = async (command: Record<string, unknown>): Promise<string> => {
        const result = await send(command);
        if (result.type === "command.result" && !result.ok) return result.error.message;
        if (result.type === "error") return JSON.stringify(result);
        throw new Error("Command succeeded: " + JSON.stringify(result));
      };
      return { socket, messages, main, run, refused };
    };
    const gateway = {
      kind: "custom",
      id: "gateway",
      name: "My gateway",
      baseUrl: "https://llm.example.com/v1",
      api: "openai-completions",
      enabled: true,
    } as const;
    const model = {
      kind: "custom",
      provider: "gateway",
      id: "big-model",
      name: "Big Model",
      contextWindow: 400_000,
      maxTokens: 20_000,
      reasoning: true,
      supportedThinkingLevels: ["off", "low", "high"],
      input: ["text"],
    };
    try {
      // A key on the socket is a protocol violation: refused, and that socket closes.
      const probe = await open("provider-settings-probe");
      expect(
        await probe.refused({ type: "provider.save", provider: { ...gateway, apiKey: "sk" } }),
      ).toContain("API keys are not sent over the session socket");
      const first = await open("provider-settings-1");
      const second = await open("provider-settings-2");
      expect(
        await first.refused({
          type: "provider.save",
          provider: { ...gateway, baseUrl: "https://example.com/v1" },
        }),
      ).toContain("own address");
      expect(
        await first.refused({
          type: "provider.save",
          provider: { kind: "builtin", id: MODEL_PROVIDER, enabled: false },
        }),
      ).toContain("pick another default model first");

      await first.run({ type: "provider.save", provider: gateway });
      // A typo in a value is a refused command: the socket stays open for the next try.
      expect(
        await first.refused({ type: "model.save", model: { ...model, maxTokens: 500_000 } }),
      ).toContain("maxTokens can't exceed contextWindow");
      expect(first.socket.readyState).toBe(WebSocket.OPEN);
      const saved = await first.run({ type: "model.save", model });
      const options = saved.options as ModelOptions;
      expect(options.providerConfig).toEqual({ providers: [gateway], models: [model] });
      expect(options.providers).toEqual([
        {
          id: MODEL_PROVIDER,
          name: "OpenCode Go",
          authSource: "env",
          liveModelsChecked: true,
          shippedEnvKey: true,
          baseUrl: expect.stringMatching(/^https:\/\//),
          defaultOn: true,
          // The live list was read with the binding's key (MIPI-93).
          connection: { state: "connected", checkedAt: expect.any(Number) },
        },
        {
          id: "gateway",
          name: "My gateway",
          authSource: "none",
          baseUrl: gateway.baseUrl,
          // A custom endpoint may need no key: not "no_key", just not checked yet.
          connection: { state: "unchecked" },
        },
      ]);
      expect(options.builtinProviders).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: "anthropic",
            name: expect.any(String),
            authSource: "none",
            baseUrl: expect.stringMatching(/^https:\/\//),
            connection: { state: "no_key" },
          }),
        ]),
      );
      expect(options.models).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            provider: "gateway",
            id: "big-model",
            source: "custom",
            contextWindow: 400_000,
            supportedThinkingLevels: ["off", "low", "high"],
          }),
        ]),
      );
      const broadcast = await second.messages.nextMatching<
        Extract<ServerEvent, { type: "options.updated" }>
      >(
        ({ type, options }) =>
          type === "options.updated" && options.providerConfig?.models.length === 1,
      );
      expect(broadcast.options).toEqual(options);

      const providerKey = "provider-key-that-must-stay-off-the-socket";
      const agent = env.AGENT.getByName(sessionId);
      expect(await agent.vaultSaveProviderKey("gateway", providerKey)).toEqual({
        ok: true,
        data: null,
      });
      const withKey = (await first.run({ type: "options.list" })).options as ModelOptions;
      expect(withKey.providers.find(({ id }) => id === "gateway")?.authSource).toBe("vault");
      expect(JSON.stringify(withKey)).not.toContain(providerKey);
      const keyUpdate = await second.messages.nextMatching<
        Extract<ServerEvent, { type: "options.updated" }>
      >(
        (event) =>
          event.type === "options.updated" &&
          event.options.providers.some(
            (provider) => provider.id === "gateway" && provider.authSource === "vault",
          ),
      );
      expect(JSON.stringify(keyUpdate)).not.toContain(providerKey);
      const disabled = (
        await first.run({ type: "provider.save", provider: { ...gateway, enabled: false } })
      ).options as ModelOptions;
      expect(disabled.disabledCustomProviders).toEqual([
        {
          id: "gateway",
          name: gateway.name,
          authSource: "vault",
          baseUrl: gateway.baseUrl,
          connection: { state: "unchecked" },
        },
      ]);
      await first.run({ type: "provider.save", provider: gateway });
      const authOf = (options: unknown) =>
        (options as ModelOptions).providers.find(({ id }) => id === "gateway")?.authSource;
      // A refused endpoint change commits nothing and keeps the key.
      expect(
        await first.refused({
          type: "provider.save",
          provider: { ...gateway, baseUrl: "https://example.com/v1" },
        }),
      ).toContain("own address");
      expect(authOf((await first.run({ type: "options.list" })).options)).toBe("vault");
      // A new endpoint clears the key saved for the old one, and moving back doesn't restore it.
      const moved = await first.run({
        type: "provider.save",
        provider: { ...gateway, baseUrl: "https://moved.example.com/v1" },
      });
      expect(authOf(moved.options)).toBe("none");

      // Tab two saves a new endpoint and key while tab one still has its earlier Apply baseline.
      const newer = { ...gateway, baseUrl: "https://newer.example.com/v1" };
      await second.run({ type: "provider.save", provider: newer });
      expect(
        await agent.vaultSaveProviderKey("gateway", providerKey, newer.baseUrl, newer),
      ).toMatchObject({
        ok: true,
      });
      const stale = { ...gateway, baseUrl: "https://moved.example.com/v1" };
      expect(
        await first.refused({ type: "provider.save", provider: gateway, expectedProvider: stale }),
      ).toBe("Provider settings changed. Reopen the editor.");
      expect(
        await agent.vaultSaveProviderKey("gateway", "old-draft-key", newer.baseUrl, stale),
      ).toMatchObject({
        ok: false,
        reason: "Provider settings changed. Reopen the editor.",
      });
      const afterConflict = (await first.run({ type: "options.list" })).options as ModelOptions;
      expect(afterConflict.providerConfig?.providers).toContainEqual(newer);
      expect(authOf(afterConflict)).toBe("vault");
      expect(
        authOf(
          (await first.run({ type: "provider.save", provider: gateway, expectedProvider: newer }))
            .options,
        ),
      ).toBe("none");
      expect(await agent.vaultSaveProviderKey("gateway", providerKey)).toEqual({
        ok: true,
        data: null,
      });
      expect(await agent.vaultDeleteProviderKey("gateway")).toEqual({ ok: true, data: null });

      // A conversation runs on it, with its compaction reserve from the custom limits.
      await first.run({
        type: "conversation.configure",
        conversationId: first.main,
        model: { provider: "gateway", modelId: "big-model" },
        thinkingLevel: "max",
      });
      const configured = await first.messages.untilView(
        first.main,
        ({ docs }) =>
          (docs["pi.agent"] as { model?: { provider?: string } })?.model?.provider === "gateway",
      );
      expect(configured.docs["pi.agent"]).toMatchObject({
        model: { provider: "gateway", modelId: "big-model" },
        thinkingLevel: "high",
      });
      await first.run({
        type: "settings.update",
        defaultModel: { provider: "gateway", modelId: "big-model" },
      });
      expect(
        await first.refused({ type: "model.delete", provider: "gateway", modelId: "big-model" }),
      ).toContain("is the agent's default model");

      // Maintenance closes the harness and reopens it: the settings come back from the session.
      await runInDurableObject(env.AGENT.getByName(sessionId), async (instance) => {
        await instance.exportBegin();
        await instance.exportEnd();
      });
      const restarted = await open("provider-settings-restarted");
      const reopened = (await restarted.run({ type: "options.list" })).options as ModelOptions;
      expect(reopened.providerConfig).toEqual({ providers: [gateway], models: [model] });
      expect(reopened.models).toEqual(
        expect.arrayContaining([expect.objectContaining({ provider: "gateway", id: "big-model" })]),
      );
      await restarted.run({ type: "settings.update", defaultModel: null });
      expect(await agent.vaultSaveProviderKey("gateway", providerKey)).toMatchObject({ ok: true });
      const removed = (await restarted.run({ type: "provider.delete", providerId: "gateway" }))
        .options as ModelOptions;
      expect(removed.providerConfig).toEqual({ providers: [], models: [] });
      expect(removed.models.some(({ provider }) => provider === "gateway")).toBe(false);
      const recreated = (
        await restarted.run({
          type: "provider.save",
          provider: { ...gateway, baseUrl: "https://replacement.example.com/v1" },
        })
      ).options as ModelOptions;
      expect(recreated.providers.find(({ id }) => id === "gateway")?.authSource).toBe("none");

      // MIPI-91: a built-in provider off by default turns on only with a key, as the add form asks ...
      expect(
        await restarted.refused({
          type: "provider.save",
          provider: { kind: "builtin", id: "anthropic", enabled: true },
        }),
      ).toContain("has no API key: save its key before turning it on");
      expect(
        ((await restarted.run({ type: "options.list" })).options as ModelOptions).providerConfig
          ?.providers,
      ).toEqual([{ ...gateway, baseUrl: "https://replacement.example.com/v1" }]);
      // ... turning it off needs none ...
      await restarted.run({
        type: "provider.save",
        provider: { kind: "builtin", id: "anthropic", enabled: false },
      });
      expect(await agent.vaultSaveProviderKey("anthropic", providerKey)).toMatchObject({
        ok: true,
      });
      await restarted.run({
        type: "provider.save",
        provider: { kind: "builtin", id: "anthropic", enabled: true },
      });
      // ... and removing one the owner added takes its Vault key too ...
      const anthropicOn = (await restarted.run({ type: "options.list" })).options as ModelOptions;
      expect(anthropicOn.providers.find(({ id }) => id === "anthropic")).toMatchObject({
        authSource: "vault",
      });
      expect(anthropicOn.providers.find(({ id }) => id === "anthropic")).not.toHaveProperty(
        "defaultOn",
      );
      const anthropicGone = (
        await restarted.run({ type: "provider.delete", providerId: "anthropic" })
      ).options as ModelOptions;
      expect(anthropicGone.builtinProviders?.find(({ id }) => id === "anthropic")?.authSource).toBe(
        "none",
      );
      // MIPI-93: OpenCode Go, on by default, can be deleted too, but not while it holds the default model ...
      await restarted.run({
        type: "provider.save",
        provider: { kind: "builtin", id: MODEL_PROVIDER, enabled: true },
      });
      expect(await agent.vaultSaveProviderKey(MODEL_PROVIDER, providerKey)).toMatchObject({
        ok: true,
      });
      expect(
        await restarted.refused({ type: "provider.delete", providerId: MODEL_PROVIDER }),
      ).toContain("pick another default model first");
      await restarted.run({ type: "model.save", model });
      await restarted.run({
        type: "settings.update",
        defaultModel: { provider: "gateway", modelId: "big-model" },
      });
      // ... and once it doesn't, deleting it turns it off, takes its key, and keeps it removed ...
      const goGone = (await restarted.run({ type: "provider.delete", providerId: MODEL_PROVIDER }))
        .options as ModelOptions;
      expect(goGone.providerConfig?.providers).toContainEqual({
        kind: "builtin",
        id: MODEL_PROVIDER,
        enabled: false,
        removed: true,
        chosenModels: [],
      });
      expect(goGone.providers.some(({ id }) => id === MODEL_PROVIDER)).toBe(false);
      expect(goGone.models.some(({ provider }) => provider === MODEL_PROVIDER)).toBe(false);
      expect(goGone.builtinProviders?.find(({ id }) => id === MODEL_PROVIDER)?.authSource).not.toBe(
        "vault",
      );
      expect(JSON.stringify(goGone)).not.toContain(providerKey);
      await runInDurableObject(env.AGENT.getByName(sessionId), async (instance) => {
        await instance.exportBegin();
        await instance.exportEnd();
      });
      const again = await open("provider-settings-go-removed");
      const afterRestart = (await again.run({ type: "options.list" })).options as ModelOptions;
      expect(afterRestart.providers.some(({ id }) => id === MODEL_PROVIDER)).toBe(false);
      // ... until it is added again.
      const back = (
        await again.run({
          type: "provider.save",
          provider: { kind: "builtin", id: MODEL_PROVIDER, enabled: true },
        })
      ).options as ModelOptions;
      expect(back.providers.some(({ id }) => id === MODEL_PROVIDER)).toBe(true);
    } finally {
      for (const socket of sockets)
        if (socket.readyState === WebSocket.OPEN) socket.close(1000, "test complete");
      vi.unstubAllGlobals();
    }
  });

  it("drops OpenCode Go's key on its first endpoint override, and calls a keyless check invalid (PR #80 review)", async () => {
    const sessionId = "provider-go-first-override";
    const fetcher = globalThis.fetch;
    const sent: { url: string; auth: string | null }[] = [];
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (!url.startsWith("https://opencode.ai/") && !url.startsWith("https://proxy.example.com/"))
        return fetcher(input, init);
      sent.push({ url, auth: new Headers(init?.headers).get("Authorization") });
      return Promise.resolve(Response.json({ data: [{ id: env.MIPI_MODEL! }] }));
    });
    const response = await openSession(sessionSocketUrl(sessionId, "Alice", "go-override"));
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    const run = async (command: Record<string, unknown>) => {
      const requestId = crypto.randomUUID();
      socket.send(JSON.stringify({ ...command, requestId }));
      const frame = await messages.nextMatching<CommandResult>(
        (message) => message.type === "command.result" && message.requestId === requestId,
      );
      if (!frame.ok) throw new Error("Command failed: " + JSON.stringify(frame));
      return frame.options as ModelOptions;
    };
    const vaultKey = "opencode-key-for-opencode-ai-only";
    const gateway = {
      kind: "custom",
      id: "gateway",
      name: "My gateway",
      baseUrl: "https://llm.example.com/v1",
      api: "openai-completions",
      enabled: true,
    };
    const bigModel = {
      kind: "custom",
      provider: "gateway",
      id: "big-model",
      name: "Big Model",
      contextWindow: 400_000,
      maxTokens: 20_000,
      reasoning: false,
      input: ["text"],
    };
    const agent = env.AGENT.getByName(sessionId);
    try {
      expect(await agent.vaultSaveProviderKey(MODEL_PROVIDER, vaultKey)).toMatchObject({
        ok: true,
      });
      // A fresh install: Go is on with no setting, and its Vault key is for opencode.ai.
      const before = await run({ type: "options.list" });
      expect(before.providerConfig?.providers ?? []).toEqual([]);
      expect(before.providers.find(({ id }) => id === MODEL_PROVIDER)).toMatchObject({
        authSource: "vault",
        shippedEnvKey: true,
      });
      const moved = await run({
        type: "provider.save",
        provider: {
          kind: "builtin",
          id: MODEL_PROVIDER,
          enabled: true,
          baseUrl: "https://proxy.example.com/go",
        },
      });
      // The Vault key went with the move, and the lane's binding belongs to opencode.ai: no key at all.
      expect(moved.providers.find(({ id }) => id === MODEL_PROVIDER)).toMatchObject({
        authSource: "none",
        shippedEnvKey: true,
        connection: { state: "no_key" },
      });
      expect(
        await agent.vaultDiscoverProviders({ kind: "saved", provider: MODEL_PROVIDER }),
      ).toEqual({ ok: false, kind: "invalid", reason: "The provider has no usable credential" });
      expect(sent.filter(({ url }) => url.startsWith("https://proxy.example.com/"))).toEqual([]);

      // Deleted, then added again on a moved endpoint with a key saved first (the add form's order): the key stays.
      await run({ type: "provider.save", provider: gateway });
      await run({ type: "model.save", model: bigModel });
      await run({
        type: "settings.update",
        defaultModel: { provider: "gateway", modelId: "big-model" },
      });
      const removed = await run({ type: "provider.delete", providerId: MODEL_PROVIDER });
      expect(removed.providerConfig?.providers).toContainEqual(
        expect.objectContaining({ id: MODEL_PROVIDER, removed: true }),
      );
      const proxyKey = "proxy-key-saved-before-the-add";
      expect(await agent.vaultSaveProviderKey(MODEL_PROVIDER, proxyKey)).toMatchObject({
        ok: true,
      });
      const readded = await run({
        type: "provider.save",
        provider: {
          kind: "builtin",
          id: MODEL_PROVIDER,
          enabled: true,
          baseUrl: "https://proxy.example.com/go",
        },
      });
      expect(readded.providers.find(({ id }) => id === MODEL_PROVIDER)?.authSource).toBe("vault");
      await agent.vaultDiscoverProviders({ kind: "saved", provider: MODEL_PROVIDER });
      expect(sent.at(-1)).toEqual({
        url: "https://proxy.example.com/go/v1/models",
        auth: `Bearer ${proxyKey}`,
      });
      expect(JSON.stringify(sent.filter(({ url }) => url.includes("proxy")))).not.toContain(
        vaultKey,
      );
      // Turned off on its moved endpoint with no Vault key: the lane's binding doesn't count there either.
      expect(await agent.vaultDeleteProviderKey(MODEL_PROVIDER)).toMatchObject({ ok: true });
      const off = await run({
        type: "provider.save",
        provider: {
          kind: "builtin",
          id: MODEL_PROVIDER,
          enabled: false,
          baseUrl: "https://proxy.example.com/go",
        },
      });
      expect(off.builtinProviders?.find(({ id }) => id === MODEL_PROVIDER)).toMatchObject({
        authSource: "none",
        shippedEnvKey: true,
        connection: { state: "no_key" },
      });

      // A built-in with no credential can't be checked: a 400-kind answer, not a failed connection.
      await run({
        type: "provider.save",
        provider: { kind: "builtin", id: "anthropic", enabled: false },
      });
      expect(await agent.vaultSaveProviderKey("anthropic", vaultKey)).toMatchObject({ ok: true });
      await run({
        type: "provider.save",
        provider: { kind: "builtin", id: "anthropic", enabled: true },
      });
      expect(await agent.vaultDeleteProviderKey("anthropic")).toMatchObject({ ok: true });
      expect(await agent.vaultDiscoverProviders({ kind: "saved", provider: "anthropic" })).toEqual({
        ok: false,
        kind: "invalid",
        reason: "The provider has no usable credential",
      });
      const after = await run({ type: "options.list" });
      expect(after.providers.find(({ id }) => id === "anthropic")?.connection).toEqual({
        state: "no_key",
      });
    } finally {
      if (socket.readyState === WebSocket.OPEN) socket.close(1000, "test complete");
      vi.unstubAllGlobals();
    }
  });

  it("reads OpenCode Go's usage with its Vault key first, and again after the key changes", async () => {
    const sessionId = "provider-usage-vault-key";
    const fetcher = globalThis.fetch;
    const usageAuth: Array<string | null> = [];
    const window = { status: "ok", percent: 10, resetsAt: "2026-12-01T00:00:00.000Z" };
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      if (input === GO_USAGE_URL) {
        usageAuth.push(new Headers(init?.headers).get("Authorization"));
        return Promise.resolve(
          Response.json({ usage: { rolling: window, weekly: window, monthly: window } }),
        );
      }
      return fetcher(input, init);
    });
    const response = await openSession(sessionSocketUrl(sessionId, "Alice", "usage"));
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    try {
      await messages.nextMatching(({ type }: { type: string }) => type === "conversation.view");
      const readUsage = async () => {
        const requestId = crypto.randomUUID();
        socket.send(JSON.stringify({ type: "usage.read", requestId }));
        await messages.nextMatching(
          (message: { type: string; requestId?: string }) =>
            message.type === "command.result" && message.requestId === requestId,
        );
      };
      const agent = env.AGENT.getByName(sessionId);
      await readUsage();
      expect(await agent.vaultSaveProviderKey(MODEL_PROVIDER, "vault-go-key")).toEqual({
        ok: true,
        data: null,
      });
      await readUsage();
      expect(await agent.vaultDeleteProviderKey(MODEL_PROVIDER)).toEqual({ ok: true, data: null });
      await readUsage();
      // Each key change is read at once, not after the five-minute cache.
      expect(usageAuth).toEqual([
        "Bearer test-opencode-key",
        "Bearer vault-go-key",
        "Bearer test-opencode-key",
      ]);
    } finally {
      if (socket.readyState === WebSocket.OPEN) socket.close(1000, "test complete");
      vi.unstubAllGlobals();
    }
  });

  it("acknowledges and deduplicates retried bot creation", async () => {
    const sessionId = "retried-conversation-create";
    const command = JSON.stringify({
      type: "bot.create",
      requestId: "stable-create-request",
      name: "Groceries",
      purpose: "Keep the shopping list.",
      profile: "default",
    });
    const response = await openSession(sessionSocketUrl(sessionId, "Alice", "create-retry-client"));
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    const main = await messages.skipConnectFrames();

    socket.send(command);
    type CreateEvent = {
      type: string;
      requestId?: string;
      conversationId?: number;
    };
    const creationFrames: CreateEvent[] = [];
    while (
      !creationFrames.some(
        ({ type, requestId }) => type === "command.result" && requestId === "stable-create-request",
      ) ||
      !creationFrames.some(
        ({ type, conversationId }) => type === "conversation.view" && conversationId !== main,
      )
    ) {
      creationFrames.push(await messages.next<CreateEvent>());
    }
    const acknowledgementIndex = creationFrames.findIndex(
      ({ type, requestId }) => type === "command.result" && requestId === "stable-create-request",
    );
    const watchIndex = creationFrames.findIndex(
      ({ type, conversationId }) => type === "conversation.view" && conversationId !== main,
    );
    expect(watchIndex).toBeLessThan(acknowledgementIndex);
    const first = creationFrames[acknowledgementIndex]!;
    expect(first).toMatchObject({
      type: "command.result",
      requestId: "stable-create-request",
      conversationId: expect.any(Number),
    });

    const closed = new Promise<void>((resolve) =>
      socket.addEventListener("close", () => resolve(), { once: true }),
    );
    socket.close(1000, "retry after eviction");
    await closed;
    await evictDurableObject(env.AGENT.getByName(sessionId));

    const reopened = await openSession(
      sessionSocketUrl(sessionId, "Alice", "create-retry-client-2"),
    );
    const reopenedSocket = reopened.webSocket!;
    const reopenedMessages = jsonMessages(reopenedSocket);
    reopenedSocket.accept();
    const snapshot = await reopenedMessages.next<{
      type: string;
      session: { conversations: Array<{ id: number }> };
    }>();
    // MiPi and the new bot, which survived the restart as a bot (COD-197).
    expect(snapshot.session.conversations).toEqual([
      expect.objectContaining({ kind: "main", name: "MiPi", profile: "main" }),
      {
        id: first.conversationId,
        kind: "bot",
        name: "Groceries",
        purpose: "Keep the shopping list.",
        profile: "default",
      },
    ]);
    for (let index = 0; index < 3; index++) await reopenedMessages.next();

    reopenedSocket.send(command);
    const retried = await reopenedMessages.nextMatching<CreateEvent>(
      ({ type, requestId }) => type === "command.result" && requestId === "stable-create-request",
    );
    expect(retried).toMatchObject({
      type: "command.result",
      requestId: "stable-create-request",
      conversationId: first.conversationId,
    });
    reopenedSocket.close(1000, "test complete");
  });

  it("names bots uniquely, keeps main and pidu off them, renames them, and tells the list of new entries", async () => {
    const sessionId = "bots-over-websocket";
    const main = await configureOfflineModel(sessionId);
    const response = await openSession(sessionSocketUrl(sessionId, "Alice", "bots-client"));
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    expect(await messages.skipConnectFrames()).toBe(main);
    type Result = {
      type: string;
      requestId?: string;
      ok?: boolean;
      conversationId?: number;
      error?: { message: string };
    };
    const run = async (command: Record<string, unknown>): Promise<Result> => {
      const requestId = crypto.randomUUID();
      socket.send(JSON.stringify({ ...command, requestId }));
      return messages.nextMatching<Result>(
        (message) => message.type === "command.result" && message.requestId === requestId,
      );
    };
    const bot = (name: string, profile = "default") =>
      run({ type: "bot.create", name, purpose: "Keep the shopping list.", profile });

    const created = await bot("Groceries");
    expect(created.ok).toBe(true);
    // Names are unique ignoring case, MiPi's included; `main` and `pidu` are no bot's profile.
    expect(await bot("  groceries ")).toMatchObject({
      ok: false,
      error: { message: "There is already a bot named groceries." },
    });
    expect(await bot("mipi")).toMatchObject({ ok: false });
    for (const profile of ["main", "pidu"]) {
      expect(await bot("Other", profile)).toMatchObject({
        ok: false,
        error: { message: expect.stringContaining("can't be a bot's profile") },
      });
    }

    // Renaming keeps the purpose and frees the old name, and an open tab hears of it at once.
    type Snapshot = {
      type: string;
      session?: { conversations: Array<{ id: number; name?: string; kind?: string }> };
    };
    const other = await openSession(sessionSocketUrl(sessionId, "Bob", "bots-client-other"));
    const otherSocket = other.webSocket!;
    const otherMessages = jsonMessages(otherSocket);
    otherSocket.accept();
    await otherMessages.skipConnectFrames();
    const renamed = otherMessages.nextMatching<Snapshot>(
      (message) =>
        message.type === "session.snapshot" &&
        message.session?.conversations.some(({ name }) => name === "Shopping") === true,
    );
    expect(
      await run({ type: "bot.rename", conversationId: created.conversationId, name: "Shopping" }),
    ).toMatchObject({ ok: true });
    await renamed;
    otherSocket.close(1000, "test complete");
    expect((await bot("Groceries")).ok).toBe(true);
    // MiPi can be renamed too; a chat from before bots can't.
    const older = await configureOfflineModel(sessionId, "root");
    expect(
      await run({ type: "bot.rename", conversationId: older, name: "Old chat" }),
    ).toMatchObject({
      ok: false,
      error: { message: "Only a bot, a cobot or a side chat can be renamed." },
    });

    // A new entry tells every list its conversation's newest entry, with no snapshot.
    socket.send(
      JSON.stringify({
        type: "prompt.submit",
        requestId: "head-prompt",
        conversationId: main,
        content: "Hello",
      }),
    );
    const head = await messages.nextMatching<{
      type: string;
      conversationId?: number;
      latestEntryId?: number;
    }>((message) => message.type === "conversation.head" && message.conversationId === main);
    expect(head.latestEntryId).toEqual(expect.any(Number));

    socket.close(1000, "test complete");

    // A new session's snapshot carries each bot's newest entry, and the rename.
    const again = await openSession(sessionSocketUrl(sessionId, "Alice", "bots-client-2"));
    const againSocket = again.webSocket!;
    const againMessages = jsonMessages(againSocket);
    againSocket.accept();
    const snapshot = await againMessages.nextMatching<{
      type: string;
      session?: {
        conversations: Array<{ id: number; name?: string; latestEntryId?: number }>;
      };
    }>((message) => message.type === "session.snapshot");
    const conversations = snapshot.session!.conversations;
    expect(conversations.find(({ id }) => id === main)?.latestEntryId).toBeGreaterThanOrEqual(
      head.latestEntryId!,
    );
    expect(conversations.find(({ id }) => id === created.conversationId)).toMatchObject({
      name: "Shopping",
      purpose: "Keep the shopping list.",
    });
    againSocket.close(1000, "test complete");
  });

  it("keeps each bot's look for every tab and across a restart, and refuses one for a cobot or an archived bot (MIPI-39)", async () => {
    const sessionId = "marks-over-websocket";
    const main = await configureOfflineModel(sessionId);
    const response = await openSession(sessionSocketUrl(sessionId, "Alice", "marks-client"));
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    expect(await messages.skipConnectFrames()).toBe(main);
    type Result = { type: string; requestId?: string; ok?: boolean; error?: { message: string } };
    type Marks = {
      type: string;
      marks?: Array<{ conversationId: number; look: Record<string, unknown> }>;
    };
    const run = async (command: Record<string, unknown>): Promise<Result> => {
      const requestId = crypto.randomUUID();
      socket.send(JSON.stringify({ ...command, requestId }));
      return messages.nextMatching<Result>(
        (message) => message.type === "command.result" && message.requestId === requestId,
      );
    };
    const created = (await run({
      type: "bot.create",
      name: "Groceries",
      purpose: "Keep the shopping list.",
      profile: "default",
    })) as Result & { conversationId: number };
    const groceries = created.conversationId;
    const carrot = {
      shape: "circle",
      hue: 28,
      text: { kind: "emoji", text: "🥕" },
      chatColor: "mipi",
    };
    const hexagon = { shape: "hexagon", hue: 120, text: { kind: "letters", text: "Mi" } };

    // A second tab hears every change at once, so the owner's other devices redraw the mark.
    const other = await openSession(sessionSocketUrl(sessionId, "Alice", "marks-client-other"));
    const otherSocket = other.webSocket!;
    const otherMessages = jsonMessages(otherSocket);
    otherSocket.accept();
    await otherMessages.skipConnectFrames();
    const heard = otherMessages.nextMatching<Marks>(
      (message) => message.type === "bot.marks" && message.marks?.length === 1,
    );
    expect(await run({ type: "bot.mark", conversationId: groceries, look: carrot })).toMatchObject({
      ok: true,
    });
    expect((await heard).marks).toEqual([{ conversationId: groceries, look: carrot }]);
    otherSocket.close(1000, "test complete");
    // MiPi's look can change too, logo and all.
    expect(await run({ type: "bot.mark", conversationId: main, look: hexagon })).toMatchObject({
      ok: true,
    });

    // A side chat and a chat from before bots have no look of their own.
    const cobot = (await run({ type: "chat.create", name: "Deals" })) as Result & {
      conversationId: number;
    };
    expect(
      await run({ type: "bot.mark", conversationId: cobot.conversationId, look: carrot }),
    ).toMatchObject({
      ok: false,
      error: { message: "Only a bot has a look of its own: a cobot or a chat has none." },
    });
    const older = await configureOfflineModel(sessionId, "root");
    expect(await run({ type: "bot.mark", conversationId: older, look: carrot })).toMatchObject({
      ok: false,
    });
    expect(await run({ type: "bot.mark", conversationId: 9999, look: carrot })).toMatchObject({
      ok: false,
      error: { message: "Conversation 9999 does not exist" },
    });

    // Archived, a bot keeps its look (its read-only view shows it) but can't change it until restored.
    expect(await run({ type: "bot.archive", conversationId: groceries })).toMatchObject({
      ok: true,
    });
    expect(await run({ type: "bot.mark", conversationId: groceries, look: hexagon })).toMatchObject(
      {
        ok: false,
        error: { message: "This bot is archived. Restore it to talk to it again." },
      },
    );
    expect(await run({ type: "bot.restore", conversationId: groceries })).toMatchObject({
      ok: true,
    });
    socket.close(1000, "test complete");

    // After a restart the looks are still there; null puts a bot back to the default.
    await evictDurableObject(env.AGENT.getByName(sessionId));
    const again = await openSession(sessionSocketUrl(sessionId, "Alice", "marks-client-2"));
    const againSocket = again.webSocket!;
    const againMessages = jsonMessages(againSocket);
    againSocket.accept();
    const kept = await againMessages.nextMatching<Marks>((message) => message.type === "bot.marks");
    expect(kept.marks).toEqual([
      { conversationId: main, look: hexagon },
      { conversationId: groceries, look: carrot },
    ]);
    const requestId = crypto.randomUUID();
    againSocket.send(
      JSON.stringify({ type: "bot.mark", requestId, conversationId: main, look: null }),
    );
    const reset = await againMessages.nextMatching<Marks>(
      (message) => message.type === "bot.marks",
    );
    expect(reset.marks).toEqual([{ conversationId: groceries, look: carrot }]);
    expect(
      await againMessages.nextMatching<Result>((message) => message.requestId === requestId),
    ).toMatchObject({ ok: true });
    // Resetting a bot with no look is fine, and changes nothing anyone needs telling.
    const again2 = crypto.randomUUID();
    againSocket.send(
      JSON.stringify({ type: "bot.mark", requestId: again2, conversationId: main, look: null }),
    );
    const noop = await againMessages.nextMatching<Result & Marks>(
      (message) => message.requestId === again2 || message.type === "bot.marks",
    );
    expect(noop).toMatchObject({ type: "command.result", ok: true });
    againSocket.close(1000, "test complete");
  });

  it("makes a bot with its look in one go, once, and refuses a look it can't read (MIPI-225)", async () => {
    const sessionId = "look-with-new-bot";
    await configureOfflineModel(sessionId);
    const response = await openSession(sessionSocketUrl(sessionId, "Alice", "look-client"));
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    await messages.skipConnectFrames();
    type Frame = {
      type: string;
      requestId?: string;
      ok?: boolean;
      conversationId?: number;
      marks?: unknown;
      session?: { conversations: Array<{ name?: string }> };
    };
    const look = { shape: "crest", hue: 100, text: { kind: "initial" } };
    const create = {
      type: "bot.create",
      requestId: crypto.randomUUID(),
      name: "Travel",
      purpose: "Plan trips.",
      profile: "default",
      look,
    };
    socket.send(JSON.stringify(create));
    // The look comes before the bot's name does, so no tab draws it with another one first.
    const first = await messages.nextMatching<Frame>(
      ({ type, session }) =>
        type === "bot.marks" ||
        session?.conversations.some(({ name }) => name === "Travel") === true,
    );
    expect(first.type).toBe("bot.marks");
    const made = await messages.nextMatching<Frame>(
      ({ requestId }) => requestId === create.requestId,
    );
    expect(made).toMatchObject({ type: "command.result", ok: true });
    const marks = [{ conversationId: made.conversationId, look }];
    expect(first.marks).toEqual(marks);

    // Sent again after a lost answer: the same bot, with the same look.
    socket.send(JSON.stringify(create));
    expect(
      await messages.nextMatching<Frame>(({ requestId }) => requestId === create.requestId),
    ).toMatchObject({ ok: true, conversationId: made.conversationId });
    socket.close(1000, "test complete");

    await evictDurableObject(env.AGENT.getByName(sessionId));
    const again = await openSession(sessionSocketUrl(sessionId, "Alice", "look-client-2"));
    const againMessages = jsonMessages(again.webSocket!);
    again.webSocket!.accept();
    expect(
      (await againMessages.nextMatching<Frame>(({ type }) => type === "bot.marks")).marks,
    ).toEqual(marks);
    again.webSocket!.close(1000, "test complete");
  });

  it("archives and restores a bot and its cobot, and moves an open tab to MiPi", async () => {
    const sessionId = "archive-over-websocket";
    const main = await configureOfflineModel(sessionId);
    // Only a bot makes cobots (MIPI-136): these are seeded as its `create_cobot` leaves them.
    const { garden, cobot, solo } = await seedSession(
      sessionId,
      createHarnessOptions(),
      async (harness) => {
        const garden = await seedGarden(harness);
        return {
          garden,
          cobot: await seedCobot(harness, garden, "Seedlings", "default"),
          solo: await seedCobot(harness, garden, "Solo", "empty"),
        };
      },
    );
    const response = await openSession(sessionSocketUrl(sessionId, "Alice", "archive-client"));
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    expect(await messages.skipConnectFrames()).toBe(main);
    type Result = {
      type: string;
      requestId?: string;
      ok?: boolean;
      conversationId?: number;
      error?: { message: string };
    };
    const run = async (command: Record<string, unknown>): Promise<Result> => {
      const requestId = crypto.randomUUID();
      socket.send(JSON.stringify({ ...command, requestId }));
      return messages.nextMatching<Result>(
        (message) => message.type === "command.result" && message.requestId === requestId,
      );
    };
    expect(await run({ type: "bot.archive", conversationId: main })).toMatchObject({
      ok: false,
      error: { message: "MiPi can't be archived." },
    });
    expect(await run({ type: "bot.rename", conversationId: cobot, name: "Garden" })).toMatchObject({
      ok: true,
      conversationId: cobot,
    });
    expect(await run({ type: "conversation.open", conversationId: garden })).toMatchObject({
      ok: true,
    });
    expect(await run({ type: "conversation.open", conversationId: cobot })).toMatchObject({
      ok: true,
    });
    expect(
      await run({ type: "bot.bind", conversationId: garden, channel: "relay:pidu" }),
    ).toMatchObject({
      ok: true,
      conversationId: garden,
    });
    expect(await run({ type: "bot.bind", conversationId: garden, channel: "web" })).toMatchObject({
      ok: false,
      error: { message: "No rebindable door named web. The doors are: relay:pidu." },
    });
    type Snapshot = {
      type: string;
      session?: { conversations: ConversationSummary[] };
    };
    // A cobot archived alone (COD-233): the tab on it moves to MiPi, and its bot and sibling stay live.
    expect(await run({ type: "conversation.open", conversationId: solo })).toMatchObject({
      ok: true,
    });
    socket.send(
      JSON.stringify({ type: "bot.archive", requestId: "archive-solo", conversationId: solo }),
    );
    await messages.nextMatching<{ type: string; conversationId?: number }>(
      (message) => message.type === "conversation.view" && message.conversationId === main,
    );
    const soloArchived = await messages.nextMatching<Snapshot>(
      (message) =>
        message.type === "session.snapshot" &&
        message.session?.conversations.find(({ id }) => id === solo)?.archivedAt !== undefined,
    );
    for (const live of [garden, cobot]) {
      expect(
        soloArchived.session!.conversations.find(({ id }) => id === live)?.archivedAt,
      ).toBeUndefined();
    }
    expect(
      await messages.nextMatching<Result>(
        (message) => message.type === "command.result" && message.requestId === "archive-solo",
      ),
    ).toMatchObject({ ok: true, conversationId: solo });
    expect(await run({ type: "conversation.open", conversationId: cobot })).toMatchObject({
      ok: true,
    });
    // Archiving the parent moves the tab from its cobot to MiPi and updates both archive timestamps.
    socket.send(
      JSON.stringify({ type: "bot.archive", requestId: "archive", conversationId: garden }),
    );
    await messages.nextMatching<{ type: string; conversationId?: number }>(
      (message) => message.type === "conversation.view" && message.conversationId === main,
    );
    const archived = await messages.nextMatching<Snapshot>(
      (message) =>
        message.type === "session.snapshot" &&
        message.session?.conversations.find(({ id }) => id === garden)?.archivedAt !== undefined,
    );
    const archivedAt = archived.session!.conversations.find(({ id }) => id === garden)!.archivedAt;
    expect(archived.session!.conversations.find(({ id }) => id === cobot)).toMatchObject({
      kind: "cobot",
      bot: garden,
      name: "Garden",
      purpose: "Raise seedlings.",
      profile: "default",
      archivedAt,
    });
    expect(
      await messages.nextMatching<Result>(
        (message) => message.type === "command.result" && message.requestId === "archive",
      ),
    ).toMatchObject({ ok: true });
    // An archived cobot opens read-only (COD-201): no message, no profile change, and no restore without its bot.
    const cobotRefusal =
      "This cobot is archived with its bot. Restore the bot to talk to it again.";
    expect(await run({ type: "conversation.open", conversationId: cobot })).toMatchObject({
      ok: true,
    });
    expect(
      await run({ type: "prompt.submit", conversationId: cobot, content: "Hello?" }),
    ).toMatchObject({ ok: false, error: { message: cobotRefusal } });
    expect(
      await run({ type: "conversation.configure", conversationId: cobot, profile: "empty" }),
    ).toMatchObject({ ok: false, error: { message: cobotRefusal } });
    expect(await run({ type: "bot.restore", conversationId: cobot })).toMatchObject({
      ok: false,
      error: { message: "Restore Garden first." },
    });
    expect(
      await run({ type: "prompt.submit", conversationId: garden, content: "Hello?" }),
    ).toMatchObject({
      ok: false,
      error: { message: "This bot is archived. Restore it to talk to it again." },
    });
    socket.send(
      JSON.stringify({ type: "bot.restore", requestId: "restore", conversationId: garden }),
    );
    const restored = await messages.nextMatching<Snapshot>(
      (message) =>
        message.type === "session.snapshot" &&
        message.session?.conversations.some(
          ({ id, archivedAt }) => id === garden && archivedAt === undefined,
        ) === true,
    );
    const restoredCobot = restored.session!.conversations.find(({ id }) => id === cobot);
    expect(restoredCobot).toMatchObject({ kind: "cobot", bot: garden, name: "Garden" });
    expect(restoredCobot?.archivedAt).toBeUndefined();
    // The cobot archived alone before stays archived: it didn't go with its bot.
    expect(restored.session!.conversations.find(({ id }) => id === solo)?.archivedAt).toBe(
      soloArchived.session!.conversations.find(({ id }) => id === solo)?.archivedAt,
    );
    expect(
      await messages.nextMatching<Result>(
        (message) => message.type === "command.result" && message.requestId === "restore",
      ),
    ).toMatchObject({ ok: true, conversationId: garden });
    expect(await run({ type: "conversation.open", conversationId: cobot })).toMatchObject({
      ok: true,
    });
    expect(await run({ type: "bot.restore", conversationId: main })).toMatchObject({
      ok: false,
      error: { message: "MiPi can't be restored." },
    });
    socket.close(1000, "test complete");
  });

  it("keeps a read-only view through other changes until its bot is restored, then archive moves it (COD-201)", async () => {
    const sessionId = "read-only-after-archive";
    const main = await configureOfflineModel(sessionId);
    const { garden, cobot } = await seedSession(
      sessionId,
      createHarnessOptions(),
      async (harness) => {
        const garden = await seedGarden(harness);
        return { garden, cobot: await seedCobot(harness, garden, "Seedlings", "default") };
      },
    );
    const response = await openSession(sessionSocketUrl(sessionId, "Alice", "read-only-a"));
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    expect(await messages.skipConnectFrames()).toBe(main);
    type Frame = {
      type: string;
      requestId?: string;
      ok?: boolean;
      conversationId?: number;
      error?: { message: string };
      session?: { conversations: ConversationSummary[] };
    };
    const run = async (command: Record<string, unknown>): Promise<Frame> => {
      const requestId = crypto.randomUUID();
      socket.send(JSON.stringify({ ...command, requestId }));
      return messages.nextMatching<Frame>(
        (message) => message.type === "command.result" && message.requestId === requestId,
      );
    };
    expect(await run({ type: "conversation.open", conversationId: cobot })).toMatchObject({
      ok: true,
    });
    // Archived from the web, while this tab is on the cobot: it moves to MiPi.
    socket.send(
      JSON.stringify({ type: "bot.archive", requestId: "archive", conversationId: garden }),
    );
    await messages.nextMatching<Frame>(
      (message) => message.type === "conversation.view" && message.conversationId === main,
    );
    await messages.nextMatching<Frame>(({ requestId }) => requestId === "archive");
    // Opened again on purpose, now read-only.
    expect(await run({ type: "conversation.open", conversationId: cobot })).toMatchObject({
      ok: true,
    });

    // Another tab makes a side chat: the list refreshes twice, and this tab stays.
    const other = await openSession(sessionSocketUrl(sessionId, "Alice", "read-only-b"));
    const otherSocket = other.webSocket!;
    const otherMessages = jsonMessages(otherSocket);
    otherSocket.accept();
    await otherMessages.skipConnectFrames();
    otherSocket.send(
      JSON.stringify({ type: "chat.create", requestId: "unrelated", name: "Errands" }),
    );
    expect(
      await otherMessages.nextMatching<Frame>(({ requestId }) => requestId === "unrelated"),
    ).toMatchObject({ ok: true });
    otherSocket.close(1000, "test complete");
    const moved: number[] = [];
    for (let snapshots = 0; snapshots < 2;) {
      const message = await messages.next<Frame>();
      if (message.type === "conversation.view") moved.push(message.conversationId!);
      if (
        message.type === "session.snapshot" &&
        message.session?.conversations.some(({ name }) => name === "Errands") === true
      ) {
        snapshots += 1;
      }
    }
    expect(moved).toEqual([]);

    // Restored: no longer read-only, so archiving again moves this tab to MiPi.
    expect(await run({ type: "bot.restore", conversationId: garden })).toMatchObject({ ok: true });
    socket.send(
      JSON.stringify({ type: "bot.archive", requestId: "again", conversationId: garden }),
    );
    await messages.nextMatching<Frame>(
      (message) => message.type === "conversation.view" && message.conversationId === main,
    );
    expect(
      await messages.nextMatching<Frame>(({ requestId }) => requestId === "again"),
    ).toMatchObject({ ok: true });
    socket.close(1000, "test complete");
  });

  it("names an untitled chat from before bots by its first line when restored (COD-201)", async () => {
    const sessionId = "archived-first-line";
    const main = await configureOfflineModel(sessionId);
    await seedUserEntry(
      sessionId,
      "[jerome · Mon, Nov 23, 2026, 15:42 CST]\n\nBook the dentist\nand the vet",
    );
    const older = await configureOfflineModel(sessionId, "root");
    await seedSession(sessionId, createHarnessOptions(), (harness) =>
      harness.commit(async (tx) => {
        const meta = await tx.doc(ConversationMeta, older as ConversationId);
        delete meta.title;
        meta.archivedAt = 1;
        const bots = await tx.doc(Bots);
        bots.archived = { ...bots.archived, [String(older)]: 1 };
      }, BACKGROUND_CONTEXT),
    );
    const response = await openSession(sessionSocketUrl(sessionId, "Alice", "first-line"));
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    expect(await messages.skipConnectFrames()).toBe(main);
    type Frame = {
      type: string;
      requestId?: string;
      ok?: boolean;
      session?: { conversations: ConversationSummary[] };
    };
    socket.send(
      JSON.stringify({ type: "bot.restore", requestId: "restore", conversationId: older }),
    );
    const restored = await messages.nextMatching<Frame>(
      (message) =>
        message.type === "session.snapshot" &&
        message.session?.conversations.some(
          ({ id, archivedAt }) => id === older && archivedAt === undefined,
        ) === true,
    );
    // A side chat now (MIPI-136), under no bot.
    const back = restored.session!.conversations.find(({ id }) => id === older);
    expect(back).toMatchObject({ kind: "chat", name: "Book the dentist" });
    expect(back?.bot).toBeUndefined();
    expect(
      await messages.nextMatching<Frame>(({ requestId }) => requestId === "restore"),
    ).toMatchObject({
      ok: true,
    });
    socket.close(1000, "test complete");
  });

  it("opens a chat from before bots read-only, keeps it open, and restores it as a side chat (COD-201)", async () => {
    const sessionId = "archived-read-only";
    const main = await configureOfflineModel(sessionId);
    const older = await configureOfflineModel(sessionId, "root");
    await seedSession(sessionId, createHarnessOptions(), (harness) =>
      harness.commit(async (tx) => {
        // As `ensureBots` leaves a chat from before bots: archived, in the index, here on the relay's old profile.
        const meta = await tx.doc(ConversationMeta, older as ConversationId);
        meta.title = "Plan the trip";
        meta.profile = "pidu";
        meta.archivedAt = 1;
        const bots = await tx.doc(Bots);
        bots.archived = { ...bots.archived, [String(older)]: 1 };
      }, BACKGROUND_CONTEXT),
    );
    const response = await openSession(sessionSocketUrl(sessionId, "Alice", "read-only-client"));
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    expect(await messages.skipConnectFrames()).toBe(main);
    type Result = {
      type: string;
      requestId?: string;
      ok?: boolean;
      conversationId?: number;
      error?: { message: string };
    };
    type Snapshot = { type: string; session?: { conversations: ConversationSummary[] } };
    const run = async (command: Record<string, unknown>): Promise<Result> => {
      const requestId = crypto.randomUUID();
      socket.send(JSON.stringify({ ...command, requestId }));
      return messages.nextMatching<Result>(
        (message) => message.type === "command.result" && message.requestId === requestId,
      );
    };
    expect(await run({ type: "conversation.open", conversationId: older })).toMatchObject({
      ok: true,
    });
    expect(messages.views.has(older)).toBe(true);
    const refusal = "This chat is archived. Restore it to talk to it again.";
    expect(
      await run({ type: "prompt.submit", conversationId: older, content: "Still there?" }),
    ).toMatchObject({ ok: false, error: { message: refusal } });
    expect(
      await run({ type: "conversation.configure", conversationId: older, profile: "default" }),
    ).toMatchObject({ ok: false, error: { message: refusal } });

    // Another tab makes a side chat: a new conversation, so the list refreshes, but this tab stays on the archived chat.
    const other = await openSession(sessionSocketUrl(sessionId, "Alice", "read-only-other"));
    const otherSocket = other.webSocket!;
    const otherMessages = jsonMessages(otherSocket);
    otherSocket.accept();
    await otherMessages.skipConnectFrames();
    otherSocket.send(
      JSON.stringify({ type: "chat.create", requestId: "unrelated", name: "Errands" }),
    );
    expect(
      await otherMessages.nextMatching<Result>(({ requestId }) => requestId === "unrelated"),
    ).toMatchObject({ ok: true });
    otherSocket.close(1000, "test complete");
    const moved: number[] = [];
    await messages.nextMatching<Snapshot & { conversationId?: number }>((message) => {
      if (message.type === "conversation.view") moved.push(message.conversationId!);
      return (
        message.type === "session.snapshot" &&
        message.session?.conversations.some(({ name }) => name === "Errands") === true
      );
    });
    // The refresh after a new conversation: had it moved this tab, MiPi's view would have come first.
    await messages.nextMatching<Snapshot & { conversationId?: number }>((message) => {
      if (message.type === "conversation.view") moved.push(message.conversationId!);
      return message.type === "session.snapshot";
    });
    expect(moved).toEqual([]);

    // Restored: a side chat named from its title, off the relay's old profile, and it takes messages again.
    socket.send(
      JSON.stringify({ type: "bot.restore", requestId: "restore", conversationId: older }),
    );
    const restored = await messages.nextMatching<Snapshot>(
      (message) =>
        message.type === "session.snapshot" &&
        message.session?.conversations.some(
          ({ id, archivedAt }) => id === older && archivedAt === undefined,
        ) === true,
    );
    expect(restored.session!.conversations.find(({ id }) => id === older)).toMatchObject({
      kind: "chat",
      name: "Plan the trip",
      profile: "default",
    });
    expect(
      await messages.nextMatching<Result>(({ requestId }) => requestId === "restore"),
    ).toMatchObject({ ok: true, conversationId: older });
    expect(
      await run({ type: "prompt.submit", conversationId: older, content: "Back again." }),
    ).toMatchObject({ ok: true, conversationId: older });
    socket.close(1000, "test complete");
  });

  it("forks MiPi into a chat of its own on the default profile, never a second MiPi", async () => {
    const sessionId = "fork-the-main-bot";
    const { main, entry } = await seedMainEntry(sessionId, "Fork this");
    const response = await openSession(sessionSocketUrl(sessionId, "Alice", "fork-main-client"));
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    expect(await messages.skipConnectFrames()).toBe(main);
    type Snapshot = {
      type: string;
      session?: { conversations: Array<{ id: number; kind?: string; parent?: unknown }> };
    };
    socket.send(
      JSON.stringify({
        type: "conversation.fork",
        requestId: "fork-main",
        conversationId: main,
        entryId: entry,
      }),
    );
    const result = await messages.nextMatching<{
      type: string;
      requestId?: string;
      ok?: boolean;
      conversationId?: number;
    }>((message) => message.type === "command.result" && message.requestId === "fork-main");
    expect(result.ok).toBe(true);
    socket.close(1000, "test complete");

    const again = await openSession(sessionSocketUrl(sessionId, "Alice", "fork-main-client-2"));
    const againSocket = again.webSocket!;
    const againMessages = jsonMessages(againSocket);
    againSocket.accept();
    const snapshot = await againMessages.nextMatching<Snapshot>(
      ({ type }) => type === "session.snapshot",
    );
    const conversations = snapshot.session!.conversations;
    expect(conversations.filter(({ kind }) => kind === "main").map(({ id }) => id)).toEqual([main]);
    // Off MiPi's `main` too, whose tools are MiPi's alone.
    expect(conversations.find(({ id }) => id === result.conversationId)).toEqual({
      id: result.conversationId,
      parent: { conversationId: main, at: entry },
      profile: "default",
      latestEntryId: entry,
    });
    againSocket.close(1000, "test complete");
  });

  it("forks a purpose bot into a plain chat without its Vault or bot tools (MIPI-136 review)", async () => {
    const sessionId = "fork-a-purpose-bot";
    const models = createModels();
    const faux = fauxProvider();
    faux.setResponses([fauxAssistantMessage([fauxText("Seeded")])]);
    models.setProvider(faux.provider);
    const { garden, entry } = await seedSession(
      sessionId,
      createHarnessOptions({ models, model: { provider: "faux", modelId: "faux-1" } }),
      async (harness) => {
        const garden = await seedGarden(harness);
        const conversation = (await harness.conversation(garden, BACKGROUND_CONTEXT))!;
        await conversation.configure(
          { model: { provider: "faux", modelId: "faux-1" } },
          BACKGROUND_CONTEXT,
        );
        const settled = await (
          await conversation.submit(
            { type: "input", content: "Fork this", requestId: "seed" },
            BACKGROUND_CONTEXT,
          )
        ).wait(BACKGROUND_CONTEXT);
        if (settled.type !== "input" || settled.entry === undefined) {
          throw new Error("Seed submission did not create an input entry");
        }
        return { garden, entry: settled.entry };
      },
    );
    const response = await openSession(sessionSocketUrl(sessionId, "Alice", "fork-bot-client"));
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    await messages.skipConnectFrames();
    socket.send(
      JSON.stringify({
        type: "conversation.fork",
        requestId: "fork-garden",
        conversationId: garden,
        entryId: entry,
      }),
    );
    const result = await messages.nextMatching<{
      type: string;
      requestId?: string;
      ok?: boolean;
      conversationId?: number;
    }>((message) => message.type === "command.result" && message.requestId === "fork-garden");
    expect(result.ok).toBe(true);
    socket.close(1000, "test complete");

    const toolsOf = (harness: Harness, id: number): Promise<readonly string[]> =>
      harness
        .conversation(id as ConversationId, BACKGROUND_CONTEXT)
        .then(async (conversation) =>
          (await conversation!.agent(BACKGROUND_CONTEXT)).tools.map(({ name }) => name),
        );
    const { bot, fork } = await seedSession(sessionId, createHarnessOptions(), async (harness) => ({
      bot: await toolsOf(harness, garden),
      fork: await toolsOf(harness, result.conversationId!),
    }));
    // The bot had them; its fork copied them and must not keep them.
    expect(bot).toContain("create_cobot");
    for (const tool of [
      "create_cobot",
      "message_cobot",
      "stop_cobot_run",
      "list_cobots",
      "archive_cobot",
      "vault_list",
      "secret_get",
      "secret_request",
      "vault_request_secret",
      "vault_request_login",
      "plug_list",
      "plug_schema",
      "plug_call",
      "plug_add",
      "plug_connect",
    ]) {
      expect(fork).not.toContain(tool);
    }
  });

  it("always returns the owner's one session", async () => {
    const response = await exports.default.fetch(
      withSpikeToken("https://example.com/api/sessions", {
        method: "POST",
      }),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ sessionId: "default", url: "/sessions/default" });

    const again = await exports.default.fetch(
      withSpikeToken("https://example.com/api/sessions", { method: "POST" }),
    );
    expect(await again.json()).toEqual({ sessionId: "default", url: "/sessions/default" });
  });

  it("routes only the owner's session and never opens another object", async () => {
    const response = await exports.default.fetch(
      withSpikeToken("https://example.com/api/sessions/someone-else", {
        headers: { Upgrade: "websocket" },
      }),
    );
    expect(response.status).toBe(404);
    await response.body?.cancel();
  });

  it("opens a session WebSocket with MiPi", async () => {
    const response = await exports.default.fetch(
      withSpikeToken("https://example.com/api/sessions/default", {
        headers: { Upgrade: "websocket" },
      }),
    );

    expect(response.status).toBe(101);
    const socket = response.webSocket;
    expect(socket).toBeDefined();
    const messages = jsonMessages(socket!);
    socket!.accept();

    const session = await messages.next<{
      type: string;
      session: {
        conversations: Array<{ id: number }>;
        activity: { tasks: Record<string, unknown> };
      };
    }>();
    // A new agent has only MiPi, which every door reaches (COD-197).
    expect(session).toEqual({
      type: "session.snapshot",
      session: {
        conversations: [{ id: expect.any(Number), kind: "main", name: "MiPi", profile: "main" }],
        activity: { tasks: {} },
        // What the agent can do beyond chat (COD-246).
        capabilities: [
          "activity",
          "approvals",
          "bot.avatars",
          "bot.marks",
          "bot.personality",
          "bot.toolGroups",
          "browser",
          "chat.boundedHistory",
          "computers",
          "diagnostics",
          "history.search",
          "models.configure",
          "owner.profile",
          "plans",
          "plugs",
          "presence.visible",
          "run.control",
          "usage",
          "usage.configure",
          "vault",
          "workers",
        ],
      },
    });
    const main = session.session.conversations[0]!.id;
    // Nothing waits for the owner's approval (COD-173).
    await expect(messages.next()).resolves.toEqual({ type: "approvals.list", approvals: [] });
    // No bot has a look of its own yet (MIPI-39).
    await expect(messages.next()).resolves.toEqual({ type: "bot.marks", marks: [] });
    // No bot works for another (MIPI-157 PR 4).
    await expect(messages.next()).resolves.toEqual({ type: "workers.list", workers: [] });

    await expect(messages.next()).resolves.toMatchObject({
      type: "conversation.view",
      conversationId: main,
      view: {
        conversation: { id: main },
        entries: [],
        docs: {
          "pi.agent": {
            model: { provider: "opencode-go", modelId: "deepseek-v4.1-flash" },
            thinkingLevel: "low",
            tools: [
              "schedule",
              "search_history",
              "remember",
              "forget",
              "web_fetch",
              "web_search",
              "update_plan",
              "vault_list",
              "secret_get",
              "secret_request",
              "vault_request_secret",
              "vault_request_login",
              "plug_list",
              "plug_schema",
              "plug_call",
              "plug_directory",
              "plug_add",
              "plug_connect",
              "plug_update",
              "plug_remove",
              "browser_open",
              "browser_snapshot",
              "browser_click",
              "browser_type",
              "browser_screenshot",
              "browser_ask_owner",
              "browser_sign_in",
              "create_bot",
              "bind_door",
              "message_bot",
              "list_bots",
              "stop_bot_run",
              "create_cobot",
              "message_cobot",
              "stop_cobot_run",
              "archive_bot",
            ],
          },
        },
      },
    });
    await expect(messages.next()).resolves.toEqual({
      type: "presence.typing",
      conversationId: main,
      usernames: [],
    });

    socket!.close(1000, "test complete");
  });

  it("answers Stop and Send now over the socket (MIPI-71)", async () => {
    const sessionId = "websocket-run-control";
    const response = await openSession(sessionSocketUrl(sessionId, "Alice", "run-control"));
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    const main = await messages.skipConnectFrames();
    const run = (command: object, requestId: string) => {
      socket.send(JSON.stringify({ conversationId: main, ...command, requestId }));
      return messages.nextMatching<{ type: string; requestId?: string }>(
        (message) => message.type === "command.result" && message.requestId === requestId,
      );
    };
    expect(await run({ type: "conversation.stop" }, "stop-idle")).toMatchObject({
      ok: true,
      conversationId: main,
      withdrawn: [],
    });
    // The strip's Stop on a bot with nothing open from that parent (MIPI-157 PR 4), and one for no bot at all.
    expect(await run({ type: "worker.stop", parentId: main }, "stop-worker")).toMatchObject({
      ok: true,
      command: "worker.stop",
      conversationId: main,
      withdrawn: [],
    });
    expect(
      await run({ type: "worker.stop", parentId: main, conversationId: 9_999 }, "stop-nobody"),
    ).toMatchObject({ ok: false, error: { message: "Conversation 9999 does not exist" } });
    expect(await run({ type: "queued.steer", submissionId: 9_999 }, "steer-none")).toMatchObject({
      ok: false,
      error: { message: "That message is no longer waiting." },
    });
    socket.close(1000, "test complete");
  });

  it("recovers twenty projected image turns on two sockets after object eviction", async () => {
    const sessionId = "image-history-eviction";
    const setup = createHarnessOptions();
    const first = await openSession(sessionSocketUrl(sessionId, "Alice", "image-alice"));
    const second = await openSession(sessionSocketUrl(sessionId, "Bob", "image-bob"));
    const sockets = [first.webSocket!, second.webSocket!];
    const clients = sockets.map(
      (socket) =>
        new SessionClient({
          sessionId,
          platform: {
            visibility: { current: () => "visible", subscribe: () => () => {} },
            storage: { get: () => undefined, set: () => {}, remove: () => {} },
            openLink: () => {},
            share: async () => false,
            randomId: () => crypto.randomUUID(),
            setTimeout: () => 0,
            clearTimeout: () => {},
          },
          connect: ({ onEvent }) => {
            socket.addEventListener("message", (event) =>
              onEvent({ type: "message", data: String(event.data) }),
            );
            return {
              isOpen: () => socket.readyState === WebSocket.OPEN,
              send: (message) => socket.send(message),
              close: (code, reason) => socket.close(code, reason),
            };
          },
        }),
    );
    try {
      for (let i = 0; i < sockets.length; i++) {
        clients[i]!.start();
        sockets[i]!.accept();
      }
      const main = await vi.waitFor(() => {
        const active = clients.map((client) => client.getState().session.activeConversationId);
        expect(active[0]).toEqual(expect.any(Number));
        expect(active[1]).toBe(active[0]);
        const conversationId = active[0]!;
        for (const client of clients)
          expect(client.getState().session.snapshots[conversationId]).toBeDefined();
        return conversationId;
      });
      const commitImages = (start: number, end: number) =>
        seedSession(sessionId, setup, (harness) =>
          harness.commit(async (tx) => {
            const ids = [];
            for (let i = start; i <= end; i++) {
              const entry = await tx.appendEntry(main as ConversationId, {
                kind: "test.image",
                model: [
                  {
                    role: "user",
                    timestamp: 1,
                    content: [
                      { type: "text", text: "Image " + i },
                      { type: "image", mimeType: "image/png", data: "aW1hZ2U=" },
                    ],
                  },
                ],
              });
              ids.push(entry.id);
            }
            return ids;
          }, BACKGROUND_CONTEXT),
        );
      const wake = () =>
        sockets[0]!.send(JSON.stringify({ type: "presence.visible", visible: true }));
      const original = await commitImages(1, 4);
      wake();
      const imageIds = (client: SessionClient) =>
        client
          .getState()
          .session.snapshots[main]?.entries.filter(({ kind }) => kind === "test.image")
          .map(({ id }) => id);
      await vi.waitFor(() => {
        for (const client of clients) expect(imageIds(client)).toEqual(original);
      });
      const newer = await commitImages(5, 20);
      wake();
      await vi.waitFor(() => {
        for (const client of clients) {
          expect(imageIds(client)).toEqual([...original, ...newer]);
          expect(client.getState().session.snapshots[main]?.gaps).toEqual([]);
        }
      });
      // The wake used the same accepted sockets across both evictions.
      expect(sockets.map(({ readyState }) => readyState)).toEqual([WebSocket.OPEN, WebSocket.OPEN]);
    } finally {
      for (const client of clients) client.stop();
    }
  }, 20_000);

  it("restores participant and conversation state after Durable Object eviction", async () => {
    const sessionId = "websocket-eviction";
    const response = await openSession(sessionSocketUrl(sessionId, "Alice", "eviction-client"));
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    await messages.skipConnectFrames();

    socket.send(
      JSON.stringify({
        type: "bot.create",
        requestId: "create-before-eviction",
        name: "Before eviction",
        purpose: "Survive a restart.",
        profile: "default",
      }),
    );
    const created = await messages.nextMatching<{
      type: string;
      requestId?: string;
      conversationId?: number;
    }>(
      (message) =>
        message.type === "command.result" && message.requestId === "create-before-eviction",
    );
    expect(created.conversationId).toEqual(expect.any(Number));

    await evictDurableObject(env.AGENT.getByName(sessionId));
    await configureOfflineModel(sessionId, created.conversationId);
    socket.send(
      JSON.stringify({
        type: "prompt.submit",
        requestId: "prompt-after-eviction",
        conversationId: created.conversationId,
        content: "Continue here",
      }),
    );

    // The restarted object watches the conversation again for the hibernated socket: a fresh first value.
    const restored = await messages.nextMatching<ProtocolMessage>(
      (message) =>
        message.type === "conversation.view" && message.conversationId === created.conversationId,
    );
    expect(restored.conversationId).toBe(created.conversationId);
    await messages.untilView(created.conversationId!, (view) =>
      submittedTexts(view).includes("[Owner]\nContinue here"),
    );
    socket.close(1000, "test complete");
  });

  it("restores typing presence after Durable Object eviction", async () => {
    const sessionId = "typing-presence-eviction";
    const aliceResponse = await openSession(sessionSocketUrl(sessionId, "Alice", "typing-alice"));
    const bobResponse = await openSession(sessionSocketUrl(sessionId, "Bob", "typing-bob"));
    const aliceSocket = aliceResponse.webSocket!;
    const bobSocket = bobResponse.webSocket!;
    const aliceMessages = jsonMessages(aliceSocket);
    const bobMessages = jsonMessages(bobSocket);
    aliceSocket.accept();
    bobSocket.accept();
    const [main] = await Promise.all([
      aliceMessages.skipConnectFrames(),
      bobMessages.skipConnectFrames(),
    ]);

    aliceSocket.send(
      JSON.stringify({ type: "presence.typing", conversationId: main, typing: true }),
    );
    await expect(
      bobMessages.nextMatching<ProtocolMessage>(
        (message) =>
          message.type === "presence.typing" &&
          message.conversationId === main &&
          message.usernames?.includes("Owner") === true,
      ),
    ).resolves.toMatchObject({ usernames: ["Owner"] });

    await evictDurableObject(env.AGENT.getByName(sessionId));
    bobSocket.send(
      JSON.stringify({
        type: "conversation.open",
        requestId: "wake-after-eviction",
        conversationId: main,
      }),
    );

    await expect(
      bobMessages.nextMatching<ProtocolMessage>(
        (message) =>
          message.type === "presence.typing" &&
          message.conversationId === main &&
          message.usernames?.includes("Owner") === true,
      ),
    ).resolves.toMatchObject({ usernames: ["Owner"] });

    aliceSocket.close(1000, "test complete");
    bobSocket.close(1000, "test complete");
  });

  it("closes the WebSocket after a malformed command frame", async () => {
    const response = await openSession("https://example.com/api/sessions/malformed-frame");
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    await messages.skipConnectFrames();
    const closed = new Promise<CloseEvent>((resolve) =>
      socket.addEventListener("close", resolve, { once: true }),
    );

    socket.send("{");

    await expect(messages.next()).resolves.toEqual({
      type: "error",
      error: { code: "invalid_command", message: "Message must contain valid JSON" },
    });
    await expect(closed).resolves.toMatchObject({ code: 1002 });
  });

  it.each([
    {
      type: "bot.create",
      requestId: "bad\0id",
      name: "Groceries",
      purpose: "Keep the list.",
      profile: "default",
    },
    { type: "chat.create", requestId: "bad\uD800id", name: "Shopping" },
    { type: "conversation.fork", requestId: "bad\uDC00id", conversationId: 1, entryId: 1 },
  ])("rejects a malformed $type request ID before writing a receipt", async (command) => {
    const sessionId = "invalid-request-id-" + command.type;
    const response = await openSession("https://example.com/api/sessions/" + sessionId);
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    await messages.skipConnectFrames();
    const closed = new Promise<CloseEvent>((resolve) =>
      socket.addEventListener("close", resolve, { once: true }),
    );

    socket.send(JSON.stringify(command));

    await expect(messages.next()).resolves.toEqual({
      type: "error",
      error: {
        code: "invalid_command",
        message: "requestId must be well-formed Unicode and contain no NUL characters",
      },
    });
    await expect(closed).resolves.toMatchObject({ code: 1002 });
    const receipts = await runInDurableObject(
      env.AGENT.getByName(sessionId),
      (_instance, state) =>
        state.storage.sql
          .exec<{ count: number }>(
            "SELECT count(*) AS count FROM documents WHERE json_extract(record, '$.kind') = ?",
            "app.conversation-command-receipt",
          )
          .one().count,
    );
    expect(receipts).toBe(0);
  });

  it("reports a prompt request ID with no usable characters as a command failure", async () => {
    const response = await openSession(
      "https://example.com/api/sessions/prompt-unusable-request-id",
    );
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    const conversationId = await messages.skipConnectFrames();
    const requestId = "\uD83D\uDE00";

    socket.send(
      JSON.stringify({ type: "prompt.submit", requestId, conversationId, content: "Hello" }),
    );

    await expect(messages.next()).resolves.toEqual({
      type: "command.result",
      command: "prompt.submit",
      requestId,
      ok: false,
      error: { code: "command_failed", message: "The request id has no usable characters" },
    });
    expect(socket.readyState).toBe(WebSocket.OPEN);
    socket.close(1000, "test complete");
  });

  it("rejects oversized command frames before parsing", async () => {
    const response = await openSession("https://example.com/api/sessions/oversized-frame");
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    await messages.skipConnectFrames();
    const closed = new Promise<CloseEvent>((resolve) =>
      socket.addEventListener("close", resolve, { once: true }),
    );

    socket.send("x".repeat(MAX_CLIENT_FRAME_CHARACTERS + 1));

    await expect(messages.next()).resolves.toEqual({
      type: "error",
      error: { code: "frame_too_large", message: "Command frame exceeds the size limit" },
    });
    await expect(closed).resolves.toMatchObject({ code: 1009 });
  });

  it("requires a GET WebSocket upgrade on session socket routes", async () => {
    const nonGetResponse = await worker.fetch(
      withSpikeToken(
        new Request("https://example.com/api/sessions/non-get-upgrade", {
          method: "POST",
          headers: { Upgrade: "websocket" },
        }),
      ),
      env,
    );

    expect(nonGetResponse.status).toBe(405);
    expect(nonGetResponse.headers.get("Allow")).toBe("GET");
    await nonGetResponse.body?.cancel();

    const nonUpgradeResponse = await worker.fetch(
      withSpikeToken(new Request("https://example.com/api/sessions/non-upgrade")),
      env,
    );
    expect(nonUpgradeResponse.status).toBe(426);
    expect(nonUpgradeResponse.headers.get("Upgrade")).toBe("websocket");
    await nonUpgradeResponse.body?.cancel();

    const extraSegmentResponse = await worker.fetch(
      withSpikeToken(
        new Request("https://example.com/api/sessions/opaque/extra", {
          headers: { Upgrade: "websocket" },
        }),
      ),
      env,
    );
    expect(extraSegmentResponse.status).toBe(404);
    await extraSegmentResponse.body?.cancel();
  });

  it.each(["save_and_continue", "save_locked", "deny"] as const)(
    "answers a missing Vault secret through %s",
    async (action) => {
      const sessionId = `missing-secret-${action}`;
      const secretValue = "test-key-that-must-stay-in-vault";
      const main = await seedSession(
        sessionId,
        async (sql) => {
          const models = createModels();
          const faux = fauxProvider();
          faux.setResponses([
            fauxAssistantMessage(
              [
                fauxToolCall("vault_request_secret", {
                  purpose: "Read the project list",
                  host: "API.Example.com",
                  methods: ["GET"],
                  path: "/projects",
                  name: "Project key",
                  header: "X-Project-Key",
                }),
              ],
              { stopReason: "toolUse" },
            ),
          ]);
          models.setProvider(faux.provider);
          sql.exec("CREATE TABLE test_approval_signals (record TEXT NOT NULL)");
          sql.exec(`CREATE TRIGGER test_capture_approval_signal AFTER UPDATE ON tasks
          WHEN instr(NEW.record, '"decidedBy":"web"') > 0
          BEGIN INSERT INTO test_approval_signals VALUES (NEW.record); END`);
          const vault = new Vault(sql);
          await vault.open({ current: env.MIPI_VAULT_KEY, previous: undefined });
          return createHarnessOptions({
            models,
            model: { provider: "faux", modelId: "faux-1" },
            vault: () => vault,
          });
        },
        async (harness) => {
          const id = (await harness.commit(
            async (tx) => (await tx.doc(Bots)).mainId,
            BACKGROUND_CONTEXT,
          ))! as ConversationId;
          const conversation = (await harness.conversation(id, BACKGROUND_CONTEXT))!;
          await conversation.configure(
            { model: { provider: "faux", modelId: "faux-1" } },
            BACKGROUND_CONTEXT,
          );
          await conversation.submit(
            {
              type: "input",
              content: "List my projects",
              requestId: "web:request-secret",
            },
            BACKGROUND_CONTEXT,
          );
          for (let attempt = 0; attempt < 200; attempt++) {
            const observation = await harness.observeTaskGraph(
              { advance() {}, end() {} },
              BACKGROUND_CONTEXT,
            );
            observation.detach();
            if (approvalsIn(observation.value).length > 0) return id;
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          throw new Error("The tool did not park for the missing secret");
        },
      );

      const response = await openSession(sessionSocketUrl(sessionId, "owner", "vault-approver"));
      const socket = response.webSocket!;
      const messages = jsonMessages(socket);
      socket.accept();
      try {
        type List = { type: "approvals.list"; approvals: readonly ApprovalSummary[] };
        const {
          approvals: [approval],
        } = await messages.nextMatching<List>(
          (frame) => frame.type === "approvals.list" && frame.approvals.length === 1,
        );
        expect(approval).toMatchObject({
          arguments: "{}",
          tool: "vault_request_secret",
          secretRequest: {
            kind: "secret",
            purpose: "Read the project list",
            botId: main,
            host: "api.example.com",
            methods: ["GET"],
            readOnly: true,
            untrustedRun: false,
            notFromOwner: false,
            name: "Project key",
            paths: ["/projects"],
            inject: { header: "X-Project-Key", template: "{}" },
          },
        });
        expect(noticeText(approval!)).toBe(
          "A bot needs a Vault secret. Open MiPi on the web to enter it or deny the request. Never paste a secret in Telegram.",
        );
        const decide = async (decision: "approve" | "deny") => {
          socket.send(
            JSON.stringify({
              type: "approval.decide",
              requestId: decision,
              approvalId: approval!.id,
              decision,
            }),
          );
          return messages.nextMatching<{ type?: string; requestId?: string; ok: boolean }>(
            (frame) => frame.type === "command.result" && frame.requestId === decision,
          );
        };
        await expect(decide("approve")).resolves.toMatchObject({
          ok: false,
          error: { message: "Enter the secret in the Vault approval card." },
        });
        const ownerEnv = { ...env, MIPI_OWNER: sessionId } as Env;
        const items = "https://example.com/api/vault/items";
        const endpoint = `https://example.com/api/vault/approvals/${approval!.id}`;
        const secret = {
          name: "Project key",
          category: "api-key",
          value: secretValue,
          // The owner changed the site on the card: saving approves the site saved (MIPI-116).
          policy: {
            botAccess: "first-use",
            bots: [main],
            hosts: ["Edited.Example.com"],
            methods: ["GET"],
            paths: ["/projects"],
            inject: { header: "X-Project-Key", template: "{}" },
          },
        };
        const post = (origin = "https://example.com") =>
          worker.fetch(
            withSpikeToken(endpoint, {
              method: "POST",
              headers: {
                Origin: origin,
                "Sec-Fetch-Site": "same-origin",
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                action: action === "deny" ? "save_and_continue" : action,
                secret,
              }),
            }),
            ownerEnv,
          );
        let expectedResult = "Denied by the owner.";
        if (action === "deny") {
          await expect(decide("deny")).resolves.toMatchObject({ ok: true });
        } else {
          expect((await post("https://other.example")).status).toBe(403);
          if (action === "save_and_continue") {
            const stub = env.AGENT.getByName(sessionId);
            await runInDurableObject(stub, async (instance, state) => {
              const openReader = async () =>
                Harness.open(
                  await openDurableObjectSqliteStorage(state.storage),
                  { ...createHarnessOptions(), readOnly: true },
                  BACKGROUND_CONTEXT,
                );
              const probe = await openReader();
              // The public Harness export is a factory. Use an opened harness to reach its implementation.
              const prototype = Object.getPrototypeOf(probe) as Pick<Harness, "signal">;
              await probe.close(BACKGROUND_CONTEXT);
              const signal = vi.spyOn(prototype, "signal");
              const input = { action, secret } as const;
              try {
                signal.mockImplementationOnce(async function (this: Harness) {
                  await this.commit(async (tx) => {
                    (await tx.doc(MemoryDoc)).nextId = 4;
                  }, BACKGROUND_CONTEXT);
                  return "closed";
                });
                await expect(
                  instance.vaultAnswerSecretRequest(approval!.id, input),
                ).resolves.toMatchObject({ ok: false, kind: "missing" });
                signal.mockRejectedValueOnce(new Error("Signal storage failed"));
                await expect(
                  instance.vaultAnswerSecretRequest(approval!.id, input),
                ).rejects.toThrow("Signal storage failed");
                expect(signal).toHaveBeenCalledTimes(2);
              } finally {
                signal.mockRestore();
              }

              const reader = await openReader();
              try {
                expect(await reader.snapshot(MemoryDoc, BACKGROUND_CONTEXT)).toMatchObject({
                  nextId: 4,
                });
              } finally {
                await reader.close(BACKGROUND_CONTEXT);
              }
            });
            const list = await worker.fetch(withSpikeToken(items), ownerEnv);
            expect(((await list.json()) as VaultList).items).toEqual([]);
          }
          const replies = await Promise.all([post(), post()]);
          expect(replies.map(({ status }) => status).sort()).toEqual([201, 404]);
          const saved = replies.find(({ status }) => status === 201)!;
          expect(saved.status, await saved.clone().text()).toBe(201);
          expect(saved.headers.get("Cache-Control")).toBe("no-store");
          const body = await saved.text();
          expect(body).not.toContain(secretValue);
          const { item } = JSON.parse(body) as VaultItem;
          expect(item.id).toMatch(/^sec_/);
          expect(item.policy).toMatchObject(
            action === "save_locked"
              ? { botAccess: "none", bots: [] }
              : { botAccess: "first-use", bots: [main], approvedHosts: ["edited.example.com"] },
          );
          if (action === "save_locked") expect(item.policy.approvedHosts).toBeUndefined();
          expectedResult = action === "save_locked" ? "Saved locked in Vault" : item.id;
        }
        expect((await post()).status).toBe(404);
        const vaultList = await worker.fetch(withSpikeToken(items), ownerEnv);
        expect(((await vaultList.json()) as VaultList).items).toHaveLength(
          action === "deny" ? 0 : 1,
        );
        const view = await messages.untilView(main, (current) =>
          current.entries.some((entry) =>
            entry.model?.some(
              (message) =>
                message.role === "toolResult" && JSON.stringify(message).includes(expectedResult),
            ),
          ),
        );
        expect(JSON.stringify(view.entries)).not.toContain(secretValue);
        const stub = env.AGENT.getByName(sessionId);
        expect(JSON.stringify(await stub.diagEvents())).not.toContain(secretValue);
        await runInDurableObject(stub, (_instance, state) => {
          const signals = state.storage.sql
            .exec<{ record: string }>("SELECT record FROM test_approval_signals")
            .toArray();
          expect(signals.length).toBeGreaterThan(0);
          const payloads = signals.map(({ record }) => record).join("\n");
          expect(payloads).not.toContain(secretValue);
          expect(payloads).toContain(
            action === "save_and_continue" ? '"decision":"approve"' : '"decision":"deny"',
          );
          if (action === "save_and_continue") expect(payloads).toContain(expectedResult);
        });
      } finally {
        socket.close(1000, "test complete");
      }
    },
  );

  it("asks the owner on the web to save a lesson from a turn that read a page, and saves it once approved (COD-173)", async () => {
    const sessionId = "approval-remember";
    // An earlier process: MiPi read a page (web_fetch, refused here for its arguments: the call alone counts) and
    // then tried to remember from it, so `remember` waits for the owner. The process stops while it waits.
    const models = createModels();
    const faux = fauxProvider();
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("web_fetch", {}),
          fauxToolCall("remember", { text: "The owner's library closes at six." }),
        ],
        { stopReason: "toolUse" },
      ),
    ]);
    models.setProvider(faux.provider);
    const main = await seedSession(
      sessionId,
      createHarnessOptions({ models, model: { provider: "faux", modelId: "faux-1" } }),
      async (harness) => {
        const main = (await harness.commit(
          async (tx) => (await tx.doc(Bots)).mainId,
          BACKGROUND_CONTEXT,
        ))! as ConversationId;
        const conversation = (await harness.conversation(main, BACKGROUND_CONTEXT))!;
        await conversation.configure(
          { model: { provider: "faux", modelId: "faux-1" } },
          BACKGROUND_CONTEXT,
        );
        await conversation.submit(
          {
            type: "input",
            content: "Read the library page and remember when it closes",
            requestId: "web:seed",
          },
          BACKGROUND_CONTEXT,
        );
        for (let attempt = 0; attempt < 400; attempt++) {
          const observation = await harness.observeTaskGraph(
            { advance() {}, end() {} },
            BACKGROUND_CONTEXT,
          );
          observation.detach();
          if (approvalsIn(observation.value).length > 0) return main;
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        throw new Error("remember never asked for approval");
      },
    );

    // The object starts again: the waiting call is on the list from the graph it opens with.
    const response = await openSession(sessionSocketUrl(sessionId, "owner", "approver"));
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    type List = {
      type: "approvals.list";
      approvals: Array<{ id: string; conversationId: number; tool: string; summary: string }>;
    };
    const listed = await messages.nextMatching<List>(
      (frame) => frame.type === "approvals.list" && frame.approvals.length === 1,
    );
    const [approval] = listed.approvals;
    expect(approval).toMatchObject({
      conversationId: main,
      tool: "remember",
      summary: 'Save memory: "The owner\'s library closes at six."',
      reason: expect.stringContaining("read outside content"),
      expiresAt: expect.any(Number),
    });
    expect(JSON.parse((approval as unknown as { arguments: string }).arguments)).toEqual({
      text: "The owner's library closes at six.",
    });

    type Result = {
      type: "command.result";
      command: string;
      requestId: string;
      ok: boolean;
      conversationId?: number;
      error?: { message: string };
    };
    socket.send(
      JSON.stringify({
        type: "approval.decide",
        requestId: "decide-1",
        approvalId: approval!.id,
        decision: "approve",
        note: "Yes, keep it",
      }),
    );
    // Off every tab's list at once, then the answer to this tab.
    await messages.nextMatching<List>(
      (frame) => frame.type === "approvals.list" && frame.approvals.length === 0,
    );
    await expect(
      messages.nextMatching<Result>((frame) => frame.type === "command.result"),
    ).resolves.toMatchObject({
      command: "approval.decide",
      requestId: "decide-1",
      ok: true,
      conversationId: main,
    });

    // A second answer (another tab, a double click) is refused.
    socket.send(
      JSON.stringify({
        type: "approval.decide",
        requestId: "decide-2",
        approvalId: approval!.id,
        decision: "deny",
      }),
    );
    await expect(
      messages.nextMatching<Result>((frame) => frame.type === "command.result"),
    ).resolves.toMatchObject({
      command: "approval.decide",
      requestId: "decide-2",
      ok: false,
      error: { message: "That approval was already answered or has ended." },
    });

    // The call ran with the lesson it asked about.
    const stub = env.AGENT.getByName(sessionId);
    let lessons: readonly { text: string }[] = [];
    for (let attempt = 0; attempt < 200 && lessons.length === 0; attempt++) {
      lessons = await runInDurableObject(stub, async (_instance, state) => {
        const storage = await openDurableObjectSqliteStorage(state.storage);
        const reader = await Harness.open(
          storage,
          { ...createHarnessOptions(), readOnly: true },
          BACKGROUND_CONTEXT,
        );
        try {
          return (await reader.snapshot(MemoryDoc, BACKGROUND_CONTEXT))?.lessons ?? [];
        } finally {
          await reader.close(BACKGROUND_CONTEXT);
        }
      });
      if (lessons.length === 0) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(lessons.map(({ text }) => text)).toEqual(["The owner's library closes at six."]);
    socket.close(1000, "test complete");
  });

  it("creates a durable fork at a committed transcript entry", async () => {
    const sessionId = "fork-over-websocket";
    const entryId = await seedUserEntry(sessionId, "Fork this");

    const response = await openSession(`https://example.com/api/sessions/${sessionId}`);
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    await messages.skipConnectFrames();

    socket.send(
      JSON.stringify({
        type: "conversation.fork",
        requestId: "fork-1",
        conversationId: 1,
        entryId,
      }),
    );

    type Event = {
      type: string;
      requestId?: string;
      ok?: boolean;
      conversationId?: number;
      session?: {
        conversations: Array<{
          id: number;
          parent?: { conversationId: number; at: number };
        }>;
      };
    };
    let forkId: number | undefined;
    let forkSummary: { id: number; parent?: { conversationId: number; at: number } } | undefined;
    let receivedForkSnapshot = false;
    for (
      let index = 0;
      index < 10 && (forkId === undefined || forkSummary === undefined || !receivedForkSnapshot);
      index++
    ) {
      const event = await messages.next<Event>();
      if (event.type === "command.result" && event.requestId === "fork-1" && event.ok) {
        forkId = event.conversationId;
      }
      if (event.type === "session.snapshot") {
        forkSummary = event.session?.conversations.find(({ parent }) => parent !== undefined);
      }
      if (event.type === "conversation.view" && event.conversationId !== 1) {
        receivedForkSnapshot = true;
      }
    }

    expect(forkId).toEqual(expect.any(Number));
    expect(forkSummary).toEqual({
      id: forkId,
      parent: { conversationId: 1, at: entryId },
      // A fork sees its parent's entries up to where it forked.
      latestEntryId: entryId,
      // A fork keeps its parent's profile.
      profile: "default",
    });
    expect(receivedForkSnapshot).toBe(true);
    socket.send(
      JSON.stringify({
        type: "conversation.fork",
        requestId: "fork-1",
        conversationId: 1,
        entryId,
      }),
    );
    const retryFrames: Event[] = [];
    while (
      !retryFrames.some(
        (event) => event.type === "command.result" && event.requestId === "fork-1",
      ) ||
      !retryFrames.some((event) => event.type === "session.snapshot")
    ) {
      retryFrames.push(await messages.next<Event>());
    }
    const retried = retryFrames.find(
      (event) => event.type === "command.result" && event.requestId === "fork-1",
    );
    expect(retried).toMatchObject({ ok: true, conversationId: forkId });
    const afterRetry = retryFrames.find((event) => event.type === "session.snapshot");
    expect(
      afterRetry?.session?.conversations.filter(({ parent }) => parent !== undefined),
    ).toHaveLength(1);
    socket.close(1000, "test complete");
  });

  it("pages transcript entries outside the view's window", async () => {
    const sessionId = "entries-paging";
    const input = await seedUserEntry(sessionId, "Page me");
    const response = await openSession(`https://example.com/api/sessions/${sessionId}`);
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    await messages.skipConnectFrames();
    const closed = new Promise<CloseEvent>((resolve) =>
      socket.addEventListener("close", resolve, { once: true }),
    );
    type PageResult = {
      type: string;
      requestId?: string;
      ok?: boolean;
      page?: { items: EntryRecord[]; next?: unknown };
    };
    const requestPage = async (requestId: string, query: object): Promise<PageResult> => {
      socket.send(
        JSON.stringify({ type: "conversation.entries", requestId, conversationId: 1, ...query }),
      );
      return messages.nextMatching<PageResult>(
        (message) => message.type === "command.result" && message.requestId === requestId,
      );
    };

    // Newest first: the answer, with more before it.
    const newest = await requestPage("page-1", { order: "descending", limit: 1 });
    expect(newest.ok).toBe(true);
    expect(newest.page?.items).toHaveLength(1);
    expect(newest.page?.next).toBeDefined();
    // Up to the input, the first entry: nothing before it.
    const first = await requestPage("page-2", { maxEntryId: input, order: "descending", limit: 1 });
    expect(first.page?.items.map(({ id }) => id)).toEqual([input]);
    expect(first.page?.next).toBeUndefined();

    // Out-of-range limits are protocol errors.
    socket.send(
      JSON.stringify({
        type: "conversation.entries",
        requestId: "page-3",
        conversationId: 1,
        order: "ascending",
        limit: 1_000,
      }),
    );
    await expect(closed).resolves.toMatchObject({ code: 1002 });
  });

  it("searches the owner's messages over the socket, with no model (MIPI-132)", async () => {
    const sessionId = "history-search";
    const input = await seedUserEntry(sessionId, "Where did I park the bike?");
    const response = await openSession(`https://example.com/api/sessions/${sessionId}`);
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    await messages.skipConnectFrames();
    const closed = new Promise<CloseEvent>((resolve) =>
      socket.addEventListener("close", resolve, { once: true }),
    );
    type SearchResult = {
      type: string;
      requestId?: string;
      ok?: boolean;
      search?: {
        query: string;
        includeArchived: boolean;
        matches: { entryId: number; role: string; snippet: string; matchStart: number }[];
        moreMatches: boolean;
        scanLimitHit: boolean;
      };
    };
    const ask = async (requestId: string, command: object): Promise<SearchResult> => {
      socket.send(JSON.stringify({ type: "history.search", requestId, ...command }));
      return messages.nextMatching<SearchResult>(
        (message) => message.type === "command.result" && message.requestId === requestId,
      );
    };

    const found = await ask("search-1", { query: "  BIKE " });
    expect(found.ok).toBe(true);
    expect(found.search).toMatchObject({
      query: "BIKE",
      includeArchived: false,
      moreMatches: false,
      scanLimitHit: false,
    });
    expect(found.search?.matches).toEqual([
      expect.objectContaining({
        entryId: input,
        role: "user",
        snippet: "Where did I park the bike?",
        matchStart: 21,
        matchLength: 4,
      }),
    ]);
    const none = await ask("search-2", { query: "tulips", includeArchived: true });
    expect(none.search).toMatchObject({ includeArchived: true, matches: [] });

    // An empty query is a protocol error.
    socket.send(JSON.stringify({ type: "history.search", requestId: "search-3", query: "   " }));
    await expect(closed).resolves.toMatchObject({ code: 1002 });
  });

  it("serves archived photos and limits a fork to inherited photos before its boundary", async () => {
    const sessionId = "default";
    const data =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const { parent, child, other, fork, first, last, privateEntry } = await seedSession(
      sessionId,
      createHarnessOptions(),
      async (harness) => {
        const root = await harness.root(BACKGROUND_CONTEXT);
        const other = await harness.createConversation(
          { ownership: { kind: "ownerless" } },
          BACKGROUND_CONTEXT,
        );
        const child = await root.commit(async (tx) => {
          const task = await tx.createTask(
            DeliverScheduledInstruction,
            {
              id: "schedule:private",
              conversationId: root.id,
              instruction: "Private",
              runAt: Date.now() + 3600000,
            },
            { ownership: { kind: "conversation" }, background: true },
          );
          return (await tx.createConversation({ ownership: { kind: "task", taskId: task } })).id;
        }, BACKGROUND_CONTEXT);
        const write = async (id: ConversationId) => {
          const chat = (await harness.conversation(id, BACKGROUND_CONTEXT))!;
          await chat.submit(
            {
              type: "write",
              entry: {
                kind: "pi.user",
                model: [
                  {
                    role: "user",
                    timestamp: 1,
                    content: [{ type: "image", mimeType: "image/png", data }],
                  },
                ],
              },
            },
            BACKGROUND_CONTEXT,
          );
          return (await harness.commit((tx) => tx.latestEntryId(id), BACKGROUND_CONTEXT))!;
        };
        const first = await write(root.id);
        const fork = await harness.commit(
          async (tx) =>
            (await tx.forkConversation(root.id, first, { ownership: { kind: "ownerless" } })).id,
          BACKGROUND_CONTEXT,
        );
        const last = await write(root.id);
        const privateEntry = await write(child);
        await harness.commit(async (tx) => {
          const bots = await tx.doc(Bots);
          bots.archived = { ...bots.archived, [root.id]: Date.now() };
        }, BACKGROUND_CONTEXT);
        return { parent: root.id, child, other: other.id, fork, first, last, privateEntry };
      },
    );
    const get = (id: number, entry: number) =>
      worker.fetch(
        withSpikeToken(
          "https://example.com/api/conversations/" + id + "/entries/" + entry + "/images/0/0",
        ),
        { ...env, MIPI_OWNER: sessionId },
      );
    expect((await get(parent, last)).status).toBe(200);
    expect((await get(fork, first)).status).toBe(200);
    expect((await get(fork, last)).status).toBe(404);
    expect((await get(other, first)).status).toBe(404);
    expect((await get(child, privateEntry)).status).toBe(404);
  });
  it("lists subagent conversations with their owner", async () => {
    const sessionId = "owned-conversations-listed";
    // A task-owned conversation, as history search creates for its subagent.
    const { childId, rootId } = await seedSession(
      sessionId,
      createHarnessOptions(),
      async (harness) => {
        const root = await harness.root(BACKGROUND_CONTEXT);
        const childId = await root.commit(async (tx) => {
          const task = await tx.createTask(
            DeliverScheduledInstruction,
            {
              id: "schedule:owner",
              conversationId: root.id,
              instruction: "Owner only",
              runAt: Date.now() + 3_600_000,
            },
            { ownership: { kind: "conversation" }, background: true },
          );
          const child = await tx.createConversation({
            ownership: { kind: "task", taskId: task },
          });
          return child.id;
        }, BACKGROUND_CONTEXT);
        return { childId, rootId: root.id };
      },
    );

    const response = await openSession(`https://example.com/api/sessions/${sessionId}`);
    const socket = response.webSocket!;
    const messages = jsonMessages(socket);
    socket.accept();
    // The reopened Session resumes the delivery, which goes to sleep: its activity update may precede the snapshot.
    const snapshot = await messages.nextMatching<{
      type: string;
      session: {
        conversations: unknown[];
        activity: { tasks: Record<string, unknown> };
      };
    }>(({ type }) => type === "session.snapshot");
    expect(snapshot).toMatchObject({
      type: "session.snapshot",
      session: {
        conversations: expect.arrayContaining([
          expect.objectContaining({ id: rootId }),
          { id: childId, owner: { conversationId: rootId } },
        ]),
      },
    });
    expect(Object.values(snapshot.session.activity.tasks)).toEqual([
      expect.objectContaining({
        kind: "app.deliver-scheduled-instruction",
        conversationId: rootId,
        background: true,
        conversations: [childId],
      }),
    ]);
    socket.close(1000, "test complete");
  });
});

describe("the holds on session snapshots (MIPI-81)", () => {
  it("sends them on connect, and a snapshot again only when they change", async () => {
    const sessionId = "holds-broadcast";
    const fetcher = globalThis.fetch;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
      input === GO_USAGE_URL
        ? Promise.resolve(new Response("down", { status: 503 }))
        : fetcher(input, init),
    );
    const day = capDay(Date.now());
    /** Every conversation's cost as `cost`, with today's count started at nothing under a $1 cap. */
    const seedCost = (cost: number) =>
      seedSession(sessionId, createHarnessOptions(), async (harness) => {
        const root = await harness.root(BACKGROUND_CONTEXT);
        await harness.commit(async (tx) => {
          (await tx.doc(UsageDoc, root.id)).models["faux/faux-1"] = {
            input: 1,
            output: 1,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 2,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
          };
          const spend = await tx.doc(Spend);
          if (spend.lastTotal === undefined) {
            Object.assign(spend, { day, spent: 0, lastTotal: 0, limit: 1 });
          }
        }, BACKGROUND_CONTEXT);
      });
    const connect = async () => {
      const response = await openSession(sessionSocketUrl(sessionId, "Alice", "holds"));
      const socket = response.webSocket!;
      const messages = jsonMessages(socket);
      socket.accept();
      const snapshot = await messages.nextMatching<ServerEvent>(
        ({ type }) => type === "session.snapshot",
      );
      /** Reads the usage (which measures spend), returning every frame up to its result. */
      const readUsage = async () => {
        const requestId = crypto.randomUUID();
        socket.send(JSON.stringify({ type: "usage.read", requestId }));
        const frames: ServerEvent[] = [];
        for (;;) {
          const frame = await messages.next<
            ServerEvent & { requestId?: string; usage?: { spent: number } }
          >();
          if (frame.type === "command.result" && frame.requestId === requestId) {
            return { frames, spent: frame.usage?.spent };
          }
          frames.push(frame);
        }
      };
      return { socket, messages, snapshot, readUsage };
    };
    const holdsOf = (event: ServerEvent) =>
      event.type === "session.snapshot" ? event.session.holds : undefined;
    try {
      await seedCost(0.4);
      let session = await connect();
      expect(holdsOf(session.snapshot)).toBeUndefined();
      // Spend grows to $0.40: a spend commit, but under the cap nothing a door shows changes.
      const measured = await session.readUsage();
      expect(measured.spent).toBeCloseTo(0.4, 10);
      // A second read waits out any snapshot the first one's commit could have queued.
      const settled = await session.readUsage();
      expect(
        [...measured.frames, ...settled.frames].filter(({ type }) => type === "session.snapshot"),
      ).toEqual([]);
      session.socket.close(1000, "test complete");

      await seedCost(1.5);
      session = await connect();
      expect(holdsOf(session.snapshot)).toBeUndefined();
      // Spend grows to $1.50, over the $1 cap: every socket hears the hold.
      const { frames, spent } = await session.readUsage();
      expect(spent).toBeCloseTo(1.5, 10);
      const held =
        frames.find((frame) => holdsOf(frame) !== undefined) ??
        (await session.messages.nextMatching<ServerEvent>((frame) => holdsOf(frame) !== undefined));
      expect(holdsOf(held)).toEqual({ held: "spend-cap" });
      session.socket.close(1000, "test complete");
    } finally {
      vi.unstubAllGlobals();
    }
  }, 30_000);

  it("changes the daily caps for good, releases what waited, and refuses bad ones (MIPI-180)", async () => {
    const sessionId = "daily-caps";
    const fetcher = globalThis.fetch;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
      input === GO_USAGE_URL
        ? Promise.resolve(new Response("down", { status: 503 }))
        : fetcher(input, init),
    );
    const day = capDay(Date.now());
    const connect = async () => {
      const response = await openSession(sessionSocketUrl(sessionId, "Alice", "caps"));
      const socket = response.webSocket!;
      const messages = jsonMessages(socket);
      socket.accept();
      const snapshot = await messages.nextMatching<
        Extract<ServerEvent, { type: "session.snapshot" }>
      >(({ type }) => type === "session.snapshot");
      const frames: ServerEvent[] = [];
      const command = async (body: object): Promise<CommandResult> => {
        const requestId = crypto.randomUUID();
        socket.send(JSON.stringify({ ...body, requestId }));
        for (;;) {
          const frame = await messages.next<ServerEvent>();
          if (frame.type === "command.result" && frame.requestId === requestId) return frame;
          frames.push(frame);
        }
      };
      const usageOf = async (body: object) => {
        const result = await command(body);
        if (!result.ok) throw new Error(result.error.message);
        const { runs, cap, capDefault, capCustom, held } = result.usage!;
        return { runs, cap, capDefault, capCustom, held };
      };
      return { socket, messages, snapshot, frames, command, usageOf };
    };
    const update = { type: "usage.caps.update" } as const;
    const lane = { cap: 1, capDefault: 1, capCustom: undefined };
    try {
      // Both caps reached today, and a finished worker's reply waiting for them.
      await seedSession(sessionId, createHarnessOptions(), async (harness) => {
        const mainId = (await harness.snapshot(Bots, BACKGROUND_CONTEXT))!.mainId!;
        await harness.commit(async (tx) => {
          (await tx.doc(Proactive)).cap = { day, count: 100, noticeSent: true };
          Object.assign(await tx.doc(Spend), { day, spent: 2, lastTotal: 0, noticeDay: day });
          (await tx.doc(BotReplies)).pending = [
            { id: "answer:1", target: mainId, name: "Walker", text: "Done.", hop: 1 },
          ] as never;
        }, BACKGROUND_CONTEXT);
      });
      let session = await connect();
      expect(session.snapshot.session.holds).toEqual({ held: "spend-cap" });
      expect(await session.usageOf({ type: "usage.read" })).toEqual({
        ...lane,
        held: "spend-cap",
        runs: { used: 100, cap: 100, defaultCap: 100 },
      });

      // Out of range is a refusal in the reply, and the connection stays.
      for (const bad of [
        { dailyRunCap: { kind: "value", value: 1.5 } },
        { dailyRunCap: { kind: "value", value: -1 } },
        { dailyRunCap: { kind: "value", value: 1_000_001 } },
        { dailySpendCap: { kind: "value", value: -1 } },
        { dailySpendCap: { kind: "value", value: 0.001 } },
        { dailySpendCap: { kind: "value", value: 10_001 } },
        // One bad cap refuses both.
        { dailyRunCap: { kind: "value", value: 60 }, dailySpendCap: { kind: "value", value: -1 } },
      ]) {
        expect(await session.command({ ...update, ...bad })).toMatchObject({
          ok: false,
          error: { code: "command_failed", message: expect.stringContaining("must be") },
        });
      }
      expect(await session.usageOf({ type: "usage.read" })).toMatchObject({
        ...lane,
        runs: { cap: 100 },
      });

      expect(
        await session.usageOf({ ...update, dailyRunCap: { kind: "value", value: 200 } }),
      ).toEqual({
        ...lane,
        held: "spend-cap",
        runs: { used: 100, cap: 200, defaultCap: 100, custom: true },
      });
      // The spend cap still holds the reply; raising it lets everything go, and every tab hears it.
      session.frames.length = 0;
      expect(
        await session.usageOf({ ...update, dailySpendCap: { kind: "value", value: 5.129 } }),
      ).toMatchObject({ cap: 5.13, capDefault: 1, capCustom: true, held: undefined });
      const open = (frame: ServerEvent) =>
        frame.type === "session.snapshot" && frame.session.holds === undefined;
      if (!session.frames.some(open)) await session.messages.nextMatching<ServerEvent>(open);
      await vi.waitFor(
        async () => {
          const { runs } = await session.usageOf({ type: "usage.read" });
          // The reply's delivery is a round: the count says it was admitted.
          expect(runs.used).toBe(101);
        },
        { timeout: 5_000 },
      );
      session.socket.close(1000, "test complete");

      // A new instance applies the lane's own caps at start, and the owner's stand.
      await evictDurableObject(env.AGENT.getByName(sessionId));
      session = await connect();
      expect(await session.usageOf({ type: "usage.read" })).toMatchObject({
        cap: 5.13,
        capCustom: true,
        runs: { cap: 200, custom: true },
      });
      const off = await session.usageOf({ ...update, dailySpendCap: { kind: "off" } });
      expect(off).toMatchObject({ cap: undefined, capDefault: 1, capCustom: true });
      session.socket.close(1000, "test complete");
      await evictDurableObject(env.AGENT.getByName(sessionId));
      session = await connect();
      expect(await session.usageOf({ type: "usage.read" })).toMatchObject({
        cap: undefined,
        capCustom: true,
      });
      const reset = await session.usageOf({
        ...update,
        dailyRunCap: { kind: "default" },
        dailySpendCap: { kind: "default" },
      });
      expect(reset).toMatchObject({ ...lane, held: "spend-cap" });
      expect(reset.runs).toEqual({ used: 101, cap: 100, defaultCap: 100 });
      session.socket.close(1000, "test complete");
    } finally {
      vi.unstubAllGlobals();
    }
  }, 30_000);

  it("brings an open tab up to date when a later tab finds a hold expired", async () => {
    const sessionId = "holds-expired-second-tab";
    const resetAt = Date.now() + 4_000;
    await seedSession(sessionId, createHarnessOptions(), async (harness) => {
      await harness.commit(async (tx) => {
        (await tx.doc(ProviderLimits)).entries["opencode-go"] = {
          label: "OpenCode Go",
          at: Date.now(),
          resetAt,
        };
      }, BACKGROUND_CONTEXT);
    });
    const connect = async (clientId: string) => {
      const response = await openSession(sessionSocketUrl(sessionId, "Alice", clientId));
      const socket = response.webSocket!;
      const messages = jsonMessages(socket);
      socket.accept();
      const snapshot = await messages.nextMatching<ServerEvent>(
        ({ type }) => type === "session.snapshot",
      );
      return { socket, messages, snapshot };
    };
    const holdsOf = (event: ServerEvent) =>
      event.type === "session.snapshot" ? event.session.holds : undefined;
    const first = await connect("tab-a");
    expect(holdsOf(first.snapshot)).toMatchObject({
      held: "provider-limit",
      limits: [{ provider: "opencode-go", resetAt }],
    });
    // The limit resets with no commit to say so; nothing is sent until a tab connects.
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, resetAt - Date.now() + 100)));
    const second = await connect("tab-b");
    try {
      expect(holdsOf(second.snapshot)).toBeUndefined();
      const refreshed = await first.messages.nextMatching<ServerEvent>(
        ({ type }) => type === "session.snapshot",
      );
      expect(holdsOf(refreshed)).toBeUndefined();
    } finally {
      first.socket.close(1000, "test complete");
      second.socket.close(1000, "test complete");
    }
  }, 30_000);
});
