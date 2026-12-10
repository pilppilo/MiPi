/**
 * One request to an OAuth 2.1 token endpoint (MIPI-139): exchanging an authorization code, or renewing an access token
 * with a refresh token. Generic OAuth, no service named: the vault renews with it, and an extension that completes a
 * sign-in exchanges its code with it.
 *
 * The endpoint must be https on a public host that isn't MiPi's own, and is never followed through a redirect. The
 * client proves itself as its registration says (`none`, `client_secret_basic` or `client_secret_post`). The answer is
 * read capped, and nothing the server says is passed on: a refusal names its OAuth error code, at most, never its text.
 *
 * Core code: it names no door, extension or provider.
 */
import { valueRefusal } from "../lib/vault.ts";
import type { OAuthPolicy } from "../lib/vault.ts";
import { readCapped, refusedUrl } from "./outbound.ts";

/** The most of a token endpoint's answer read. */
const MAX_TOKEN_RESPONSE = 64 * 1024;
/** Token endpoint errors that mean the grant is over for good: the owner signs in again. */
const PERMANENT_ERRORS = new Set(["invalid_grant", "invalid_client", "unauthorized_client"]);
const ERROR_CODE = /^[\x20-\x21\x23-\x5b\x5d-\x7e]{1,64}$/;

export type TokenAnswer =
  | {
      readonly kind: "tokens";
      readonly accessToken: string;
      readonly refreshToken?: string;
      /** When the access token ends (ms since the epoch), when the server said. */
      readonly expiresAt?: number;
      /** The scopes granted, when the server named them. */
      readonly scopes?: readonly string[];
    }
  | {
      readonly kind: "refused";
      /** MiPi's own words, with the server's OAuth error code at most. */
      readonly reason: string;
      /** The server refused the grant itself: renewing again won't help. */
      readonly permanent: boolean;
    };

/**
 * Posts `form` to the client's token endpoint and reads the tokens it answers with. `form` holds the grant
 * (`grant_type` and its own fields, `resource`); the client's id and secret are added here, as `tokenAuth` says.
 */
export async function oauthTokenRequest(
  client: Pick<OAuthPolicy, "tokenEndpoint" | "clientId" | "tokenAuth">,
  form: URLSearchParams,
  clientSecret: string | undefined,
  ownHosts: readonly string[],
  send: (request: Request) => Promise<Response>,
  timeoutMs: number,
  now: number,
): Promise<TokenAnswer> {
  const refuse = (reason: string, permanent = false): TokenAnswer => ({
    kind: "refused",
    reason,
    permanent,
  });
  const url = URL.parse(client.tokenEndpoint);
  if (url === null || url.protocol !== "https:") return refuse("the token endpoint isn't https");
  const refused = refusedUrl(url, ownHosts);
  if (refused !== undefined) return refuse(`the token endpoint is refused: ${refused}`);
  const body = new URLSearchParams(form);
  const headers = new Headers({
    "Content-Type": "application/x-www-form-urlencoded",
    Accept: "application/json",
  });
  switch (client.tokenAuth) {
    case "none":
      body.set("client_id", client.clientId);
      break;
    case "client_secret_post":
      if (clientSecret === undefined) return refuse("the client secret is missing", true);
      body.set("client_id", client.clientId);
      body.set("client_secret", clientSecret);
      break;
    case "client_secret_basic": {
      if (clientSecret === undefined) return refuse("the client secret is missing", true);
      // RFC 6749 2.3.1: each part form-encoded before it is joined and base64-encoded.
      const pair = `${encodeURIComponent(client.clientId)}:${encodeURIComponent(clientSecret)}`;
      headers.set("Authorization", `Basic ${btoa(pair)}`);
      break;
    }
    default: {
      const _: never = client.tokenAuth;
      return refuse("unknown client authentication");
    }
  }
  let response: Response;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("timeout")), timeoutMs);
  try {
    response = await send(
      new Request(url, {
        method: "POST",
        headers,
        body: body.toString(),
        redirect: "manual",
        signal: controller.signal,
      }),
    );
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      return refuse("the token endpoint answered with a redirect, which MiPi doesn't follow");
    }
    const { bytes, cut } = await readCapped(response, MAX_TOKEN_RESPONSE);
    if (cut) return refuse("the token endpoint's answer was too large");
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      return refuse(`the token endpoint answered ${response.status} without JSON`);
    }
    const answer =
      parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    if (!response.ok) {
      const code =
        typeof answer["error"] === "string" && ERROR_CODE.test(answer["error"])
          ? answer["error"]
          : undefined;
      return refuse(
        `the token endpoint refused (${response.status}${code === undefined ? "" : ` ${code}`})`,
        code !== undefined && PERMANENT_ERRORS.has(code),
      );
    }
    return readTokens(answer, now);
  } catch {
    return refuse(
      controller.signal.aborted
        ? `the token endpoint didn't answer within ${Math.round(timeoutMs / 1000)} seconds`
        : "the token endpoint couldn't be reached",
    );
  } finally {
    clearTimeout(timer);
  }
}

/** A successful token answer, checked (RFC 6749 5.1): a bearer access token, and what else it says. */
function readTokens(answer: Record<string, unknown>, now: number): TokenAnswer {
  const refuse = (reason: string): TokenAnswer => ({ kind: "refused", reason, permanent: false });
  const {
    access_token: accessToken,
    token_type: tokenType,
    refresh_token: refreshToken,
    expires_in: expiresIn,
    scope,
  } = answer;
  if (typeof accessToken !== "string" || valueRefusal(accessToken) !== undefined) {
    return refuse("the token endpoint sent no access token MiPi can use");
  }
  if (typeof tokenType === "string" && tokenType.toLowerCase() !== "bearer") {
    return refuse("the token endpoint sent a token that isn't a bearer token");
  }
  if (
    refreshToken !== undefined &&
    (typeof refreshToken !== "string" || valueRefusal(refreshToken) !== undefined)
  ) {
    return refuse("the token endpoint sent a refresh token MiPi can't use");
  }
  const seconds =
    typeof expiresIn === "number"
      ? expiresIn
      : typeof expiresIn === "string" && /^\d{1,9}$/.test(expiresIn)
        ? Number(expiresIn)
        : undefined;
  const scopes =
    typeof scope === "string"
      ? scope
          .split(" ")
          .filter((one) => one.length > 0 && one.length <= 256 && !/["\\]/.test(one))
          .slice(0, 32)
      : undefined;
  return {
    kind: "tokens",
    accessToken,
    ...(typeof refreshToken === "string" ? { refreshToken } : {}),
    ...(seconds !== undefined && Number.isFinite(seconds) && seconds > 0
      ? { expiresAt: now + Math.floor(seconds) * 1000 }
      : {}),
    ...(scopes === undefined || scopes.length === 0 ? {} : { scopes }),
  };
}
