import { it, expect, vi } from "vitest";
import { raster, cleanRaster } from "../src/lib/chat-images.ts";
import { ChatImages } from "../src/agent/chat-images.ts";
import { createCloudflarePiImages } from "../src/agent/pi/image-fitter.ts";
import { fitLimits } from "../src/agent/pi/images.ts";

const ascii = (s: string) => Array.from(s, (c) => c.charCodeAt(0));
const decode = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const encode = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const le = (n: number) => [n & 255, (n >>> 8) & 255];
const u32 = (n: number) => [...le(n), ...le(n >>> 16)];
const chunk = (kind: string, data: number[]) => [
  ...ascii(kind),
  ...u32(data.length),
  ...data,
  ...(data.length % 2 ? [0] : []),
];
const webp = (...chunks: number[][]) => {
  const body = [...ascii("WEBP"), ...chunks.flat()];
  return new Uint8Array([...ascii("RIFF"), ...u32(body.length), ...body]);
};
const vp8 = (w: number, h: number) => chunk("VP8 ", [0, 0, 0, 157, 1, 42, ...le(w), ...le(h)]);
const vp8x = (w: number, h: number, flags = 0) =>
  chunk("VP8X", [flags, 0, 0, 0, ...u32(w - 1).slice(0, 3), ...u32(h - 1).slice(0, 3)]);
const gifFrame = [44, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 68, 1, 0];
const gif = (w: number, h: number, extra: number[] = []) =>
  new Uint8Array([
    ...ascii("GIF89a"),
    ...le(w),
    ...le(h),
    128,
    0,
    0,
    0,
    0,
    0,
    255,
    255,
    255,
    ...gifFrame,
    ...extra,
    59,
  ]);
function bmp(w: number, h: number, dib: number) {
  const b = new Uint8Array(14 + dib);
  b.set([66, 77]);
  b.set(u32(dib), 14);
  b.set(dib === 12 ? [...le(w), ...le(h)] : [...u32(w), ...u32(-h)], 18);
  return b;
}
const jpeg = (w: number, h: number, marker: number) =>
  new Uint8Array([
    255,
    216,
    255,
    1,
    255,
    marker,
    0,
    11,
    8,
    ...le(h).reverse(),
    ...le(w).reverse(),
    1,
    1,
    17,
    0,
    255,
    217,
  ]);

const cases: Record<string, (w: number, h: number) => Uint8Array> = {
  JPEG: (w, h) => jpeg(w, h, 192),
  "progressive JPEG": (w, h) => jpeg(w, h, 194),
  GIF: gif,
  VP8: (w, h) => webp(vp8(w, h)),
  VP8L: (w, h) => webp(chunk("VP8L", [47, ...u32((w - 1) | ((h - 1) << 14))])),
  VP8X: (w, h) => webp(vp8x(w, h), vp8(1, 1)),
};
for (const dib of [12, 40, 52, 56, 108, 124]) cases["BMP " + dib] = (w, h) => bmp(w, h, dib);
it.each(Object.keys(cases))("bounds both raster axes and rejects truncated %s", (name) => {
  const make = cases[name]!;
  expect(() => raster(make(2560, 2560))).not.toThrow();
  for (const n of [2561, 0]) {
    expect(() => raster(make(n, 1))).toThrow();
    expect(() => raster(make(1, n))).toThrow();
  }
  expect(() => raster(make(1, 1).slice(0, 13))).toThrow();
});
it("rejects animated formats and removes extensions after the only GIF frame", async () => {
  expect(() => raster(gif(1, 1, gifFrame))).toThrow();
  expect(() => raster(webp(vp8x(1, 1, 2), vp8(1, 1)))).toThrow();
  expect(() => raster(webp(vp8(1, 1), chunk("ANMF", [])))).toThrow();
  const dirty = gif(1, 1, [
    33,
    254,
    3,
    65,
    66,
    67,
    0,
    33,
    255,
    11,
    ...ascii("XMP DataXMP"),
    1,
    66,
    0,
  ]);
  expect(cleanRaster(dirty, "image/gif")).toEqual(gif(1, 1));
  const [result] = await new ChatImages().fit(
    [{ mimeType: "image/gif", data: encode(dirty) }],
    fitLimits(),
  );
  expect(result?.data).toBe(encode(gif(1, 1)));
});
it("repairs WebP RIFF length, padding and VP8X flags", () => {
  const input = webp(vp8x(1, 1, 12), vp8(1, 1), chunk("EXIF", [1, 2, 3]), chunk("XMP ", [4]));
  expect(cleanRaster(input, "image/webp")).toEqual(webp(vp8x(1, 1), vp8(1, 1)));
});
it("preserves ICC APP2 and standalone TEM, rejects a dangling JPEG prefix", () => {
  const b = new Uint8Array([
    255,
    216,
    255,
    1,
    255,
    226,
    0,
    16,
    ...ascii("ICC_PROFILE"),
    0,
    1,
    1,
    255,
    217,
  ]);
  expect(cleanRaster(b, "image/jpeg")).toEqual(b);
  expect(() =>
    cleanRaster(new Uint8Array([255, 216, 255, 225, 0, 2, 42, 255, 217]), "image/jpeg"),
  ).toThrow();
  expect(() => cleanRaster(b.slice(0, -1), "image/jpeg")).toThrow();
});

// An untagged 6 by 4 JPEG, with synthetic TIFF orientation and a GPS marker added below.
const original = decode(
  "/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAAEAAYDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD8qqKKKAP/2Q==",
);
it.each([
  [1, 1568, 6, 4],
  [6, 1568, 4, 6],
  [6, 3, 2, 3],
])(
  "strips EXIF orientation %i and checks upright output at %i px",
  async (orientation, max, width, height) => {
    const exif = [
      ...ascii("Exif"),
      0,
      0,
      73,
      73,
      42,
      0,
      8,
      0,
      0,
      0,
      1,
      0,
      18,
      1,
      3,
      0,
      1,
      0,
      0,
      0,
      orientation,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      ...ascii("GPS-private"),
    ];
    const b = new Uint8Array([
      255,
      216,
      255,
      225,
      0,
      exif.length + 2,
      ...exif,
      ...original.slice(2),
    ]);
    const processor = createCloudflarePiImages();
    const spy = vi.spyOn(processor, "prepare");
    const [image] = await new ChatImages(processor).fit(
      [{ mimeType: "image/jpeg", data: encode(b) }],
      { ...fitLimits(), maxWidth: max, maxHeight: max },
    );
    expect(spy).toHaveBeenCalledTimes(2);
    expect(raster(decode(image!.data))).toMatchObject({ width, height });
    expect(atob(image!.data)).not.toMatch(/Exif|GPS-private/);
  },
);
it("stops at the first failure, including a post-strip decoder refusal", async () => {
  const processor = createCloudflarePiImages();
  const spy = vi.spyOn(processor, "prepare").mockResolvedValueOnce(undefined);
  const files = Array.from({ length: 4 }, () => ({
    mimeType: "image/jpeg",
    data: encode(original),
  }));
  await expect(new ChatImages(processor).fit(files, fitLimits())).rejects.toThrow();
  expect(spy).toHaveBeenCalledTimes(1);
  spy.mockResolvedValueOnce(files[0]!).mockResolvedValueOnce(undefined);
  await expect(new ChatImages(processor).fit(files, fitLimits())).rejects.toThrow(/verify/);
  expect(spy).toHaveBeenCalledTimes(3);
});

it("accepts exactly 3 MiB of four fitted JPEGs and rejects the entire larger batch", async () => {
  const input = { mimeType: "image/jpeg", data: encode(original) };
  const files = [input, input, input, input];
  const real = createCloudflarePiImages();
  const jpeg = atob(input.data);
  for (const extra of [0, 3]) {
    let calls = 0;
    const processor: typeof real = {
      prepare: async (b, m, l) => {
        if (++calls % 2 === 0) return real.prepare(b, m, l);
        // JPEG marker fill bytes keep the pixel stream unchanged.
        return {
          ...input,
          data: btoa(
            jpeg.slice(0, -2) +
              "\xff".repeat(
                589824 - cleanRaster(original, "image/jpeg").length + (calls === 1 ? extra : 0),
              ) +
              jpeg.slice(-2),
          ),
        };
      },
    };
    const result = new ChatImages(processor).fit(files, fitLimits());
    if (extra) await expect(result).rejects.toThrow(/too large/);
    else expect((await result).reduce((n, p) => n + p.data.length, 0)).toBe(3 * 1024 * 1024);
  }
});
