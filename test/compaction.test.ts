// Adapted from pi-pocket test/compaction-budget.test.ts @ 2f060f2, MIT © 2026 Tanner Middleton (see LICENSES/pi-pocket.txt)
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  type FauxResponseFactory,
  fauxText,
  fauxThinking,
} from "@earendil-works/pi-ai/providers/faux";
import { configure, DEFAULT_COMPACTION_POLICY, Harness } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { createHarnessOptions } from "../src/agent/composition.ts";
import {
  compactionSettings,
  conversationCompaction,
  summaryReserve,
} from "../src/agent/pi/compaction.ts";
import { DEFAULT_MODEL_ID, goModels, MODEL_PROVIDER } from "../src/agent/pi/models.ts";
import type { CompactionPolicy } from "../src/agent/pi/shared.ts";
import { AgentDoc } from "../src/agent/pi/durable.ts";
import { configureModel } from "../src/agent/settings.ts";
import { ctx, inObject } from "./reminder-agent.ts";

const model = (id: string, contextWindow: number, maxTokens: number) => ({
  provider: "test",
  id,
  contextWindow,
  maxTokens,
});

describe("summary reserve", () => {
  it("keeps room for each model's summary, within a quarter of its window and 32,768", () => {
    // Pi Pocket's session that could no longer compact: 13,107 tokens was too few, 26,214 is enough.
    expect(summaryReserve(model("claude-opus-5-5", 200_000, 32_768))).toBe(32_768);
    expect(summaryReserve(model("claude-sonnet-4", 128_000, 16_384))).toBe(20_480);
    expect(summaryReserve(model("gpt-6-sol", 272_000, 128_000))).toBe(32_768);
    // A small window keeps most of itself for the conversation, and never less than Pi Durable's default.
    expect(summaryReserve(model("small", 80_000, 32_768))).toBe(20_000);
    expect(summaryReserve(model("tiny", 32_000, 8_192))).toBe(
      DEFAULT_COMPACTION_POLICY.reserveTokens,
    );
    expect(summaryReserve(model("unknown", 0, 0))).toBe(DEFAULT_COMPACTION_POLICY.reserveTokens);
  });

  it("gives MiPi's default model the 32,768 cap", () => {
    const deepseek = goModels().find(({ id }) => id === DEFAULT_MODEL_ID);
    expect(deepseek).toMatchObject({ provider: MODEL_PROVIDER, contextWindow: 1_000_000 });
    expect(summaryReserve(deepseek!)).toBe(32_768);
  });

  it("keys the overrides by provider/modelId and applies them to the harness", () => {
    expect(compactionSettings([model("a", 200_000, 32_768)])).toEqual({
      modelOverrides: { "test/a": { reserveTokens: 32_768 } },
    });

    const options = createHarnessOptions().settings;
    const harnessSettings = typeof options === "function" ? options() : options;
    const harness = harnessSettings?.compaction?.modelOverrides;
    expect(harness?.[`${MODEL_PROVIDER}/${DEFAULT_MODEL_ID}`]).toEqual({ reserveTokens: 32_768 });
    expect(Object.keys(harness ?? {})).toHaveLength(goModels().length);
  });
});

/** MiPi's harness on two models of one size, whose automatic reserve is 20,000: compaction starts above 60,000 tokens. */
async function openAgent(
  storage: Parameters<typeof Harness.open>[0],
  compaction: Partial<CompactionPolicy> = {},
) {
  const size = { contextWindow: 80_000, maxTokens: 64_000, reasoning: true };
  const faux = fauxProvider({
    models: [
      { id: "one", ...size },
      { id: "two", ...size },
    ],
  });
  const models = createModels();
  models.setProvider(faux.provider);
  const first = { provider: "faux", modelId: "one" };
  const options = createHarnessOptions({
    models,
    model: first,
    modelDefaults: () => ({
      compaction: { keepRecentTokens: 40, backgroundTokens: 0, ...compaction },
    }),
  });
  const harness = await Harness.open(storage, { ...options, onWake: () => {} }, ctx);
  const chat = await harness.root(ctx);
  /** The summary requests, and the messages of the last ordinary one. */
  const summaries: { maxTokens: number | undefined; reasoning: unknown; model: string }[] = [];
  let last = "";
  const answer: FauxResponseFactory = ({ messages }, request, _state, model) => {
    // Only Pi Durable's summary requests turn the cache off.
    if (request?.cacheRetention !== "none") {
      last = JSON.stringify(messages);
      return fauxAssistantMessage([fauxText("Reply.")]);
    }
    const { maxTokens, reasoning } = request;
    summaries.push({ maxTokens, reasoning, model: model.id });
    // As a provider does: more than the cap allows is cut off. 30,000 tokens is more than any reserve of MiPi's gave.
    return maxTokens !== undefined && maxTokens < 30_000
      ? fauxAssistantMessage([fauxThinking("Thinking…")], { stopReason: "length" })
      : fauxAssistantMessage([fauxThinking("Thinking…"), fauxText("SUMMARY of the older turns.")]);
  };
  faux.setResponses(Array.from({ length: 20 }, () => answer));
  /** Sends about `tokens` tokens, and gives how the run ended. */
  const send = async (tokens: number) => {
    const content = "word".repeat(tokens);
    const { status } = await (await chat.submit({ type: "input", content }, ctx)).wait(ctx);
    await harness.waitForIdle(ctx);
    return status;
  };
  return { harness, chat, models, first, summaries, send, lastRequest: () => last };
}

describe("compaction on a real harness", () => {
  it("puts no cap on a summary at high thinking, and the conversation goes on (pi #13546)", async () => {
    await inObject(async (openStorage) => {
      const agent = await openAgent(await openStorage());
      try {
        await agent.harness.commit(
          (tx) => configure(tx, agent.chat.id, { thinkingLevel: "high" }),
          ctx,
        );
        for (let turn = 0; turn < 3; turn += 1) expect(await agent.send(22_000)).toBe("done");
        expect(agent.summaries).toEqual([
          { maxTokens: undefined, reasoning: "high", model: "one" },
        ]);
        expect(agent.lastRequest()).toContain("SUMMARY of the older turns.");
        expect(await agent.send(10)).toBe("done");
        expect(agent.lastRequest()).toContain("SUMMARY of the older turns.");
        expect(agent.summaries).toHaveLength(1);
      } finally {
        await agent.harness.close(ctx);
      }
    });
  });

  it.each<[string, { global?: number; own?: number }, number, boolean]>([
    ["the automatic reserve, below it", {}, 21_000, false],
    ["the automatic reserve, above it", {}, 31_000, true],
    ["a larger global reserve", { global: 40_000 }, 21_000, true],
    ["a smaller global reserve", { global: 2_000 }, 31_000, false],
    ["a larger reserve of the conversation's own", { own: 40_000 }, 21_000, true],
    ["a smaller reserve of the conversation's own", { own: 2_000 }, 31_000, false],
    ["the conversation's own over a global one", { global: 40_000, own: 2_000 }, 31_000, false],
  ])("compacts by %s", async (_name, { global, own }, tokens, compacts) => {
    await inObject(async (openStorage) => {
      const agent = await openAgent(
        await openStorage(),
        global === undefined ? {} : { reserveTokens: global },
      );
      try {
        if (own !== undefined) {
          const compaction = conversationCompaction({ reserveTokens: own }, agent.first);
          await agent.harness.commit((tx) => configure(tx, agent.chat.id, { compaction }), ctx);
        }
        for (let turn = 0; turn < 2; turn += 1) expect(await agent.send(tokens)).toBe("done");
        expect(agent.summaries.length > 0).toBe(compacts);
      } finally {
        await agent.harness.close(ctx);
      }
    });
  });

  it("takes a conversation's own reserve along to another model", async () => {
    await inObject(async (openStorage) => {
      const agent = await openAgent(await openStorage());
      const { harness, chat, models, first } = agent;
      try {
        await harness.commit(async (tx) => {
          await configure(tx, chat.id, {
            compaction: conversationCompaction({ reserveTokens: 40_000 }, first),
          });
          await configureModel(tx, chat.id, models.getModel("faux", "two")!);
        }, ctx);
        const stored = await harness.commit(
          async (tx) =>
            JSON.stringify((await tx.doc(AgentDoc, chat.id)).compaction?.modelOverrides),
          ctx,
        );
        expect(JSON.parse(stored!)).toEqual({ "faux/two": { reserveTokens: 40_000 } });
        for (let turn = 0; turn < 2; turn += 1) expect(await agent.send(21_000)).toBe("done");
        // Above 40,000 tokens but below 60,000: the automatic reserve of the new model wouldn't have compacted.
        expect(agent.summaries).toMatchObject([{ model: "two" }]);
      } finally {
        await harness.close(ctx);
      }
    });
  });
});
