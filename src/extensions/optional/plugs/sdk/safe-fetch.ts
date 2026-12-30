/**
 * The `fetch` MiPi gives the official MCP client for sign-in requests (MIPI-261): every address is checked first (https,
 * a public host, never MiPi's own), no redirect is followed, and the answer is read whole, capped and with one deadline,
 * before the client sees any of it. The client would follow a redirect on the same site and read an answer of any size.
 */
import { FETCH_TIMEOUT_MS, readCapped } from "../../../../agent/outbound.ts";
import { fetchNoRedirect, RedirectRefused } from "../../../../lib/fetch-no-redirect.ts";
import { addressRefusal, type Fetcher, hostOf } from "../oauth.ts";

/** The most of a metadata or registration answer read. */
const MAX_METADATA_BYTES = 64 * 1024;

/** A request MiPi didn't send, or whose answer it wouldn't read. The message is MiPi's own words, safe to show. */
export class FetchRefused extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "FetchRefused";
  }
}

export type SafeFetch = (input: string | URL, init?: RequestInit) => Promise<Response>;

/** Statuses a `Response` can't have a body with. */
const EMPTY_STATUSES: ReadonlySet<number> = new Set([204, 205, 304]);

/** An answer already read, as the `Response` the client reads. Its encoding and length described the original bytes. */
export function readResponse(
  body: BodyInit,
  status: number,
  from: Iterable<readonly [string, string]>,
): Response {
  const headers = new Headers();
  for (const [name, value] of from) {
    if (!/^content-(?:encoding|length)$/i.test(name)) headers.append(name, value);
  }
  return new Response(EMPTY_STATUSES.has(status) ? null : body, { status, headers });
}

export function safeFetch(ownHosts: readonly string[], fetcher: Fetcher): SafeFetch {
  return async (input, init = {}) => {
    const address = input.toString();
    const problem = addressRefusal(address, ownHosts);
    if (problem !== undefined) throw new FetchRefused(`${hostOf(address)}: ${problem}`);
    try {
      const response = await fetchNoRedirect(
        address,
        { ...init, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) },
        fetcher,
      );
      const { bytes, cut } = await readCapped(response, MAX_METADATA_BYTES);
      if (cut) throw new FetchRefused(`${hostOf(address)} answered with too much`);
      return readResponse(bytes, response.status, response.headers);
    } catch (error) {
      if (error instanceof FetchRefused) throw error;
      throw new FetchRefused(
        error instanceof RedirectRefused
          ? `${hostOf(address)} answered with a redirect, which MiPi doesn't follow`
          : `${hostOf(address)} couldn't be reached`,
      );
    }
  };
}
