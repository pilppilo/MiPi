/**
 * Bitwarden Secrets Manager over HTTP (MIPI-77): log in with a machine account's access token, then read one secret.
 *
 * - The login (`POST {identity}/connect/token`) answers a bearer token and the organization's key, wrapped with the
 *   access token's own key. Both are kept in memory only, until a minute before the bearer expires, so a busy lane
 *   doesn't log in on every call. Concurrent calls share one login; a 401 drops it and logs in once more.
 * - Each secret is read fresh (`GET {api}/secrets/<uuid>`) on every call; values are never cached.
 * - Requests never follow a redirect (`fetchNoRedirect`) and read at most `MAX_BODY` bytes.
 *
 * Errors are `VaultProviderError`s in MiPi's own words, never with a token, a body or a value.
 */
import type { FetchLike } from "../../../agent/providers.ts";
import { refusedUrl } from "../../../agent/outbound.ts";
import { VaultProviderError } from "../../../agent/vault-connector.ts";
import { fetchNoRedirect, RedirectRefused } from "../../../lib/fetch-no-redirect.ts";
import { readCapped } from "../../../lib/read-capped.ts";
import {
  type AccessToken,
  decryptText,
  deriveAccessTokenKey,
  type EncKeys,
  isUuid,
  openEncryptedPayload,
} from "./crypto.ts";

export const DEFAULT_IDENTITY_URL = "https://identity.bitwarden.com";
export const DEFAULT_API_URL = "https://api.bitwarden.com";
/** The most of an answer read: a login answer and one secret are a few KB. */
export const MAX_BODY = 256 * 1024;
/** A login is reused until this long before Bitwarden says it expires. */
export const EXPIRY_MARGIN_MS = 60_000;

/**
 * Why a base URL override can't be used, as a whole sentence (like `refusedUrl`'s), or undefined. https only, public
 * host, no query, fragment or credentials.
 */
export function baseUrlRefusal(text: string): string | undefined {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return "the value isn't a URL";
  }
  if (url.protocol !== "https:") return "the URL must use https";
  if (url.search !== "" || url.hash !== "") return "the URL can't have a query or fragment";
  return refusedUrl(url);
}

/** `base` plus a relative path, keeping any path the base has (a self-hosted server's `/identity` or `/api`). */
export function under(base: string, path: string): string {
  const url = new URL(base);
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return new URL(path, url).toString();
}

type SecretRead =
  | { readonly kind: "value"; readonly value: string }
  | { readonly kind: "unauthorized" };

interface Session {
  readonly bearer: string;
  readonly keys: EncKeys;
  readonly expiresAt: number;
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export async function readJson(response: Response, what: string): Promise<Record<string, unknown>> {
  const { bytes, cut } = await readCapped(response, MAX_BODY);
  if (cut) throw new VaultProviderError(`Bitwarden's ${what} answer is too large`);
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (isRecord(parsed)) return parsed;
  } catch {
    // Reported below without the body.
  }
  throw new VaultProviderError(`Bitwarden's ${what} answer isn't the expected JSON`);
}

/** A redirect, a network failure or an abort, as a short reason. */
export async function send(
  fetcher: FetchLike,
  url: string,
  init: RequestInit,
  what: string,
): Promise<Response> {
  try {
    return await fetchNoRedirect(url, init, fetcher);
  } catch (error) {
    if (error instanceof RedirectRefused) {
      throw new VaultProviderError(`Bitwarden's ${what} answered with a redirect`);
    }
    throw new VaultProviderError(`Bitwarden's ${what} couldn't be reached`);
  }
}

export interface BitwardenClientOptions {
  readonly token: AccessToken;
  readonly identityUrl: string;
  readonly apiUrl: string;
  readonly now?: () => number;
}

export class BitwardenClient {
  readonly #token: AccessToken;
  readonly #identityUrl: string;
  readonly #apiUrl: string;
  readonly #now: () => number;
  #tokenKey: Promise<EncKeys> | undefined;
  #session: Session | undefined;
  #login: Promise<Session> | undefined;

  constructor(options: BitwardenClientOptions) {
    this.#token = options.token;
    this.#identityUrl = options.identityUrl;
    this.#apiUrl = options.apiUrl;
    this.#now = options.now ?? Date.now;
  }

  /** The value of the secret `reference` (its UUID), read now. */
  async resolve(reference: string, fetcher: FetchLike): Promise<string> {
    const id = reference.trim().toLowerCase();
    // Checked before it goes into the path.
    if (!isUuid(id)) throw new VaultProviderError("the reference isn't a Bitwarden secret UUID");
    const first = await this.#sessionFor(fetcher);
    const answer = await this.#readSecret(id, first, fetcher);
    if (answer.kind === "value") return answer.value;
    // The bearer was revoked or expired early: log in once more.
    this.#drop(first);
    const again = await this.#readSecret(id, await this.#sessionFor(fetcher), fetcher);
    if (again.kind === "value") return again.value;
    throw new VaultProviderError("Bitwarden refused the login (401)");
  }

  #drop(session: Session): void {
    if (this.#session === session) this.#session = undefined;
  }

  async #sessionFor(fetcher: FetchLike): Promise<Session> {
    const session = this.#session;
    if (session !== undefined && this.#now() < session.expiresAt) return session;
    this.#session = undefined;
    this.#login ??= this.#logIn(fetcher).finally(() => {
      this.#login = undefined;
    });
    return this.#login;
  }

  async #logIn(fetcher: FetchLike): Promise<Session> {
    // Derived once; the seed is zeroed after that. A failed derivation isn't pinned, so the next call tries again.
    this.#tokenKey ??= deriveAccessTokenKey(this.#token.seed).then(
      (key) => {
        this.#token.seed.fill(0);
        return key;
      },
      (error: unknown) => {
        this.#tokenKey = undefined;
        throw error;
      },
    );
    const tokenKey = await this.#tokenKey;
    const response = await send(
      fetcher,
      under(this.#identityUrl, "connect/token"),
      {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded; charset=utf-8",
          accept: "application/json",
        },
        body: new URLSearchParams({
          grant_type: "client_credentials",
          scope: "api.secrets",
          client_id: this.#token.id,
          client_secret: this.#token.secret,
        }).toString(),
      },
      "login",
    );
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new VaultProviderError(
        response.status === 400 || response.status === 401
          ? "Bitwarden refused the access token; it may be revoked or expired"
          : `Bitwarden's login failed (${response.status})`,
      );
    }
    const body = await readJson(response, "login");
    const { access_token: bearer, expires_in: expiresIn, encrypted_payload: payload } = body;
    if (
      typeof bearer !== "string" ||
      bearer === "" ||
      typeof payload !== "string" ||
      typeof expiresIn !== "number" ||
      !Number.isFinite(expiresIn)
    ) {
      throw new VaultProviderError("Bitwarden's login answer is missing fields");
    }
    const keys = await openEncryptedPayload(payload, tokenKey);
    const session: Session = {
      bearer,
      keys,
      expiresAt: this.#now() + Math.max(0, expiresIn * 1000 - EXPIRY_MARGIN_MS),
    };
    this.#session = session;
    return session;
  }

  async #readSecret(id: string, session: Session, fetcher: FetchLike): Promise<SecretRead> {
    const response = await send(
      fetcher,
      under(this.#apiUrl, `secrets/${id}`),
      { headers: { authorization: `Bearer ${session.bearer}`, accept: "application/json" } },
      "secret",
    );
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      switch (response.status) {
        case 401:
          return { kind: "unauthorized" };
        case 403:
        case 404:
          throw new VaultProviderError(
            "Bitwarden has no such secret, or the machine account can't read it",
          );
        default:
          throw new VaultProviderError(`Bitwarden's secret read failed (${response.status})`);
      }
    }
    const body = await readJson(response, "secret");
    if (typeof body.id !== "string" || body.id.toLowerCase() !== id) {
      throw new VaultProviderError("Bitwarden answered for another secret");
    }
    if (typeof body.value !== "string") {
      throw new VaultProviderError("Bitwarden's secret answer has no value");
    }
    return { kind: "value", value: await decryptText(body.value, session.keys) };
  }
}
