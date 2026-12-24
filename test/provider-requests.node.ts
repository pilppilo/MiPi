import assert from "node:assert/strict";
import { test } from "node:test";
import { createProviders } from "../src/agent/providers.ts";
import { opencodeGoExtension } from "../src/extensions/optional/opencode-go/index.ts";
import {
  createGoModels,
  getSupportedThinkingLevels,
  MODEL_PROVIDER,
  parseDiscoveredModels,
  ProviderRuntime,
} from "../src/agent/pi/models.ts";

test("OpenCode Muse requests send the owner identity and the selected reasoning effort", async () => {
  const ownerId = "test-owner";
  const apiKey = "test-opencode-key";
  const ember = "muse-ember-1.1-free";
  const owner = opencodeGoExtension.name;
  const registrations = opencodeGoExtension.providers!.map((registration) => ({
    owner,
    registration,
  }));
  const modelPayload = createProviders(registrations).modelPayload(ownerId);
  const models = createGoModels(() => apiKey, undefined, modelPayload);
  const runtime = new ProviderRuntime(models, undefined, modelPayload);
  const efforts = ["minimal", "low", "medium", "high", "xhigh", "max"];
  const [discovered] = parseDiscoveredModels(
    {
      data: [
        {
          id: ember,
          name: "Muse Ember 1.1 Free",
          capabilities: { reasoning: { supported: true, effort: efforts } },
          recommended_api: "responses",
          api: { responses: { base_url: "https://opencode.ai/inference/go/openai/v1" } },
        },
      ],
    },
    MODEL_PROVIDER,
  );
  assert.ok(discovered);
  const { contextWindow, maxTokens, reasoning, input } = discovered;
  assert.ok(contextWindow && maxTokens && reasoning && input);
  const emberSettings = { ...discovered, contextWindow, maxTokens, reasoning, input };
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
    models: [
      { ...emberSettings, kind: "custom", provider: MODEL_PROVIDER },
      {
        ...emberSettings,
        kind: "custom",
        provider: "proxy",
        reasoning: false,
        supportedThinkingLevels: ["off"],
      },
    ],
  });
  const addedEmber = models.getModel(MODEL_PROVIDER, ember)!;
  assert.deepEqual(getSupportedThinkingLevels(addedEmber), efforts);
  assert.deepEqual(getSupportedThinkingLevels(models.getModel("proxy", ember)!), ["off"]);

  let museIdentifier: string | undefined;
  const cases = [
    [MODEL_PROVIDER, ember, "xhigh", true],
    [MODEL_PROVIDER, ember, "max", true],
    [MODEL_PROVIDER, "muse-ember-1.1", "high", true],
    [MODEL_PROVIDER, "gpt-6-luna", "high", false],
    ["proxy", ember, undefined, false],
  ] as const;
  for (const [index, [provider, id, reasoning, expectsIdentifier]] of cases.entries()) {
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
          const body = JSON.parse(String(init?.body)) as {
            safety_identifier?: string;
            reasoning?: { effort: string };
          };
          if (expectsIdentifier) {
            assert.ok(body.safety_identifier);
            assert.match(body.safety_identifier, /^[a-f0-9]{64}$/);
            assert.equal(body.reasoning?.effort, reasoning);
            museIdentifier ??= body.safety_identifier;
            assert.equal(body.safety_identifier, museIdentifier);
          } else {
            assert.equal(body.safety_identifier, undefined);
          }
          return Response.json({ error: { message: "checked payload" } }, { status: 400 });
        },
      },
    );
    assert.match(reply.errorMessage ?? "", /checked payload/);
  }
});

test("a custom Gemini model with no version in its ID gets a thinking level, as the catalog says (MIPI-186)", async () => {
  const models = createGoModels(() => "test-key");
  const runtime = new ProviderRuntime(models);
  const custom = (id: string) =>
    ({
      kind: "custom",
      provider: "gemini-proxy",
      id,
      name: id,
      contextWindow: 1_000_000,
      maxTokens: 65_536,
      reasoning: true,
      supportedThinkingLevels: ["low", "high"],
      input: ["text"],
    }) as const;
  runtime.apply({
    providers: [
      {
        kind: "custom",
        id: "gemini-proxy",
        name: "Gemini proxy",
        api: "google-generative-ai",
        baseUrl: "https://proxy.example/v1beta",
        enabled: true,
      },
    ],
    models: [
      custom("gemini-helium"),
      custom("google/gemini-helium"),
      custom("gemini-2.5-flash"),
      custom("someones-own-model"),
    ],
  });
  const thinking = async (id: string) => {
    let sent: { thinkingLevel?: string; thinkingBudget?: number } | undefined;
    await models.completeSimple(
      models.getModel("gemini-proxy", id)!,
      { messages: [{ role: "user", content: "hello", timestamp: 0 }] },
      {
        apiKey: "test-key",
        reasoning: "high",
        maxRetries: 0,
        fetch: async (_input, init) => {
          const body = JSON.parse(String(init?.body)) as {
            generationConfig?: { thinkingConfig?: typeof sent };
          };
          sent = body.generationConfig?.thinkingConfig;
          return Response.json({ error: { message: "checked payload" } }, { status: 400 });
        },
      },
    );
    return sent;
  };
  // OpenRouter's catalog has the prefixed ID too, for another API: that one must not decide.
  for (const id of ["gemini-helium", "google/gemini-helium"]) {
    const helium = await thinking(id);
    assert.equal(helium?.thinkingLevel, "HIGH", id);
    assert.equal(helium?.thinkingBudget, undefined, id);
  }
  // A model the catalog gives a budget keeps it, and one it doesn't know is left to pi-ai.
  assert.equal((await thinking("gemini-2.5-flash"))?.thinkingLevel, undefined);
  assert.equal(models.getModel("gemini-proxy", "someones-own-model")?.compat, undefined);
});

test("a hand-added model with no price records its use at its provider's catalog price (MIPI-189)", async () => {
  const id = "deepseek-v4.1-flash-fast";
  const models = createGoModels(() => "test-key");
  // As on staging: added by hand before pi-ai shipped the ID, so Go's chosen list leaves it out.
  new ProviderRuntime(models).apply({
    providers: [
      {
        kind: "builtin",
        id: MODEL_PROVIDER,
        enabled: true,
        chosenModels: ["deepseek-v4.1-flash"],
      },
    ],
    models: [
      {
        kind: "custom",
        provider: MODEL_PROVIDER,
        id,
        name: "Added by hand",
        api: "openai-completions",
        contextWindow: 128_000,
        maxTokens: 16_000,
        reasoning: false,
        input: ["text"],
      },
    ],
  });
  const chunk = (choice: object, more: object = {}) =>
    `data: ${JSON.stringify({ id: "r", object: "chat.completion.chunk", created: 0, model: id, choices: [{ index: 0, ...choice }], ...more })}\n\n`;
  const reply = await models.completeSimple(
    models.getModel(MODEL_PROVIDER, id)!,
    { messages: [{ role: "user", content: "hello", timestamp: 0 }] },
    {
      apiKey: "test-key",
      maxRetries: 0,
      fetch: async () =>
        new Response(
          chunk({ delta: { role: "assistant", content: "hi" }, finish_reason: null }) +
            chunk(
              { delta: {}, finish_reason: "stop" },
              {
                usage: {
                  prompt_tokens: 1_000_000,
                  completion_tokens: 100_000,
                  total_tokens: 1_100_000,
                },
              },
            ) +
            "data: [DONE]\n\n",
          { headers: { "content-type": "text/event-stream" } },
        ),
    },
  );
  assert.equal(reply.errorMessage, undefined);
  assert.equal(reply.usage.totalTokens, 1_100_000);
  const { input, output } = models.getModel(MODEL_PROVIDER, id)!.cost;
  assert.ok(input > 0 && output > 0);
  assert.ok(Math.abs(reply.usage.cost.total - (input + output / 10)) < 1e-9);
});
