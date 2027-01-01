/**
 * The web door's session document (`app.web-marks`, MIPI-39): each bot's look, so every device the owner opens MiPi on
 * draws the same marks. Only the web door reads or writes it (lint-enforced, `marks.ts`); a bot without an entry keeps
 * the default look. Archiving a bot keeps its entry, so a read-only view and a later restore show the same mark.
 */
import { defineDoc } from "../../agent/pi/durable.ts";

/** A `BotLook` (`src/protocol.ts`) as stored: plain JSON, read back through `parseBotLook` since an older build wrote it. */
export type StoredLook = {
  shape: string;
  hue: number;
  text: { kind: string; text?: string };
  chatColor?: string;
};

export type WebMarksState = {
  /** Each bot's look, keyed by its conversation id. */
  marks: Record<string, StoredLook>;
};

export const WEB_MARKS_DOC_KIND = "app.web-marks";

export const WebMarks = defineDoc<WebMarksState>({
  kind: WEB_MARKS_DOC_KIND,
  version: 1,
  scope: "session",
  initial: () => ({ marks: {} }),
  // Small (one entry per bot) and changed by hand: every change is a full base, so replay stays one read.
  checkpointWhen: () => true,
});
