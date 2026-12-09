import { describe, expect, it } from "vitest";
import { conversationLabel } from "../src/client/names.ts";
import {
  conversationProvider,
  matchScore,
  moveSelection,
  type SwitcherProvider,
  switcherItems,
  switcherSections,
} from "../src/client/session/switcher.ts";
import type { ConversationSummary } from "../src/protocol.ts";

const conversations: readonly ConversationSummary[] = [
  { id: 1, kind: "main", name: "MiPi", latestEntryId: 10 },
  { id: 2, kind: "bot", name: "Groceries", latestEntryId: 40 },
  { id: 3, kind: "bot", name: "Café notes", latestEntryId: 30 },
  { id: 4, kind: "cobot", bot: 2, name: "Party list", latestEntryId: 20 },
  { id: 5, kind: "cobot", bot: 1, name: "Trip plan", latestEntryId: 5 },
  { id: 6, kind: "bot", name: "Gardening", archivedAt: 1_700_000_000_000, latestEntryId: 50 },
  // A history search's helper (a subagent): never offered.
  { id: 7, owner: { conversationId: 2 }, title: "Groceries search", latestEntryId: 60 },
];

const provider = conversationProvider(conversations, conversationLabel);
const ids = (text: string, includeArchived = false): number[] =>
  provider({ text, includeArchived })?.items.map(({ id }) => id) ?? [];

describe("matching a typed name (MIPI-131)", () => {
  it("ranks the whole name, its start, a word's start, anywhere, then letters in order", () => {
    expect(matchScore("groceries", "Groceries")).toBe(5);
    expect(matchScore("gro", "Groceries")).toBe(4);
    expect(matchScore("list", "Party list")).toBe(3);
    expect(matchScore("ocer", "Groceries")).toBe(2);
    expect(matchScore("grc", "Groceries")).toBe(1);
    expect(matchScore("xyz", "Groceries")).toBeUndefined();
    expect(matchScore("", "Groceries")).toBe(0);
  });

  it("ignores case and accents, both ways", () => {
    expect(matchScore("cafe", "Café notes")).toBe(4);
    expect(matchScore("CAFÉ", "cafe notes")).toBe(4);
    expect(matchScore("mipi", "MiPi")).toBe(5);
  });
});

describe("Bots & chats", () => {
  it("puts the better match first", () => {
    // "gr": Groceries starts with it; "Party list" only by its bot, Groceries.
    expect(ids("gr")).toEqual([2, 4]);
    expect(ids("party")).toEqual([4]);
  });

  it("finds a side chat by its bot's name, a little below the bot itself", () => {
    const section = provider({ text: "groceries", includeArchived: false });
    expect(section?.items.map(({ id, bot }) => [id, bot])).toEqual([
      [2, undefined],
      [4, "Groceries"],
    ]);
  });

  it("keeps a side chat's strong match on its bot over a loose one on its own name", () => {
    const withEggs = conversationProvider(
      [
        ...conversations,
        // "gr" is in "Eggs and rice" only letter by letter, but "Groceries Eggs and rice" starts with it.
        { id: 8, kind: "cobot", bot: 2, name: "Eggs and rice", latestEntryId: 25 },
        // A bot that matches "gr" only letter by letter stays below both side chats.
        { id: 9, kind: "bot", name: "Garden ruler", latestEntryId: 90 },
      ],
      conversationLabel,
    );
    const ranked = withEggs({ text: "gr", includeArchived: false })?.items.map(({ id }) => id);
    expect(ranked).toEqual([2, 8, 4, 9]);
  });

  it("names no bot for MiPi's own side chats", () => {
    const trip = provider({ text: "trip", includeArchived: false })?.items[0];
    expect(trip).toMatchObject({ id: 5, bot: undefined, label: "Trip plan" });
  });

  it("leaves out a bot's helpers (subagents), whatever is typed", () => {
    expect(ids("")).not.toContain(7);
    expect(ids("search")).toEqual([]);
  });

  it("hides archived chats until asked for (decision 6), and then puts them after live ones", () => {
    expect(ids("garden")).toEqual([]);
    expect(provider({ text: "garden", includeArchived: true })?.items[0]).toMatchObject({
      id: 6,
      archived: true,
    });
    // With nothing typed: the most recently active live ones first, archived last however recent.
    expect(ids("", true)).toEqual([2, 3, 4, 1, 5, 6]);
  });

  it("with nothing typed, lists the most recently active first", () => {
    expect(ids("")).toEqual([2, 3, 4, 1, 5]);
  });

  it("gives no section when nothing matches", () => {
    expect(provider({ text: "zzz", includeArchived: true })).toBeUndefined();
  });
});

describe("sections and moving through them", () => {
  it("keeps the providers' order, drops empty sections, and walks rows section by section", () => {
    const other: SwitcherProvider = () => ({
      id: "other",
      title: "Other",
      items: [
        {
          kind: "conversation",
          id: 9,
          summary: { id: 9, kind: "bot", name: "Nine" },
          label: "Nine",
          bot: undefined,
          archived: false,
        },
      ],
    });
    const sections = switcherSections([provider, () => undefined, other], {
      text: "",
      includeArchived: false,
    });
    expect(sections.map(({ id }) => id)).toEqual(["conversations", "other"]);
    expect(switcherItems(sections).map(({ id }) => id)).toEqual([2, 3, 4, 1, 5, 9]);
  });

  it("moves one row with the arrows, wrapping, and to the ends with Home and End", () => {
    expect(moveSelection(0, 3, "down")).toBe(1);
    expect(moveSelection(2, 3, "down")).toBe(0);
    expect(moveSelection(0, 3, "up")).toBe(2);
    expect(moveSelection(1, 3, "first")).toBe(0);
    expect(moveSelection(1, 3, "last")).toBe(2);
    expect(moveSelection(0, 0, "down")).toBe(0);
  });
});
