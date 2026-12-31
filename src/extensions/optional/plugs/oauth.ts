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
 * All of it is MiPi's own code: the official MCP client speaks only the protocol (`sdk/mcp-client.ts`, MIPI-281), so no
 * registration, client secret or token ever reaches it.
 */
import { FETCH_TIMEOUT_MS, readCapped, refusedUrl } from "../../../agent/outbound.ts";
import { fetchNoRedirect, RedirectRefused } from "../../../lib/fetch-no-redirect.ts";
import type { DeliveryDestination } from "../../../agent/delivery.ts";
import type { OAuthTokenAuth } from "../../../lib/vault.ts";
import { MIPI_VERSION } from "../../../version.ts";
import { INITIALIZE_VERSION } from "./mcp.ts";

/** How long the owner has to sign in, from Connect to the return. */
export const OAUTH_STATE_TTL_MS = 10 * 60_000;
/** The most of a metadata or registration answer read. */
const MAX_METADATA_BYTES = 64 * 1024;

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

type Fetched =
  | {
      readonly kind: "answer";
      readonly status: number;
      /** The answer as JSON; undefined when it isn't JSON, or is longer than MiPi reads. */
      readonly json: unknown;
    }
  | { readonly kind: "redirected"; readonly reason: string }
  | Refused;

/** One request to an address a server named, checked first; the answer read capped, as JSON when it is. */
async function reach(
  address: string,
  ownHosts: readonly string[],
  fetcher: Fetcher,
  init: RequestInit = {},
): Promise<Fetched> {
  const problem = addressRefusal(address, ownHosts);
  if (problem !== undefined) return refused(`${hostOf(address)}: ${problem}`);
  try {
    const response = await fetchNoRedirect(
      address,
      {
        ...init,
        headers: {
          Accept: "application/json",
          ...(init.headers as Readonly<Record<string, string>> | undefined),
        },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      },
      fetcher,
    );
    const { bytes, cut } = await readCapped(response, MAX_METADATA_BYTES);
    let json: unknown;
    if (!cut) {
      try {
        json = JSON.parse(new TextDecoder().decode(bytes));
      } catch {
        json = undefined;
      }
    }
    return { kind: "answer", status: response.status, json };
  } catch (error) {
    if (error instanceof RedirectRefused) {
      return {
        kind: "redirected",
        reason: `${hostOf(address)} answered with a redirect, which MiPi doesn't follow`,
      };
    }
    return refused(`${hostOf(address)} couldn't be reached`);
  }
}

const hostOf = (address: string): string => URL.parse(address)?.host ?? "the server";

const objectOf = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const stringsOf = (value: unknown): string[] | undefined =>
  Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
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

/** Where an issuer's metadata may be (RFC 8414 §3, then OpenID Connect's two places), in that order. */
export function metadataAddresses(issuer: string): string[] {
  const url = new URL(issuer);
  const path = trimmed(url.pathname);
  return path === ""
    ? [
        `${url.origin}/.well-known/oauth-authorization-server`,
        `${url.origin}/.well-known/openid-configuration`,
      ]
    : [
        `${url.origin}/.well-known/oauth-authorization-server${path}`,
        `${url.origin}/.well-known/openid-configuration${path}`,
        `${url.origin}${path}/.well-known/openid-configuration`,
      ];
}

/**
 * The MCP request MiPi probes with. It asks for the newest version that has an `initialize`: MCP 2026-07-28 has none.
 */
const probeBody = (): string =>
  JSON.stringify({
    jsonrpc: "2.0",
    id: 0,
    method: "initialize",
    params: {
      protocolVersion: INITIALIZE_VERSION,
      capabilities: {},
      clientInfo: { name: "MiPi", version: MIPI_VERSION },
    },
  });

/**
 * The challenge a plug answers an unsigned request with, or null. Its page is never read, however long: only the header
 * counts.
 */
async function askUnsigned(
  plugUrl: string,
  ownHosts: readonly string[],
  fetcher: Fetcher,
): Promise<string | null> {
  if (addressRefusal(plugUrl, ownHosts) !== undefined) return null;
  try {
    const response = await fetchNoRedirect(
      plugUrl,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: probeBody(),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      },
      fetcher,
    );
    await response.body?.cancel().catch(() => undefined);
    return response.status === 401 || response.status === 403
      ? response.headers.get("WWW-Authenticate")
      : null;
  } catch {
    return null;
  }
}

/**
 * The authorization server's metadata: the first of its well-known addresses that answers with a JSON object. Each is a
 * guess, so one that redirects (never followed), fails, or answers with a page, nothing or too much is looked past
 * (MIPI-281). What the metadata says is the caller's to check, and is never looked past.
 */
async function serverMetadata(
  issuer: string,
  ownHosts: readonly string[],
  fetcher: Fetcher,
): Promise<{ readonly kind: "metadata"; readonly metadata: Record<string, unknown> } | Refused> {
  let redirected: string | undefined;
  for (const address of metadataAddresses(issuer)) {
    const answer = await reach(address, ownHosts, fetcher);
    switch (answer.kind) {
      case "refused":
        // No connection: the other addresses are on the same host.
        return answer;
      case "redirected":
        redirected ??= answer.reason;
        break;
      case "answer": {
        const metadata = objectOf(answer.json);
        if (answer.status === 200 && metadata !== undefined) return { kind: "metadata", metadata };
        break;
      }
      default: {
        const _: never = answer;
        return refused("unknown answer");
      }
    }
  }
  // A redirect says more than "no metadata": it may be the one that led there.
  return refused(redirected ?? "the authorization server publishes no metadata");
}

/**
 * Finds a plug's sign-in. The plug's own answer to an unsigned request names its metadata (`WWW-Authenticate`
 * `resource_metadata`); failing that, its well-known address. The metadata must be for this plug. A service with no
 * protected resource metadata at all (MCP 2025-03-26) has its authorization server at its own origin.
 */
export async function discover(
  plugUrl: string,
  ownHosts: readonly string[],
  fetcher: Fetcher,
): Promise<{ readonly kind: "found"; readonly discovered: Discovered } | Refused> {
  const plug = new URL(plugUrl);
  const challenge = await askUnsigned(plugUrl, ownHosts, fetcher);
  const named = challengeParameter(challenge, "resource_metadata");
  // The plug's own pointer must be an address: one that isn't is refused, never guessed around.
  const pointed = named === undefined ? undefined : URL.parse(named, plugUrl);
  if (pointed === null)
    return refused("the service named its sign-in metadata with an address that isn't one");

  const wellKnown = `${plug.origin}/.well-known/oauth-protected-resource`;
  const path = trimmed(plug.pathname);
  const guesses = path === "" ? [wellKnown] : [`${wellKnown}${path}`, wellKnown];
  // The plug often names one of the guesses: each address is asked once.
  const candidates =
    pointed === undefined ? guesses : [...new Set([pointed.toString(), ...guesses])];
  // MCP 2025-03-26: with no resource metadata, the authorization server is at the service's own origin.
  let resource = plug.toString();
  let issuer = plug.origin;
  let supported: string[] | undefined;
  for (const address of candidates) {
    const answer = await reach(address, ownHosts, fetcher);
    if (answer.kind !== "answer") {
      // The address the plug itself named must answer, and not with a redirect; a guess may just not be there.
      if (address === pointed?.toString()) return refused(answer.reason);
      continue;
    }
    // An error, a page, nothing or too much is no metadata, also at the address the plug named: look at the next.
    const metadata = objectOf(answer.json);
    if (answer.status !== 200 || metadata === undefined) continue;
    const said = metadata["resource"];
    if (typeof said !== "string" || !resourceCovers(said, plugUrl)) {
      return refused("the service's sign-in metadata is for another address than this plug's");
    }
    const server = stringsOf(metadata["authorization_servers"])?.[0];
    if (server === undefined) return refused("the service names no authorization server");
    resource = said;
    issuer = server;
    supported = stringsOf(metadata["scopes_supported"]);
    break;
  }
  const issuerProblem = addressRefusal(issuer, ownHosts);
  if (issuerProblem !== undefined) return refused(`the authorization server: ${issuerProblem}`);

  const found = await serverMetadata(issuer, ownHosts, fetcher);
  if (found.kind === "refused") return found;
  const server = found.metadata;
  // RFC 8414 §3.3 requires `issuer`, but some servers omit it: a missing one is allowed (the endpoints below are
  // still checked), and only one that names another issuer is refused.
  const said = server["issuer"];
  if (said !== undefined && (typeof said !== "string" || trimmed(said) !== trimmed(issuer))) {
    return refused("the authorization server's metadata names another issuer");
  }
  // MCP requires PKCE with S256, and a server that doesn't list it may not check it: refused.
  if (!(stringsOf(server["code_challenge_methods_supported"]) ?? []).includes("S256")) {
    return refused("the authorization server doesn't offer PKCE with S256, which MiPi requires");
  }
  const endpoints: Record<string, string> = {};
  for (const [field, name] of [
    ["authorization_endpoint", "authorization"],
    ["token_endpoint", "token"],
  ] as const) {
    const value = server[field];
    const problem = addressRefusal(value, ownHosts);
    if (problem !== undefined) return refused(`the ${name} endpoint: ${problem}`);
    endpoints[name] = value as string;
  }
  const registration = server["registration_endpoint"];
  if (registration !== undefined) {
    const problem = addressRefusal(registration, ownHosts);
    if (problem !== undefined) return refused(`the registration endpoint: ${problem}`);
  }
  const scope = (challengeParameter(challenge, "scope") ?? supported?.join(" "))?.trim();
  const methods = stringsOf(server["token_endpoint_auth_methods_supported"]);
  return {
    kind: "found",
    discovered: {
      resource,
      authorizationEndpoint: endpoints["authorization"]!,
      tokenEndpoint: endpoints["token"]!,
      ...(typeof registration === "string" ? { registrationEndpoint: registration } : {}),
      ...(scope === undefined || scope === "" ? {} : { scope }),
      ...(methods === undefined ? {} : { tokenAuthMethods: methods }),
      // RFC 9207 compares `iss` to the metadata's issuer exactly, so it is kept as the server wrote it.
      issuer: said ?? issuer,
      ...(server["authorization_response_iss_parameter_supported"] === true
        ? { issParameterSupported: true as const }
        : {}),
      ...(server["client_id_metadata_document_supported"] === true
        ? { clientIdMetadataDocumentSupported: true as const }
        : {}),
    },
  };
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

/**
 * Registers MiPi with the authorization server (RFC 7591), as a public client when the server allows it, for the same
 * scopes the sign-in link asks for: a server may hold a client to what it registered. A server that refuses the
 * registration gets one more without them, since some take none.
 */
export async function register(
  endpoint: string,
  redirectUri: string,
  ownHosts: readonly string[],
  fetcher: Fetcher,
  tokenAuthMethods?: readonly string[],
  scope?: string,
): Promise<{ readonly kind: "registered"; readonly client: Client } | RegisterRefused> {
  const problem = addressRefusal(endpoint, ownHosts);
  if (problem !== undefined) return refused(`the registration endpoint: ${problem}`);
  const attempt = (asked: string | undefined): Promise<Fetched> =>
    reach(endpoint, ownHosts, fetcher, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "MiPi",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: registrationAuth(tokenAuthMethods),
        ...(asked === undefined ? {} : { scope: asked }),
      }),
    });
  let answer = await attempt(scope);
  if (
    scope !== undefined &&
    answer.kind === "answer" &&
    !succeeded(answer.status) &&
    !temporaryStatus(answer.status)
  ) {
    answer = await attempt(undefined);
  }
  // Unreachable, timed out or redirected: a passing failure, never the service's answer.
  if (answer.kind !== "answer") return { ...refused(answer.reason), temporary: true };
  // Server trouble, rate limiting or a request timeout: a passing failure, not "no one-click sign-in".
  if (temporaryStatus(answer.status)) {
    return {
      ...refused(`the service's registration failed for now (${answer.status})`),
      temporary: true,
    };
  }
  if (!succeeded(answer.status)) {
    return refused(`the service refused to register MiPi (${answer.status})`);
  }
  const client = objectOf(answer.json);
  if (client === undefined) {
    return refused("the service's answer to MiPi's registration isn't something MiPi can use");
  }
  // A server may answer with a client of its own, for the apps it lists (Namecheap). Its sign-in page would only refuse
  // MiPi's return address, so MiPi says so here instead of sending the owner there.
  const returns = client["redirect_uris"];
  if (Array.isArray(returns) && !returns.includes(redirectUri)) {
    return refused(
      "the service only signs in to apps on its own list, and MiPi's address isn't on it",
    );
  }
  return registeredClient(client, tokenAuthMethods);
}

const succeeded = (status: number): boolean => status >= 200 && status < 300;

const temporaryStatus = (status: number): boolean =>
  status >= 500 || status === 429 || status === 408;

/** The client a server registered, from its answer (RFC 7591): checked, since it is the server's. */
function registeredClient(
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

const base64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");

/** A fresh `state` and PKCE pair (RFC 7636): 32 random bytes each, the challenge their S256. */
export async function newPkce(): Promise<{
  readonly state: string;
  readonly verifier: string;
  readonly challenge: string;
}> {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return {
    state: base64url(crypto.getRandomValues(new Uint8Array(32))),
    verifier,
    challenge: base64url(new Uint8Array(digest)),
  };
}

/**
 * Where the owner's browser goes to sign in: the endpoint's own query kept, MiPi's parameters added, and the owner asked
 * to agree (`prompt=consent`) when the scopes ask for a lasting sign-in (`offline_access`).
 */
export function authorizeUrl(
  discovered: Pick<Discovered, "authorizationEndpoint" | "resource" | "scope">,
  client: Pick<Client, "clientId">,
  redirectUri: string,
  pkce: { readonly state: string; readonly challenge: string },
): string {
  const url = new URL(discovered.authorizationEndpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", client.clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("code_challenge", pkce.challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", pkce.state);
  url.searchParams.set("resource", discovered.resource);
  if (discovered.scope !== undefined) {
    url.searchParams.set("scope", discovered.scope);
    if (discovered.scope.split(/\s+/).includes("offline_access")) {
      url.searchParams.set("prompt", "consent");
    }
  }
  return url.toString();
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
