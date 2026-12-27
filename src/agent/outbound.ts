/**
 * Outbound requests (COD-255): the rules every request MiPi sends for the model shares, whichever part sends it.
 * `web_fetch` reads public pages by them, and the vault's `fetchWithSecret` sends a bot secret by them. Moved here from
 * `web_fetch` unchanged, so both refuse the same hosts and keep the same limits.
 *
 * Core code: it names no extension.
 */
import { normalHost } from "./settings.ts";

/** At most this many redirects are followed, each one checked again. */
export const MAX_REDIRECTS = 3;
/** One deadline for every hop and the body. */
export const FETCH_TIMEOUT_MS = 10_000;
/** The most of a response body read; past it the rest is cancelled and the response is marked cut. */
export const MAX_RAW_BYTES = 1024 * 1024;
export const MAX_EXTENDED_RAW_BYTES = 4 * MAX_RAW_BYTES;

/**
 * Told about one request as it goes out, by whoever really sends it (MIPI-236). Everything before that, such as the
 * Vault's policy, its ask, a token's renewal or a password manager's answer, is not yet a request.
 */
export interface SendWatch {
  /** Awaited right before the request goes out, each time it does. */
  sending(): Promise<void>;
  /** The server turned it away before running it, and it may be sent once more. */
  turnedAway(): Promise<void>;
}

export function clampRawBytes(limit = MAX_RAW_BYTES): number {
  if (!Number.isFinite(limit) || limit <= 0) return MAX_RAW_BYTES;
  return Math.min(Math.max(1, Math.floor(limit)), MAX_EXTENDED_RAW_BYTES);
}
/** How much response text a tool can pass to the model. */
export const MAX_TEXT = 50_000;

/** Host names that only mean something on a local network, or to the machine itself. */
const LOCAL_SUFFIXES = ["localhost", "local", "internal", "home.arpa", "lan", "intranet"];

/**
 * Why a URL may not be fetched, or undefined when it may. `ownHosts` are the hostnames MiPi itself answers on: fetching
 * them would show a page its own Access login or open routes.
 */
export function refusedUrl(url: URL, ownHosts: readonly string[] = []): string | undefined {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return "only http and https URLs can be fetched";
  }
  if (url.username !== "" || url.password !== "")
    return "URLs with a username or password are refused";
  // `URL` lowercases the host and normalizes IPv4 written in hex, octal or as one number to dotted decimal.
  const host = normalHost(url.hostname);
  if (host.startsWith("[") || host.includes(":"))
    return "IP addresses are refused; use a host name";
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return "IP addresses are refused; use a host name";
  if (!host.includes(".")) return "single-label and local host names are refused";
  if (LOCAL_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`))) {
    return "local and internal host names are refused";
  }
  if (ownHosts.some((own) => normalHost(own) === host)) return "MiPi doesn't fetch its own address";
  return undefined;
}

// Moved to src/lib/ (MIPI-93) so the model seam can read a capped body without importing core.
export { readCapped } from "../lib/read-capped.ts";
