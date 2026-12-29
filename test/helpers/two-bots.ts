/**
 * MiPi and its purpose bot cloudy on a real harness, with answer settlement, the Vault, Plugs (a fake MCP server) and a
 * scripted model (MIPI-246). Each bot has a plug of its own, and both chats hold private data.
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { type ConversationId, Harness, LiveDoc, MemoryStorage } from "@earendil-works/pi-durable";
import { expect } from "vitest";
import { AnswerSettlement } from "../../src/agent/answers.ts";
import { ApprovalSummaryDoc, approvalsIn, resolveApproval } from "../../src/agent/approvals.ts";
import { BotReplies } from "../../src/agent/bot-messages.ts";
import { createBot, ensureBots } from "../../src/agent/bots.ts";
import { composeMipi } from "../../src/agent/composition.ts";
import { Bots } from "../../src/agent/conversations.ts";
import { mergeOriginEntries } from "../../src/agent/egress-lock.ts";
import { Proactive } from "../../src/agent/proactive.ts";
import { Vault } from "../../src/agent/vault.ts";
import { TelegramChannel } from "../../src/doors/telegram/state.ts";
import { TelegramOutbox } from "../../src/doors/telegram/outbox.ts";
import { BUILT_IN_EXTENSIONS } from "../../src/extensions/builtins.ts";
import { plugsExtension } from "../../src/extensions/optional/plugs/index.ts";
import { PlugsDoc, PlugTools } from "../../src/extensions/optional/plugs/state.ts";

export const CHAT = 5150;
type Args = Parameters<typeof fauxToolCall>[1];
export type Call = readonly [name: string, args?: Args];
/** What a bot does with a message that contains the key: tool calls round by round, then its answer. */
export type Script = Record<string, readonly (readonly Call[] | string)[]>;

/** Keeps its tables when a harness closes, so another opens on them. */
class ReopenableMemoryStorage extends MemoryStorage {
  override async close() {}
}

export const change = (plug: string, id = "1"): Call => [
  "plug_call",
  { plug, tool: "workitem", arguments: { action: "update", id } },
];
export const hand = (text: string, more: Record<string, string> = {}): Call => [
  "message_bot",
  { name: "cloudy", text, ...more },
];
export const PAGE: Call = ["web_fetch", { url: "file:///test.txt", question: "What?" }];

const textOf = (message: Message) =>
  typeof message.content === "string" ? message.content : JSON.stringify(message.content);

async function open(sql: SqlStorage, script: Script) {
  /** What reached a service: `<plug> <arguments>`. */
  const changed: string[] = [];
  /** What a test does just before a bot gives an answer of the script. */
  const hooks: { onAnswer?: (text: string) => Promise<void> } = {};
  const fetched: string[] = [];
  const vault = new Vault(sql, {
    fetch: async (request) => {
      const { hostname } = new URL(request.url);
      if (!hostname.endsWith(".plug.example")) {
        fetched.push(request.url);
        return new Response("ok");
      }
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const body = await request.json<{
        id?: number;
        method: string;
        params?: { arguments?: unknown };
      }>();
      const reply = (result: unknown) =>
        Response.json({ jsonrpc: "2.0", id: body.id ?? null, result });
      if (body.method === "initialize")
        return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} } });
      if (body.method !== "tools/call") return new Response(null, { status: 202 });
      changed.push(`${hostname.split(".")[0]} ${JSON.stringify(body.params?.arguments)}`);
      return reply({ content: [{ type: "text", text: "done" }] });
    },
  });
  await vault.open({ current: env.MIPI_VAULT_KEY, previous: undefined });

  const faux = fauxProvider();
  const answer = async ({ messages }: { messages: Message[] }) => {
    // The newest message the script knows; a steer without a script of its own leaves the work as it was.
    const at = messages.findLastIndex(
      (message) =>
        message.role === "user" && Object.keys(script).some((key) => textOf(message).includes(key)),
    );
    if (at < 0) return fauxAssistantMessage([fauxText("Ok.")]);
    const key = Object.keys(script).find((known) => textOf(messages[at]!).includes(known))!;
    const rounds = messages.slice(at).filter(({ role }) => role === "assistant").length;
    const step = script[key]![rounds] ?? "Done.";
    if (step === "FAIL") throw new Error("The model broke");
    if (typeof step === "string") await hooks.onAnswer?.(step);
    return typeof step === "string"
      ? fauxAssistantMessage([fauxText(step)])
      : fauxAssistantMessage(
          step.map(([name, args]) => fauxToolCall(name, args ?? {})),
          { stopReason: "toolUse" },
        );
  };
  faux.setResponses(Array.from({ length: 300 }, () => answer));
  const models = createModels();
  models.setProvider(faux.provider);
  const composition = composeMipi({
    vault: () => vault,
    models,
    model: { provider: "faux", modelId: "faux-1" },
    extensions: [...BUILT_IN_EXTENSIONS, plugsExtension],
  });
  const { connectors, profiles, extensions } = composition;
  const storage = new ReopenableMemoryStorage();
  const start = async () => {
    const harness = await Harness.open(storage, { ...composition.options, onWake: () => {} }, ctx);
    const answers = new AnswerSettlement({
      harness,
      connectors,
      untrustedTools: extensions.untrustedTools,
      onWakeChange: () => {},
      report: (message, error) => {
        throw new Error(message, { cause: error });
      },
    });
    // As the Durable Object wires it (`WakeSources.observe`).
    harness.observeCommits({
      advance: (publication) => {
        if (answers.observes(publication)) answers.refresh();
      },
      end() {},
    });
    return { harness, answers };
  };
  let live = await start();
  await ensureBots(live.harness, profiles, Date.now());
  const mipi = (await live.harness.snapshot(Bots, ctx))!.mainId as ConversationId;
  const cloudy = await live.harness.commit(
    (tx) =>
      createBot(
        tx,
        {
          kind: "bot",
          name: "cloudy",
          purpose: "Cloudflare",
          profile: "default",
          createdBy: "owner",
        },
        profiles,
      ),
    ctx,
  );
  await live.harness.commit(async (tx) => {
    for (const id of [mipi, cloudy])
      await mergeOriginEntries(tx, id, [{ host: "mail.example" }, { host: "computer:1" }]);
  }, ctx);

  const addPlug = async (
    name: string,
    bot: ConversationId,
    permission: "allow" | "ask" | "block" = "allow",
  ) => {
    const host = `${name.toLowerCase()}.plug.example`;
    const saved = await vault.saveBotSecret({
      name: `${name} key`,
      category: "token",
      value: `${name}-key-0123456789abcdef`,
      policy: {
        botAccess: "auto",
        bots: [bot],
        hosts: [host],
        methods: ["POST"],
        paths: ["/mcp"],
        inject: { header: "X-Api-Key", template: "{}" },
      },
    });
    if (!saved.ok) throw new Error(saved.reason);
    const id = `plg_${name.toLowerCase().padEnd(16, "0")}`;
    await live.harness.commit(async (tx) => {
      const doc = await tx.doc(PlugsDoc);
      doc.plugs.push({
        id,
        name,
        url: `https://${host}/mcp`,
        permission: permission === "block" ? "allow" : permission,
        toolPermissions: permission === "block" ? { workitem: "block" } : {},
        createdAt: 0,
        updatedAt: 0,
        auth: { kind: "secret", secretId: saved.id },
        bots: [bot],
      });
      const tools = await tx.doc(PlugTools, id, null);
      tools.tools = [
        {
          name: "workitem",
          description: "Work items",
          inputSchema: JSON.stringify({
            type: "object",
            properties: { action: { type: "string" }, id: { type: "string" } },
          }),
        },
      ];
      tools.fetchedAt = 1;
    }, ctx);
  };
  await addPlug("Cloudflare", cloudy);
  await addPlug("Plane", mipi);

  let sequence = 0;
  const chat = async (id: ConversationId) => (await live.harness.conversation(id, ctx))!;
  /** Everything handed over is done and every answer has come back, or something waits on the owner. */
  const settle = async () => {
    for (let round = 0; round < 80; round++) {
      if ((await cards()).refs.length > 0) return live.answers.reconcile();
      const { harness, answers } = live;
      // A card can come up while the rest works, and keeps the harness from going idle.
      await Promise.race([
        harness.waitForIdle(ctx).catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 50)),
      ]);
      await answers.reconcile();
      const pending = (await harness.snapshot(Proactive, ctx))?.pending ?? [];
      const replies = (await harness.snapshot(BotReplies, ctx))?.pending ?? [];
      if (pending.length + replies.length > 0 || (await cards()).refs.length > 0) continue;
      const runs = await Promise.all(
        [mipi, cloudy].map((id) => harness.snapshot(LiveDoc, id, ctx)),
      );
      if (runs.every((doc) => doc?.run === undefined)) return;
    }
    throw new Error("The bots never finished");
  };
  const cards = async () => {
    const observation = await live.harness.observeTaskGraph({ advance() {}, end() {} }, ctx);
    observation.detach();
    return { graph: observation.value, refs: approvalsIn(observation.value) };
  };
  return {
    composition,
    script,
    vault,
    changed,
    hooks,
    fetched,
    mipi,
    cloudy,
    addPlug,
    chat,
    cards,
    get harness() {
      return live.harness;
    },
    settle,
    /** Sends a message and waits for all it leads to. `door`: `web`, `tg`, `sched`, `relay`. */
    async say(text: string, door = "web", to: ConversationId = mipi) {
      const requestId = `${door}:${++sequence}`;
      const conversation = await chat(to);
      const said = await live.harness.commit(async (tx) => {
        const id = await conversation.admit(tx, { type: "input", requestId, content: text });
        if (door !== "tg") return id;
        (await tx.doc(TelegramChannel)).inputs.push({
          chatId: CHAT,
          conversationId: to,
          submissionId: id,
          updateId: sequence,
        });
        return id;
      }, ctx);
      // The other bot may be waiting on a card already: this turn is seen through first.
      let done = false;
      void (await live.harness.submission(said, ctx))!.wait(ctx).then(() => (done = true));
      await expect
        .poll(
          async () =>
            done || (await cards()).refs.some(({ conversationId }) => conversationId === to),
          { timeout: 10_000 },
        )
        .toBe(true);
      await settle();
    },
    /** Waits for the one card and says why it asks and in which chat. */
    async card() {
      await expect.poll(async () => (await cards()).refs.length).toBe(1);
      const [ref] = (await cards()).refs;
      const reason = (await live.harness.snapshot(ApprovalSummaryDoc, ref!.taskId, ctx))
        ?.reasonCode;
      return { ref: ref!, reason, in: ref!.conversationId };
    },
    async decide(decision: "approve" | "deny") {
      const { graph, refs } = await cards();
      await resolveApproval(
        live.harness,
        graph,
        refs[0]!.id,
        { decision, decidedBy: "web:owner" },
        Date.now(),
        ctx,
      );
      await settle();
    },
    /** Every tool result in a chat, oldest first. */
    async results(id: ConversationId) {
      const { items } = await (await chat(id)).entries({ order: "ascending" }, 400, undefined, ctx);
      return items.flatMap((entry) =>
        (entry.model ?? []).flatMap((message) =>
          message.role === "toolResult"
            ? [{ tool: message.toolName, text: textOf(message), isError: message.isError }]
            : [],
        ),
      );
    },
    /** What the model said in a chat, oldest first. */
    async said(id: ConversationId) {
      const { items } = await (await chat(id)).entries({ order: "ascending" }, 400, undefined, ctx);
      return items.flatMap((entry) =>
        (entry.model ?? []).flatMap((message) =>
          message.role === "assistant"
            ? message.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
            : [],
        ),
      );
    },
    async telegram() {
      return ((await live.harness.snapshot(TelegramOutbox, ctx))?.replies ?? []).map(
        ({ id, chatId, chunks }) => ({
          id,
          chatId,
          text: chunks.map((chunk) => chunk.text).join(""),
        }),
      );
    },
    /** Stops judging answers until the next `restart`, as an object that goes down before it could. */
    stopSettling() {
      live.answers.close();
    },
    /** Closes the harness and opens another on the same data, as a restart does. */
    async restart() {
      live.answers.close();
      await live.harness.close(ctx);
      live = await start();
      await live.harness.resume();
      await live.answers.start();
    },
    async close() {
      live.answers.close();
      await live.harness.close(ctx);
    },
  };
}

export type TwoBots = Awaited<ReturnType<typeof open>>;
let opened = 0;

export const twoBots = (script: Script, test: (agent: TwoBots) => Promise<void>) =>
  runInDurableObject(
    env.AGENT.getByName(`two-bots-${++opened}-${Date.now()}`),
    async (_instance, state) => {
      await state.blockConcurrencyWhile(async () => {});
      const agent = await open(state.storage.sql, script);
      try {
        await test(agent);
      } finally {
        await agent.close();
      }
    },
  );
