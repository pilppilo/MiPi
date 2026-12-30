/**
 * Signing in to a plug with OAuth 2.1 (MIPI-139, slice 2), as MCP's authorization spec describes it: find the
 * service's authorization server (RFC 9728 protected resource metadata, then RFC 8414 or OpenID metadata), sign in as
 * the client the owner typed in, as MiPi's own client metadata document (CIMD, MIPI-148) where the server takes one, or
 * as a client MiPi registers (RFC 7591), and send the owner's own browser to sign in with PKCE (S256) and the
 * `resource` parameter (RFC 8707). The return's `iss` is checked against the server (RFC 9207) where the server sends
 * one. The tokens go straight into the Vault; nothing here keeps one.
 *
 * Every address a server names is checked before MiPi reaches it: https, a public host, never MiPi's own, never
 * through a redirect, with one deadline and a capped answer. Nothing a server says reaches the owner as it said it.
 *
 * This file holds MiPi's own rules and types. The requests go through the official MCP client (`sdk/oauth-client.ts`,
 * MIPI-261).
 */
import { refusedUrl } from "../../../agent/outbound.ts";
import type { DeliveryDestination } from "../../../agent/delivery.ts";
import type { OAuthTokenAuth } from "../../../lib/vault.ts";

/** How long the owner has to sign in, from Connect to the return. */
export const OAUTH_STATE_TTL_MS = 10 * 60_000;
export type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;

/** What MiPi learned about a service's sign-in: the endpoints, each checked, and what it asks for. */
export type Discovered = {
  /** The protected resource, as its metadata names it: what the tokens are for (`resource`). */
  readonly resource: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly registrationEndpoint?: string;
  /** The scopes to ask for, when the service named any. */
  readonly scope?: string;
  /** How the authorization server lets a client prove itself at the token endpoint, when it says. */
  readonly tokenAuthMethods?: readonly string[];
  /** The authorization server's issuer, as its metadata names it (or as MiPi found it, when the metadata names none). */
  readonly issuer?: string;
  /** The server sends `iss` on its return (RFC 9207 `authorization_response_iss_parameter_supported`). */
  readonly issParameterSupported?: true;
  /** The server takes a client metadata document's address as a client ID (`client_id_metadata_document_supported`). */
  readonly clientIdMetadataDocumentSupported?: true;
};

export type Refused = { readonly kind: "refused"; readonly reason: string };
const refused = (reason: string): Refused => ({ kind: "refused", reason });

/** Why an address a server named can't be reached, or undefined: https, public, not MiPi's own, no fragment. */
export function addressRefusal(raw: unknown, ownHosts: readonly string[]): string | undefined {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 2048)
    return "it isn't an address";
  const url = URL.parse(raw);
  if (url === null) return "it isn't an address";
  if (url.protocol !== "https:") return "it isn't https";
  if (url.hash !== "") return "it holds a fragment";
  return refusedUrl(url, ownHosts);
}

export const hostOf = (address: string): string => URL.parse(address)?.host ?? "the server";

const objectOf = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/** A `WWW-Authenticate` parameter's value (quoted or a token), from a Bearer challenge. */
export function challengeParameter(header: string | null, name: string): string | undefined {
  if (header === null) return undefined;
  const pattern = new RegExp(
    `(?:^|[\\s,])${name}\\s*=\\s*(?:"((?:[^"\\\\]|\\\\.)*)"|([^\\s,]+))`,
    "i",
  );
  const found = pattern.exec(header);
  if (found === null) return undefined;
  return found[1] === undefined ? found[2] : found[1].replace(/\\(.)/g, "$1");
}

/** Without its trailing slashes, for comparing two addresses of one resource. */
const trimmed = (address: string): string => address.replace(/\/+$/, "");

/**
 * Whether a protected resource's metadata is for this plug (RFC 9728 §3.3, MCP's canonical server URI): the same
 * origin, and the plug's address is the resource itself or under it on whole path segments.
 */
export function resourceCovers(resource: string, plugUrl: string): boolean {
  const named = URL.parse(resource);
  const plug = URL.parse(plugUrl);
  if (named === null || plug === null || named.origin !== plug.origin || named.search !== "") {
    return false;
  }
  const base = trimmed(named.pathname);
  const path = trimmed(plug.pathname);
  return base === "" || path === base || path.startsWith(`${base}/`);
}

/** A client MiPi signs in as: its id, how it proves itself, and its secret when it has one. */
export type Client = {
  readonly clientId: string;
  readonly clientSecret?: string;
  readonly tokenAuth: OAuthTokenAuth;
  /** Registered dynamically (RFC 7591). A client metadata document's client is neither this nor typed in. */
  readonly dcr: boolean;
};

/**
 * MiPi as a client metadata document's client (MIPI-148): its id is the document's own https address, and it proves
 * itself with PKCE alone, as the document says (`token_endpoint_auth_method: "none"`).
 */
export const documentClient = (documentUrl: string): Client => ({
  clientId: documentUrl,
  tokenAuth: "none",
  dcr: false,
});

/** MiPi's client metadata document (draft-ietf-oauth-client-id-metadata-document): nothing secret in it. */
export function clientMetadataDocument(documentUrl: string, origin: string, redirectUri: string) {
  return {
    client_id: documentUrl,
    client_name: "MiPi",
    client_uri: origin,
    redirect_uris: [redirectUri],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
}

export type PendingWake = {
  readonly conversationId: number;
  readonly destination: DeliveryDestination;
};

/** A stored wake, checked: a conversation id and a destination of plain fields. Undefined when it isn't one. */
function readWake(value: unknown): PendingWake | undefined {
  const wake = objectOf(value);
  const destination = objectOf(wake?.["destination"]);
  if (wake === undefined || destination === undefined) return undefined;
  const conversationId = wake["conversationId"];
  if (!Number.isSafeInteger(conversationId) || (conversationId as number) <= 0) return undefined;
  if (typeof destination["kind"] !== "string") return undefined;
  if (
    !Object.values(destination).every(
      (field) => typeof field === "string" || (typeof field === "number" && Number.isFinite(field)),
    )
  ) {
    return undefined;
  }
  return {
    conversationId: conversationId as number,
    destination: destination as DeliveryDestination,
  };
}

const CLIENT_ID = /^[\x21-\x7e]{1,512}$/;

/**
 * How MiPi asks to prove itself when it registers: as a public client (`none`, PKCE alone) when the server allows it or
 * doesn't say, otherwise with a client secret the way the server prefers (RFC 8414: absent means basic).
 */
export function registrationAuth(methods: readonly string[] | undefined): OAuthTokenAuth {
  if (methods === undefined || methods.includes("none")) return "none";
  if (methods.includes("client_secret_basic")) return "client_secret_basic";
  if (methods.includes("client_secret_post")) return "client_secret_post";
  return "client_secret_basic";
}

/**
 * A registration that didn't happen. `temporary` when the service couldn't be reached or failed for now (no answer,
 * a 5xx, a 429 or a 408): trying again later may work. Without it, the service refused MiPi, or answered with nothing MiPi can use.
 */
export type RegisterRefused = Refused & { readonly temporary?: true };

/** The client a server registered, from its answer (RFC 7591): checked, since it is the server's. */
export function registeredClient(
  client: Readonly<Record<string, unknown>>,
  tokenAuthMethods: readonly string[] | undefined,
): { readonly kind: "registered"; readonly client: Client } | Refused {
  const clientId = client["client_id"];
  if (typeof clientId !== "string" || !CLIENT_ID.test(clientId)) {
    return refused("the service registered MiPi without a usable client ID");
  }
  const secret = client["client_secret"];
  const method = client["token_endpoint_auth_method"];
  if (typeof secret === "string" && secret.length > 0) {
    if (secret.length > 8192 || /[\r\n\0]/.test(secret)) {
      return refused("the service registered MiPi with a client secret MiPi can't keep");
    }
    return {
      kind: "registered",
      client: {
        clientId,
        clientSecret: secret,
        // What the server registered, else what MiPi asked for.
        tokenAuth:
          method === "client_secret_post" || method === "client_secret_basic"
            ? method
            : registrationAuth(tokenAuthMethods) === "client_secret_post"
              ? "client_secret_post"
              : "client_secret_basic",
        dcr: true,
      },
    };
  }
  if (method !== undefined && method !== "none") {
    return refused("the service wants a client secret but registered MiPi without one");
  }
  return { kind: "registered", client: { clientId, tokenAuth: "none", dcr: true } };
}

/** How a client the owner typed in proves itself: with its secret if given, as the server prefers. */
export function manualClient(
  clientId: string,
  clientSecret: string | undefined,
  methods: readonly string[] | undefined,
): Client {
  if (clientSecret === undefined) return { clientId, tokenAuth: "none", dcr: false };
  // RFC 8414: absent means client_secret_basic.
  const tokenAuth: OAuthTokenAuth =
    methods === undefined || methods.includes("client_secret_basic")
      ? "client_secret_basic"
      : methods.includes("client_secret_post")
        ? "client_secret_post"
        : "client_secret_basic";
  return { clientId, clientSecret, tokenAuth, dcr: false };
}

/** What MiPi keeps, encrypted in the Vault, while the owner signs in: everything the return needs, bound to one plug. */
export type Pending = {
  readonly plugId: string;
  readonly plugUrl: string;
  readonly redirectUri: string;
  readonly verifier: string;
  readonly resource: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly registrationEndpoint?: string;
  readonly clientId: string;
  readonly clientSecret?: string;
  readonly tokenAuth: OAuthTokenAuth;
  readonly dcr: boolean;
  /** The authorization server's issuer (RFC 9207): a return's `iss` must be exactly this. Absent on an older start. */
  readonly issuer?: string;
  /** The server said it sends `iss`: a return without it is refused. */
  readonly requireIss?: true;
  /**
   * The chat that started the sign-in (MIPI-142), when a bot did: the return wakes it with how the sign-in went, and
   * its answer goes to `destination` (the Telegram chat it was asked from, or the conversation itself).
   */
  readonly wake?: PendingWake;
};

/** A pending sign-in read back from the Vault, as data: it was written by `start`, but is checked all the same. */
export function readPending(text: string): Pending | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  const value = objectOf(parsed);
  if (value === undefined) return undefined;
  const strings = [
    "plugId",
    "plugUrl",
    "redirectUri",
    "verifier",
    "resource",
    "authorizationEndpoint",
    "tokenEndpoint",
    "clientId",
  ] as const;
  if (strings.some((field) => typeof value[field] !== "string")) return undefined;
  const { registrationEndpoint, clientSecret, tokenAuth, dcr, issuer, requireIss } = value;
  if (registrationEndpoint !== undefined && typeof registrationEndpoint !== "string")
    return undefined;
  if (issuer !== undefined && typeof issuer !== "string") return undefined;
  if (requireIss !== undefined && (requireIss !== true || issuer === undefined)) return undefined;
  if (clientSecret !== undefined && typeof clientSecret !== "string") return undefined;
  if (
    tokenAuth !== "none" &&
    tokenAuth !== "client_secret_basic" &&
    tokenAuth !== "client_secret_post"
  ) {
    return undefined;
  }
  if (typeof dcr !== "boolean") return undefined;
  if (value["wake"] !== undefined && readWake(value["wake"]) === undefined) return undefined;
  return value as Pending;
}
