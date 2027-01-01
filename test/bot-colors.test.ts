import { describe, expect, it } from "vitest";
import { BOT_COLORS, colorsOf, sliderHue } from "../src/client/bot-colors.ts";

/** Relative luminance of `#rrggbb` or `hsl(h s% l%)` (WCAG). */
function luminance(color: string): number {
  const linear = (v: number): number => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  const hsl = /^hsl\((\d+) ([\d.]+)% ([\d.]+)%\)$/.exec(color);
  let rgb: number[];
  if (hsl === null) {
    rgb = [1, 3, 5].map((at) => Number.parseInt(color.slice(at, at + 2), 16) / 255);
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

describe("a bot's colors (MIPI-225)", () => {
  it("gives each approved hue its own colors and one picture, unturned", () => {
    BOT_COLORS.forEach(({ hue, action, bubble, ink, textOnLight }, column) => {
      expect(colorsOf(hue)).toEqual({
        action,
        bubble,
        ink,
        textOnLight,
        layers: [{ column, turn: 0, opacity: 1 }],
      });
    });
    expect(BOT_COLORS.map(({ hue }) => hue)).toEqual([159, 201, 345, 46, 36, 247, 17, 211]);
  });

  it("keeps the ink readable on every hue, with both pictures turned to that hue", () => {
    for (let hue = 0; hue < 360; hue++) {
      const { action, bubble, ink, layers } = colorsOf(hue);
      expect(contrast(ink, bubble), `ink on bubble at ${hue}`).toBeGreaterThan(10);
      expect(contrast(ink, action), `ink on action at ${hue}`).toBeGreaterThan(5.5);
      for (const { column, turn, opacity } of layers) {
        expect((BOT_COLORS[column]!.hue + turn + 720) % 360).toBe(hue);
        expect(opacity).toBeGreaterThan(0);
        expect(opacity).toBeLessThanOrEqual(1);
      }
    }
    // Round the wheel, between rose and clay.
    expect(colorsOf(0).layers.map(({ column }) => BOT_COLORS[column]!.name)).toEqual([
      "Rose",
      "Clay",
    ]);
  });

  it("keeps links, focus rings and small text readable at every hue, light and dark (MIPI-226)", () => {
    for (let hue = 0; hue < 360; hue++) {
      const { action, textOnLight } = colorsOf(hue);
      expect(contrast(textOnLight, "#ffffff"), `on white at ${hue}`).toBeGreaterThanOrEqual(4.5);
      // The dark page, and the lightest thing on it: a selected row.
      for (const page of ["#151517", "#1d1d21", "#323237"])
        expect(contrast(action, page), `on ${page} at ${hue}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("steps the slider over sand and slate the way it was going, so an arrow key never sticks", () => {
    expect(sliderHue(36, 35)).toBe(37);
    expect(sliderHue(36, 37)).toBe(35);
    expect(sliderHue(211, 210)).toBe(212);
    expect(sliderHue(211, 212)).toBe(210);
    expect(sliderHue(100, 99)).toBe(100);
  });
});
