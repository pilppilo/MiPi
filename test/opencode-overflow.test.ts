import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { Harness } from "@earendil-works/pi-durable";
import { expect, it } from "vitest";
import { createHarnessOptions } from "../src/agent/composition.ts";
import { guardedStream } from "../src/agent/pi/models.ts";
import { ctx, inObject } from "./reminder-agent.ts";

const OPEN_CODE_GO_OVERFLOW =
  '400: {"param":null,"type":"invalid_request_error","code":"invalid_request_error","message":"Upstream request failed: [invalid_request_error] decoded body exceeds 50331648 bytes (request_id: gw-ede9672ddf8c-33635dd)"}';

it("compacts on the OpenCode Go byte limit and retries generation once with less history", async () => {
  await inObject(async (openStorage) => {
    const faux = fauxProvider();
    const provider = faux.provider;
    const generations: string[] = [];
    const requestOrder: string[] = [];
    const summary = "Summary of the older turns.";
    faux.setResponses([
      ...Array.from({ length: 3 }, () => fauxAssistantMessage([fauxText("Earlier reply.")])),
      ({ messages }) => {
        requestOrder.push("overflow");
        generations.push(JSON.stringify(messages));
        return fauxAssistantMessage([], {
          stopReason: "error",
          errorMessage: OPEN_CODE_GO_OVERFLOW,
        });
      },
      () => {
        requestOrder.push("summary");
        return fauxAssistantMessage([fauxText(summary)]);
      },
      ({ messages }) => {
        requestOrder.push("retry");
        generations.push(JSON.stringify(messages));
        return fauxAssistantMessage([fauxText("Recovered after compaction.")]);
      },
    ]);
    const models = createModels();
    models.setProvider({
      ...provider,
      stream: (model, context, options) =>
        guardedStream(model, "fixture-key", options?.signal, () =>
          provider.stream(model, context, options),
        ),
      streamSimple: (model, context, options) =>
        guardedStream(model, "fixture-key", options?.signal, () =>
          provider.streamSimple(model, context, options),
        ),
    });
    const options = createHarnessOptions({
      models,
      model: { provider: "faux", modelId: "faux-1" },
    });
    const settings = typeof options.settings === "function" ? options.settings() : options.settings;
    const harness = await Harness.open(
      await openStorage(),
      { ...options, settings: { ...settings, compaction: { keepRecentTokens: 40 } } },
      ctx,
    );
    try {
      const conversation = await harness.root(ctx);
      const ask = async (content: string) =>
        (await conversation.submit({ type: "input", content }, ctx)).wait(ctx);
      for (let turn = 0; turn < 3; turn += 1) {
        await ask(`Turn ${turn}: ${"Earlier history to summarize. ".repeat(150)}`);
        await harness.waitForIdle(ctx);
      }
      await ask("What did we cover?");
      await harness.waitForIdle(ctx);

      expect(requestOrder).toEqual(["overflow", "summary", "retry"]);
      const [overflowed, retried] = generations;
      expect(retried).toContain(summary);
      const encoder = new TextEncoder();
      expect(encoder.encode(retried).byteLength).toBeLessThan(
        encoder.encode(overflowed).byteLength,
      );
      const { items } = await conversation.entries({ order: "descending" }, 10, undefined, ctx);
      expect(items.flatMap(({ model }) => model ?? [])).toContainEqual(
        expect.objectContaining({
          role: "assistant",
          content: [expect.objectContaining({ type: "text", text: "Recovered after compaction." })],
        }),
      );
    } finally {
      await harness.close(ctx);
    }
  });
});
