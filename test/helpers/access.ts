/** Cloudflare Access test tokens: a key pair that signs JWTs, and the claims a person's and a service token carry. */
export const TEAM = "https://mipi-test.cloudflareaccess.com";
export const AUD = "test-aud-tag";
export const OWNER_EMAIL = "jerome@example.com";
export const SERVICE_ID = "deploy-client.access";

export const encode = (value: unknown): string =>
  btoa(typeof value === "string" ? value : JSON.stringify(value))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");

const bytesToBase64Url = (bytes: ArrayBuffer): string =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");

export interface Signer {
  readonly kid: string;
  readonly jwk: JsonWebKey;
  sign(claims: Record<string, unknown>): Promise<string>;
}

export async function signer(kid: string): Promise<Signer> {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  return {
    kid,
    jwk: { ...jwk, kid, alg: "RS256", use: "sig" } as JsonWebKey,
    async sign(claims) {
      const head = `${encode({ alg: "RS256", kid, typ: "JWT" })}.${encode(claims)}`;
      const signature = await crypto.subtle.sign(
        "RSASSA-PKCS1-v1_5",
        pair.privateKey,
        new TextEncoder().encode(head),
      );
      return `${head}.${bytesToBase64Url(signature)}`;
    },
  };
}

export const now = () => Math.floor(Date.now() / 1000);
export const userClaims = (extra: Record<string, unknown> = {}) => ({
  iss: TEAM,
  aud: [AUD],
  email: OWNER_EMAIL,
  exp: now() + 600,
  nbf: now() - 10,
  ...extra,
});
export const serviceClaims = (extra: Record<string, unknown> = {}) => ({
  iss: TEAM,
  aud: [AUD],
  common_name: SERVICE_ID,
  type: "app",
  exp: now() + 600,
  ...extra,
});
