/**
 * MCP requests through the official client (MIPI-261). The client speaks the protocol; MiPi keeps what is its own:
 *
 * - **It never sees a secret.** The transport has no `authProvider`. Its `fetch` is a `Wire` over the caller's `McpPost`,
 *   so the Vault adds the token, asks and scrubs, and the client gets only the answer.
 * - **Nothing stays open.** Each request has its own client and transport, closed when it ends. The transport opens a
 *   listening stream (`GET`) after every handshake; the wire answers that itself with 405, which means "no such stream".
 * - **The handshake is kept, not the client.** A kept 2025 handshake is played back to the next client from memory, so it
 *   knows what the server can do without asking again. A bare `sessionId` would skip the handshake, and the client would
 *   then think that the server has no tools. A 2026-07-28 server has no session: its `server/discover` answer is kept.
 * - **A known older server isn't asked for the newest protocol again** (MIPI-274). The caller says what the plug spoke last,
 *   as a hint: MiPi opens with `initialize`, and asks for the newest only when the server turns that away.
 * - **An answer is found before the client sees it.** The client would wait out its timeout for an answer that a finished
 *   body doesn't hold, and would reconnect to a stream that ended early. The wire reads the whole body, hands over the one
 *   answer in it, and stops there when it has none.
 * - **What came of a request is read from the wire**, never from the client's error, whose text may be the server's.
 */
import {
  Client,
  type DiscoverResult,
  SdkError,
  SdkErrorCode,
  type StandardSchemaV1,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import type { SendWatch } from "../../../../agent/outbound.ts";
import { MIPI_VERSION } from "../../../../version.ts";
import {
  clipped,
  findAnswer,
  INITIALIZE_VERSION,
  type McpHttpReply,
  type McpOutcome,
  type McpPost,
  PROTOCOL_VERSIONS,
  REDIRECTED,
  statusFailure,
} from "../mcp.ts";

/** The most `tools/list` pages read in one refresh. */
const MAX_LIST_PAGES = 10;
/** Past every sender's own deadline (a renewed token included), so the sender's answer always comes first. */
const REQUEST_TIMEOUT_MS = 120_000;
/** A server's handshake, kept in memory. */
type Kept =
  | {
      readonly kind: "session";
      readonly protocolVersion: string;
      readonly sessionId: string | undefined;
      /** The `initialize` result, played back to the next client. */
      readonly result: Readonly<Record<string, unknown>>;
    }
  | {
      readonly kind: "discovered";
      readonly protocolVersion: string;
      readonly discover: DiscoverResult;
    };

/**
 * Handshakes by plug, in memory only: a cold start or an evicted object just shakes hands again. Keyed by the plug's id
 * and address, so an edited address never reuses an old server's session.
 */
const sessions = new Map<string, Kept>();

/** Handshakes in flight, by plug: calls that start together share one instead of racing two. */
const opening = new Map<string, Promise<Opened>>();

/** Forgets a plug's session (its address or sign-in changed, or it was removed). */
export function forgetSession(key: string): void {
  sessions.delete(key);
  opening.delete(key);
}

type Rpc = { readonly id?: string | number; readonly method?: string };

/** The wire refused to go on: why is in its record. */
class WireStopped extends Error {}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * An `initialize` answer with what the client insists on. MCP requires both, but a server that leaves them out works, and
 * MiPi uses neither.
 */
function greeted(message: Record<string, unknown>): Record<string, unknown> {
  const { result } = message;
  if (!isRecord(result)) return message;
  const named = result["serverInfo"];
  return {
    ...message,
    result: {
      capabilities: {},
      ...result,
      serverInfo: { name: "unknown", version: "0", ...(isRecord(named) ? named : {}) },
    },
  };
}

/**
 * An answer the wire has already parsed, handed over as it is. The client reads it with `json()`; writing it out for the
 * client to parse again costs several milliseconds for an answer of 1 MB. The client still checks its shape.
 */
function parsedResponse(
  message: Record<string, unknown>,
  headers: Readonly<Record<string, string>>,
): Response {
  const response = new Response(null, {
    headers: { ...headers, "content-type": "application/json" },
  });
  return Object.assign(response, { json: async () => message });
}

/** Statuses a `Response` can't have a body with. */
const EMPTY_STATUSES: ReadonlySet<number> = new Set([204, 205, 304]);

/** An answer already read, as the `Response` the client reads. Its encoding and length described the original bytes. */
function readResponse(
  body: string,
  status: number,
  from: Iterable<readonly [string, string]>,
): Response {
  const headers = new Headers();
  for (const [name, value] of from) {
    if (!/^content-(?:encoding|length)$/i.test(name)) headers.append(name, value);
  }
  return new Response(EMPTY_STATUSES.has(status) ? null : body, { status, headers });
}

/** One client's `fetch`: every `POST` goes through the caller's `McpPost`, and the last answer is on record. */
class Wire {
  readonly #post: McpPost;
  readonly #extra: Readonly<Record<string, string>>;
  readonly #kept: Kept | undefined;
  /** The request this wire is for. A handshake's own messages are sent without its body limit and unwatched. */
  readonly #target: string | undefined;
  readonly #maxRawBytes: number | undefined;
  readonly #watch: SendWatch | undefined;
  last:
    | {
        readonly method: string;
        readonly reply: McpHttpReply;
        /** The answer in it, once found. */
        readonly found?: ReturnType<typeof findAnswer>;
      }
    | undefined;

  constructor(
    post: McpPost,
    extra: Readonly<Record<string, string>>,
    options: {
      readonly kept?: Kept;
      readonly target?: string;
      readonly maxRawBytes?: number | undefined;
      readonly watch?: SendWatch | undefined;
    } = {},
  ) {
    this.#post = post;
    this.#extra = extra;
    this.#kept = options.kept;
    this.#target = options.target;
    this.#maxRawBytes = options.maxRawBytes;
    this.#watch = options.watch;
  }

  readonly fetch = async (_input: string | URL, init: RequestInit = {}): Promise<Response> => {
    // The listening stream (`GET`) and a session's end (`DELETE`): never sent.
    if (init.method?.toUpperCase() !== "POST") return new Response(null, { status: 405 });
    const body = String(init.body);
    const rpc = JSON.parse(body) as Rpc;
    const method = rpc.method ?? "";
    // Sent when MiPi gives up on an answer that already came in full: nothing is running to cancel.
    if (method === "notifications/cancelled") return new Response(null, { status: 202 });
    const played = this.#playBack(rpc, method);
    if (played !== undefined) return played;

    const own = method === this.#target;
    const headers: Record<string, string> = { ...this.#extra };
    // The client's own headers win over a plug's static ones, whatever their case.
    for (const [name, value] of new Headers(init.headers)) {
      for (const given of Object.keys(headers)) {
        if (given.toLowerCase() === name) delete headers[given];
      }
      headers[name] = value;
    }
    const reply = await this.#post(
      body,
      headers,
      own ? this.#maxRawBytes : undefined,
      own ? this.#watch : undefined,
    );
    this.last = { method, reply };
    if (reply.kind !== "response") throw new WireStopped();
    // The Vault hands a change's redirect back as it is. Whatever its body says, it isn't this request's answer.
    if (reply.status >= 300 && reply.status < 400) throw new WireStopped();
    if (reply.cut && own && this.#maxRawBytes !== undefined) throw new WireStopped();
    if (rpc.id === undefined || reply.status >= 400) {
      return readResponse(reply.body, reply.status, reply.headers);
    }
    const contentType = reply.headers.find(([name]) => name.toLowerCase() === "content-type")?.[1];
    const found = findAnswer(reply.body, contentType, rpc.id);
    this.last = { method, reply, found };
    if (found.kind !== "message") {
      // No answer to the version probe: an older server, which the client then greets the older way.
      if (method === "server/discover" && found.kind === "none" && !reply.cut)
        return new Response(null, { status: 404 });
      throw new WireStopped();
    }
    const sessionId = reply.headers.find(([name]) => name.toLowerCase() === "mcp-session-id")?.[1];
    return parsedResponse(
      method === "initialize" ? greeted(found.message) : found.message,
      sessionId === undefined ? {} : { "mcp-session-id": sessionId },
    );
  };

  /** The kept handshake's answer to a new client's, or undefined when the message must go out. */
  #playBack(rpc: Rpc, method: string): Response | undefined {
    if (this.#kept?.kind !== "session") return undefined;
    if (method === "notifications/initialized") return new Response(null, { status: 202 });
    if (method !== "initialize") return undefined;
    const { sessionId, result } = this.#kept;
    return Response.json(
      { jsonrpc: "2.0", id: rpc.id, result },
      sessionId === undefined ? {} : { headers: { "mcp-session-id": sessionId } },
    );
  }
}

/** How a client finds the protocol: asks for the newest and falls back, only the newest, or only the older handshake. */
type Mode = "auto" | "legacy" | { readonly pin: string };

/** Runs `use` with a client of its own, closed when it ends. */
async function withClient<T>(
  url: string,
  wire: Wire,
  use: (client: Client, transport: StreamableHTTPClientTransport) => Promise<T>,
  mode: Mode,
): Promise<T> {
  const client = new Client(
    { name: "MiPi", version: MIPI_VERSION },
    {
      capabilities: {},
      supportedProtocolVersions: [...PROTOCOL_VERSIONS],
      versionNegotiation: { mode },
    },
  );
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    fetch: wire.fetch,
    onInsufficientScope: "throw",
  });
  try {
    return await use(client, transport);
  } finally {
    await client.close().catch(() => undefined);
    await transport.close().catch(() => undefined);
  }
}

/** What a failed request came to, from the wire's record alone: the client's own errors say nothing of the server. */
function failure(wire: Wire): McpOutcome {
  const last = wire.last;
  if (last === undefined) return { kind: "failed", reason: "the request couldn't be made" };
  const { method, reply, found } = last;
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
  if (reply.status >= 400) {
    return statusFailure(reply, method === "initialize" || method === "server/discover");
  }
  if (reply.status >= 300) return { kind: "refused", reason: REDIRECTED, mayHaveRun: true };
  // Only an error the server itself sent: a client's own would read as a tool that never ran.
  const said = found?.kind === "message" ? found.message["error"] : undefined;
  if (isRecord(said)) {
    const { code, message } = said;
    return {
      kind: "error",
      code: typeof code === "number" ? code : 0,
      message: typeof message === "string" ? clipped(message, 500) : "error",
    };
  }
  if (found?.kind === "legacy") {
    return {
      kind: "refused",
      reason: "the server uses the older HTTP+SSE transport, which MiPi doesn't support",
      mayHaveRun: true,
    };
  }
  if (found?.kind === "message" && method === "initialize") {
    const version = (found.message["result"] as { protocolVersion?: unknown } | undefined)
      ?.protocolVersion;
    const known = PROTOCOL_VERSIONS.some((one) => one === version);
    return {
      kind: "refused",
      reason: known
        ? "the server's handshake isn't one MiPi can use"
        : `the server speaks MCP ${typeof version === "string" ? clipped(version, 40) : "of an unknown version"}; MiPi speaks ${PROTOCOL_VERSIONS.join(", ")}`,
    };
  }
  return {
    kind: "failed",
    reason: reply.cut
      ? "the server's answer was too large"
      : "the server sent no answer MiPi could read",
    mayHaveRun: true,
  };
}

type Opened = McpOutcome | { readonly kind: "open"; readonly kept: Kept };

async function shakeHands(url: string, wire: Wire, mode: Mode = "auto"): Promise<Opened> {
  try {
    return await withClient(
      url,
      wire,
      async (client, transport) => {
        await client.connect(transport, { timeout: REQUEST_TIMEOUT_MS });
        const protocolVersion = client.getNegotiatedProtocolVersion() ?? "";
        const discover = client.getDiscoverResult();
        const kept: Kept =
          discover === undefined
            ? {
                kind: "session",
                protocolVersion,
                sessionId: transport.sessionId,
                result: {
                  protocolVersion,
                  capabilities: client.getServerCapabilities() ?? {},
                  serverInfo: client.getServerVersion(),
                },
              }
            : { kind: "discovered", protocolVersion, discover };
        return { kind: "open", kept } as const;
      },
      mode,
    );
  } catch {
    return failure(wire);
  }
}

/** Only the newest protocol, for a server that turned `initialize` away: `auto` could send that a second time. */
const askNewest = (url: string, wire: Wire): Promise<Opened> =>
  shakeHands(url, wire, { pin: PROTOCOL_VERSIONS[0] });

/** Whether a server that turned `initialize` away speaks the newest protocol, asked unsigned. Keeps nothing. */
export const speaksNewest = async (url: string, post: McpPost): Promise<boolean> =>
  (await askNewest(url, new Wire(post, {}))).kind === "open";

/** Statuses that say nothing of the protocol: the sign-in, or a server that is busy. */
const NOT_THE_PROTOCOL: ReadonlySet<number> = new Set([401, 403, 408, 429]);

/**
 * Whether the server itself turned `initialize` away, as one that has moved on to a newer protocol does. Not when the Vault
 * asked or refused, nothing came back, the sign-in failed, it redirected, or it had trouble.
 */
function turnedInitializeAway({ last }: Wire): boolean {
  if (last?.method !== "initialize" || last.reply.kind !== "response") return false;
  const { status } = last.reply;
  if (status >= 400) return status < 500 && !NOT_THE_PROTOCOL.has(status);
  // It answered, with an error or a handshake the client can't use.
  return last.found?.kind === "message";
}

/** Whether it was refused before it was sent, as the Vault does, or the server refused the sign-in it came with. */
const signInRefused = ({ last }: Wire): boolean =>
  (last?.reply.kind === "refused" && last.reply.sent !== true) ||
  (last?.reply.kind === "response" && (last.reply.status === 401 || last.reply.status === 403));

/** Whether a version has an `initialize`. Versions are dates, so an older one sorts first. */
const isOlder = (version: string | undefined): boolean =>
  version !== undefined && version !== "" && version <= INITIALIZE_VERSION;

/** A new handshake: the older one first with a server that spoke it last (`spoke`), else the newest first. */
async function greet(
  url: string,
  post: McpPost,
  extra: Readonly<Record<string, string>>,
  spoke: string | undefined,
): Promise<Opened> {
  const wire = new Wire(post, extra);
  if (!isOlder(spoke)) return shakeHands(url, wire);
  const older = await shakeHands(url, wire, "legacy");
  if (older.kind === "open" || !turnedInitializeAway(wire)) return older;
  const probe = new Wire(post, extra);
  const newest = await askNewest(url, probe);
  // The Vault's ask is the owner's to answer, and a refused sign-in is what to fix. Otherwise it speaks neither, and
  // what it said to `initialize` tells more.
  return newest.kind === "open" || newest.kind === "ask" || signInRefused(probe) ? newest : older;
}

/**
 * A plug's handshake: the kept one, the one another call is making now, or a new one. One that another call started is
 * shared only when it succeeds: it went out with that call's sign-in and approval, so a refusal or an ask is that call's
 * answer, and this one shakes hands on its own instead.
 */
async function open(
  key: string,
  url: string,
  post: McpPost,
  extra: Readonly<Record<string, string>>,
  spoke: string | undefined,
): Promise<Opened> {
  // Twice: when the first one fails, the calls that waited for it share the next one too, instead of racing their own.
  for (let wait = 0; wait < 2; wait++) {
    const kept = sessions.get(key);
    if (kept !== undefined) return { kind: "open", kept };
    const inFlight = opening.get(key);
    if (inFlight === undefined) break;
    const shared = await inFlight;
    if (shared.kind === "open") return shared;
  }
  const mine = greet(url, post, extra, spoke);
  opening.set(key, mine);
  try {
    const opened = await mine;
    // Not when the plug was forgotten meanwhile: its address or sign-in changed.
    if (opened.kind === "open" && opening.get(key) === mine) sessions.set(key, opened.kept);
    return opened;
  } finally {
    if (opening.get(key) === mine) opening.delete(key);
  }
}

/** How a handshake failed, as the outcome of the request it was for: that one never went out. */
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

/** Any result, as the server sent it: MiPi checks tools and results itself, one at a time. */
const ANY_RESULT: StandardSchemaV1<unknown, unknown> = {
  "~standard": { version: 1, vendor: "mipi", validate: (value) => ({ value }) },
};

/**
 * One MCP request to a plug: shakes hands when there is no kept handshake, and once more when the server forgot its
 * session. `watch` hears of the request itself, never of a handshake. `spoke` is the protocol version the plug spoke last,
 * when that is known: only a hint for how to open.
 */
export async function mcpRequest(
  key: string,
  url: string,
  post: McpPost,
  method: "tools/list" | "tools/call",
  params: Record<string, unknown> | undefined,
  extra: Readonly<Record<string, string>> = {},
  maxRawBytes?: number,
  watch?: SendWatch,
  spoke?: string,
): Promise<McpOutcome> {
  let last = spoke;
  for (let attempt = 0; attempt < 2; attempt++) {
    const opened = await open(key, url, post, extra, last);
    if (opened.kind !== "open") return notSent(opened);
    const { kept } = opened;
    const wire = new Wire(post, extra, {
      kept,
      target: method,
      maxRawBytes: method === "tools/call" ? maxRawBytes : undefined,
      watch,
    });
    try {
      const result = await withClient(
        url,
        wire,
        async (client, transport) => {
          await client.connect(
            transport,
            kept.kind === "discovered"
              ? { prior: { kind: "modern", discover: kept.discover } }
              : { prior: { kind: "legacy" } },
          );
          return client.request(
            { method, ...(params === undefined ? {} : { params }) },
            ANY_RESULT,
            {
              timeout: REQUEST_TIMEOUT_MS,
            },
          );
        },
        "legacy",
      );
      return { kind: "result", result, protocolVersion: kept.protocolVersion };
    } catch (error) {
      const reply = wire.last?.reply;
      // A session the server forgot: start again, once.
      if (
        kept.kind === "session" &&
        kept.sessionId !== undefined &&
        reply?.kind === "response" &&
        reply.status === 404
      ) {
        await watch?.turnedAway();
        // Only this one: a call beside it may have opened a new session already.
        if (sessions.get(key) === kept) sessions.delete(key);
        last = kept.protocolVersion;
        continue;
      }
      const found = wire.last?.found;
      // On 2026-07-28 the client refuses a whole result for one part it finds malformed. MiPi checks tools and results
      // itself, one at a time, so it takes the result as it came, as with an older server.
      if (
        error instanceof SdkError &&
        error.code === SdkErrorCode.InvalidResult &&
        found?.kind === "message" &&
        isRecord(found.message["result"]) &&
        found.message["result"]["resultType"] === "complete"
      ) {
        return {
          kind: "result",
          result: found.message["result"],
          protocolVersion: kept.protocolVersion,
        };
      }
      // What the server can do may have changed: ask again next time. (A 2025 server says so with its 404.) Not when the
      // Vault asked first, nor on the server's own error to a call: neither says anything about that.
      const answered = found?.kind === "message" && isRecord(found.message["error"]);
      if (
        kept.kind === "discovered" &&
        reply?.kind !== "ask" &&
        !answered &&
        sessions.get(key) === kept
      ) {
        sessions.delete(key);
      }
      return failure(wire);
    }
  }
  return { kind: "failed", reason: "the server kept forgetting MiPi's session" };
}

/** Every tool a server lists, across its pages (at most `MAX_LIST_PAGES`). */
export async function listTools(
  key: string,
  url: string,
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
      url,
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
