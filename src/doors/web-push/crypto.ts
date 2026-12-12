/**
 * Web Push's cryptography (MIPI-134), on Web Crypto alone so it runs in workerd: RFC 8291 message encryption
 * (`aes128gcm`, RFC 8188) for a browser's subscription, and RFC 8292 VAPID, which signs each request as MiPi's own
 * application server. Pure functions: no key or payload is stored here.
 */

const encoder = new TextEncoder();

export function toBase64Url(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/** Base64url (padding allowed) to bytes; undefined when it isn't base64url. */
export function fromBase64Url(text: string): Uint8Array | undefined {
  if (!/^[A-Za-z0-9_-]*={0,2}$/.test(text)) return undefined;
  const plain = text.replaceAll("-", "+").replaceAll("_", "/").replace(/=+$/, "");
  if (plain.length % 4 === 1) return undefined;
  try {
    const binary = atob(plain + "=".repeat((4 - (plain.length % 4)) % 4));
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  } catch {
    return undefined;
  }
}

const concat = (...parts: readonly Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};

/** A P-256 public key in the uncompressed form browsers and VAPID use: 65 bytes, starting 0x04. */
export const isUncompressedPoint = (bytes: Uint8Array): boolean =>
  bytes.length === 65 && bytes[0] === 0x04;

/** A P-256 key pair as JWK coordinates, from the uncompressed public point and, for a private key, its scalar. */
function jwkOf(publicKey: Uint8Array, privateKey?: Uint8Array): JsonWebKey {
  return {
    kty: "EC",
    crv: "P-256",
    x: toBase64Url(publicKey.slice(1, 33)),
    y: toBase64Url(publicKey.slice(33, 65)),
    ...(privateKey === undefined ? {} : { d: toBase64Url(privateKey) }),
    ext: true,
  };
}

/**
 * ECDH's algorithm with the other side's public key. Web Crypto names the field `public`; workerd's generated types
 * spell it `$public` (a reserved word in their generator), and the runtime reads `public`.
 */
const ecdhWith = (publicKey: CryptoKey): SubtleCryptoDeriveKeyAlgorithm =>
  ({ name: "ECDH", public: publicKey }) as unknown as SubtleCryptoDeriveKeyAlgorithm;

async function hkdf(
  salt: Uint8Array,
  ikm: Uint8Array,
  info: Uint8Array,
  length: number,
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", ikm as BufferSource, "HKDF", false, [
    "deriveBits",
  ]);
  const bits = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: salt as BufferSource, info: info as BufferSource },
    key,
    length * 8,
  );
  return new Uint8Array(bits);
}

/** RFC 8188's record size: the one record a push message is fits well within it. */
export const RECORD_SIZE = 4096;
/** The largest payload one record carries: the record, less the padding delimiter and AES-GCM's tag. */
export const MAX_PLAINTEXT_BYTES = RECORD_SIZE - 1 - 16;

/** What RFC 8291 encryption may be given in place of fresh randomness, for its test vector only. */
export interface EncryptFixed {
  readonly salt: Uint8Array;
  readonly serverPublic: Uint8Array;
  readonly serverPrivate: Uint8Array;
}

/**
 * Encrypts `plaintext` for a browser's subscription (RFC 8291): an ephemeral P-256 key agrees a secret with the
 * browser's `p256dh` key, the subscription's `auth` secret is mixed in, and the body is one `aes128gcm` record with its
 * 86-byte header (salt, record size, the ephemeral public key).
 */
export async function encryptPushPayload(
  plaintext: Uint8Array,
  userAgentPublic: Uint8Array,
  authSecret: Uint8Array,
  fixed?: EncryptFixed,
): Promise<Uint8Array> {
  if (!isUncompressedPoint(userAgentPublic))
    throw new Error("The subscription's key isn't a P-256 point");
  if (authSecret.length !== 16) throw new Error("The subscription's auth secret isn't 16 bytes");
  if (plaintext.length > MAX_PLAINTEXT_BYTES) throw new Error("The push message is too long");
  const salt = fixed?.salt ?? crypto.getRandomValues(new Uint8Array(16));
  let serverKey: CryptoKey;
  let serverPublic: Uint8Array;
  if (fixed === undefined) {
    const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
      "deriveBits",
    ])) as CryptoKeyPair;
    serverKey = pair.privateKey;
    serverPublic = new Uint8Array(
      (await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer,
    );
  } else {
    serverPublic = fixed.serverPublic;
    serverKey = await crypto.subtle.importKey(
      "jwk",
      jwkOf(fixed.serverPublic, fixed.serverPrivate),
      { name: "ECDH", namedCurve: "P-256" },
      false,
      ["deriveBits"],
    );
  }
  const userAgentKey = await crypto.subtle.importKey(
    "raw",
    userAgentPublic as BufferSource,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const shared = new Uint8Array(
    await crypto.subtle.deriveBits(ecdhWith(userAgentKey), serverKey, 256),
  );
  const keyInfo = concat(encoder.encode("WebPush: info\0"), userAgentPublic, serverPublic);
  const ikm = await hkdf(authSecret, shared, keyInfo, 32);
  const cek = await hkdf(salt, ikm, encoder.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, encoder.encode("Content-Encoding: nonce\0"), 12);
  const aes = await crypto.subtle.importKey("raw", cek as BufferSource, "AES-GCM", false, [
    "encrypt",
  ]);
  // One record, the last: its padding delimiter is 0x02 (RFC 8188).
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonce as BufferSource },
      aes,
      concat(plaintext, new Uint8Array([0x02])) as BufferSource,
    ),
  );
  const header = new Uint8Array(16 + 4 + 1 + serverPublic.length);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, RECORD_SIZE);
  header[20] = serverPublic.length;
  header.set(serverPublic, 21);
  return concat(header, ciphertext);
}

/** MiPi's VAPID identity, checked: its key pair as raw bytes, and who to contact (`mailto:` or `https:`). */
export interface VapidKeys {
  readonly publicKey: Uint8Array;
  readonly privateKey: Uint8Array;
  readonly subject: string;
}

/** The lane's VAPID settings, read: off (none set), invalid (why, never a key), or on. */
export type VapidConfig =
  | { readonly kind: "off" }
  | { readonly kind: "invalid"; readonly reason: string }
  | { readonly kind: "on"; readonly keys: VapidKeys };

const unset = (value: string | undefined): boolean =>
  value === undefined || value.trim() === "" || value.trim() === "off";

/**
 * Reads the three VAPID settings. All unset (or the deploy's `off`): off. Some set, or any malformed: invalid, with a
 * reason that names the setting and never shows its value. Checks the shapes only; `checkVapidKeys` proves the pair.
 */
export function readVapidConfig(values: {
  readonly publicKey: string | undefined;
  readonly privateKey: string | undefined;
  readonly subject: string | undefined;
}): VapidConfig {
  const { publicKey, privateKey, subject } = values;
  const set = [publicKey, privateKey, subject].filter((value) => !unset(value)).length;
  if (set === 0) return { kind: "off" };
  if (set < 3) {
    return {
      kind: "invalid",
      reason: "Set all three of VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY and VAPID_SUBJECT, or none",
    };
  }
  const publicBytes = fromBase64Url(publicKey!.trim());
  if (publicBytes === undefined || !isUncompressedPoint(publicBytes)) {
    return {
      kind: "invalid",
      reason: "VAPID_PUBLIC_KEY isn't a base64url P-256 public key (65 bytes, uncompressed)",
    };
  }
  const privateBytes = fromBase64Url(privateKey!.trim());
  if (privateBytes === undefined || privateBytes.length !== 32) {
    return {
      kind: "invalid",
      reason: "VAPID_PRIVATE_KEY isn't a base64url P-256 private key (32 bytes)",
    };
  }
  const contact = subject!.trim();
  const parsed = URL.parse(contact);
  if (
    contact.length > 256 ||
    parsed === null ||
    !(parsed.protocol === "mailto:" || parsed.protocol === "https:")
  ) {
    return { kind: "invalid", reason: "VAPID_SUBJECT must be a mailto: or https: address" };
  }
  return {
    kind: "on",
    keys: { publicKey: publicBytes, privateKey: privateBytes, subject: contact },
  };
}

async function signingKey(keys: VapidKeys): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "jwk",
    jwkOf(keys.publicKey, keys.privateKey),
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
}

/** Whether the private key is the public key's: a signature made with one checks with the other. */
export async function checkVapidKeys(keys: VapidKeys): Promise<boolean> {
  try {
    const data = encoder.encode("MiPi VAPID check");
    const signature = await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      await signingKey(keys),
      data,
    );
    const verifier = await crypto.subtle.importKey(
      "raw",
      keys.publicKey as BufferSource,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    return crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, verifier, signature, data);
  } catch {
    return false;
  }
}

/** How long a VAPID token holds: 12 hours, within RFC 8292's 24-hour limit. */
export const VAPID_TOKEN_SECONDS = 12 * 60 * 60;

/**
 * The `Authorization` header for one push request (RFC 8292): an ES256 JWT for the push service's origin, signed with
 * MiPi's VAPID key, and the public key it checks with.
 */
export async function vapidAuthorization(
  keys: VapidKeys,
  endpoint: string,
  nowMs: number,
): Promise<string> {
  const json = (value: object) => toBase64Url(encoder.encode(JSON.stringify(value)));
  const unsigned = `${json({ typ: "JWT", alg: "ES256" })}.${json({
    aud: new URL(endpoint).origin,
    exp: Math.floor(nowMs / 1000) + VAPID_TOKEN_SECONDS,
    sub: keys.subject,
  })}`;
  // Web Crypto's ECDSA signature is r || s, 64 bytes: the form JWS ES256 uses.
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      await signingKey(keys),
      encoder.encode(unsigned),
    ),
  );
  return `vapid t=${unsigned}.${toBase64Url(signature)}, k=${toBase64Url(keys.publicKey)}`;
}
