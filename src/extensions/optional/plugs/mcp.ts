/**
 * A small MCP client over Streamable HTTP (MIPI-139): JSON-RPC 2.0 in a `POST`, the answer as JSON or as server-sent
 * events. Only what Plugs needs: `initialize`, `tools/list` and `tools/call`. MiPi declares no client capabilities (no
 * sampling, elicitation or roots), ignores whatever the server asks of it, and never keeps a stream open: each request
 * reads its own answer and ends, so nothing is held across hibernation.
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
import { MIPI_VERSION } from "../../../version.ts";

/** The protocol versions MiPi speaks, newest first: it asks for the first. */
export const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"] as const;
/** The most `tools/list` pages read in one refresh. */
const MAX_LIST_PAGES = 10;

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

const REDIRECTED = "the server answered with a redirect, which MiPi doesn't follow";

type Session = { readonly id: string | undefined; readonly protocolVersion: string };

/**
 * Sessions by plug, in memory only: a cold start or an evicted object just initializes again. Keyed by the plug's id
 * and address, so an edited address never reuses an old server's session.
 */
const sessions = new Map<string, Session>();

/** Forgets a plug's session (its address or sign-in changed, or it was removed). */
export function forgetSession(key: string): void {
  sessions.delete(key);
  opening.delete(key);
}

export const sessionKey = (plug: { readonly id: string; readonly url: string }): string =>
  `${plug.id} ${plug.url}`;

let nextId = 1;

/** The headers every request carries; the static ones come first, so MiPi's own win. */
function headersFor(
  session: Session | undefined,
  extra: Readonly<Record<string, string>>,
): Record<string, string> {
  return {
    ...extra,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    ...(session === undefined ? {} : { "MCP-Protocol-Version": session.protocolVersion }),
    ...(session?.id === undefined ? {} : { "Mcp-Session-Id": session.id }),
  };
}

const header = (
  reply: { readonly headers: readonly (readonly [string, string])[] },
  name: string,
) => reply.headers.find(([key]) => key.toLowerCase() === name)?.[1];

type Parsed =
  | { readonly kind: "message"; readonly message: Record<string, unknown> }
  | { readonly kind: "legacy" }
  | { readonly kind: "none" };

/** The JSON-RPC answer to `id` in a reply body, JSON or server-sent events; anything else in it is ignored. */
export function findAnswer(body: string, contentType: string | undefined, id: number): Parsed {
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

const clipped = (text: string, max = 200): string => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

/** A reply's HTTP failure, said plainly. The body is the server's: only a clipped line of it. */
function statusFailure(status: number, initializing: boolean): McpOutcome {
  if (initializing && (status === 404 || status === 405)) {
    return {
      kind: "refused",
      reason: `the server answered ${status} to MCP's POST: check the address, or it may use the older HTTP+SSE transport, which MiPi doesn't support`,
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

async function exchange(
  post: McpPost,
  method: string,
  params: Record<string, unknown> | undefined,
  session: Session | undefined,
  extra: Readonly<Record<string, string>>,
  maxRawBytes?: number,
  watch?: SendWatch,
): Promise<
  | McpOutcome
  | { readonly kind: "stale" }
  | {
      readonly kind: "answer";
      readonly message: Record<string, unknown>;
      readonly sessionId: string | undefined;
    }
> {
  const id = nextId++;
  const reply = await post(
    JSON.stringify({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) }),
    headersFor(session, extra),
    maxRawBytes,
    watch,
  );
  switch (reply.kind) {
    case "ask":
      return reply;
    case "refused": {
      const { sent, reason } = reply;
      return { kind: "refused", reason, ...(sent === true ? { mayHaveRun: true } : {}) };
    }
    case "failed":
      return { ...reply, mayHaveRun: true };
    case "response":
      break;
    default: {
      const _: never = reply;
      return { kind: "failed", reason: "unknown reply", mayHaveRun: true };
    }
  }
  // A session the server forgot: start again (the caller retries once).
  if (reply.status === 404 && session?.id !== undefined) return { kind: "stale" };
  if (reply.status >= 400) return statusFailure(reply.status, method === "initialize");
  // The Vault hands a change's redirect back as it is. Whatever its body says, it isn't this request's answer.
  if (reply.status >= 300) return { kind: "refused", reason: REDIRECTED, mayHaveRun: true };
  if (reply.cut && maxRawBytes !== undefined)
    return { kind: "failed", reason: "the server's answer was too large", mayHaveRun: true };
  const found = findAnswer(reply.body, header(reply, "content-type"), id);
  switch (found.kind) {
    case "legacy":
      return {
        kind: "refused",
        reason: "the server uses the older HTTP+SSE transport, which MiPi doesn't support",
        mayHaveRun: true,
      };
    case "none":
      return {
        kind: "failed",
        reason: reply.cut
          ? "the server's answer was too large"
          : "the server sent no answer MiPi could read",
        mayHaveRun: true,
      };
    case "message":
      return { kind: "answer", message: found.message, sessionId: header(reply, "mcp-session-id") };
    default: {
      const _: never = found;
      return { kind: "failed", reason: "unknown answer" };
    }
  }
}

function rpcError(message: Record<string, unknown>): McpOutcome | undefined {
  const error = message["error"];
  if (error === undefined) return undefined;
  const { code, message: text } = (error ?? {}) as { code?: unknown; message?: unknown };
  return {
    kind: "error",
    code: typeof code === "number" ? code : 0,
    message: typeof text === "string" ? clipped(text, 500) : "error",
  };
}

async function initialize(
  key: string,
  post: McpPost,
  extra: Readonly<Record<string, string>>,
): Promise<McpOutcome | { readonly kind: "session"; readonly session: Session }> {
  const answer = await exchange(
    post,
    "initialize",
    {
      protocolVersion: PROTOCOL_VERSIONS[0],
      capabilities: {},
      clientInfo: { name: "MiPi", version: MIPI_VERSION },
    },
    undefined,
    extra,
  );
  if (answer.kind === "stale")
    return { kind: "failed", reason: "the server forgot a session MiPi never had" };
  if (answer.kind !== "answer") return answer;
  const failed = rpcError(answer.message);
  if (failed !== undefined) return failed;
  const version = (answer.message["result"] as { protocolVersion?: unknown } | undefined)
    ?.protocolVersion;
  if (typeof version !== "string" || !(PROTOCOL_VERSIONS as readonly string[]).includes(version)) {
    return {
      kind: "refused",
      reason: `the server speaks MCP ${typeof version === "string" ? clipped(version, 40) : "of an unknown version"}; MiPi speaks ${PROTOCOL_VERSIONS.join(", ")}`,
    };
  }
  const session: Session = { id: answer.sessionId, protocolVersion: version };
  const done = await post(
    JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    headersFor(session, extra),
  );
  if (done.kind !== "response") return done;
  if (done.status >= 400) return statusFailure(done.status, false);
  sessions.set(key, session);
  return { kind: "session", session };
}

type Opened = Awaited<ReturnType<typeof initialize>>;

/** Handshakes in flight, by plug: calls that start together share one instead of racing two (slice 2 review). */
const opening = new Map<string, Promise<Opened>>();

/**
 * A plug's session: the kept one, the one another call is opening now, or a new one. A handshake another call started
 * is shared only when it succeeds: it went out with that call's sign-in and approval, so a refusal or an ask is that
 * call's answer, and this one shakes hands on its own instead.
 */
async function openSession(
  key: string,
  post: McpPost,
  extra: Readonly<Record<string, string>>,
): Promise<Opened> {
  const kept = sessions.get(key);
  if (kept !== undefined) return { kind: "session", session: kept };
  const inFlight = opening.get(key);
  if (inFlight !== undefined) {
    const shared = await inFlight;
    if (shared.kind === "session") return shared;
  }
  const mine = initialize(key, post, extra);
  opening.set(key, mine);
  try {
    return await mine;
  } finally {
    if (opening.get(key) === mine) opening.delete(key);
  }
}

/** How opening a session failed, as the outcome of the request it was for: that one never went out. */
function notSent(outcome: McpOutcome): McpOutcome {
  switch (outcome.kind) {
    case "refused":
    case "failed":
      return { kind: outcome.kind, reason: outcome.reason };
    case "result":
    case "error":
    case "ask":
      return outcome;
    default: {
      const _: never = outcome;
      return outcome;
    }
  }
}

/**
 * One MCP request on a plug's session: initializes when there is none, and once more when the server forgot it.
 * `watch` hears of the request itself, never of a handshake.
 */
export async function mcpRequest(
  key: string,
  post: McpPost,
  method: "tools/list" | "tools/call",
  params: Record<string, unknown> | undefined,
  extra: Readonly<Record<string, string>> = {},
  maxRawBytes?: number,
  watch?: SendWatch,
): Promise<McpOutcome> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const opened = await openSession(key, post, extra);
    if (opened.kind !== "session") return notSent(opened);
    const session = opened.session;
    const answer = await exchange(
      post,
      method,
      params,
      session,
      extra,
      method === "tools/call" ? maxRawBytes : undefined,
      watch,
    );
    if (answer.kind === "stale") {
      await watch?.turnedAway();
      sessions.delete(key);
      continue;
    }
    if (answer.kind !== "answer") return answer;
    return (
      rpcError(answer.message) ?? {
        kind: "result",
        result: answer.message["result"],
        protocolVersion: session.protocolVersion,
      }
    );
  }
  return { kind: "failed", reason: "the server kept forgetting MiPi's session" };
}

/** Every tool a server lists, across its pages (at most `MAX_LIST_PAGES`). */
export async function listTools(
  key: string,
  post: McpPost,
  extra: Readonly<Record<string, string>> = {},
): Promise<
  | {
      readonly kind: "tools";
      readonly tools: readonly unknown[];
      readonly protocolVersion: string;
      /** The server offered another page past `MAX_LIST_PAGES`. */
      readonly more: boolean;
    }
  | Exclude<McpOutcome, { readonly kind: "result" }>
> {
  const tools: unknown[] = [];
  let cursor: string | undefined;
  let protocolVersion = "";
  // A server that hands back a cursor it already gave would only repeat itself: stop there.
  const seen = new Set<string>();
  let more = false;
  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    const outcome = await mcpRequest(
      key,
      post,
      "tools/list",
      cursor === undefined ? undefined : { cursor },
      extra,
    );
    if (outcome.kind !== "result") return outcome;
    protocolVersion = outcome.protocolVersion;
    const result = (outcome.result ?? {}) as { tools?: unknown; nextCursor?: unknown };
    if (Array.isArray(result.tools)) tools.push(...result.tools);
    if (typeof result.nextCursor !== "string" || result.nextCursor === "") break;
    if (seen.has(result.nextCursor)) break;
    seen.add(result.nextCursor);
    cursor = result.nextCursor;
    more = page === MAX_LIST_PAGES - 1;
  }
  return { kind: "tools", tools, protocolVersion, more };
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
