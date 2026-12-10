import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createGoModels,
  getSupportedThinkingLevels,
  MODEL_PROVIDER,
  ProviderRuntime,
} from "../src/agent/pi/models.ts";

test("OpenCode Muse requests send the owner identity and the selected reasoning effort", async () => {
  const identifier = "opaque-test-owner";
  const apiKey = "test-opencode-key";
  const ember = "muse-ember-1.1-free";
  const models = createGoModels(() => apiKey, undefined, identifier);
  const runtime = new ProviderRuntime(models, undefined, identifier);
  runtime.apply({
    providers: [
      {
        kind: "custom",
        id: "proxy",
        name: "Proxy",
        api: "openai-responses",
        baseUrl: "https://proxy.example/v1",
        enabled: true,
      },
    ],
    models: [MODEL_PROVIDER, "proxy"].map((provider) => ({
      kind: "custom",
      provider,
      id: ember,
      name: "Muse Ember 1.1 Free",
      contextWindow: 128_000,
      maxTokens: 16_000,
      reasoning: false,
      input: ["text"],
    })),
  });
  const savedEmber = models.getModel(MODEL_PROVIDER, ember)!;
  assert.deepEqual(getSupportedThinkingLevels(savedEmber), [
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ]);

  const cases = [
    [MODEL_PROVIDER, ember, "xhigh", identifier],
    [MODEL_PROVIDER, ember, "max", identifier],
    [MODEL_PROVIDER, "muse-spark-1.2-contributor", "high", identifier],
    [MODEL_PROVIDER, "gpt-6-luna", "high", undefined],
    ["proxy", ember, undefined, undefined],
  ] as const;
  for (const [index, [provider, id, reasoning, expectedIdentifier]] of cases.entries()) {
    const model = models.getModel(provider, id)!;
    const reply = await models.completeSimple(
      model,
      { messages: [{ role: "user", content: "hello", timestamp: 0 }] },
      {
        apiKey,
        sessionId: "conversation-" + index,
        reasoning,
        maxRetries: 0,
        fetch: async (input, init) => {
          const url = new URL(String(input));
          assert.equal(
            url.pathname,
            provider === "proxy" ? "/v1/responses" : "/inference/go/openai/v1/responses",
          );
          const body = JSON.parse(String(init?.body));
          assert.equal(body.safety_identifier, expectedIdentifier);
          if (expectedIdentifier !== undefined) assert.equal(body.reasoning.effort, reasoning);
          return Response.json({ error: { message: "checked payload" } }, { status: 400 });
        },
      },
    );
    assert.match(reply.errorMessage ?? "", /checked payload/);
  }
});
