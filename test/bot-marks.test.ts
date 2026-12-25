import { describe, expect, it } from "vitest";
import {
  BOT_MARK_SHAPES,
  botMarkText,
  FACE_SHAPES,
  InvalidClientCommand,
  isFaceShape,
  parseBotLook,
  parseClientCommand,
  parseServerEventEnvelope,
} from "../src/protocol.ts";

describe("a bot's look on the wire (MIPI-39)", () => {
  it("reads typed text as one emoji or one or two letters, and refuses the rest", () => {
    expect(botMarkText(" wl ")).toEqual({ kind: "letters", text: "wl" });
    expect(botMarkText("Ü")).toEqual({ kind: "letters", text: "Ü" });
    expect(botMarkText("?")).toEqual({ kind: "letters", text: "?" });
    // One character however many code points: ZWJ sequences, skin tones, flags.
    expect(botMarkText("👩‍🍳")).toEqual({ kind: "emoji", text: "👩‍🍳" });
    expect(botMarkText("👍🏽")).toEqual({ kind: "emoji", text: "👍🏽" });
    expect(botMarkText("🇫🇮")).toEqual({ kind: "emoji", text: "🇫🇮" });

    expect(botMarkText("")).toBe("A mark needs a letter or an emoji.");
    expect(botMarkText("   ")).toBe("A mark needs a letter or an emoji.");
    expect(botMarkText("abc")).toBe("A mark holds at most two letters.");
    expect(botMarkText("🦊🌱")).toBe("A mark holds one emoji, alone.");
    expect(botMarkText("A🦊")).toBe("A mark holds one emoji, alone.");
    expect(botMarkText("a b")).toBe("A mark holds at most two letters.");
    // Invisible and control characters never make a mark.
    expect(botMarkText("​")).toBe("A mark's letters can't be spaces or invisible characters.");
    expect(botMarkText("a​")).toBe("A mark's letters can't be spaces or invisible characters.");
    expect(botMarkText("a\u0007")).toBe(
      "A mark's letters can't be spaces or invisible characters.",
    );
    expect(botMarkText("x".repeat(40))).toBe("A mark holds at most two letters or one emoji.");
  });

  it("takes keycaps and tag flags as one emoji, and refuses invisible characters riding on an emoji (PR #97 review)", () => {
    expect(botMarkText("1️⃣")).toEqual({ kind: "emoji", text: "1️⃣" });
    expect(botMarkText("#️⃣")).toEqual({ kind: "emoji", text: "#️⃣" });
    expect(botMarkText("1️⃣2️⃣")).toBe("A mark holds one emoji, alone.");
    expect(botMarkText("🏴󠁧󠁢󠁳󠁣󠁴󠁿")).toEqual({ kind: "emoji", text: "🏴󠁧󠁢󠁳󠁣󠁴󠁿" });
    expect(botMarkText("🧑🏽‍🚀")).toEqual({ kind: "emoji", text: "🧑🏽‍🚀" });
    expect(botMarkText("❤️‍🔥")).toEqual({ kind: "emoji", text: "❤️‍🔥" });
    const invisible = "A mark's letters can't be spaces or invisible characters.";
    // ZWNJ, a trailing ZWJ, a stray tag and extra marks stay one character with the emoji, and are refused.
    expect(botMarkText("🦊\u200C")).toBe(invisible);
    expect(botMarkText("🦊\u200D")).toBe(invisible);
    expect(botMarkText("🦊\u{E0041}")).toBe(invisible);
    expect(botMarkText("🦊\u0301\u0301")).toBe(invisible);
  });

  it("parses a look and refuses a bad shape, hue or text", () => {
    const look = { shape: "hexagon", hue: 311, text: { kind: "letters", text: "WL" } };
    expect(parseBotLook(look)).toEqual(look);
    expect(parseBotLook({ shape: "circle", hue: 0, text: { kind: "none" } })).toEqual({
      shape: "circle",
      hue: 0,
      text: { kind: "none" },
    });
    expect(() => parseBotLook({ ...look, shape: "star" })).toThrow(/shape/);
    for (const hue of [-1, 360, 12.5, "200"]) {
      expect(() => parseBotLook({ ...look, hue })).toThrow(/hue/);
    }
    expect(() => parseBotLook({ ...look, text: { kind: "letters", text: "ABC" } })).toThrow(
      "A mark holds at most two letters.",
    );
    // Its kind must be what the text is: an emoji isn't letters.
    expect(() => parseBotLook({ ...look, text: { kind: "letters", text: "🦊" } })).toThrow(
      /don't match/,
    );
    // Stored text is trimmed: untrimmed text didn't come from the agent.
    expect(() => parseBotLook({ ...look, text: { kind: "letters", text: " W" } })).toThrow(
      /don't match/,
    );
    expect(() => parseBotLook({ ...look, text: { kind: "logo" } })).toThrow(/text/);
  });

  it("reads a chat color of MiPi's or none, and refuses any other (MIPI-226)", () => {
    const look = { shape: "dome", hue: 201, text: { kind: "initial" } };
    expect(parseBotLook({ ...look, chatColor: "mipi" })).toEqual({ ...look, chatColor: "mipi" });
    expect(parseBotLook(look)).not.toHaveProperty("chatColor");
    for (const chatColor of ["match", "", null, 159]) {
      expect(() => parseBotLook({ ...look, chatColor })).toThrow(/chat color/);
    }
  });

  it("takes bot.mark with a look or null, and refuses a bad look as a bad frame", () => {
    const look = { shape: "circle", hue: 28, text: { kind: "emoji", text: "🥕" } };
    expect(
      parseClientCommand(
        JSON.stringify({ type: "bot.mark", requestId: "r1", conversationId: 6, look }),
      ),
    ).toEqual({ type: "bot.mark", requestId: "r1", conversationId: 6, look });
    expect(
      parseClientCommand(
        JSON.stringify({ type: "bot.mark", requestId: "r2", conversationId: 6, look: null }),
      ),
    ).toEqual({ type: "bot.mark", requestId: "r2", conversationId: 6, look: null });
    expect(() =>
      parseClientCommand(
        JSON.stringify({
          type: "bot.mark",
          requestId: "r3",
          conversationId: 6,
          look: { ...look, hue: 400 },
        }),
      ),
    ).toThrow(InvalidClientCommand);
    expect(() =>
      parseClientCommand(JSON.stringify({ type: "bot.mark", requestId: "r4", conversationId: 6 })),
    ).toThrow(InvalidClientCommand);
  });

  it("reads every face and every Legacy shape (MIPI-225)", () => {
    expect(BOT_MARK_SHAPES).toHaveLength(12);
    for (const shape of BOT_MARK_SHAPES) {
      const look = { shape, hue: 36, text: { kind: "letters", text: "WL" } };
      expect(parseBotLook(look)).toEqual(look);
    }
    expect(BOT_MARK_SHAPES.filter(isFaceShape)).toEqual([...FACE_SHAPES]);
  });

  it("takes bot.create with a look or without, and refuses a bad one as a bad frame (MIPI-225)", () => {
    const create = {
      type: "bot.create",
      requestId: "r1",
      name: "Travel",
      purpose: "Plan trips.",
      profile: "default",
    };
    const look = { shape: "crest", hue: 17, text: { kind: "initial" } };
    expect(parseClientCommand(JSON.stringify(create))).toEqual(create);
    expect(parseClientCommand(JSON.stringify({ ...create, look }))).toEqual({ ...create, look });
    for (const bad of [null, "dip", { ...look, shape: "star" }]) {
      expect(() => parseClientCommand(JSON.stringify({ ...create, look: bad }))).toThrow(
        InvalidClientCommand,
      );
    }
  });

  it("reads bot.marks, leaving out any entry it can't read (a newer agent's)", () => {
    const look = { shape: "squircle", hue: 117, text: { kind: "initial" } };
    expect(
      parseServerEventEnvelope(
        JSON.stringify({
          type: "bot.marks",
          marks: [
            { conversationId: 4, look },
            { conversationId: 6, look: { ...look, shape: "star" } },
            { conversationId: 0, look },
            "nonsense",
          ],
        }),
      ),
    ).toEqual({ type: "bot.marks", marks: [{ conversationId: 4, look }] });
    expect(() =>
      parseServerEventEnvelope(JSON.stringify({ type: "bot.marks", marks: {} })),
    ).toThrow("Bot marks are invalid");
  });
});
