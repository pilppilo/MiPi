import { expect, it, vi } from "vitest";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { applyImmutable } from "@earendil-works/chord/delta";
import { type ConversationView, Harness, createRegistry } from "@earendil-works/pi-durable";
import {
  ChatImages,
  display,
  displayOps,
  checkInbox,
  checkActive,
  FULL,
} from "../src/agent/chat-images.ts";
import { projectedPage } from "../src/agent/entry-pages.ts";
import { guardImages, requestImages } from "../src/agent/image-dispatch.ts";
import { fitLimits } from "../src/agent/pi/images.ts";
import { MAX_ACTIVE, MAX_UPLOAD, raster, cleanRaster } from "../src/lib/chat-images.ts";
import {
  MAX_CLIENT_FRAME_CHARACTERS,
  MAX_IMAGE_FRAME_CHARACTERS,
  parseClientCommand,
} from "../src/protocol.ts";
import { ctx, inObject } from "./reminder-agent.ts";
import worker from "../src/worker/index.ts";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { withSpikeToken } from "./spike.ts";

const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const part = { type: "image" as const, mimeType: "image/png", data: png };
const input = { type: "prompt.submit", conversationId: 1, requestId: "a", content: "" };
const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0));

it("checks independently padded images and the smaller text envelope", () => {
  expect(MAX_IMAGE_FRAME_CHARACTERS).toBe(3401588);
  const wire = (sizes: number[]) =>
    JSON.stringify({
      ...input,
      images: sizes.map((n) => ({ mimeType: part.mimeType, data: btoa("a".repeat(n)) })),
    });
  const valid = wire([1, 1, 1, MAX_UPLOAD - 3]);
  expect(parseClientCommand(valid.padEnd(MAX_IMAGE_FRAME_CHARACTERS)).type).toBe("prompt.submit");
  expect(() => parseClientCommand(valid.padEnd(MAX_IMAGE_FRAME_CHARACTERS + 1))).toThrow();
  expect(() => parseClientCommand(wire([1, 1, 1, MAX_UPLOAD - 2]))).toThrow();
  expect(() => parseClientCommand(wire([1, 1, 1, 1, 1]))).toThrow();
  expect(() =>
    parseClientCommand(JSON.stringify({ ...input, images: [{ ...part, data: "AA=A" }] })),
  ).toThrow();
  const text = JSON.stringify({ ...input, content: "hi" });
  expect(parseClientCommand(text.padEnd(MAX_CLIENT_FRAME_CHARACTERS)).type).toBe("prompt.submit");
  expect(() => parseClientCommand(text.padEnd(MAX_CLIENT_FRAME_CHARACTERS + 1))).toThrow();
});

it("fits four uploads and recovers after failure without leaking a partial batch", async () => {
  const fitter = new ChatImages();
  const a = fitter.fit([part, part, part, part], fitLimits());
  const b = fitter.fit([{ ...part, mimeType: "image/jpeg" }, part], fitLimits());
  const c = fitter.fit([part], fitLimits());
  const results = await Promise.allSettled([a, b, c]);
  expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
  expect(await a).toEqual([part, part, part, part]);
  expect(await c).toEqual([part]);
});

it.each([16, 20])("bounds PNG dimensions at offset %i before decode", (offset) => {
  const copy = bytes.slice();
  new DataView(copy.buffer).setUint32(offset, 2560);
  expect(raster(copy).mimeType).toBe("image/png");
  new DataView(copy.buffer).setUint32(offset, 2561);
  expect(() => raster(copy)).toThrow();
});
it("removes metadata, refuses animation and preserves stuffed JPEG entropy bytes", () => {
  const chunk = (kind: string) =>
    new Uint8Array([
      ...bytes.slice(0, 33),
      0,
      0,
      0,
      0,
      ...Array.from(kind, (c) => c.charCodeAt(0)),
      0,
      0,
      0,
      0,
      ...bytes.slice(33),
    ]);
  expect(cleanRaster(chunk("tEXt"), part.mimeType)).toEqual(bytes);
  expect(() => raster(chunk("acTL"))).toThrow();
  const jpeg = new Uint8Array([
    255, 216, 255, 254, 0, 3, 88, 255, 218, 0, 2, 1, 255, 0, 9, 255, 217,
  ]);
  expect(cleanRaster(jpeg, "image/jpeg")).toEqual(new Uint8Array([255, 216, ...jpeg.slice(7)]));
});

it("projects an inbox revision as a unit without mutating the input", () => {
  const before = { docs: { "pi.inbox": { items: [] } }, entries: [] };
  const after = { ...before, docs: { "pi.inbox": { items: [{ content: [part] }] } } };
  const ops = displayOps(
    [["p", ["docs", "pi.inbox", "items"], 0, 0, [{ content: [part] }]]],
    after as unknown as ConversationView,
  );
  expect(applyImmutable(before, ops)).toEqual(display(after));
  expect(JSON.stringify(ops)).not.toContain(png);
  expect(JSON.stringify(after)).toContain(png);
});

it("enforces the full UTF-8 document separately from image bytes", () => {
  const overhead = JSON.stringify({ text: "" }).length;
  const text = "é".repeat(Math.floor((6 * 1024 * 1024 - overhead) / 2)) + "x".repeat(overhead % 2);
  expect(() => checkInbox({ text })).not.toThrow();
  expect(() => checkInbox({ text: text + "x" })).toThrow();
  expect(() => checkInbox([{ ...part, data: "A".repeat(MAX_ACTIVE + 4) }])).toThrow(FULL);
});

it("keeps newest groups and stops oversized fallback dispatch on both methods", () => {
  const message = { role: "user" as const, content: [part], timestamp: 1 };
  const old = requestImages([message, message], png.length);
  expect(JSON.stringify(old[0])).not.toContain(png);
  expect(old[1]).toBe(message);
  const models = createModels();
  models.setProvider(fauxProvider().provider);
  const model = models.getModel("faux", "faux-1")!;
  const context = {
    messages: [{ ...message, content: [{ ...part, data: "a".repeat(MAX_ACTIVE + 4) }] }],
  };
  const wrapped = guardImages(models);
  for (const key of ["stream", "streamSimple"] as const) {
    const spy = vi.spyOn(models, key);
    expect(() => wrapped[key](model, context)).toThrow(/budget/);
    expect(spy).not.toHaveBeenCalled();
  }
});

it("projects a full logical page from bounded scans and rejects over-budget additions in SQLite", async () => {
  await inObject(async (storage) => {
    const harness = await Harness.open(
      await storage(),
      { models: createModels(), registry: createRegistry() },
      ctx,
    );
    try {
      const root = await harness.root(ctx);
      for (let i = 0; i < 20; i++)
        await root.submit(
          {
            type: "write",
            entry: { kind: "test.image", model: [{ role: "user", timestamp: 1, content: [part] }] },
          },
          ctx,
        );
      await harness.commit(async (tx) => {
        const page = await projectedPage(tx, { conversationId: root.id }, 20, undefined, display);
        expect(page.items.length).toBe(20);
        expect(JSON.stringify(page.items)).not.toContain(png);
        await checkActive(tx, root.id, MAX_ACTIVE - 20 * png.length);
        await expect(checkActive(tx, root.id, MAX_ACTIVE - 20 * png.length + 4)).rejects.toThrow(
          FULL,
        );
      }, ctx);
    } finally {
      await harness.close(ctx);
    }
  });
});
it("never caches an unauthenticated image response", async () => {
  const reply = await worker.fetch(
    new Request("https://example.com/api/conversations/1/entries/1/images/0/1"),
    env,
  );
  expect([401, 403]).toContain(reply.status);
  expect(reply.headers.get("Cache-Control")).toBe("private, no-store");
  expect(reply.headers.get("Vary")).toContain("Sec-Fetch-Site");
});

it("fits a real image-only web send once, projects the watch, and reads it through owner authentication", async () => {
  const stub = env.AGENT.getByName(env.MIPI_OWNER);
  await runInDurableObject(stub, async (instance) => {
    // Isolate the lane override to this test object. Never call a live model.
    const object = instance as unknown as { env: Env };
    object.env = { ...object.env, MIPI_ENV: "staging" };
  });
  const fetchSpy = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(new Response("offline", { status: 400 }));
  const socket = (
    await stub.fetch(
      new Request("https://example.com/api/sessions/" + env.MIPI_OWNER, {
        headers: { Upgrade: "websocket" },
      }),
    )
  ).webSocket!;
  try {
    const frames: string[] = [];
    const waiters: Array<() => void> = [];
    socket.addEventListener("message", (e) => {
      frames.push(String(e.data));
      waiters.shift()?.();
    });
    socket.accept();
    const next = async (type: string) => {
      for (;;) {
        const frame = frames.shift();
        if (frame === undefined) {
          await new Promise<void>((resolve) => waiters.push(resolve));
          continue;
        }
        expect(frame).not.toContain(png);
        const parsed = JSON.parse(frame);
        if (parsed.type === type) return parsed;
      }
    };
    const view = await next("conversation.view");
    const wire = JSON.stringify({
      ...input,
      conversationId: view.conversationId,
      images: [part, part, part, part],
    });
    socket.send(wire);
    const result = await next("command.result");
    expect(result).toMatchObject({ ok: true, placement: expect.any(Number) });
    socket.send(wire);
    expect(await next("command.result")).toMatchObject({
      ok: true,
      submissionId: result.submissionId,
      placement: result.placement,
    });
    const url =
      "https://example.com/api/conversations/" +
      view.conversationId +
      "/entries/" +
      result.placement +
      "/images/0/4";
    const response = await worker.fetch(withSpikeToken(url), env);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("image/png");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
    expect(
      (
        await worker.fetch(
          withSpikeToken(url, { headers: { "Sec-Fetch-Site": "cross-site" } }),
          env,
        )
      ).status,
    ).toBe(403);
    expect((await worker.fetch(withSpikeToken(url + "0"), env)).status).toBe(404);
  } finally {
    socket.close();
    fetchSpy.mockRestore();
  }
});

// Uncompressed 400 × 425 BGR gives 510,054 bytes per file with no binary fixture.
it("serially fits four near-500 KiB files through real WASM under the aggregate cap", async () => {
  const bmp = new Uint8Array(54 + 400 * 425 * 3);
  const view = new DataView(bmp.buffer);
  bmp.set([66, 77]);
  for (const [offset, value] of [
    [2, bmp.length],
    [10, 54],
    [14, 40],
    [18, 400],
    [22, 425],
    [34, bmp.length - 54],
  ] as const)
    view.setUint32(offset, value, true);
  view.setUint16(26, 1, true);
  view.setUint16(28, 24, true);
  bmp.fill(128, 54);
  const chunks: string[] = [];
  for (let i = 0; i < bmp.length; i += 8192)
    chunks.push(String.fromCharCode(...bmp.subarray(i, i + 8192)));
  const file = { mimeType: "image/bmp", data: btoa(chunks.join("")) };
  const batch = Array.from({ length: 4 }, () => file);
  const wire = JSON.stringify({ ...input, images: batch });
  expect(wire.length).toBeGreaterThan(MAX_CLIENT_FRAME_CHARACTERS);
  const parsed = parseClientCommand(wire);
  if (parsed.type !== "prompt.submit") throw new Error("Expected image submission");
  const parts = await new ChatImages().fit(parsed.images!, fitLimits());
  expect(parts).toHaveLength(4);
  for (const image of parts) {
    const output = Uint8Array.from(atob(image.data), (c) => c.charCodeAt(0));
    expect(raster(output)).toEqual({ mimeType: image.mimeType, width: 400, height: 425 });
  }
});
