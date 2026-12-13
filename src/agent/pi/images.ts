import type { Api, Model } from "@earendil-works/pi-ai";
import { MAX_IMAGE, MAX_SIDE } from "../../lib/chat-images.ts";
export { createCloudflarePiImages } from "@earendil-works/pi-durable/images/pi-images/cloudflare";
export { fitImage } from "@earendil-works/pi-durable/images/fit";
export type { ImageContent } from "@earendil-works/pi-ai";

// pi-ledger L23: mirror the per-field defaults of imageLimits without importing the tools barrel.
export function fitLimits(model?: Pick<Model<Api>, "inputLimits">) {
  const resize = model?.inputLimits?.images?.resize;
  return {
    maxWidth: Math.min(MAX_SIDE, resize?.maxWidth ?? 2000),
    maxHeight: Math.min(MAX_SIDE, resize?.maxHeight ?? 2000),
    maxBytes: Math.min(MAX_IMAGE, resize?.maxBytes ?? 4.5 * 1024 * 1024),
  };
}

// Count provider-specific image blocks, leaving the model's text window independent.
export function imagePayloadSize(payload: unknown) {
  let dataBytes = 0,
    envelopeBytes = 0;
  function visit(value: unknown) {
    if (!value || typeof value !== "object") return;
    const item = value as Record<string, unknown>;
    const url =
      typeof item.image_url === "string"
        ? item.image_url
        : (item.image_url as { url?: unknown } | undefined)?.url;
    const source = item.source as { type?: unknown; data?: unknown } | undefined;
    const inline = (item.inlineData ?? item.inline_data) as { data?: unknown } | undefined;
    const data =
      (item.type === "image_url" || item.type === "input_image") &&
      typeof url === "string" &&
      url.startsWith("data:image/")
        ? url.slice(url.indexOf(",") + 1)
        : item.type === "image" && source?.type === "base64"
          ? source.data
          : item.type === "image"
            ? item.data
            : inline?.data;
    if (typeof data === "string") {
      dataBytes += data.length;
      envelopeBytes += new TextEncoder().encode(JSON.stringify(item)).length - data.length;
      return;
    }
    for (const nested of Object.values(item)) visit(nested);
  }
  visit(payload);
  return { dataBytes, envelopeBytes };
}
