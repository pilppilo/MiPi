/**
 * The models a conversation may switch to: for each provider with a model list (`providers.ts`), those in both its live
 * list and pi-ai's catalog. A model only in the live list has no compat flags or prices in pi-ai yet, so it can't be
 * used safely until a pi-ai bump adds it; one only in the catalog is no longer served. Every door (the web picker,
 * Telegram's `/model`) uses this.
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

const modelChoice = (model: Model<Api>): ModelChoice => ({
  provider: model.provider,
  id: model.id,
  name: model.name,
  api: model.api,
  contextWindow: model.contextWindow,
  maxTokens: model.maxTokens,
  reasoning: model.reasoning,
  supportedThinkingLevels: getSupportedThinkingLevels(model),
  input: model.input,
  source: "builtin",
});

/** The pickable models of every source, in source order, fetched at most every 10 minutes. A failed fetch is not cached. */
export class ModelList {
  #cached: { readonly at: number; readonly listed: readonly Model<Api>[] } | undefined;
  readonly #sources: readonly ModelListSource[];
  readonly #fetcher: FetchLike;
  readonly #diag: DiagSink;

  constructor(
    sources: readonly ModelListSource[],
    fetcher: FetchLike = fetch,
    diag: DiagSink = NOOP_DIAG,
  ) {
    this.#sources = sources;
    this.#fetcher = fetcher;
    this.#diag = diag;
  }

  async #listed(now: number): Promise<readonly Model<Api>[]> {
    if (this.#cached !== undefined && now - this.#cached.at < CACHE_MS) return this.#cached.listed;
    const perSource = await Promise.all(
      this.#sources.map(async (source) => {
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
        return pickableModels(source, live);
      }),
    );
    const listed = perSource.flat();
    this.#cached = { at: now, listed };
    return listed;
  }

  async models(now: number = Date.now()): Promise<readonly ModelChoice[]> {
    return (await this.#listed(now)).map(modelChoice);
  }

  providers(): Choice[] {
    return this.#sources.map(({ provider, label }) => ({ id: provider, name: label }));
  }

  /** A legacy id picks the first source that lists it. A qualified selection never falls back to another provider. */
  async require(selection: string | ModelRef): Promise<Model<Api>> {
    if (this.#sources.length === 0) throw new Error("No provider lists models in this build.");
    const listed = await this.#listed(Date.now());
    const id = typeof selection === "string" ? selection : selection.modelId;
    const provider = typeof selection === "string" ? undefined : selection.provider;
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
