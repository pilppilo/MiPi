/**
 * What Plugs needs around MCP's Streamable HTTP (MIPI-139): how a `POST` goes out, what came of a request, and the words
 * for a failure. The protocol itself is the official client's (`sdk/mcp-client.ts`, MIPI-261).
 *
 * The client never touches a secret. Each `POST` goes through a `McpPost` the caller supplies: the Vault's
 * `fetchWithSecret` for a bot's signed-in plug, `fetchAsOwner` from Settings, or a plain request for a public plug.
 */
import type { VaultAskReason } from "../../../agent/vault-policy.ts";
import {
  FETCH_TIMEOUT_MS,
  clampRawBytes,
  readCapped,
  refusedUrl,
  type SendWatch,
} from "../../../agent/outbound.ts";
import { fetchNoRedirect, RedirectRefused } from "../../../lib/fetch-no-redirect.ts";
import { challengeParameter } from "./oauth.ts";

/** The newest version a plain `initialize` can ask for: later ones have no handshake. */
export const INITIALIZE_VERSION = "2025-11-25";

/** The protocol versions MiPi speaks, newest first: it asks for the first. */
export const PROTOCOL_VERSIONS = [
  "2026-07-28",
  INITIALIZE_VERSION,
  "2025-06-18",
  "2025-03-26",
] as const;

/** How one `POST` went, as the sender saw it. Nothing in it holds a secret. */
export type McpHttpReply =
  | {
      readonly kind: "response";
      readonly status: number;
      readonly headers: readonly (readonly [string, string])[];
      readonly body: string;
      readonly cut: boolean;
    }
  /** The Vault wants the owner's yes first: the caller parks, then sends again approved. Why, when it said. */
  | { readonly kind: "ask"; readonly reason?: VaultAskReason }
  /** `sent`: the request had gone out, and the server's answer was refused (a redirect). */
  | { readonly kind: "refused"; readonly reason: string; readonly sent?: true }
  | { readonly kind: "failed"; readonly reason: string };

export type McpResponse = Extract<McpHttpReply, { readonly kind: "response" }>;

export type McpPost = (
  body: string,
  headers: Readonly<Record<string, string>>,
  maxRawBytes?: number,
  watch?: SendWatch,
) => Promise<McpHttpReply>;

/**
 * What came of one MCP request. `mayHaveRun`: it went out, and nothing says that the server turned it away before running
 * it (MIPI-236).
 */
export type McpOutcome =
  | { readonly kind: "result"; readonly result: unknown; readonly protocolVersion: string }
  /** The server answered with a JSON-RPC error: its code and its own message (untrusted text). */
  | { readonly kind: "error"; readonly code: number; readonly message: string }
  | { readonly kind: "ask"; readonly reason?: VaultAskReason }
  | { readonly kind: "refused"; readonly reason: string; readonly mayHaveRun?: true }
  | { readonly kind: "failed"; readonly reason: string; readonly mayHaveRun?: true };

/** HTTP answers that turn a request away before anything runs. Any other failure may come after the work was done. */
const TURNED_AWAY: ReadonlySet<number> = new Set([400, 401, 403, 404, 405, 429]);

export const REDIRECTED = "the server answered with a redirect, which MiPi doesn't follow";

export const sessionKey = (plug: { readonly id: string; readonly url: string }): string =>
  `${plug.id} ${plug.url}`;

const header = (
  reply: { readonly headers: readonly (readonly [string, string])[] },
  name: string,
) => reply.headers.find(([key]) => key.toLowerCase() === name)?.[1];

type Parsed =
  | { readonly kind: "message"; readonly message: Record<string, unknown> }
  | { readonly kind: "legacy" }
  | { readonly kind: "none" };

/** The JSON-RPC answer to `id` in a reply body, JSON or server-sent events; anything else in it is ignored. */
export function findAnswer(
  body: string,
  contentType: string | undefined,
  id: string | number,
): Parsed {
  const matches = (value: unknown): value is Record<string, unknown> =>
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    (value as { id?: unknown }).id === id &&
    ("result" in value || "error" in value);
  const fromJson = (text: string): Parsed => {
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      return { kind: "none" };
    }
    const found = (Array.isArray(value) ? value : [value]).find(matches);
    return found === undefined ? { kind: "none" } : { kind: "message", message: found };
  };
  if (contentType?.toLowerCase().startsWith("text/event-stream")) {
    for (const block of body.replace(/\r\n?/g, "\n").split("\n\n")) {
      let event = "message";
      const data: string[] = [];
      for (const line of block.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
      }
      // The older HTTP+SSE transport opens with an `endpoint` event naming where to post.
      if (event === "endpoint") return { kind: "legacy" };
      if (event !== "message" || data.length === 0) continue;
      const parsed = fromJson(data.join("\n"));
      if (parsed.kind === "message") return parsed;
    }
    return { kind: "none" };
  }
  return fromJson(body);
}

export const clipped = (text: string, max = 200): string => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

/** A reply's HTTP failure, said plainly, never in the server's words. */
export function statusFailure(reply: McpResponse, handshake: boolean): McpOutcome {
  const { status } = reply;
  if (handshake && (status === 404 || status === 405)) {
    return {
      kind: "refused",
      reason: `the server answered ${status} to MCP's POST: check the address, or it may use the older HTTP+SSE transport, which MiPi doesn't support`,
    };
  }
  if (
    status === 403 &&
    challengeParameter(header(reply, "www-authenticate") ?? null, "error")?.toLowerCase() ===
      "insufficient_scope"
  ) {
    return {
      kind: "refused",
      reason:
        "the service needs more permissions than this sign-in has: reconnect the plug to grant them",
    };
  }
  if (status === 401 || status === 403) {
    return { kind: "refused", reason: `the server refused MiPi's sign-in (${status})` };
  }
  return {
    kind: "failed",
    reason: `the server answered ${status}`,
    ...(TURNED_AWAY.has(status) ? {} : { mayHaveRun: true }),
  };
}

/**
 * A plain `POST` for a public plug (no sign-in): HTTPS only, never MiPi's own host, no redirects, one deadline, and a
 * capped body.
 */
export function publicPost(
  url: string,
  ownHosts: readonly string[],
  fetcher: typeof fetch = fetch,
): McpPost {
  return async (body, headers, maxRawBytes, watch) => {
    const parsed = URL.parse(url);
    if (parsed === null || parsed.protocol !== "https:") {
      return { kind: "refused", reason: "a plug's address must be https" };
    }
    const refused = refusedUrl(parsed, ownHosts);
    if (refused !== undefined) return { kind: "refused", reason: refused };
    await watch?.sending();
    try {
      const response = await fetchNoRedirect(
        parsed,
        { method: "POST", headers, body, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) },
        (input, init) => fetcher(input, init),
      );
      const { bytes, cut } = await readCapped(response, clampRawBytes(maxRawBytes));
      return {
        kind: "response",
        status: response.status,
        headers: [...response.headers],
        body: new TextDecoder().decode(bytes),
        cut,
      };
    } catch (error) {
      if (error instanceof RedirectRefused) {
        return {
          kind: "refused",
          reason: REDIRECTED,
          sent: true,
        };
      }
      return {
        kind: "failed",
        reason:
          error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")
            ? `no answer within ${FETCH_TIMEOUT_MS / 1000} seconds`
            : "the request failed",
      };
    }
  };
}
