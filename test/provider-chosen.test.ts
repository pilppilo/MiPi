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
  DiscoveryFailed,
  endpointRebase,
  goModels,
  MODEL_PROVIDER,
  modelListRequest,
  parseDiscoveredModels,
  ProviderRuntime,
} from "../src/agent/pi/models.ts";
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

describe("live model discovery", () => {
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
      { id: "new-one", name: "New one", inCatalog: false },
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
      { id: "gem-x", name: "Gem X", contextWindow: 1_000_000, maxTokens: 8192, inCatalog: false },
    ]);
    expect(() => parseDiscoveredModels({ nope: [] }, "custom")).toThrow(DiscoveryFailed);
    expect(() => parseDiscoveredModels("text", "custom")).toThrow("isn't a model list");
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
