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
