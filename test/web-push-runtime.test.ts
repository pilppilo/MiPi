/**
 * The Web Push runtime on a real harness (MIPI-134): a notice reaches a subscribed device as a request a browser can
 * decrypt, signed with VAPID; a device whose service says it's gone is removed; a redirect is refused; with Web Push
 * off nothing is sent, and Settings sees no key and no endpoint path.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it } from "vitest";
import { composeMipi } from "../src/agent/composition.ts";
import { readVapidConfig, toBase64Url } from "../src/doors/web-push/crypto.ts";
import { WebPushOutbox } from "../src/doors/web-push/outbox.ts";
import { WebPushRuntime } from "../src/doors/web-push/runtime.ts";
import { WebPushSubscriptions } from "../src/doors/web-push/state.ts";

const ctx = BACKGROUND_CONTEXT;
const ENDPOINT = "https://push.example.com/send/device-secret-path";
let harness: Harness | undefined;
afterEach(async () => {
  await harness?.close(ctx);
  harness = undefined;
});

async function vapid() {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const publicKey = toBase64Url(
    new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer),
  );
  const privateKey = ((await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey).d!;
  return { publicKey, privateKey, subject: "mailto:owner@example.com" };
}

/** A browser's side: its key pair and auth secret, and how it decrypts what it's sent (RFC 8291). */
async function browser() {
  const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
    "deriveBits",
  ])) as CryptoKeyPair;
  const publicKey = new Uint8Array(
    (await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer,
  );
  const auth = crypto.getRandomValues(new Uint8Array(16));
  const hkdf = async (salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, length: number) =>
    new Uint8Array(
      await crypto.subtle.deriveBits(
        { name: "HKDF", hash: "SHA-256", salt, info },
        await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]),
        length * 8,
      ),
    );
  const text = new TextEncoder();
  return {
    subscription: {
      endpoint: ENDPOINT,
      keys: { p256dh: toBase64Url(publicKey), auth: toBase64Url(auth) },
      label: "Chrome on Mac",
    },
    async decrypt(body: Uint8Array): Promise<unknown> {
      const salt = body.slice(0, 16);
      const server = body.slice(21, 86);
      const shared = new Uint8Array(
        await crypto.subtle.deriveBits(
          {
            name: "ECDH",
            public: await crypto.subtle.importKey(
              "raw",
              server,
              { name: "ECDH", namedCurve: "P-256" },
              false,
              [],
            ),
          } as unknown as SubtleCryptoDeriveKeyAlgorithm,
          pair.privateKey,
          256,
        ),
      );
      const ikm = await hkdf(
        auth,
        shared,
        new Uint8Array([...text.encode("WebPush: info\0"), ...publicKey, ...server]),
        32,
      );
      const cek = await hkdf(salt, ikm, text.encode("Content-Encoding: aes128gcm\0"), 16);
      const nonce = await hkdf(salt, ikm, text.encode("Content-Encoding: nonce\0"), 12);
      const plain = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: nonce },
        await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["decrypt"]),
        body.slice(86),
      );
      return JSON.parse(new TextDecoder().decode(new Uint8Array(plain).slice(0, -1)));
    },
  };
}

type Sent = { url: string; headers: Headers; body: Uint8Array };

async function setup(options: { readonly off?: boolean; readonly answer?: () => Response } = {}) {
  let runtime: WebPushRuntime | undefined;
  const composition = composeMipi({
    models: createModels(),
    model: { provider: "faux", modelId: "faux-1" },
    webPushEnabled: () => runtime?.enabled() ?? false,
  });
  harness = await Harness.open(new MemoryStorage(), composition.options, ctx);
  const keys = await vapid();
  const sent: Sent[] = [];
  runtime = new WebPushRuntime({
    harness,
    config: options.off === true ? { kind: "off" } : readVapidConfig(keys),
    publicKey: keys.publicKey,
    fetch: async (input, init) => {
      sent.push({
        url: input,
        headers: new Headers(init?.headers),
        body: new Uint8Array(init?.body as Uint8Array),
      });
      return options.answer?.() ?? new Response(null, { status: 201 });
    },
    report: (message, error) => {
      throw new Error(`${message}: ${String(error)}`);
    },
    onWakeChange: () => {},
  });
  const h = harness;
  const tell = (id: string, createdAt = Date.now()) =>
    h.commit(
      (tx) =>
        composition.connectors.delivery.tellOwner(
          tx,
          {
            id,
            text: "The daily run cap was reached.",
            push: { kind: "notice", label: "Daily run cap reached" },
          },
          createdAt,
        ),
      ctx,
    );
  return { runtime, sent, keys, tell, harness: h };
}

describe("the Web Push runtime", () => {
  it("sends a notice to a subscribed device: encrypted, signed, and redacted", async () => {
    const { runtime, sent, keys, tell, harness: h } = await setup();
    const device = await browser();
    expect(await tell("nobody")).toBe(false);
    const added = await runtime.subscribe(device.subscription);
    expect(added).toMatchObject({
      ok: true,
      value: { label: "Chrome on Mac", service: "push.example.com" },
    });
    expect(await tell("cap:2026-12-10")).toBe(true);
    await runtime.drain();
    expect(sent).toHaveLength(1);
    const [request] = sent;
    expect(request!.url).toBe(ENDPOINT);
    expect(request!.headers.get("Content-Encoding")).toBe("aes128gcm");
    expect(Number(request!.headers.get("TTL"))).toBeGreaterThanOrEqual(86398);
    expect(request!.headers.get("Authorization")).toMatch(
      new RegExp(`^vapid t=[\\w-]+\\.[\\w-]+\\.[\\w-]+, k=${keys.publicKey}$`),
    );
    expect(await device.decrypt(request!.body)).toEqual({
      title: "Daily run cap reached",
      body: "Open MiPi to see it.",
      tag: "notice:Daily run cap reached",
    });
    // The device's last success is noted; Settings sees neither its keys nor its endpoint's path.
    const status = await runtime.status();
    expect(status).toMatchObject({
      enabled: true,
      vapidPublicKey: keys.publicKey,
      subscriptions: [{ lastSuccessAt: expect.any(Number) }],
    });
    expect(JSON.stringify(status)).not.toMatch(/device-secret-path|p256dh|auth/);
    expect((await h.snapshot(WebPushOutbox, ctx))?.items.map(({ status: s }) => s)).toEqual([
      "sent",
    ]);
  });

  it("only grants the push service the remaining lifetime", async () => {
    const { runtime, sent, tell } = await setup();
    await runtime.subscribe((await browser()).subscription);
    await tell("late", Date.now() - 23 * 3600_000);
    await runtime.drain();
    const ttl = Number(sent[0]!.headers.get("TTL"));
    expect(ttl).toBeGreaterThan(3590);
    expect(ttl).toBeLessThanOrEqual(3600);
  });

  it("removes a device its push service says is gone", async () => {
    const {
      runtime,
      tell,
      harness: h,
    } = await setup({ answer: () => new Response(null, { status: 410 }) });
    await runtime.subscribe((await browser()).subscription);
    await tell("cap:x");
    await runtime.drain();
    expect((await h.snapshot(WebPushSubscriptions, ctx))?.subscriptions).toEqual([]);
    expect((await h.snapshot(WebPushOutbox, ctx))?.items[0]).toMatchObject({ status: "failed" });
  });

  it("never follows a redirect", async () => {
    const {
      runtime,
      tell,
      sent,
      harness: h,
    } = await setup({
      answer: () =>
        new Response(null, {
          status: 302,
          headers: { Location: "https://elsewhere.example.com/" },
        }),
    });
    await runtime.subscribe((await browser()).subscription);
    await tell("cap:y");
    await runtime.drain();
    expect(sent).toHaveLength(1);
    expect((await h.snapshot(WebPushOutbox, ctx))?.items[0]).toMatchObject({
      status: "failed",
      error: "The push service answered with a redirect",
    });
  });

  it("queues a test for the devices Settings names", async () => {
    const { runtime, sent } = await setup();
    expect(await runtime.test(undefined)).toMatchObject({ ok: false, status: 404 });
    const added = await runtime.subscribe((await browser()).subscription);
    if (!added.ok) throw new Error(added.reason);
    expect(await runtime.test("wps_ffffffffffffffff")).toMatchObject({ ok: false });
    expect(await runtime.test(added.value.id)).toEqual({ ok: true, value: { devices: 1 } });
    await runtime.drain();
    expect(sent).toHaveLength(1);
    expect(await runtime.unsubscribe(added.value.id)).toEqual({ ok: true, value: null });
  });

  it("does nothing while off: no subscribing, no sends, and what waited ends", async () => {
    const { runtime, sent, tell, harness: h } = await setup({ off: true });
    expect(await runtime.status()).toEqual({ enabled: false, subscriptions: [] });
    expect(await runtime.subscribe((await browser()).subscription)).toMatchObject({
      ok: false,
      status: 409,
    });
    // A subscription from when it was on, and an alert queued for it.
    await h.commit(async (tx) => {
      (await tx.doc(WebPushSubscriptions)).subscriptions = [
        {
          id: "wps_0000000000000001",
          endpoint: ENDPOINT,
          p256dh: "x",
          auth: "y",
          label: "Old",
          createdAt: 0,
        },
      ];
      (await tx.doc(WebPushOutbox)).items = [
        {
          id: "m@wps_0000000000000001",
          subscriptionId: "wps_0000000000000001",
          notification: { title: "t", body: "b", tag: "t" },
          createdAt: Date.now(),
          status: "pending",
          attempts: 0,
        },
      ];
    }, ctx);
    expect(await tell("new-notice")).toBe(false);
    expect((await h.snapshot(WebPushOutbox, ctx))?.items).toHaveLength(1);
    await runtime.drain();
    expect(sent).toEqual([]);
    expect((await h.snapshot(WebPushOutbox, ctx))?.items[0]).toMatchObject({ status: "failed" });
  });
});
