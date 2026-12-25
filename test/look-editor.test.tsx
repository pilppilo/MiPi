import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BOT_COLORS } from "../src/client/bot-colors.ts";
import { LookEditor } from "../src/client/LookEditor.tsx";
import { BotMark, BotMarksContext, defaultLook } from "../src/client/marks.tsx";
import {
  BOT_MARK_SHAPES,
  type BotLook,
  type ConversationSummary,
  FACE_SHAPES,
} from "../src/protocol.ts";

const groceries: ConversationSummary = { id: 6, kind: "bot", name: "Groceries" };
const mipi: ConversationSummary = { id: 4, kind: "main", name: "MiPi" };

const render = (summary: ConversationSummary, looks: ReadonlyMap<number, BotLook> = new Map()) =>
  renderToStaticMarkup(
    <BotMarksContext value={looks}>
      <LookEditor summary={summary} disabled={false} mipiHue={159} onSave={() => {}} />
    </BotMarksContext>,
  );

describe("the Look editor (MIPI-39, MIPI-225)", () => {
  it("opens a bot with no look on Face: every shape, the eight colors and any other", () => {
    for (const summary of [groceries, mipi]) {
      const html = render(summary);
      expect(html).toMatch(/aria-checked="true"[^>]*>Face</);
      for (const name of ["Dip", "Dome", "Peak", "Slope", "Crown", "Tabs", "Crest", "Flat"]) {
        expect(html).toContain(`aria-label="${name}"`);
      }
      for (const { name } of BOT_COLORS) expect(html).toContain(`aria-label="${name}"`);
      expect(html).toContain('aria-label="Any color"');
      expect(html).not.toContain('aria-label="Letters"');
      expect(html).toMatch(/type="button" disabled="">Reset to default<\/button>/);
      // Dragging a row sideways is the row's own, never the page's.
      expect(html.match(/data-own-drag="true"/g)).toHaveLength(2);
    }
    expect(render(mipi)).toMatch(/aria-pressed="true" aria-label="Dip"/);
    // MiPi's chat has MiPi's color, so only another bot has the choice (MIPI-226).
    expect(render(groceries)).toContain("Chat color");
    expect(render(mipi)).not.toContain("Chat color");
  });

  it("opens a look saved before faces on Legacy, with its shape, letters and hue", () => {
    const saved: BotLook = { shape: "hexagon", hue: 311, text: { kind: "letters", text: "WL" } };
    const html = render(groceries, new Map([[6, saved]]));
    expect(html).toMatch(/aria-checked="true"[^>]*>Legacy</);
    expect(html).toMatch(/aria-pressed="true" aria-label="Hexagon"/);
    expect(html).toContain(">First letter</button>");
    expect(html).toContain('value="WL"');
    expect(html).toContain('value="311"');
    expect(html).not.toContain('aria-label="Dip"');
    expect(html).toMatch(/type="button">Reset to default<\/button>/);
    expect(render(mipi, new Map([[4, saved]]))).toContain(">Mi logo</button>");
  });
});

describe("a bot's mark", () => {
  const mark = (summary: ConversationSummary, look?: BotLook) =>
    renderToStaticMarkup(
      <BotMark summary={summary} activity={undefined} {...(look === undefined ? {} : { look })} />,
    );

  it("draws Legacy marks in the faces' colors, with the owner's shape, letters or emoji", () => {
    const html = mark(groceries, { shape: "circle", hue: 17, text: { kind: "emoji", text: "🥕" } });
    expect(html).toContain("--mark-action:#d98a6a;--mark-bubble:#f4cfc0;--mark-ink:#3a1408");
    expect(html).toContain('class="bot-mark-face bot-mark-face--circle bot-mark-face--emoji">🥕<');
    expect(
      mark(groceries, { shape: "rounded", hue: 200, text: { kind: "letters", text: "WL" } }),
    ).toContain('class="bot-mark-face bot-mark-face--rounded bot-mark-face--pair">WL<');
    expect(mark(groceries, { shape: "squircle", hue: 200, text: { kind: "none" } })).toMatch(
      /bot-mark-face--squircle"><\/span>/,
    );
    // MiPi's first letter is its logo, unless the owner gave it letters.
    expect(mark(mipi, { shape: "squircle", hue: 60, text: { kind: "initial" } })).toContain(
      'class="mi-glyph"',
    );
    const letters = mark(mipi, {
      shape: "hexagon",
      hue: 120,
      text: { kind: "letters", text: "Mi" },
    });
    expect(letters).not.toContain("mi-glyph");
    expect(letters).toContain(">Mi<");
  });

  it("draws a face in its mood, hidden from a screen reader, for MiPi and any other bot", () => {
    for (const summary of [mipi, groceries]) {
      for (const shape of FACE_SHAPES) {
        const look: BotLook = { shape, hue: 100, text: { kind: "letters", text: "WL" } };
        const html = renderToStaticMarkup(
          <BotMark summary={summary} activity="running" mood="working" look={look} />,
        );
        expect(html).toContain(`data-shape="${shape}" data-mood="working" aria-hidden="true"`);
        expect(html.match(/<path /g)).toHaveLength(2);
        // Between two colors: both pictures. The letters stay saved, but a face shows none.
        expect(html.match(/class="bot-face-body"/g)).toHaveLength(2);
        expect(html).not.toContain("WL");
      }
    }
  });

  it("draws a bot's saved look from the session, glowing while it works, and the default without one", () => {
    const saved: BotLook = { shape: "hexagon", hue: 5, text: { kind: "letters", text: "G" } };
    const withLook = renderToStaticMarkup(
      <BotMarksContext value={new Map([[6, saved]])}>
        <BotMark summary={groceries} activity="running" mood="working" />
      </BotMarksContext>,
    );
    expect(withLook).toContain("bot-mark--awake");
    expect(withLook).toContain("bot-mark-face--hexagon");
    expect(mark(groceries)).toContain(`data-shape="${defaultLook(groceries).shape}"`);
    expect(mark(mipi)).toContain('data-shape="dip"');
  });

  it("gives every bot the same default each time, and never MiPi's shape or color", () => {
    expect(defaultLook(mipi)).toEqual({ shape: "dip", hue: 159, text: { kind: "initial" } });
    const seen = new Set<string>();
    for (let id = 1; id <= 98; id++) {
      const look = defaultLook({ id, kind: "bot" });
      expect(look).toEqual(defaultLook({ id, kind: "bot" }));
      expect(look.shape).not.toBe("dip");
      expect(look.hue).not.toBe(159);
      expect(BOT_MARK_SHAPES).toContain(look.shape);
      seen.add(`${look.shape} ${look.hue}`);
    }
    // Seven shapes in seven colors before one comes round again.
    expect(seen.size).toBe(49);
  });
});
