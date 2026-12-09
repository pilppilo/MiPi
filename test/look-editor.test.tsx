import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LookEditor, nameInitials } from "../src/client/LookEditor.tsx";
import { BotMark, BotMarksContext } from "../src/client/marks.tsx";
import type { BotLook, ConversationSummary } from "../src/protocol.ts";

const groceries: ConversationSummary = { id: 6, kind: "bot", name: "Groceries" };
const mipi: ConversationSummary = { id: 4, kind: "main", name: "MiPi" };

const render = (summary: ConversationSummary, looks: ReadonlyMap<number, BotLook> = new Map()) =>
  renderToStaticMarkup(
    <BotMarksContext value={looks}>
      <LookEditor summary={summary} disabled={false} onSave={() => {}} />
    </BotMarksContext>,
  );

describe("the Look editor (MIPI-39)", () => {
  it("offers a bot's initials, the default letter and None, with today's look picked", () => {
    const html = render(groceries);
    expect(html).toContain('<option value="initial" selected="">First letter</option>');
    expect(html).toContain('<option value="initials">Gr</option>');
    expect(html).toContain('<option value="none">None</option>');
    expect(html).toContain("How Groceries looks everywhere");
    expect(html).toContain("Each pick saves at once.");
    // The squircle is the default shape; Reset has nothing to undo yet.
    expect(html).toMatch(
      /aria-pressed="true" aria-label="Squircle"[^>]*><span class="bot-mark[^"]*"[^>]*><span class="bot-mark-face bot-mark-face--squircle"/,
    );
    expect(html).toMatch(
      /<button class="ui-link" type="button" disabled="">Reset to default<\/button>/,
    );
    // Five quick colours, MiPi's indigo first; the slider takes any other.
    expect(html.match(/aria-label="Hue \d+"/g)).toHaveLength(5);
  });

  it("calls MiPi's default its logo, and shows a saved look picked with its own text in the field", () => {
    expect(render(mipi)).toContain('<option value="initial" selected="">Mi logo</option>');
    const saved: BotLook = { shape: "hexagon", hue: 311, text: { kind: "letters", text: "WL" } };
    const html = render(groceries, new Map([[6, saved]]));
    expect(html).toMatch(
      /aria-pressed="true" aria-label="Hexagon"[^>]*><span[^>]*><span class="bot-mark-face bot-mark-face--hexagon/,
    );
    // The owner's own letters: the choice says so, and the field shows them.
    expect(html).toContain('<option value="own" selected="">Two letters or an emoji…</option>');
    expect(html).toContain('value="WL"');
    expect(html).toContain('value="311"');
    expect(html).toMatch(/<button class="ui-link" type="button">Reset to default<\/button>/);
  });

  it("offers no initials chip for a name whose initials couldn't be a mark (PR #97 review)", () => {
    const html = render({ id: 9, kind: "bot", name: "🦊 Cook" });
    expect(html).not.toContain("🦊C");
    expect(html).toMatch(/>First letter<\/option><option value="none">/);
  });

  it("finds two letters for a name", () => {
    expect(nameInitials("Work Log")).toBe("WL");
    expect(nameInitials("MiPi")).toBe("MP");
    expect(nameInitials("groceries")).toBe("Gr");
    expect(nameInitials("X")).toBeUndefined();
    // Never initials the agent would refuse (PR #97 review): an emoji, a letter that grows, an invisible character.
    expect(nameInitials("🦊 Cook")).toBeUndefined();
    expect(nameInitials("🦊fox")).toBeUndefined();
    expect(nameInitials("ßeta")).toBeUndefined();
    expect(nameInitials("\u200bAlpha Beta")).toBeUndefined();
  });
});

describe("a bot's mark with a look (MIPI-39)", () => {
  const mark = (summary: ConversationSummary, look: BotLook) =>
    renderToStaticMarkup(<BotMark summary={summary} activity={undefined} look={look} />);

  it("draws the owner's shape, hue, letters or emoji", () => {
    const html = mark(groceries, { shape: "circle", hue: 28, text: { kind: "emoji", text: "🥕" } });
    expect(html).toContain("--bot-hue:28;--bot-ink:#fff");
    expect(html).toContain('class="bot-mark-face bot-mark-face--circle bot-mark-face--emoji">🥕<');
    expect(
      mark(groceries, { shape: "rounded", hue: 200, text: { kind: "letters", text: "WL" } }),
    ).toContain('class="bot-mark-face bot-mark-face--rounded bot-mark-face--pair">WL<');
    expect(mark(groceries, { shape: "squircle", hue: 200, text: { kind: "none" } })).toMatch(
      /bot-mark-face--squircle"><\/span>/,
    );
  });

  it("keeps MiPi's logo on any hue, in an ink and dot that read on it, or swaps it for letters", () => {
    const yellow = mark(mipi, { shape: "squircle", hue: 60, text: { kind: "initial" } });
    expect(yellow).toContain("--bot-ink:hsl(60 90% 18%)");
    expect(yellow).toContain('stroke="currentColor"');
    expect(yellow).toContain('fill="hsl(60 90% 30%)"');
    // At its own hue the dot stays the logo's lavender.
    expect(mark(mipi, { shape: "circle", hue: 246, text: { kind: "initial" } })).toContain(
      'fill="#d4ccff"',
    );
    const letters = mark(mipi, {
      shape: "hexagon",
      hue: 120,
      text: { kind: "letters", text: "Mi" },
    });
    expect(letters).not.toContain("mi-glyph");
    expect(letters).toContain(">Mi<");
  });

  it("draws a bot's saved look from the session, and the default without one", () => {
    const saved: BotLook = { shape: "hexagon", hue: 5, text: { kind: "letters", text: "G" } };
    const withLook = renderToStaticMarkup(
      <BotMarksContext value={new Map([[6, saved]])}>
        <BotMark summary={groceries} activity="running" />
      </BotMarksContext>,
    );
    expect(withLook).toContain("bot-mark--awake");
    expect(withLook).toContain("--bot-hue:5;");
    expect(withLook).toContain("bot-mark-face--hexagon");
    const plain = renderToStaticMarkup(<BotMark summary={groceries} activity="running" />);
    expect(plain).toContain("--bot-hue:242;");
    expect(plain).toContain("bot-mark-face--squircle");
  });
});
