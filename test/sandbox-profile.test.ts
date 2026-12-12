import { it, expect } from "vitest";
import {
  encryptProfile,
  decryptProfile,
  MAX_PROFILE_ARCHIVE_BYTES,
} from "../src/extensions/optional/cloudflare-sandbox/profile.ts";
const key = new Uint8Array(32).fill(1);
const next = new Uint8Array(32).fill(2);
const input = (bytes: Uint8Array) => new Response(bytes).body!;
async function collect(write: (stream: WritableStream<Uint8Array>) => Promise<void>) {
  const pipe = new IdentityTransformStream();
  const [body] = await Promise.all([
    new Response(pipe.readable).arrayBuffer(),
    write(pipe.writable),
  ]);
  return new Uint8Array(body);
}
const seal = (data: Uint8Array, raw = key, size = data.length) =>
  collect((out) => encryptProfile(input(data), size, "owner", raw, out, Promise.resolve(0)));
const open = (data: Uint8Array, raw = key, old?: Uint8Array, path = "owner") =>
  collect((out) => decryptProfile(input(data), path, raw, old, out));
it("restores multiple frames with the previous key and rewrites under the new key", async () => {
  const data = new Uint8Array(1048600).fill(9);
  const saved = await seal(data);
  const restored = await open(saved, next, key);
  expect(restored.length).toBe(data.length);
  expect(restored.every((b) => b === 9)).toBe(true);
  const rotated = await seal(restored, next);
  await expect(open(rotated)).rejects.toThrow();
  expect((await open(rotated, next)).length).toBe(data.length);
});
it("rejects wrong owners, tampering, truncation, extra bytes and reordered frames", async () => {
  const saved = await seal(new Uint8Array(2097152));
  await expect(open(saved, key, undefined, "other")).rejects.toThrow();
  for (const offset of [5, 21, 26, 40, saved.length - 1]) {
    const copy = saved.slice();
    copy[offset] ^= 1;
    await expect(open(copy)).rejects.toThrow();
  }
  await expect(open(saved.slice(0, -1))).rejects.toThrow();
  const extra = new Uint8Array(saved.length + 1);
  extra.set(saved);
  await expect(open(extra)).rejects.toThrow();
  const mid = 25 + 1048576 + 20;
  const swapped = saved.slice();
  swapped.set(saved.subarray(mid), 25);
  swapped.set(saved.subarray(25, mid), mid);
  await expect(open(swapped)).rejects.toThrow();
});
it("bounds both archive directions", async () => {
  const data = new Uint8Array(10);
  await expect(seal(data, key, MAX_PROFILE_ARCHIVE_BYTES + 1)).rejects.toThrow();
  const saved = await seal(data);
  new DataView(saved.buffer).setUint32(21, MAX_PROFILE_ARCHIVE_BYTES + 1);
  await expect(open(saved)).rejects.toThrow();
});

it("accepts one exact chunk and rejects an unsuccessful archive process", async () => {
  const data = new Uint8Array(1024 * 1024).fill(4);
  const result = await open(await seal(data));
  expect(result.length).toBe(data.length);
  expect(result.every((b) => b === 4)).toBe(true);
  await expect(
    collect((out) =>
      encryptProfile(input(data), data.length, "owner", key, out, Promise.resolve(1)),
    ),
  ).rejects.toThrow();
});
it("cancels unread input and releases locks on invalid framing", async () => {
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(32));
    },
    cancel() {
      cancelled = true;
    },
  });
  await expect(
    decryptProfile(stream, "owner", key, undefined, new WritableStream()),
  ).rejects.toThrow();
  expect(cancelled).toBe(true);
  expect(stream.locked).toBe(false);
});
