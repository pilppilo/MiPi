import type { ModelPayloadTransform } from "../../../agent/pi/models.ts";
import { bytesToHex } from "@noble/hashes/utils.js";

// pi-ledger L21: OpenCode's Muse route requires an end-user identifier separate from its session header.
export function openCodeModelPayload(ownerId: string): ModelPayloadTransform {
  let identifier: Promise<string> | undefined;
  return async (payload, model) => {
    const baseUrl = model.baseUrl.replace(/\/+$/, "");
    if (
      model.api !== "openai-responses" ||
      !model.id.startsWith("muse-") ||
      (baseUrl !== "https://opencode.ai/inference/go/openai/v1" &&
        baseUrl !== "https://opencode.ai/inference/openai/v1") ||
      typeof payload !== "object" ||
      payload === null
    )
      return undefined;

    // Inspect the untyped wire payload after any caller-supplied transform.
    if (
      "safety_identifier" in payload &&
      typeof payload.safety_identifier === "string" &&
      payload.safety_identifier.trim() !== ""
    )
      return undefined;

    identifier ??= crypto.subtle
      .digest("SHA-256", new TextEncoder().encode("MiPi OpenCode owner:" + ownerId))
      .then((digest) => bytesToHex(new Uint8Array(digest)));
    return { ...payload, safety_identifier: await identifier };
  };
}
