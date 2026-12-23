/**
 * pi-env's frames (MIPI-153), in Web-standard code: pi-env's own TypeScript client imports `node:*` and can't run in
 * workerd. Every frame is `u32 length | u8 type | u32 id | u32 jsonLength | json | payload`, big-endian, at most
 * 16 MiB. Over a channel, message boundaries mean nothing: the decoder takes bytes as they come.
 *
 * pi-ledger L25: pi-env's wire protocol 1 (`packages/env/docs/protocol.md`, pi-env 1.11.0).
 */

export const FRAME = {
  request: 1,
  result: 2,
  error: 3,
  event: 4,
  cancel: 5,
  ping: 6,
} as const;

/** The largest frame either side accepts. */
export const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const HEADER_BYTES = 13;

/** A JSON object: what every frame carries before its payload. */
export type FrameJson = Record<string, unknown>;

export interface Frame {
  readonly type: number;
  readonly id: number;
  readonly json: FrameJson;
  readonly payload: Uint8Array;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** One frame's bytes. */
export function encodeFrame(
  type: number,
  id: number,
  json: FrameJson,
  payload: Uint8Array = new Uint8Array(),
): Uint8Array<ArrayBuffer> {
  const body = encoder.encode(JSON.stringify(json));
  const length = 9 + body.length + payload.length;
  if (length > MAX_FRAME_BYTES) throw new Error("Frame too large");
  const bytes = new Uint8Array(4 + length);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, length);
  view.setUint8(4, type);
  view.setUint32(5, id);
  view.setUint32(9, body.length);
  bytes.set(body, HEADER_BYTES);
  bytes.set(payload, HEADER_BYTES + body.length);
  return bytes;
}

/** Framing the peer broke: the session ends. */
export class FramingError extends Error {}

/** Collects bytes and yields whole frames. */
export class FrameDecoder {
  #buffer = new Uint8Array(0);

  /** Adds bytes and returns every frame now complete. Throws `FramingError` on a broken frame. */
  push(chunk: Uint8Array): Frame[] {
    this.#buffer = concat(this.#buffer, chunk);
    const frames: Frame[] = [];
    while (this.#buffer.length >= 4) {
      const view = new DataView(this.#buffer.buffer, this.#buffer.byteOffset);
      const length = view.getUint32(0);
      if (length < 9 || length > MAX_FRAME_BYTES)
        throw new FramingError("Frame length out of range");
      if (this.#buffer.length < 4 + length) break;
      const type = view.getUint8(4);
      const id = view.getUint32(5);
      const jsonLength = view.getUint32(9);
      if (9 + jsonLength > length) throw new FramingError("JSON length out of range");
      const end = 4 + length;
      const jsonBytes = this.#buffer.subarray(HEADER_BYTES, HEADER_BYTES + jsonLength);
      let json: unknown = {};
      if (jsonLength > 0) {
        try {
          json = JSON.parse(decoder.decode(jsonBytes));
        } catch {
          throw new FramingError("Frame JSON does not parse");
        }
      }
      // The peer's JSON: a trust boundary.
      if (typeof json !== "object" || json === null || Array.isArray(json)) {
        throw new FramingError("Frame JSON is not an object");
      }
      frames.push({
        type,
        id,
        json: json as FrameJson,
        payload: this.#buffer.slice(HEADER_BYTES + jsonLength, end),
      });
      this.#buffer = this.#buffer.slice(end);
    }
    return frames;
  }
}

/** `a` followed by `b`, as one array. */
export function concat(a: Uint8Array, b: Uint8Array): Uint8Array<ArrayBuffer> {
  const joined = new Uint8Array(a.length + b.length);
  joined.set(a, 0);
  joined.set(b, a.length);
  return joined;
}

/**
 * Finds the daemon's sync line `PI-ENV <token>\n` in `bytes`: the index just after it, or -1 while it hasn't come.
 * Anything before it (a login shell's output over SSH) is discarded by the caller.
 */
export function findSync(bytes: Uint8Array, token: string): number {
  const line = encoder.encode(`PI-ENV ${token}\n`);
  outer: for (let start = 0; start + line.length <= bytes.length; start += 1) {
    for (let offset = 0; offset < line.length; offset += 1) {
      if (bytes[start + offset] !== line[offset]) continue outer;
    }
    return start + line.length;
  }
  return -1;
}
