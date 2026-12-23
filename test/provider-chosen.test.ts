/**
 * MIPI-93: chosen-model lists, unkeyed providers, deleting any provider, built-in endpoint overrides, and live model
 * discovery (the seam's parsing and requests; the HTTPS route is in `vault-api.test.ts`).
 */
import { describe, expect, it } from "vitest";
import { ModelList } from "../src/agent/model-list.ts";
import {
  catalogModels,
  createGoModels,
  DEFAULT_MODEL_ID,
  discoverModels,
  discoverSavedModels,
  DiscoveryFailed,
  endpointRebase,
  goModels,
  MODEL_PROVIDER,
  modelListRequest,
  parseDiscoveredModels,
  ProviderRuntime,
  testProviderConnection,
} from "../src/agent/pi/models.ts";
import { goModelListSource } from "../src/extensions/optional/opencode-go/models.ts";
import { goUsageSource } from "../src/extensions/optional/opencode-go/usage.ts";
import {
  type ConfigContext,
  chosenFor,
  deleteModel,
  deleteProvider,
  EMPTY_PROVIDER_CONFIG,
  saveProvider,
  withChosenLists,
} from "../src/agent/provider-config.ts";
import { opencodeGoProvider } from "@earendil-works/pi-ai/providers/opencode-go";
import {
  parseProviderDiscoverRequest,
  parseProviderSetting,
  type ProviderConfig,
  type ProviderSetting,
} from "../src/protocol.ts";

const defaultOn = new Set([MODEL_PROVIDER]);
const context = (
  protectedRef = { provider: MODEL_PROVIDER, modelId: DEFAULT_MODEL_ID },
): ConfigContext => ({
  ownHosts: ["mipi.example.com"],
  protectedRefs: [{ ref: protectedRef, name: "the agent's default model" }],
  defaultOn,
});
const ds = catalogModels("deepseek").map(({ id }) => id);
const gateway: ProviderSetting = {
  kind: "custom",
  id: "gateway",
  name: "Gateway",
  baseUrl: "https://llm.example.com/v1",
  api: "openai-completions",
  enabled: true,
};
const keyed = (name: string) => (name.endsWith("_API_KEY") ? "test-binding" : undefined);

describe("chosen-model lists", () => {
  it("offers a default-on provider's whole catalog until it has a list, and any other provider only its list", () => {
    expect(chosenFor(undefined, defaultOn)).toBeUndefined();
    expect(
      chosenFor({ kind: "builtin", id: MODEL_PROVIDER, enabled: true }, defaultOn),
    ).toBeUndefined();
    expect(chosenFor({ kind: "builtin", id: "deepseek", enabled: true }, defaultOn)).toEqual([]);
    expect(
      chosenFor(
        { kind: "builtin", id: "deepseek", enabled: true, chosenModels: [ds[0]!] },
        defaultOn,
      ),
    ).toEqual([ds[0]]);
    expect(
      chosenFor({ kind: "builtin", id: MODEL_PROVIDER, enabled: false, removed: true }, defaultOn),
    ).toEqual([]);
  });

  it("upgrades an older build's settings without a catalog flood, keeping the default model", () => {
    const openrouter = catalogModels("openrouter");
    expect(openrouter.length).toBeGreaterThan(100);
    const legacy: ProviderConfig = {
      providers: [
        { kind: "builtin", id: "openrouter", enabled: true },
        { kind: "builtin", id: MODEL_PROVIDER, enabled: true },
      ],
      models: [],
    };
    const upgraded = withChosenLists(legacy, defaultOn, [
      { provider: "openrouter", modelId: openrouter[3]!.id },
    ]);
    expect(upgraded.providers).toEqual([
      { kind: "builtin", id: "openrouter", enabled: true, chosenModels: [openrouter[3]!.id] },
      // Go keeps its whole live-narrowed catalog, as before.
      { kind: "builtin", id: MODEL_PROVIDER, enabled: true },
    ]);
    // Already upgraded: the same object back.
    expect(withChosenLists(upgraded, defaultOn, [])).toBe(upgraded);

    const models = createGoModels(keyed);
    const runtime = new ProviderRuntime(models);
    runtime.apply(upgraded);
    expect(models.getModels("openrouter").map(({ id }) => id)).toEqual([openrouter[3]!.id]);
    expect(models.getModels(MODEL_PROVIDER)).toHaveLength(goModels().length);
  });

  it("keeps a saved list when a save leaves it out, refuses unknown ids, and starts afresh after removal", () => {
    let config = saveProvider(
      EMPTY_PROVIDER_CONFIG,
      { kind: "builtin", id: "deepseek", enabled: true, chosenModels: [ds[0]!] },
      context(),
    );
    // A row's Turn off sends no list: the choice stays.
    config = saveProvider(config, { kind: "builtin", id: "deepseek", enabled: false }, context());
    expect(config.providers[0]).toEqual({
      kind: "builtin",
      id: "deepseek",
      enabled: false,
      chosenModels: [ds[0]],
    });
    expect(() =>
      saveProvider(
        config,
        { kind: "builtin", id: "deepseek", enabled: true, chosenModels: ["no-such-model"] },
        context(),
      ),
    ).toThrow("is not in pi-ai's catalog");
    expect(() =>
      saveProvider(
        config,
        { kind: "builtin", id: "deepseek", enabled: false, removed: true },
        context(),
      ),
    ).toThrow("removed by deleting it");
    // Go removed, then added again without a list: its whole catalog again, not the empty removed list.
    const moved = context({ provider: "deepseek", modelId: ds[0]! });
    const removed = deleteProvider(
      saveProvider(config, { kind: "builtin", id: "deepseek", enabled: true }, moved),
      MODEL_PROVIDER,
      moved,
    );
    const back = saveProvider(
      removed,
      { kind: "builtin", id: MODEL_PROVIDER, enabled: true },
      moved,
    );
    expect(back.providers.find(({ id }) => id === MODEL_PROVIDER)).toEqual({
      kind: "builtin",
      id: MODEL_PROVIDER,
      enabled: true,
    });
  });

  it("removes a chosen catalog model, refuses the default, and asks for a list on Go first", () => {
    const config = saveProvider(
      EMPTY_PROVIDER_CONFIG,
      { kind: "builtin", id: "deepseek", enabled: true, chosenModels: [ds[0]!, ds[1]!] },
      context(),
    );
    const withOverride: ProviderConfig = {
      ...config,
      models: [{ kind: "override", provider: "deepseek", modelId: ds[1]!, maxTokens: 1000 }],
    };
    const fewer = deleteModel(withOverride, { provider: "deepseek", modelId: ds[1]! }, context());
    expect(fewer.providers[0]).toMatchObject({ chosenModels: [ds[0]] });
    expect(fewer.models).toEqual([]);
    expect(() =>
      deleteModel(
        config,
        { provider: "deepseek", modelId: ds[0]! },
        context({ provider: "deepseek", modelId: ds[0]! }),
      ),
    ).toThrow("pick another default model first");
    expect(() =>
      deleteModel(
        EMPTY_PROVIDER_CONFIG,
        { provider: MODEL_PROVIDER, modelId: goModels()[1]!.id },
        context(),
      ),
    ).toThrow("No model setting");
  });
});

describe("deleting any provider", () => {
  it("takes a built-in provider's custom models and overrides with it", () => {
    const config: ProviderConfig = {
      providers: [{ kind: "builtin", id: "deepseek", enabled: true, chosenModels: [ds[0]!] }],
      models: [
        { kind: "override", provider: "deepseek", modelId: ds[0]!, maxTokens: 1000 },
        {
          kind: "custom",
          provider: "deepseek",
          id: "ds-preview",
          name: "Preview",
          contextWindow: 64_000,
          maxTokens: 8000,
          reasoning: false,
          input: ["text"],
        },
      ],
    };
    expect(deleteProvider(config, "deepseek", context())).toEqual(EMPTY_PROVIDER_CONFIG);
    expect(() => deleteProvider(EMPTY_PROVIDER_CONFIG, "anthropic", context())).toThrow(
      "No provider setting",
    );
  });

  it("keeps OpenCode Go removed, and refuses while it holds the default model", () => {
    expect(() => deleteProvider(EMPTY_PROVIDER_CONFIG, MODEL_PROVIDER, context())).toThrow(
      "pick another default model first",
    );
    const elsewhere = context({ provider: "gateway", modelId: "big" });
    const config: ProviderConfig = { providers: [gateway], models: [] };
    const removed = deleteProvider(config, MODEL_PROVIDER, elsewhere);
    expect(removed.providers).toContainEqual({
      kind: "builtin",
      id: MODEL_PROVIDER,
      enabled: false,
      removed: true,
      chosenModels: [],
    });
    expect(() => deleteProvider(removed, MODEL_PROVIDER, elsewhere)).toThrow("already removed");
    // Stored and read back: still removed, still off.
    const setting = parseProviderSetting(JSON.parse(JSON.stringify(removed.providers[1])));
    const models = createGoModels(keyed);
    const runtime = new ProviderRuntime(models);
    runtime.apply({ providers: [gateway, setting], models: [] });
    expect(models.getProvider(MODEL_PROVIDER)).toBeUndefined();
    expect(() =>
      parseProviderSetting({ kind: "builtin", id: MODEL_PROVIDER, enabled: true, removed: true }),
    ).toThrow("can't be enabled");
  });
});

describe("unkeyed providers", () => {
  it("lists nothing for a pi-ai provider with no key, says why, and keeps a keyless custom endpoint", async () => {
    const models = createGoModels(() => undefined);
    const runtime = new ProviderRuntime(models);
    runtime.apply({
      providers: [{ kind: "builtin", id: "deepseek", enabled: true, chosenModels: ds }, gateway],
      models: [
        {
          kind: "custom",
          provider: "gateway",
          id: "big",
          name: "Big",
          contextWindow: 64_000,
          maxTokens: 8000,
          reasoning: false,
          input: ["text"],
        },
      ],
    });
    const list = new ModelList([], fetch, undefined, runtime);
    const { models: listed } = await list.models();
    expect(listed.map(({ provider, id }) => `${provider}/${id}`)).toEqual(["gateway/big"]);
    await expect(list.require({ provider: "deepseek", modelId: ds[0]! })).rejects.toThrow(
      "deepseek has no usable API key: save its key in Settings, or unlock the Vault",
    );
    // With a key, the chosen models are back.
    const keyedModels = createGoModels(keyed);
    const keyedRuntime = new ProviderRuntime(keyedModels);
    keyedRuntime.apply({
      providers: [{ kind: "builtin", id: "deepseek", enabled: true, chosenModels: [ds[0]!] }],
      models: [],
    });
    const keyedList = new ModelList([], fetch, undefined, keyedRuntime);
    expect((await keyedList.models()).models.map(({ id }) => id)).toEqual([ds[0]]);
  });
});

describe("a built-in provider's endpoint override", () => {
  it("moves the shared endpoint and keeps each API's path", () => {
    const go = opencodeGoProvider();
    const rebase = endpointRebase(go, "https://proxy.example.com/go/");
    const urls = new Set(go.getModels().map((model) => rebase(model).baseUrl));
    expect([...urls].every((url) => url.startsWith("https://proxy.example.com/go"))).toBe(true);
    expect(endpointRebase(go, undefined)(go.getModels()[0]!)).toBe(go.getModels()[0]);
    expect(
      modelListRequest({
        provider: MODEL_PROVIDER,
        baseUrl: "https://proxy.example.com/go",
        api: "openai-completions",
      }).url.href,
    ).toBe("https://proxy.example.com/go/v1/models");
  });

  it("is refused unless https and not a local or own host", () => {
    for (const baseUrl of [
      "http://api.example.com",
      "https://localhost",
      "https://mipi.example.com",
      "https://a.example.com/?x=1",
    ]) {
      expect(() =>
        saveProvider(
          EMPTY_PROVIDER_CONFIG,
          { kind: "builtin", id: "deepseek", enabled: false, baseUrl },
          context(),
        ),
      ).toThrow(/baseUrl/);
    }
  });
});

describe("checking a saved provider's endpoint (PR #80 review)", () => {
  /** A fetcher that records each request and answers an empty OpenAI-shaped list. */
  const recorder = () => {
    const sent: { url: string; headers: Headers }[] = [];
    const fetcher = async (input: string | URL | Request, init?: RequestInit) => {
      sent.push({ url: String(input), headers: new Headers(init?.headers) });
      return Response.json({ data: [] });
    };
    return { sent, fetcher };
  };
  const anthropic = catalogModels("anthropic")[0]!;

  it("sends Test connection, saved discovery and custom models to a built-in's endpoint override", async () => {
    const models = createGoModels(keyed);
    let vaultKey: string | undefined = "vault-key-for-the-proxy";
    const runtime = new ProviderRuntime(models, async (id) =>
      id === "anthropic" ? vaultKey : undefined,
    );
    runtime.apply({
      providers: [
        {
          kind: "builtin",
          id: "anthropic",
          enabled: true,
          chosenModels: [anthropic.id],
          baseUrl: "https://proxy.example.com",
        },
      ],
      models: [
        {
          kind: "custom",
          provider: "anthropic",
          id: "claude-next",
          name: "Claude next",
          contextWindow: 200_000,
          maxTokens: 8000,
          reasoning: false,
          input: ["text"],
        },
      ],
    });
    expect(models.getProvider("anthropic")?.baseUrl).toBe("https://proxy.example.com");
    expect(runtime.endpoint("anthropic")).toBe("https://proxy.example.com");
    expect(models.getModels("anthropic").map(({ id, baseUrl }) => [id, baseUrl])).toEqual([
      [anthropic.id, "https://proxy.example.com"],
      ["claude-next", "https://proxy.example.com"],
    ]);
    const { sent, fetcher } = recorder();
    expect(await testProviderConnection(models, "anthropic", undefined, fetcher)).toBe(200);
    await discoverSavedModels(models, "anthropic", undefined, fetcher);
    expect(sent.map(({ url }) => url)).toEqual([
      "https://proxy.example.com/v1/models",
      "https://proxy.example.com/v1/models",
    ]);
    expect(sent.every(({ headers }) => headers.get("x-api-key") === vaultKey)).toBe(true);
    // A moved built-in answers only with its Vault key: the lane's binding belongs to the shipped endpoint.
    vaultKey = undefined;
    expect(await runtime.credentialed("anthropic")).toBe(false);
    expect(await testProviderConnection(models, "anthropic", undefined, fetcher)).toBe(
      "missing-credential",
    );
    expect(sent).toHaveLength(2);
    // No override: the shipped endpoint with the binding, and no endpoint to report.
    runtime.apply({
      providers: [
        { kind: "builtin", id: "anthropic", enabled: true, chosenModels: [anthropic.id] },
      ],
      models: [],
    });
    expect(runtime.endpoint("anthropic")).toBeUndefined();
    await testProviderConnection(models, "anthropic", undefined, fetcher);
    expect(sent.at(-1)!.url).toBe("https://api.anthropic.com/v1/models");
  });

  it("keeps each built-in's own list request while no models are chosen yet", async () => {
    const models = createGoModels(keyed);
    const runtime = new ProviderRuntime(models, async (id) =>
      id === MODEL_PROVIDER ? "go-vault-key" : undefined,
    );
    runtime.apply({
      providers: (["anthropic", "google", MODEL_PROVIDER] as const).map((id) => ({
        kind: "builtin" as const,
        id,
        enabled: true,
        chosenModels: [],
      })),
      models: [],
    });
    const { sent, fetcher } = recorder();
    for (const id of ["anthropic", "google", MODEL_PROVIDER]) {
      expect(models.getModels(id)).toEqual([]);
      expect(await testProviderConnection(models, id, undefined, fetcher), id).toBe(200);
    }
    const [toAnthropic, toGoogle, toGo] = sent;
    expect(toAnthropic!.url).toBe("https://api.anthropic.com/v1/models");
    expect(toAnthropic!.headers.get("x-api-key")).toBe("test-binding");
    expect(toAnthropic!.headers.get("anthropic-version")).toBe("2023-06-01");
    expect(toAnthropic!.headers.get("Authorization")).toBeNull();
    expect(toGoogle!.url).toBe("https://generativelanguage.googleapis.com/v1beta/models");
    expect(toGoogle!.headers.get("x-goog-api-key")).toBe("test-binding");
    expect(toGoogle!.headers.get("Authorization")).toBeNull();
    expect(toGo!.url).toBe("https://opencode.ai/inference/go/v1/models");
    expect(toGo!.headers.get("Authorization")).toBe("Bearer go-vault-key");
    // Go with an override and nothing chosen goes to the override.
    runtime.apply({
      providers: [
        {
          kind: "builtin",
          id: MODEL_PROVIDER,
          enabled: true,
          chosenModels: [],
          baseUrl: "https://proxy.example.com/go",
        },
      ],
      models: [],
    });
    await discoverSavedModels(models, MODEL_PROVIDER, undefined, fetcher);
    expect(sent.at(-1)!.url).toBe("https://proxy.example.com/go/v1/models");
    expect(sent.at(-1)!.headers.get("Authorization")).toBe("Bearer go-vault-key");
  });

  it("checks a keyless custom endpoint, and calls a keyless built-in invalid rather than failed", async () => {
    const models = createGoModels(() => undefined);
    const runtime = new ProviderRuntime(models);
    runtime.apply({
      providers: [{ kind: "builtin", id: "deepseek", enabled: true, chosenModels: ds }, gateway],
      models: [],
    });
    const { sent, fetcher } = recorder();
    const custom = gateway.kind === "custom" ? gateway : undefined;
    expect(await testProviderConnection(models, "gateway", custom, fetcher)).toBe(200);
    expect(await discoverSavedModels(models, "gateway", custom, fetcher)).toEqual([]);
    expect(sent.map(({ url }) => url)).toEqual([
      "https://llm.example.com/v1/models",
      "https://llm.example.com/v1/models",
    ]);
    expect(sent.every(({ headers }) => headers.get("Authorization") === null)).toBe(true);
    expect(await testProviderConnection(models, "deepseek", undefined, fetcher)).toBe(
      "missing-credential",
    );
    const error = await discoverSavedModels(models, "deepseek", undefined, fetcher).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(DiscoveryFailed);
    expect(error).toMatchObject({
      kind: "invalid",
      message: "The provider has no usable credential",
    });
    expect(sent).toHaveLength(2);
  });

  it("moves only whole path segments", () => {
    const openai = catalogModels("openai")[0]!;
    const provider = { ...opencodeGoProvider(), baseUrl: "https://x.example/v1" };
    const rebase = endpointRebase(provider, "https://proxy.example.com/v1");
    expect(rebase({ ...openai, baseUrl: "https://x.example/v1" }).baseUrl).toBe(
      "https://proxy.example.com/v1",
    );
    expect(rebase({ ...openai, baseUrl: "https://x.example/v1/chat" }).baseUrl).toBe(
      "https://proxy.example.com/v1/chat",
    );
    expect(rebase({ ...openai, baseUrl: "https://x.example/v10" }).baseUrl).toBe(
      "https://x.example/v10",
    );
  });

  it("never sends OpenCode Go's Vault key to opencode.ai while its endpoint is moved", async () => {
    const vaultKey = "vault-key-for-the-proxy";
    const readEnv = (name: string) => (name === "OPENCODE_API_KEY" ? "lane-go-key" : undefined);
    const { sent, fetcher } = recorder();
    const list = goModelListSource(readEnv);
    await list.liveIds(fetcher, vaultKey, "https://proxy.example.com/go");
    expect(sent.at(-1)!.url).toBe("https://proxy.example.com/go/v1/models");
    expect(sent.at(-1)!.headers.get("Authorization")).toBe(`Bearer ${vaultKey}`);
    // No Vault key: the lane's opencode.ai key never goes to the override.
    const before = sent.length;
    expect(await list.liveIds(fetcher, undefined, "https://proxy.example.com/go")).toEqual([]);
    expect(sent).toHaveLength(before);
    await list.liveIds(fetcher, vaultKey, undefined);
    expect(sent.at(-1)!.url).toBe("https://opencode.ai/inference/go/v1/models");

    const usage = goUsageSource(readEnv)!;
    await usage.read(fetcher, vaultKey, "https://proxy.example.com/go");
    expect(sent.at(-1)!.url).toMatch(/^https:\/\/opencode\.ai\//);
    expect(sent.at(-1)!.headers.get("Authorization")).toBe("Bearer lane-go-key");
    const unkeyed = goUsageSource(() => undefined)!;
    const count = sent.length;
    expect(await unkeyed.read(fetcher, vaultKey, "https://proxy.example.com/go")).toBeUndefined();
    expect(sent).toHaveLength(count);
    expect(JSON.stringify(sent.map(({ url }) => url))).not.toContain(vaultKey);
  });
});

describe("live model discovery", () => {
  it("borrows facts by exact ID or after removing one vendor prefix, without borrowing API or prices", () => {
    const model = catalogModels("anthropic")[0]!;
    const prefixed = "reseller/" + model.id;
    const nested = "another/" + prefixed;
    const found = parseDiscoveredModels(
      {
        data: [
          { id: model.id },
          { id: prefixed },
          { id: nested },
          { id: "our-embedding", context_length: 8192 },
        ],
      },
      "gateway",
    );
    for (const [index, id] of [model.id, prefixed].entries()) {
      expect(found[index]).toMatchObject({
        id,
        name: model.name,
        contextWindow: model.contextWindow,
        maxTokens: model.maxTokens,
        reasoning: model.reasoning,
        input: model.input,
        inCatalog: false,
      });
      expect(found[index]).not.toHaveProperty("api");
      expect(found[index]).not.toHaveProperty("cost");
    }
    expect(found[2]).toMatchObject({
      id: nested,
      contextWindow: 128_000,
      maxTokens: 16_000,
      reasoning: false,
      input: ["text"],
    });
    expect(found[3]).toMatchObject({
      id: "our-embedding",
      contextWindow: 8192,
      maxTokens: 8192,
      reasoning: false,
      input: ["text"],
    });
  });

  it("reads OpenAI, Anthropic and Google lists, enriching catalog models", () => {
    const known = catalogModels("anthropic")[0]!;
    expect(
      parseDiscoveredModels(
        {
          data: [
            { id: known.id, display_name: "ignored" },
            { id: "new-one", display_name: "New one" },
            { id: "has space" },
            {},
            { id: "new-one" },
          ],
        },
        "anthropic",
      ),
    ).toEqual([
      expect.objectContaining({
        id: known.id,
        name: known.name,
        contextWindow: known.contextWindow,
        inCatalog: true,
      }),
      {
        id: "new-one",
        name: "New one",
        inCatalog: false,
        contextWindow: 128_000,
        maxTokens: 16_000,
        reasoning: false,
        input: ["text"],
      },
    ]);
    expect(
      parseDiscoveredModels(
        {
          models: [
            {
              name: "models/gem-x",
              displayName: "Gem X",
              inputTokenLimit: 1_000_000,
              outputTokenLimit: 8192,
            },
          ],
        },
        "custom",
      ),
    ).toEqual([
      {
        id: "gem-x",
        name: "Gem X",
        contextWindow: 1_000_000,
        maxTokens: 8192,
        inCatalog: false,
        reasoning: false,
        input: ["text"],
      },
    ]);
    expect(() => parseDiscoveredModels({ nope: [] }, "custom")).toThrow(DiscoveryFailed);
    expect(() => parseDiscoveredModels("text", "custom")).toThrow("isn't a model list");
  });

  it("uses explicit live effort levels and route for new models outside the catalog", () => {
    const model = (id: string, effort: string[]) => ({
      id,
      capabilities: { reasoning: { supported: true, effort } },
      limit: { context: 128_000, output: 32_000 },
      modalities: { input: ["text", "image/png"] },
      recommended_api: "responses",
      api: { responses: { base_url: "https://opencode.ai/inference/go/openai/v1" } },
    });
    const found = parseDiscoveredModels(
      {
        data: [
          model("future-ember-9-free", ["minimal", "low", "medium", "high", "xhigh", "max"]),
          model("future-savant-9-free", ["low", "high", "max"]),
          model("future-reasoner", ["none", "high", "unsupported"]),
        ],
      },
      MODEL_PROVIDER,
    );
    expect(found.map(({ supportedThinkingLevels }) => supportedThinkingLevels)).toEqual([
      ["minimal", "low", "medium", "high", "xhigh", "max"],
      ["low", "high", "max"],
      ["off", "high"],
    ]);
    for (const entry of found) {
      expect(entry).toMatchObject({
        api: "openai-responses",
        contextWindow: 128_000,
        maxTokens: 32_000,
        reasoning: true,
        input: ["text", "image"],
        inCatalog: false,
      });
    }
  });

  it("keeps reasoning on when a model says it thinks but lists no effort levels", () => {
    const [found] = parseDiscoveredModels(
      {
        data: [
          {
            id: "future-thinker",
            capabilities: { reasoning: { supported: true } },
            limit: { context: 64_000, output: 8_000 },
          },
        ],
      },
      MODEL_PROVIDER,
    );
    expect(found).toMatchObject({ reasoning: true, inCatalog: false });
    expect(found?.supportedThinkingLevels).toBeUndefined();
  });

  it("leaves a custom provider on its configured API whatever its list advertises", () => {
    const [found] = parseDiscoveredModels(
      {
        data: [
          {
            id: "gateway-model",
            recommended_api: "responses",
            api: { responses: { base_url: "https://gateway.example/v1" } },
          },
        ],
      },
      "my-gateway",
    );
    expect(found).toBeDefined();
    expect(found?.api).toBeUndefined();
  });

  it("sends each API's key header, and fails in its own words without the key or the answer", async () => {
    const key = "discovery-key-that-must-not-leak";
    const sent: { url: string; headers: Headers }[] = [];
    const answer = (response: () => Response) => async (url: string, init?: RequestInit) => {
      sent.push({ url, headers: new Headers(init?.headers) });
      expect(init?.redirect).toBe("manual");
      return response();
    };
    await discoverModels(
      {
        provider: "custom",
        baseUrl: "https://g.example.com/v1beta/",
        api: "google-generative-ai",
        apiKey: key,
      },
      answer(() => Response.json({ models: [] })),
    );
    expect(sent.at(-1)!.url).toBe("https://g.example.com/v1beta/models");
    expect(sent.at(-1)!.headers.get("x-goog-api-key")).toBe(key);
    expect(sent.at(-1)!.headers.get("Authorization")).toBeNull();
    for (const [response, reason] of [
      [() => new Response(key, { status: 401 }), "The provider refused the key (HTTP 401)"],
      [() => new Response(key, { status: 404 }), "The provider has no model list at this endpoint"],
      [() => new Response(key, { status: 500 }), "The provider answered HTTP 500"],
      [() => new Response(`not json ${key}`), "Its answer isn't JSON"],
      [
        () =>
          new Response(null, { status: 308, headers: { Location: `https://x.example/${key}` } }),
        "The provider answered with a redirect",
      ],
    ] as const) {
      const error = await discoverModels(
        {
          provider: "custom",
          baseUrl: "https://o.example.com/v1",
          api: "openai-completions",
          apiKey: key,
        },
        answer(response),
      ).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(DiscoveryFailed);
      expect((error as Error).message).toBe(reason);
      expect((error as Error).message).not.toContain(key);
    }
    const offline = await discoverModels(
      {
        provider: "custom",
        baseUrl: "https://o.example.com/v1",
        api: "openai-completions",
        apiKey: key,
      },
      async () => {
        throw new Error(`connect failed ${key}`);
      },
    ).catch((caught: unknown) => caught);
    expect((offline as Error).message).toBe("Could not reach the provider");
  });

  it("parses discover requests strictly, never quoting a key", () => {
    expect(parseProviderDiscoverRequest({ kind: "saved", provider: "openai" })).toEqual({
      kind: "saved",
      provider: "openai",
    });
    expect(
      parseProviderDiscoverRequest({ kind: "builtin", provider: "anthropic", apiKey: "  k  " }),
    ).toEqual({ kind: "builtin", provider: "anthropic", apiKey: "k" });
    for (const bad of [
      { kind: "saved", provider: "Bad Id" },
      { kind: "builtin", provider: "anthropic", apiKey: "line\nbreak-secret" },
      { kind: "custom", baseUrl: "https://a.example.com", api: "nope" },
      { kind: "other" },
      { kind: "saved", provider: "openai", apiKey: "x" },
    ]) {
      let message = "";
      try {
        parseProviderDiscoverRequest(bad);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message, JSON.stringify(bad)).not.toBe("");
      expect(message).not.toContain("secret");
    }
  });
});

it("offers explicit live efforts for the same shipped ID but not for incomplete or ID-only discovery", async () => {
  const id = "deepseek-v4.1-flash";
  const find = (effort?: unknown) =>
    parseDiscoveredModels(
      {
        data: [
          {
            id,
            ...(effort === undefined
              ? {}
              : { capabilities: { reasoning: { supported: true, effort } } }),
          },
        ],
      },
      MODEL_PROVIDER,
    )[0]!;
  for (const effort of [undefined, [], ["high", "future"], ["none"], "low"]) {
    expect(find(effort).publishedEfforts).toBeUndefined();
  }
  const found = find(["low", "max"]);
  expect(found.publishedEfforts).toEqual({
    off: null,
    minimal: null,
    low: "low",
    medium: null,
    high: null,
    xhigh: null,
    max: "max",
  });
  expect(found.inCatalog).toBe(true);
  const models = createGoModels(() => "fake-test-key");
  const runtime = new ProviderRuntime(models);
  runtime.apply({
    providers: [],
    models: [
      {
        kind: "override",
        provider: MODEL_PROVIDER,
        modelId: id,
        thinkingLevelMap: found.publishedEfforts,
      },
    ],
  });
  const list = new ModelList(
    [{ provider: MODEL_PROVIDER, label: "Test", catalog: () => [], liveIds: async () => [id] }],
    fetch,
    undefined,
    runtime,
  );
  expect((await list.models()).models).toEqual([
    expect.objectContaining({ id, supportedThinkingLevels: ["low", "max"] }),
  ]);
  expect((await list.require({ provider: MODEL_PROVIDER, modelId: id })).compat).toMatchObject({
    thinkingFormat: "deepseek",
  });
});
