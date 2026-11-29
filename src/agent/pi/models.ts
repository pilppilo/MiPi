import type { Api, Model, ModelThinkingLevel, ThinkingLevelMap } from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import {
  createModels,
  createProvider,
  type MutableModels,
  type Provider,
} from "@earendil-works/pi-ai/models";
import { MODEL_THINKING_LEVELS } from "@earendil-works/pi-ai/providers/model-schema";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { deepseekProvider } from "@earendil-works/pi-ai/providers/deepseek";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { groqProvider } from "@earendil-works/pi-ai/providers/groq";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { opencodeGoProvider } from "@earendil-works/pi-ai/providers/opencode-go";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import { xaiProvider } from "@earendil-works/pi-ai/providers/xai";

export { clampThinkingLevel, getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";
export type { Api, Model } from "@earendil-works/pi-ai";
export type { Models } from "@earendil-works/pi-ai/models";

/** pi-ai's built-in OpenCode Go provider. It reads `OPENCODE_API_KEY` and sends OpenCode's session header. */
export const MODEL_PROVIDER = "opencode-go";

/** The default model when `MIPI_MODEL` is not set: in pi-ai 1.6.0's Go catalog as "DeepSeek V4.1 Flash 1017". */
export const DEFAULT_MODEL_ID = "deepseek-v4.1-flash";

/** Reads one Worker binding (var or secret) by name. */
export type ReadEnv = (name: string) => string | undefined;

/** The OpenCode Go models pi-ai knows (with their compat flags and prices). */
export function goModels() {
  return opencodeGoProvider().getModels();
}

/**
 * The model access Pi Durable uses for generation, compaction, hooks, and tools. pi-ai's default auth context reads
 * `globalThis.process.env`, which a Worker only has with Node compatibility turned on; here keys come straight from the
 * Worker's own bindings instead, so `OPENCODE_API_KEY` resolves without `nodejs_compat`.
 */
// pi-ledger L1: keys from Worker bindings, not process.env.
export function createGoModels(readEnv: ReadEnv): MutableModels {
  const models = createModels({
    authContext: {
      env: async (name) => {
        const value = readEnv(name);
        return typeof value === "string" && value.trim().length > 0 ? value : undefined;
      },
      // No files in a Worker.
      fileExists: async () => false,
    },
  });
  models.setProvider(opencodeGoProvider());
  return models;
}

// ---- Runtime providers (COD-270) ----

/**
 * pi-ai's providers the owner can turn on, by id. Each reads its key from the Worker's bindings (ledger L1), for
 * example `ANTHROPIC_API_KEY`; encrypted keys from the vault come in a later slice. OpenCode Go is on unless turned off.
 */
export const BUILTIN_PROVIDERS: Readonly<Record<string, () => Provider>> = {
  "opencode-go": opencodeGoProvider,
  anthropic: anthropicProvider,
  openai: openaiProvider,
  google: googleProvider,
  openrouter: openrouterProvider,
  deepseek: deepseekProvider,
  xai: xaiProvider,
  groq: groqProvider,
};

/** One built-in provider as pi-ai ships it, made once: its catalog is read for checks, never changed. */
const shipped = new Map<string, Provider>();
function shippedProvider(id: string): Provider | undefined {
  const create = BUILTIN_PROVIDERS[id];
  if (create === undefined) return undefined;
  let provider = shipped.get(id);
  if (provider === undefined) {
    provider = create();
    shipped.set(id, provider);
  }
  return provider;
}

/** The built-in providers by id and display name, in `BUILTIN_PROVIDERS` order. */
export function builtinProviderChoices(): { id: string; name: string }[] {
  return Object.keys(BUILTIN_PROVIDERS).map((id) => ({ id, name: shippedProvider(id)!.name }));
}

/** The chat APIs a custom provider gets, all four: each model picks one by its `api`. */
const customApis = () => ({
  "anthropic-messages": anthropicMessagesApi(),
  "google-generative-ai": googleGenerativeAIApi(),
  "openai-completions": openAICompletionsApi(),
  "openai-responses": openAIResponsesApi(),
});

/** What the seam reads of one configured provider (`ProviderSetting` on the wire). */
export type SeamProvider =
  | { readonly kind: "builtin"; readonly id: string; readonly enabled: boolean }
  | {
      readonly kind: "custom";
      readonly id: string;
      readonly name: string;
      readonly baseUrl: string;
      readonly api: string;
      readonly headers?: Readonly<Record<string, string>>;
      readonly enabled: boolean;
    };

/** What the seam reads of one configured model (`ModelSetting` on the wire). */
export type SeamModel =
  | {
      readonly kind: "custom";
      readonly provider: string;
      readonly id: string;
      readonly name: string;
      readonly api?: string;
      readonly contextWindow: number;
      readonly maxTokens: number;
      readonly reasoning: boolean;
      readonly supportedThinkingLevels?: readonly ModelThinkingLevel[];
      readonly input: readonly ("text" | "image")[];
      readonly cost?: {
        readonly input: number;
        readonly output: number;
        readonly cacheRead: number;
        readonly cacheWrite: number;
      };
    }
  | {
      readonly kind: "override";
      readonly provider: string;
      readonly modelId: string;
      readonly contextWindow?: number;
      readonly maxTokens?: number;
      readonly thinkingLevelMap?: Readonly<Partial<Record<ModelThinkingLevel, string | null>>>;
    };

export interface SeamConfig {
  readonly providers: readonly SeamProvider[];
  readonly models: readonly SeamModel[];
}

/**
 * A thinking level map that makes pi-ai report exactly `levels` (`getSupportedThinkingLevels`): a level left out is
 * `null`, and `xhigh` and `max` need a value to count. The value is the level's own name, which the bundled APIs map.
 */
export function thinkingLevelMapFor(
  reasoning: boolean,
  levels: readonly ModelThinkingLevel[] | undefined,
): ThinkingLevelMap | undefined {
  if (!reasoning || levels === undefined) return undefined;
  const map: ThinkingLevelMap = {};
  for (const level of MODEL_THINKING_LEVELS) {
    if (!levels.includes(level)) map[level] = null;
    else if (level === "xhigh" || level === "max") map[level] = level;
  }
  return map;
}

/** One provider's catalog models: what an override and a duplicate check look at. */
export function catalogModels(provider: string): readonly Model<Api>[] {
  return shippedProvider(provider)?.getModels() ?? [];
}

/**
 * The chat APIs a built-in provider streams, in catalog order: exactly the APIs of its catalog models (pi-ai 1.6.1 wires
 * one API for most, two for OpenRouter, four for OpenCode Go). A custom model on it must use one of these, so its
 * endpoint comes from a catalog model of the same API.
 */
export function builtinApis(provider: string): readonly string[] {
  return [...new Set(catalogModels(provider).map(({ api }) => api))];
}

/**
 * Applies the owner's provider and model settings to a `MutableModels`, again on every change (hot reload): built-in
 * providers turned on or off, custom providers set or removed, and custom models and overrides merged into their
 * provider's list. Providers the settings never named are left as they are, so OpenCode Go stays on by default and a
 * test's own provider is untouched. Compaction reserves follow by themselves: the harness reads `getModels()` on each
 * run (`compactionSettings`).
 */
export class ProviderRuntime {
  readonly #models: MutableModels;
  /** The models this runtime changes. */
  readonly target: MutableModels;
  /** The built-in providers registered before any setting: on unless a setting turns them off. */
  readonly #defaultOn: ReadonlySet<string>;
  /** Providers this runtime touched last time, to undo the ones a new configuration no longer names. */
  #touched = new Set<string>();
  /** `provider/id` of every custom model in effect. */
  #custom = new Set<string>();
  /** Providers on because of a setting (not by default), in settings order. */
  #configured: { id: string; name: string }[] = [];

  constructor(models: MutableModels) {
    this.#models = models;
    this.target = models;
    this.#defaultOn = new Set(
      Object.keys(BUILTIN_PROVIDERS).filter((id) => models.getProvider(id) !== undefined),
    );
  }

  apply(config: SeamConfig): void {
    const added = new Map<string, Model<Api>[]>();
    const overrides = new Map<string, Extract<SeamModel, { kind: "override" }>>();
    const custom = new Set<string>();
    for (const model of config.models) {
      if (model.kind === "override") {
        overrides.set(model.provider + "/" + model.modelId, model);
        continue;
      }
      const list = added.get(model.provider) ?? [];
      list.push(this.#customModel(model, config));
      added.set(model.provider, list);
      custom.add(model.provider + "/" + model.id);
    }
    const adjust = (model: Model<Api>): Model<Api> => {
      const override = overrides.get(model.provider + "/" + model.id);
      if (override === undefined) return model;
      return {
        ...model,
        ...(override.contextWindow === undefined ? {} : { contextWindow: override.contextWindow }),
        ...(override.maxTokens === undefined ? {} : { maxTokens: override.maxTokens }),
        ...(override.thinkingLevelMap === undefined
          ? {}
          : { thinkingLevelMap: { ...model.thinkingLevelMap, ...override.thinkingLevelMap } }),
      };
    };
    const settings = new Map(config.providers.map((setting) => [setting.id, setting]));
    const mentioned = new Set([
      ...settings.keys(),
      ...added.keys(),
      ...[...overrides.values()].map(({ provider }) => provider),
    ]);
    const configured: { id: string; name: string }[] = [];
    const touched = new Set<string>();

    for (const [id, create] of Object.entries(BUILTIN_PROVIDERS)) {
      // Untouched by every setting, now and before: leave it as it was registered.
      if (!mentioned.has(id) && !this.#touched.has(id)) continue;
      touched.add(id);
      const setting = settings.get(id);
      const on = setting === undefined ? this.#defaultOn.has(id) : setting.enabled;
      if (!on) {
        this.#models.deleteProvider(id);
        continue;
      }
      const provider = withModels(create(), added.get(id) ?? [], adjust);
      this.#models.setProvider(provider);
      if (setting !== undefined && !this.#defaultOn.has(id)) {
        configured.push({ id, name: provider.name });
      }
    }
    for (const setting of config.providers) {
      if (setting.kind !== "custom") continue;
      touched.add(setting.id);
      if (!setting.enabled) {
        this.#models.deleteProvider(setting.id);
        continue;
      }
      const base = createProvider({
        id: setting.id,
        name: setting.name,
        baseUrl: setting.baseUrl,
        // Keyless until the vault keeps provider keys (slice 3): the endpoint is called without one.
        auth: { apiKey: { name: setting.name + " key", resolve: async () => ({ auth: {} }) } },
        models: [],
        api: customApis(),
      });
      this.#models.setProvider(withModels(base, added.get(setting.id) ?? [], adjust));
      configured.push({ id: setting.id, name: setting.name });
    }
    // A custom provider applied before and no longer in the settings goes.
    for (const id of this.#touched) {
      if (!touched.has(id) && BUILTIN_PROVIDERS[id] === undefined) this.#models.deleteProvider(id);
    }
    this.#touched = touched;
    this.#custom = custom;
    this.#configured = configured;
  }

  /** A provider's registered chat models, or undefined when it is off (`ConfiguredModels`). */
  models(provider: string): readonly Model<Api>[] | undefined {
    return this.#models.getProvider(provider) === undefined
      ? undefined
      : this.#models.getModels(provider);
  }

  /** The built-in providers on before any setting. */
  defaultOn(): ReadonlySet<string> {
    return this.#defaultOn;
  }

  /** Whether the owner inserted this model (`source: "custom"`). */
  isCustom(provider: string, id: string): boolean {
    return this.#custom.has(provider + "/" + id);
  }

  /** Providers on because of the settings, beyond the ones with a live model list. */
  configured(): readonly { id: string; name: string }[] {
    return this.#configured;
  }

  #customModel(model: Extract<SeamModel, { kind: "custom" }>, config: SeamConfig): Model<Api> {
    const provider = config.providers.find(({ id }) => id === model.provider);
    const custom = provider?.kind === "custom" ? provider : undefined;
    const api = model.api ?? custom?.api ?? builtinApis(model.provider)[0];
    // A built-in provider's endpoint for this API: its catalog's (`refusedModel` checks the API is one of them).
    const baseUrl =
      custom?.baseUrl ??
      catalogModels(model.provider).find((candidate) => candidate.api === api)?.baseUrl;
    if (api === undefined || baseUrl === undefined || baseUrl.length === 0) {
      throw new Error(
        `${model.provider}/${model.id} has no endpoint for ${api ?? "any API"}: its provider doesn't stream that API`,
      );
    }
    const thinkingLevelMap = thinkingLevelMapFor(model.reasoning, model.supportedThinkingLevels);
    return {
      id: model.id,
      name: model.name,
      api,
      provider: model.provider,
      baseUrl,
      reasoning: model.reasoning,
      ...(thinkingLevelMap === undefined ? {} : { thinkingLevelMap }),
      input: [...model.input],
      cost: model.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
      ...(custom?.headers === undefined ? {} : { headers: { ...custom.headers } }),
    };
  }
}

// pi-ledger L16: a copy of pi-ai's provider object with other model lists.
/**
 * `base` with `added` models after its own, and every model passed through `adjust`. pi-ai's providers are plain
 * objects of closures (`createProvider`), so a copy with other model lists streams the same way.
 */
function withModels(
  base: Provider,
  added: readonly Model<Api>[],
  adjust: (model: Model<Api>) => Model<Api>,
): Provider {
  const chat = [...base.getModels().map(adjust), ...added];
  const others = (base.getAllModels?.() ?? []).filter(
    (model) => model.type !== undefined && model.type !== "chat",
  );
  return { ...base, getModels: () => chat, getAllModels: () => [...chat, ...others] };
}
