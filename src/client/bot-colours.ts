/**
 * A bot's colours from its hue (MIPI-225). Eight hues are colours the owner approved, each a column of `avatars.webp`.
 * Any other hue lies between two of six anchors around the wheel: its tokens are mixed from theirs, and its body is
 * drawn as both of their pictures, each turned to the hue, the second faded in by how far along it is. So no colour
 * jumps as the slider moves, and every hue saved before this keeps its number.
 */

/** Hue, saturation and lightness: how a token is mixed. */
type Tone = readonly [saturation: number, lightness: number];

interface BotColour {
  readonly name: string;
  readonly hue: number;
  readonly bubble: string;
  readonly action: string;
  readonly ink: string;
  readonly tones: { readonly bubble: Tone; readonly action: Tone; readonly ink: Tone };
}

/** In the column order of `avatars.webp`. */
export const BOT_COLOURS = [
  {
    name: "Jade",
    hue: 159,
    bubble: "#c2e8da",
    action: "#63c2a0",
    ink: "#062a20",
    tones: { bubble: [45.2, 83.5], action: [43.8, 57.5], ink: [75, 9.4] },
  },
  {
    name: "Sky",
    hue: 201,
    bubble: "#c6e1ef",
    action: "#7db4d2",
    ink: "#0b2a3b",
    tones: { bubble: [56.2, 85.7], action: [48.6, 65.7], ink: [68.6, 13.7] },
  },
  {
    name: "Rose",
    hue: 345,
    bubble: "#f1d1da",
    action: "#d898a8",
    ink: "#3c1423",
    tones: { bubble: [53.3, 88.2], action: [45.1, 72.2], ink: [50, 15.7] },
  },
  {
    name: "Straw",
    hue: 46,
    bubble: "#f9e8b4",
    action: "#efcf6a",
    ink: "#3b2606",
    tones: { bubble: [85.2, 84.1], action: [80.6, 67.6], ink: [81.5, 12.7] },
  },
  {
    name: "Sand",
    hue: 36,
    bubble: "#efe5d6",
    action: "#dccbb2",
    ink: "#33271a",
    tones: { bubble: [43.9, 88.8], action: [37.5, 78], ink: [32.5, 15.1] },
  },
  {
    name: "Lilac",
    hue: 247,
    bubble: "#dbd7f3",
    action: "#aaa3dc",
    ink: "#1c1840",
    tones: { bubble: [53.8, 89.8], action: [44.9, 75.1], ink: [45.5, 17.3] },
  },
  {
    name: "Clay",
    hue: 17,
    bubble: "#f4cfc0",
    action: "#d98a6a",
    ink: "#3a1408",
    tones: { bubble: [70.3, 85.5], action: [59.4, 63.3], ink: [75.8, 12.9] },
  },
  {
    name: "Slate",
    hue: 211,
    bubble: "#d5dce3",
    action: "#97a3b0",
    ink: "#151b23",
    tones: { bubble: [20, 86.3], action: [13.7, 64.1], ink: [25, 11] },
  },
] as const satisfies readonly BotColour[];

/** MiPi's own hue. */
export const JADE = 159;

/** Clay, straw, jade, sky, lilac, rose: columns of the sheet, in the order of their hues. */
const ANCHORS = [6, 3, 0, 1, 5, 2] as const;

/** Greyer than the hues beside them, so they are quick picks only and the slider steps over them. */
const QUICK_ONLY: ReadonlySet<number> = new Set([36, 211]);

/** One picture of a body: a column of the sheet, turned to the bot's hue. */
export interface BodyLayer {
  readonly column: number;
  readonly turn: number;
  readonly opacity: number;
}

export interface ColoursOfHue {
  readonly bubble: string;
  readonly action: string;
  readonly ink: string;
  /** The body's pictures, bottom first: one for an approved colour, two between them. */
  readonly layers: readonly BodyLayer[];
}

export function coloursOf(hue: number): ColoursOfHue {
  const own = BOT_COLOURS.findIndex((colour) => colour.hue === hue);
  if (own !== -1) {
    const { bubble, action, ink } = BOT_COLOURS[own]!;
    return { bubble, action, ink, layers: [{ column: own, turn: 0, opacity: 1 }] };
  }
  // The last anchor at or before the hue, round the wheel: hues below clay lie between rose and clay.
  let index = ANCHORS.findLastIndex((column) => BOT_COLOURS[column].hue <= hue);
  if (index === -1) index = ANCHORS.length - 1;
  const first = ANCHORS[index]!;
  const second = ANCHORS[(index + 1) % ANCHORS.length]!;
  const from = BOT_COLOURS[first];
  const to = BOT_COLOURS[second];
  const span = (to.hue - from.hue + 360) % 360;
  const along = (hue - from.hue + 360) % 360;
  const mix = along / span;
  const tone = (token: keyof BotColour["tones"]): string => {
    const [s0, l0] = from.tones[token];
    const [s1, l1] = to.tones[token];
    return `hsl(${hue} ${(s0 + (s1 - s0) * mix).toFixed(1)}% ${(l0 + (l1 - l0) * mix).toFixed(1)}%)`;
  };
  return {
    bubble: tone("bubble"),
    action: tone("action"),
    ink: tone("ink"),
    layers: [
      { column: first, turn: along, opacity: 1 },
      { column: second, turn: along - span, opacity: mix },
    ],
  };
}

/** The slider's hue, moved on past sand's and slate's numbers the way it was going, so an arrow key never sticks. */
export const sliderHue = (value: number, before: number): number =>
  QUICK_ONLY.has(value) ? (value < before ? value - 1 : value + 1) : value;
