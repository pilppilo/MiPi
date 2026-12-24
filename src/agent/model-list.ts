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
import {
  getSupportedThinkingLevels,
  type Api,
  type Model,
  type ReadProviderKey,
} from "./pi/models.ts";
import type { ModelRef } from "./pi/shared.ts";

const CACHE_MS = 10 * 60_000;

/**
 * Told of each live list read (MIPI-93), for the provider's connection status: `reason` is MiPi's own words. A read
 * served from the cache isn't reported. A provider with no key shows as `no_key` whatever its read said.
 */
export type LiveReadReport = (
  provider: string,
  outcome: { readonly ok: true } | { readonly ok: false; readonly reason: string },
) => void;

/** The catalog narrowed to the models the provider serves right now, in catalog order. */
export function pickableModels(source: ModelListSource, live: Iterable<string>): Model<Api>[] {
  const served = new Set(live);
  return source.catalog().filter((model) => served.has(model.id));
}

interface Listing {
  readonly models: readonly Model<Api>[];
  readonly failed: readonly { readonly provider: string; readonly error: unknown }[];
  /** pi-ai providers left out for having no key (MIPI-93). */
  readonly unkeyed: ReadonlySet<string>;
  /** The providers listed from a live list that was read fine (MIPI-205). */
  readonly live: ReadonlySet<string>;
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
  /**
   * Whether the provider has a key to call with (MIPI-93). A pi-ai provider without one lists nothing: its catalog
   * would fill the pickers with models that can't answer. Absent: every provider counts as keyed.
   */
  credentialed?(provider: string): Promise<boolean>;
  /** The owner's endpoint override for a built-in provider (MIPI-93). Absent: none. */
  endpoint?(provider: string): string | undefined;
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
 * 10 minutes; a failed read is not cached) narrowed to the provider's registered models, the owner's custom ones
 * included (MIPI-205), then every provider turned on by a setting with its whole list. Model lists come from the
 * registration on each call, so a change to the settings shows at once.
 */
export class ModelList {
  readonly #live = new Map<string, { readonly at: number; readonly ids: ReadonlySet<string> }>();
  readonly #sources: readonly ModelListSource[];
  readonly #generations = new Map<string, number>();
  readonly #fetcher: FetchLike;
  readonly #diag: DiagSink;
  readonly #configured: ConfiguredModels | undefined;
  readonly #readKey: ReadProviderKey | undefined;
  readonly #onRead: LiveReadReport | undefined;

  constructor(
    sources: readonly ModelListSource[],
    fetcher: FetchLike = fetch,
    diag: DiagSink = NOOP_DIAG,
    configured?: ConfiguredModels,
    readKey?: ReadProviderKey,
    onRead?: LiveReadReport,
  ) {
    this.#sources = sources;
    this.#fetcher = fetcher;
    this.#diag = diag;
    this.#configured = configured;
    this.#readKey = readKey;
    this.#onRead = onRead;
  }

  invalidate(provider: string): void {
    this.#live.delete(provider);
    this.#generations.set(provider, (this.#generations.get(provider) ?? 0) + 1);
  }

  async #liveIds(source: ModelListSource, now: number): Promise<ReadonlySet<string>> {
    const cached = this.#live.get(source.provider);
    if (cached !== undefined && now - cached.at < CACHE_MS) return cached.ids;
    const generation = this.#generations.get(source.provider);
    let live: string[];
    const key = await this.#readKey?.(source.provider);
    try {
      live = await source.liveIds(
        this.#fetcher,
        key,
        this.#configured?.endpoint?.(source.provider),
      );
    } catch (failure) {
      // A failure from a keyed request can contain upstream response data.
      const error =
        key === undefined ? failure : new Error(`${source.label}'s model list could not be read`);
      this.#onRead?.(source.provider, { ok: false, reason: "Its model list could not be read" });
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
    this.#onRead?.(source.provider, { ok: true });
    if (this.#generations.get(source.provider) === generation)
      this.#live.set(source.provider, { at: now, ids });
    return ids;
  }

  /**
   * The pickable models, of one provider when `only` is given (only its live list is then read). A live list that
   * can't be read costs only its own provider: that provider keeps the owner's custom models, every other provider is
   * listed as usual, and the failure comes back in `failed`.
   */
  async #listed(now: number, only?: string): Promise<Listing> {
    const configured = this.#configured;
    const sourced = new Set(this.#sources.map(({ provider }) => provider));
    const failed: { readonly provider: string; readonly error: unknown }[] = [];
    const unkeyed = new Set<string>();
    const live = new Set<string>();
    if (configured?.credentialed !== undefined) {
      const ids = [
        ...this.#sources.map(({ provider }) => provider),
        ...configured.configured().map(({ id }) => id),
      ].filter((id) => only === undefined || id === only);
      await Promise.all(
        [...new Set(ids)].map(async (id) => {
          if (!(await configured.credentialed!(id))) unkeyed.add(id);
        }),
      );
    }
    const perSource = await Promise.all(
      this.#sources.map(async (source): Promise<readonly Model<Api>[]> => {
        if (only !== undefined && source.provider !== only) return [];
        if (unkeyed.has(source.provider)) return [];
        const registered = configured?.models(source.provider);
        // Turned off by a setting: nothing to list, and no reason to ask the provider.
        if (configured !== undefined && registered === undefined) return [];
        let served: ReadonlySet<string>;
        try {
          served = await this.#liveIds(source, now);
        } catch (error) {
          failed.push({ provider: source.provider, error });
          return (registered ?? []).filter(
            (model) => configured?.isCustom(model.provider, model.id) === true,
          );
        }
        live.add(source.provider);
        return (registered ?? source.catalog()).filter((model) => served.has(model.id));
      }),
    );
    const extra = (configured?.configured() ?? []).flatMap(({ id }) =>
      sourced.has(id) || unkeyed.has(id) || (only !== undefined && id !== only)
        ? []
        : (configured?.models(id) ?? []),
    );
    return { models: [...perSource.flat(), ...extra], failed, unkeyed, live };
  }

  /**
   * Every pickable model, with the reason for each live list that couldn't be read (`failed`). One provider's outage
   * leaves the others in the pickers. `live` names the providers whose own list decided what is offered: a model of
   * theirs that isn't here is one they don't serve.
   */
  async models(now: number = Date.now()): Promise<{
    readonly models: readonly ModelChoice[];
    readonly failed: readonly string[];
    readonly live: ReadonlySet<string>;
  }> {
    const { models, failed, live } = await this.#listed(now);
    return {
      models: models.map((model) =>
        modelChoice(model, this.#configured?.isCustom(model.provider, model.id) === true),
      ),
      failed: failed.map(({ error }) => errorText(error)),
      live,
    };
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
    const { models: listed, failed, unkeyed } = await this.#listed(Date.now(), provider);
    const found = listed.find(
      (model) => model.id === id && (provider === undefined || model.provider === provider),
    );
    if (found === undefined) {
      // Not found because a list couldn't be read: say that, not "not available".
      const unread = failed.find(
        (failure) => provider === undefined || failure.provider === provider,
      );
      if (unread !== undefined) throw unread.error;
      if (provider !== undefined && unkeyed.has(provider)) {
        throw new Error(
          `${provider} has no usable API key: save its key in Settings, or unlock the Vault`,
        );
      }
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
