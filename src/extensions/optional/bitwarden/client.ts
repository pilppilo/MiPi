/** Shared HTTP helpers for the Bitwarden account connection and item requests. */
import type { FetchLike } from "../../../agent/providers.ts";
import { refusedUrl } from "../../../agent/outbound.ts";
import { VaultProviderError } from "../../../agent/vault-connector.ts";
import { fetchNoRedirect, RedirectRefused } from "../../../lib/fetch-no-redirect.ts";
import { readCapped } from "../../../lib/read-capped.ts";
export const DEFAULT_IDENTITY_URL = "https://identity.bitwarden.com";
export const DEFAULT_API_URL = "https://api.bitwarden.com";
/** The most of an answer read: a token or an individual item are a few KB. */
export const MAX_BODY = 256 * 1024;
/** A login is reused until this long before Bitwarden says it expires. */
export const EXPIRY_MARGIN_MS = 60_000;

/**
 * Why a base URL override can't be used, as a whole sentence (like `refusedUrl`'s), or undefined. https only, public
 * host, no query, fragment or credentials.
 */
export function baseUrlRefusal(text: string): string | undefined {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return "the value isn't a URL";
  }
  if (url.protocol !== "https:") return "the URL must use https";
  if (url.search !== "" || url.hash !== "") return "the URL can't have a query or fragment";
  return refusedUrl(url);
}

/** `base` plus a relative path, keeping any path the base has (a self-hosted server's `/identity` or `/api`). */
export function under(base: string, path: string): string {
  const url = new URL(base);
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return new URL(path, url).toString();
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export async function readJson(response: Response, what: string): Promise<Record<string, unknown>> {
  const { bytes, cut } = await readCapped(response, MAX_BODY);
  if (cut) throw new VaultProviderError(`Bitwarden's ${what} answer is too large`);
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (isRecord(parsed)) return parsed;
  } catch {
    // Reported below without the body.
  }
  throw new VaultProviderError(`Bitwarden's ${what} answer isn't the expected JSON`);
}

/**
 * Bitwarden's own reason for refusing a login (MIPI-125 follow-up): "invalid_client" alone said nothing, and a valid
 * key refused for another reason (the account's region, a new-device check) looked like a wrong one. Only its known
 * error fields are read, dropped if they hold any of `secrets`, then cut short and kept to plain text.
 */
export async function refusalReason(
  response: Response,
  secrets: readonly string[],
): Promise<string | undefined> {
  let parsed: unknown;
  try {
    // A body cut short or a stream that fails while read gives no reason: the refusal still reads cleanly.
    const { bytes, cut } = await readCapped(response, 16 * 1024);
    if (cut) return undefined;
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  const model = parsed.ErrorModel ?? parsed.errorModel;
  const candidates = [
    parsed.error_description,
    isRecord(model) ? (model.Message ?? model.message) : undefined,
    parsed.error,
  ];
  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue;
    // Checked before it's cleaned and cut: a secret with a character the cleaning drops, or one cut in half at the
    // end, would no longer match afterwards (MIPI-125 review).
    if (secrets.some((secret) => secret !== "" && candidate.includes(secret))) continue;
    const text = candidate
      .replace(/[^\p{L}\p{N} .,:;'()_\-/?!]/gu, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 160);
    if (text === "" || secrets.some((secret) => secret !== "" && text.includes(secret))) continue;
    return text;
  }
  return undefined;
}

/** A redirect, a network failure or an abort, as a short reason. */
export async function send(
  fetcher: FetchLike,
  url: string,
  init: RequestInit,
  what: string,
): Promise<Response> {
  try {
    return await fetchNoRedirect(url, init, fetcher);
  } catch (error) {
    if (error instanceof RedirectRefused) {
      throw new VaultProviderError(`Bitwarden's ${what} answered with a redirect`);
    }
    throw new VaultProviderError(`Bitwarden's ${what} couldn't be reached`);
  }
}
