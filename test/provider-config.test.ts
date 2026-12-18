import { describe, expect, it } from "vitest";
import { ModelList } from "../src/agent/model-list.ts";
import { compactionSettings, summaryReserve } from "../src/agent/pi/compaction.ts";
import {
  BUILTIN_PROVIDERS,
  builtinApis,
  catalogModels,
  createGoModels,
  DEFAULT_MODEL_ID,
  getSupportedThinkingLevels,
  goModels,
  MODEL_PROVIDER,
  ProviderRuntime,
  testProviderConnection,
} from "../src/agent/pi/models.ts";
import {
  type ConfigContext,
  deleteModel,
  deleteProvider,
  EMPTY_PROVIDER_CONFIG,
  refusedProvider,
  saveModel,
  saveProvider,
  storedForm,
  storedProviderConfig,
} from "../src/agent/provider-config.ts";
import {
  type ModelListSource,
  ProviderUsageCache,
  type UsageSource,
} from "../src/agent/providers.ts";
import {
  InvalidClientCommand,
  type ModelSetting,
  parseClientCommand,
  parseModelSetting,
  parseProviderSetting,
  type ProviderConfig,
  PROVIDER_APIS,
  type ProviderSetting,
} from "../src/protocol.ts";
import { goModelListSource } from "../src/extensions/optional/opencode-go/models.ts";
import { goUsageSource } from "../src/extensions/optional/opencode-go/usage.ts";
import { RedirectRefused } from "../src/lib/fetch-no-redirect.ts";
import { providerTestResult } from "../src/agent/providers.ts";

const gateway: Extract<ProviderSetting, { kind: "custom" }> = {
  kind: "custom",
  id: "gateway",
  name: "My gateway",
  baseUrl: "https://llm.example.com/v1",
  api: "openai-completions",
  headers: { "X-Team": "home" },
  enabled: true,
};

const gatewayModel: Extract<ModelSetting, { kind: "custom" }> = {
  kind: "custom",
  provider: "gateway",
  id: "big-model",
  name: "Big Model",
  contextWindow: 400_000,
  maxTokens: 20_000,
  reasoning: true,
  supportedThinkingLevels: ["off", "low", "high", "max"],
  input: ["text", "image"],
  cost: { input: 1, output: 4, cacheRead: 0.1, cacheWrite: 0 },
};

const context = (overrides: Partial<ConfigContext> = {}): ConfigContext => ({
  ownHosts: ["mipi.example.dev"],
  protectedRefs: [
    {
      ref: { provider: MODEL_PROVIDER, modelId: DEFAULT_MODEL_ID },
      name: "the lane's default model",
    },
  ],
  defaultOn: new Set([MODEL_PROVIDER]),
  ...overrides,
});

/** Every built-in provider has a key binding unless `readEnv` says otherwise: an unkeyed one lists nothing (MIPI-93). */
const keyed: (name: string) => string | undefined = (name) =>
  name.endsWith("_API_KEY") ? "test-binding" : undefined;
const runtime = (readEnv: (name: string) => string | undefined = keyed) => {
  const models = createGoModels(readEnv);
  return { models, providers: new ProviderRuntime(models) };
};
/** DeepSeek turned on with every catalog model chosen. */
const deepseekAll = {
  kind: "builtin" as const,
  id: "deepseek",
  enabled: true,
  chosenModels: catalogModels("deepseek").map(({ id }) => id),
};

/** Past the usage cache's five minutes. */
const USAGE_LATER = 10 * 60_000;

const goWith = (load: () => Promise<string[]>): ModelListSource => ({
  ...goModelListSource(() => undefined),
  liveIds: load,
});

describe("provider settings: validation", () => {
  it("accepts a custom HTTPS provider and refuses unsafe endpoints", () => {
    expect(refusedProvider(gateway, [])).toBeUndefined();
    const at = (baseUrl: string) => refusedProvider({ ...gateway, baseUrl }, ["mipi.example.dev"]);
    expect(at("http://llm.example.com/v1")).toBe("baseUrl must use https");
    expect(at("https://user:pw@llm.example.com/v1")).toContain("username or password");
    expect(at("https://10.0.0.8/v1")).toContain("IP addresses");
    expect(at("https://[::1]/v1")).toContain("IP addresses");
    expect(at("https://localhost/v1")).toContain("single-label");
    expect(at("https://box.internal/v1")).toContain("local and internal");
    expect(at("https://mipi.example.dev/v1")).toContain("own address");
    expect(at("https://llm.example.com/v1?key=1")).toContain("query");
    expect(at("not a url")).toBe("baseUrl is not a URL");
  });

  it("refuses authentication and framing headers in a non-secret header map", () => {
    for (const name of [
      "Authorization",
      "x-api-key",
      "X-Auth-Token",
      "Cookie",
      "Host",
      "x-goog-api-key",
    ]) {
      expect(refusedProvider({ ...gateway, headers: { [name]: "v" } }, [])).toContain(
        `Header ${name} is refused`,
      );
    }
    expect(refusedProvider({ ...gateway, headers: { "X-Bearer": "v" } }, [])).toContain(
      "Header X-Bearer is refused",
    );
    expect(refusedProvider({ ...gateway, headers: { "OpenAI-Organization": "org" } }, [])).toBe(
      undefined,
    );
  });

  it("refuses a custom provider with a built-in id, and an unknown built-in", () => {
    expect(refusedProvider({ ...gateway, id: "anthropic" }, [])).toContain("built-in provider");
    expect(refusedProvider({ kind: "builtin", id: "nope", enabled: true }, [])).toContain(
      "not one of pi-ai's providers",
    );
    expect(refusedProvider({ kind: "builtin", id: "anthropic", enabled: true }, [])).toBe(
      undefined,
    );
  });

  it("refuses API key fields and malformed settings on the socket", () => {
    const send = (command: Record<string, unknown>) =>
      parseClientCommand(JSON.stringify({ requestId: "r", ...command }));
    expect(() =>
      send({ type: "provider.save", provider: { ...gateway, apiKey: "sk-123" } }),
    ).toThrow("API keys are not sent over the session socket");
    expect(() =>
      send({ type: "model.save", model: { ...gatewayModel, api_key: "sk-123" } }),
    ).toThrow(InvalidClientCommand);
    expect(() =>
      send({ type: "provider.save", provider: { ...gateway, accessToken: "t" } }),
    ).toThrow("can't carry accessToken");
    expect(() =>
      send({ type: "provider.save", provider: { ...gateway, headers: { "Bad Name": "v" } } }),
    ).toThrow("not a header name");
    expect(() =>
      send({ type: "provider.save", provider: { ...gateway, headers: { "X-A": "a\r\nB: c" } } }),
    ).toThrow("one line");
    expect(() =>
      send({ type: "provider.save", provider: { ...gateway, id: "Has Space" } }),
    ).toThrow("lowercase");
    // A key or an unknown field beside the setting, on the command itself, is refused too, never dropped.
    expect(() => send({ type: "provider.save", provider: gateway, apiKey: "sk-123" })).toThrow(
      "A command can't carry apiKey",
    );
    expect(() => send({ type: "model.save", model: gatewayModel, token: "t" })).toThrow(
      "can't carry token",
    );
    expect(() => send({ type: "model.delete", provider: "a", modelId: "b", extra: 1 })).toThrow(
      "unknown field: extra",
    );
    // An empty effort map changes nothing, so it doesn't count as an override.
    expect(() =>
      send({
        type: "model.save",
        model: { kind: "override", provider: "anthropic", modelId: "m", thinkingLevelMap: {} },
      }),
    ).toThrow("An override needs");
    // The owner's typos in values are the agent's to refuse (`refusedModel`): the frame itself is fine.
    expect(
      send({ type: "model.save", model: { ...gatewayModel, maxTokens: 500_000 } }),
    ).toMatchObject({ model: { maxTokens: 500_000 } });
    expect(() =>
      send({
        type: "model.save",
        model: { kind: "override", provider: "anthropic", modelId: "m" },
      }),
    ).toThrow("An override needs");
    expect(send({ type: "provider.save", provider: gateway })).toEqual({
      type: "provider.save",
      requestId: "r",
      provider: gateway,
    });
    expect(
      send({ type: "model.delete", provider: "openrouter", modelId: "vendor/model-1" }),
    ).toEqual({
      type: "model.delete",
      requestId: "r",
      provider: "openrouter",
      modelId: "vendor/model-1",
    });
  });

  it("reads stored settings back through the same checks", () => {
    const reports: unknown[] = [];
    const report = (error: unknown) => reports.push(error);
    const stored = storedForm({ providers: [gateway], models: [gatewayModel] });
    expect(storedProviderConfig(stored, [], report)).toEqual({
      providers: [gateway],
      models: [gatewayModel],
    });
    // A host MiPi answers on now, recorded after the provider was saved: left out with its models.
    expect(storedProviderConfig(stored, ["llm.example.com"], report)).toEqual(
      EMPTY_PROVIDER_CONFIG,
    );
    expect(storedProviderConfig({ providers: "nope" }, [], report)).toEqual(EMPTY_PROVIDER_CONFIG);
    // A model an older build let through (an API its provider doesn't stream) is left out, the rest kept.
    const wrongApi = { ...gatewayModel, provider: "anthropic", id: "x", api: "openai-completions" };
    expect(
      storedProviderConfig(
        storedForm({ providers: [gateway], models: [gatewayModel, wrongApi as ModelSetting] }),
        [],
        report,
      ),
    ).toEqual({ providers: [gateway], models: [gatewayModel] });
    expect(storedProviderConfig(undefined, [], report)).toEqual(EMPTY_PROVIDER_CONFIG);
    expect(reports).toHaveLength(3);
  });

  it("drops a chosen model pi-ai removed on read-back, keeping the provider and its custom models (MIPI-105)", () => {
    const reports: unknown[] = [];
    const go = {
      kind: "builtin" as const,
      id: MODEL_PROVIDER,
      enabled: true,
      chosenModels: [DEFAULT_MODEL_ID, "hy4-flash-free"],
    };
    const own = {
      ...gatewayModel,
      provider: MODEL_PROVIDER,
      id: "my-own",
      api: "openai-completions",
    };
    const read = storedProviderConfig(
      storedForm({ providers: [go], models: [own as ModelSetting] }),
      [],
      (error) => reports.push(error),
    );
    expect(read).toEqual({
      providers: [{ ...go, chosenModels: [DEFAULT_MODEL_ID] }],
      models: [own],
    });
    expect(String(reports)).toContain(`${MODEL_PROVIDER}/hy4-flash-free`);
    // Saving one stays refused.
    expect(refusedProvider(go, [])).toContain("not in pi-ai's catalog");
  });
});

describe("provider settings: changes and the default model", () => {
  it("saves, replaces and deletes a custom provider with its models", () => {
    let config = saveProvider(EMPTY_PROVIDER_CONFIG, gateway, context());
    config = saveModel(config, gatewayModel);
    config = saveProvider(config, { ...gateway, name: "Renamed" }, context());
    expect(config.providers).toEqual([{ ...gateway, name: "Renamed" }]);
    expect(deleteProvider(config, "gateway", context())).toEqual(EMPTY_PROVIDER_CONFIG);
  });

  it("refuses to take away the default model", () => {
    expect(() =>
      saveProvider(
        EMPTY_PROVIDER_CONFIG,
        { kind: "builtin", id: MODEL_PROVIDER, enabled: false },
        context(),
      ),
    ).toThrow("is the lane's default model: pick another default model first");

    let config = saveProvider(EMPTY_PROVIDER_CONFIG, gateway, context());
    config = saveModel(config, gatewayModel);
    const onGateway = context({
      protectedRefs: [
        { ref: { provider: "gateway", modelId: "big-model" }, name: "the agent's default model" },
      ],
    });
    expect(() =>
      deleteModel(config, { provider: "gateway", modelId: "big-model" }, onGateway),
    ).toThrow("gateway/big-model is the agent's default model");
    expect(() => deleteProvider(config, "gateway", onGateway)).toThrow("the agent's default model");
    expect(() => saveProvider(config, { ...gateway, enabled: false }, onGateway)).toThrow(
      "the agent's default model",
    );
    // With the default elsewhere, OpenCode Go can go too.
    expect(
      saveProvider(config, { kind: "builtin", id: MODEL_PROVIDER, enabled: false }, onGateway)
        .providers,
    ).toHaveLength(2);
    expect(
      deleteModel(config, { provider: "gateway", modelId: "big-model" }, context()).models,
    ).toEqual([]);
  });

  it("refuses a model's values with a reason: ranges, efforts, prices", () => {
    const config = saveProvider(EMPTY_PROVIDER_CONFIG, gateway, context());
    const refused = (model: ModelSetting) => () => saveModel(config, model);
    expect(refused({ ...gatewayModel, maxTokens: 500_000 })).toThrow(
      "maxTokens can't exceed contextWindow",
    );
    expect(refused({ ...gatewayModel, contextWindow: 0 })).toThrow("contextWindow must be from 1");
    expect(refused({ ...gatewayModel, contextWindow: 20_000_000 })).toThrow(
      "contextWindow must be from 1",
    );
    expect(refused({ ...gatewayModel, reasoning: false })).toThrow("supports only the off level");
    expect(
      refused({ ...gatewayModel, cost: { input: -1, output: 1, cacheRead: 0, cacheWrite: 0 } }),
    ).toThrow("cost must be dollars per million tokens");
    expect(
      refused({
        kind: "override",
        provider: MODEL_PROVIDER,
        modelId: DEFAULT_MODEL_ID,
        maxTokens: 0,
      }),
    ).toThrow("maxTokens must be from 1");
  });

  it("puts a custom model on a built-in provider only on an API that provider streams", () => {
    const on = (provider: string, api?: (typeof PROVIDER_APIS)[number]) =>
      saveModel(EMPTY_PROVIDER_CONFIG, {
        ...gatewayModel,
        provider,
        id: "custom-x",
        ...(api === undefined ? {} : { api }),
      });
    expect(builtinApis("anthropic")).toEqual(["anthropic-messages"]);
    expect(() => on("anthropic", "openai-completions")).toThrow(
      "anthropic streams anthropic-messages, not openai-completions",
    );
    expect(() => on("openrouter", "openai-responses")).toThrow(
      "openrouter streams anthropic-messages and openai-completions, not openai-responses",
    );
    expect(() => on("openrouter", "google-generative-ai")).toThrow("not google-generative-ai");
    for (const api of PROVIDER_APIS) expect(on(MODEL_PROVIDER, api).models).toHaveLength(1);
    expect(on("openrouter", "anthropic-messages").models).toHaveLength(1);

    // Left out, the API is the provider's first, with that API's endpoint.
    const { models, providers } = runtime();
    providers.apply({
      providers: [{ kind: "builtin", id: "anthropic", enabled: true }],
      models: on("anthropic").models,
    });
    expect(models.getModel("anthropic", "custom-x")).toMatchObject({
      api: "anthropic-messages",
      baseUrl: catalogModels("anthropic")[0]!.baseUrl,
    });
    // Each of OpenCode Go's APIs has its own endpoint, never an empty one.
    for (const api of PROVIDER_APIS) {
      providers.apply({ providers: [], models: on(MODEL_PROVIDER, api).models });
      const model = models.getModel(MODEL_PROVIDER, "custom-x")!;
      expect(model.baseUrl).toBe(catalogModels(MODEL_PROVIDER).find((m) => m.api === api)!.baseUrl);
      expect(model.baseUrl.length).toBeGreaterThan(0);
    }
  });

  it("checks models against the catalog: an override needs a catalog model, a custom model must not be one", () => {
    const catalog = goModels()[0]!;
    expect(() =>
      saveModel(EMPTY_PROVIDER_CONFIG, {
        ...gatewayModel,
        provider: MODEL_PROVIDER,
        id: catalog.id,
      }),
    ).toThrow("is in pi-ai's catalog: save an override instead");
    expect(() =>
      saveModel(EMPTY_PROVIDER_CONFIG, {
        kind: "override",
        provider: MODEL_PROVIDER,
        modelId: "nope",
        maxTokens: 10,
      }),
    ).toThrow("is not in pi-ai's catalog");
    expect(() =>
      saveModel(EMPTY_PROVIDER_CONFIG, {
        kind: "override",
        provider: MODEL_PROVIDER,
        modelId: catalog.id,
        maxTokens: catalog.contextWindow + 1,
      }),
    ).toThrow("maxTokens can't exceed contextWindow");
    expect(() => saveModel(EMPTY_PROVIDER_CONFIG, gatewayModel)).toThrow(
      "gateway is not a provider: add it first",
    );
    const override: ModelSetting = {
      kind: "override",
      provider: MODEL_PROVIDER,
      modelId: catalog.id,
      maxTokens: 1_000,
    };
    const saved = saveModel(EMPTY_PROVIDER_CONFIG, override);
    expect(saveModel(saved, { ...override, maxTokens: 2_000 }).models).toEqual([
      { ...override, maxTokens: 2_000 },
    ]);
  });
});

describe("provider settings: hot reload into the model registry", () => {
  it("uses the current Vault key for provider auth and probing, then falls back to the binding", async () => {
    const value = "test-provider-credential";
    let key: string | undefined = value;
    const models = createGoModels(
      (name) => (name === "OPENCODE_API_KEY" ? "binding-credential" : undefined),
      async () => key,
    );
    expect(await models.getAuth(MODEL_PROVIDER)).toMatchObject({
      auth: { apiKey: value },
      source: "vault",
    });
    const status = await testProviderConnection(
      models,
      MODEL_PROVIDER,
      undefined,
      async (url, init) => {
        expect(String(url)).toBe("https://opencode.ai/inference/go/v1/models");
        expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer ${value}`);
        // Workers refuse "error" (MIPI-92); a redirect is refused by hand.
        expect(init?.redirect).toBe("manual");
        return new Response(value, { status: 401, headers: { "X-Provider-Error": value } });
      },
    );
    expect(status).toBe(401);
    await expect(
      testProviderConnection(
        models,
        MODEL_PROVIDER,
        undefined,
        async () =>
          new Response(null, { status: 302, headers: { Location: "https://evil.example/" } }),
      ),
    ).rejects.toThrow(RedirectRefused);
    key = undefined;
    expect(await models.getAuth(MODEL_PROVIDER)).toMatchObject({
      auth: { apiKey: "binding-credential" },
      source: "OPENCODE_API_KEY",
    });
  });
  it("turns built-in providers on and off, and restores OpenCode Go's default", () => {
    const { models, providers } = runtime();
    expect(models.getProvider("anthropic")).toBeUndefined();
    providers.apply({
      providers: [{ kind: "builtin", id: "anthropic", enabled: true }],
      models: [],
    });
    // On, but nothing chosen yet (MIPI-93): no catalog flood.
    expect(models.getModels("anthropic")).toEqual([]);
    const two = catalogModels("anthropic")
      .slice(0, 2)
      .map(({ id }) => id);
    providers.apply({
      providers: [{ kind: "builtin", id: "anthropic", enabled: true, chosenModels: two }],
      models: [],
    });
    expect(models.getModels("anthropic").map(({ id }) => id)).toEqual(two);
    expect(providers.configured()).toEqual([
      { id: "anthropic", name: models.getProvider("anthropic")!.name },
    ]);

    providers.apply({
      providers: [
        { kind: "builtin", id: "anthropic", enabled: false },
        { kind: "builtin", id: MODEL_PROVIDER, enabled: false },
      ],
      models: [],
    });
    expect(models.getProvider("anthropic")).toBeUndefined();
    expect(models.getProvider(MODEL_PROVIDER)).toBeUndefined();
    expect(providers.models(MODEL_PROVIDER)).toBeUndefined();

    providers.apply(EMPTY_PROVIDER_CONFIG);
    expect(models.getModels(MODEL_PROVIDER).length).toBe(goModels().length);
    expect(models.getProvider("anthropic")).toBeUndefined();
  });

  it("registers a custom provider's models with its endpoint and headers, and removes it again", async () => {
    const { models, providers } = runtime();
    providers.apply({ providers: [gateway], models: [gatewayModel] });
    const model = models.getModel("gateway", "big-model")!;
    expect(model).toMatchObject({
      provider: "gateway",
      api: "openai-completions",
      baseUrl: "https://llm.example.com/v1",
      headers: { "X-Team": "home" },
      contextWindow: 400_000,
      maxTokens: 20_000,
      input: ["text", "image"],
      cost: { input: 1, output: 4, cacheRead: 0.1, cacheWrite: 0 },
    });
    expect(getSupportedThinkingLevels(model)).toEqual(["off", "low", "high", "max"]);
    expect(providers.isCustom("gateway", "big-model")).toBe(true);
    // Keyless until the vault keeps provider keys: configured, with no key.
    expect((await models.getAuth("gateway"))?.auth).toEqual({});

    providers.apply({ providers: [{ ...gateway, enabled: false }], models: [gatewayModel] });
    expect(models.getProvider("gateway")).toBeUndefined();
    providers.apply({ providers: [gateway], models: [] });
    expect(models.getModels("gateway")).toEqual([]);
    providers.apply(EMPTY_PROVIDER_CONFIG);
    expect(models.getProvider("gateway")).toBeUndefined();
    expect(providers.isCustom("gateway", "big-model")).toBe(false);
  });

  it("merges custom models and overrides into a built-in provider", () => {
    const { models, providers } = runtime();
    const catalog = goModels()[0]!;
    providers.apply({
      providers: [],
      models: [
        { ...gatewayModel, provider: MODEL_PROVIDER, id: "go-new-model", api: catalog.api },
        {
          kind: "override",
          provider: MODEL_PROVIDER,
          modelId: catalog.id,
          contextWindow: 50_000,
          maxTokens: 4_000,
          thinkingLevelMap: { high: null },
        },
      ],
    });
    const added = models.getModel(MODEL_PROVIDER, "go-new-model")!;
    expect(added.baseUrl).toBe(catalog.baseUrl);
    expect(added.headers).toBeUndefined();
    const overridden = models.getModel(MODEL_PROVIDER, catalog.id)!;
    expect(overridden).toMatchObject({ contextWindow: 50_000, maxTokens: 4_000 });
    expect(overridden.thinkingLevelMap?.high).toBeNull();
    expect(models.getModels(MODEL_PROVIDER)).toHaveLength(goModels().length + 1);

    providers.apply(EMPTY_PROVIDER_CONFIG);
    expect(models.getModel(MODEL_PROVIDER, "go-new-model")).toBeUndefined();
    expect(models.getModel(MODEL_PROVIDER, catalog.id)).toMatchObject({
      contextWindow: catalog.contextWindow,
      maxTokens: catalog.maxTokens,
    });
  });

  it("recomputes compaction reserves from custom and overridden limits", () => {
    const { models, providers } = runtime();
    const catalog = goModels().find(({ id }) => id === DEFAULT_MODEL_ID)!;
    const reserve = (provider: string, id: string) =>
      compactionSettings(models.getModels()).modelOverrides?.[`${provider}/${id}`]?.reserveTokens;
    expect(reserve(MODEL_PROVIDER, DEFAULT_MODEL_ID)).toBe(summaryReserve(catalog));

    providers.apply({
      providers: [gateway],
      models: [
        gatewayModel,
        {
          kind: "override",
          provider: MODEL_PROVIDER,
          modelId: DEFAULT_MODEL_ID,
          contextWindow: 80_000,
          maxTokens: 30_000,
        },
      ],
    });
    // 20,000 output tokens / 0.8 = 25,000, under the cap and a quarter of 400,000.
    expect(reserve("gateway", "big-model")).toBe(25_000);
    // A quarter of 80,000.
    expect(reserve(MODEL_PROVIDER, DEFAULT_MODEL_ID)).toBe(20_000);
  });
});

describe("provider settings: models by provider and id", () => {
  it("resolves the same id on two providers by provider, and a legacy id on the first", async () => {
    const { providers } = runtime();
    providers.apply({
      providers: [gateway],
      models: [{ ...gatewayModel, id: DEFAULT_MODEL_ID, name: "Gateway's copy" }],
    });
    const list = new ModelList(
      [goWith(async () => [DEFAULT_MODEL_ID])],
      fetch,
      undefined,
      providers,
    );
    expect(
      (await list.models()).models.map(({ provider, id, source }) => [provider, id, source]),
    ).toEqual([
      [MODEL_PROVIDER, DEFAULT_MODEL_ID, "builtin"],
      ["gateway", DEFAULT_MODEL_ID, "custom"],
    ]);
    await expect(
      list.require({ provider: "gateway", modelId: DEFAULT_MODEL_ID }),
    ).resolves.toMatchObject({
      provider: "gateway",
      name: "Gateway's copy",
    });
    await expect(list.require(DEFAULT_MODEL_ID)).resolves.toMatchObject({
      provider: MODEL_PROVIDER,
    });
    expect(list.providers()).toEqual([
      { id: MODEL_PROVIDER, name: "OpenCode Go" },
      { id: "gateway", name: "My gateway" },
    ]);
  });

  it("offers a custom model on a live-listed provider, and picks a configured provider without its live list", async () => {
    const { providers } = runtime();
    let fail = false;
    providers.apply({
      providers: [gateway],
      models: [gatewayModel, { ...gatewayModel, provider: MODEL_PROVIDER, id: "go-preview" }],
    });
    const list = new ModelList(
      [
        goWith(async () => {
          if (fail) throw new Error("offline");
          return [DEFAULT_MODEL_ID];
        }),
      ],
      fetch,
      undefined,
      providers,
    );
    const go = (await list.models()).models.filter(({ provider }) => provider === MODEL_PROVIDER);
    expect(go.map(({ id }) => id)).toEqual([DEFAULT_MODEL_ID, "go-preview"]);
    fail = true;
    // Go's list isn't read for a model on another provider, and the cached list still serves Go's.
    await expect(
      list.require({ provider: "gateway", modelId: "big-model" }),
    ).resolves.toMatchObject({
      contextWindow: 400_000,
    });
  });

  it("keeps every other provider in the pickers when one live list can't be read", async () => {
    const { providers } = runtime();
    providers.apply({
      providers: [gateway, deepseekAll],
      models: [gatewayModel, { ...gatewayModel, provider: MODEL_PROVIDER, id: "go-preview" }],
    });
    const list = new ModelList(
      [goWith(async () => Promise.reject(new Error("offline")))],
      fetch,
      undefined,
      providers,
    );
    const { models, failed } = await list.models();
    expect(failed).toEqual(["offline"]);
    // Go keeps the owner's own model; the gateway and DeepSeek are listed as usual.
    expect(
      models.filter(({ provider }) => provider === MODEL_PROVIDER).map(({ id }) => id),
    ).toEqual(["go-preview"]);
    expect(models.some(({ provider }) => provider === "gateway")).toBe(true);
    expect(models.filter(({ provider }) => provider === "deepseek")).toHaveLength(
      catalogModels("deepseek").length,
    );
    // A Go catalog model can't be picked while its list is unread, and says why.
    await expect(
      list.require({ provider: MODEL_PROVIDER, modelId: DEFAULT_MODEL_ID }),
    ).rejects.toThrow("offline");
    await expect(
      list.require({ provider: MODEL_PROVIDER, modelId: "go-preview" }),
    ).resolves.toMatchObject({
      id: "go-preview",
    });
  });

  it("drops a provider that a setting turned off, without reading its list", async () => {
    const { providers } = runtime();
    let reads = 0;
    providers.apply({
      providers: [{ kind: "builtin", id: MODEL_PROVIDER, enabled: false }, deepseekAll],
      models: [],
    });
    const list = new ModelList(
      [
        goWith(async () => {
          reads += 1;
          return [DEFAULT_MODEL_ID];
        }),
      ],
      fetch,
      undefined,
      providers,
    );
    const { models: listed } = await list.models();
    expect(new Set(listed.map(({ provider }) => provider))).toEqual(new Set(["deepseek"]));
    expect(listed).toHaveLength(catalogModels("deepseek").length);
    expect(list.providers().map(({ id }) => id)).toEqual(["deepseek"]);
    await expect(
      list.require({ provider: MODEL_PROVIDER, modelId: DEFAULT_MODEL_ID }),
    ).rejects.toThrow("is not available");
    expect(reads).toBe(0);
  });

  it("doesn't read or show a turned-off provider's usage, even with a key, and reads it again once back on", async () => {
    const { providers } = runtime();
    let reads = 0;
    const source: UsageSource = {
      provider: MODEL_PROVIDER,
      label: "OpenCode Go",
      read: async () => {
        reads += 1;
        return { provider: MODEL_PROVIDER, label: "OpenCode Go", status: "ok", windows: [] };
      },
    };
    const usage = new ProviderUsageCache(
      [source],
      fetch,
      undefined,
      async () => "vault-key",
      (id) => providers.models(id) !== undefined,
    );
    // On by default: read, and cached.
    expect(await usage.read(0)).toHaveLength(1);
    expect(usage.cached(0)).toHaveLength(1);
    expect(reads).toBe(1);

    providers.apply({
      providers: [{ kind: "builtin", id: MODEL_PROVIDER, enabled: false }],
      models: [],
    });
    // Off: the cached figures are hidden and nothing is read, through every way in.
    expect(usage.cached(0)).toEqual([]);
    expect(await usage.read(USAGE_LATER)).toEqual([]);
    await expect(usage.readFresh(MODEL_PROVIDER, USAGE_LATER)).resolves.toBeUndefined();
    expect(reads).toBe(1);

    providers.apply(EMPTY_PROVIDER_CONFIG);
    expect(await usage.read(USAGE_LATER)).toHaveLength(1);
    expect(reads).toBe(2);
  });

  it("keeps an unconfigured OpenCode Go quiet beside another provider: no request, no failure, no usage", async () => {
    const { providers } = runtime((name) =>
      name === "DEEPSEEK_API_KEY" ? "test-binding" : undefined,
    );
    providers.apply({
      providers: [deepseekAll],
      models: [],
    });
    const requests: string[] = [];
    const fetcher = async (url: string) => {
      requests.push(url);
      return new Response("", { status: 401 });
    };
    // No Vault key and no OPENCODE_API_KEY binding.
    const noKey = async () => undefined;
    const list = new ModelList(
      [goModelListSource(() => undefined)],
      fetcher,
      undefined,
      providers,
      noKey,
    );
    const { models: listed, failed } = await list.models();
    expect(failed).toEqual([]);
    expect(new Set(listed.map(({ provider }) => provider))).toEqual(new Set(["deepseek"]));
    // Go stays listed as a provider, so its settings can take a key.
    expect(list.providers().map(({ id }) => id)).toEqual([MODEL_PROVIDER, "deepseek"]);
    await expect(
      list.require({ provider: MODEL_PROVIDER, modelId: DEFAULT_MODEL_ID }),
    ).rejects.toThrow("opencode-go has no usable API key");

    const diag: unknown[] = [];
    const usage = new ProviderUsageCache(
      [goUsageSource(() => undefined)],
      fetcher,
      { emit: (event) => diag.push(event) },
      noKey,
      (id) => providers.models(id) !== undefined,
    );
    expect(await usage.read(0)).toEqual([]);
    expect(diag).toEqual([]);
    expect(requests).toEqual([]);

    // A blank binding counts as no key too.
    await expect(goModelListSource(() => "  ").liveIds(fetcher, " ")).resolves.toEqual([]);
    expect(requests).toEqual([]);
  });

  it("knows every built-in provider's catalog", () => {
    for (const id of Object.keys(BUILTIN_PROVIDERS)) {
      expect(catalogModels(id).length, id).toBeGreaterThan(0);
      expect(
        catalogModels(id).every((model) => model.provider === id),
        id,
      ).toBe(true);
    }
  });
});

describe("provider settings: stored form", () => {
  it("round-trips through the document's JSON", () => {
    const config: ProviderConfig = { providers: [gateway], models: [gatewayModel] };
    const parsed = parseProviderSetting(storedForm(config).providers[0]);
    expect(parsed).toEqual(gateway);
    expect(parseModelSetting(storedForm(config).models[0])).toEqual(gatewayModel);
  });
});

describe("provider settings: what a connection test tells the owner", () => {
  it("passes a 2xx, names a refused redirect, and words every failure itself", () => {
    expect(providerTestResult({ kind: "answered", status: 200 })).toEqual({
      ok: true,
      data: { status: 200 },
    });
    expect(providerTestResult({ kind: "answered", status: 401 })).toEqual({
      ok: false,
      kind: "unavailable",
      reason: "The provider answered HTTP 401",
    });
    expect(providerTestResult({ kind: "answered", status: undefined })).toMatchObject({
      reason: "The provider has no model-list endpoint",
    });
    expect(providerTestResult({ kind: "answered", status: "missing-credential" })).toEqual({
      ok: false,
      kind: "invalid",
      reason: "The provider has no usable credential",
    });
    expect(providerTestResult({ kind: "threw", error: new RedirectRefused(302) })).toEqual({
      ok: false,
      kind: "unavailable",
      reason: "The provider answered with a redirect",
    });
    expect(
      providerTestResult({ kind: "threw", error: new Error("https://x.example/?key=secret") }),
    ).toEqual({ ok: false, kind: "unavailable", reason: "Could not reach the provider" });
  });
});

it("keeps a previously saved custom row editable when the provider starts shipping the same ID", async () => {
  const provider = MODEL_PROVIDER;
  const id = "deepseek-v4.1-flash";
  const saved = {
    ...gatewayModel,
    provider,
    id,
    api: "openai-completions" as const,
    supportedThinkingLevels: ["high"] as const,
  };
  const config = storedProviderConfig(
    {
      providers: [{ kind: "builtin", id: provider, enabled: true, chosenModels: [id] }],
      models: [saved],
    },
    [],
    (error) => {
      throw error;
    },
  );
  const { providers, models } = runtime();
  providers.apply(config);
  const list = new ModelList([goWith(async () => [id])], fetch, undefined, providers);
  expect((await list.models()).models).toEqual([
    expect.objectContaining({ id, source: "custom", supportedThinkingLevels: ["high"] }),
  ]);
  expect(() => saveModel(EMPTY_PROVIDER_CONFIG, saved)).toThrow("save an override");
  const updated = saveModel(config, { ...saved, supportedThinkingLevels: ["low", "high", "max"] });
  providers.apply(updated);
  expect((await list.models()).models).toEqual([
    expect.objectContaining({
      id,
      source: "custom",
      supportedThinkingLevels: ["low", "high", "max"],
    }),
  ]);
  expect(models.getModel(provider, id)).toMatchObject({
    cost: saved.cost,
    contextWindow: saved.contextWindow,
    compat: { thinkingFormat: "deepseek" },
  });
});

it.each(["explicit", "implicit", "no provider setting"] as const)(
  "deleting an overlapping custom model really deselects the ID (%s)",
  (selection) => {
    const provider = MODEL_PROVIDER;
    const id = DEFAULT_MODEL_ID;
    const another = catalogModels(provider).find((model) => model.id !== id)!.id;
    const config: ProviderConfig = {
      providers:
        selection === "no provider setting"
          ? []
          : [
              {
                kind: "builtin",
                id: provider,
                enabled: true,
                ...(selection === "explicit" ? { chosenModels: [id, another] } : {}),
              },
            ],
      models: [{ ...gatewayModel, provider, id }],
    };
    const { providers, models } = runtime();
    providers.apply(config);
    expect(models.getModel(provider, id)).toBeDefined();
    expect(() => deleteModel(config, { provider, modelId: id }, context())).toThrow(
      "lane's default model",
    );
    const removed = deleteModel(
      config,
      { provider, modelId: id },
      context({ protectedRefs: [] }),
      new Set([id, another, "not-in-the-catalog"]),
    );
    expect(removed.models).toEqual([]);
    expect(removed.providers[0]).toMatchObject({
      kind: "builtin",
      id: provider,
      chosenModels: [another],
    });
    providers.apply(
      storedProviderConfig(storedForm(removed), [], (error) => {
        throw error;
      }),
    );
    expect(models.getModel(provider, id)).toBeUndefined();
    expect(models.getModel(provider, another)).toBeDefined();
  },
);

it("does not inherit thinking settings or prices that a custom row did not ask for", () => {
  const { models, providers } = runtime();
  providers.apply({
    providers: [],
    models: [
      {
        ...gatewayModel,
        provider: MODEL_PROVIDER,
        id: DEFAULT_MODEL_ID,
        api: "openai-completions",
        reasoning: false,
        supportedThinkingLevels: undefined,
        cost: undefined,
      },
    ],
  });
  const model = models.getModel(MODEL_PROVIDER, DEFAULT_MODEL_ID)!;
  expect(model.compat).toMatchObject({ thinkingFormat: "deepseek" });
  expect(model).not.toHaveProperty("thinkingLevelMap");
  expect(getSupportedThinkingLevels(model)).toEqual(["off"]);
  expect(model.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
});
