/**
 * Finding a plug's sign-in, registering MiPi and building the sign-in link, through the official MCP client's separate
 * functions (MIPI-261). The client never gets a token, a client secret or anything else a registration hands out: `register`
 * keeps the service's answer to itself. Never its `auth()`, which would hold the tokens, nor `discoverOAuthServerInfo`, which falls back
 * to the plug's own address when a service's metadata is broken. Token exchange and renewal stay in core
 * (`src/agent/oauth-token.ts`), one path for both.
 *
 * MiPi's own rules stay on top: each address checked, no redirects, PKCE with S256 listed, metadata that is for this
 * plug. Where the client refuses a service that signs in fine today (`tolerated`), MiPi fills in what is missing.
 */
import {
  discoverAuthorizationServerMetadata,
  discoverOAuthProtectedResourceMetadata,
  registerClient,
  RegistrationRejectedError,
  startAuthorization,
} from "@modelcontextprotocol/client";
import { FETCH_TIMEOUT_MS } from "../../../../agent/outbound.ts";
import { fetchNoRedirect } from "../../../../lib/fetch-no-redirect.ts";
import { MIPI_VERSION } from "../../../../version.ts";
import { INITIALIZE_VERSION } from "../mcp.ts";
import {
  addressRefusal,
  challengeParameter,
  type Client,
  type Discovered,
  type Fetcher,
  type Refused,
  type RegisterRefused,
  registeredClient,
  registrationAuth,
  resourceCovers,
} from "../oauth.ts";
import { FetchRefused, readResponse, type SafeFetch, safeFetch } from "./safe-fetch.ts";

const refused = (reason: string): Refused => ({ kind: "refused", reason });

const trimmed = (address: string): string => address.replace(/\/+$/, "");

/** The MCP request MiPi probes with, for the challenge that names a service's metadata. */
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

/** A JSON object, or undefined for anything else. */
function jsonObject(text: string): Record<string, unknown> | undefined {
  let answer: unknown;
  try {
    answer = JSON.parse(text);
  } catch {
    return undefined;
  }
  return answer !== null && typeof answer === "object" && !Array.isArray(answer)
    ? (answer as Record<string, unknown>)
    : undefined;
}

/** A JSON answer passed on with `fill` applied; anything that isn't a JSON object passes as it is. */
async function filled(
  response: Response,
  fill: (answer: Record<string, unknown>) => Record<string, unknown>,
): Promise<Response> {
  if (!response.ok) return response;
  const text = await response.text();
  const answer = jsonObject(text);
  const body = answer === undefined ? text : JSON.stringify(fill(answer));
  return readResponse(body, response.status, response.headers);
}

/**
 * An authorization server's metadata as the client insists on it: `issuer` present and written as MiPi was given it,
 * `response_types_supported` and OpenID's own fields present. The standards ask for them, but some servers leave them out, and they sign in fine. An
 * `issuer` that names another server is left alone, so the client refuses it. `onIssuer` hears what the server wrote:
 * the return's `iss` is compared to that, exactly (RFC 9207).
 */
const tolerated =
  (issuer: string, fetch: SafeFetch, onIssuer: (written: string) => void): SafeFetch =>
  async (input, init) =>
    filled(await fetch(input, init), (metadata) => {
      const said = metadata["issuer"];
      onIssuer(typeof said === "string" ? said : issuer);
      const same =
        said === undefined || (typeof said === "string" && trimmed(said) === trimmed(issuer));
      return {
        response_types_supported: ["code"],
        // OpenID metadata only, for ID tokens, which MiPi never reads.
        jwks_uri: issuer,
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"],
        ...metadata,
        ...(same ? { issuer } : {}),
      };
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
 * Finds a plug's sign-in. The plug's own answer to an unsigned request names its metadata (`WWW-Authenticate`
 * `resource_metadata`); failing that, its well-known address. The metadata must be for this plug. A service with no
 * protected resource metadata at all (MCP 2025-03-26) has its authorization server at its own origin.
 */
export async function discover(
  plugUrl: string,
  ownHosts: readonly string[],
  fetcher: Fetcher,
): Promise<{ readonly kind: "found"; readonly discovered: Discovered } | Refused> {
  const fetch = safeFetch(ownHosts, fetcher);
  const plug = new URL(plugUrl);
  const challenge = await askUnsigned(plugUrl, ownHosts, fetcher);
  const named = challengeParameter(challenge, "resource_metadata");
  // The plug's own pointer must be an address: one that isn't is refused, never guessed around.
  const pointed = named === undefined ? undefined : URL.parse(named, plugUrl);
  if (pointed === null)
    return refused("the service named its sign-in metadata with an address that isn't one");

  let resource = plug.toString();
  let issuer = plug.origin;
  let supported: readonly string[] | undefined;
  // The address the plug named, then the well-known ones, each on its own: a guess that redirects or answers with a web
  // page is no metadata, and the next one may have it.
  const wellKnown = `${plug.origin}/.well-known/oauth-protected-resource`;
  const path = trimmed(plug.pathname);
  const guesses = path === "" ? [wellKnown] : [`${wellKnown}${path}`, wellKnown];
  for (const address of pointed === undefined ? guesses : [pointed, ...guesses]) {
    // Whether metadata came at all: metadata MiPi can't use is refused, never taken for none.
    let published = false;
    try {
      const metadata = await discoverOAuthProtectedResourceMetadata(
        plugUrl,
        { resourceMetadataUrl: address },
        async (input, init) =>
          filled(await fetch(input, init), (answer) => {
            published = true;
            return answer;
          }),
      );
      if (!resourceCovers(metadata.resource, plugUrl)) {
        return refused("the service's sign-in metadata is for another address than this plug's");
      }
      const server = metadata.authorization_servers?.[0];
      if (server === undefined) return refused("the service names no authorization server");
      resource = metadata.resource;
      issuer = server;
      supported = metadata.scopes_supported;
      break;
    } catch (error) {
      // The address the plug itself named must answer; a well-known guess may just not be there.
      if (address === pointed && error instanceof FetchRefused) return refused(error.message);
      if (published) return refused("the service's sign-in metadata isn't something MiPi can read");
    }
  }
  const issuerProblem = addressRefusal(issuer, ownHosts);
  if (issuerProblem !== undefined) return refused(`the authorization server: ${issuerProblem}`);

  let written = issuer;
  let server: Awaited<ReturnType<typeof discoverAuthorizationServerMetadata>>;
  try {
    server = await discoverAuthorizationServerMetadata(issuer, {
      fetchFn: tolerated(issuer, fetch, (said) => (written = said)),
    });
  } catch (error) {
    if (error instanceof FetchRefused) return refused(error.message);
    return refused(
      trimmed(written) === trimmed(issuer)
        ? "the authorization server's metadata isn't something MiPi can use"
        : "the authorization server's metadata names another issuer",
    );
  }
  if (server === undefined) return refused("the authorization server publishes no metadata");
  // MCP requires PKCE with S256, and a server that doesn't list it may not check it: refused. The client lets it pass.
  if (!(server.code_challenge_methods_supported ?? []).includes("S256")) {
    return refused("the authorization server doesn't offer PKCE with S256, which MiPi requires");
  }
  const registration =
    typeof server.registration_endpoint === "string" ? server.registration_endpoint : undefined;
  for (const [address, name] of [
    [server.authorization_endpoint, "authorization"],
    [server.token_endpoint, "token"],
    ...(registration === undefined ? [] : [[registration, "registration"] as const]),
  ] as const) {
    const problem = addressRefusal(address, ownHosts);
    if (problem !== undefined) return refused(`the ${name} endpoint: ${problem}`);
  }
  const scope = (challengeParameter(challenge, "scope") ?? supported?.join(" "))?.trim();
  const methods = server.token_endpoint_auth_methods_supported;
  return {
    kind: "found",
    discovered: {
      resource,
      authorizationEndpoint: server.authorization_endpoint,
      tokenEndpoint: server.token_endpoint,
      ...(registration === undefined ? {} : { registrationEndpoint: registration }),
      ...(scope === undefined || scope === "" ? {} : { scope }),
      ...(methods === undefined ? {} : { tokenAuthMethods: methods }),
      issuer: written,
      ...(server.authorization_response_iss_parameter_supported === true
        ? { issParameterSupported: true as const }
        : {}),
      ...(server.client_id_metadata_document_supported === true
        ? { clientIdMetadataDocumentSupported: true as const }
        : {}),
    },
  };
}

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
  const fetch = safeFetch(ownHosts, fetcher);
  const metadata = {
    client_name: "MiPi",
    redirect_uris: [redirectUri],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: registrationAuth(tokenAuthMethods),
  };
  /**
   * What the client gets for any registration that worked. The real answer holds the client secret and the token that
   * manages the registration (RFC 7591, RFC 7592), in its body or a header, so only MiPi reads it.
   */
  const standIn = { client_id: "registered", redirect_uris: metadata.redirect_uris };
  /** What the server registered, as it said it. */
  let answered: Record<string, unknown> | undefined;
  const attempt = async (asked: string | undefined): Promise<void> => {
    answered = undefined;
    await registerClient(new URL(endpoint).origin, {
      metadata: {
        issuer: new URL(endpoint).origin,
        authorization_endpoint: endpoint,
        token_endpoint: endpoint,
        registration_endpoint: endpoint,
        response_types_supported: ["code"],
      },
      clientMetadata: metadata,
      ...(asked === undefined ? {} : { scope: asked }),
      fetchFn: async (input, init) => {
        const response = await fetch(input, init);
        // The status alone says how it was refused.
        if (!response.ok) return new Response(null, { status: response.status });
        answered = jsonObject(await response.text());
        return answered === undefined ? Response.json({}) : Response.json(standIn);
      },
    });
  };
  try {
    try {
      await attempt(scope);
    } catch (error) {
      if (scope === undefined || !(error instanceof RegistrationRejectedError)) throw error;
      if (temporaryStatus(error.status)) throw error;
      await attempt(undefined);
    }
  } catch (error) {
    // Unreachable, timed out or redirected: a passing failure, never the service's answer.
    if (error instanceof FetchRefused) return { ...refused(error.message), temporary: true };
    if (error instanceof RegistrationRejectedError) {
      // Server trouble, rate limiting or a request timeout: a passing failure, not "no one-click sign-in".
      return temporaryStatus(error.status)
        ? {
            ...refused(`the service's registration failed for now (${error.status})`),
            temporary: true,
          }
        : refused(`the service refused to register MiPi (${error.status})`);
    }
    return refused("the service's answer to MiPi's registration isn't something MiPi can use");
  }
  // A server may answer with a client of its own, for the apps it lists (Namecheap). Its sign-in page would only refuse
  // MiPi's return address, so MiPi says so here instead of sending the owner there.
  const returns = answered?.["redirect_uris"];
  if (Array.isArray(returns) && !returns.includes(redirectUri)) {
    return refused(
      "the service only signs in to apps on its own list, and MiPi's address isn't on it",
    );
  }
  return registeredClient(answered ?? {}, tokenAuthMethods);
}

const temporaryStatus = (status: number): boolean =>
  status >= 500 || status === 429 || status === 408;

/**
 * Where the owner's browser goes to sign in, with a fresh PKCE verifier (S256): the endpoint's own query kept, and the
 * owner asked to agree (`prompt=consent`) when the scopes ask for a lasting sign-in (`offline_access`).
 */
export async function authorizeUrl(
  discovered: Pick<Discovered, "authorizationEndpoint" | "tokenEndpoint" | "resource" | "scope">,
  client: Pick<Client, "clientId">,
  redirectUri: string,
  state: string,
): Promise<{ readonly url: string; readonly verifier: string }> {
  const { authorizationUrl, codeVerifier } = await startAuthorization(
    new URL(discovered.authorizationEndpoint).origin,
    {
      metadata: {
        issuer: new URL(discovered.authorizationEndpoint).origin,
        authorization_endpoint: discovered.authorizationEndpoint,
        token_endpoint: discovered.tokenEndpoint,
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
      },
      clientInformation: { client_id: client.clientId },
      redirectUrl: redirectUri,
      state,
      resource: discovered.resource,
      ...(discovered.scope === undefined ? {} : { scope: discovered.scope }),
    },
  );
  return { url: authorizationUrl.toString(), verifier: codeVerifier };
}
