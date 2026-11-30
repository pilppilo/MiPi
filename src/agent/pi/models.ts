import {
  lazyStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AuthContext,
  type Model,
  type ModelThinkingLevel,
  type ThinkingLevelMap,
} from "@earendil-works/pi-ai";
import { partialFormLength, scrubPattern, secretForms } from "../vault-scrub.ts";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import {
  createModels,
  createProvider,
  type MutableModels,
  type Models,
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
import { fetchNoRedirect } from "../../lib/fetch-no-redirect.ts";

export { clampThinkingLevel, getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";
export type { Api, Model } from "@earendil-works/pi-ai";
export type { Models } from "@earendil-works/pi-ai/models";

/** pi-ai's built-in OpenCode Go provider. It reads `OPENCODE_API_KEY` and sends OpenCode's session header. */
export const MODEL_PROVIDER = "opencode-go";

/** The default model when `MIPI_MODEL` is not set: in pi-ai 1.6.0's Go catalog as "DeepSeek V4.1 Flash 1017". */
export const DEFAULT_MODEL_ID = "deepseek-v4.1-flash";

/** Reads one Worker binding (var or secret) by name. */
export type ReadEnv = (name: string) => string | undefined;
export type ReadProviderKey = (provider: string) => Promise<string | undefined>;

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
export function createGoModels(readEnv: ReadEnv, readKey?: ReadProviderKey): MutableModels {
  const models = createModels({ authContext: workerAuthContext(readEnv) });
  models.setProvider(withVaultAuth(opencodeGoProvider(), readKey));
  return models;
}

function workerAuthContext(readEnv: ReadEnv): AuthContext {
  return {
    env: async (name) => {
      const value = readEnv(name);
      return value?.trim() ? value : undefined;
    },
    fileExists: async () => false,
  };
}

/** Read whether a disabled built-in has usable Worker bindings without registering it. */
export async function builtinHasBinding(id: string, readEnv: ReadEnv): Promise<boolean> {
  const resolved = await shippedProvider(id)?.auth.apiKey?.resolve({
    ctx: workerAuthContext(readEnv),
    signal: AbortSignal.timeout(1000),
  });
  return resolved !== undefined;
}

// ---- Runtime providers (COD-270) ----

/**
 * pi-ai's providers the owner can turn on, by id. Each reads its key from the Worker's bindings (ledger L1), for
 * example `ANTHROPIC_API_KEY`, when no Vault key resolves. OpenCode Go is on unless turned off.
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

/** Use the Vault key before the provider binding lookup. */
// pi-ledger L16: copy pi-ai’s plain provider object while replacing its auth and stream closures.
function withVaultAuth(provider: Provider, readKey?: ReadProviderKey): Provider {
  const apiKey = provider.auth.apiKey;
  if (readKey === undefined || apiKey === undefined) return provider;
  return {
    ...provider,
    stream: (model, context, options) =>
      guardedStream(model, options?.apiKey, options?.signal, () =>
        provider.stream(model, context, options),
      ),
    streamSimple: (model, context, options) =>
      guardedStream(model, options?.apiKey, options?.signal, () =>
        provider.streamSimple(model, context, options),
      ),
    auth: {
      ...provider.auth,
      apiKey: {
        ...apiKey,
        resolve: async (context) => {
          const key = context.credential?.key ?? (await readKey(provider.id));
          context.signal.throwIfAborted();
          return key === undefined
            ? apiKey.resolve(context)
            : { auth: { apiKey: key }, source: "vault" };
        },
      },
    },
  };
}

/**
 * Refuse an upstream reply that echoes the request key, including across streamed deltas. Text and thinking deltas are
 * forwarded only once checked, and the end of each delta that could be the start of the key (in any form the scrubber
 * knows) is held back until the next delta settles it, so a key split across deltas never shows in part. Held text is
 * forwarded before the next other event: providers end a block before they start another.
 */
export function guardedStream(
  model: Model<Api>,
  key: string | undefined,
  signal: AbortSignal | undefined,
  start: () => AsyncIterable<AssistantMessageEvent>,
) {
  return lazyStream(
    model,
    async () => {
      if (key === undefined || key.length < 8) return start();
      const pattern = scrubPattern(key);
      const forms = secretForms(key);
      const echoesKey = (value: string): boolean => {
        pattern.lastIndex = 0;
        return pattern.test(value);
      };
      const refused = () => new Error("The provider response contained its authentication key");
      type TextDelta = Extract<AssistantMessageEvent, { type: "text_delta" | "thinking_delta" }>;
      return (async function* () {
        const tails = new Map<number, string>();
        const held = new Map<number, { readonly type: TextDelta["type"]; readonly text: string }>();
        let partial: AssistantMessage | undefined;
        // Progress rebuilt from checked text only.
        const forward = (
          index: number,
          type: TextDelta["type"],
          text: string,
        ): TextDelta | undefined => {
          const block = partial?.content[index];
          if (partial === undefined || block === undefined || text === "") return undefined;
          const content = [...partial.content];
          if (type === "text_delta" && block.type === "text") {
            content[index] = { ...block, text: block.text + text };
          } else if (type === "thinking_delta" && block.type === "thinking") {
            content[index] = { ...block, thinking: block.thinking + text };
          } else return undefined;
          partial = { ...partial, content };
          return { type, contentIndex: index, delta: text, partial };
        };
        const flush = function* () {
          for (const [index, { type, text }] of held) {
            held.delete(index);
            const event = forward(index, type, text);
            if (event !== undefined) yield event;
          }
        };
        try {
          for await (const upstream of start()) {
            if (
              upstream.type === "text_delta" ||
              upstream.type === "thinking_delta" ||
              upstream.type === "toolcall_delta"
            ) {
              const index = upstream.contentIndex;
              const joined = (tails.get(index) ?? "") + upstream.delta;
              if (echoesKey(joined)) throw refused();
              tails.set(index, joined.slice(-key.length * 9));
              // Tool arguments are published once their full block is checked.
              if (upstream.type === "toolcall_delta") continue;
              const pending = (held.get(index)?.text ?? "") + upstream.delta;
              const keep = Math.min(pending.length, partialFormLength(joined, forms));
              held.set(index, { type: upstream.type, text: pending.slice(pending.length - keep) });
              const event = forward(index, upstream.type, pending.slice(0, pending.length - keep));
              if (event !== undefined) yield event;
              continue;
            }

            const event = structuredClone(upstream);
            if (echoesKey(JSON.stringify(event))) throw refused();
            // Checked whole, the event shows the held text anyway: forward it first, in order.
            yield* flush();
            if (event.type !== "done" && event.type !== "error") partial = event.partial;
            yield event;
          }
          yield* flush();
        } catch (error) {
          // lazyStream keeps only a thrown error's message (pi-ai's error message has no name or status), so the
          // message is all that is checked and passed on. A provider's own failures arrive as `error` events above.
          if (!(error instanceof Error)) throw new Error("The provider request failed");
          if (echoesKey(error.message)) throw refused();
          throw new Error(error.message);
        }
      })();
    },
    undefined,
    signal,
  );
}

/** Tests the configured endpoint with a bounded, read-only model-list request. */
export async function testProviderConnection(
  models: Models,
  id: string,
  custom: Extract<SeamProvider, { kind: "custom" }> | undefined,
  fetcher: typeof fetch = fetch,
): Promise<number | "missing-credential" | undefined> {
  const provider = models.getProvider(id);
  const auth = (await models.getAuth(id))?.auth;
  if (auth?.apiKey === undefined && Object.keys(auth?.headers ?? {}).length === 0)
    return "missing-credential";
  const model = provider?.getModels()[0];
  const baseUrl = custom?.baseUrl ?? provider?.baseUrl ?? model?.baseUrl;
  if (baseUrl === undefined) return undefined;
  const url = new URL(baseUrl);
  const api = custom?.api ?? model?.api;
  const headers = new Headers(custom?.headers);
  for (const [name, value] of Object.entries(auth?.headers ?? {})) {
    if (typeof value === "string") headers.set(name, value);
  }
  if (id === MODEL_PROVIDER) url.pathname = "/inference/go/v1/models";
  else if (id === "openrouter") url.pathname = url.pathname.replace(/\/+$/, "") + "/models/user";
  else if (api === "anthropic-messages") {
    const base = url.pathname.replace(/\/+$/, "");
    url.pathname = (base.endsWith("/v1") ? base : base + "/v1") + "/models";
    headers.set("anthropic-version", "2023-06-01");
    if (auth?.apiKey !== undefined) headers.set("x-api-key", auth.apiKey);
  } else if (api === "google-generative-ai") {
    const base = url.pathname.replace(/\/+$/, "");
    url.pathname = (base === "" ? "/v1beta" : base) + "/models";
    if (auth?.apiKey !== undefined) headers.set("x-goog-api-key", auth.apiKey);
  } else url.pathname = url.pathname.replace(/\/+$/, "") + "/models";
  if (
    auth?.apiKey !== undefined &&
    (id === MODEL_PROVIDER ||
      id === "openrouter" ||
      (api !== "anthropic-messages" && api !== "google-generative-ai"))
  ) {
    headers.set("Authorization", `Bearer ${auth.apiKey}`);
  }
  // The key goes to this host only: a redirect is refused (`RedirectRefused`), never followed.
  const response = await fetchNoRedirect(
    url,
    { headers, signal: AbortSignal.timeout(10_000) },
    fetcher,
  );
  await response.body?.cancel().catch(() => undefined);
  return response.status;
}

/** One built-in provider as pi-ai ships it, made once for read-only catalog checks. */
const shipped = new Map<string, Provider>();
function shippedProvider(id: string): Provider | undefined {
  const create = Object.hasOwn(BUILTIN_PROVIDERS, id) ? BUILTIN_PROVIDERS[id] : undefined;
  if (create === undefined) return undefined;
  let provider = shipped.get(id);
  if (provider === undefined) {
    provider = create();
    shipped.set(id, provider);
  }
  return provider;
}

/**
 * What a provider's catalog models call, as one endpoint: the URL they share, or, when they differ only below one
 * origin, their longest common path (OpenCode Go's three APIs under `https://opencode.ai/inference/go`). Undefined when
 * they share no origin, or no model has a URL.
 */
export function commonEndpoint(urls: readonly string[]): string | undefined {
  const distinct = [...new Set(urls.filter((url) => url.length > 0))];
  if (distinct.length <= 1) return distinct[0];
  let parsed: URL[];
  try {
    parsed = distinct.map((url) => new URL(url));
  } catch {
    return undefined;
  }
  const origin = parsed[0]!.origin;
  if (parsed.some((url) => url.origin !== origin)) return undefined;
  const paths = parsed.map((url) => url.pathname.split("/").filter((part) => part !== ""));
  const shared: string[] = [];
  for (const [index, part] of paths[0]!.entries()) {
    if (!paths.every((path) => path[index] === part)) break;
    shared.push(part);
  }
  return shared.length === 0 ? origin : `${origin}/${shared.join("/")}`;
}

/**
 * The built-in providers by id, display name and endpoint, in `BUILTIN_PROVIDERS` order. The endpoint is the provider's
 * own base URL, else what its catalog models share (`commonEndpoint`).
 */
export function builtinProviderChoices(): { id: string; name: string; baseUrl?: string }[] {
  return Object.keys(BUILTIN_PROVIDERS).map((id) => {
    const provider = shippedProvider(id)!;
    const baseUrl =
      provider.baseUrl || commonEndpoint(provider.getModels().map(({ baseUrl }) => baseUrl));
    return { id, name: provider.name, ...(baseUrl ? { baseUrl } : {}) };
  });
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
  readonly #readKey: ReadProviderKey | undefined;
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

  constructor(models: MutableModels, readKey?: ReadProviderKey) {
    this.#models = models;
    this.#readKey = readKey;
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
      this.#models.setProvider(withVaultAuth(provider, this.#readKey));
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
        auth: { apiKey: { name: setting.name + " key", resolve: async () => ({ auth: {} }) } },
        models: [],
        api: customApis(),
      });
      this.#models.setProvider(
        withVaultAuth(withModels(base, added.get(setting.id) ?? [], adjust), this.#readKey),
      );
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
