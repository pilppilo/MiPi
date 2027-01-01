/**
 * The rows a bot's look is picked from (MIPI-225): shapes, and colors with a slider for any other. Appearance and New
 * bot share them. A sideways drag on them is their own, never the page's or the sheet's (`data-own-drag`).
 */
import type { CSSProperties } from "react";
import type { BotLook, BotMarkShape, ConversationSummary } from "../protocol.ts";
import { BOT_COLORS, colorsOf, sliderHue } from "./bot-colors.ts";
import { BotMark } from "./marks.tsx";

const SHAPE_NAMES: Readonly<Record<BotMarkShape, string>> = {
  dip: "Dip",
  dome: "Dome",
  peak: "Peak",
  slope: "Slope",
  crown: "Crown",
  tabs: "Tabs",
  crest: "Crest",
  flat: "Flat",
  squircle: "Squircle",
  circle: "Circle",
  rounded: "Rounded",
  hexagon: "Hexagon",
};

export function ShapePicker({
  summary,
  shapes,
  look,
  disabled,
  onPick,
}: {
  readonly summary: ConversationSummary;
  readonly shapes: readonly BotMarkShape[];
  readonly look: BotLook;
  readonly disabled: boolean;
  readonly onPick: (shape: BotMarkShape) => void;
}) {
  return (
    <div className="look-shapes" role="group" aria-label="Shape" data-own-drag="true">
      {shapes.map((shape) => (
        <button
          key={shape}
          type="button"
          aria-pressed={look.shape === shape}
          aria-label={SHAPE_NAMES[shape]}
          title={SHAPE_NAMES[shape]}
          onClick={() => onPick(shape)}
          disabled={disabled}
        >
          <BotMark
            summary={summary}
            activity={undefined}
            size="swatch"
            look={{ ...look, shape, text: { kind: "none" } }}
          />
        </button>
      ))}
    </div>
  );
}

export function ColorPicker({
  hue,
  disabled,
  onPick,
  onSlide,
  onSlid,
}: {
  readonly hue: number;
  readonly disabled: boolean;
  /** One of the eight colors. */
  readonly onPick: (hue: number) => void;
  /** Each step of the slider. */
  readonly onSlide: (hue: number) => void;
  /** The slider let go, moved with keys, canceled mid-touch or left. */
  readonly onSlid?: () => void;
}) {
  return (
    <div className="look-colors" data-own-drag="true">
      <div className="look-swatches" role="group" aria-label="Color">
        {BOT_COLORS.map((color) => (
          <button
            key={color.hue}
            type="button"
            aria-label={color.name}
            title={color.name}
            aria-pressed={hue === color.hue}
            style={{ "--swatch": color.action } as CSSProperties}
            onClick={() => onPick(color.hue)}
            disabled={disabled}
          />
        ))}
      </div>
      <input
        className="look-hue-slider"
        type="range"
        aria-label="Any color"
        min={0}
        max={359}
        step={1}
        value={hue}
        style={{ "--swatch": colorsOf(hue).action } as CSSProperties}
        onChange={(event) => onSlide(sliderHue(Number(event.currentTarget.value), hue))}
        onPointerUp={onSlid}
        onPointerCancel={onSlid}
        onKeyUp={onSlid}
        onBlur={onSlid}
        disabled={disabled}
      />
    </div>
  );
}
