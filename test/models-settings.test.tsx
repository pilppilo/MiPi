/**
 * Settings → Models & Providers (COD-273), the parts with no React: models by provider, clamped efforts, the provider
 * rows, the forms' checks, and the provider-key HTTP calls the page makes.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  addableBuiltins,
  canSubmitBuiltin,
  builtinProviderDraft,
  providerKeyDraft,
  clampEffort,
  compactionPolicy,
  customModelForm,
  customModelSetting,
  customProviderSetting,
  effortLevels,
  EMPTY_MODEL_FORM,
  groupModels,
  modelKey,
  modelOptions,
  overrideSetting,
  parseModelKey,
  providerRows,
  providerDiscoveryRequest,
  removesProvider,
} from "../src/client/models-settings.ts";
import { applyProviderSteps, planProviderApply } from "../src/client/provider-apply.ts";
import { providerKeyApi } from "../src/client/vault-api.ts";
import {
  parseServerEventEnvelope,
  type ModelChoice,
  type ModelOptions,
  type ProviderSetting,
} from "../src/protocol.ts";

const model = (provider: string, id: string, extra: Partial<ModelChoice> = {}): ModelChoice => ({
  provider,
  id,
  name: id.toUpperCase(),
  api: "openai-completions",
  contextWindow: 128_000,
  maxTokens: 8_000,
  reasoning: true,
  supportedThinkingLevels: ["off", "low", "medium", "high"],
  input: ["text"],
  source: "builtin",
  ...extra,
});

const gateway = {
  kind: "custom",
  id: "gateway",
  name: "Gateway",
  baseUrl: "https://gateway.example/v1",
  api: "openai-completions",
  enabled: true,
} as const;

const options: ModelOptions = {
  models: [
    model("opencode-go", "deepseek"),
    model("gateway", "big/model", {
      source: "custom",
      reasoning: false,
      supportedThinkingLevels: ["off"],
    }),
    model("opencode-go", "kimi", { input: ["text", "image"] }),
  ],
  providers: [
    { id: "opencode-go", name: "OpenCode Go", authSource: "env" },
    { id: "gateway", name: "Gateway", authSource: "vault" },
    { id: "anthropic", name: "Anthropic", authSource: "none" },
  ],
  profiles: [],
  tools: [],
  defaultModel: { provider: "opencode-go", modelId: "deepseek" },
  defaultThinkingLevel: "medium",
  compaction: {
    enabled: true,
    reserveTokens: 16_000,
    keepRecentTokens: 20_000,
    backgroundTokens: 8_000,
  },
  builtinProviders: [
    { id: "opencode-go", name: "OpenCode Go", authSource: "env" },
    { id: "anthropic", name: "Anthropic", authSource: "none" },
    { id: "deepseek", name: "DeepSeek", authSource: "none" },
    { id: "openai", name: "OpenAI", authSource: "none" },
  ],
  disabledCustomProviders: [{ id: "old-gw", name: "Old gateway", authSource: "vault" }],
  providerConfig: {
    providers: [
      gateway,
      { ...gateway, id: "old-gw", name: "Old gateway", enabled: false },
      { kind: "builtin", id: "anthropic", enabled: true },
      { kind: "builtin", id: "openai", enabled: false },
    ],
    models: [
      {
        kind: "custom",
        provider: "gateway",
        id: "big/model",
        name: "BIG/MODEL",
        contextWindow: 128_000,
        maxTokens: 8_000,
        reasoning: false,
        input: ["text"],
      },
      { kind: "override", provider: "opencode-go", modelId: "kimi", contextWindow: 64_000 },
    ],
  },
};

describe("models by provider and effort", () => {
  it("reads only a current agent's options, and keys a model ref even with a slash in its id", () => {
    expect(modelOptions(undefined)).toBeUndefined();
    expect(modelOptions({ models: [], profiles: [], defaultModel: "x" })).toBeUndefined();
    expect(modelOptions(options)).toBe(options);
    const ref = { provider: "gateway", modelId: "big/model" };
    expect(parseModelKey(modelKey(ref))).toEqual(ref);
    expect(parseModelKey("gateway/big/model")).toBeUndefined();
    expect(parseModelKey('["a"]')).toBeUndefined();
  });

  it("groups models under their provider in the agent's order, leaving out a provider with none", () => {
    expect(
      groupModels(options).map(({ provider, name, models }) => [
        provider,
        name,
        models.map(({ id }) => id),
      ]),
    ).toEqual([
      ["opencode-go", "OpenCode Go", ["deepseek", "kimi"]],
      ["gateway", "Gateway", ["big/model"]],
    ]);
  });

  it("offers a model's own efforts and clamps another to the nearest it takes below", () => {
    const deepseek = options.models[0]!;
    expect(effortLevels(deepseek)).toEqual(["off", "low", "medium", "high"]);
    expect(clampEffort(deepseek, "high")).toBe("high");
    expect(clampEffort(deepseek, "max")).toBe("high");
    expect(clampEffort(deepseek, "minimal")).toBe("off");
    // One that doesn't think takes Off alone, and an unknown model too.
    expect(effortLevels(options.models[1])).toEqual(["off"]);
    expect(clampEffort(options.models[1], "high")).toBe("off");
    expect(clampEffort(undefined, "medium")).toBe("off");
    // The weakest when nothing lies below.
    expect(
      clampEffort(model("p", "m", { supportedThinkingLevels: ["medium", "high"] }), "low"),
    ).toBe("medium");
  });
});

describe("provider rows", () => {
  it("lists those on, then custom ones off, then built-in ones a setting turned off", () => {
    expect(
      providerRows(options).map(({ id, kind, enabled, authSource, setting }) => [
        id,
        kind,
        enabled,
        authSource,
        setting?.kind,
      ]),
    ).toEqual([
      ["opencode-go", "builtin", true, "env", undefined],
      ["gateway", "custom", true, "vault", "custom"],
      ["anthropic", "builtin", true, "none", "builtin"],
      ["old-gw", "custom", false, "vault", "custom"],
      ["openai", "builtin", false, "none", "builtin"],
    ]);
    // The add form offers only built-in providers not listed.
    expect(addableBuiltins(options).map(({ id }) => id)).toEqual(["deepseek"]);
  });

  it("lists a built-in provider that is off but already has a key, instead of hiding it in the add form", () => {
    const keyed: ModelOptions = {
      ...options,
      builtinProviders: [
        ...options.builtinProviders!.filter(({ id }) => id !== "deepseek"),
        {
          id: "deepseek",
          name: "DeepSeek",
          authSource: "env",
          baseUrl: "https://api.deepseek.com",
        },
        { id: "xai", name: "xAI", authSource: "vault" },
        { id: "groq", name: "Groq", authSource: "none" },
      ],
    };
    const rows = providerRows(keyed);
    expect(rows.slice(-2).map(({ id, enabled, authSource }) => [id, enabled, authSource])).toEqual([
      ["deepseek", false, "env"],
      ["xai", false, "vault"],
    ]);
    expect(rows.find(({ id }) => id === "deepseek")?.baseUrl).toBe("https://api.deepseek.com");
    expect(addableBuiltins(keyed).map(({ id }) => id)).toEqual(["groq"]);
  });

  it("hides a removed built-in provider, even with an env key, and offers it to add again", () => {
    const removed: ModelOptions = {
      ...options,
      models: options.models.filter(({ provider }) => provider !== "opencode-go"),
      providers: options.providers.filter(({ id }) => id !== "opencode-go"),
      providerConfig: {
        ...options.providerConfig!,
        providers: [
          ...options.providerConfig!.providers,
          { kind: "builtin", id: "opencode-go", enabled: false, removed: true },
        ],
      },
    };
    const rows = providerRows(removed);
    expect(rows.map(({ id }) => id)).not.toContain("opencode-go");
    expect(addableBuiltins(removed).map(({ id }) => id)).toEqual(["opencode-go", "deepseek"]);
  });

  it("gives every row its endpoint and model count, and tells Remove from Reset", () => {
    const current: ModelOptions = {
      ...options,
      providers: [
        {
          id: "opencode-go",
          name: "OpenCode Go",
          authSource: "env",
          baseUrl: "https://opencode.ai/zen/go/v1",
          defaultOn: true,
        },
        { id: "gateway", name: "Gateway", authSource: "vault", baseUrl: gateway.baseUrl },
        {
          id: "anthropic",
          name: "Anthropic",
          authSource: "vault",
          baseUrl: "https://api.anthropic.com",
        },
      ],
    };
    const rows = new Map(providerRows(current).map((row) => [row.id, row]));
    expect(rows.get("opencode-go")).toMatchObject({
      baseUrl: "https://opencode.ai/zen/go/v1",
      api: undefined,
      modelCount: 2,
      defaultOn: true,
    });
    expect(rows.get("gateway")).toMatchObject({
      baseUrl: gateway.baseUrl,
      api: "openai-completions",
      modelCount: 1,
      defaultOn: false,
    });
    expect(rows.get("anthropic")).toMatchObject({ modelCount: 0, defaultOn: false });
    // An added built-in provider is removed like a custom one; only a default-on one resets.
    expect(removesProvider(rows.get("anthropic")!)).toBe(true);
    expect(removesProvider(rows.get("gateway")!)).toBe(true);
    expect(removesProvider(rows.get("opencode-go")!)).toBe(false);
    // An older agent doesn't say which are default-on: a built-in one resets, as before.
    const older = new Map(providerRows(options).map((row) => [row.id, row]));
    expect(older.get("anthropic")?.defaultOn).toBeUndefined();
    expect(removesProvider(older.get("anthropic")!)).toBe(false);
    expect(removesProvider(older.get("gateway")!)).toBe(true);
    // An agent that reports connections (MIPI-93) deletes any provider, OpenCode Go and its key included.
    const deletesAny: ModelOptions = {
      ...current,
      providers: current.providers.map((choice) => ({
        ...choice,
        connection: { state: "unchecked" as const },
      })),
    };
    const latest = new Map(providerRows(deletesAny).map((row) => [row.id, row]));
    expect(removesProvider(latest.get("opencode-go")!)).toBe(true);
  });

  it("blocks both writes for a stale selection and clears the key on explicit reselection", async () => {
    const anthropic = { id: "anthropic", name: "Anthropic" };
    const groq = { id: "groq", name: "Groq" };
    const draft = { ...providerKeyDraft(anthropic.id), key: "anthropic-test-key" };
    const actions = {
      saveKey: vi.fn(async () => undefined),
      removeKey: vi.fn(async () => undefined),
      saveProvider: vi.fn(async () => ({ ok: true as const })),
      saveModel: vi.fn(async () => ({ ok: true as const })),
      deleteModel: vi.fn(async () => ({ ok: true as const })),
    };
    const submit = async (
      draft: ReturnType<typeof providerKeyDraft>,
      addable: (typeof anthropic)[],
    ) => {
      const provider = builtinProviderDraft(
        draft.choice,
        false,
        "",
        undefined,
        canSubmitBuiltin(addable, draft.choice),
      );
      const steps = planProviderApply({
        provider,
        prior: undefined,
        key: draft.key,
        locked: false,
        hadVaultKey: false,
        removeKey: false,
        models: [],
      });
      return applyProviderSteps(actions, draft.choice, steps, draft.key);
    };
    expect(canSubmitBuiltin([anthropic, groq], draft.choice)).toBe(true);
    await expect(submit(draft, [groq])).rejects.toThrow("Choose a provider again");
    expect(actions.saveKey).not.toHaveBeenCalled();
    expect(actions.saveProvider).not.toHaveBeenCalled();
    const selected = providerKeyDraft(groq.id);
    expect(selected.key).toBe("");
    await expect(submit(selected, [groq])).resolves.toEqual({ completed: 1 });
    expect(actions.saveKey).not.toHaveBeenCalled();
    expect(actions.saveProvider).toHaveBeenCalledExactlyOnceWith({
      kind: "builtin",
      id: groq.id,
      enabled: false,
    });
  });

  it("reads whether a provider's live list was checked, and takes anything odd as no (MIPI-205)", () => {
    const read = (liveModelsChecked: unknown) => {
      const event = parseServerEventEnvelope(
        JSON.stringify({
          type: "options.updated",
          options: { ...options, providers: [{ ...options.providers[0], liveModelsChecked }] },
        }),
      );
      if (event.type !== "options.updated") throw new Error("Not the options");
      return (event.options as ModelOptions).providers[0];
    };
    expect(read(true)).toMatchObject({ id: "opencode-go", liveModelsChecked: true });
    for (const odd of [undefined, false, "yes", 1])
      expect(read(odd)).not.toHaveProperty("liveModelsChecked");
  });

  it("works with an agent that sends no provider config", () => {
    const {
      providerConfig: _,
      builtinProviders: __,
      disabledCustomProviders: ___,
      ...older
    } = options;
    expect(providerRows(older).map(({ id, kind, setting }) => [id, kind, setting])).toEqual([
      ["opencode-go", "custom", undefined],
      ["gateway", "custom", undefined],
      ["anthropic", "custom", undefined],
    ]);
    expect(addableBuiltins(older)).toEqual([]);
  });
});

describe("the forms' checks", () => {
  it("builds a custom provider and refuses a bad id, a missing name or a non-HTTPS URL", () => {
    const form = {
      id: " gateway ",
      name: " Gateway ",
      baseUrl: "https://gateway.example/v1",
      api: "openai-completions",
    };
    expect(customProviderSetting(form, true)).toEqual({ ok: true, value: gateway });
    // Its headers are kept as they were.
    expect(customProviderSetting(form, false, { "X-Team": "a" })).toMatchObject({
      ok: true,
      value: { enabled: false, headers: { "X-Team": "a" } },
    });
    expect(customProviderSetting({ ...form, id: "Bad Id" }, true)).toMatchObject({ ok: false });
    expect(customProviderSetting({ ...form, name: " " }, true)).toMatchObject({ ok: false });
    expect(customProviderSetting({ ...form, baseUrl: "http://gateway.example" }, true)).toEqual({
      ok: false,
      reason: "The base URL must use https://",
    });
    expect(customProviderSetting({ ...form, baseUrl: "gateway" }, true)).toMatchObject({
      ok: false,
    });
    expect(customProviderSetting({ ...form, api: "soap" }, true)).toMatchObject({ ok: false });
  });

  it("builds a custom model with efforts, vision and prices, and refuses one that doesn't add up", () => {
    const form = {
      ...EMPTY_MODEL_FORM,
      provider: "gateway",
      id: "big/model",
      contextWindow: "200,000",
      maxTokens: "16000",
      reasoning: true,
      levels: ["high", "off", "low"] as const,
      vision: true,
      cost: { input: "1.5", output: "6", cacheRead: "", cacheWrite: "" },
    };
    expect(customModelSetting(form)).toEqual({
      ok: true,
      value: {
        kind: "custom",
        provider: "gateway",
        id: "big/model",
        name: "big/model",
        contextWindow: 200_000,
        maxTokens: 16_000,
        reasoning: true,
        supportedThinkingLevels: ["off", "low", "high"],
        input: ["text", "image"],
        cost: { input: 1.5, output: 6, cacheRead: 0, cacheWrite: 0 },
      },
    });
    // No reasoning: no efforts sent; no prices: no cost.
    expect(
      customModelSetting({ ...form, reasoning: false, cost: EMPTY_MODEL_FORM.cost }),
    ).toMatchObject({ ok: true, value: { reasoning: false, input: ["text", "image"] } });
    const plain = customModelSetting({ ...form, reasoning: false });
    expect(plain.ok && plain.value).not.toHaveProperty("supportedThinkingLevels");
    expect(customModelSetting({ ...form, maxTokens: "300000" })).toEqual({
      ok: false,
      reason: "Max output tokens can't be more than the context window",
    });
    expect(customModelSetting({ ...form, contextWindow: "1.5" })).toMatchObject({ ok: false });
    expect(customModelSetting({ ...form, levels: [] })).toMatchObject({ ok: false });
    expect(customModelSetting({ ...form, cost: { ...form.cost, output: "-1" } })).toMatchObject({
      ok: false,
    });
    expect(customModelSetting({ ...form, id: " " })).toMatchObject({ ok: false });
  });

  it("round-trips a saved custom model through the edit form", () => {
    const saved = options.providerConfig!.models[0]!;
    if (saved.kind !== "custom") throw new Error("expected a custom model");
    expect(customModelSetting(customModelForm(saved))).toEqual({ ok: true, value: saved });
  });

  it("overrides only the limits given, and nothing when both are empty", () => {
    expect(overrideSetting("opencode-go", "kimi", "64000", "")).toEqual({
      ok: true,
      value: { kind: "override", provider: "opencode-go", modelId: "kimi", contextWindow: 64_000 },
    });
    expect(overrideSetting("opencode-go", "kimi", " ", "")).toEqual({ ok: true, value: undefined });
    expect(overrideSetting("opencode-go", "kimi", "0", "")).toMatchObject({ ok: false });
  });

  it("checks compaction against the model's context window", () => {
    const form = {
      enabled: false,
      reserveTokens: "16000",
      keepRecentTokens: "20000",
      backgroundTokens: "0",
    };
    expect(compactionPolicy(form, 128_000)).toEqual({
      ok: true,
      value: {
        enabled: false,
        reserveTokens: 16_000,
        keepRecentTokens: 20_000,
        backgroundTokens: 0,
      },
    });
    expect(compactionPolicy({ ...form, reserveTokens: "128000" }, 128_000)).toEqual({
      ok: false,
      reason: "Reserve tokens must be less than the model's context window",
    });
    expect(compactionPolicy({ ...form, keepRecentTokens: "" }, undefined)).toMatchObject({
      ok: false,
    });
  });
});

it("gives an untuned custom model fallback limits and clamps blank output to a small context", () => {
  const form = { ...EMPTY_MODEL_FORM, provider: "gateway", id: "brand-new" };
  expect(customModelSetting(form)).toMatchObject({
    ok: true,
    value: { contextWindow: 128_000, maxTokens: 16_000, reasoning: false, input: ["text"] },
  });
  expect(customModelSetting({ ...form, contextWindow: "8,192" })).toMatchObject({
    ok: true,
    value: { contextWindow: 8192, maxTokens: 8192 },
  });
  expect(customModelSetting({ ...form, maxTokens: "abc" })).toMatchObject({ ok: false });
  expect(customModelSetting({ ...form, contextWindow: "_" })).toMatchObject({ ok: false });
  expect(customModelSetting({ ...form, contextWindow: "8192", maxTokens: "16000" })).toMatchObject({
    ok: false,
  });
});

describe("provider discovery routing", () => {
  const builtin = { kind: "builtin", id: "opencode-go", enabled: true } satisfies ProviderSetting;
  const custom = { ...gateway, headers: { "X-Account": "test" } } satisfies ProviderSetting;

  it("uses saved auth only for an enabled, unchanged provider with no staged key changes", () => {
    expect(providerDiscoveryRequest(builtin, undefined, true, "", false)).toEqual({
      kind: "saved",
      provider: builtin.id,
    });
    expect(providerDiscoveryRequest(custom, custom, true, "", false)).toEqual({
      kind: "saved",
      provider: custom.id,
    });
    for (const provider of [builtin, { ...builtin, enabled: false }]) {
      expect(providerDiscoveryRequest(provider, undefined, false, "", false)).toEqual({
        kind: "builtin",
        provider: builtin.id,
      });
    }
    expect(
      providerDiscoveryRequest({ ...builtin, enabled: false }, builtin, true, "", false).kind,
    ).toBe("builtin");
    expect(providerDiscoveryRequest(builtin, builtin, true, "", true)).toEqual({
      kind: "builtin",
      provider: builtin.id,
    });
    expect(providerDiscoveryRequest(builtin, builtin, true, "  test-key  ", false)).toEqual({
      kind: "builtin",
      provider: builtin.id,
      apiKey: "test-key",
    });
    const moved = { ...builtin, baseUrl: "https://proxy.example/v1" };
    expect(providerDiscoveryRequest(moved, builtin, true, "", false)).toEqual({
      kind: "builtin",
      provider: builtin.id,
      baseUrl: moved.baseUrl,
    });
    for (const draft of [
      { ...custom, api: "openai-responses" as const },
      { ...custom, headers: { "X-Account": "new" } },
      { ...custom, baseUrl: "https://other.example" },
    ]) {
      expect(providerDiscoveryRequest(draft, custom, true, "", false)).toEqual({
        kind: "custom",
        api: draft.api,
        headers: draft.headers,
        baseUrl: draft.baseUrl,
      });
    }
  });
});

describe("provider keys over HTTPS", () => {
  afterEach(() => vi.unstubAllGlobals());

  const record = (answer: () => Response) => {
    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return answer();
    });
    return calls;
  };

  it("saves with PUT and a JSON body, removes with a bodyless DELETE, and tests with POST {}", async () => {
    const calls = record(() => new Response(null, { status: 204 }));
    await expect(providerKeyApi.save("gateway", "sk-test")).resolves.toBeUndefined();
    await expect(providerKeyApi.remove("gateway")).resolves.toBeUndefined();
    calls.length = 0;
    await providerKeyApi.save("gateway", "sk-test");
    await providerKeyApi.remove("gateway");
    const [save, remove] = calls;
    expect(save).toMatchObject({
      url: "/api/vault/providers/gateway/key",
      init: {
        method: "PUT",
        credentials: "same-origin",
        redirect: "error",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: '{"apiKey":"sk-test"}',
      },
    });
    expect(remove).toMatchObject({
      url: "/api/vault/providers/gateway/key",
      init: { method: "DELETE" },
    });
    expect(remove!.init).not.toHaveProperty("body");
    expect(remove!.init).not.toHaveProperty("headers");

    const tests = record(() => Response.json({ status: 200 }));
    await expect(providerKeyApi.test("gateway")).resolves.toEqual({ status: 200 });
    expect(tests[0]).toMatchObject({
      url: "/api/vault/providers/gateway/test",
      init: { method: "POST", body: "{}", headers: { "Content-Type": "application/json" } },
    });
  });

  it("posts discovery with JSON, same-origin credentials and no redirects or caching", async () => {
    const result = { status: "ok", checkedAt: 123, models: [] };
    const body = { kind: "builtin", provider: "opencode-go", apiKey: "test-key" } as const;
    const calls = record(() => Response.json(result));
    await expect(providerKeyApi.discover(body)).resolves.toEqual(result);
    expect(calls).toHaveLength(1);
    expect(calls).toMatchObject([
      {
        url: "/api/vault/providers/discover",
        init: {
          method: "POST",
          credentials: "same-origin",
          redirect: "error",
          cache: "no-store",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
      },
    ]);
    record(() => Response.json({ error: "Provider unreachable" }, { status: 503 }));
    await expect(providerKeyApi.discover(body)).rejects.toThrow("Provider unreachable");
  });

  it("says why when the Vault is locked or the provider can't be reached", async () => {
    record(() => Response.json({ error: "The Vault is locked" }, { status: 409 }));
    await expect(providerKeyApi.save("gateway", "sk-test")).rejects.toThrow("The Vault is locked");
    record(() => Response.json({ error: "The provider answered HTTP 401" }, { status: 503 }));
    await expect(providerKeyApi.test("gateway")).rejects.toThrow("The provider answered HTTP 401");
    record(() => new Response("oops", { status: 500 }));
    await expect(providerKeyApi.remove("gateway")).rejects.toThrow("Vault request failed (500).");
  });
});
