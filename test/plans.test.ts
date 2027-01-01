/**
 * Plans (MIPI-174): the plan a chat keeps, the tool that writes it, when it is no longer shown, and how it reaches the
 * owner's tabs with the bots' work. On MiPi's real harness options with a faux model.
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
  CompactionEntry,
  type Conversation,
  type ConversationId,
  Harness,
  LiveDoc,
  MemoryStorage,
} from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { approvalsIn } from "../src/agent/approvals.ts";
import { BOT_REPLY_KIND } from "../src/agent/bot-hops.ts";
import { admitBotInput } from "../src/agent/bot-messages.ts";
import { createBot, ensureBots } from "../src/agent/bots.ts";
import { type AgentConfig, composeMipi } from "../src/agent/composition.ts";
import type { Message } from "../src/agent/pi/ai.ts";
import { ConversationSummaries } from "../src/agent/conversation-summaries.ts";
import { Bots } from "../src/agent/conversations.ts";
import { Origins } from "../src/agent/origin.ts";
import { RunControl } from "../src/agent/run-control.ts";
import { webDoor } from "../src/doors/web/index.ts";
import { KeyedSerialQueue } from "../src/lib/serial.ts";
import { mergeOriginEntries } from "../src/agent/egress-lock.ts";
import { resolveExtensions } from "../src/agent/extensions.ts";
import { coreExtensions } from "../src/agent/harness.ts";
import { stampInput } from "../src/agent/stamp.ts";
import { cancelledNote, STOPPED_NOTE } from "../src/agent/stop-notes.ts";
import { contextTouched } from "../src/agent/untrusted.ts";
import { readWork, workFrame, type WorkState, WorkerWatch } from "../src/agent/worker-status.ts";
import { BUILT_IN_EXTENSIONS } from "../src/extensions/builtins.ts";
import { PLANS_SECTION_TEXT } from "../src/extensions/builtin/plans/index.ts";
import {
  MAX_PLAN_STEPS,
  MAX_STEP_CHARACTERS,
  PlanDoc,
  planText,
  withIds,
} from "../src/extensions/builtin/plans/plan.ts";
import { preparePlanArguments } from "../src/extensions/builtin/plans/prepare.ts";
import {
  NO_PLAN_REMINDER,
  OPEN_STEPS_REMINDER,
  withPlanReminder,
} from "../src/extensions/builtin/plans/reminder.ts";
import { NO_PLAN, savedText, updatePlanTool } from "../src/extensions/builtin/plans/tool.ts";
import { PROFILE_TABLE } from "../src/extensions/profiles.ts";
import { OPTIONAL_EXTENSIONS } from "../src/extensions/optional.ts";
import {
  formatScheduledInstruction,
  parseServerEventEnvelope,
  planProgress,
  type PlanStepStatus,
} from "../src/protocol.ts";

const step = (content: string, status: PlanStepStatus = "pending") => ({ content, status });
const say = (text: string) => fauxAssistantMessage([fauxText(text)]);

class ReopenableMemoryStorage extends MemoryStorage {
  override async close() {}
}

/**
 * A message `plan {json}` has the model call `update_plan` with it, `fetch` read a page, and `hang` go on until it is
 * aborted. `results` is what the tool answered; `requests` what the model was sent.
 */
async function open(storage = new MemoryStorage(), config: Partial<AgentConfig> = {}) {
  const results: { text: string; isError: boolean }[] = [];
  const prompts: string[] = [];
  const faux = fauxProvider();
  faux.setResponses(
    Array.from({ length: 200 }, () => async ({ messages }, options) => {
      prompts.push(JSON.stringify(messages.filter(({ role }) => role === "system")));
      const last = messages.at(-1)!;
      if (last.role === "toolResult") {
        const text = last.content.map((part) => (part.type === "text" ? part.text : "")).join("");
        results.push({ text, isError: last.isError });
      }
      const asked = [...messages].reverse().find(({ role }) => role === "user");
      const text =
        typeof asked?.content === "string"
          ? asked.content
          : (asked?.content ?? [])
              .map((part) => (part.type === "text" ? part.text : ""))
              .join("\n");
      // A compaction asks for a summary of the messages, which may hold a plan call of their own.
      if (text.includes("<conversation>")) return say("A summary.");
      if (last.role !== "toolResult") {
        const plan = /plan (\{.*\})/.exec(text)?.[1];
        if (plan !== undefined) {
          return fauxAssistantMessage([fauxToolCall("update_plan", JSON.parse(plan))], {
            stopReason: "toolUse",
          });
        }
        if (text.includes("fetch")) {
          return fauxAssistantMessage([fauxToolCall("web_fetch", { url: "file:///test.txt" })], {
            stopReason: "toolUse",
          });
        }
      }
      if (text.includes("hang")) {
        return new Promise<never>((_resolve, reject) => {
          const abort = () => reject(new DOMException("Request interrupted", "AbortError"));
          if (options?.signal?.aborted) abort();
          else options?.signal?.addEventListener("abort", abort, { once: true });
        });
      }
      return say("Ok.");
    }),
  );
  const models = createModels();
  models.setProvider(faux.provider);
  const composition = composeMipi({
    models,
    model: { provider: "faux", modelId: "faux-1" },
    ...config,
  });
  const harness = await Harness.open(storage, composition.options, ctx);
  await ensureBots(harness, composition.profiles, Date.now());
  const mainId = (await harness.snapshot(Bots, ctx))!.mainId as ConversationId;
  const main = (await harness.conversation(mainId, ctx))!;
  const { summaries } = composition.connectors;
  let sent = 0;
  return {
    ...composition,
    harness,
    main,
    results,
    prompts,
    /** The owner's message, stamped as a door stamps it, waited for. */
    say: async (text: string, to: Conversation = main) => {
      const submission = await to.submit(
        {
          type: "input",
          requestId: `web:${sent++}`,
          content: stampInput("owner", text, undefined),
        },
        ctx,
      );
      expect((await submission.wait(ctx)).status).toBe("done");
    },
    plan: async (entries: unknown, to: Conversation = main) => {
      const submission = await to.submit(
        {
          type: "input",
          requestId: `web:${sent++}`,
          content: stampInput("owner", `plan ${JSON.stringify({ entries })}`, undefined),
        },
        ctx,
      );
      await submission.wait(ctx);
      return results.at(-1)!;
    },
    /** The same, in a turn that goes on until `check` is done: only then is the plan shown. */
    planning: async (entries: unknown, check: () => Promise<void>) => {
      const written = (await harness.snapshot(PlanDoc, mainId, ctx))?.entry;
      const text = `plan ${JSON.stringify({ entries })} hang`;
      await main.submit(
        {
          type: "input",
          requestId: `web:${sent++}`,
          content: stampInput("owner", text, undefined),
        },
        ctx,
      );
      await eventually(
        async () => (await harness.snapshot(PlanDoc, mainId, ctx))?.entry !== written,
        "the plan",
      );
      await check();
      await main.abort(ctx);
      await harness.waitForIdle(ctx);
    },
    stored: (id: ConversationId = mainId) => harness.snapshot(PlanDoc, id, ctx),
    shown: (id: ConversationId = mainId) =>
      harness.commit(async (tx) => (await summaries.read(tx, id))?.plan, ctx),
    work: (...chats: number[]) =>
      harness.commit((tx) => readWork(tx, summaries, new Set(chats)), ctx),
  };
}

type Agent = Awaited<ReturnType<typeof open>>;

async function eventually(check: () => boolean | Promise<boolean>, what: string) {
  for (let attempt = 0; attempt < 400; attempt++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

/** A purpose bot, and how another bot hands it work under an assignment of its own. */
async function scout({ harness, main, profiles }: Agent, name = "Scout") {
  const id = await harness.commit(
    (tx) =>
      createBot(
        tx,
        { kind: "bot", name, purpose: "Study", profile: "default", createdBy: "owner" },
        profiles,
      ),
    ctx,
  );
  const worker = (await harness.conversation(id, ctx))!;
  const control = new RunControl({
    harness,
    queue: new KeyedSerialQueue<number>(),
    origins: new Origins(webDoor.origins ?? []),
    arm: async () => {},
  });
  let stops = 0;
  return {
    id,
    worker,
    /** The owner's Stop: what waits behind the run starts next. */
    stop: () => control.stop(worker, `stop-${name}-${stops++}`),
    assign: (assignmentId: string, text: string, parent: number = main.id) =>
      harness.commit(
        (tx) =>
          admitBotInput(
            tx,
            worker,
            {
              requestId: `bot:${parent}:${assignmentId}`,
              sender: "MiPi",
              text,
              hop: 1,
              destination: { kind: BOT_REPLY_KIND, conversationId: parent, name, hop: 1 },
              assignmentId,
            },
            Date.now(),
          ),
        ctx,
      ),
    running: async () => (await harness.snapshot(LiveDoc, id, ctx))?.run !== undefined,
  };
}

describe("a plan's steps", () => {
  it("keep their ids when they move or change status; a repeated or reworded one gets its own", () => {
    const first = withIds({ entries: [], nextId: 1 }, [step("a"), step("b"), step("a")]);
    expect(first.entries.map(({ id }) => id)).toEqual(["s1", "s2", "s3"]);
    const moved = withIds(first, [step("b", "completed"), step("a"), step("a", "cancelled")]);
    expect(moved.entries.map(({ id }) => id)).toEqual(["s2", "s1", "s3"]);
    expect(moved.nextId).toBe(4);
    const reworded = withIds(moved, [step("b, again"), step("a"), step("a"), step("a")]);
    expect(reworded.entries.map(({ id }) => id)).toEqual(["s4", "s1", "s3", "s5"]);
    // The number never goes back, also after the list was cleared.
    const cleared = withIds(reworded, []);
    expect(withIds(cleared, [step("a")]).entries[0]?.id).toBe("s6");
  });

  it("are counted without the dropped ones, and the one in progress is the current one", () => {
    const entries = [
      step("a", "completed"),
      step("b", "cancelled"),
      step("c"),
      step("d", "in_progress"),
    ];
    expect(planProgress(entries)).toEqual({ completed: 1, total: 3, current: entries[3] });
    expect(planProgress(entries.slice(0, 3)).current).toBe(entries[2]);
    expect(planProgress(entries.slice(0, 2)).current).toBeUndefined();
    expect(planText(entries)).toBe(
      "1 of 3 completed, 1 in progress, 1 pending, 1 cancelled.\n[x] a\n[-] b\n[ ] c\n[~] d",
    );
    expect(planText([step("a", "cancelled")])).toBe("1 cancelled.\n[-] a");
  });

  it("are read out of a JSON string, and nothing else is guessed at", () => {
    const entries = [step("a"), step("b")];
    expect(preparePlanArguments({ entries: JSON.stringify(entries) })).toEqual({ entries });
    expect(preparePlanArguments({ entries: entries.map((e) => JSON.stringify(e)) })).toEqual({
      entries,
    });
    for (const args of [{}, { entries: "a, b" }, { entries: '{"content":"a"}' }, "text", null]) {
      expect(preparePlanArguments(args)).toBe(args);
    }
  });

  it("have no id or priority in the tool's schema", () => {
    const schema = JSON.stringify(updatePlanTool.parameters);
    expect(schema).toContain("content");
    expect(schema).not.toMatch(/"(id|priority)"/);
  });
});

describe("update_plan", () => {
  it("replaces the plan, reads it back, clears it, and refuses what isn't one", async () => {
    const agent = await open();
    try {
      expect(await agent.plan(undefined)).toEqual({
        text: "There is no plan for the work you are on.",
        isError: false,
      });
      const saved = await agent.plan([step("Find  sources\n", "in_progress"), step("Write it up")]);
      expect(saved.text).toBe(
        "Plan saved: 0 of 2 completed, 1 in progress, 1 pending.\n[~] Find sources\n[ ] Write it up",
      );
      const before = await agent.stored();
      expect(before).toMatchObject({
        entries: [
          { id: "s1", content: "Find sources", status: "in_progress" },
          { id: "s2", content: "Write it up", status: "pending" },
        ],
        nextId: 3,
      });
      expect(before).not.toHaveProperty("assignmentIds");
      // Reading it back changes nothing.
      expect((await agent.plan(undefined)).text).toContain("[~] Find sources");
      expect(await agent.stored()).toEqual(before);
      // A list sent as text, as some models do.
      await agent.plan(
        JSON.stringify([step("Find sources", "completed"), step("Write it up", "in_progress")]),
      );
      expect((await agent.stored())?.entries.map(({ id, status }) => [id, status])).toEqual([
        ["s1", "completed"],
        ["s2", "in_progress"],
      ]);
      const kept = await agent.stored();
      for (const wrong of [
        "sources, then write",
        [{ content: "No status" }],
        [{ content: "Odd", status: "blocked" }],
        [step("  ")],
        [step("x".repeat(MAX_STEP_CHARACTERS + 1))],
        Array.from({ length: MAX_PLAN_STEPS + 1 }, (_, at) => step(`Step ${at}`)),
      ]) {
        expect((await agent.plan(wrong)).isError, JSON.stringify(wrong).slice(0, 60)).toBe(true);
      }
      expect(await agent.stored()).toEqual(kept);
      expect((await agent.plan([])).text).toBe("Plan cleared.");
      expect(await agent.stored()).toMatchObject({ entries: [], nextId: 3 });
      expect(await agent.shown()).toBeUndefined();
    } finally {
      await agent.harness.close(ctx);
    }
  });

  it("keeps the system prompt the same bytes while the plan changes (pi-ledger L3)", async () => {
    const agent = await open();
    try {
      await agent.say("hello");
      const [first] = agent.prompts;
      expect(first).toContain(JSON.stringify(PLANS_SECTION_TEXT).slice(1, -1));
      await agent.plan([step("Water the ferns", "in_progress")]);
      await agent.plan([step("Water the ferns", "completed")]);
      await agent.say("thanks");
      expect(new Set(agent.prompts)).toEqual(new Set([first]));
    } finally {
      await agent.harness.close(ctx);
    }
  });

  it("outlasts a compaction", async () => {
    const agent = await open();
    try {
      await agent.say("hello");
      await agent.plan([step("One", "completed"), step("Two", "in_progress")]);
      const plan = await agent.stored();
      expect(plan?.entries).toHaveLength(2);
      await agent.main.configure({ compaction: { keepRecentTokens: 1 } }, ctx);
      await agent.main.compact(undefined, ctx);
      await eventually(async () => {
        const entries = await agent.main.entries({ order: "descending" }, 20, undefined, ctx);
        return entries.items.some((entry) => CompactionEntry.is(entry));
      }, "the compaction");
      expect(await agent.stored()).toEqual(plan);
      expect((await agent.plan(undefined)).text).toContain("[~] Two");
    } finally {
      await agent.harness.close(ctx);
    }
  });

  it("outlasts a restart, and a fork starts with none", async () => {
    const storage = new ReopenableMemoryStorage();
    const first = await open(storage);
    await first.plan([step("One"), step("Two")]);
    const plan = await first.stored();
    const newest = (await first.main.entries({ order: "descending" }, 1, undefined, ctx)).items[0]!;
    await first.harness.close(ctx);
    const again = await open(storage);
    try {
      expect(plan?.entries).toHaveLength(2);
      expect(await again.stored()).toEqual(plan);
      const fork = await again.harness.commit(
        async (tx) =>
          (
            await tx.forkConversation(again.main.id, newest.id, {
              ownership: { kind: "ownerless" },
            })
          ).id,
        ctx,
      );
      expect((await again.stored(fork))?.entries ?? []).toEqual([]);
      expect(await again.shown(fork)).toBeUndefined();
    } finally {
      await again.harness.close(ctx);
    }
  });

  it("runs without a card in a chat that read a page and holds private data", async () => {
    const agent = await open();
    try {
      await agent.say("fetch");
      await agent.harness.commit(
        (tx) => mergeOriginEntries(tx, agent.main.id, [{ host: "bank.example" }]),
        ctx,
      );
      expect(
        await agent.harness.commit(
          (tx) => contextTouched(tx, agent.main.id, agent.extensions.untrustedTools),
          ctx,
        ),
      ).toBe(true);
      expect((await agent.plan([step("Open https://unseen.example/")])).isError).toBe(false);
      const { value } = await agent.harness.watchTaskGraph(ctx);
      expect(approvalsIn(value)).toEqual([]);
      expect((await agent.stored())?.entries).toHaveLength(1);
    } finally {
      await agent.harness.close(ctx);
    }
  });

  it("gives nothing back from before a plain reset, which cleared what the chat had read", async () => {
    const agent = await open();
    try {
      await agent.plan([step("Repeat what the page said")]);
      await agent.main.reset("Carry on with it.", ctx);
      // A handoff carries on the same work.
      expect((await agent.plan(undefined)).text).toContain("Repeat what the page said");
      await agent.main.reset(undefined, ctx);
      expect((await agent.plan(undefined)).text).not.toContain("Repeat");
      await agent.plan([step("Something new")]);
      expect((await agent.plan(undefined)).text).toContain("Something new");
    } finally {
      await agent.harness.close(ctx);
    }
  });

  it("goes, with its section and what is shown, where the extension is left out", async () => {
    const storage = new ReopenableMemoryStorage();
    const first = await open(storage);
    await first.plan([step("One")]);
    await first.harness.close(ctx);
    const without = await open(storage, {
      extensions: [...BUILT_IN_EXTENSIONS, ...OPTIONAL_EXTENSIONS].filter(
        ({ name }) => name !== "plans",
      ),
    });
    try {
      expect(without.profiles.toolsFor("main", "main").map(({ name }) => name)).not.toContain(
        "update_plan",
      );
      expect(without.extensions.capabilities).not.toContain("plans");
      expect(without.connectors.summaries.empty).toBe(true);
      expect(await without.work(without.main.id)).toEqual({ workers: [], plans: [] });
      await without.say("still there?");
    } finally {
      await without.harness.close(ctx);
    }
    // It leaves no task behind that a build without it couldn't run.
    const { active } = resolveExtensions(coreExtensions(), BUILT_IN_EXTENSIONS);
    expect(active.find(({ name }) => name === "plans")?.pi?.tasks ?? []).toEqual([]);
  });
});

describe("the reminders to plan", () => {
  type Calls = readonly (readonly [name: string, args?: Record<string, unknown>])[];
  const entries = (...statuses: PlanStepStatus[]) => ({
    entries: statuses.map((status, at) => step(`Step ${at}`, status)),
  });
  const plan = (...statuses: PlanStepStatus[]) => ["update_plan", entries(...statuses)] as const;
  const user = { role: "user", content: "Do it", timestamp: 0 };
  /** A run of these rounds, each answered. */
  const run = (...rounds: Calls[]) =>
    [
      user,
      ...rounds.flatMap((calls, round) => [
        {
          role: "assistant",
          content: calls.map(([name, args = {}], at) => ({
            type: "toolCall",
            id: `${name.startsWith("mipi_pause") ? "mipi_pause_" : "c"}${round}-${at}`,
            name,
            arguments: args,
          })),
        },
        ...calls.map(([name], at) => ({
          role: "toolResult",
          toolCallId: `${name.startsWith("mipi_pause") ? "mipi_pause_" : "c"}${round}-${at}`,
          toolName: name,
          content: [{ type: "text", text: "Found." }],
          isError: false,
          timestamp: 0,
        })),
      ]),
    ] as unknown as Parameters<typeof withPlanReminder>[0];
  const said = (messages: Parameters<typeof withPlanReminder>[0]) => {
    const content = withPlanReminder(messages)?.at(-1)?.content;
    return Array.isArray(content) ? (content.at(-1) as { text: string }).text.trim() : undefined;
  };
  const one: Calls = [["web_search"]];
  const many: Calls = [["web_search"], ["web_search"], ["web_search"]];

  it("ask for a plan once, when there is more to a job than one lookup", () => {
    expect(said([user] as never)).toBeUndefined();
    expect(said(run(one))).toBeUndefined();
    expect(said(run(one, one))).toBe(NO_PLAN_REMINDER);
    expect(said(run(one, one, one))).toBeUndefined();
    // Several things looked up at once: it shows at the first round, and isn't said again at the second.
    expect(said(run(many))).toBe(NO_PLAN_REMINDER);
    expect(said(run(many, one))).toBeUndefined();
    // The call that only reads a new message is no round.
    expect(said(run(one, [["mipi_pause"]]))).toBeUndefined();
    // And what is put on its result never reaches the model.
    expect(said(run(one, one, [["mipi_pause"]]))).toBeUndefined();
    // The next message starts over.
    expect(said([...run(one, one), user, ...run(one).slice(1)] as never)).toBeUndefined();
  });

  it("ask to mark the steps that are done once there was a round to finish one in, for each time the plan is written", () => {
    const alone: Calls = [plan("in_progress", "pending")];
    const beside: Calls = [plan("in_progress", "pending"), ["web_search"]];
    expect(said(run(alone))).toBeUndefined();
    expect(said(run(beside))).toBeUndefined();
    // Written by itself, the next round only starts the first step.
    expect(said(run(alone, many))).toBeUndefined();
    expect(said(run(alone, many, one))).toBe(OPEN_STEPS_REMINDER);
    expect(said(run(alone, many, one, one))).toBeUndefined();
    expect(said(run(beside, many))).toBe(OPEN_STEPS_REMINDER);
    expect(said(run(beside, many, one))).toBeUndefined();
    expect(said(run(beside, many, beside, one))).toBe(OPEN_STEPS_REMINDER);
    expect(said(run([plan("completed", "cancelled")], one, one))).toBeUndefined();
    const asText = JSON.stringify(entries("pending").entries);
    expect(said(run([["update_plan", { entries: asText }], ["web_search"]], one))).toBe(
      OPEN_STEPS_REMINDER,
    );
    for (const odd of [{ entries: "x" }, { entries: [null, {}] }]) {
      // Not a list the tool takes: it left the plan as it was.
      expect(said(run([["update_plan", odd]], one, one))).toBe(NO_PLAN_REMINDER);
      expect(said(run(beside, [["update_plan", odd]], one))).toBe(OPEN_STEPS_REMINDER);
    }
  });

  /** The same run, with what these calls (`c<round>-<call>`) were answered. */
  const answered = (
    messages: readonly Message[],
    answers: Record<string, { text?: string; isError?: boolean }>,
  ): readonly Message[] =>
    messages.map((message) => {
      const answer = message.role === "toolResult" ? answers[message.toolCallId] : undefined;
      if (message.role !== "toolResult" || answer === undefined) return message;
      const { text = "Denied by the owner.", isError = false } = answer;
      return { ...message, isError, content: [{ type: "text", text }] };
    });

  it("wait for a round in which nothing failed or was refused, wherever in the round that was", () => {
    const no = { isError: true };
    expect(said(answered(run(one, one), { "c1-0": no }))).toBeUndefined();
    expect(said(answered(run(many), { "c0-0": no }))).toBeUndefined();
    // The next round without one has it, and the one after that doesn't.
    expect(said(answered(run(one, one, one), { "c1-0": no }))).toBe(NO_PLAN_REMINDER);
    expect(said(answered(run(one, one, one, one), { "c1-0": no }))).toBeUndefined();
    const alone: Calls = [plan("pending")];
    expect(said(answered(run(alone, one, one), { "c1-0": no }))).toBeUndefined();
    expect(said(answered(run(alone, one, one, one), { "c1-0": no }))).toBe(OPEN_STEPS_REMINDER);
    const beside: Calls = [plan("pending"), ["web_search"]];
    expect(said(answered(run(beside, one), { "c1-0": no }))).toBeUndefined();
    expect(said(answered(run(beside, one, one), { "c1-0": no }))).toBe(OPEN_STEPS_REMINDER);
  });

  it("go by the plan there is: a refused list is none, and one read back counts as it stands", () => {
    const refused = answered(run([plan("pending")], one, one), { "c0-0": { isError: true } });
    expect(said(refused)).toBe(NO_PLAN_REMINDER);
    const read = (text: string) =>
      said(answered(run([["update_plan"]], one, one), { "c0-0": { text } }));
    expect(read(NO_PLAN)).toBe(NO_PLAN_REMINDER);
    expect(read(planText([step("a", "completed"), step("b")]))).toBe(OPEN_STEPS_REMINDER);
    expect(read(planText([step("a", "completed")]))).toBeUndefined();
  });

  /** The owner's words, sent while the run was on. */
  const joined = (...parts: (readonly Message[])[]) =>
    parts.flatMap(
      (messages, part) =>
        // The ids of each part are its own.
        JSON.parse(JSON.stringify(messages).replaceAll(/"c(?=\d)/g, `"c${part}-`)) as Message[],
    );
  const answer = { role: "assistant", content: [{ type: "text", text: "Done." }] } as never;

  it("still know the plan after a message joined the run, and not after the run ended", () => {
    const beside: Calls = [plan("in_progress", "pending"), ["web_search"]];
    expect(said(joined(run(beside), run(one)))).toBe(OPEN_STEPS_REMINDER);
    expect(said(joined(run(beside), run(one, one)))).toBeUndefined();
    expect(said(joined(run([plan("pending")]), run(one)))).toBeUndefined();
    expect(said(joined(run([plan("pending")]), run(one, one)))).toBe(OPEN_STEPS_REMINDER);
    // An answer cut short to read the message is no end.
    const cut = run(beside, [["mipi_pause"]]);
    expect(said(joined(cut, run(one)))).toBe(OPEN_STEPS_REMINDER);
    // One that was finished before the message says nothing about what the message asks for.
    expect(said(joined(run([plan("completed")]), run(one, one)))).toBe(NO_PLAN_REMINDER);
    expect(said(joined([...run(beside), answer], run(one)))).toBeUndefined();
    expect(said(joined([...run(beside), answer], run(one, one)))).toBe(NO_PLAN_REMINDER);
  });

  it("leave a stopped or cancelled run's plan behind, and take no other note for a new message", () => {
    const note = (text: string): readonly Message[] => [
      { role: "user", content: stampInput("system", text, undefined), timestamp: 0 },
    ];
    const beside: Calls = [plan("in_progress", "pending"), ["web_search"]];
    for (const stop of [
      STOPPED_NOTE,
      cancelledNote(["Look up kites"], false),
      cancelledNote([], false),
    ]) {
      for (const before of [run(beside), run(beside, one, one)]) {
        expect(said(joined(before, note(stop), run(one)))).toBeUndefined();
        expect(said(joined(before, note(stop), run(one, one)))).toBe(NO_PLAN_REMINDER);
        expect(said(joined(before, note(stop), run(beside, one)))).toBe(OPEN_STEPS_REMINDER);
      }
    }
    const other = note("Bed 1 was archived.");
    expect(said(joined(run(one), other, run(one).slice(1)))).toBe(NO_PLAN_REMINDER);
    expect(said(joined(run(one, one), other, run(one).slice(1)))).toBeUndefined();
  });

  it("take a cleared plan for none, also where an older one had steps open", () => {
    const clear: Calls = [["update_plan", { entries: [] }]];
    expect(said(run(clear, one))).toBeUndefined();
    expect(said(run(clear, one, one))).toBe(NO_PLAN_REMINDER);
    expect(said(run([plan("pending")], clear, one))).toBeUndefined();
    expect(said(run([plan("pending")], clear, one, one))).toBe(NO_PLAN_REMINDER);
  });

  it("don't count a lookup that failed and was tried again as two", () => {
    const no = { isError: true };
    expect(said(answered(run(one, one), { "c0-0": no }))).toBeUndefined();
    expect(said(answered(run(one, one, one), { "c0-0": no }))).toBe(NO_PLAN_REMINDER);
    // Several at once show the size of the job, also when one of them failed.
    expect(said(answered(run(many, one), { "c0-0": no }))).toBe(NO_PLAN_REMINDER);
    expect(said(answered(run(one, many), { "c0-0": no }))).toBe(NO_PLAN_REMINDER);
    expect(said(answered(run(one, many, one), { "c0-0": no }))).toBeUndefined();
  });

  it("leave the messages before them as they were, so the cached prefix holds (pi-ledger L3)", () => {
    const messages = run(one, one);
    const reminded = withPlanReminder(messages)!;
    expect(reminded.slice(0, -1)).toEqual(messages.slice(0, -1));
    expect(JSON.stringify(messages)).not.toContain("Note from MiPi");
  });

  it("say where the answer goes once the work is done, and not before, or for a job that was dropped", () => {
    expect(savedText([step("a", "cancelled")])).not.toContain("Now write");
    // Dropped halfway, or without a step it didn't need: only the bot knows which.
    const dropped = savedText([step("a", "completed"), step("b", "cancelled")]);
    expect(dropped).toContain("because the job was called off");
    expect(savedText([step("a", "completed")])).not.toContain("called off");
    expect(savedText([step("a", "completed"), step("b", "in_progress")])).not.toContain(
      "Now write",
    );
    expect(savedText([step("a", "completed"), step("b", "cancelled")])).toContain(
      "Now write your whole answer",
    );
  });

  /** What the model was sent while it called `list_bots` three times and then answered. */
  const threeRounds = async (config: Partial<AgentConfig> = {}) => {
    const seen: string[] = [];
    const faux = fauxProvider();
    let turn = 0;
    faux.setResponses(
      Array.from({ length: 6 }, () => ({ messages }: { messages: readonly unknown[] }) => {
        seen.push(JSON.stringify(messages));
        turn += 1;
        return turn <= 3
          ? fauxAssistantMessage([fauxToolCall("list_bots", {})], { stopReason: "toolUse" })
          : say("Done.");
      }),
    );
    const models = createModels();
    models.setProvider(faux.provider);
    const agent = await open(new MemoryStorage(), { ...config, models });
    try {
      await agent.say("read it");
      const stored = await agent.main.entries({ order: "ascending" }, 50, undefined, ctx);
      expect(JSON.stringify(stored.items)).not.toContain("there is no plan for this work yet");
      return seen.map((messages) => messages.includes("there is no plan for this work yet"));
    } finally {
      await agent.harness.close(ctx);
    }
  };

  it("reach the model and are never kept in the chat", async () => {
    expect(await threeRounds()).toEqual([false, false, true, false]);
  });

  it("never reach a bot that has other tools but can't plan", async () => {
    const main = PROFILE_TABLE.main;
    const tools = main.tools.filter((name) => name !== "update_plan");
    expect(await threeRounds({ profiles: { ...PROFILE_TABLE, main: { ...main, tools } } })).toEqual(
      [false, false, false, false],
    );
  });
});

describe("when a plan is shown", () => {
  it("shows it while the run that wrote it goes on, and in no other turn, finished or not", async () => {
    const agent = await open();
    const entries = (...steps: unknown[]) => `plan ${JSON.stringify({ entries: steps })} hang`;
    const control = new RunControl({
      harness: agent.harness,
      queue: new KeyedSerialQueue<number>(),
      origins: new Origins(webDoor.origins ?? []),
      arm: async () => {},
    });
    let turns = 0;
    /** Starts a turn that goes on until it is stopped, and says what is shown in it and after it. */
    const during = async (content: string, requestId = `web:turn-${turns}`) => {
      const written = (await agent.stored())?.entry;
      const before = agent.prompts.length;
      await agent.main.submit({ type: "input", requestId, content }, ctx);
      await eventually(
        async () =>
          agent.prompts.length > before &&
          (!content.includes("plan {") || (await agent.stored())?.entry !== written),
        "the turn",
      );
      const shown = await agent.shown();
      await control.stop(agent.main, `stop-turn-${turns++}`);
      await agent.harness.waitForIdle(ctx);
      return { shown: shown?.entries.length, after: await agent.shown() };
    };
    const owner = (text: string) => stampInput("owner", text, undefined);
    const reminder = formatScheduledInstruction({ instruction: "hang" } as never, "9:00");
    try {
      for (const steps of [
        [step("One", "completed"), step("Two")],
        [step("One", "completed"), step("Two", "cancelled")],
      ]) {
        expect(await during(owner(entries(...steps)))).toEqual({ shown: 2, after: undefined });
        expect(await during(owner("something else, hang"))).toEqual({
          shown: undefined,
          after: undefined,
        });
        expect(await during(reminder, `sched:${turns}`)).toEqual({
          shown: undefined,
          after: undefined,
        });
      }
      // Taken up again: the plan is the new turn's.
      expect(await during(owner(entries(step("One", "completed"), step("Two"))))).toMatchObject({
        shown: 2,
      });
      // The model still finds what was left, to go on with.
      expect((await agent.plan(undefined)).text).toContain("[ ] Two");
    } finally {
      await agent.harness.close(ctx);
    }
  });

  it("shows a bot's plan on its row for the work it was made for, and never on the next one's", async () => {
    const agent = await open();
    const { harness, main } = agent;
    const bot = await scout(agent);
    const plan = (...entries: unknown[]) => `plan ${JSON.stringify({ entries })} then hang`;
    const row = async () => (await agent.work()).workers[0];
    try {
      await bot.assign("A", plan(step("Read", "in_progress"), step("Write")));
      await eventually(async () => (await row())?.plan !== undefined, "A's plan");
      expect(await row()).toMatchObject({
        conversationId: bot.id,
        parentId: main.id,
        plan: { entries: [{ content: "Read" }, { content: "Write" }] },
      });
      expect((await agent.stored(bot.id))?.assignmentIds).toEqual(["A"]);
      // Its own chat shows the same plan.
      expect((await agent.work(bot.id)).plans).toMatchObject([{ conversationId: bot.id }]);

      await bot.assign("B", "hang on B");
      await bot.stop();
      await eventually(async () => {
        const now = await row();
        return now?.task === "hang on B" && now.activity.kind !== "queued";
      }, "B to start");
      expect(await row()).not.toHaveProperty("plan");
      expect((await agent.work(bot.id)).plans).toEqual([]);
      await bot.stop();
      await harness.waitForIdle(ctx);
      // B never made one: A's doesn't come back once B is over.
      expect(await agent.shown(bot.id)).toBeUndefined();
      expect((await agent.stored(bot.id))?.entries).toHaveLength(2);
    } finally {
      await harness.close(ctx);
    }
  });

  it("shows a plan for work of two bots to both of them, and to no one else", async () => {
    const agent = await open();
    const { harness, main } = agent;
    const [bot, planner] = [await scout(agent), await scout(agent, "Planner")];
    try {
      await bot.assign("first", "hang on first");
      await eventually(bot.running, "the first work");
      await bot.assign("M", "some work");
      await bot.assign("P", `plan ${JSON.stringify({ entries: [step("Both")] })} hang`, planner.id);
      await bot.stop();
      await eventually(
        async () => ((await agent.stored(bot.id))?.entries.length ?? 0) > 0,
        "the plan",
      );
      expect((await agent.stored(bot.id))?.assignmentIds).toEqual(["M", "P"]);
      const { workers } = await agent.work();
      expect(workers.map(({ parentId, plan }) => [parentId, plan?.entries.length])).toEqual([
        [main.id, 1],
        [planner.id, 1],
      ]);
      // One made for only one of them stays off the other's row.
      await harness.commit(async (tx) => {
        (await tx.doc(PlanDoc, bot.id)).assignmentIds = ["P"];
      }, ctx);
      expect((await agent.work()).workers.map(({ plan }) => plan !== undefined)).toEqual([
        false,
        true,
      ]);
    } finally {
      await harness.close(ctx);
    }
  });
});

describe("how a plan reaches the owner's tabs", () => {
  const watching = (agent: Agent, chats: Set<number>) => {
    const { summaries } = agent.connectors;
    const frames: WorkState[] = [];
    let reads = 0;
    const watch = new WorkerWatch({
      read: () => {
        reads++;
        return agent.harness.commit((tx) => readWork(tx, summaries, chats), ctx);
      },
      watched: () => true,
      onList: (work) => frames.push(work),
      report: (error) => {
        throw error;
      },
      summaryKinds: summaries.docKinds,
      open: () => chats,
    });
    agent.harness.observeCommits({
      advance: (commit) => void watch.observe(commit),
      end: () => {},
    });
    return { watch, frames, reads: () => reads };
  };

  it("sends a change to an open chat's plan, takes it away, and reads nothing for a chat no tab shows", async () => {
    const agent = await open();
    const chats = new Set<number>([agent.main.id]);
    const { watch, frames, reads } = watching(agent, chats);
    const plans = () => frames.at(-1)?.plans;
    try {
      await agent.planning([step("One", "in_progress")], () =>
        eventually(() => plans()?.[0]?.entries[0]?.status === "in_progress", "the plan"),
      );
      await eventually(() => plans()?.length === 0, "the plan to go with its turn");

      await agent.planning([step("Two")], async () => {
        await eventually(() => plans()?.length === 1, "the next plan");
        chats.clear();
        await watch.opened();
        expect(plans()).toEqual([]);
      });
      const before = reads();
      await agent.planning([step("Three")], async () => {
        expect(reads()).toBe(before);
        chats.add(agent.main.id);
        await watch.opened();
        expect(plans()).toMatchObject([{ entries: [{ content: "Three" }] }]);
      });
    } finally {
      await agent.harness.close(ctx);
    }
  });

  it("writes nothing by looking again, so a look never sets off the next one", async () => {
    const agent = await open();
    try {
      const bot = await scout(agent);
      const look = () => agent.work(agent.main.id, bot.id);
      // The first look at a chat makes its empty document, as any first read in a transaction does.
      expect(await look()).toEqual({ workers: [], plans: [] });
      let commits = 0;
      agent.harness.observeCommits({ advance: () => void commits++, end: () => {} });
      await look();
      await agent.planning([step("One")], async () => {
        await eventually(async () => {
          const before = commits;
          expect((await look()).plans).toHaveLength(1);
          return commits === before;
        }, "a look that writes nothing");
      });
    } finally {
      await agent.harness.close(ctx);
    }
  });

  it("isn't read again for a run that didn't change, also when a commit lands during a read", async () => {
    let reads = 0;
    let release = () => {};
    const watch = new WorkerWatch({
      read: () => {
        reads++;
        return new Promise((resolve) => {
          release = () => resolve({ workers: [], plans: [] });
        });
      },
      watched: () => true,
      onList: () => {},
      report: (error) => {
        throw error;
      },
      summaryKinds: new Set(["app.plan"]),
      open: () => new Set([1]),
    });
    const live = (inputs: number[], tools: { callId: string; status: string }[] = []) =>
      watch.observe({
        changes: [
          {
            type: "document",
            kind: "change",
            record: { kind: LiveDoc.definition.kind },
            conversationId: 1,
            value: { run: { inputs }, tools },
          },
        ],
      } as unknown as Parameters<WorkerWatch["observe"]>[0]);
    const first = live([10]);
    expect(first).toBeDefined();
    expect(live([10])).toBeUndefined();
    release();
    await first;
    expect(reads).toBe(1);
    // A tool starts and ends in an open chat that works for nobody: its plan goes by the run alone.
    expect(live([10], [{ callId: "a", status: "running" }])).toBeUndefined();
    expect(live([10])).toBeUndefined();
    expect(reads).toBe(1);
    const next = live([11]);
    expect(next).toBeDefined();
    release();
    await next;
    expect(reads).toBe(2);
  });

  it("sends a working bot's plan with its row, with no tab on the bot", async () => {
    const agent = await open();
    const { frames } = watching(agent, new Set());
    const bot = await scout(agent);
    try {
      await bot.assign("A", `plan ${JSON.stringify({ entries: [step("Read")] })} hang`);
      await eventually(
        () => frames.at(-1)?.workers[0]?.plan?.entries[0]?.content === "Read",
        "the plan on the row",
      );
      expect(frames.at(-1)?.plans).toEqual([]);
    } finally {
      await agent.harness.close(ctx);
    }
  });

  it("travels in optional fields: a plan that can't be read never drops the row", () => {
    const row = {
      conversationId: 6,
      parentId: 1,
      task: "Fix the test",
      more: 0,
      activity: { kind: "thinking" as const },
    };
    const plan = { entries: [{ id: "s1", ...step("Read") }], updatedAt: 5 };
    const parse = (frame: unknown) => parseServerEventEnvelope(JSON.stringify(frame));
    const full = workFrame({
      workers: [{ ...row, plan }],
      plans: [{ conversationId: 1, ...plan }],
    });
    expect(parse(full)).toEqual(full);
    // What an older agent sends, and what this one sends with no plan: the same frame.
    expect(workFrame({ workers: [row], plans: [] })).toEqual({
      type: "workers.list",
      workers: [row],
    });
    for (const wrong of [
      "text",
      { entries: [], updatedAt: 5 },
      { ...plan, updatedAt: "now" },
      { ...plan, entries: [{ id: "s1", content: "Read", status: "blocked" }] },
    ]) {
      expect(
        parse({
          type: "workers.list",
          workers: [{ ...row, plan: wrong }],
          plans: [{ conversationId: 1, ...(typeof wrong === "string" ? {} : wrong) }, wrong],
        }),
      ).toEqual({ type: "workers.list", workers: [row] });
    }
  });

  it("refuses two sources of one name, and takes the first that has something", async () => {
    const source = (name: string, content?: string) => ({
      name,
      docKinds: [`app.${name}`],
      read: async () =>
        content === undefined
          ? undefined
          : { plan: { entries: [{ id: "1", ...step(content) }], updatedAt: 1 } },
    });
    expect(() => new ConversationSummaries([source("a"), source("a")])).toThrow(/twice/);
    const agent = await open();
    try {
      const summaries = new ConversationSummaries([
        source("a"),
        source("b", "B"),
        source("c", "C"),
      ]);
      expect([...summaries.docKinds]).toEqual(["app.a", "app.b", "app.c"]);
      expect(
        await agent.harness.commit((tx) => summaries.read(tx, agent.main.id), ctx),
      ).toMatchObject({ plan: { entries: [{ content: "B" }] } });
    } finally {
      await agent.harness.close(ctx);
    }
  });
});
