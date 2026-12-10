/**
 * The search backends (MIPI-145): Exa, Tavily, TinyFish TinySearch and a self-hosted SearXNG, each configured by its
 * own bindings. Here are their addresses, key headers, request bodies and answer shapes, and how a failure is
 * classified for failover. Nothing here reaches core: the bindings come in through `Connectors.readEnv`.
 *
 * Every request goes through `fetchNoRedirect`, so a key is never sent on to another host, and reads at most
 * `MAX_RESPONSE_BYTES`. No key, address or upstream body is ever put in an error, the tool's output or a diagnostic.
 */
import type { ReadEnv } from "../../../agent/pi/models.ts";
import { FETCH_TIMEOUT_MS, readCapped, refusedUrl } from "../../../agent/outbound.ts";
import {
  fetchNoRedirect,
  type NoRedirectFetcher,
  RedirectRefused,
} from "../../../lib/fetch-no-redirect.ts";
import { MIPI_VERSION } from "../../../version.ts";
import { MAX_RESPONSE_BYTES } from "./definition.ts";

export const PROVIDER_NAMES = ["exa", "tavily", "tinyfish", "searxng"] as const;
export type ProviderName = (typeof PROVIDER_NAMES)[number];

/** How each provider is named to the owner and the model. */
export const PROVIDER_LABELS: Readonly<Record<ProviderName, string>> = {
  exa: "Exa",
  tavily: "Tavily",
  tinyfish: "TinyFish",
  searxng: "SearXNG",
};

export const EXA_ENDPOINT = "https://api.exa.ai/search";
export const TAVILY_ENDPOINT = "https://api.tavily.com/search";
export const TINYFISH_ENDPOINT = "https://api.search.tinyfish.ai/";

/** The bindings that turn a provider on, for the setup message. */
export const SETUP_BINDINGS = ["EXA_API_KEY", "TAVILY_API_KEY", "TINYFISH_API_KEY", "SEARXNG_URL"];

/** A provider that is configured, with what it needs to send a request. */
export type ConfiguredProvider =
  | { readonly name: "exa"; readonly key: string }
  | { readonly name: "tavily"; readonly key: string }
  | { readonly name: "tinyfish"; readonly key: string }
  | { readonly name: "searxng"; readonly endpoint: URL; readonly key?: string };

export interface SearchConfig {
  /** In the order they are tried. */
  readonly providers: readonly ConfiguredProvider[];
  /** Settings that were ignored, for a warning: unknown provider names, an address that is refused. Safe to log. */
  readonly ignored: readonly string[];
  /** Providers that are configured but left out by `WEB_SEARCH_PROVIDERS`. */
  readonly excluded: readonly ProviderName[];
}

/** A binding's value; unset, blank and `off` all count as unset (as the deploy writes a removed secret). */
function settingOf(readEnv: ReadEnv): (name: string) => string | undefined {
  return (name) => {
    const value = readEnv(name)?.trim();
    return value === undefined || value === "" || value === "off" ? undefined : value;
  };
}

/** The SearXNG search address from `SEARXNG_URL`, or why it can't be used. Only public https hosts. */
export function searxngEndpoint(
  value: string,
  ownHosts: readonly string[] = [],
): { readonly kind: "ok"; readonly url: URL } | { readonly kind: "bad"; readonly reason: string } {
  const url = URL.parse(value);
  if (url === null) return { kind: "bad", reason: "SEARXNG_URL is not a URL" };
  if (url.protocol !== "https:") return { kind: "bad", reason: "SEARXNG_URL must be https" };
  const refused = refusedUrl(url, ownHosts);
  if (refused !== undefined) return { kind: "bad", reason: `SEARXNG_URL is refused: ${refused}` };
  url.hash = "";
  url.search = "";
  // Always without a trailing slash: a proxy redirecting `/search/` to `/search` would be refused (no redirects).
  const base = url.pathname.replace(/\/+$/, "");
  url.pathname = base.endsWith("/search") ? base : `${base}/search`;
  return { kind: "ok", url };
}

/** The providers the lane's bindings configure, in the order to try them. */
export function readSearchConfig(readEnv: ReadEnv, ownHosts: readonly string[] = []): SearchConfig {
  const setting = settingOf(readEnv);
  const ignored: string[] = [];
  const configured = new Map<ProviderName, ConfiguredProvider>();
  const exa = setting("EXA_API_KEY");
  if (exa !== undefined) configured.set("exa", { name: "exa", key: exa });
  const tavily = setting("TAVILY_API_KEY");
  if (tavily !== undefined) configured.set("tavily", { name: "tavily", key: tavily });
  const tinyfish = setting("TINYFISH_API_KEY");
  if (tinyfish !== undefined) configured.set("tinyfish", { name: "tinyfish", key: tinyfish });
  const searxng = setting("SEARXNG_URL");
  if (searxng !== undefined) {
    const endpoint = searxngEndpoint(searxng, ownHosts);
    if (endpoint.kind === "ok") {
      const key = setting("SEARXNG_API_KEY");
      configured.set("searxng", {
        name: "searxng",
        endpoint: endpoint.url,
        ...(key === undefined ? {} : { key }),
      });
    } else {
      ignored.push(endpoint.reason);
    }
  }

  let order: readonly ProviderName[] = PROVIDER_NAMES;
  const listed = setting("WEB_SEARCH_PROVIDERS");
  if (listed !== undefined) {
    const names: ProviderName[] = [];
    for (const raw of listed.split(",")) {
      const name = raw.trim().toLowerCase();
      if (name === "") continue;
      const known = PROVIDER_NAMES.find((candidate) => candidate === name);
      if (known === undefined) ignored.push(`WEB_SEARCH_PROVIDERS names an unknown provider`);
      else if (!names.includes(known)) names.push(known);
    }
    // A list with no known name orders nothing: the default order stays, with the warning above.
    if (names.length > 0) order = names;
  }
  return {
    providers: order.flatMap((name) => {
      const provider = configured.get(name);
      return provider === undefined ? [] : [provider];
    }),
    ignored,
    excluded: [...configured.keys()].filter((name) => !order.includes(name)),
  };
}

/** One result, as the providers' answers are normalized to it. */
export interface SearchResult {
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
}

/** The request a provider is sent. */
export interface ProviderRequest {
  readonly url: string;
  readonly init: RequestInit;
}

const USER_AGENT = `mipi/${MIPI_VERSION}`;

/** The one request a search sends to `provider`. */
export function providerRequest(
  provider: ConfiguredProvider,
  query: string,
  count: number,
): ProviderRequest {
  switch (provider.name) {
    case "exa":
      return {
        url: EXA_ENDPOINT,
        init: {
          method: "POST",
          headers: {
            Authorization: `Bearer ${provider.key}`,
            "Content-Type": "application/json",
            Accept: "application/json",
            "User-Agent": USER_AGENT,
          },
          // Lite takes only a fixed set of parameters: no freshness options, and highlights alone (not text too).
          body: JSON.stringify({
            query,
            type: "lite",
            numResults: count,
            contents: { highlights: true },
          }),
        },
      };
    case "tavily":
      return {
        url: TAVILY_ENDPOINT,
        init: {
          method: "POST",
          headers: {
            Authorization: `Bearer ${provider.key}`,
            "Content-Type": "application/json",
            Accept: "application/json",
            "User-Agent": USER_AGENT,
          },
          // `basic` is one credit; set explicitly, so Tavily doesn't pick `advanced` (two).
          body: JSON.stringify({
            query,
            search_depth: "basic",
            max_results: count,
            include_answer: false,
            include_raw_content: false,
          }),
        },
      };
    case "tinyfish": {
      // TinySearch has no result-count parameter: its first page is cut to `count`.
      const url = new URL(TINYFISH_ENDPOINT);
      url.searchParams.set("query", query);
      return {
        url: url.toString(),
        init: {
          method: "GET",
          headers: {
            "X-API-Key": provider.key,
            Accept: "application/json",
            "User-Agent": USER_AGENT,
          },
        },
      };
    }
    case "searxng": {
      const url = new URL(provider.endpoint);
      url.searchParams.set("q", query);
      url.searchParams.set("format", "json");
      return {
        url: url.toString(),
        init: {
          method: "GET",
          headers: {
            Accept: "application/json",
            "User-Agent": USER_AGENT,
            ...(provider.key === undefined ? {} : { Authorization: `Bearer ${provider.key}` }),
          },
        },
      };
    }
    default: {
      const _: never = provider;
      throw new Error("Unknown search provider");
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** A provider's answer (untrusted JSON) as results: items without a title or an http(s) address are left out. */
export function parseResults(name: ProviderName, body: unknown, count: number): SearchResult[] {
  if (!isRecord(body) || !Array.isArray(body.results)) {
    throw new Error("The answer had no result list");
  }
  const results: SearchResult[] = [];
  for (const item of body.results as unknown[]) {
    if (!isRecord(item)) continue;
    const url = URL.parse(text(item.url));
    if (url === null || (url.protocol !== "https:" && url.protocol !== "http:")) continue;
    let snippet: string;
    switch (name) {
      case "exa": {
        const highlights = Array.isArray(item.highlights)
          ? item.highlights.filter((part): part is string => typeof part === "string")
          : [];
        snippet = highlights.length > 0 ? highlights.join(" … ") : text(item.text);
        break;
      }
      case "tavily":
      case "searxng":
        snippet = text(item.content);
        break;
      case "tinyfish":
        snippet = text(item.snippet);
        break;
      default: {
        const _: never = name;
        snippet = "";
      }
    }
    results.push({ title: text(item.title) || url.host, url: url.toString(), snippet });
    if (results.length >= count) break;
  }
  return results;
}

/** Why one provider gave no results, safe to show and to log: never its key or its answer. */
export type ProviderFailure =
  | { readonly kind: "quota"; readonly status: number }
  | { readonly kind: "rate limit"; readonly status: number }
  | { readonly kind: "auth"; readonly status: number }
  | { readonly kind: "unavailable"; readonly status?: number }
  | { readonly kind: "timeout" }
  | { readonly kind: "redirect"; readonly status: number }
  | { readonly kind: "refused"; readonly status: number }
  | { readonly kind: "bad answer" };

/** A failure in a few words, for the model and the owner. */
export function describeFailure(name: ProviderName, failure: ProviderFailure): string {
  const label = PROVIDER_LABELS[name];
  switch (failure.kind) {
    case "quota":
      return `${label} (out of quota, ${failure.status})`;
    case "rate limit":
      return `${label} (rate limited, ${failure.status})`;
    case "auth":
      return name === "searxng" && failure.status === 403
        ? `${label} (refused, 403: is JSON output on in its settings.yml?)`
        : `${label} (key refused, ${failure.status})`;
    case "unavailable":
      return `${label} (unavailable${failure.status === undefined ? "" : `, ${failure.status}`})`;
    case "timeout":
      return `${label} (no answer in time)`;
    case "redirect":
      return `${label} (answered with a redirect, ${failure.status}, which isn't followed)`;
    case "refused":
      return `${label} (refused the request, ${failure.status})`;
    case "bad answer":
      return `${label} (an answer that couldn't be read)`;
    default: {
      const _: never = failure;
      return label;
    }
  }
}

/** The HTTP status behind a failure, when there was one. */
export function failureStatus(failure: ProviderFailure): number | undefined {
  switch (failure.kind) {
    case "quota":
    case "rate limit":
    case "auth":
    case "redirect":
    case "refused":
      return failure.status;
    case "unavailable":
      return failure.status;
    case "timeout":
    case "bad answer":
      return undefined;
    default: {
      const _: never = failure;
      return undefined;
    }
  }
}

function failureOf(status: number): ProviderFailure {
  if (status === 402) return { kind: "quota", status };
  if (status === 429) return { kind: "rate limit", status };
  if (status === 401 || status === 403) return { kind: "auth", status };
  if (status >= 500) return { kind: "unavailable", status };
  return { kind: "refused", status };
}

export type ProviderOutcome =
  | { readonly kind: "ok"; readonly results: readonly SearchResult[] }
  | { readonly kind: "failed"; readonly failure: ProviderFailure };

export interface SearchOptions {
  readonly fetch?: NoRedirectFetcher;
  readonly timeoutMs?: number;
}

/** One search on one provider: its own deadline, no redirects, a capped body. Never throws. */
export async function searchProvider(
  provider: ConfiguredProvider,
  query: string,
  count: number,
  options: SearchOptions = {},
): Promise<ProviderOutcome> {
  const request = providerRequest(provider, query, count);
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error("timeout")),
    options.timeoutMs ?? FETCH_TIMEOUT_MS,
  );
  try {
    const response = await fetchNoRedirect(
      request.url,
      { ...request.init, signal: controller.signal },
      options.fetch ?? ((input, init) => fetch(input, init)),
    );
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return { kind: "failed", failure: failureOf(response.status) };
    }
    const { bytes, cut } = await readCapped(response, MAX_RESPONSE_BYTES);
    // A cut answer is half a JSON document: unreadable, so the next provider is tried.
    if (cut) return { kind: "failed", failure: { kind: "bad answer" } };
    let body: unknown;
    try {
      body = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      return { kind: "failed", failure: { kind: "bad answer" } };
    }
    try {
      return { kind: "ok", results: parseResults(provider.name, body, count) };
    } catch {
      return { kind: "failed", failure: { kind: "bad answer" } };
    }
  } catch (error) {
    if (error instanceof RedirectRefused) {
      return { kind: "failed", failure: { kind: "redirect", status: error.status } };
    }
    if (controller.signal.aborted) return { kind: "failed", failure: { kind: "timeout" } };
    return { kind: "failed", failure: { kind: "unavailable" } };
  } finally {
    clearTimeout(timer);
  }
}
