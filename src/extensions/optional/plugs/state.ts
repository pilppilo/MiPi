/**
 * What Plugs stores (MIPI-139): the owner's plugs (remote MCP servers) and the tools each one offered when last
 * refreshed. Both are Pi Durable documents, so they go with every export and restore. Credentials never live here: a
 * signed-in plug names a Vault secret by id, and its value stays in the Vault.
 *
 * Each plug's tools are a document of their own (`PlugTools`, keyed by plug id), so one server with large schemas
 * can't make every read of the plug list heavy.
 */
import { defineDoc, defineDocFamily } from "../../../agent/pi/durable.ts";
import { normalHost } from "../../../agent/settings.ts";
import { refusedUrl } from "../../../agent/outbound.ts";
import { ROOT_CONVERSATION_ID } from "../../../protocol.ts";

export const MAX_PLUGS = 32;
export const MAX_PLUG_NAME = 80;
export const MAX_PLUG_URL = 2048;
export const MAX_STATIC_HEADERS = 8;
export const MAX_BOTS_PER_PLUG = 64;
/** The most tools kept from one server, and how much of each is kept. */
export const MAX_TOOLS = 128;
export const MAX_TOOL_NAME = 128;
export const MAX_TOOL_DESCRIPTION = 2_000;
export const MAX_SCHEMA_CHARACTERS = 16 * 1024;
/** The most per-tool settings a plug keeps (one per tool it can have). */
export const MAX_TOOL_PERMISSIONS = 128;

export const PLUG_ID = /^plg_[0-9a-f]{16}$/;

/** The Vault item a plug signs in with, if any: its header secret, or its OAuth sign-in once connected. */
export const plugSecretId = (plug: Pick<PlugConfig, "auth">): string | undefined => {
  switch (plug.auth.kind) {
    case "none":
      return undefined;
    case "secret":
      return plug.auth.secretId;
    case "oauth":
      return plug.auth.secretId;
    default: {
      const _: never = plug.auth;
      return undefined;
    }
  }
};

/** The headers that aren't secret a plug sends with every request. */
export const staticHeadersOf = (plug: Pick<PlugConfig, "auth">): Record<string, string> =>
  plug.auth.kind === "secret" ? (plug.auth.staticHeaders ?? {}) : {};

/** The Vault OAuth sign-in a plug holds, if it holds one. */
export const oauthSecretOf = (plug: Pick<PlugConfig, "auth">): string | undefined =>
  plug.auth.kind === "oauth" ? plug.auth.secretId : undefined;
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/;
/** Headers a plug's static headers can't set: MiPi's own for the protocol, and those the Vault never takes. */
const RESERVED_HEADERS = new Set([
  "accept",
  "content-type",
  "mcp-protocol-version",
  "mcp-session-id",
  "authorization",
  "cookie",
  "host",
  "proxy-authorization",
  "connection",
  "content-length",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "keep-alive",
]);

export type { PlugAuth, PlugConfig, PlugPermission, ToolPermission } from "../../../lib/plugs.ts";
import type { PlugAuth, PlugConfig, PlugPermission, ToolPermission } from "../../../lib/plugs.ts";

/** One tool a server offered, as kept. Its text is the server's: shown to the model only fenced. */
export type CachedTool = {
  readonly name: string;
  readonly description: string;
  /** The tool's input JSON Schema, as JSON text (`MAX_SCHEMA_CHARACTERS`). */
  readonly inputSchema: string;
};

type PlugsState = {
  plugs: PlugConfig[];
};

export const PlugsDoc = defineDoc<PlugsState>({
  kind: "app.plugs",
  version: 1,
  scope: "session",
  initial: () => ({ plugs: [] }),
  // At most 32 small entries: every change can be a full base.
  checkpointWhen: () => true,
});

type PlugToolsState = {
  /** When the owner last refreshed it; absent until the first refresh. */
  fetchedAt?: number;
  /**
   * What its server spoke at the last refresh, or a newer version a call found: a hint for the next handshake. A new
   * address or sign-in forgets it.
   */
  protocolVersion?: string;
  tools: CachedTool[];
};

export const PlugTools = defineDocFamily<PlugToolsState, null>({
  family: true,
  kind: "app.plug-tools",
  version: 1,
  scope: "session",
  initial: () => ({ tools: [] }),
  checkpointWhen: () => true,
});

/** A plain copy of what a commit read, safe to use after it settles (a document's values are live inside it only). */
export const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

export const newPlugId = (): string =>
  `plg_${[...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, "0")).join("")}`;

/** A plug's host, normalized: what the egress lock records and the cards name. */
export const plugHost = (plug: Pick<PlugConfig, "url">): string =>
  normalHost(new URL(plug.url).hostname);

export type Checked<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: string };

const fail = (reason: string): { readonly ok: false; readonly reason: string } => ({
  ok: false,
  reason,
});

/** A plug's name: one line, 1 to 80 characters. */
export function checkName(name: unknown): Checked<string> {
  if (typeof name !== "string") return fail("Give the plug a name");
  const trimmed = name.replace(/\s+/g, " ").trim();
  if (trimmed.length === 0 || [...trimmed].length > MAX_PLUG_NAME) {
    return fail(`A plug's name is 1 to ${MAX_PLUG_NAME} characters`);
  }
  return { ok: true, value: trimmed };
}

/** A plug's address: HTTPS, a public host name, not MiPi's own, no username or fragment. Normalized. */
export function checkUrl(url: unknown, ownHosts: readonly string[]): Checked<string> {
  if (typeof url !== "string" || url.length === 0 || url.length > MAX_PLUG_URL) {
    return fail("Give the server's HTTPS address");
  }
  const parsed = URL.parse(url.trim());
  if (parsed === null) return fail("That isn't an address");
  if (parsed.protocol !== "https:") return fail("A plug's address must start with https://");
  const refused = refusedUrl(parsed, ownHosts);
  if (refused !== undefined) return fail(`That address is refused: ${refused}`);
  parsed.hash = "";
  return { ok: true, value: parsed.toString() };
}

/** Headers that aren't secret: plain names, one line each, none MiPi or the Vault sets. */
export function checkStaticHeaders(headers: unknown): Checked<Record<string, string>> {
  if (headers === undefined) return { ok: true, value: {} };
  if (headers === null || typeof headers !== "object" || Array.isArray(headers)) {
    return fail("Headers must be names and values");
  }
  const entries = Object.entries(headers);
  if (entries.length > MAX_STATIC_HEADERS) return fail(`At most ${MAX_STATIC_HEADERS} headers`);
  const seen = new Set<string>();
  for (const [name, value] of entries) {
    if (!HEADER_NAME.test(name)) return fail(`"${name}" isn't a header name`);
    const lower = name.toLowerCase();
    if (RESERVED_HEADERS.has(lower)) return fail(`The ${name} header can't be set here`);
    if (seen.has(lower)) return fail(`The ${name} header is given twice`);
    seen.add(lower);
    if (typeof value !== "string" || value.length > 512 || /[\r\n\0]/.test(value)) {
      return fail(`The ${name} header's value must be one line of at most 512 characters`);
    }
  }
  return { ok: true, value: Object.fromEntries(entries) as Record<string, string> };
}

const SECRET_ID = /^sec_[0-9a-f]{24}$/;

export function checkAuth(auth: unknown): Checked<PlugAuth> {
  if (auth === null || typeof auth !== "object" || Array.isArray(auth)) {
    return fail("Choose how MiPi signs in to the plug");
  }
  const kind = (auth as { kind?: unknown }).kind;
  switch (kind) {
    case "none":
      return { ok: true, value: { kind: "none" } };
    case "secret": {
      const { secretId, staticHeaders } = auth as { secretId?: unknown; staticHeaders?: unknown };
      if (typeof secretId !== "string" || !SECRET_ID.test(secretId)) {
        return fail("Choose a Vault secret");
      }
      const headers = checkStaticHeaders(staticHeaders);
      if (!headers.ok) return headers;
      return {
        ok: true,
        value: {
          kind: "secret",
          secretId,
          ...(Object.keys(headers.value).length === 0 ? {} : { staticHeaders: headers.value }),
        },
      };
    }
    case "oauth": {
      const { secretId, manualClientId, ...rest } = auth as {
        secretId?: unknown;
        manualClientId?: unknown;
      };
      // Only the sign-in's return links a Vault item: a client never names one (One Vault).
      if (secretId !== undefined) return fail("An OAuth plug's sign-in is set by signing in");
      if (Object.keys(rest).some((key) => key !== "kind")) {
        return fail(
          "An OAuth plug takes only a client ID; a client secret is given when signing in",
        );
      }
      if (manualClientId === undefined || manualClientId === "") {
        return { ok: true, value: { kind: "oauth" } };
      }
      if (
        typeof manualClientId !== "string" ||
        // RFC 6749 §A.1: a client id is visible ASCII and spaces.
        !/^[\x20-\x7e]{1,512}$/.test(manualClientId) ||
        manualClientId.trim() !== manualClientId
      ) {
        return fail("A client ID is at most 512 printable characters");
      }
      return { ok: true, value: { kind: "oauth", manualClientId } };
    }
    default:
      return fail("A plug signs in with nothing, a Vault secret, or OAuth");
  }
}

export function checkBots(bots: unknown): Checked<number[]> {
  if (bots === undefined) return { ok: true, value: [ROOT_CONVERSATION_ID] };
  if (!Array.isArray(bots) || bots.length > MAX_BOTS_PER_PLUG) {
    return fail("Bots must be a list of bot ids");
  }
  if (!bots.every((bot): bot is number => Number.isSafeInteger(bot) && bot > 0)) {
    return fail("Bots must be a list of bot ids");
  }
  return { ok: true, value: [...new Set(bots)].sort((a, b) => a - b) };
}

export function checkPermission(permission: unknown): Checked<PlugPermission> {
  if (permission === undefined) return { ok: true, value: "ask" };
  return permission === "ask" || permission === "allow"
    ? { ok: true, value: permission }
    : fail("A plug's default is ask or allow");
}

/** Per-tool settings: tool names to allow, ask or block. */
export function checkToolPermissions(value: unknown): Checked<Record<string, ToolPermission>> {
  if (value === undefined) return { ok: true, value: {} };
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return fail("Tool permissions are tool names and allow, ask or block");
  }
  const entries = Object.entries(value);
  if (entries.length > MAX_TOOL_PERMISSIONS)
    return fail(`At most ${MAX_TOOL_PERMISSIONS} tool settings`);
  for (const [tool, permission] of entries) {
    if (tool.length === 0 || tool.length > MAX_TOOL_NAME)
      return fail("A tool setting names no tool");
    if (permission !== "allow" && permission !== "ask" && permission !== "block") {
      return fail(`${tool}'s setting is allow, ask or block`);
    }
  }
  return { ok: true, value: Object.fromEntries(entries) as Record<string, ToolPermission> };
}

/** Names a tool may not have, since a tool's name is a key in its plug's `toolPermissions`. */
const RESERVED_TOOL_NAMES: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

/** A server's tool, cut to what is kept; undefined when it has no usable name or schema. */
export function keptTool(tool: unknown): CachedTool | undefined {
  if (tool === null || typeof tool !== "object") return undefined;
  const { name, description, inputSchema } = tool as Record<string, unknown>;
  if (typeof name !== "string" || name.length === 0 || name.length > MAX_TOOL_NAME)
    return undefined;
  // Colons too: many servers namespace their tools (`service:action`).
  if (!/^[A-Za-z0-9_.\-/:]+$/.test(name)) return undefined;
  // Never a name that is also an object key with a meaning of its own: tool settings are kept in a plain object.
  if (RESERVED_TOOL_NAMES.has(name)) return undefined;
  const schema =
    inputSchema !== null && typeof inputSchema === "object" && !Array.isArray(inputSchema)
      ? JSON.stringify(inputSchema)
      : '{"type":"object"}';
  if (schema.length > MAX_SCHEMA_CHARACTERS) return undefined;
  return {
    name,
    description: typeof description === "string" ? description.slice(0, MAX_TOOL_DESCRIPTION) : "",
    inputSchema: schema,
  };
}
