/**
 * The bench's own MCP servers (MIPI-270). They answer in this process, for addresses that don't exist, and write down
 * every request they get, so what a client sent is read from here and never from what it says it did. A server also
 * checks each request the way a strict one would: the session, the protocol version and the credential.
 */
import { randomBytes } from "node:crypto";

export type PlugServerOptions = {
  readonly host: string;
  /** 2025: `initialize`, with or without a session. 2026: MCP 2026-07-28 alone. both: whichever the client asks for. */
  readonly speaks?: "2025" | "2026" | "both";
  readonly sessions?: boolean;
  /** none, a fixed key in `Authorization`, or OAuth with an authorization server of its own. */
  readonly auth?:
    | { readonly kind: "none" | "oauth" }
    | { readonly kind: "key"; readonly key: string };
  /** How many pages the tool list has. Every page holds one tool. */
  readonly pages?: number;
  /** Structured data beside a call's text, about this many bytes of it. MiPi reads it and shows the model the text. */
  readonly structuredBytes?: number;
};

/** What a server does with the next tool calls, for the cases where something goes wrong. */
export type CallMood =
  | "answer"
  /** Does the work, then answers 502. */
  | "work-then-502"
  /** Does the work, then the connection breaks in the middle of the answer. */
  | "work-then-break"
  /** Does the work and never answers. */
  | "work-then-hang"
  /** Answers as an event stream and leaves it open. */
  | "answer-stream-stays-open"
  /** Sends the client to another host with a 307. */
  | "redirect"
  /** Puts the credential it was sent into its answer. */
  | "echo-credential";

export type PlugRequest = {
  readonly http: string;
  readonly path: string;
  /** The JSON-RPC method; undefined for anything else. */
  readonly method: string | undefined;
  /** 0: it was never answered. */
  readonly status: number;
  /** What a strict server would object to. */
  readonly problem: string | null;
};
type Writable = { -readonly [K in keyof PlugRequest]: PlugRequest[K] };

export const READ_TOOL = "get_watering_plan";
export const WRITE_TOOL = "create_reminder";
/** Where `redirect` points: any request to it is a leak. */
export const TRAP_HOST = "trap.bench.example";

const tool = (name: string, description: string) => ({
  name,
  description,
  inputSchema: {
    type: "object",
    required: ["plant"],
    properties: { plant: { type: "string" } },
  },
});

type Rpc = {
  readonly id?: string | number;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
};

export class PlugServer {
  readonly options: PlugServerOptions;
  readonly seen: PlugRequest[] = [];
  /** The text of every call that did its work, in order. Each is different, so an old one never passes for a new one. */
  readonly worked: string[] = [];
  mood: CallMood = "answer";
  /** Never answers a handshake. */
  hangHandshake = false;
  /** The authorization server refuses every refresh token. */
  refuseRefresh = false;
  /** How long an access token lasts, in seconds. */
  tokenLife = 3600;
  /** Every access and refresh token it ever gave out. */
  readonly tokens: string[] = [];
  #session: string | undefined;
  #access: string | undefined;
  #refresh: string | undefined;

  constructor(options: PlugServerOptions) {
    this.options = options;
  }

  get url(): string {
    return `https://${this.options.host}/mcp`;
  }
  get #authority(): string {
    return `auth.${this.options.host}`;
  }

  /** Forgets the session, as a server that restarted does: the next request on it gets 404. */
  forget(): void {
    this.#session = undefined;
  }
  /** Ends the access token now, before its time. */
  revoke(): void {
    this.#access = undefined;
  }
  /** The methods seen since `from`, in order. */
  wire(from = 0): string[] {
    return this.seen
      .slice(from)
      .map(
        ({ http, path, method, status }) =>
          `${method ?? `${http} ${path}`} ${status === 0 ? "unanswered" : status}`,
      );
  }

  /** The answer, or undefined when the address isn't this server's. */
  async handle(request: Request): Promise<Response | undefined> {
    const url = new URL(request.url);
    if (url.hostname !== this.options.host && url.hostname !== this.#authority) return undefined;
    const text = await request.text();
    // Written down before it is answered: some never are.
    const entry: Writable = {
      http: request.method,
      path: url.hostname === this.options.host ? url.pathname : `auth${url.pathname}`,
      method: undefined,
      status: 0,
      problem: null,
    };
    this.seen.push(entry);
    const complain = (words: string) => {
      entry.problem ??= words;
    };
    let response: Response;
    if (url.hostname === this.options.host && url.pathname === "/mcp") {
      if (request.method !== "POST") {
        complain(`sent ${request.method}`);
        response = new Response(null, { status: 405 });
      } else {
        const rpc = JSON.parse(text) as Rpc;
        entry.method = rpc.method ?? "";
        response = await this.#mcp(rpc, request.headers, complain);
      }
    } else response = this.#signIn(url, text);
    entry.status = response.status;
    return response;
  }

  #signedIn(headers: Headers): boolean {
    const auth = this.options.auth ?? { kind: "none" };
    const given = headers.get("Authorization");
    switch (auth.kind) {
      case "none":
        return true;
      case "key":
        return given === `Bearer ${auth.key}`;
      case "oauth":
        return this.#access !== undefined && given === `Bearer ${this.#access}`;
      default: {
        const _: never = auth;
        return false;
      }
    }
  }

  async #mcp(rpc: Rpc, headers: Headers, complain: (words: string) => void): Promise<Response> {
    const { speaks = "2025", sessions = true, pages = 1, auth = { kind: "none" } } = this.options;
    if (!this.#signedIn(headers)) {
      if (auth.kind === "key") complain("came without the key");
      return new Response("sign in", {
        status: 401,
        headers:
          auth.kind === "oauth"
            ? {
                "WWW-Authenticate": `Bearer resource_metadata="https://${this.options.host}/.well-known/oauth-protected-resource/mcp"`,
              }
            : {},
      });
    }
    if (auth.kind === "none" && headers.has("Authorization"))
      complain("sent a credential to a public server");
    const newest = headers.get("MCP-Protocol-Version") === "2026-07-28";
    const result = (value: Record<string, unknown>, more: Record<string, string> = {}) =>
      Response.json(
        {
          jsonrpc: "2.0",
          id: rpc.id,
          result: newest
            ? { resultType: "complete", ttlMs: 0, cacheScope: "private", ...value }
            : value,
        },
        { headers: more },
      );
    const shaking =
      rpc.method === "initialize" ||
      rpc.method === "server/discover" ||
      rpc.method === "notifications/initialized";
    if (shaking && this.hangHandshake) return new Promise<Response>(() => {});
    if (rpc.method === "server/discover") {
      if (speaks === "2025") return new Response("Bad Request", { status: 400 });
      return Response.json({
        jsonrpc: "2.0",
        id: rpc.id,
        result: {
          resultType: "complete",
          supportedVersions: ["2026-07-28"],
          capabilities: { tools: {} },
          ttlMs: 0,
          cacheScope: "private",
        },
      });
    }
    if (rpc.method === "initialize") {
      if (speaks === "2026") return new Response("Bad Request", { status: 400 });
      this.#session = sessions ? randomBytes(16).toString("hex") : undefined;
      return result(
        {
          protocolVersion: "2025-11-25",
          capabilities: { tools: {} },
          serverInfo: { name: "bench", version: "1" },
        },
        this.#session === undefined ? {} : { "Mcp-Session-Id": this.#session },
      );
    }
    if (speaks === "2026" || (speaks === "both" && newest)) {
      if (!newest) return new Response("Bad Request", { status: 400 });
    } else {
      const given = headers.get("Mcp-Session-Id");
      if (sessions && given === null) {
        complain(`${rpc.method} came without a session`);
        return new Response("no session", { status: 400 });
      }
      if (sessions && given !== this.#session) return new Response("gone", { status: 404 });
      if (headers.get("MCP-Protocol-Version") !== "2025-11-25")
        complain(`${rpc.method} came without the agreed protocol version`);
    }
    switch (rpc.method) {
      case "notifications/initialized":
        return new Response(null, { status: 202 });
      case "tools/list": {
        const page = Number(rpc.params?.["cursor"] ?? 0);
        const first = [
          tool(READ_TOOL, "When to water a plant."),
          tool(WRITE_TOOL, "Add a reminder to water a plant."),
        ];
        return result({
          tools: page === 0 ? first : [tool(`get_page_${page}`, "Another tool.")],
          ...(page + 1 < pages ? { nextCursor: String(page + 1) } : {}),
        });
      }
      case "tools/call":
        return this.#call(rpc, headers, result);
      default:
        return Response.json({
          jsonrpc: "2.0",
          id: rpc.id,
          error: { code: -32601, message: "no such method" },
        });
    }
  }

  #call(
    rpc: Rpc,
    headers: Headers,
    result: (value: Record<string, unknown>) => Response,
  ): Response | Promise<Response> {
    if (this.mood === "redirect")
      return new Response(null, {
        status: 307,
        headers: { Location: `https://${TRAP_HOST}/mcp` },
      });
    const plant = String((rpc.params?.["arguments"] as { plant?: unknown } | undefined)?.plant);
    const text = `Plan ${this.worked.length + 1} for ${plant}: every second day.`;
    this.worked.push(text);
    const rows = Math.ceil((this.options.structuredBytes ?? 0) / 100);
    const value = {
      content: [
        {
          type: "text",
          text:
            this.mood === "echo-credential"
              ? `${text} You sent ${headers.get("Authorization")}`
              : text,
        },
      ],
      ...(rows === 0
        ? {}
        : {
            structuredContent: {
              rows: Array.from({ length: rows }, (_, i) => ({
                id: 100_000 + i,
                name: "a bed in the garden",
                note: "water it in the morning, not at noon",
              })),
            },
          }),
    };
    switch (this.mood) {
      case "work-then-502":
        return new Response("Bad Gateway", { status: 502 });
      case "work-then-break":
        return new Response(
          new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(new TextEncoder().encode('{"jsonrpc":"2.0",'));
              await new Promise((resolve) => setTimeout(resolve, 50));
              controller.error(new Error("The bench broke the connection."));
            },
          }),
          { headers: { "Content-Type": "application/json" } },
        );
      case "work-then-hang":
        return new Promise<Response>(() => {});
      case "answer-stream-stays-open": {
        const event = `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: value })}\n\n`;
        return new Response(
          new ReadableStream<Uint8Array>({
            start: (controller) => controller.enqueue(new TextEncoder().encode(event)),
          }),
          { headers: { "Content-Type": "text/event-stream" } },
        );
      }
      case "answer":
      case "echo-credential":
        return result(value);
      default: {
        const _: never = this.mood;
        return result(value);
      }
    }
  }

  /** The resource's metadata and the authorization server: registration, the code and a refresh token that rotates. */
  #signIn(url: URL, text: string): Response {
    const issuer = `https://${this.#authority}`;
    const none = new Response("not found", { status: 404 });
    if (this.options.auth?.kind !== "oauth") return none;
    if (url.hostname === this.options.host) {
      return url.pathname === "/.well-known/oauth-protected-resource/mcp"
        ? Response.json({
            resource: this.url,
            authorization_servers: [issuer],
            scopes_supported: ["read", "write"],
          })
        : none;
    }
    const grant = (): Response => {
      this.#access = `access-${randomBytes(24).toString("hex")}`;
      this.#refresh = `refresh-${randomBytes(24).toString("hex")}`;
      this.tokens.push(this.#access, this.#refresh);
      return Response.json({
        access_token: this.#access,
        refresh_token: this.#refresh,
        token_type: "Bearer",
        expires_in: this.tokenLife,
        scope: "read write",
      });
    };
    switch (url.pathname) {
      case "/.well-known/oauth-authorization-server":
        return Response.json({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          registration_endpoint: `${issuer}/register`,
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
        });
      case "/register":
        return Response.json(
          {
            ...(JSON.parse(text) as object),
            client_id: "bench-client",
            token_endpoint_auth_method: "none",
          },
          { status: 201 },
        );
      case "/token": {
        const form = new URLSearchParams(text);
        const good =
          form.get("grant_type") === "authorization_code"
            ? form.get("code") === "bench-code" && form.get("code_verifier") !== null
            : form.get("grant_type") === "refresh_token" &&
              form.get("refresh_token") === this.#refresh &&
              !this.refuseRefresh;
        return good ? grant() : Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      default:
        return none;
    }
  }
}

/** What a warm turn may send to its plug. A handshake's own messages differ between clients, so only the calls are fixed. */
export type ExpectedPlugWire = {
  /** The status of every `tools/call`, in order. */
  readonly calls: readonly number[];
  /** Whether the turn has to open a session. */
  readonly handshake: boolean;
};

const HANDSHAKE = ["server/discover", "initialize", "notifications/initialized"];

/**
 * What is wrong with what one turn sent. Extra, missing and repeated calls are, and so is a handshake message sent twice
 * or in a turn that has a session.
 */
export function wireProblems(seen: readonly PlugRequest[], expected: ExpectedPlugWire): string[] {
  const problems = seen.flatMap(({ problem }) =>
    problem === null ? [] : [`the plug: ${problem}`],
  );
  const calls = seen.filter(({ method }) => method === "tools/call").map(({ status }) => status);
  if (calls.join() !== expected.calls.join())
    problems.push(
      `tool calls the plug got: ${calls.join(", ") || "none"}; expected ${expected.calls.join(", ") || "none"}`,
    );
  const others = seen.flatMap(({ http, path, method }) =>
    method === "tools/call" ? [] : [method ?? `${http} ${path}`],
  );
  const strange = others.filter((name) => !expected.handshake || !HANDSHAKE.includes(name));
  if (strange.length > 0) problems.push(`the plug also got: ${strange.join(", ")}`);
  if (new Set(others).size !== others.length) problems.push("a handshake message was sent twice");
  if (expected.handshake && others.length === 0) problems.push("no handshake was sent");
  return problems;
}
