import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import {
  GenerationTask,
  Harness,
  createRegistry,
  defineExtension,
  hook,
} from "@earendil-works/pi-durable";
import { createCloudflarePiImages } from "@earendil-works/pi-durable/images/pi-images/cloudflare";
import { fitImage } from "@earendil-works/pi-durable/images/fit";
import { expect, it } from "vitest";
import { ctx, inObject } from "./reminder-agent.ts";

// MIPI-155. A tiny PNG exercises the actual workerd WASM import without a large binary fixture.
const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

it("decodes a PNG and reports a damaged upload as omitted", async () => {
  const processor = createCloudflarePiImages();
  const limits = { maxWidth: 1568, maxHeight: 1568, maxBytes: 1048576 };
  const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0));
  expect((await fitImage(bytes, "image/png", limits, processor)).kind).toBe("fitted");
  expect((await fitImage(bytes.slice(0, 16), "image/png", limits, processor)).kind).toBe("omitted");
});

// A thrown hook cannot serve as a request-size gate. Recheck this assumption on Pi upgrades.
it.each(["throw", "replace"] as const)(
  "beforeRequest (%s) leaves stored images intact",
  async (mode) => {
    await inObject(async (storage) => {
      const models = createModels();
      const fake = fauxProvider();
      const registry = createRegistry();
      const requests: string[] = [];
      fake.setResponses([
        ({ messages }) => {
          requests.push(JSON.stringify(messages));
          return fauxAssistantMessage([fauxText("ok")]);
        },
      ]);
      models.setProvider(fake.provider);
      let sawImage = false;
      const extension = defineExtension({
        name: "image-probe",
        hooks: [
          hook(GenerationTask, {
            beforeRequest: ({ messages }) => {
              sawImage = JSON.stringify(messages).includes(png);
              if (mode === "throw") throw new Error("intentional image probe");
              return { messages: [{ role: "user", content: "image omitted", timestamp: 1 }] };
            },
          }),
        ],
      });
      registry.install(extension);
      const harness = await Harness.open(
        await storage(),
        { models, registry, settings: { extensions: [extension] } },
        ctx,
      );
      try {
        const root = await harness.root(ctx);
        await root.configure({ model: { provider: "faux", modelId: "faux-1" } }, ctx);
        const submission = await root.submit(
          { type: "input", content: [{ type: "image", mimeType: "image/png", data: png }] },
          ctx,
        );
        await submission.wait(ctx);
        expect(sawImage).toBe(true);
        expect(requests).toHaveLength(1);
        expect(requests[0]).toContain(mode === "throw" ? png : "image omitted");
        if (mode === "replace") expect(requests[0]).not.toContain(png);
        expect(JSON.stringify(await root.entries({}, 10, undefined, ctx))).toContain(png);
      } finally {
        await harness.close(ctx);
      }
    });
  },
);
