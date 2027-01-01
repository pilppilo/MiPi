/**
 * A bot's colors from its hue (MIPI-225). Eight hues are colors the owner approved, each a column of `avatars.webp`.
 * Any other hue lies between two of six anchors around the wheel: its tokens are mixed from theirs, and its body is
 * drawn as both of their pictures, each turned to the hue, the second faded in by how far along it is. So no color
 * jumps as the slider moves, and every hue saved before this keeps its number.
 */

/** Hue, saturation and lightness: how a token is mixed. */
type Tone = readonly [saturation: number, lightness: number];

interface BotColor {
  readonly name: string;
  readonly hue: number;
  readonly bubble: string;
  readonly action: string;
  readonly ink: string;
  readonly textOnLight: string;
  readonly tones: {
    readonly bubble: Tone;
    readonly action: Tone;
    readonly ink: Tone;
    readonly textOnLight: Tone;
  };
}

/** In the column order of `avatars.webp`. */
export const BOT_COLORS = [
  {
    name: "Jade",
    hue: 159,
    bubble: "#c2e8da",
    action: "#63c2a0",
    ink: "#062a20",
    textOnLight: "#125240",
    tones: { bubble: [45.2, 83.5], action: [43.8, 57.5], ink: [75, 9.4], textOnLight: [64, 19.6] },
  },
  {
    name: "Sky",
    hue: 201,
    bubble: "#c6e1ef",
    action: "#7db4d2",
    ink: "#0b2a3b",
    textOnLight: "#1f5472",
    tones: {
      bubble: [56.2, 85.7],
      action: [48.6, 65.7],
      ink: [68.6, 13.7],
      textOnLight: [57.2, 28.4],
    },
  },
  {
    name: "Rose",
    hue: 345,
    bubble: "#f1d1da",
    action: "#d898a8",
    ink: "#3c1423",
    textOnLight: "#74344a",
    tones: {
      bubble: [53.3, 88.2],
      action: [45.1, 72.2],
      ink: [50, 15.7],
      textOnLight: [38.1, 32.9],
    },
  },
  {
    name: "Straw",
    hue: 46,
    bubble: "#f9e8b4",
    action: "#efcf6a",
    ink: "#3b2606",
    textOnLight: "#9a6614",
    tones: {
      bubble: [85.2, 84.1],
      action: [80.6, 67.6],
      ink: [81.5, 12.7],
      textOnLight: [77, 34.1],
    },
  },
  {
    name: "Sand",
    hue: 36,
    bubble: "#efe5d6",
    action: "#dccbb2",
    ink: "#33271a",
    textOnLight: "#84694a",
    tones: {
      bubble: [43.9, 88.8],
      action: [37.5, 78],
      ink: [32.5, 15.1],
      textOnLight: [28.2, 40.4],
    },
  },
  {
    name: "Lilac",
    hue: 247,
    bubble: "#dbd7f3",
    action: "#aaa3dc",
    ink: "#1c1840",
    textOnLight: "#453d85",
    tones: {
      bubble: [53.8, 89.8],
      action: [44.9, 75.1],
      ink: [45.5, 17.3],
      textOnLight: [37.1, 38],
    },
  },
  {
    name: "Clay",
    hue: 17,
    bubble: "#f4cfc0",
    action: "#d98a6a",
    ink: "#3a1408",
    textOnLight: "#7a3018",
    tones: {
      bubble: [70.3, 85.5],
      action: [59.4, 63.3],
      ink: [75.8, 12.9],
      textOnLight: [67.1, 28.6],
    },
  },
  {
    name: "Slate",
    hue: 211,
    bubble: "#d5dce3",
    action: "#97a3b0",
    ink: "#151b23",
    textOnLight: "#3b4654",
    tones: { bubble: [20, 86.3], action: [13.7, 64.1], ink: [25, 11], textOnLight: [17.5, 28] },
  },
] as const satisfies readonly BotColor[];

/** MiPi's own hue. */
export const JADE = 159;

/** Clay, straw, jade, sky, lilac, rose: columns of the sheet, in the order of their hues. */
const ANCHORS = [6, 3, 0, 1, 5, 2] as const;

/** Grayer than the hues beside them, so they are quick picks only and the slider steps over them. */
const QUICK_ONLY: ReadonlySet<number> = new Set([36, 211]);

/** One picture of a body: a column of the sheet, turned to the bot's hue. */
export interface BodyLayer {
  readonly column: number;
  readonly turn: number;
  readonly opacity: number;
}

export interface ColorsOfHue {
  /** Behind the owner's messages. */
  readonly bubble: string;
  /** Send, Stop and the main button of a card or sheet. On a dark page also links, focus rings and small text. */
  readonly action: string;
  /** Text and icons on `bubble` and `action`, and the eyes. */
  readonly ink: string;
  /** Links, focus rings and small text on a light page, where `action` is too faint to read. */
  readonly textOnLight: string;
  /** The body's pictures, bottom first: one for an approved color, two between them. */
  readonly layers: readonly BodyLayer[];
}

const hsl = (hue: number, [saturation, lightness]: Tone): string =>
  `hsl(${hue} ${saturation.toFixed(1)}% ${lightness.toFixed(1)}%)`;

/** Relative luminance (WCAG). */
function luminance(hue: number, [saturation, lightness]: Tone): number {
  const l = lightness / 100;
  const spread = (saturation / 100) * Math.min(l, 1 - l);
  const channel = (offset: number): number => {
    const k = (offset + hue / 30) % 12;
    const value = l - spread * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(0) + 0.7152 * channel(8) + 0.0722 * channel(4);
}

/** Yellows and greens are light for their lightness: darkened until they read on white, a little over the 4.5:1 of AA. */
function readableOnWhite(hue: number, [saturation, lightness]: Tone): Tone {
  let l = lightness;
  while (1.05 / (luminance(hue, [saturation, l]) + 0.05) < 4.6) l -= 1;
  return [saturation, l];
}

export function colorsOf(hue: number): ColorsOfHue {
  const own = BOT_COLORS.findIndex((color) => color.hue === hue);
  if (own !== -1) {
    const { bubble, action, ink, textOnLight } = BOT_COLORS[own]!;
    return { bubble, action, ink, textOnLight, layers: [{ column: own, turn: 0, opacity: 1 }] };
  }
  // The last anchor at or before the hue, round the wheel: hues below clay lie between rose and clay.
  let index = ANCHORS.findLastIndex((column) => BOT_COLORS[column].hue <= hue);
  if (index === -1) index = ANCHORS.length - 1;
  const first = ANCHORS[index]!;
  const second = ANCHORS[(index + 1) % ANCHORS.length]!;
  const from = BOT_COLORS[first];
  const to = BOT_COLORS[second];
  const span = (to.hue - from.hue + 360) % 360;
  const along = (hue - from.hue + 360) % 360;
  const mix = along / span;
  const mixed = (token: keyof BotColor["tones"]): Tone => {
    const [s0, l0] = from.tones[token];
    const [s1, l1] = to.tones[token];
    return [s0 + (s1 - s0) * mix, l0 + (l1 - l0) * mix];
  };
  const tone = (token: keyof BotColor["tones"]): string => hsl(hue, mixed(token));
  return {
    bubble: tone("bubble"),
    action: tone("action"),
    ink: tone("ink"),
    textOnLight: hsl(hue, readableOnWhite(hue, mixed("textOnLight"))),
    layers: [
      { column: first, turn: along, opacity: 1 },
      { column: second, turn: along - span, opacity: mix },
    ],
  };
}

/** The slider's hue, moved on past sand's and slate's numbers the way it was going, so an arrow key never sticks. */
export const sliderHue = (value: number, before: number): number =>
  QUICK_ONLY.has(value) ? (value < before ? value - 1 : value + 1) : value;
