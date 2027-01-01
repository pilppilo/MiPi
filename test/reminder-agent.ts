import type { DiagInput } from "../src/agent/diag.ts";
/**
 * A test agent for scheduled runs (M6): MiPi's real harness options, a faux model, Durable Object SQLite, and a test
 * clock the Harness and the Telegram door share. With `onWake`, the Harness keeps no timer of its own; a test moves the
 * clock and calls `resume()`, as the alarm would.
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  type FauxResponseStep,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { Harness } from "@earendil-works/pi-durable";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import type { MipiExtension } from "../src/agent/extensions.ts";
import { ChannelBindings } from "../src/agent/conversations.ts";
import { composeMipi } from "../src/agent/composition.ts";
import { bindLimitRecorder } from "../src/agent/limits.ts";
import { ProviderUsageCache } from "../src/agent/providers.ts";
import { BUILT_IN_EXTENSIONS } from "../src/extensions/builtins.ts";
import { goLimit } from "../src/extensions/optional/opencode-go/limit.ts";
import { AnswerSettlement } from "../src/agent/answers.ts";
import { WakeSources } from "../src/agent/wake-sources.ts";
import { PROFILES, botsOnModel } from "./mipi.ts";
import { ModelList } from "../src/agent/model-list.ts";
import { isTelegramChange, TelegramChannelRuntime } from "../src/doors/telegram/channel.ts";
import {
  type ReminderInput,
  ScheduledReminder,
} from "../src/extensions/builtin/reminders/reminder-task.ts";
import type { TelegramInbound } from "../src/doors/telegram/update.ts";

export const ctx = BACKGROUND_CONTEXT;
export const CHAT = 4242;
export const ZONE = "America/Chicago";

export type Storage = Awaited<ReturnType<typeof openDurableObjectSqliteStorage>>;

let objects = 0;
export const inObject = (test: (storage: () => Promise<Storage>) => Promise<void>): Promise<void> =>
  runInDurableObject(
    env.AGENT.getByName(`agent-${++objects}-${Date.now()}`),
    async (_instance, state) => {
      // Let MipiAgent finish opening its own harness before opening one beside it.
      await state.blockConcurrencyWhile(async () => {});
      await test(() => openDurableObjectSqliteStorage(state.storage));
    },
  );

export const clock = { now: Date.now() };

/** The Telegram door as the alarm runs it: core's answer settlement first, then the door (`agent-do.ts`). */
export interface TestDoor {
  admit: TelegramChannelRuntime["admit"];
  /** What the alarm runs: settled answers, then the door's windows, commands and outbox. */
  recover(): Promise<void>;
}

export interface Agent {
  readonly harness: Harness;
  readonly channel: TestDoor;
  readonly sent: Array<{ chatId: number; text: string }>;
  /** The diagnostic events core and the Telegram door emitted (COD-216), in order. */
  readonly diag: DiagInput[];
  /** Moves the clock, then does what the alarm does: resume, wait for turns, run the door. */
  advance(ms: number): Promise<void>;
  settle(): Promise<void>;
  restart(responses?: readonly FauxResponseStep[]): Promise<Agent>;
  close(): Promise<void>;
}

export async function openAgent(
  storage: () => Promise<Storage>,
  responses: readonly FauxResponseStep[] = [],
  disableRetry = false,
  planResetAt?: number,
  /** Whether the owner is looking at MiPi (MIPI-134). Default: watching, so web answers alert nothing. */
  watched: () => boolean = () => true,
  webPushEnabled = false,
  /**
   * Whether a waiting message cuts the model's response short, as in the Durable Object (MIPI-157). Off for a test about
   * a message that arrives while a tool runs: a response held back by the test stands for that round.
   */
  pauses = true,
  /** Extensions beside the built-in ones, such as Plugs. */
  extensions: readonly MipiExtension[] = [],
): Promise<Agent> {
  const faux = fauxProvider();
  faux.setResponses([...responses]);
  const models = createModels();
  models.setProvider(faux.provider);
  const provider = "faux";
  const label = "OpenCode Go";
  const diag: DiagInput[] = [];
  const composition = composeMipi({
    diag: { emit: (event) => diag.push(event) },
    webPushEnabled: () => webPushEnabled,
    models,
    model: { provider, modelId: "faux-1" },
    extensions: [
      ...BUILT_IN_EXTENSIONS,
      ...extensions,
      {
        name: "test-plan-limits",
        tier: "optional",
        providers: [{ provider, limit: { label, parse: goLimit } }],
      },
    ],
  });
  const baseSettings = composition.options.settings;
  const settings = typeof baseSettings === "function" ? baseSettings() : baseSettings;
  const harness = await Harness.open(
    await storage(),
    {
      ...composition.options,
      ...(disableRetry ? { settings: { ...settings, retry: { enabled: false } } } : {}),
      now: () => clock.now,
      // The alarm's job here is the test's: no timers.
      onWake: () => {},
    },
    ctx,
  );
  await botsOnModel(harness, { provider, modelId: "faux-1" });
  if (planResetAt !== undefined) {
    bindLimitRecorder(
      composition.limitExtension,
      harness,
      composition.providers,
      new ProviderUsageCache([
        {
          provider,
          label,
          read: async () => ({
            provider,
            label,
            status: "ok",
            windows: [{ name: "weekly", percent: 100, limited: true, resetsAt: planResetAt }],
          }),
        },
      ]),
      () => clock.now,
    );
  }
  const sent: Array<{ chatId: number; text: string }> = [];
  /** What the door reported: `settle()` fails on any. */
  const reports: string[] = [];
  let calls = 0;
  const report = (message: string, error: unknown) => {
    reports.push(`${message}: ${error instanceof Error ? error.message : String(error)}`);
  };
  const door = new TelegramChannelRuntime({
    diag: { emit: (event) => diag.push(event) },
    harness,
    owner: "jerome",
    timeZone: ZONE,
    profile: "default",
    profiles: PROFILES,
    version: "0.0.0-test",
    modelList: new ModelList([]),
    send: async (chatId, message) => {
      sent.push({ chatId, text: message.text });
      return { kind: "sent", messageId: ++calls };
    },
    delivery: composition.connectors.delivery,
    armAlarm: async () => {},
    onWakeChange: () => {},
    report,
    now: () => clock.now,
  });
  const answers = new AnswerSettlement({
    harness,
    connectors: composition.connectors,
    providers: composition.providers,
    onQueued: () => door.refresh(),
    onWakeChange: () => {},
    report,
    now: () => clock.now,
    watched,
  });
  // As the Durable Object does: answers first, then the door, and each looks again after the commits it observes.
  const sources = new WakeSources(report);
  sources.register(answers);
  sources.register({
    name: "Telegram door",
    wake: () => door.wake(),
    run: () => door.recover(),
    observes: isTelegramChange,
    refresh: () => door.refresh(),
    close: () => door.close(),
  });
  harness.observeCommits({
    advance: (publication) => {
      sources.observe(publication);
      if (pauses) composition.pauses.observe(publication);
    },
    end: () => {},
  });
  const channel: TestDoor = {
    admit: (update) => door.admit(update),
    recover: async () => {
      await answers.reconcile();
      await door.recover();
    },
  };
  harness.resume();
  await answers.start();
  await door.start();
  const agent: Agent = {
    harness,
    channel,
    sent,
    diag,
    settle: async () => {
      for (let rounds = 0; rounds < 50; rounds++) {
        await harness.waitForIdle(ctx);
        await channel.recover();
        const wake = sources.wake();
        if (wake.at !== undefined) clock.now = Math.max(clock.now, wake.at);
        else if (!wake.active) break;
        // Let a reminder's commit reach the door before looking again.
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      if (reports.length > 0) throw new Error(`Reported: ${reports.splice(0).join("; ")}`);
    },
    advance: async (ms) => {
      clock.now += ms;
      harness.resume();
      await new Promise((resolve) => setTimeout(resolve, 20));
      await agent.settle();
    },
    restart: async (next = []) => {
      await agent.close();
      return openAgent(
        storage,
        next,
        disableRetry,
        planResetAt,
        watched,
        webPushEnabled,
        pauses,
        extensions,
      );
    },
    close: async () => {
      sources.close();
      await harness.close(ctx);
    },
  };
  return agent;
}

export const text = (updateId: number, message: string): TelegramInbound => ({
  kind: "text",
  updateId,
  chatId: CHAT,
  text: message,
});

export const said = (...texts: string[]): FauxResponseStep[] =>
  texts.map((reply) => fauxAssistantMessage([fauxText(reply)]));

export const schedules = (args: Parameters<typeof fauxToolCall>[1]): FauxResponseStep =>
  fauxAssistantMessage([fauxToolCall("schedule", args)], { stopReason: "toolUse" });

export const reminders = async (harness: Harness) =>
  (await harness.inspect(ctx)).tasks
    .filter(({ record }) => record.kind === ScheduledReminder.definition.name)
    .map(({ record }) => ({
      input: record.input as ReminderInput,
      checkpoint: (record.state as { checkpoint?: Record<string, unknown> }).checkpoint,
    }));

export const userTexts = async (harness: Harness, conversationId: number): Promise<string[]> => {
  const conversation = await harness.conversation(conversationId as never, ctx);
  const page = await conversation!.entries({ order: "ascending" }, 100, undefined, ctx);
  return page.items.flatMap((entry) => {
    const message = entry.model?.[0];
    if (message?.role !== "user") return [];
    return [typeof message.content === "string" ? message.content : ""];
  });
};

export const boundId = (harness: Harness) =>
  harness.commit(
    async (tx) => (await tx.doc(ChannelBindings, `tg:${CHAT}`, null)).conversationId!,
    ctx,
  );
