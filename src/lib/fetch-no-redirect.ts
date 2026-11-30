/**
 * A request that never follows a redirect (MIPI-92). Keyed requests (a provider's model list, usage, the connection
 * test) must go to the host they name and nowhere else. Browsers have `redirect: "error"` for that, but Cloudflare
 * Workers refuse it ("error" won't be implemented at the edge), so this asks for `"manual"` and refuses any redirect
 * itself, before its body is read.
 *
 * No Pi imports and no provider names: `src/agent/pi/` and extensions both use it.
 */

/** The fetch shape callers inject in tests: `fetch` itself, or a fake. */
export type NoRedirectFetcher = (input: string, init?: RequestInit) => Promise<Response>;

/** A redirect was refused. The message is MiPi's own: no `Location`, header or key is echoed. */
export class RedirectRefused extends Error {
  readonly status: number;
  constructor(status: number) {
    super("The answer was a redirect, which isn't followed");
    this.name = "RedirectRefused";
    this.status = status;
  }
}

/**
 * Whether a response is a redirect. With `redirect: "manual"`, workerd hands back the 3xx itself; it has no
 * `opaqueredirect` response type (a browser's), so the status is the whole test.
 */
export function isRedirect(response: Response): boolean {
  return response.status >= 300 && response.status < 400;
}

/** `fetcher(input, init)` with `redirect: "manual"`; a redirect has its body cancelled and throws `RedirectRefused`. */
export async function fetchNoRedirect(
  input: string | URL,
  init: RequestInit = {},
  fetcher: NoRedirectFetcher = fetch,
): Promise<Response> {
  const response = await fetcher(input.toString(), { ...init, redirect: "manual" });
  if (isRedirect(response)) {
    // Unread, so the connection is let go.
    await response.body?.cancel().catch(() => undefined);
    throw new RedirectRefused(response.status);
  }
  return response;
}
