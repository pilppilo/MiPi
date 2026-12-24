/**
 * The gateways connector (MIPI-153): how an extension serves a protocol of its own outside `/api`, before the owner's
 * sign-in, and keeps WebSockets on the agent, without core or the Worker naming it. An extension declares `gateways`
 * (`MipiExtension.gateways`): a top-level path prefix, an edge check the Worker runs before it wakes the agent, and a
 * runtime the agent opens with the harness.
 *
 * - **Edge.** The Worker sends every request under an installed gateway's prefix to its `edge` before anything else
 *   (the first segment compared case-insensitively, so `/V1/…` is the gateway's to refuse too). The edge matches paths
 *   exactly and checks the request's own credentials; it answers, or forwards the request to the agent.
 * - **Agent.** The agent sends a forwarded request to the gateway's runtime (`fetch`), but only while the agent is
 *   open and the extension active. The runtime checks the credentials again: the edge is not trusted to have done it.
 * - **Sockets.** A runtime accepts its WebSockets through `GatewayContext.accept`, which tags them `gw:<owner>` first.
 *   The agent hands each socket event to the runtime that owns the socket, so a gateway's frames never reach the web
 *   door's parser, and the web door's sockets carry `WEB_SOCKET_TAG` and nothing else.
 * - **Private tables.** A gateway's raw SQL tables are named `app_private_*` and are never exported or restored
 *   (`maintenance.ts`): pairing codes, hashed tokens, grants.
 * - **Auto-response.** At most one gateway may declare a static ping and pong that the runtime answers without waking
 *   the agent (`setWebSocketAutoResponse`), so an idle connection costs no wake-ups. `GatewayContext.autoResponseAt`
 *   says when it last did, per socket, so a gateway can show that it works.
 * - **Admin.** The deploy service token's admin API reaches a runtime's `admin` at `/api/admin/gateways/<owner>/…`, for
 *   headless setup such as pairing.
 *
 * Core code: it names no door and no extension.
 */
import type { Harness } from "./pi/durable.ts";
import type { ReadEnv } from "./pi/models.ts";
import type { DiagSink } from "./diag.ts";

/** The tag every web door socket carries: the only sockets `#connections()` returns. */
export const WEB_SOCKET_TAG = "web";
/** The first tag of a gateway's socket: `gw:<owner>`. */
const OWNER_TAG_PREFIX = "gw:";
/** Prefix of a gateway's raw SQL tables, which are never exported or restored. */
export const PRIVATE_TABLE_PREFIX = "app_private_";
/** A gateway's prefix: one lowercase path segment. */
const PREFIX_PATTERN = /^\/[a-z][a-z0-9-]*$/;
const TABLE_PATTERN = /^app_private_[a-z0-9_]+$/;
/** A socket's own tag: printable ASCII. Cloudflare allows 10 tags of 256 characters; the owner's tag takes one. */
const TAG_PATTERN = /^[\x21-\x7e]{1,200}$/;
const MAX_OWN_TAGS = 9;
/** Cloudflare's limit on each side of the auto-response pair. */
const MAX_AUTO_RESPONSE_CHARS = 2048;
/** Paths a gateway may not take: core's API and the root. */
const RESERVED_PREFIXES = new Set(["/api"]);

/** What the edge decided: answer the request itself, or forward it to the agent. */
export type EdgeVerdict =
  | { readonly kind: "answer"; readonly response: Response }
  | { readonly kind: "forward"; readonly request?: Request };

/** A value Durable Object SQL stores. */
export type GatewaySqlValue = string | number | null | ArrayBuffer;

/**
 * The agent's SQLite as a gateway uses it: Durable Object SQL (`SqlStorage`), described here so that scripts, which
 * type-check core without Workers' types, can read this file.
 */
export interface GatewaySql {
  exec<T extends Record<string, GatewaySqlValue>>(
    query: string,
    ...bindings: GatewaySqlValue[]
  ): { toArray(): T[]; readonly rowsWritten: number };
}

/** What a gateway's runtime gets from the agent when it opens. */
export interface GatewayContext {
  /** The agent's SQLite: only the gateway's own tables, `PRIVATE_TABLE_PREFIX` for anything secret. */
  readonly sql: GatewaySql;
  readonly readEnv: ReadEnv;
  /** The agent's diagnostic log, tagged `source: "ext:<name>"`. */
  readonly diag: DiagSink;
  readonly harness: Harness;
  /** Accepts a server socket as this gateway's (hibernatable), with its own tags after the owner's. */
  accept(socket: WebSocket, tags: readonly string[]): void;
  /** This gateway's open sockets that carry `tag`, or all of them. */
  sockets(tag?: string): WebSocket[];
  /** A socket's own tags, without the owner's. */
  tags(socket: WebSocket): readonly string[];
  /** When the runtime last answered this socket with the auto-response (epoch ms), or undefined if it never has. */
  autoResponseAt(socket: WebSocket): number | undefined;
}

/** A request on the admin API, below `/api/admin/gateways/<owner>`. */
export interface GatewayAdminRequest {
  readonly method: string;
  /** The path below the owner, `""` or starting with `/`. */
  readonly subpath: string;
  /** The URL's query as it was sent, `""` or starting with `?`: the gateway checks it. */
  readonly query?: string;
  /** The parsed JSON body of a mutation; undefined for `GET`. */
  readonly body: unknown;
  /** The origin the admin call came to: the address a paired machine should use. */
  readonly origin: string;
}

export interface GatewayAdminReply {
  readonly status: number;
  readonly body: unknown;
}

/** A gateway as it runs while the agent is open. */
export interface GatewayRuntime {
  /** A request the edge forwarded: plain HTTP or a WebSocket upgrade. */
  fetch(request: Request): Promise<Response>;
  /** A message on one of this gateway's sockets. */
  message(socket: WebSocket, message: string | ArrayBuffer): Promise<void>;
  /** One of this gateway's sockets closed or failed (code 1006 for a failure). */
  closed(socket: WebSocket, code: number, reason: string): Promise<void>;
  admin(request: GatewayAdminRequest): Promise<GatewayAdminReply>;
  /** The agent is closing: end calls in flight and close its sockets. */
  close(): void;
}

export interface GatewayRegistration {
  /** One lowercase path segment, such as `/v1`, outside `/api`. */
  readonly prefix: string;
  /** Its raw SQL tables that must never be exported or restored, each named `app_private_…`. */
  readonly privateTables?: readonly string[];
  /** A static text ping the runtime answers with `response` without waking the agent. At most one gateway. */
  readonly autoResponse?: { readonly request: string; readonly response: string };
  /** Runs in the Worker before any sign-in: exact path matching and the request's own credentials. */
  edge(request: Request, readEnv: ReadEnv): Promise<EdgeVerdict>;
  /** Made each time the agent opens. */
  open(context: GatewayContext): GatewayRuntime;
}

/** An extension's gateway, as the extension registered it: `owner` is the extension's name. */
export interface OwnedGateway {
  readonly owner: string;
  readonly registration: GatewayRegistration;
}

/** The gateways as the agent runs them. */
export interface Gateways {
  /** The active ones' prefixes, by extension, for the admin status. */
  readonly mounted: readonly { readonly owner: string; readonly prefix: string }[];
  /** The active gateway whose prefix `path` is under, case-sensitively as the Worker forwarded it. */
  ownerOf(path: string): string | undefined;
  /** Whether `path` is under any installed gateway's prefix, an inactive one's too. */
  claims(path: string): boolean;
  /** Whether `owner` is an active gateway. */
  isActive(owner: string): boolean;
  /** The active gateways' auto-response, if one declares it. */
  readonly autoResponse: { readonly request: string; readonly response: string } | undefined;
  /** Opens every active gateway's runtime. */
  open(make: (owner: string) => GatewayContext): ReadonlyMap<string, GatewayRuntime>;
}

/** Whether `path` is `prefix` itself or below it. */
const under = (path: string, prefix: string): boolean =>
  path === prefix || path.startsWith(prefix + "/");

/** `path` with its first segment lowercased: `/V1/servers` is `/v1/servers`'s to answer. */
const foldFirstSegment = (path: string): string => {
  const end = path.indexOf("/", 1);
  return end === -1 ? path.toLowerCase() : path.slice(0, end).toLowerCase() + path.slice(end);
};

/** Checks every installed gateway, a replaced one's too, so a clash refuses to compose now. */
function check(installed: readonly OwnedGateway[]): void {
  const prefixes = new Map<string, string>();
  let autoResponder: string | undefined;
  for (const { owner, registration } of installed) {
    const { prefix, privateTables = [], autoResponse } = registration;
    const refuse = (problem: string): never => {
      throw new Error(`Extension "${owner}" ${problem}`);
    };
    if (!PREFIX_PATTERN.test(prefix) || RESERVED_PREFIXES.has(prefix)) {
      refuse(
        `declares an invalid gateway prefix "${prefix}": use one lowercase segment outside /api`,
      );
    }
    const other = prefixes.get(prefix);
    if (other !== undefined) refuse(`declares gateway prefix "${prefix}", which "${other}" has`);
    prefixes.set(prefix, owner);
    for (const table of privateTables) {
      if (!TABLE_PATTERN.test(table)) {
        refuse(
          `declares private table "${table}": its name must start with ${PRIVATE_TABLE_PREFIX}`,
        );
      }
    }
    if (autoResponse !== undefined) {
      if (autoResponder !== undefined) {
        refuse(`declares a WebSocket auto-response, which "${autoResponder}" already has`);
      }
      autoResponder = owner;
      for (const text of [autoResponse.request, autoResponse.response]) {
        if (text.length === 0 || text.length > MAX_AUTO_RESPONSE_CHARS) {
          refuse(`declares an auto-response of ${text.length} characters (1 to 2048)`);
        }
      }
    }
  }
}

/**
 * For the Worker: the edge of the installed gateway whose prefix a path is under (first segment case-insensitive).
 * A replaced extension's edge still runs: the agent then refuses what it forwards, as it does for a route.
 */
export function edgeGateways(
  installed: readonly OwnedGateway[],
): (path: string) => GatewayRegistration["edge"] | undefined {
  check(installed);
  return (path) => {
    const folded = foldFirstSegment(path);
    return installed.find(({ registration }) => under(folded, registration.prefix))?.registration
      .edge;
  };
}

/** Checks every installed gateway and mounts the active ones'. */
export function createGateways(
  installed: readonly OwnedGateway[],
  active: ReadonlySet<string>,
): Gateways {
  check(installed);
  const mounted = installed.filter(({ owner }) => active.has(owner));
  return {
    mounted: mounted.map(({ owner, registration }) => ({ owner, prefix: registration.prefix })),
    ownerOf: (path) => mounted.find(({ registration }) => under(path, registration.prefix))?.owner,
    claims: (path) => installed.some(({ registration }) => under(path, registration.prefix)),
    isActive: (owner) => mounted.some((gateway) => gateway.owner === owner),
    autoResponse: mounted.find(({ registration }) => registration.autoResponse !== undefined)
      ?.registration.autoResponse,
    open: (make) =>
      new Map(mounted.map(({ owner, registration }) => [owner, registration.open(make(owner))])),
  };
}

/** The tags a gateway's socket is accepted with: its owner's first, then its own (checked). */
export function gatewaySocketTags(owner: string, tags: readonly string[]): string[] {
  if (tags.length > MAX_OWN_TAGS || !tags.every((tag) => TAG_PATTERN.test(tag))) {
    throw new Error(`Gateway "${owner}" tags a socket with invalid tags`);
  }
  return [OWNER_TAG_PREFIX + owner, ...tags];
}

/** Who a socket belongs to, from its tags: the web door, a gateway, or nobody this build knows (an old socket). */
export type SocketOwner =
  | { readonly kind: "web" }
  | { readonly kind: "gateway"; readonly owner: string; readonly tags: readonly string[] }
  | { readonly kind: "unknown" };

export function socketOwner(tags: readonly string[]): SocketOwner {
  const [first, ...rest] = tags;
  if (first === WEB_SOCKET_TAG) return { kind: "web" };
  if (first?.startsWith(OWNER_TAG_PREFIX) === true) {
    return { kind: "gateway", owner: first.slice(OWNER_TAG_PREFIX.length), tags: rest };
  }
  return { kind: "unknown" };
}

/** The owner tag of a gateway's sockets, for `getWebSockets`. */
export const gatewayOwnerTag = (owner: string): string => OWNER_TAG_PREFIX + owner;
