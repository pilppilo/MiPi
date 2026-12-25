import { describe, expect, it } from "vitest";
import { BOT_COLOURS, coloursOf, sliderHue } from "../src/client/bot-colours.ts";

/** Relative luminance of `#rrggbb` or `hsl(h s% l%)` (WCAG). */
function luminance(colour: string): number {
  const linear = (v: number): number => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  const hsl = /^hsl\((\d+) ([\d.]+)% ([\d.]+)%\)$/.exec(colour);
  let rgb: number[];
  if (hsl === null) {
    rgb = [1, 3, 5].map((at) => Number.parseInt(colour.slice(at, at + 2), 16) / 255);
  } else {
    const [h, s, l] = [Number(hsl[1]), Number(hsl[2]) / 100, Number(hsl[3]) / 100];
    rgb = [0, 8, 4].map((n) => {
      const k = (n + h / 30) % 12;
      return l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    });
  }
  expect(rgb.every(Number.isFinite)).toBe(true);
  return 0.2126 * linear(rgb[0]!) + 0.7152 * linear(rgb[1]!) + 0.0722 * linear(rgb[2]!);
}
const contrast = (a: string, b: string): number => {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};

describe("a bot's colours (MIPI-225)", () => {
  it("gives each approved hue its own colours and one picture, unturned", () => {
    BOT_COLOURS.forEach(({ hue, action, bubble, ink }, column) => {
      expect(coloursOf(hue)).toEqual({
        action,
        bubble,
        ink,
        layers: [{ column, turn: 0, opacity: 1 }],
      });
    });
    expect(BOT_COLOURS.map(({ hue }) => hue)).toEqual([159, 201, 345, 46, 36, 247, 17, 211]);
  });

  it("keeps the ink readable on every hue, with both pictures turned to that hue", () => {
    for (let hue = 0; hue < 360; hue++) {
      const { action, bubble, ink, layers } = coloursOf(hue);
      expect(contrast(ink, bubble), `ink on bubble at ${hue}`).toBeGreaterThan(10);
      expect(contrast(ink, action), `ink on action at ${hue}`).toBeGreaterThan(5.5);
      for (const { column, turn, opacity } of layers) {
        expect((BOT_COLOURS[column]!.hue + turn + 720) % 360).toBe(hue);
        expect(opacity).toBeGreaterThan(0);
        expect(opacity).toBeLessThanOrEqual(1);
      }
    }
    // Round the wheel, between rose and clay.
    expect(coloursOf(0).layers.map(({ column }) => BOT_COLOURS[column]!.name)).toEqual([
      "Rose",
      "Clay",
    ]);
  });

  it("steps the slider over sand and slate the way it was going, so an arrow key never sticks", () => {
    expect(sliderHue(36, 35)).toBe(37);
    expect(sliderHue(36, 37)).toBe(35);
    expect(sliderHue(211, 210)).toBe(212);
    expect(sliderHue(211, 212)).toBe(210);
    expect(sliderHue(100, 99)).toBe(100);
  });
});
