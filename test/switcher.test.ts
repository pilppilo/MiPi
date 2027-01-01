import { describe, expect, it } from "vitest";
import { conversationLabel } from "../src/client/names.ts";
import {
  type ConversationItem,
  conversationProvider,
  matchScore,
  MORE_MATCHES_NOTE,
  type MessageSearch,
  messageProvider,
  moveSelection,
  NO_MESSAGE_SEARCH,
  SCAN_LIMIT_NOTE,
  type SwitcherItem,
  type SwitcherProvider,
  switcherItems,
  switcherSections,
} from "../src/client/session/switcher.ts";
import type { ConversationSummary, HistorySearchAnswer } from "../src/protocol.ts";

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

/** Bots & chats rows only: the other kinds have no conversation id of their own. */
const isConversation = (item: SwitcherItem): item is ConversationItem =>
  item.kind === "conversation";

const provider = conversationProvider(conversations, conversationLabel);
const ids = (text: string, includeArchived = false): number[] =>
  provider({ text, includeArchived })
    ?.items.filter(isConversation)
    .map(({ id }) => id) ?? [];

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
    expect(section?.items.filter(isConversation).map(({ id, bot }) => [id, bot])).toEqual([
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
    const ranked = withEggs({ text: "gr", includeArchived: false })
      ?.items.filter(isConversation)
      .map(({ id }) => id);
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
    expect(
      switcherItems(sections)
        .filter(isConversation)
        .map(({ id }) => id),
    ).toEqual([2, 3, 4, 1, 5, 9]);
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

describe("Messages (MIPI-132)", () => {
  const conversations: readonly ConversationSummary[] = [
    { id: 1, kind: "main", name: "MiPi" },
    { id: 2, kind: "bot", name: "Garden", archivedAt: 5 },
  ];
  const label = (summary: ConversationSummary) => summary.name ?? "Chat";
  const hit = (conversationId: number, entryId: number, role: "user" | "assistant") => ({
    conversationId,
    entryId,
    role,
    snippet: "plant tulips",
    matchStart: 6,
    matchLength: 6,
  });
  const done = (more: Partial<HistorySearchAnswer> = {}): MessageSearch => ({
    status: "done",
    answer: {
      query: "tulips",
      includeArchived: false,
      matches: [hit(2, 9, "assistant"), hit(1, 7, "user"), hit(3, 1, "user")],
      moreMatches: false,
      scanLimitHit: false,
      ...more,
    },
  });
  const query = { text: "tulips", includeArchived: false };

  it("offers a search row once text is typed, and nothing before", () => {
    const provider = messageProvider(NO_MESSAGE_SEARCH, conversations, label);
    expect(provider({ text: "  ", includeArchived: false })).toBeUndefined();
    expect(provider(query)?.items).toEqual([{ kind: "search", query: "tulips", busy: false }]);
    const busy = messageProvider(
      { status: "searching", query: "tulips", includeArchived: false },
      conversations,
      label,
    );
    expect(busy(query)?.items).toEqual([{ kind: "search", query: "tulips", busy: true }]);
    // Another archive choice than the one searched: not this search.
    expect(busy({ ...query, includeArchived: true })?.items[0]).toMatchObject({ busy: false });
  });

  it("lists the messages found, who wrote them, archived ones marked, and none for a chat that's gone", () => {
    const section = messageProvider(done(), conversations, label)(query);
    expect(section?.items).toEqual([
      expect.objectContaining({
        kind: "message",
        conversationId: 2,
        entryId: 9,
        label: "Garden",
        author: "Garden",
        archived: true,
      }),
      expect.objectContaining({
        kind: "message",
        conversationId: 1,
        entryId: 7,
        author: "You",
        archived: false,
      }),
    ]);
    expect(section?.note).toBeUndefined();
    // Typed on since: the answer is for another search.
    expect(
      messageProvider(done(), conversations, label)({ ...query, text: "tulip" })?.items[0],
    ).toMatchObject({ kind: "search" });
  });

  it("names another sender as it is called now, else as saved, and only the owner You (MIPI-253)", () => {
    const matches = [
      { ...hit(1, 7, "user"), sender: { name: "Old name", conversationId: 2 } },
      { ...hit(1, 6, "user"), sender: { name: "Gone", conversationId: 99 } },
      { ...hit(1, 5, "user"), sender: { name: "PiDu" } },
      hit(1, 4, "user"),
    ];
    const section = messageProvider(done({ matches }), conversations, label)(query);
    expect(section?.items.map((item) => item.kind === "message" && item.author)).toEqual([
      "Garden",
      "Gone",
      "PiDu",
      "You",
    ]);
  });

  it("tells more matches apart from a search that stopped early, and says when nothing was found", () => {
    expect(messageProvider(done({ moreMatches: true }), conversations, label)(query)?.note).toBe(
      MORE_MATCHES_NOTE,
    );
    expect(messageProvider(done({ scanLimitHit: true }), conversations, label)(query)?.note).toBe(
      SCAN_LIMIT_NOTE,
    );
    expect(messageProvider(done({ matches: [] }), conversations, label)(query)).toMatchObject({
      items: [{ kind: "search", busy: false }],
      note: "No messages found.",
    });
    const failed = messageProvider(
      { status: "failed", query: "tulips", includeArchived: false, message: "Offline." },
      conversations,
      label,
    )(query);
    expect(failed).toMatchObject({ items: [{ kind: "search" }], note: "Offline." });
  });
});
