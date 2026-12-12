/**
 * Web Push's cryptography (MIPI-134): RFC 8291's own example, a round trip a browser would decrypt, and VAPID tokens
 * that check with the public key.
 */
import { describe, expect, it } from "vitest";
import {
  checkVapidKeys,
  encryptPushPayload,
  fromBase64Url,
  readVapidConfig,
  toBase64Url,
  vapidAuthorization,
} from "../src/doors/web-push/crypto.ts";

const b = (text: string): Uint8Array => fromBase64Url(text)!;

// RFC 8291, Appendix A.
const RFC = {
  plaintext: "V2hlbiBJIGdyb3cgdXAsIEkgd2FudCB0byBiZSBhIHdhdGVybWVsb24",
  serverPrivate: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
  serverPublic:
    "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
  userAgentPrivate: "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94",
  userAgentPublic:
    "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  auth: "BTBZMqHH6r4Tts7J_aSIgg",
  salt: "DGv6ra1nlYgDCS1FRnbzlw",
  body: "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
};

/** What a browser does with a push message (RFC 8291 from the user agent's side), to check a round trip. */
async function decrypt(
  body: Uint8Array,
  userAgent: CryptoKeyPair,
  auth: Uint8Array,
): Promise<string> {
  const salt = body.slice(0, 16);
  const idLength = body[20]!;
  const serverPublic = body.slice(21, 21 + idLength);
  const ciphertext = body.slice(21 + idLength);
  const userAgentPublic = new Uint8Array(
    (await crypto.subtle.exportKey("raw", userAgent.publicKey)) as ArrayBuffer,
  );
  const server = await crypto.subtle.importKey(
    "raw",
    serverPublic,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const shared = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "ECDH", public: server } as unknown as SubtleCryptoDeriveKeyAlgorithm,
      userAgent.privateKey,
      256,
    ),
  );
  const hkdf = async (s: Uint8Array, ikm: Uint8Array, info: Uint8Array, length: number) =>
    new Uint8Array(
      await crypto.subtle.deriveBits(
        { name: "HKDF", hash: "SHA-256", salt: s, info },
        await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]),
        length * 8,
      ),
    );
  const text = new TextEncoder();
  const info = new Uint8Array([
    ...text.encode("WebPush: info\0"),
    ...userAgentPublic,
    ...serverPublic,
  ]);
  const ikm = await hkdf(auth, shared, info, 32);
  const cek = await hkdf(salt, ikm, text.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, text.encode("Content-Encoding: nonce\0"), 12);
  const plain = new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: nonce },
      await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["decrypt"]),
      ciphertext,
    ),
  );
  expect(plain.at(-1)).toBe(0x02);
  return new TextDecoder().decode(plain.slice(0, -1));
}

describe("Web Push encryption (RFC 8291)", () => {
  it("encrypts RFC 8291's example to the RFC's own body", async () => {
    const body = await encryptPushPayload(b(RFC.plaintext), b(RFC.userAgentPublic), b(RFC.auth), {
      salt: b(RFC.salt),
      serverPublic: b(RFC.serverPublic),
      serverPrivate: b(RFC.serverPrivate),
    });
    expect(toBase64Url(body)).toBe(RFC.body);
    // The 86-byte header: salt, record size 4096, key length, the server's public key.
    expect(body.length - 86).toBe(b(RFC.plaintext).length + 1 + 16);
  });

  it("encrypts with fresh keys what a browser decrypts", async () => {
    const userAgent = (await crypto.subtle.generateKey(
      { name: "ECDH", namedCurve: "P-256" },
      true,
      ["deriveBits"],
    )) as CryptoKeyPair;
    const auth = crypto.getRandomValues(new Uint8Array(16));
    const publicKey = new Uint8Array(
      (await crypto.subtle.exportKey("raw", userAgent.publicKey)) as ArrayBuffer,
    );
    const message = JSON.stringify({ title: "Reminder from MiPi", conversationId: 3 });
    const body = await encryptPushPayload(new TextEncoder().encode(message), publicKey, auth);
    expect(await decrypt(body, userAgent, auth)).toBe(message);
    // A second message uses a new salt and key: never the same bytes.
    const again = await encryptPushPayload(new TextEncoder().encode(message), publicKey, auth);
    expect(toBase64Url(again)).not.toBe(toBase64Url(body));
  });

  it("refuses a malformed subscription key or secret", async () => {
    await expect(
      encryptPushPayload(new Uint8Array(1), new Uint8Array(65), new Uint8Array(16)),
    ).rejects.toThrow(/P-256/);
    await expect(
      encryptPushPayload(new Uint8Array(1), b(RFC.userAgentPublic), new Uint8Array(8)),
    ).rejects.toThrow(/16 bytes/);
  });
});

describe("VAPID (RFC 8292)", () => {
  const keys = async () => {
    const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const publicKey = new Uint8Array(
      (await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer,
    );
    const d = ((await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey).d!;
    return {
      publicKey: toBase64Url(publicKey),
      privateKey: d,
      subject: "mailto:owner@example.com",
    };
  };

  it("reads the three settings: off, half set, malformed, or on, never echoing a key", async () => {
    expect(readVapidConfig({ publicKey: undefined, privateKey: "off", subject: "" })).toEqual({
      kind: "off",
    });
    const valid = await keys();
    expect(readVapidConfig({ ...valid, subject: undefined })).toMatchObject({ kind: "invalid" });
    const badPublic = readVapidConfig({ ...valid, publicKey: "abc" });
    expect(badPublic).toMatchObject({ kind: "invalid" });
    expect(JSON.stringify(badPublic)).not.toContain(valid.privateKey);
    expect(readVapidConfig({ ...valid, subject: "http://example.com" })).toMatchObject({
      kind: "invalid",
    });
    expect(readVapidConfig(valid)).toMatchObject({ kind: "on" });
  });

  it("signs a token for the push service's origin that checks with the public key, and spots a mismatched pair", async () => {
    const valid = await keys();
    const config = readVapidConfig(valid);
    if (config.kind !== "on") throw new Error("Not on");
    expect(await checkVapidKeys(config.keys)).toBe(true);
    const header = await vapidAuthorization(
      config.keys,
      "https://fcm.googleapis.com/fcm/send/abc",
      1_000_000,
    );
    const match = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(header)!;
    expect(match[4]).toBe(valid.publicKey);
    const claims = JSON.parse(new TextDecoder().decode(b(match[2]!))) as Record<string, unknown>;
    expect(claims).toEqual({
      aud: "https://fcm.googleapis.com",
      exp: 1_000 + 12 * 3600,
      sub: "mailto:owner@example.com",
    });
    const verifier = await crypto.subtle.importKey(
      "raw",
      b(valid.publicKey),
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    expect(
      await crypto.subtle.verify(
        { name: "ECDSA", hash: "SHA-256" },
        verifier,
        b(match[3]!),
        new TextEncoder().encode(`${match[1]}.${match[2]}`),
      ),
    ).toBe(true);

    const other = await keys();
    const mixed = readVapidConfig({ ...valid, privateKey: other.privateKey });
    if (mixed.kind !== "on") throw new Error("Not on");
    expect(await checkVapidKeys(mixed.keys)).toBe(false);
  });
});
