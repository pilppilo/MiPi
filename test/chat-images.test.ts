import { GO_MODELS_URL } from "../src/extensions/optional/opencode-go/models.ts";
import { admitChecked, checkInbox, FULL } from "../src/agent/admission.ts";
import { expect, it, vi } from "vitest";
import { createModels } from "@earendil-works/pi-ai/models";
import { goModels } from "../src/agent/pi/models.ts";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { type Op, applyImmutable } from "@earendil-works/chord/delta";
import { createHarnessOptions } from "../src/agent/composition.ts";
import {
  GenerationTask,
  defineExtension,
  hook,
  type ConversationView,
  Harness,
  createRegistry,
} from "@earendil-works/pi-durable";
import {
  ChatImages,
  display,
  displayOps,
  checkActive,
  ImageUploadsBusy,
} from "../src/agent/chat-images.ts";
import { ToolImages } from "../src/agent/tool-images.ts";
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
  expect(parseClientCommand(valid.replace('"images"', '"\\u0069mages"')).type).toBe(
    "prompt.submit",
  );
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
  for (const tag of ["tEXt", "iTXt", "eXIf", "zTXt"])
    expect(cleanRaster(chunk(tag), part.mimeType)).toEqual(bytes);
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

it("keeps streamed content and projected entry splices in a folded delta", () => {
  const row = { model: [{ role: "user", content: [part] }] };
  const livePath = ["docs", "pi.live", "generation", "partial", "content"] as const;
  const start = {
    docs: { "pi.live": { generation: { partial: { content: [] } } } },
    entries: [row, row],
  };
  const live: Op = ["s", livePath, [{ type: "text", text: "streamed" }]];
  const ops: Op[] = [live, ["p", ["entries"], 2, 0, [row, row, row]], ["p", ["entries"], 0, 3, []]];
  const next = applyImmutable(start, ops);
  const projected = displayOps(ops, next as unknown as ConversationView);
  expect(projected).toEqual([live, display(ops[1]), ops[2]]);
  expect(applyImmutable(display(start), projected)).toEqual(display(next));
  expect(JSON.stringify(projected)).not.toContain(png);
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
  const fetchSpy = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (url) =>
      url === GO_MODELS_URL
        ? Response.json({ data: [{ id: env.MIPI_MODEL }, { id: "deepseek-v4-pro" }] })
        : new Response("offline", { status: 400 }),
    );
  const stub = env.AGENT.getByName(env.MIPI_OWNER);
  await runInDurableObject(stub, async (instance) => {
    // Isolate the lane override to this test object. Never call a live model.
    const object = instance as unknown as { env: Env };
    object.env = { ...object.env, MIPI_ENV: "staging" };
  });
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
    // Larger than a text frame but within the image ceiling. This connection must remain usable.
    socket.send(
      JSON.stringify({
        ...input,
        conversationId: view.conversationId,
        images: Array(5).fill({ ...part, data: "A".repeat(140000) }),
      }),
    );
    expect(await next("command.result")).toMatchObject({
      ok: false,
      requestId: input.requestId,
      error: { code: "command_failed", message: "Send one to four images." },
    });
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
    socket.send(
      JSON.stringify({
        type: "conversation.open",
        requestId: "resume-at-image",
        conversationId: view.conversationId,
        from: result.placement,
      }),
    );
    const resumed = await next("conversation.view");
    expect(resumed.view.entries[0]?.id).toBe(result.placement);
    expect(await next("command.result")).toMatchObject({ ok: true, requestId: "resume-at-image" });
    const url =
      "https://example.com/api/conversations/" +
      view.conversationId +
      "/entries/" +
      result.placement +
      "/images/0/4";
    const response = await worker.fetch(withSpikeToken(url), env);
    expect(response.status).toBe(200);
    const wrongMethod = await worker.fetch(withSpikeToken(url, { method: "POST" }), env);
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get("Allow")).toBe("GET");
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
    socket.send(
      JSON.stringify({
        type: "conversation.configure",
        conversationId: view.conversationId,
        requestId: "switch",
        model: { provider: "opencode-go", modelId: "deepseek-v4-pro" },
      }),
    );
    expect(await next("command.result")).toMatchObject({ ok: true });
    socket.send(
      JSON.stringify({
        ...input,
        conversationId: view.conversationId,
        requestId: "refused",
        images: [part],
      }),
    );
    const refusal = await next("command.result");
    expect(refusal.ok).toBe(false);
    expect(JSON.stringify(refusal)).toContain("can't read images");
    expect((await worker.fetch(withSpikeToken(url), env)).status).toBe(200);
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

it("replays queue edits, placement, trims and snapshot replacement without image data", () => {
  const initial = { docs: { "pi.inbox": { items: [] } }, entries: [] };
  let raw = initial,
    projected = display(raw);
  const path = ["docs", "pi.inbox", "items"] as const;
  const row = { content: [part] };
  const revisions: Op[][] = [
    [["p", path, 0, 0, [row]]],
    [["s", [...path, 0, "content"], [part, part]]],
    [
      ["p", path, 0, 1, []],
      ["p", ["entries"], 0, 0, [row, row]],
    ],
    [["p", ["entries"], 0, 1, []]],
    [["d", ["docs", "pi.inbox"]]],
    [["r", { ...initial, entries: [row] }]],
  ];
  for (const ops of revisions) {
    raw = applyImmutable(raw, ops);
    const delta = displayOps(ops, raw as unknown as ConversationView);
    expect(JSON.stringify(delta)).not.toContain(png);
    projected = applyImmutable(projected, delta);
    expect(projected).toEqual(display(raw));
  }
});

it("separates large text from image bytes and provider wrappers", async () => {
  const models = createModels();
  models.setProvider(fauxProvider().provider);
  const model = models.getModel("faux", "faux-1")!;
  const spy = vi.spyOn(models, "streamSimple").mockImplementation(() => {
    throw new Error("dispatch reached");
  });
  const text = "x".repeat(5 * 1024 * 1024);
  expect(() =>
    guardImages(models).streamSimple(model, {
      messages: [
        { role: "user", timestamp: 1, content: [part] },
        { role: "user", timestamp: 2, content: text },
      ],
    }),
  ).toThrow("dispatch reached");
  const payload = spy.mock.calls[0]![2]!.onPayload!;
  await expect(payload({ text, images: [part] }, model)).resolves.toBeUndefined();
  const data = "A".repeat(MAX_ACTIVE + 4);
  for (const block of [
    { type: "image_url", image_url: { url: "data:image/png;base64," + data } },
    { type: "image", source: { type: "base64", data } },
    { inlineData: { data } },
    { ...part, extra: text },
  ]) {
    await expect(payload({ content: [block] }, model)).rejects.toThrow(/budget/);
  }
});

it.each([
  { type: "image_url", image_url: { url: "data:image/png;base64," + png } },
  { type: "input_image", image_url: "data:image/png;base64," + png },
])("reports only the prepared JSON byte counts for $type", async (image) => {
  const models = createModels();
  models.setProvider(fauxProvider().provider);
  const model = models.getModel("faux", "faux-1")!;
  const stream = vi.spyOn(models, "streamSimple").mockImplementation(() => {
    throw new Error("dispatch reached");
  });
  const diag = { emit: vi.fn() };
  const body = { content: [image], label: "é" };
  expect(() =>
    guardImages(models, diag).streamSimple(
      model,
      { messages: [{ role: "user", content: [part], timestamp: 1 }] },
      { onPayload: () => body },
    ),
  ).toThrow("dispatch reached");
  const onPayload = stream.mock.calls[0]![2]!.onPayload!;
  await expect(onPayload({ content: [] }, model)).resolves.toBe(body);
  expect(diag.emit).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      kind: "chat.images.dispatch",
      detail: {
        model: model.id,
        api: model.api,
        imageCount: 1,
        messageImageBytes: png.length,
        payloadDataBytes: png.length,
        payloadEnvelopeBytes: new TextEncoder().encode(JSON.stringify(image)).length - png.length,
        serializedPayloadBytes: new TextEncoder().encode(JSON.stringify(body)).length,
      },
    }),
  );
});

it.each(["throw", "replace"])(
  "guards composed generation when beforeRequest runs in %s mode",
  async (mode) => {
    await inObject(async (storage) => {
      const models = createModels();
      models.setProvider(fauxProvider().provider);
      const simple = vi.spyOn(models, "streamSimple");
      const stream = vi.spyOn(models, "stream");
      const big = { ...part, data: "A".repeat(MAX_ACTIVE + 4) };
      let calls = 0;
      const name = "probe-images";
      const pi = defineExtension({
        name,
        hooks: [
          hook(GenerationTask, {
            beforeRequest: () => {
              calls++;
              if (mode === "throw") throw new Error("intentional hook error");
              return { messages: [{ role: "user", timestamp: 1, content: [big] }] };
            },
          }),
        ],
      });
      const options = createHarnessOptions({
        models,
        model: { provider: "faux", modelId: "faux-1" },
        extensions: [{ name, tier: "builtin", pi }],
      });
      const harness = await Harness.open(await storage(), options, ctx);
      try {
        const root = await harness.root(ctx);
        const submission = await root.submit(
          { type: "input", content: [mode === "throw" ? big : part] },
          ctx,
        );
        await submission.wait(ctx);
        expect(calls).toBeGreaterThan(0);
        expect(simple).not.toHaveBeenCalled();
        expect(stream).not.toHaveBeenCalled();
      } finally {
        await harness.close(ctx);
      }
    });
  },
);

it("counts retained tail images after a head change and frees them after reset", async () => {
  await inObject(async (storage) => {
    const harness = await Harness.open(
      await storage(),
      { models: createModels(), registry: createRegistry() },
      ctx,
    );
    try {
      const root = await harness.root(ctx);
      for (let i = 0; i < 2; i++)
        await root.submit(
          {
            type: "write",
            entry: { kind: "test.image", model: [{ role: "user", timestamp: 1, content: [part] }] },
          },
          ctx,
        );
      const head = await harness.commit((tx) => tx.latestEntryId(root.id), ctx);
      await root.submit({ type: "write", entry: { kind: "test.compaction", head: head! } }, ctx);
      await harness.commit(async (tx) => {
        await checkActive(tx, root.id, MAX_ACTIVE - png.length);
        await expect(checkActive(tx, root.id, MAX_ACTIVE)).rejects.toThrow(FULL);
      }, ctx);
      await root.reset(undefined, ctx);
      await harness.commit((tx) => checkActive(tx, root.id, MAX_ACTIVE), ctx);
    } finally {
      await harness.close(ctx);
    }
  });
});

it("serializes two competing admissions against the final image allowance", async () => {
  await inObject(async (storage) => {
    const harness = await Harness.open(
      await storage(),
      { models: createModels(), registry: createRegistry() },
      ctx,
    );
    try {
      const root = await harness.root(ctx);
      const entry = (data: string) => ({
        kind: "test.image",
        model: [{ role: "user" as const, timestamp: 1, content: [{ ...part, data }] }],
      });
      await root.submit({ type: "write", entry: entry("A".repeat(MAX_ACTIVE - png.length)) }, ctx);
      const competing = () =>
        harness.commit(async (tx) => {
          await checkActive(tx, root.id, png.length);
          await admitChecked(root, tx, { type: "write", entry: entry(png) });
        }, ctx);
      const settled = await Promise.allSettled([competing(), competing()]);
      expect(settled.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(settled).toContainEqual({ status: "rejected", reason: new Error(FULL) });
      await harness.commit((tx) => checkActive(tx, root.id, 0), ctx);
    } finally {
      await harness.close(ctx);
    }
  });
});
it("projects repeated large pages in one SQLite transaction", async () => {
  await inObject(async (storage) => {
    const harness = await Harness.open(
      await storage(),
      { models: createModels(), registry: createRegistry() },
      ctx,
    );
    try {
      const root = await harness.root(ctx);
      const content = [{ ...part, data: "A".repeat(512 * 1024) }];
      for (let i = 0; i < 20; i++)
        await root.submit(
          {
            type: "write",
            entry: { kind: "test.image", model: [{ role: "user", timestamp: 1, content }] },
          },
          ctx,
        );
      await harness.commit(async (tx) => {
        // 160 MiB cumulative reads. This checks completion, not the peak heap.
        for (let i = 0; i < 16; i++) {
          const page = await projectedPage(tx, { conversationId: root.id }, 20, undefined, display);
          expect(page.items).toHaveLength(20);
          expect(JSON.stringify(page.items).length).toBeLessThan(10000);
        }
      }, ctx);
    } finally {
      await harness.close(ctx);
    }
  });
}, 20000);

it.each([
  ["busy", new ImageUploadsBusy()],
  ["invalid", new Error("Invalid image data.")],
] as const)("reports a %s fitter failure as that reason", async (reason, failure) => {
  // Contention is a retryable wait, not bad image bytes, so the model is told which one it hit.
  const fitter = {
    fitTool: () => Promise.reject(failure),
  } as unknown as ChatImages;
  const conversationId = 1 as Parameters<ToolImages["checkActive"]>[1];
  const commit = vi.fn();
  const result = await new ToolImages(fitter).prepare(
    {
      conversationId,
      model: { ...goModels()[0]!, input: ["text", "image"] },
      images: [{ data: "AAAA" }],
    },
    { taskId: 1, conversationId, commit } as unknown as Parameters<ToolImages["prepare"]>[1],
    ctx,
  );
  expect(result).toMatchObject({ kind: "omitted", reason });
  expect(commit).not.toHaveBeenCalled();
});
