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
    [MODEL_PROVIDER, "muse-spark-1.2-contributor", "high", true],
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

test("DeepSeek Flash resolves once with the same picker efforts, compat and body after a catalog collision", async () => {
  const id = "deepseek-v4.1-flash";
  const provider = MODEL_PROVIDER;
  const models = createGoModels(() => "fake-key");
  const runtime = new ProviderRuntime(models);
  const saved = {
    kind: "custom",
    provider,
    id,
    api: "openai-completions",
    name: "My Flash",
    reasoning: true,
    contextWindow: 128000,
    maxTokens: 16000,
    input: ["text"],
  } as const;
  for (const chosenModels of [[], [id], undefined]) {
    runtime.apply({
      providers: [{ kind: "builtin", id: provider, enabled: true, chosenModels }],
      models: [saved],
    });
    assert.equal(runtime.models(provider)?.filter((model) => model.id === id).length, 1);
    const model = models.getModel(provider, id)!;
    assert.deepEqual(getSupportedThinkingLevels(model), ["low", "high", "max"]);
    assert.equal(model.name, saved.name);
    for (const reasoning of ["low", "high", "max"] as const) {
      const reply = await models.completeSimple(
        model,
        { messages: [{ role: "user", content: "hello", timestamp: 0 }] },
        {
          apiKey: "fake-opencode-key",
          reasoning,
          maxRetries: 0,
          fetch: async (url, init) => {
            assert.equal(new URL(String(url)).pathname, "/inference/go/openai/v1/chat/completions");
            const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
            assert.equal(body.model, id);
            assert.equal(body.reasoning_effort, reasoning);
            assert.deepEqual(body.thinking, { type: "enabled" });
            assert.equal(body.max_tokens, saved.maxTokens);
            assert.equal(body.max_completion_tokens, undefined);
            return Response.json(
              { error: { message: "checked DeepSeek payload" } },
              { status: 400 },
            );
          },
        },
      );
      assert.match(reply.errorMessage ?? "", /checked DeepSeek payload/);
    }
  }
});

test("a saved custom model retains its default API and endpoint across a catalog collision", () => {
  const provider = MODEL_PROVIDER;
  const id = "gpt-5.6-luna";
  const models = createGoModels(() => "fake-key");
  const runtime = new ProviderRuntime(models);
  assert.equal(models.getModel(provider, id)?.api, "openai-responses");
  runtime.apply({
    providers: [{ kind: "builtin", id: provider, enabled: true, chosenModels: [id] }],
    models: [
      {
        kind: "custom",
        provider,
        id,
        name: "Saved Luna",
        reasoning: true,
        contextWindow: 128000,
        maxTokens: 16000,
        input: ["text"],
      },
    ],
  });
  assert.equal(runtime.models(provider)?.filter((model) => model.id === id).length, 1);
  const saved = models.getModel(provider, id);
  assert.equal(saved?.name, "Saved Luna");
  assert.equal(saved?.api, "anthropic-messages");
  assert.equal(saved?.baseUrl, "https://opencode.ai/inference/go/anthropic");
});

test("discovery preserves the provider's literal off/none token in a saved catalog override", async () => {
  const id = "gpt-5.6-luna";
  const provider = MODEL_PROVIDER;
  const models = createGoModels(() => "fake-key");
  const runtime = new ProviderRuntime(models);
  for (const off of ["off", "none"] as const) {
    const [found] = parseDiscoveredModels(
      {
        data: [{ id, capabilities: { reasoning: { supported: true, effort: [off, "high"] } } }],
      },
      provider,
    );
    assert.equal(found?.publishedEfforts?.off, off);
    runtime.apply({
      providers: [],
      models: [
        {
          kind: "override",
          provider,
          modelId: id,
          thinkingLevelMap: found?.publishedEfforts,
        },
      ],
    });
    const model = models.getModel(provider, id)!;
    assert.deepEqual(getSupportedThinkingLevels(model), ["off", "high"]);
    const reply = await models.completeSimple(
      model,
      { messages: [{ role: "user", content: "hello", timestamp: 0 }] },
      {
        apiKey: "fake-opencode-key",
        maxRetries: 0,
        fetch: async (_url, init) => {
          const body = JSON.parse(String(init?.body)) as { reasoning?: { effort: string } };
          assert.equal(body.reasoning?.effort, off);
          return Response.json({ error: { message: "checked literal effort" } }, { status: 400 });
        },
      },
    );
    assert.match(reply.errorMessage ?? "", /checked literal effort/);
  }
});
