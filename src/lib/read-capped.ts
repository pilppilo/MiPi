/**
 * A response body read up to a limit (moved from `src/agent/outbound.ts`, MIPI-93). No Pi imports: core, the model
 * seam and extensions all use it.
 */

/** A response body, read up to `limit` bytes; the rest is cancelled. */
export async function readCapped(
  response: Response,
  limit: number,
): Promise<{ readonly bytes: Uint8Array; readonly cut: boolean }> {
  if (response.body === null) return { bytes: new Uint8Array(), cut: false };
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  let cut = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.byteLength > limit) {
      // More than the limit: keep what fits, and stop the download.
      parts.push(value.subarray(0, limit - size));
      size = limit;
      cut = true;
      await reader.cancel().catch(() => undefined);
      break;
    }
    parts.push(value);
    size += value.byteLength;
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return { bytes, cut };
}
