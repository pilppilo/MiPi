/**
 * The providers connector (COD-212): what a model provider adds beyond Pi's provider wiring (`pi/models.ts`), as
 * extensions register it. The pieces are optional per provider:
 *
 * - its own usage figures (M9), beside MiPi's own estimate. MiPi's estimate (`spend.ts`) works for every provider; a
 *   provider's figures show only where an extension can read them, with a key that has usage permission. A provider
 *   with no reader, or no key, shows nothing here, and the estimate stands alone. Reads are outside lookups: each is
 *   cached for five minutes, a failure too, and never stored.
 * - its live model list: which of the models pi-ai knows it serves now (`model-list.ts`).
 *
 * - request payload fields: an optional adapter for the provider's request protocol.
 * - its decision model: the small yes/no model the action check asks (`action-check.ts`).
 *
 * Core code: it names no provider. A provider's URLs, key names and response shapes live in its optional extension.
 */
import type { ProviderUsage } from "../protocol.ts";
import type { Bars } from "./action-check.ts";
import type { Api, Model, ModelPayloadTransform, ReadEnv, ReadProviderKey } from "./pi/models.ts";
import { type DiagSink, NOOP_DIAG } from "./diag.ts";
import { RedirectRefused } from "../lib/fetch-no-redirect.ts";
import type { VaultResult } from "../lib/vault.ts";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** One provider's usage reader. */
export interface UsageSource {
  /** pi-ai's provider id, as in a model ref. */
  readonly provider: string;
  /** How the readout names it. */
  readonly label: string;
  /**
   * Reads the figures. `providerKey` is the provider's Vault key, when it has one. Undefined when there is no key to
   * read with: nothing is shown, and the estimate stands alone. `endpoint` is the owner's endpoint override for the
   * provider (MIPI-93): a Vault key saved for it belongs to that endpoint, so a reader with a fixed host must not send
   * it there.
   */
  read(
    fetcher: FetchLike,
    providerKey?: string,
    endpoint?: string,
  ): Promise<ProviderUsage | undefined>;
}

/** One provider's model list. */
export interface ModelListSource {
  /** pi-ai's provider id, as in a model ref. */
  readonly provider: string;
  /** How a failure names it. */
  readonly label: string;
  /** The models pi-ai knows for it (compat flags, prices): only these can be picked safely. */
  catalog(): readonly Model<Api>[];
  /**
   * The ids it serves now. Throws with a short reason when the list can't be read. `endpoint` is the owner's endpoint
   * override (MIPI-93): the Vault key belongs to it, so the list is read there or not with that key.
   */
  liveIds(fetcher: FetchLike, providerKey?: string, endpoint?: string): Promise<string[]>;
}

/**
 * What an extension registers for one provider. `provider` is static, so two registrations of the same piece are
 * caught when the agent composes, before any setting is read. The pieces are built from the settings when the agent
 * opens. `usage` may return undefined when the provider can never be read; a reader that only lacks a key returns
 * one whose `read` gives undefined, since the key can arrive in the Vault later.
 */
export type LimitParser = {
  readonly label: string;
  readonly parse: (text: string, now: number) => { resetAt?: number } | undefined;
};

/** A provider's decision model for the action check (MIPI-200), with the bars its evals were passed with. */
export interface DecisionModel {
  /** pi-ai's id of a classifier model the provider lists. */
  readonly id: string;
  readonly bars: Bars;
}

export interface ProviderRegistration {
  /** pi-ai's provider id; the pieces it builds must name the same. */
  readonly provider: string;
  readonly usage?: (readEnv: ReadEnv) => UsageSource | undefined;
  readonly models?: (readEnv: ReadEnv) => ModelListSource;
  readonly limit?: LimitParser;
  readonly requestPayload?: (ownerId: string) => ModelPayloadTransform;
  readonly decision?: DecisionModel;
}

/** The registered providers, as the agent composed them. */
export interface Providers {
  readonly limitParsers: readonly (LimitParser & { readonly provider: string })[];
  /** The decision models, in default extension order. */
  readonly decisionModels: readonly (DecisionModel & { readonly provider: string })[];
  /** Every provider with a usage reader, in default extension order (slot, then name). A reader with no key reads nothing. */
  usageSources(readEnv: ReadEnv): UsageSource[];
  /** Every provider with a model list, in default extension order (slot, then name). */
  modelSources(readEnv: ReadEnv): ModelListSource[];
  /** The first registered adapter that applies to the outbound model and payload. */
  modelPayload(ownerId: string): ModelPayloadTransform | undefined;
}

/**
 * Collects the registrations of the extensions in use. A provider's piece registered twice is
 * a wiring mistake and throws, so the agent refuses to open. Pi's replacement rule doesn't apply: no tool is involved.
 */
export function createProviders(
  registrations: readonly { readonly owner: string; readonly registration: ProviderRegistration }[],
): Providers {
  const claimed = new Map<string, string>();
  const claim = (
    owner: string,
    provider: string,
    piece:
      | "usage reader"
      | "model list"
      | "limit parser"
      | "request payload adapter"
      | "decision model",
  ) => {
    const key = `${provider}/${piece}`;
    const other = claimed.get(key);
    if (other !== undefined) {
      throw new Error(
        `Provider "${provider}"'s ${piece} is registered by both "${other}" and "${owner}"`,
      );
    }
    claimed.set(key, owner);
  };
  const limitParsers: Array<LimitParser & { provider: string }> = [];
  const decisionModels: Array<DecisionModel & { provider: string }> = [];
  for (const { owner, registration } of registrations) {
    if (registration.decision !== undefined) {
      claim(owner, registration.provider, "decision model");
      decisionModels.push({ ...registration.decision, provider: registration.provider });
    }
    if (registration.limit !== undefined) {
      claim(owner, registration.provider, "limit parser");
      limitParsers.push({ ...registration.limit, provider: registration.provider });
    }
    if (registration.usage !== undefined) claim(owner, registration.provider, "usage reader");
    if (registration.models !== undefined) claim(owner, registration.provider, "model list");
    if (registration.requestPayload !== undefined)
      claim(owner, registration.provider, "request payload adapter");
  }
  const built = <T extends { readonly provider: string }>(
    registration: ProviderRegistration,
    piece: T | undefined,
  ): T[] => {
    if (piece === undefined) return [];
    if (piece.provider !== registration.provider) {
      throw new Error(
        `A piece registered for provider "${registration.provider}" names "${piece.provider}"`,
      );
    }
    return [piece];
  };
  return {
    limitParsers,
    decisionModels,
    modelPayload(ownerId) {
      const adapters = registrations.flatMap(({ registration }) =>
        registration.requestPayload === undefined ? [] : [registration.requestPayload(ownerId)],
      );
      if (adapters.length === 0) return undefined;
      return async (payload, model) => {
        for (const adapt of adapters) {
          const replacement = await adapt(payload, model);
          if (replacement !== undefined) return replacement;
        }
        return undefined;
      };
    },
    usageSources: (readEnv) =>
      registrations.flatMap(({ registration }) =>
        built(registration, registration.usage?.(readEnv)),
      ),
    modelSources: (readEnv) =>
      registrations.flatMap(({ registration }) =>
        built(registration, registration.models?.(readEnv)),
      ),
  };
}

export const USAGE_CACHE_MS = 5 * 60_000;

// ---- The cache ----

/** Whether a provider is on now, as the owner's provider settings leave it. Read on every call (hot reload). */
export type ProviderEnabled = (provider: string) => boolean;
/** The owner's endpoint override for a provider (MIPI-93), or undefined when it calls its shipped endpoint. */
export type ProviderEndpoint = (provider: string) => string | undefined;

/**
 * Each source read at most every five minutes; a failed read is kept as "unavailable" for as long. A provider the
 * owner turned off (`enabled`) is neither read nor shown, as in `ModelList`, even with a key still in the Vault or a
 * binding; turned on again, it reads as usual.
 */
export class ProviderUsageCache {
  readonly #sources: readonly UsageSource[];
  readonly #fetcher: FetchLike;
  readonly #diag: DiagSink;
  readonly #readKey: ReadProviderKey | undefined;
  readonly #enabled: ProviderEnabled;
  readonly #endpoint: ProviderEndpoint;
  readonly #cached = new Map<
    string,
    { readonly at: number; readonly usage: ProviderUsage | undefined }
  >();
  /** Reads in flight, by provider: callers at the same moment share one. */
  readonly #reading = new Map<string, Promise<ProviderUsage | undefined>>();
  /** Bumped by `invalidate`: a read that started before a key change isn't cached. */
  readonly #generations = new Map<string, number>();

  constructor(
    sources: readonly UsageSource[],
    fetcher: FetchLike = fetch,
    diag: DiagSink = NOOP_DIAG,
    readKey?: ReadProviderKey,
    enabled: ProviderEnabled = () => true,
    endpoint: ProviderEndpoint = () => undefined,
  ) {
    this.#sources = sources;
    this.#fetcher = fetcher;
    this.#diag = diag;
    this.#readKey = readKey;
    this.#enabled = enabled;
    this.#endpoint = endpoint;
  }

  /** The sources of the providers that are on now. */
  #active(): UsageSource[] {
    return this.#sources.filter(({ provider }) => this.#enabled(provider));
  }

  /** Forgets a provider's figures, as when its Vault key is saved or removed: the next read uses the current key. */
  invalidate(provider: string): void {
    this.#cached.delete(provider);
    this.#reading.delete(provider);
    this.#generations.set(provider, (this.#generations.get(provider) ?? 0) + 1);
  }

  /** What was read last, at most five minutes ago, without reading again: for callers that mustn't wait on a provider. */
  cached(now: number = Date.now()): ProviderUsage[] {
    return this.#active().flatMap((source) => {
      const cached = this.#cached.get(source.provider);
      return cached?.usage !== undefined && now - cached.at < USAGE_CACHE_MS ? [cached.usage] : [];
    });
  }

  async read(now: number = Date.now()): Promise<ProviderUsage[]> {
    const read = await Promise.all(
      this.#active().map((source) => {
        const cached = this.#cached.get(source.provider);
        if (cached !== undefined && now - cached.at < USAGE_CACHE_MS) return cached.usage;
        return this.#read(source, now);
      }),
    );
    return read.filter((usage) => usage !== undefined);
  }

  readFresh(provider: string, now: number = Date.now()): Promise<ProviderUsage | undefined> {
    const source = this.#active().find((candidate) => candidate.provider === provider);
    return source === undefined ? Promise.resolve(undefined) : this.#read(source, now);
  }

  #read(source: UsageSource, now: number): Promise<ProviderUsage | undefined> {
    const reading = this.#reading.get(source.provider);
    if (reading !== undefined) return reading;
    const generation = this.#generations.get(source.provider);
    const read = (async (): Promise<ProviderUsage | undefined> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let usage: ProviderUsage | undefined;
      let providerKey: string | undefined;
      const timedOut = new Error("Usage read timed out");
      try {
        providerKey = await this.#readKey?.(source.provider);
        const request = source.read(this.#fetcher, providerKey, this.#endpoint(source.provider));
        void request.catch(() => undefined);
        usage = await Promise.race([
          request,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(timedOut), 5_000);
          }),
        ]);
      } catch (error) {
        // A failure from a request with the Vault key can contain upstream response data (as in ModelList): only
        // MiPi's own timeout keeps its words. A source's own reasons come back as `unavailable`, not as a throw.
        const reason =
          error === timedOut
            ? timedOut.message
            : providerKey !== undefined
              ? `${source.label}'s usage could not be read`
              : error instanceof Error
                ? error.message
                : String(error);
        usage = { provider: source.provider, label: source.label, status: "unavailable", reason };
      } finally {
        clearTimeout(timer);
      }
      if (this.#generations.get(source.provider) === generation)
        this.#cached.set(source.provider, { at: now, usage });
      // No key: nothing to read, and nothing to report.
      if (usage === undefined) return undefined;
      // One event per read (at most every five minutes a provider): the reason, never the key or the response.
      this.#diag.emit(
        usage.status === "ok"
          ? {
              level: "debug",
              source: "provider",
              kind: "provider.usage_ok",
              outcome: "ok",
              summary: `Read ${source.label}'s usage`,
              detail: {
                provider: source.provider,
                windows: usage.windows.length,
                limited: usage.windows.some(({ limited }) => limited),
              },
            }
          : {
              level: "warn",
              source: "provider",
              kind: "provider.usage_failed",
              outcome: "fault",
              summary: `${source.label}'s usage is unavailable: ${usage.reason}`,
              detail: { provider: source.provider },
            },
      );
      return usage;
    })().finally(() => {
      if (this.#reading.get(source.provider) === read) this.#reading.delete(source.provider);
    });
    this.#reading.set(source.provider, read);
    return read;
  }
}

/** What a connection test came to: the status it read (or why it read none), or what it threw. */
export type ProviderTestOutcome =
  | { readonly kind: "answered"; readonly status: number | "missing-credential" | undefined }
  | { readonly kind: "threw"; readonly error: unknown };

/**
 * The owner's answer for a connection test. A 2xx passes; anything else says why in MiPi's own words, never the
 * provider's (a thrown error can quote a URL or a key). A refused redirect is named (MIPI-92).
 */
export function providerTestResult(outcome: ProviderTestOutcome): VaultResult<{ status: number }> {
  switch (outcome.kind) {
    case "threw":
      return {
        ok: false,
        kind: "unavailable",
        reason:
          outcome.error instanceof RedirectRefused
            ? "The provider answered with a redirect"
            : "Could not reach the provider",
      };
    case "answered": {
      const { status } = outcome;
      if (status === "missing-credential")
        return { ok: false, kind: "invalid", reason: "The provider has no usable credential" };
      if (status !== undefined && status >= 200 && status < 300)
        return { ok: true, data: { status } };
      return {
        ok: false,
        kind: "unavailable",
        reason:
          status === undefined
            ? "The provider has no model-list endpoint"
            : `The provider answered HTTP ${status}`,
      };
    }
    default: {
      const _: never = outcome;
      return _;
    }
  }
}
