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
  getSupportedThinkingLevels,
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
import { fetchNoRedirect, RedirectRefused } from "../../lib/fetch-no-redirect.ts";
import { readCapped } from "../../lib/read-capped.ts";
import { DEFAULT_MODEL_CONTEXT_WINDOW, DEFAULT_MODEL_MAX_TOKENS } from "../../protocol.ts";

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
export function createGoModels(
  readEnv: ReadEnv,
  readKey?: ReadProviderKey,
  modelPayload?: ModelPayloadTransform,
): MutableModels {
  const models = createModels({ authContext: workerAuthContext(readEnv) });
  models.setProvider(withVaultAuth(withModelPayload(opencodeGoProvider(), modelPayload), readKey));
  return models;
}

/** A provider extension can fill request fields through pi-ai's public payload callback. */
export type ModelPayloadTransform = (
  payload: unknown,
  model: Model<Api>,
) => unknown | Promise<unknown>;

// pi-ledger L21: adapt registered provider request fields to pi-ai's payload callback.
function withModelPayload(
  provider: Provider,
  transform: ModelPayloadTransform | undefined,
): Provider {
  if (transform === undefined) return provider;
  const onPayload =
    <T extends Model<Api>>(previous: ((payload: unknown, model: T) => unknown) | undefined) =>
    async (payload: unknown, model: T): Promise<unknown> => {
      const replacement = await previous?.(payload, model);
      const body = replacement === undefined ? payload : replacement;
      const updated = await transform(body, model);
      return updated === undefined ? body : updated;
    };
  return {
    ...provider,
    stream: (model, context, options) =>
      provider.stream(model, context, {
        ...options,
        onPayload: onPayload(options?.onPayload),
      } as typeof options),
    streamSimple: (model, context, options) =>
      provider.streamSimple(model, context, {
        ...options,
        onPayload: onPayload(options?.onPayload),
      }),
  };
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
  return (await builtinBinding(id, readEnv)) !== undefined;
}

/**
 * The key a built-in provider's Worker bindings resolve to, without registering it (for example `ANTHROPIC_API_KEY`).
 * Only for its shipped endpoint: the binding is the lane's key for that vendor.
 */
export async function builtinBindingKey(id: string, readEnv: ReadEnv): Promise<string | undefined> {
  return (await builtinBinding(id, readEnv))?.auth.apiKey;
}

function builtinBinding(id: string, readEnv: ReadEnv) {
  return (
    shippedProvider(id)?.auth.apiKey?.resolve({
      ctx: workerAuthContext(readEnv),
      signal: AbortSignal.timeout(1000),
    }) ?? Promise.resolve(undefined)
  );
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

/**
 * Use the Vault key before the provider binding lookup. `vaultOnly` (a built-in moved to the owner's endpoint, MIPI-93):
 * the Vault key or nothing, since the Worker bindings belong to the vendor's shipped endpoint.
 */
// pi-ledger L16: copy pi-ai’s plain provider object while replacing its auth and stream closures.
function withVaultAuth(provider: Provider, readKey?: ReadProviderKey, vaultOnly = false): Provider {
  const apiKey = provider.auth.apiKey;
  if (apiKey === undefined || (readKey === undefined && !vaultOnly)) return provider;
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
          const key = context.credential?.key ?? (await readKey?.(provider.id));
          context.signal.throwIfAborted();
          if (key !== undefined) return { auth: { apiKey: key }, source: "vault" };
          return vaultOnly ? undefined : apiKey.resolve(context);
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
            // The provider fills in one message, ahead of the events read here: a block's start may hold its first
            // pieces already, which come again as deltas. It starts empty here, or they would show twice.
            if (event.type === "text_start" || event.type === "thinking_start") {
              const block = event.partial.content[event.contentIndex];
              if (block?.type === "text") block.text = "";
              else if (block?.type === "thinking" && block.redacted !== true) block.thinking = "";
            }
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

/** Where a provider's model list is, and how to ask for it: what a connection test and discovery both send. */
export interface ModelListTarget {
  /** The provider id: pi-ai's, for its own paths and catalog, or a custom one's. */
  readonly provider: string;
  readonly baseUrl: string;
  readonly api: string | undefined;
  readonly headers?: Readonly<Record<string, string>>;
  readonly apiKey?: string;
  /** Extra auth headers a provider's auth resolved to. */
  readonly authHeaders?: Readonly<Record<string, string>>;
}

/** The model-list request for `target`: URL and headers, with the key where that API takes it. */
export function modelListRequest(target: ModelListTarget): { url: URL; headers: Headers } {
  const { provider: id, api, apiKey } = target;
  const url = new URL(target.baseUrl);
  const headers = new Headers(target.headers);
  for (const [name, value] of Object.entries(target.authHeaders ?? {})) headers.set(name, value);
  const base = url.pathname.replace(/\/+$/, "");
  if (id === MODEL_PROVIDER) {
    // Go's models share `…/inference/go` (or the owner's override), and its list is OpenAI-shaped below it.
    url.pathname = (base.endsWith("/v1") ? base : base + "/v1") + "/models";
  } else if (id === "openrouter") url.pathname = base + "/models/user";
  else if (api === "anthropic-messages") {
    url.pathname = (base.endsWith("/v1") ? base : base + "/v1") + "/models";
    headers.set("anthropic-version", "2023-06-01");
    if (apiKey !== undefined) headers.set("x-api-key", apiKey);
  } else if (api === "google-generative-ai") {
    url.pathname = (base === "" ? "/v1beta" : base) + "/models";
    if (apiKey !== undefined) headers.set("x-goog-api-key", apiKey);
  } else url.pathname = base + "/models";
  if (
    apiKey !== undefined &&
    (id === MODEL_PROVIDER ||
      id === "openrouter" ||
      (api !== "anthropic-messages" && api !== "google-generative-ai"))
  ) {
    headers.set("Authorization", `Bearer ${apiKey}`);
  }
  return { url, headers };
}

/**
 * A registered provider's model-list target, with the key its auth resolves to: undefined when it has no endpoint,
 * `"missing-credential"` when a built-in one has no key. A custom provider may need none (a local or Access-protected
 * proxy), as `ProviderRuntime.credentialed` and a custom draft's discovery allow.
 */
async function savedTarget(
  models: Models,
  id: string,
  custom: Extract<SeamProvider, { kind: "custom" }> | undefined,
): Promise<ModelListTarget | "missing-credential" | undefined> {
  const provider = models.getProvider(id);
  const auth = (await models.getAuth(id))?.auth;
  if (
    custom === undefined &&
    auth?.apiKey === undefined &&
    Object.keys(auth?.headers ?? {}).length === 0
  )
    return "missing-credential";
  const model = provider?.getModels()[0];
  // A built-in provider's shared endpoint, moved by the owner's override (`ProviderRuntime.apply` sets it on the
  // registered copy). With no models chosen yet, OpenCode Go (no provider URL of its own) falls back to its shipped one.
  const shared =
    provider === undefined
      ? undefined
      : provider.baseUrl ||
        commonEndpoint(provider.getModels().map(({ baseUrl }) => baseUrl)) ||
        (custom === undefined ? builtinTarget(id, undefined)?.baseUrl : undefined);
  const baseUrl = custom?.baseUrl ?? shared ?? model?.baseUrl;
  if (baseUrl === undefined || baseUrl === "") return undefined;
  const authHeaders: Record<string, string> = {};
  for (const [name, value] of Object.entries(auth?.headers ?? {}))
    if (typeof value === "string") authHeaders[name] = value;
  return {
    provider: id,
    baseUrl,
    // No model chosen yet: the built-in's own API, so Anthropic and Google still get their own list request.
    api: custom?.api ?? model?.api ?? (custom === undefined ? builtinApis(id)[0] : undefined),
    ...(custom?.headers === undefined ? {} : { headers: custom.headers }),
    ...(auth?.apiKey === undefined ? {} : { apiKey: auth.apiKey }),
    authHeaders,
  };
}

/** Tests the configured endpoint with a bounded, read-only model-list request. */
export async function testProviderConnection(
  models: Models,
  id: string,
  custom: Extract<SeamProvider, { kind: "custom" }> | undefined,
  fetcher: typeof fetch = fetch,
): Promise<number | "missing-credential" | undefined> {
  const target = await savedTarget(models, id, custom);
  if (target === undefined || target === "missing-credential") return target;
  const { url, headers } = modelListRequest(target);
  // The key goes to this host only: a redirect is refused (`RedirectRefused`), never followed.
  const response = await fetchNoRedirect(
    url,
    { headers, signal: AbortSignal.timeout(10_000) },
    fetcher,
  );
  await response.body?.cancel().catch(() => undefined);
  return response.status;
}

// ---- Live model discovery (MIPI-93) ----

/** The most of a model list read: OpenRouter's whole list is well under it. */
export const MAX_DISCOVERY_BYTES = 4 * 1024 * 1024;
/** The most models one discovery answers with. */
export const MAX_DISCOVERED_MODELS = 2000;

/** One model a list answered with, enriched from pi-ai's catalog when it is there (`DiscoveredModel` on the wire). */
export interface SeamDiscoveredModel {
  readonly id: string;
  readonly name: string;
  readonly api?: string;
  readonly contextWindow?: number;
  readonly maxTokens?: number;
  readonly reasoning?: boolean;
  readonly supportedThinkingLevels?: readonly ModelThinkingLevel[];
  readonly input?: readonly ("text" | "image")[];
  readonly inCatalog: boolean;
}

/**
 * Why discovery found nothing, in MiPi's own words: no upstream text, URL or key ever goes in one. `invalid` is a
 * request that can't be checked as it stands (no credential), not a failed check; `unavailable` is a failed check.
 */
export class DiscoveryFailed extends Error {
  readonly kind: "invalid" | "unavailable";
  constructor(reason: string, kind: "invalid" | "unavailable" = "unavailable") {
    super(reason);
    this.name = "DiscoveryFailed";
    this.kind = kind;
  }
}

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const discoveryApis = {
  "chat-completions": "openai-completions",
  responses: "openai-responses",
  messages: "anthropic-messages",
  "generate-content": "google-generative-ai",
} as const;

function discoveredCapabilities(entry: Record<string, unknown>) {
  const limit = asRecord(entry.limit);
  const reasoning = asRecord(asRecord(entry.capabilities)?.reasoning);
  const effort: unknown = reasoning?.effort;
  const levels = Array.isArray(effort)
    ? MODEL_THINKING_LEVELS.filter(
        (level) => effort.includes(level === "off" ? "none" : level) || effort.includes(level),
      )
    : [];
  const modalities = asRecord(entry.modalities)?.input;
  const input = Array.isArray(modalities)
    ? modalities.some(
        (item: unknown) =>
          typeof item === "string" && (item === "image" || item.startsWith("image/")),
      )
      ? (["text", "image"] as const)
      : (["text"] as const)
    : undefined;
  const routes = asRecord(entry.api);
  const routeNames = Object.keys(routes ?? {});
  const route = entry.recommended_api ?? (routeNames.length === 1 ? routeNames[0] : undefined);
  const api = Object.entries(discoveryApis).find(
    ([name]) => name === route && asRecord(routes?.[name]) !== undefined,
  )?.[1];
  const hasEfforts = reasoning?.supported !== false && levels.some((level) => level !== "off");
  return {
    contextWindow: positive(limit?.context),
    maxTokens: positive(limit?.output),
    // `supported: true` with no `effort` list still means the model thinks: its levels come from the catalog or pi-ai.
    reasoning:
      hasEfforts || reasoning?.supported === true
        ? true
        : reasoning?.supported === false
          ? false
          : undefined,
    supportedThinkingLevels: hasEfforts ? levels : undefined,
    input,
    api,
  };
}

const positive = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
const shortText = (value: unknown, max: number): string | undefined =>
  typeof value === "string" && value.trim() !== "" && value.length <= max
    ? value.trim()
    : undefined;

/**
 * The models in a list's answer: OpenAI-shaped (`{ data: [{ id }] }`, OpenRouter and OpenCode Go too), Anthropic's
 * (`{ data: [{ id, display_name }] }`) or Google's (`{ models: [{ name: "models/…", displayName, inputTokenLimit,
 * outputTokenLimit }] }`). Entries without a usable id are skipped. Catalog facts and fallback limits fill the list.
 */
export function parseDiscoveredModels(body: unknown, provider: string): SeamDiscoveredModel[] {
  if (typeof body !== "object" || body === null)
    throw new DiscoveryFailed("Its answer isn't a model list");
  const record = body as { data?: unknown; models?: unknown };
  const items = Array.isArray(record.data)
    ? record.data
    : Array.isArray(record.models)
      ? record.models
      : undefined;
  if (items === undefined) throw new DiscoveryFailed("Its answer isn't a model list");
  const seen = new Set<string>();
  const found: SeamDiscoveredModel[] = [];
  for (const item of items) {
    if (found.length >= MAX_DISCOVERED_MODELS) break;
    if (typeof item !== "object" || item === null) continue;
    const entry = item as Record<string, unknown>;
    const rawId = shortText(entry.id, 200) ?? shortText(entry.name, 200)?.replace(/^models\//, "");
    if (rawId === undefined || /\s/.test(rawId) || seen.has(rawId)) continue;
    seen.add(rawId);
    const name =
      shortText(entry.display_name, 200) ??
      shortText(entry.displayName, 200) ??
      (entry.id === undefined ? undefined : shortText(entry.name, 200)) ??
      rawId;
    const capabilities = discoveredCapabilities(entry);
    const api = capabilities.api;
    // Only a built-in provider takes a discovered API, and only one its own catalog supplies endpoints for. A custom
    // provider keeps the API the owner configured: its base URL serves that one protocol, whatever its list advertises.
    const acceptsApi =
      api !== undefined &&
      shippedProvider(provider) !== undefined &&
      builtinApis(provider).includes(api);
    found.push(
      discoveredModelDefaults(rawId, provider, {
        ...capabilities,
        api: acceptsApi ? api : undefined,
        name,
        contextWindow:
          capabilities.contextWindow ??
          positive(entry.inputTokenLimit) ??
          positive(entry.context_length),
        maxTokens: capabilities.maxTokens ?? positive(entry.outputTokenLimit),
      }),
    );
  }
  return found;
}

/**
 * Reads a model list from `target` and parses it (`parseDiscoveredModels`). Every failure is a `DiscoveryFailed` in
 * MiPi's words: the request carries a key, so nothing of the answer, the URL or the error is passed on.
 */
export async function discoverModels(
  target: ModelListTarget,
  fetcher: (input: string, init?: RequestInit) => Promise<Response> = fetch,
): Promise<SeamDiscoveredModel[]> {
  const { url, headers } = modelListRequest(target);
  let response: Response;
  try {
    response = await fetchNoRedirect(
      url,
      { headers, signal: AbortSignal.timeout(10_000) },
      fetcher,
    );
  } catch (error) {
    throw new DiscoveryFailed(
      error instanceof RedirectRefused
        ? "The provider answered with a redirect"
        : "Could not reach the provider",
    );
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new DiscoveryFailed(
      response.status === 401 || response.status === 403
        ? `The provider refused the key (HTTP ${response.status})`
        : response.status === 404
          ? "The provider has no model list at this endpoint"
          : `The provider answered HTTP ${response.status}`,
    );
  }
  const { bytes, cut } = await readCapped(response, MAX_DISCOVERY_BYTES);
  if (cut) throw new DiscoveryFailed("Its model list is too large");
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new DiscoveryFailed("Its answer isn't JSON");
  }
  return parseDiscoveredModels(body, target.provider);
}

/** A registered provider's live models, read with the key its auth resolves to (MIPI-93). */
export async function discoverSavedModels(
  models: Models,
  id: string,
  custom: Extract<SeamProvider, { kind: "custom" }> | undefined,
  fetcher?: (input: string, init?: RequestInit) => Promise<Response>,
): Promise<SeamDiscoveredModel[]> {
  const target = await savedTarget(models, id, custom);
  if (target === "missing-credential")
    throw new DiscoveryFailed("The provider has no usable credential", "invalid");
  if (target === undefined) throw new DiscoveryFailed("The provider has no model-list endpoint");
  return discoverModels(target, fetcher);
}

/** A pi-ai provider's own endpoint and first API, for a draft that names one and moves no endpoint. */
export function builtinTarget(
  id: string,
  baseUrl: string | undefined,
): { readonly baseUrl: string; readonly api: string } | undefined {
  const provider = shippedProvider(id);
  if (provider === undefined) return undefined;
  const shared =
    provider.baseUrl || commonEndpoint(provider.getModels().map((model) => model.baseUrl));
  const endpoint = baseUrl ?? shared;
  const api = builtinApis(id)[0];
  return endpoint === undefined || endpoint === "" || api === undefined
    ? undefined
    : { baseUrl: endpoint, api };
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
  | {
      readonly kind: "builtin";
      readonly id: string;
      readonly enabled: boolean;
      readonly chosenModels?: readonly string[];
      readonly baseUrl?: string;
      readonly removed?: true;
    }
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

let catalogIndex: ReadonlyMap<string, ReadonlyMap<string, Model<Api>>> | undefined;

/** The shipped catalogs are static. Index them once for both a single lookup and a full discovery list. */
// pi-ledger L20: borrow model facts across catalogs while retaining the configured provider's API and pricing.
export function lookupCatalogModel(
  id: string,
  provider: string,
): { readonly match: "provider" | "other"; readonly model: Model<Api> } | undefined {
  catalogIndex ??= new Map(
    Object.keys(BUILTIN_PROVIDERS).map((key) => [
      key,
      new Map(catalogModels(key).map((model) => [model.id, model])),
    ]),
  );
  const own = catalogIndex.get(provider)?.get(id);
  if (own !== undefined) return { match: "provider", model: own };
  for (const catalog of catalogIndex.values()) {
    const exact = catalog.get(id);
    if (exact !== undefined) return { match: "other", model: exact };
  }
  const slash = id.indexOf("/");
  if (slash < 1) return undefined;
  const vendor = id.slice(0, slash);
  const bare = id.slice(slash + 1);
  const vendorModel = catalogIndex.get(vendor)?.get(bare);
  if (vendorModel !== undefined) return { match: "other", model: vendorModel };
  for (const catalog of catalogIndex.values()) {
    const model = catalog.get(bare);
    if (model !== undefined) return { match: "other", model };
  }
  return undefined;
}

/**
 * How a custom model on Google's API takes thinking, tool call ids and strict tools, from Google's own catalog. Without it
 * pi-ai goes by the version in the ID, and one without a version (`gemini-helium`) would be sent a token budget. Not
 * through `lookupCatalogModel`: `google/gemini-helium` is also OpenRouter's, on another API. Only for this API: the
 * others' flags are also about the endpoint, which here is the owner's.
 */
// pi-ledger L20: the catalog's facts about the model, whichever provider serves it.
function geminiCompat(id: string, api: string): Model<Api>["compat"] {
  if (api !== "google-generative-ai") return undefined;
  const bare = id.replace(/^google\//, "");
  return catalogModels("google").find((model) => model.id === bare && model.api === api)?.compat;
}

/**
 * A custom model's price (MIPI-189): what the owner typed, 0 included, else its own provider's catalog price for the same
 * ID, which pi-ai may have added since. Never another provider's, which bills its own. Undefined: none is known.
 */
function customCost(model: Extract<SeamModel, { kind: "custom" }>): Model<Api>["cost"] | undefined {
  if (model.cost !== undefined) return model.cost;
  const known = lookupCatalogModel(model.id, model.provider);
  return known?.match === "provider" ? known.model.cost : undefined;
}

/** Facts for a typed or discovered ID. Only an exact match on the target provider keeps its API. */
export function discoveredModelDefaults(
  id: string,
  provider: string,
  supplied?: {
    readonly name: string;
    readonly contextWindow: number | undefined;
    readonly maxTokens: number | undefined;
    readonly reasoning?: boolean | undefined;
    readonly supportedThinkingLevels?: readonly ModelThinkingLevel[] | undefined;
    readonly input?: readonly ("text" | "image")[] | undefined;
    readonly api?: string | undefined;
  },
): SeamDiscoveredModel {
  // pi-ledger L20: the live list may supply its own facts ahead of a borrowed catalog match.
  const known = lookupCatalogModel(id, provider);
  if (
    known?.match === "provider" ||
    (known !== undefined && supplied?.api === undefined && supplied?.reasoning === undefined)
  ) {
    const { match, model } = known;
    return {
      id,
      name: model.name,
      ...(match === "provider" ? { api: model.api } : {}),
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
      reasoning: model.reasoning,
      supportedThinkingLevels: getSupportedThinkingLevels(model),
      input: model.input,
      inCatalog: match === "provider",
    };
  }
  const reasoning = supplied?.reasoning ?? known?.model.reasoning ?? false;
  const levels =
    supplied?.supportedThinkingLevels ??
    (reasoning && known !== undefined ? getSupportedThinkingLevels(known.model) : undefined);
  const contextWindow =
    supplied?.contextWindow ?? known?.model.contextWindow ?? DEFAULT_MODEL_CONTEXT_WINDOW;
  return {
    id,
    name: supplied?.name ?? id,
    contextWindow,
    maxTokens: Math.min(
      supplied?.maxTokens ?? known?.model.maxTokens ?? DEFAULT_MODEL_MAX_TOKENS,
      contextWindow,
    ),
    reasoning,
    ...(levels === undefined ? {} : { supportedThinkingLevels: levels }),
    input: supplied?.input ?? known?.model.input ?? ["text"],
    ...(supplied?.api === undefined ? {} : { api: supplied.api }),
    inCatalog: false,
  };
}

/** Every built-in provider's catalog model, as `provider/id`, sorted: what a pi-ai upgrade can add to or remove from. */
export function builtinCatalogIds(): string[] {
  return Object.keys(BUILTIN_PROVIDERS)
    .flatMap((provider) => catalogModels(provider).map(({ id }) => `${provider}/${id}`))
    .sort();
}

/**
 * Whether `ref` names a model a built-in provider's catalog doesn't have and the owner didn't add (`isCustom`): gone,
 * such as a model pi-ai dropped in an upgrade (MIPI-105). A provider that isn't built in, or a model that is only off
 * (its provider turned off, no key, not on the chosen list), is never retired.
 */
export function isRetiredModel(
  ref: { readonly provider: string; readonly modelId: string },
  isCustom: (provider: string, id: string) => boolean,
): boolean {
  if (!Object.hasOwn(BUILTIN_PROVIDERS, ref.provider)) return false;
  if (catalogModels(ref.provider).some(({ id }) => id === ref.modelId)) return false;
  return !isCustom(ref.provider, ref.modelId);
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
  readonly #modelPayload: ModelPayloadTransform | undefined;
  /** The models this runtime changes. */
  readonly target: MutableModels;
  /** The built-in providers registered before any setting: on unless a setting turns them off. */
  readonly #defaultOn: ReadonlySet<string>;
  /** Providers this runtime touched last time, to undo the ones a new configuration no longer names. */
  #touched = new Set<string>();
  /** `provider/id` of every custom model in effect: not one whose ID the provider's offered catalog has. */
  #custom = new Set<string>();
  /** `provider/id` of the custom models no price is known for (`customCost`). */
  #unpriced = new Set<string>();
  /** Providers on because of a setting (not by default), in settings order. */
  #configured: { id: string; name: string }[] = [];
  /** The owner's endpoint override of each built-in provider that is on with one. */
  #endpoints = new Map<string, string>();

  constructor(
    models: MutableModels,
    readKey?: ReadProviderKey,
    modelPayload?: ModelPayloadTransform,
  ) {
    this.#models = models;
    this.#readKey = readKey;
    this.#modelPayload = modelPayload;
    this.target = models;
    this.#defaultOn = new Set(
      Object.keys(BUILTIN_PROVIDERS).filter((id) => models.getProvider(id) !== undefined),
    );
  }

  apply(config: SeamConfig): void {
    const added = new Map<string, Model<Api>[]>();
    const overrides = new Map<string, Extract<SeamModel, { kind: "override" }>>();
    const custom = new Set<string>();
    const unpriced = new Set<string>();
    /** Prices the owner typed for custom models, by `provider/id`. */
    const typed = new Map<string, Model<Api>["cost"]>();
    for (const model of config.models) {
      if (model.kind === "override") {
        overrides.set(model.provider + "/" + model.modelId, model);
        continue;
      }
      const list = added.get(model.provider) ?? [];
      list.push(this.#customModel(model, config));
      added.set(model.provider, list);
      const key = model.provider + "/" + model.id;
      custom.add(key);
      if (model.cost !== undefined) typed.set(key, model.cost);
      if (customCost(model) === undefined) unpriced.add(key);
    }
    const adjust = (shippedModel: Model<Api>): Model<Api> => {
      const key = shippedModel.provider + "/" + shippedModel.id;
      // A catalog row the provider offers answers for a custom model with its ID, which `withModels` leaves out
      // (MIPI-205): the price the owner typed goes on that row (MIPI-189).
      const cost = typed.get(key);
      const model = cost === undefined ? shippedModel : { ...shippedModel, cost };
      const override = overrides.get(key);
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
    const endpoints = new Map<string, string>();

    for (const [id, create] of Object.entries(BUILTIN_PROVIDERS)) {
      // Untouched by every setting, now and before: leave it as it was registered.
      if (!mentioned.has(id) && !this.#touched.has(id)) continue;
      touched.add(id);
      const setting = settings.get(id);
      const builtin = setting?.kind === "builtin" ? setting : undefined;
      const on =
        setting === undefined
          ? this.#defaultOn.has(id)
          : setting.enabled && builtin?.removed !== true;
      if (!on) {
        this.#models.deleteProvider(id);
        continue;
      }
      // Only the chosen catalog models (MIPI-93); a provider on by default with no list offers its whole catalog.
      const chosen =
        builtin?.chosenModels ??
        (builtin === undefined || this.#defaultOn.has(id) ? undefined : []);
      const shipped = create();
      const rebase = endpointRebase(shipped, builtin?.baseUrl);
      // The override moves the provider's own URL too, so Test connection, saved discovery and pi-ai's model refresh
      // all call the owner's endpoint; custom models on it take their URL from the catalog, so they move the same way.
      const provider = withModels(
        builtin?.baseUrl === undefined ? shipped : { ...shipped, baseUrl: builtin.baseUrl },
        (added.get(id) ?? []).map(rebase),
        (model) => rebase(adjust(model)),
        chosen === undefined ? undefined : new Set(chosen),
      );
      // A moved built-in answers only with a Vault key saved for its new endpoint, never the lane's binding.
      this.#models.setProvider(
        withVaultAuth(
          withModelPayload(provider, this.#modelPayload),
          this.#readKey,
          builtin?.baseUrl !== undefined,
        ),
      );
      // A custom model the catalog's row answers for is offered as the catalog's (MIPI-205).
      for (const model of shipped.getModels())
        if (chosen === undefined || chosen.includes(model.id)) custom.delete(id + "/" + model.id);
      if (builtin?.baseUrl !== undefined) endpoints.set(id, builtin.baseUrl);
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
        withVaultAuth(
          withModelPayload(
            withModels(base, added.get(setting.id) ?? [], adjust),
            this.#modelPayload,
          ),
          this.#readKey,
        ),
      );
      configured.push({ id: setting.id, name: setting.name });
    }
    // A custom provider applied before and no longer in the settings goes.
    for (const id of this.#touched) {
      if (!touched.has(id) && BUILTIN_PROVIDERS[id] === undefined) this.#models.deleteProvider(id);
    }
    this.#touched = touched;
    this.#custom = custom;
    this.#unpriced = unpriced;
    this.#configured = configured;
    this.#endpoints = endpoints;
  }

  /** A built-in provider's endpoint override, when it is on with one (MIPI-93). */
  endpoint(provider: string): string | undefined {
    return this.#endpoints.get(provider);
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

  /**
   * Whether a provider has a key to call with (MIPI-93): a Vault key or a binding. Only pi-ai's providers need one; a
   * custom endpoint may need none (a local or Access-protected proxy), and a provider no setting knows is left alone.
   * A locked Vault reads as no Vault key.
   */
  async credentialed(provider: string): Promise<boolean> {
    // Off is a different answer ("not available"), told by the model list itself.
    if (BUILTIN_PROVIDERS[provider] === undefined) return true;
    if (this.#models.getProvider(provider) === undefined) return true;
    try {
      return (await this.#models.getAuth(provider)) !== undefined;
    } catch {
      return false;
    }
  }

  /** Whether this model is one the owner inserted (`source: "custom"`), not a catalog row with the same ID. */
  isCustom(provider: string, id: string): boolean {
    return this.#custom.has(provider + "/" + id);
  }

  /**
   * Whether the owner inserted this model with no price and its provider's catalog has none either (MIPI-189): MiPi
   * counts its tokens at $0, unless the provider reports what it billed.
   */
  isUnpriced(provider: string, id: string): boolean {
    return this.#unpriced.has(provider + "/" + id);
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
    const compat = geminiCompat(model.id, api);
    return {
      id: model.id,
      name: model.name,
      api,
      provider: model.provider,
      baseUrl,
      reasoning: model.reasoning,
      ...(thinkingLevelMap === undefined ? {} : { thinkingLevelMap }),
      input: [...model.input],
      cost: customCost(model) ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
      ...(compat === undefined ? {} : { compat }),
      ...(custom?.headers === undefined ? {} : { headers: { ...custom.headers } }),
    };
  }
}

// pi-ledger L16: a copy of pi-ai's provider object with other model lists.
/**
 * `base` with `added` models after its own, and every model passed through `adjust`. One row per ID (MIPI-205): where a
 * catalog row is offered, an added model with its ID is left out, since the catalog's has pi-ai's request flags and
 * thinking map. pi-ai's providers are plain objects of closures (`createProvider`), so a copy with other model lists
 * streams the same way.
 */
function withModels(
  base: Provider,
  added: readonly Model<Api>[],
  adjust: (model: Model<Api>) => Model<Api>,
  chosen?: ReadonlySet<string>,
): Provider {
  const catalog = base.getModels().filter((model) => chosen === undefined || chosen.has(model.id));
  const offered = new Set(catalog.map(({ id }) => id));
  const chat = [...catalog.map(adjust), ...added.filter(({ id }) => !offered.has(id))];
  const others = (base.getAllModels?.() ?? []).filter(
    (model) => model.type !== undefined && model.type !== "chat",
  );
  return { ...base, getModels: () => chat, getAllModels: () => [...chat, ...others] };
}

// pi-ledger L16: a built-in provider's catalog models called at another endpoint.
/**
 * Moves a built-in provider's catalog models to `baseUrl` (MIPI-93): the endpoint they share (`commonEndpoint`) is
 * replaced, so OpenCode Go's `…/go/v1` paths become `<baseUrl>/v1`. No override, or no shared endpoint: unchanged.
 */
export function endpointRebase(
  provider: Provider,
  baseUrl: string | undefined,
): (model: Model<Api>) => Model<Api> {
  if (baseUrl === undefined) return (model) => model;
  const shared =
    provider.baseUrl || commonEndpoint(provider.getModels().map((model) => model.baseUrl));
  if (shared === undefined) return (model) => model;
  const from = shared.replace(/\/+$/, "");
  const to = baseUrl.replace(/\/+$/, "");
  // Whole path segments only: `https://x/v1` doesn't move `https://x/v10`.
  return (model) =>
    model.baseUrl === from || model.baseUrl.startsWith(from + "/")
      ? { ...model, baseUrl: to + model.baseUrl.slice(from.length) }
      : model;
}
