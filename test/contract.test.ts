import { sentBy } from "../src/agent/message-sender.ts";
import { createCloudflarePiImages } from "../src/agent/pi/image-fitter.ts";
import { fitImage, fitLimits, imagePayloadSize } from "../src/agent/pi/images.ts";
/**
 * The contract between MiPi and Pi Durable: every name `src/agent/pi/` exports, used once against the real packages
 * on real Durable Object SQLite (only the model is faked). After a Pi Durable upgrade this is the test that fails
 * first and names the seam file to fix.
 */
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import type { AssistantMessageEvent, Message, SystemMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { createBot, createCobot } from "../src/agent/bots.ts";
import { createHarnessOptions } from "../src/agent/composition.ts";
import { ConversationMeta } from "../src/agent/conversations.ts";
import { parseClientCommand, parseServerEventEnvelope } from "../src/protocol.ts";
import { CORE_PREAMBLE } from "../src/agent/harness.ts";
import { PROFILES } from "./mipi.ts";
import * as ai from "../src/agent/pi/ai.ts";
import * as context from "../src/agent/pi/context.ts";
import * as durable from "../src/agent/pi/durable.ts";
import * as schema from "../src/agent/pi/schema.ts";
import * as shared from "../src/agent/pi/shared.ts";
import * as piTools from "../src/agent/pi/tools.ts";
import {
  BUILTIN_PROVIDERS,
  builtinProviderChoices,
  catalogModels,
  clampThinkingLevel,
  createGoModels,
  getSupportedThinkingLevels,
  goModels,
  guardedStream,
  builtinBindingKey,
  builtinHasBinding,
  testProviderConnection,
  ProviderRuntime,
  thinkingLevelMapFor,
} from "../src/agent/pi/models.ts";
import {
  compactionDefaults,
  compactionSettings,
  conversationCompaction,
  DEFAULT_COMPACTION_POLICY,
} from "../src/agent/pi/compaction.ts";
import { openDurableObjectSqliteStorage } from "../src/agent/pi/sqlite.ts";
import {
  BUILT_IN_TASKS,
  storedSchemaVersion,
  storedTaskVersions,
  SUPPORTED_SCHEMA_VERSION,
  supportedTaskVersions,
  tasksNewerThanSupported,
} from "../src/agent/pi/storage.ts";
import {
  type ExportCursor,
  type ExportHeader,
  exportHeader,
  exportPage,
  type ExportRow,
  restoreRows,
  restoreSchema,
  rowCounts,
  tablesWithoutRowid,
} from "../src/agent/maintenance.ts";
import { DeliverScheduledInstruction } from "../src/extensions/builtin/reminders/schedule-task.ts";

const ctx = context.BACKGROUND_CONTEXT;
/** How a submission settles when an afterTools hook task ends its run (pinned by the hooks test). */
const TERMINATED_STATUS = "done";

/** Every runtime name of a seam module, each defined (a type-only export never shows up here). */
const runtimeNames = (module: Record<string, unknown>): string[] => {
  for (const [name, value] of Object.entries(module)) {
    expect(value, `${name} is undefined: the package no longer exports it`).toBeDefined();
  }
  return Object.keys(module).sort();
};

describe("Pi seam contract", () => {
  it("probes OpenRouter with resolved Bearer auth and refuses to fetch without a credential", async () => {
    const credential = "fixture-openrouter-credential";
    const readEnv = (name: string) => (name === "OPENROUTER_API_KEY" ? credential : undefined);
    expect(await builtinHasBinding("openrouter", readEnv)).toBe(true);
    expect(await builtinBindingKey("openrouter", readEnv)).toBe(credential);
    expect(await builtinBindingKey("openrouter", () => undefined)).toBeUndefined();
    const models = createGoModels(readEnv);
    const providers = new ProviderRuntime(models, async () => undefined);
    const config = {
      providers: [{ kind: "builtin" as const, id: "openrouter", enabled: true }],
      models: [],
    };
    providers.apply(config);
    expect(
      await testProviderConnection(models, "openrouter", undefined, async (url, init) => {
        expect(String(url)).toBe("https://openrouter.ai/api/v1/models/user");
        const headers = new Headers(init?.headers);
        expect(headers.get("Authorization")).toBe(`Bearer ${credential}`);
        expect(headers.has("x-api-key")).toBe(false);
        return new Response(null, { status: 200 });
      }),
    ).toBe(200);

    const noKey = createGoModels(() => undefined);
    new ProviderRuntime(noKey).apply(config);
    let requests = 0;
    expect(
      await testProviderConnection(noKey, "openrouter", undefined, async () => {
        requests++;
        return new Response(null, { status: 200 });
      }),
    ).toBe("missing-credential");
    expect(requests).toBe(0);
  });

  it("checks stream deltas before forwarding progress and refuses a split provider key", async () => {
    const key = "fixture-provider-credential";
    const model = goModels()[0]!;
    const partial = {
      role: "assistant" as const,
      content: [{ type: "text" as const, text: "" }],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop" as const,
      timestamp: Date.now(),
    };
    const stream = guardedStream(model, key, undefined, async function* () {
      yield { type: "text_start", contentIndex: 0, partial };
      partial.content[0]!.text = key;
      yield { type: "text_delta", contentIndex: 0, delta: key.slice(0, 12), partial };
      yield { type: "text_delta", contentIndex: 0, delta: key.slice(12), partial };
    });
    const events = [];
    for await (const event of stream) events.push(event);
    // The first delta could be the start of the key, so it is held back and never shown.
    expect(events.map(({ type }) => type)).toEqual(["text_start", "error"]);
    expect(JSON.stringify(events)).not.toContain(key.slice(0, 12));
    expect((await stream.result()).errorMessage).toBe(
      "The provider response contained its authentication key",
    );
  });

  it("never shows the first piece of a block twice, though the provider is ahead of its events", async () => {
    const model = goModels()[0]!;
    const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    const partial = {
      role: "assistant" as const,
      // As pi-ai's providers do: the block's start and its first piece are pushed in one go, on one message.
      content: [{ type: "text" as const, text: "Got it" }],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: { ...zero, totalTokens: 0, cost: { ...zero, total: 0 } },
      stopReason: "stop" as const,
      timestamp: 1,
    };
    const stream = guardedStream(
      model,
      "fixture-provider-credential",
      undefined,
      async function* () {
        yield { type: "text_start", contentIndex: 0, partial };
        yield { type: "text_delta", contentIndex: 0, delta: "Got it", partial };
        yield { type: "text_end", contentIndex: 0, content: "Got it", partial };
        yield { type: "done", reason: "stop", message: partial };
      },
    );
    const shown = [];
    for await (const event of stream) {
      if (event.type !== "done" && event.type !== "error") shown.push(event.partial.content[0]);
    }
    expect(shown.map((block) => (block?.type === "text" ? block.text : undefined))).toEqual([
      "",
      "Got it",
      "Got it",
    ]);
  });

  describe("guarded streams (COD-271)", () => {
    const key = "fixture-provider-credential-0123";
    const model = goModels()[0]!;
    const message = (text: string) => ({
      role: "assistant" as const,
      content: [{ type: "text" as const, text }],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop" as const,
      timestamp: 0,
    });
    /** A provider streaming `deltas` as one text block, then (unless `end` is false) ending it. */
    const run = async (deltas: string[], end = true) => {
      const stream = guardedStream(model, key, undefined, async function* () {
        yield { type: "text_start", contentIndex: 0, partial: message("") };
        let text = "";
        for (const delta of deltas) {
          text += delta;
          yield { type: "text_delta", contentIndex: 0, delta, partial: message(text) };
        }
        if (!end) return;
        yield { type: "text_end", contentIndex: 0, content: text, partial: message(text) };
        yield { type: "done", reason: "stop", message: message(text) };
      });
      const events: AssistantMessageEvent[] = [];
      for await (const event of stream) events.push(event);
      // A stream that never ends its message has no result to wait for.
      return { events, result: end ? await stream.result() : undefined };
    };
    const forwarded = (events: AssistantMessageEvent[]) =>
      events.flatMap((event) => (event.type === "text_delta" ? [event] : []));

    it("never shows a key split as all but its last character, then that character", async () => {
      const { events, result } = await run([key.slice(0, -1), key.slice(-1)]);
      expect(events.map(({ type }) => type)).toEqual(["text_start", "error"]);
      expect(JSON.stringify(events)).not.toContain(key.slice(0, -1));
      expect(result?.errorMessage).toBe("The provider response contained its authentication key");
    });

    it("refuses a percent-encoded key split across deltas, in any hex case, without showing its start", async () => {
      const encoded = [...new TextEncoder().encode(key)]
        .map((byte) => `%${byte.toString(16).toUpperCase().padStart(2, "0")}`)
        .join("");
      const { events } = await run(["see ", encoded.slice(0, 40), encoded.slice(40)]);
      expect(events.map(({ type }) => type)).toEqual(["text_start", "text_delta", "error"]);
      expect(forwarded(events).map(({ delta }) => delta)).toEqual(["see "]);
    });

    it("forwards held text that turns out not to be the key, in order, before the block ends", async () => {
      const deltas = ["The id is fixture-pro", "vider-other, ", "and the tail is fixture-"];
      const { events, result } = await run(deltas);
      const shown = forwarded(events);
      expect(shown.map(({ delta }) => delta).join("")).toBe(deltas.join(""));
      // Each forwarded delta's progress has exactly the text forwarded so far.
      let text = "";
      for (const event of shown) {
        text += event.delta;
        expect(event.partial.content[0]).toEqual({ type: "text", text });
      }
      expect(events.map(({ type }) => type).slice(-2)).toEqual(["text_end", "done"]);
      expect(events.findIndex(({ type }) => type === "text_end")).toBeGreaterThan(
        events.indexOf(shown.at(-1)!),
      );
      expect(result?.stopReason).toBe("stop");
    });

    it("forwards held text when a stream ends without closing its block", async () => {
      const { events } = await run(["ends with fixture-prov"], false);
      expect(
        forwarded(events)
          .map(({ delta }) => delta)
          .join(""),
      ).toBe("ends with fixture-prov");
    });

    it("passes a thrown error's message on, unless it echoes the key", async () => {
      const failing = (failure: Error) =>
        guardedStream(model, key, undefined, async function* () {
          yield { type: "text_start", contentIndex: 0, partial: message("") };
          throw failure;
        });
      const limited = failing(Object.assign(new Error("429 GoUsageLimitError"), { status: 429 }));
      expect((await limited.result()).errorMessage).toBe("429 GoUsageLimitError");
      expect(ai.isRetryableErrorText((await limited.result()).errorMessage!)).toBe(false);
      const echoed = failing(new Error(`bad key ${key}`));
      expect((await echoed.result()).errorMessage).toBe(
        "The provider response contained its authentication key",
      );
    });
  });

  it("exports exactly the names MiPi uses, all defined", () => {
    // Adding a name to a seam file means adding it here too, on purpose.
    expect(runtimeNames(durable)).toEqual([
      "AgentDoc",
      "AssistantEntry",
      "ConversationIdle",
      "GenerationTask",
      "Harness",
      "InboxDoc",
      "LiveDoc",
      "ProviderDoc",
      "ToolTask",
      "UsageDoc",
      "UserEntry",
      "abortConversation",
      "configure",
      "createRegistry",
      "defineDoc",
      "defineDocFamily",
      "defineExtension",
      "defineSignal",
      "defineTask",
      "hook",
      "hookTask",
      "keepQueuedInputs",
      "recordUsage",
      "releaseQueuedInputs",
      "section",
      "settleWithdrawn",
      "takeQueuedInputs",
    ]);
    expect(runtimeNames(shared)).toEqual([
      "BACKGROUND_CONTEXT",
      "CompactionEntry",
      "ConversationTranscript",
      "MODEL_THINKING_LEVELS",
      "ResetEntry",
      "ToolResultEntry",
      "applyImmutable",
      "assertValidOp",
    ]);
    expect(runtimeNames(schema)).toEqual([
      "arr",
      "bool",
      "int",
      "map",
      "obj",
      "oneOf",
      "opt",
      "str",
      "unknown",
    ]);
    expect(runtimeNames(ai)).toEqual(["isRetryableErrorText"]);
    expect(ai.isRetryableErrorText("429 Too Many Requests")).toBe(true);
    expect(ai.isRetryableErrorText("429 GoUsageLimitError")).toBe(false);
    expect(runtimeNames(piTools)).toEqual([
      "ExecutionError",
      "FileError",
      "createBashTool",
      "createEditTool",
      "createPowerShellTool",
      "createReadTool",
      "createWriteTool",
    ]);
    expect(runtimeNames(context)).toEqual(["BACKGROUND_CONTEXT"]);
    expect(shared.BACKGROUND_CONTEXT).toBe(context.BACKGROUND_CONTEXT);
  });

  it("runs Pi's coding tools over an environment a wrapper gives them (MIPI-153)", async () => {
    // What MiPi's environment relies on: which operations each tool uses, and with what (`computers/env.ts`).
    const used: string[] = [];
    const ok = <T>(value: T) => ({ ok: true as const, value });
    const methods: Record<string, (...args: any[]) => unknown> = {
      absolutePath: (path: string) => ok(path),
      joinPath: (parts: string[]) => {
        expect(parts).toEqual(["/w/new.txt", ".."]);
        return { ok: false, error: new piTools.FileError("invalid", "stop here") };
      },
      canonicalPath: (path: string) =>
        path === "/w/new.txt"
          ? { ok: false, error: new piTools.FileError("not_found", "no") }
          : ok(path),
      exists: () => ok(true),
      fileInfo: () => ok({ name: "a", path: "/w/a", kind: "file", size: 3, mtimeMs: 0 }),
      readTextFile: () => ok("one"),
      writeFile: () => ok(undefined),
      openBinaryReader: (_path: string, options: unknown) => {
        // Pi never asks for `noFollow`: MiPi's environment adds it.
        expect(options).toBeUndefined();
        return { ok: false, error: new piTools.FileError("permission_denied", "not this one") };
      },
      exec: (_command: unknown, options: { spill?: unknown; timeout?: number }) => {
        expect(options.spill).toBeDefined();
        return { ok: false, error: new piTools.ExecutionError("timeout", "late") };
      },
    };
    const environment = new Proxy({ id: "fake", cwd: "/w" } as Record<string, unknown>, {
      get: (target, name) =>
        name in target
          ? target[name as string]
          : async (...args: unknown[]) => {
              used.push(String(name));
              return methods[String(name)]!(...args);
            },
    });
    const run = async (
      tool: { execute(...args: any[]): Promise<any> },
      args: Record<string, unknown>,
    ) => {
      used.length = 0;
      const result = await tool.execute(args, { env: environment }, ctx).catch((error) => error);
      return { result, used: [...new Set(used)] };
    };
    const read = await run(piTools.createReadTool(), { path: "/w/a" });
    expect(read.used).toEqual(["absolutePath", "openBinaryReader"]);
    expect(read.result).toMatchObject({ code: "permission_denied" });
    const edit = await run(piTools.createEditTool(), {
      path: "/w/a",
      edits: [{ oldText: "one", newText: "two" }],
    });
    expect(edit.used).toEqual([
      "absolutePath",
      "canonicalPath",
      "fileInfo",
      "readTextFile",
      "writeFile",
    ]);
    const write = await run(piTools.createWriteTool(), { path: "/w/new.txt", content: "x" });
    expect(write.used).toEqual(["absolutePath", "canonicalPath", "joinPath"]);
    for (const tool of [piTools.createBashTool(), piTools.createPowerShellTool()]) {
      const ran = await run(tool, { command: "x", timeout: 3 });
      expect(ran.used).toEqual(["exec"]);
      expect(ran.result.message).toBe("Command timed out after 3 seconds");
    }
  });

  it("asks the environment to place every spelling of a path that read and edit try (MIPI-186)", async () => {
    // MiPi's folder and denylist rules are in `absolutePath` (`computers/env.ts`): a spelling that skipped it would skip them.
    const placed: string[] = [];
    const opened: string[] = [];
    const stop = (path: string) => {
      opened.push(path);
      return { ok: false, error: new piTools.FileError("permission_denied", "stop here") };
    };
    const environment = {
      id: "fake",
      cwd: "/w",
      absolutePath: async (path: string) => {
        placed.push(path);
        return { ok: true, value: path };
      },
      exists: async (path: string) => ({ ok: true, value: path === "/w/it\u2019s" }),
      canonicalPath: async (path: string) => stop(path),
      fileInfo: async (path: string) => stop(path),
      openBinaryReader: async (path: string) => stop(path),
    };
    const run = async (tool: { execute(...args: any[]): Promise<any> }, args: object) => {
      placed.length = 0;
      opened.length = 0;
      await tool.execute(args, { env: environment }, ctx).catch(() => undefined);
      return { placed: [...new Set(placed)], opened: [...new Set(opened)] };
    };
    const edits = [{ oldText: "one", newText: "two" }];
    // The name on disk has a curly apostrophe; the model typed a plain one.
    const found = { placed: ["/w/it's", "/w/it\u2019s"], opened: ["/w/it\u2019s"] };
    expect(await run(piTools.createReadTool(), { path: "/w/it's" })).toEqual(found);
    expect(await run(piTools.createEditTool(), { path: "/w/it's", edits })).toEqual(found);
    // `write` never respells, and none of them drops a leading `@` any more.
    const written = await run(piTools.createWriteTool(), { path: "@types/it's", content: "x" });
    expect(written.placed).toEqual(["@types/it's"]);
    expect((await run(piTools.createReadTool(), { path: "@types/a" })).opened).toEqual([
      "@types/a",
    ]);
  });

  it("builds runtime providers through pi-ai's provider API (COD-270)", async () => {
    // Every built-in provider factory makes a provider of its id with a catalog of its own models.
    for (const [id, create] of Object.entries(BUILTIN_PROVIDERS)) {
      const provider = create();
      expect(provider.id).toBe(id);
      expect(catalogModels(id).length, id).toBeGreaterThan(0);
    }
    expect(builtinProviderChoices().map(({ id }) => id)).toEqual(Object.keys(BUILTIN_PROVIDERS));

    // A thinking level map gives exactly the levels asked for, `xhigh` and `max` included.
    const model = goModels()[0]!;
    for (const levels of [
      ["off", "low"],
      ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
      ["low", "max"],
    ] as shared.ModelThinkingLevel[][]) {
      const thinkingLevelMap = thinkingLevelMapFor(true, levels);
      expect(getSupportedThinkingLevels({ ...model, reasoning: true, thinkingLevelMap })).toEqual(
        levels,
      );
    }
    expect(thinkingLevelMapFor(false, ["off"])).toBeUndefined();

    // `createProvider` with the four bundled chat APIs, registered and dispatched by `MutableModels`.
    const models = createGoModels(() => undefined);
    const runtime = new ProviderRuntime(models);
    expect(runtime.target).toBe(models);
    expect(runtime.defaultOn()).toEqual(new Set(["opencode-go"]));
    const apis = [
      "openai-completions",
      "openai-responses",
      "anthropic-messages",
      "google-generative-ai",
    ];
    runtime.apply({
      providers: [
        {
          kind: "custom",
          id: "gateway",
          name: "Gateway",
          baseUrl: "https://llm.example.com/v1",
          api: "openai-completions",
          enabled: true,
        },
      ],
      models: apis.map((api) => ({
        kind: "custom" as const,
        provider: "gateway",
        id: api,
        name: api,
        api,
        contextWindow: 10_000,
        maxTokens: 1_000,
        reasoning: false,
        input: ["text" as const],
      })),
    });
    expect(models.getModels("gateway").map(({ api }) => api)).toEqual(apis);
    expect(runtime.models("gateway")).toHaveLength(4);
    expect(runtime.configured()).toEqual([{ id: "gateway", name: "Gateway" }]);
    expect(runtime.isCustom("gateway", "openai-responses")).toBe(true);
    // Each bundled API's stream exists: an aborted request ends as a stream result, never a throw or a missing API.
    const ends = async (model: NonNullable<ReturnType<typeof models.getModel>>) => {
      const result = await models
        .stream(
          model,
          { messages: [{ role: "user", content: "hi", timestamp: 0 }] },
          { signal: AbortSignal.abort() },
        )
        .result();
      expect(result.stopReason, model.api).toMatch(/^(error|aborted)$/);
      expect(result.errorMessage ?? "", model.api).not.toContain("no API implementation");
    };
    for (const api of apis) await ends(models.getModel("gateway", api)!);

    // pi-ledger L16: a built-in provider registered as a copy (`withModels`), with an override and a custom model,
    // still streams each of its APIs and resolves its key.
    const go = goModels()[0]!;
    runtime.apply({
      providers: [],
      models: [
        {
          kind: "override",
          provider: "opencode-go",
          modelId: go.id,
          maxTokens: Math.min(go.maxTokens, 1_000),
        },
        ...apis.map((api) => ({
          kind: "custom" as const,
          provider: "opencode-go",
          id: "copy-" + api,
          name: api,
          api,
          contextWindow: 10_000,
          maxTokens: 1_000,
          reasoning: false,
          input: ["text" as const],
        })),
      ],
    });
    expect(models.getProvider("opencode-go")).not.toBe(BUILTIN_PROVIDERS["opencode-go"]!());
    expect(models.getModel("opencode-go", go.id)!.maxTokens).toBe(Math.min(go.maxTokens, 1_000));
    await ends(models.getModel("opencode-go", go.id)!);
    for (const api of apis) await ends(models.getModel("opencode-go", "copy-" + api)!);
    const keyed = new ProviderRuntime(
      createGoModels((name) => (name === "OPENCODE_API_KEY" ? "k" : undefined)),
    );
    keyed.apply({
      providers: [],
      models: [{ kind: "override", provider: "opencode-go", modelId: go.id, maxTokens: 1_000 }],
    });
    expect((await keyed.target.getAuth("opencode-go"))?.auth).toMatchObject({ apiKey: "k" });
  });

  it("reads model effort and compaction through the Pi seam", () => {
    const model = goModels()[0]!;
    const off = { ...model, reasoning: false };
    const effort: shared.ModelThinkingLevel = "max";
    expect(shared.MODEL_THINKING_LEVELS).toContain(effort);
    expect(getSupportedThinkingLevels(off)).toEqual(["off"]);
    expect(clampThinkingLevel(off, effort)).toBe("off");
    expect(getSupportedThinkingLevels(model)).toContain(clampThinkingLevel(model, effort));

    const reference: shared.ModelRef = { provider: model.provider, modelId: model.id };
    const policy: shared.CompactionPolicy = { ...DEFAULT_COMPACTION_POLICY, reserveTokens: 8_000 };
    const settings: durable.CompactionSettings = compactionSettings([model], policy);
    expect(compactionDefaults(settings, reference)).toEqual(policy);
    expect(conversationCompaction({ reserveTokens: 4_000 }, reference)).toEqual({
      reserveTokens: 4_000,
      modelOverrides: { [model.provider + "/" + model.id]: { reserveTokens: 4_000 } },
    });
  });

  it("validates model configuration at the command boundary", () => {
    const configure = { type: "conversation.configure", requestId: "configure", conversationId: 2 };
    expect(parseClientCommand(JSON.stringify({ ...configure, model: "legacy" }))).toMatchObject({
      model: "legacy",
    });
    for (const patch of [
      { model: { provider: "go" } },
      { thinkingLevel: "extra" },
      { compaction: { keepRecentTokens: -1 } },
      { compaction: { modelOverrides: {} } },
    ]) {
      expect(() => parseClientCommand(JSON.stringify({ ...configure, ...patch }))).toThrow();
    }
    expect(
      parseClientCommand(JSON.stringify({ ...configure, thinkingLevel: null, compaction: null })),
    ).toMatchObject({ thinkingLevel: null, compaction: null });
  });

  it("runs a tool-using turn through the seam on Durable Object SQLite", async () => {
    let exported:
      | { header: ExportHeader; rows: ExportRow[]; counts: Record<string, number> }
      | undefined;
    const stub = env.AGENT.getByName("contract-turn");
    await runInDurableObject(stub, async (_instance, state) => {
      // Let MipiAgent finish opening its own harness before opening one beside it.
      await state.blockConcurrencyWhile(async () => {});

      const faux = fauxProvider();
      faux.setResponses([
        fauxAssistantMessage(
          [
            fauxToolCall("echo", {
              text: "hi",
              times: 2,
              mode: "plain",
              headers: { x: "1" },
              tags: ["contract"],
            }),
          ],
          {
            stopReason: "toolUse",
          },
        ),
        fauxAssistantMessage([fauxText("Echoed.")]),
        fauxAssistantMessage([fauxText("Admitted in a commit.")]),
      ]);
      const models = createModels();
      models.setProvider(faux.provider);

      const Notes = durable.defineDoc<{ count: number }>({
        kind: "contract.notes",
        version: 1,
        scope: "session",
        initial: () => ({ count: 0 }),
        checkpointWhen: () => false,
      });
      const Marks = durable.defineDocFamily<{ seen: boolean }, null>({
        family: true,
        kind: "contract.marks",
        version: 1,
        scope: "session",
        initial: () => ({ seen: false }),
        checkpointWhen: () => false,
      });
      let runFirst: number | undefined;
      const echo: durable.ToolRegistration = {
        name: "echo",
        description: "Echo text",
        parameters: schema.obj({
          text: schema.str({ minLength: 1 }),
          times: schema.opt(schema.int({ minimum: 1, maximum: 3 })),
          mode: schema.oneOf(["plain", "loud"]),
          headers: schema.opt(schema.map(schema.str())),
          tags: schema.arr(schema.str(), { minItems: 1 }),
          extra: schema.opt(schema.map(schema.unknown())),
          quiet: schema.opt(schema.bool()),
        }),
        replay: "safe",
        execute: async (args: { text: string; times?: number }, api, context) => {
          // What `remember`'s fetch gate reads (M8): a running tool sees its run's first entry in `pi.live`.
          runFirst = (await api.snapshot(durable.LiveDoc, api.conversationId, context))?.run?.first;
          return { output: [{ type: "text" as const, text: args.text.repeat(args.times ?? 1) }] };
        },
      };
      const extension = durable.defineExtension({
        name: "contract",
        tasks: [DeliverScheduledInstruction],
        tools: [echo],
        sections: [durable.section("contract", () => "Contract test.", { tag: false })],
      });
      const registry = durable.createRegistry();
      registry.install(extension);

      const storage = await openDurableObjectSqliteStorage(state.storage);
      const harness = await durable.Harness.open(
        storage,
        {
          models,
          registry,
          settings: { extensions: [extension] },
          conversationCreated: (tx, conversation) =>
            conversation.parent === undefined
              ? durable.configure(tx, conversation.id, {
                  model: { provider: "faux", modelId: "faux-1" },
                  tools: [echo],
                })
              : undefined,
        },
        ctx,
      );
      try {
        const root = await harness.root(ctx);
        const submission = await root.submit(
          { type: "input", content: "Echo hi twice", requestId: "contract-1" },
          ctx,
        );
        await submission.wait(ctx);
        await harness.waitForIdle(ctx);

        await root.commit(async (tx) => {
          (await tx.doc(Notes)).count += 1;
          (await tx.doc(Marks, "a", null)).seen = true;
        }, ctx);
        expect(await harness.snapshot(Notes, ctx)).toEqual({ count: 1 });

        // The built-in documents conversation titles read and add to: the provider session id and the usage ledger.
        expect(typeof (await harness.snapshot(durable.ProviderDoc, root.id, ctx))?.sessionId).toBe(
          "string",
        );
        expect(
          Object.keys((await harness.snapshot(durable.UsageDoc, root.id, ctx))?.models ?? {}),
        ).toEqual(["faux/faux-1"]);
        // Side calls add theirs beside it, every counter a provider reports included.
        const spent = {
          input: 3,
          output: 2,
          cacheRead: 0,
          cacheWrite: 4,
          cacheWrite1h: 4,
          reasoning: 1,
          totalTokens: 9,
          cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 1, total: 3 },
        };
        for (let calls = 0; calls < 2; calls += 1) {
          await harness.commit(
            (tx) => durable.recordUsage(tx, root.id, "models", "faux/side", spent),
            ctx,
          );
        }
        expect(
          (await harness.snapshot(durable.UsageDoc, root.id, ctx))?.models["faux/side"],
        ).toMatchObject({ reasoning: 2, cacheWrite1h: 8, totalTokens: 18, cost: { total: 6 } });

        const entries = (await root.entries({}, 50, undefined, ctx)).items;
        // `run.first` is the run's first entry: the user message the echo call answers.
        expect(runFirst).toBe(entries.find((entry) => durable.UserEntry.is(entry))?.id);
        expect(entries.some((entry) => durable.UserEntry.is(entry))).toBe(true);
        expect(entries.some((entry) => durable.AssistantEntry.is(entry))).toBe(true);
        const messages = (await root.context(ctx)).messages;
        expect(messages).toEqual(
          expect.arrayContaining([expect.objectContaining({ role: "toolResult", isError: false })]),
        );

        // Telegram admission (M5): a document read, then `admit(tx, …)`, then document writes, in one commit; a table
        // write before the admit is refused. The settled record and its answer are read back in a commit, and a
        // submission is reacquired by id to wait for it.
        await expect(
          harness.commit(async (tx) => {
            await tx.createConversation({ ownership: { kind: "ownerless" } });
            await root.admit(tx, { type: "input", content: "Too late", requestId: "contract-x" });
          }, ctx),
        ).rejects.toThrow();
        const admittedId = await harness.commit(async (tx) => {
          const before = (await tx.doc(Notes)).count;
          expect(await tx.submissionByRequest(root.id, "contract-2")).toBeUndefined();
          const id = await root.admit(tx, {
            type: "input",
            content: "Admit me",
            requestId: "contract-2",
            whenBusy: "followUp",
          });
          (await tx.doc(Notes)).count = before + 1;
          return id;
        }, ctx);
        const reacquired = await harness.submission(admittedId, ctx);
        expect((await reacquired!.wait(ctx)).status).toBe("done");
        await harness.waitForIdle(ctx);
        const answer = await harness.commit(async (tx) => {
          const record = await tx.submission(admittedId);
          expect((await tx.submissionByRequest(root.id, "contract-2"))?.id).toBe(admittedId);
          if (record?.type !== "input" || record.status !== "done") return undefined;
          const entry = await tx.entry(record.answer);
          return entry?.model?.[0]?.role === "assistant" ? entry.model[0].content : undefined;
        }, ctx);
        expect(answer).toEqual([expect.objectContaining({ text: "Admitted in a commit." })]);
        expect(await harness.snapshot(Notes, ctx)).toEqual({ count: 2 });

        // Bursts (COD-174): an idle conversation refuses `whenIdle: "reject"` input with `ConversationIdle` before
        // anything is written, and the same commit goes on to write documents; `pi.live` and `pi.inbox` read idle.
        const staged = await harness.commit(async (tx) => {
          expect((await tx.doc(durable.LiveDoc, root.id)).run).toBeUndefined();
          expect((await tx.doc(durable.InboxDoc, root.id)).items).toEqual([]);
          try {
            await root.admit(tx, {
              type: "input",
              content: "Wait for the window",
              requestId: "contract-idle",
              whenIdle: "reject",
              whenBusy: "followUp",
            });
            return false;
          } catch (error) {
            expect(error).toBeInstanceOf(durable.ConversationIdle);
            (await tx.doc(Notes)).count += 1;
            return true;
          }
        }, ctx);
        expect(staged).toBe(true);
        expect(await harness.snapshot(Notes, ctx)).toEqual({ count: 3 });
        await harness.commit(async (tx) => {
          expect(await tx.submissionByRequest(root.id, "contract-idle")).toBeUndefined();
        }, ctx);

        // The storage readers the M2b guard depends on.
        expect(SUPPORTED_SCHEMA_VERSION).toBeGreaterThan(0);
        expect(storedSchemaVersion(state.storage.sql)).toBe(SUPPORTED_SCHEMA_VERSION);
        const stored = storedTaskVersions(state.storage.sql);
        expect(stored).toMatchObject({ "pi.tool": 5, "pi.generation": 3 });
        const supported = supportedTaskVersions([DeliverScheduledInstruction]);
        expect(supported).toMatchObject({
          "pi.tool": 5,
          "pi.generation": 3,
          "pi.compaction": 1,
          "app.deliver-scheduled-instruction": 1,
        });
        expect(tasksNewerThanSupported(stored, supported)).toEqual([]);

        // The backup copies Pi Durable's tables by rowid: every table has one, and an export restores row for row.
        const sql = state.storage.sql;
        expect(tablesWithoutRowid(sql)).toEqual([]);
        const header = exportHeader(sql);
        const rows: ExportRow[] = [];
        let cursor: ExportCursor | undefined;
        do {
          const page = exportPage(sql, header.schema, cursor);
          rows.push(...page.rows);
          cursor = page.next;
        } while (cursor !== undefined);
        exported = { header, rows, counts: rowCounts(sql) };
      } finally {
        await harness.close(ctx);
      }
    });

    // Into a fresh object, as a restore does: the same rows come back.
    await runInDurableObject(
      env.AGENT.getByName("contract-turn-copy"),
      async (_instance, state) => {
        await state.blockConcurrencyWhile(async () => {});
        await state.storage.deleteAll();
        restoreSchema(state.storage.sql, exported!.header);
        restoreRows(state.storage.sql, exported!.header.schema, exported!.rows);
        expect(rowCounts(state.storage.sql)).toEqual(exported!.counts);
      },
    );
    await evictDurableObject(stub);
  });

  it("runs hook tasks on a run: onYield sees the answer, afterTools can end the run", async () => {
    const stub = env.AGENT.getByName("contract-hooks");
    await runInDurableObject(stub, async (_instance, state) => {
      await state.blockConcurrencyWhile(async () => {});
      const faux = fauxProvider();
      faux.setResponses([
        // First input: one tool round, then the answer.
        fauxAssistantMessage([fauxToolCall("fail", {})], { stopReason: "toolUse" }),
        fauxAssistantMessage([fauxText("First answer.")]),
        // Second input: its tool round is the last one allowed.
        fauxAssistantMessage([fauxToolCall("fail", {})], { stopReason: "toolUse" }),
        fauxAssistantMessage([fauxText("Never asked for.")]),
      ]);
      const models = createModels();
      models.setProvider(faux.provider);

      const Seen = durable.defineDoc<{
        yields: Array<{ answer: number; inputs: string[]; committed: boolean }>;
        rounds: Array<{ results: number; errors: number }>;
      }>({
        kind: "contract.seen",
        version: 1,
        scope: "session",
        initial: () => ({ yields: [], rounds: [] }),
        checkpointWhen: () => false,
      });
      const OnYield = durable.defineTask<
        Record<string, never>,
        { phase: "go" },
        Record<string, never>
      >({
        name: "contract.on-yield",
        version: 1,
        initial: () => ({ phase: "go" }),
        phases: {
          go: async (_task, runtime, taskContext) => {
            await runtime.commit(async (tx) => {
              const run = (await tx.doc(durable.LiveDoc, runtime.conversationId)).run;
              const answer = run?.yield?.answer;
              if (run !== undefined && answer !== undefined) {
                const seen = await tx.doc(Seen);
                seen.yields = [
                  ...seen.yields,
                  {
                    answer: Number(answer),
                    inputs: run.inputs.map(String),
                    committed: (await tx.entry(answer)) !== undefined,
                  },
                ];
              }
              return { status: "terminal", outcome: { status: "completed", result: {} } };
            }, taskContext);
          },
        },
        abort: async (_task, runtime, taskContext) => {
          await runtime.commit(
            () => ({ status: "terminal", outcome: { status: "aborted" } }),
            taskContext,
          );
        },
      });
      const AfterTools = durable.defineTask<
        { readonly results: number[] },
        { phase: "go" },
        { terminate?: true }
      >({
        name: "contract.after-tools",
        version: 1,
        initial: () => ({ phase: "go" }),
        phases: {
          go: async (task, runtime, taskContext) => {
            let errors = 0;
            for (const id of task.input.results) {
              const message = (await runtime.entry(id as never, taskContext))?.model?.[0];
              if (message?.role === "toolResult" && message.isError) errors += 1;
            }
            await runtime.commit(async (tx) => {
              const seen = await tx.doc(Seen);
              seen.rounds = [...seen.rounds, { results: task.input.results.length, errors }];
              return {
                status: "terminal",
                outcome: {
                  status: "completed",
                  result: seen.rounds.length >= 2 ? { terminate: true } : {},
                },
              };
            }, taskContext);
          },
        },
        abort: async (_task, runtime, taskContext) => {
          await runtime.commit(
            () => ({ status: "terminal", outcome: { status: "aborted" } }),
            taskContext,
          );
        },
      });
      const fail: durable.ToolRegistration = {
        name: "fail",
        description: "Always fails",
        parameters: schema.obj({}),
        replay: "safe",
        execute: async () => {
          throw new Error("broken on purpose");
        },
      };
      const extension = durable.defineExtension({
        name: "contract-hooks",
        tasks: [OnYield, AfterTools],
        tools: [fail],
        hooks: [
          durable.hook(durable.GenerationTask, {
            onYield: async () => ({
              kind: "tasks" as const,
              tasks: [durable.hookTask(OnYield, {})],
            }),
            afterTools: async (_assistant, results) => ({
              tasks: [durable.hookTask(AfterTools, { results: results.map(Number) })],
            }),
          }),
        ],
      });
      const registry = durable.createRegistry();
      registry.install(extension);
      const storage = await openDurableObjectSqliteStorage(state.storage);
      const harness = await durable.Harness.open(
        storage,
        {
          models,
          registry,
          settings: { extensions: [extension] },
          conversationCreated: (tx, conversation) =>
            conversation.parent === undefined
              ? durable.configure(tx, conversation.id, {
                  model: { provider: "faux", modelId: "faux-1" },
                  tools: [fail],
                })
              : undefined,
        },
        ctx,
      );
      try {
        const root = await harness.root(ctx);
        const first = await root.submit(
          { type: "input", content: "One", requestId: "hooks-1" },
          ctx,
        );
        const done = await first.wait(ctx);
        await harness.waitForIdle(ctx);
        // The answer the onYield task read is the one the submission settled with, and was already committed.
        expect(done.status).toBe("done");
        const seen = await harness.snapshot(Seen, ctx);
        expect(seen?.yields).toHaveLength(1);
        expect(seen?.yields[0]).toMatchObject({ inputs: [String(first.id)], committed: true });
        expect(done.status === "done" ? Number(done.answer) : undefined).toBe(
          seen?.yields[0]?.answer,
        );
        expect(seen?.rounds).toEqual([{ results: 1, errors: 1 }]);

        // `{ terminate: true }` from afterTools ends the run: no further request, and the input settles unanswered.
        const second = await root.submit(
          { type: "input", content: "Two", requestId: "hooks-2" },
          ctx,
        );
        const stopped = await second.wait(ctx);
        await harness.waitForIdle(ctx);
        expect(stopped.status).toBe(TERMINATED_STATUS);
        expect((await harness.snapshot(Seen, ctx))?.rounds).toHaveLength(2);
        expect(faux.state.callCount).toBe(3);
      } finally {
        await harness.close(ctx);
      }
    });
    await evictDurableObject(stub);
  });

  it("renders a bot's purpose as one section after the rest, and keeps its prefix turn to turn (COD-197)", async () => {
    const stub = env.AGENT.getByName("contract-purpose");
    await runInDurableObject(stub, async (_instance, state) => {
      await state.blockConcurrencyWhile(async () => {});
      // Every request, as the model got it: two for each bot, a turn apart.
      const requests: Array<{ readonly system: SystemMessage[]; readonly messages: Message[] }> =
        [];
      const faux = fauxProvider();
      faux.setResponses(
        Array.from({ length: 4 }, (_, index) => (request: { messages: Message[] }) => {
          const messages = structuredClone(request.messages);
          requests.push({
            system: messages.filter(
              (message): message is SystemMessage => message.role === "system",
            ),
            messages,
          });
          return fauxAssistantMessage([fauxText(`Reply ${index + 1}`)]);
        }),
      );
      const models = createModels();
      models.setProvider(faux.provider);
      const harness = await durable.Harness.open(
        await openDurableObjectSqliteStorage(state.storage),
        createHarnessOptions({ models, model: { provider: "faux", modelId: "faux-1" } }),
        ctx,
      );
      try {
        const make = (name: string, purpose?: string) =>
          harness.commit(
            (tx) =>
              createBot(
                tx,
                {
                  kind: "bot",
                  name,
                  ...(purpose === undefined ? {} : { purpose }),
                  profile: "default",
                  createdBy: "owner",
                },
                PROFILES,
              ),
            ctx,
          );
        const ask = async (id: durable.ConversationId, content: string) => {
          const conversation = (await harness.conversation(id, ctx))!;
          await (await conversation.submit({ type: "input", content }, ctx)).wait(ctx);
          await harness.waitForIdle(ctx);
        };
        const plain = await make("Plain");
        const groceries = await make("Groceries", "Keep the shopping list.");
        await ask(plain, "Hello");
        await ask(groceries, "Hello");
        await ask(groceries, "Add milk");
        await ask(plain, "Still there?");

        const sectionsOf = (system: readonly SystemMessage[]) =>
          Object.assign({}, ...system.map(({ sections }) => sections ?? {})) as Record<
            string,
            string | null
          >;
        const [plainFirst, groceriesFirst, groceriesSecond, plainSecond] = requests;
        const plainSections = sectionsOf(plainFirst!.system);
        const purposeSections = sectionsOf(groceriesFirst!.system);
        // The preamble and its stamp rule, exactly as every conversation has them.
        expect(plainSections["preamble"]).toBe(CORE_PREAMBLE);
        expect(plainSections["instructions"]).toBeUndefined();
        // The purpose is one more section, after every extension section; the rest is the plain bot's, unchanged.
        expect(Object.keys(purposeSections)).toEqual([
          ...Object.keys(plainSections),
          "instructions",
        ]);
        // Pi Durable renders it between tags of its own: pinned, so an upgrade that changes the form fails here.
        expect(purposeSections).toEqual({
          ...plainSections,
          instructions: "<instructions>\nKeep the shopping list.\n</instructions>",
        });
        // Turn to turn, each bot's earlier request is an exact prefix of its next: the purpose is part of the
        // cacheable prefix, not a message that moves.
        for (const [first, second] of [
          [plainFirst!, plainSecond!],
          [groceriesFirst!, groceriesSecond!],
        ] as const) {
          expect(second.messages.slice(0, first.messages.length)).toEqual(first.messages);
          expect(second.system).toEqual(first.system);
        }
      } finally {
        await harness.close(ctx);
      }
    });
    await evictDurableObject(stub);
  });

  it("stores and publishes a task-owned subagent's link back to its bot (COD-200)", async () => {
    const stub = env.AGENT.getByName("contract-subagent-owner");
    const { cobot, child, latestEntryId } = await runInDurableObject(
      stub,
      async (_instance, state) => {
        await state.blockConcurrencyWhile(async () => {});
        const faux = fauxProvider();
        const started = Promise.withResolvers<void>();
        const finish = Promise.withResolvers<void>();
        faux.setResponses([
          fauxAssistantMessage(
            [fauxToolCall("search_history", { question: "What did we decide?" })],
            {
              stopReason: "toolUse",
            },
          ),
          async () => {
            started.resolve();
            await finish.promise;
            return fauxAssistantMessage([fauxText("We picked tea.")]);
          },
          fauxAssistantMessage([fauxText("The answer is tea.")]),
        ]);
        const models = createModels();
        models.setProvider(faux.provider);
        const harness = await durable.Harness.open(
          await openDurableObjectSqliteStorage(state.storage),
          createHarnessOptions({ models, model: { provider: "faux", modelId: "faux-1" } }),
          ctx,
        );
        try {
          const bot = await harness.commit(
            (tx) =>
              createBot(
                tx,
                { kind: "bot", name: "Kitchen", profile: "default", createdBy: "owner" },
                PROFILES,
              ),
            ctx,
          );
          const cobot = await harness.commit(
            (tx) =>
              createCobot(tx, bot, { name: "Tea", purpose: "Tea.", profile: "default" }, PROFILES),
            ctx,
          );
          const conversation = (await harness.conversation(cobot, ctx))!;
          const submission = await conversation.submit(
            { type: "input", content: "Look up our decision." },
            ctx,
          );
          await Promise.race([started.promise, submission.wait(ctx)]);
          const child = await harness.commit(async (tx) => {
            const { items } = await tx.scanConversations({ ownerConversationId: cobot }, 10);
            expect(items).toHaveLength(1);
            const record = items[0]!;
            expect(record.owner).toEqual({ conversationId: cobot, taskId: expect.any(Number) });
            const byTask = await tx.scanConversations({ ownerTaskId: record.owner!.taskId }, 10);
            expect(byTask.items.map(({ id }) => id)).toEqual([record.id]);
            expect((await tx.doc(ConversationMeta, record.owner!.conversationId)).bot).toBe(bot);
            return record.id;
          }, ctx);
          finish.resolve();
          expect((await submission.wait(ctx)).status).toBe("done");
          const latestEntryId = await harness.commit((tx) => tx.latestEntryId(child), ctx);
          expect(latestEntryId).toEqual(expect.any(Number));
          return { cobot, child, latestEntryId };
        } finally {
          finish.resolve();
          await harness.close(ctx);
        }
      },
    );
    await evictDurableObject(stub);
    const response = await stub.fetch(
      new Request("https://example.com/api/sessions/contract-subagent-owner", {
        headers: { Upgrade: "websocket" },
      }),
    );
    expect(response.status).toBe(101);
    const socket = response.webSocket!;
    const message = new Promise<MessageEvent>((resolve) =>
      socket.addEventListener("message", resolve, { once: true }),
    );
    socket.accept();
    try {
      const snapshot = parseServerEventEnvelope(String((await message).data));
      expect(snapshot.type).toBe("session.snapshot");
      if (snapshot.type !== "session.snapshot") throw new Error("Expected a session snapshot");
      // COD-246: core's capabilities, the web door's (MIPI-39), the built-in browser's (MIPI-118) and the optional
      // extensions' (Plugs, MIPI-139; Computers, MIPI-153), sorted, in every snapshot.
      expect(snapshot.session.capabilities).toEqual([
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
      ]);
      expect(snapshot.session.conversations.find(({ id }) => id === child)).toEqual({
        id: child,
        owner: { conversationId: cobot },
        latestEntryId,
      });
    } finally {
      socket.close(1000, "test complete");
    }
  });

  it("keeps MiPi's data on a user entry, placed and queued, and never shows it to the model (L29, MIPI-253)", async () => {
    const stub = env.AGENT.getByName("contract-sender");
    await runInDurableObject(stub, async (_instance, state) => {
      await state.blockConcurrencyWhile(async () => {});
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const seen: string[] = [];
      const faux = fauxProvider();
      faux.setResponses([
        async ({ messages }) => {
          seen.push(JSON.stringify(messages));
          started.resolve();
          await release.promise;
          return fauxAssistantMessage([fauxText("One.")]);
        },
        async ({ messages }) => {
          seen.push(JSON.stringify(messages));
          return fauxAssistantMessage([fauxText("Two.")]);
        },
      ]);
      const models = createModels();
      models.setProvider(faux.provider);
      const harness = await durable.Harness.open(
        await openDurableObjectSqliteStorage(state.storage),
        {
          models,
          registry: durable.createRegistry(),
          conversationCreated: (tx, conversation) =>
            durable.configure(tx, conversation.id, {
              model: { provider: "faux", modelId: "faux-1" },
              thinkingLevel: "off",
              tools: [],
            }),
        },
        ctx,
      );
      try {
        const root = await harness.root(ctx);
        const entry = sentBy({
          type: "work",
          parts: [{ from: { name: "Hidden sender", conversationId: 7 } }],
        });
        await root.submit({ type: "input", content: "First", requestId: "sender-1", entry }, ctx);
        await started.promise;
        const second = await root.submit(
          { type: "input", content: "Second", requestId: "sender-2", whenBusy: "followUp", entry },
          ctx,
        );
        const [queued] = (await harness.snapshot(durable.InboxDoc, root.id, ctx))!.items;
        expect(queued).toMatchObject({ content: "Second", entry });
        release.resolve();
        await second.wait(ctx);
        const { items } = await root.entries({ order: "ascending" }, 50, undefined, ctx);
        const users = items.filter((item) => durable.UserEntry.is(item));
        expect(users.map(({ kind, data }) => ({ kind, data }))).toEqual([entry, entry]);
        expect(users.map(({ model }) => model?.[0])).toEqual([
          expect.objectContaining({ role: "user", content: "First" }),
          expect.objectContaining({ role: "user", content: "Second" }),
        ]);
        expect(seen).toHaveLength(2);
        expect(seen.join()).not.toContain("Hidden sender");
      } finally {
        release.resolve();
        await harness.close(ctx);
      }
    });
    await evictDurableObject(stub);
  });

  it("aborts a conversation's run and withdraws its queued input (COD-198)", async () => {
    const stub = env.AGENT.getByName("contract-abort");
    await runInDurableObject(stub, async (_instance, state) => {
      await state.blockConcurrencyWhile(async () => {});
      const started = Promise.withResolvers<void>();
      const faux = fauxProvider();
      // The run's one request hangs until the abort cancels it.
      faux.setResponses([
        async (_request, options) => {
          started.resolve();
          return new Promise((_resolve, reject) => {
            const abort = () => reject(new DOMException("Request interrupted", "AbortError"));
            if (options?.signal?.aborted) abort();
            else options?.signal?.addEventListener("abort", abort, { once: true });
          });
        },
      ]);
      const models = createModels();
      models.setProvider(faux.provider);
      const storage = await openDurableObjectSqliteStorage(state.storage);
      const harness = await durable.Harness.open(
        storage,
        {
          models,
          registry: durable.createRegistry(),
          conversationCreated: (tx, conversation) =>
            durable.configure(tx, conversation.id, {
              model: { provider: "faux", modelId: "faux-1" },
              thinkingLevel: "off",
              tools: [],
            }),
        },
        ctx,
      );
      try {
        const root = await harness.root(ctx);
        const running = await root.submit(
          { type: "input", content: "Hang", requestId: "abort-1" },
          ctx,
        );
        await started.promise;
        const queued = await root.submit(
          { type: "input", content: "Queued", requestId: "abort-2", whenBusy: "followUp" },
          ctx,
        );
        await durable.abortConversation(root, ctx);
        const [first, second] = await harness.commit(
          async (tx) => [await tx.submission(running.id), await tx.submission(queued.id)] as const,
          ctx,
        );
        // Settled, not left running: the run was aborted and the queued input withdrawn, unanswered both.
        expect(first?.status).toBe("unanswered");
        expect(second?.status).toBe("unanswered");
        expect(faux.state.callCount).toBe(1);
      } finally {
        await harness.close(ctx);
      }
    });
    await evictDurableObject(stub);
  });

  it("parks a call at a beforeTool gate and in execute(), and wakes each with a signal (COD-173)", async () => {
    const stub = env.AGENT.getByName("contract-approvals");
    await runInDurableObject(stub, async (_instance, state) => {
      await state.blockConcurrencyWhile(async () => {});
      const faux = fauxProvider();
      faux.setResponses([
        fauxAssistantMessage([fauxToolCall("gated", {})], { stopReason: "toolUse" }),
        fauxAssistantMessage([fauxText("Gate passed.")]),
        fauxAssistantMessage([fauxToolCall("parks", {})], { stopReason: "toolUse" }),
        fauxAssistantMessage([fauxText("Woken.")]),
      ]);
      const models = createModels();
      models.setProvider(faux.provider);
      const Answer = durable.defineSignal({
        name: "contract.answer",
        version: 1,
        schema: schema.obj({ ok: schema.oneOf([true, false]) }),
      });
      const ran: string[] = [];
      const wakes: (durable.WakeReason | undefined)[] = [];
      const gated: durable.ToolRegistration = {
        name: "gated",
        description: "Runs once the gate lets it",
        parameters: schema.obj({}),
        replay: "safe",
        execute: async () => {
          ran.push("gated");
          return { output: [{ type: "text" as const, text: "ran" }] };
        },
      };
      const parks: durable.ToolRegistration = {
        name: "parks",
        description: "Parks itself until signalled",
        parameters: schema.obj({}),
        replay: "safe",
        execute: async (_args, api, context) => {
          wakes.push(api.wake);
          if (api.wake === undefined) {
            const park: durable.ToolPark = {
              kind: "sleep",
              signals: [Answer.key(String(api.taskId))],
              until: Date.now() + 60_000,
            };
            return park;
          }
          const answer = await api.readSignal(Answer, String(api.taskId), context);
          ran.push(answer?.kind === "value" && answer.value.ok ? "parks:ok" : "parks:no");
          return { output: [{ type: "text" as const, text: "woken" }] };
        },
      };
      const extension = durable.defineExtension({
        name: "contract-gate",
        tools: [gated, parks],
        hooks: [
          durable.hook(durable.ToolTask, {
            beforeTool: async (call, api, context) => {
              if (call.name !== "gated") return undefined;
              const key = String(api.taskId);
              const answer = await api.readSignal(Answer, key, context);
              if (answer === undefined) return { sleep: { signals: [Answer.key(key)] } };
              return answer.kind === "value" && answer.value.ok ? undefined : { block: "No" };
            },
          }),
        ],
      });
      const registry = durable.createRegistry();
      registry.install(extension);
      const storage = await openDurableObjectSqliteStorage(state.storage);
      const harness = await durable.Harness.open(
        storage,
        {
          models,
          registry,
          settings: { extensions: [extension] },
          conversationCreated: (tx, conversation) =>
            durable.configure(tx, conversation.id, {
              model: { provider: "faux", modelId: "faux-1" },
              thinkingLevel: "off",
              tools: [gated, parks],
            }),
        },
        ctx,
      );
      /** The tool task asleep on `Answer`, as the task graph shows it. */
      const sleeper = async (): Promise<durable.TaskGraphNode> => {
        for (let attempt = 0; attempt < 400; attempt++) {
          const observation = await harness.observeTaskGraph({ advance() {}, end() {} }, ctx);
          observation.detach();
          const node = Object.values(observation.value.tasks).find(
            (task) =>
              task.kind === durable.ToolTask.definition.name &&
              task.state.status === "sleeping" &&
              (task.state.signals ?? []).some(({ signal }) => signal === Answer.key("x").signal),
          );
          if (node !== undefined) return node;
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        throw new Error("No tool task fell asleep");
      };
      try {
        const root = await harness.root(ctx);
        for (const content of ["gate", "park"]) {
          const submission = await root.submit({ type: "input", content }, ctx);
          const node = await sleeper();
          const signalled: durable.SignalResult = await harness.signal(
            node.id,
            Answer,
            String(node.id),
            { ok: true },
            ctx,
          );
          expect(signalled).toBe("delivered");
          expect(
            await harness.signal(node.id, Answer, String(node.id), { ok: false }, ctx),
          ).toMatch(/^(duplicate|closed)$/);
          expect((await submission.wait(ctx)).status).toBe("done");
          // The task's input names the call it runs (pi-ledger L14).
          const record = await harness.getTask(node.id, ctx);
          expect((record?.input as durable.ToolTaskInput | undefined)?.kind).toBe("model");
        }
        expect(ran).toEqual(["gated", "parks:ok"]);
        expect(wakes).toEqual([undefined, expect.objectContaining({ reason: "signal" })]);
      } finally {
        await harness.close(ctx);
      }
    });
    await evictDurableObject(stub);
  });

  it("reports stored tasks newer than this build", () => {
    const supported = supportedTaskVersions([]);
    expect(BUILT_IN_TASKS.map(({ definition }) => definition.name)).toEqual([
      "pi.tool",
      "pi.generation",
      "pi.compaction",
    ]);
    expect(
      tasksNewerThanSupported({ "pi.tool": 6, "pi.generation": 3, "other.kind": 9 }, supported),
    ).toEqual([{ kind: "pi.tool", stored: 6, supported: 5 }]);
  });

  // pi-ledger L22: the web app's jump to a search hit merges a window far below the live one.
  it("merges a window below the transcript's live one, with a gap up to it (MIPI-132)", async () => {
    const conversation = { id: 1 } as unknown as durable.ConversationRecord;
    const entry = (id: number) =>
      ({ id, conversationId: 1, kind: "pi.user" }) as unknown as durable.EntryRecord;
    const loads: unknown[] = [];
    const transcript = new shared.ConversationTranscript(async (query) => {
      loads.push(query);
      return { items: [entry(31), entry(32)] };
    });
    // The live window: entries 200 and 201, with older ones before it.
    transcript.merge({
      conversation,
      docs: {},
      entries: [entry(200), entry(201)],
      before: 199 as never,
    });
    expect(transcript.resume).toEqual({ from: 202 });
    // A window around entry 30, far below.
    const jumped = transcript.merge({
      conversation,
      docs: {},
      entries: [entry(29), entry(30)],
      before: 28 as never,
    });
    const kinds = jumped.items.map((item) =>
      item.kind === "entry"
        ? item.entry.id
        : `${item.kind}${item.kind === "gap" ? `:${item.after}-${item.upTo}` : ""}`,
    );
    expect(kinds).toEqual(["earlier", 29, 30, "gap:30-200", 200, 201]);
    // The tail and where a reconnect resumes stay the live window's.
    expect(transcript.resume).toEqual({ from: 202 });
    // The gap fills from its start.
    const gap = jumped.items.find((item) => item.kind === "gap");
    if (gap?.kind !== "gap") throw new Error("No gap");
    const filled = await transcript.fillGap(gap, context.BACKGROUND_CONTEXT);
    expect(loads).toEqual([{ minEntryId: 31, maxEntryId: 199, order: "ascending" }]);
    expect(
      filled.items
        .filter((item) => item.kind === "entry")
        .map((item) => (item.kind === "entry" ? item.entry.id : 0)),
    ).toEqual([29, 30, 31, 32, 200, 201]);
    // A later live view still appends at the tail.
    const live = transcript.merge({
      conversation,
      docs: {},
      entries: [entry(200), entry(201), entry(202)],
      before: 199 as never,
    });
    expect(live.items.at(-1)).toMatchObject({ kind: "entry", entry: { id: 202 } });
    expect(transcript.resume).toEqual({ from: 203 });
  });

  it("applies chord deltas the client receives", () => {
    const op: shared.Op = ["s", ["a"], 1];
    expect(() => shared.assertValidOp(op)).not.toThrow();
    expect(shared.applyImmutable({ a: 0, b: 2 }, [op])).toEqual({ a: 1, b: 2 });
  });
});

it("clamps per-field model limits and fits a real PNG through the image seam", async () => {
  expect(
    imagePayloadSize({
      text: "unbounded",
      content: [
        { type: "image_url", image_url: { url: "data:image/jpeg;base64,YQ==" } },
        { type: "image", source: { type: "base64", data: "Yg==" } },
      ],
    }).dataBytes,
  ).toBe(8);
  const limits = fitLimits();
  expect(limits).toEqual({ maxWidth: 1568, maxHeight: 1568, maxBytes: 1048576 });
  expect(
    fitLimits({ ...goModels()[0]!, inputLimits: { images: { resize: { maxWidth: 500 } } } }),
  ).toEqual({
    ...limits,
    maxWidth: 500,
  });
  const bytes = Uint8Array.from(
    atob(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    ),
    (c) => c.charCodeAt(0),
  );
  expect((await fitImage(bytes, "image/png", limits, createCloudflarePiImages())).kind).toBe(
    "fitted",
  );
});
