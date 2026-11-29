/**
 * The models a conversation may switch to: for each provider with a model list (`providers.ts`), those in both its live
 * list and pi-ai's catalog. A model only in the live list has no compat flags or prices in pi-ai yet, so it can't be
 * used safely until a pi-ai bump adds it; one only in the catalog is no longer served. Every door (the web picker,
 * Telegram's `/model`) uses this.
 *
 * The owner's provider settings (COD-270) add to it: custom models, overrides of catalog models' limits, and providers
 * turned on with their whole catalog (`ConfiguredModels`).
 *
 * Core code: it names no provider.
 */
import type { FetchLike, ModelListSource } from "./providers.ts";
import { type DiagSink, errorText, NOOP_DIAG } from "./diag.ts";
import type { Choice, ModelChoice } from "../protocol.ts";
import { getSupportedThinkingLevels, type Api, type Model } from "./pi/models.ts";
import type { ModelRef } from "./pi/shared.ts";

const CACHE_MS = 10 * 60_000;

/** The catalog narrowed to the models the provider serves right now, in catalog order. */
export function pickableModels(source: ModelListSource, live: Iterable<string>): Model<Api>[] {
  const served = new Set(live);
  return source.catalog().filter((model) => served.has(model.id));
}

/**
 * The agent's models as the owner's provider settings leave them (COD-270, `ProviderRuntime`): a provider's registered
 * list with overrides and custom models in it, and the providers turned on beyond the ones with a live list.
 */
export interface ConfiguredModels {
  /** A provider's registered chat models, or undefined when it is off. */
  models(provider: string): readonly Model<Api>[] | undefined;
  /** Whether the owner inserted this model. */
  isCustom(provider: string, id: string): boolean;
  /** Providers on because of a setting, in settings order. */
  configured(): readonly Choice[];
}

const modelChoice = (model: Model<Api>, custom: boolean): ModelChoice => ({
  provider: model.provider,
  id: model.id,
  name: model.name,
  api: model.api,
  contextWindow: model.contextWindow,
  maxTokens: model.maxTokens,
  reasoning: model.reasoning,
  supportedThinkingLevels: getSupportedThinkingLevels(model),
  input: model.input,
  source: custom ? "custom" : "builtin",
});

/**
 * The pickable models of every provider, keyed by `{ provider, modelId }`: each source's live list (read at most every
 * 10 minutes; a failed read is not cached) narrowed to the provider's registered models, plus the owner's custom models,
 * then every provider turned on by a setting with its whole list. Model lists come from the registration on each call,
 * so a change to the settings shows at once.
 */
export class ModelList {
  readonly #live = new Map<string, { readonly at: number; readonly ids: ReadonlySet<string> }>();
  readonly #sources: readonly ModelListSource[];
  readonly #fetcher: FetchLike;
  readonly #diag: DiagSink;
  readonly #configured: ConfiguredModels | undefined;

  constructor(
    sources: readonly ModelListSource[],
    fetcher: FetchLike = fetch,
    diag: DiagSink = NOOP_DIAG,
    configured?: ConfiguredModels,
  ) {
    this.#sources = sources;
    this.#fetcher = fetcher;
    this.#diag = diag;
    this.#configured = configured;
  }

  async #liveIds(source: ModelListSource, now: number): Promise<ReadonlySet<string>> {
    const cached = this.#live.get(source.provider);
    if (cached !== undefined && now - cached.at < CACHE_MS) return cached.ids;
    let live: string[];
    try {
      live = await source.liveIds(this.#fetcher);
    } catch (error) {
      this.#diag.emit({
        level: "warn",
        source: "provider",
        kind: "provider.models_failed",
        outcome: "fault",
        summary: `${source.label}'s model list can't be read: ${errorText(error)}`,
        detail: { provider: source.provider },
      });
      throw error;
    }
    const ids = new Set(live);
    this.#live.set(source.provider, { at: now, ids });
    return ids;
  }

  /** The pickable models, of one provider when `only` is given (only its live list is then read). */
  async #listed(now: number, only?: string): Promise<readonly Model<Api>[]> {
    const configured = this.#configured;
    const sourced = new Set(this.#sources.map(({ provider }) => provider));
    const perSource = await Promise.all(
      this.#sources.map(async (source): Promise<readonly Model<Api>[]> => {
        if (only !== undefined && source.provider !== only) return [];
        const registered = configured?.models(source.provider);
        // Turned off by a setting: nothing to list, and no reason to ask the provider.
        if (configured !== undefined && registered === undefined) return [];
        const served = await this.#liveIds(source, now);
        return (registered ?? source.catalog()).filter(
          (model) =>
            served.has(model.id) || configured?.isCustom(model.provider, model.id) === true,
        );
      }),
    );
    const extra = (configured?.configured() ?? []).flatMap(({ id }) =>
      sourced.has(id) || (only !== undefined && id !== only) ? [] : (configured?.models(id) ?? []),
    );
    return [...perSource.flat(), ...extra];
  }

  async models(now: number = Date.now()): Promise<readonly ModelChoice[]> {
    return (await this.#listed(now)).map((model) =>
      modelChoice(model, this.#configured?.isCustom(model.provider, model.id) === true),
    );
  }

  /** The providers whose models the pickers offer: those with a live list that are on, then those a setting turned on. */
  providers(): Choice[] {
    const configured = this.#configured;
    const sourced = this.#sources
      .filter(
        ({ provider }) => configured === undefined || configured.models(provider) !== undefined,
      )
      .map(({ provider, label }) => ({ id: provider, name: label }));
    const seen = new Set(sourced.map(({ id }) => id));
    return [
      ...sourced,
      ...(configured?.configured() ?? [])
        .filter(({ id }) => !seen.has(id))
        .map(({ id, name }) => ({ id, name })),
    ];
  }

  /** A legacy id picks the first provider that lists it. A qualified selection never falls back to another provider. */
  async require(selection: string | ModelRef): Promise<Model<Api>> {
    if (this.#sources.length === 0 && (this.#configured?.configured().length ?? 0) === 0) {
      throw new Error("No provider lists models in this build.");
    }
    const id = typeof selection === "string" ? selection : selection.modelId;
    const provider = typeof selection === "string" ? undefined : selection.provider;
    const listed = await this.#listed(Date.now(), provider);
    const found = listed.find(
      (model) => model.id === id && (provider === undefined || model.provider === provider),
    );
    if (found === undefined) {
      const available = listed.filter(
        (model) => provider === undefined || model.provider === provider,
      );
      const name = provider === undefined ? id : provider + "/" + id;
      throw new Error(
        name +
          " is not available: pick one of " +
          (available.map((model) => model.id).join(", ") || "(none)"),
      );
    }
    return found;
  }
}
