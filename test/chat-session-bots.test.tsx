import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { ChatSession } from "../src/client/ChatSession.tsx";
import { BotMark, SettingsIcon } from "../src/client/marks.tsx";
import type { PiSession } from "../src/client/usePiSession.ts";

/** Which conversation the mocked session has open. */
const open = vi.hoisted(() => ({ id: 4, waiting: false, personality: false }));

vi.mock("../src/client/usePiSession.ts", () => ({
  usePiSession: (): Pick<
    PiSession,
    | "status"
    | "capabilities"
    | "marks"
    | "drafts"
    | "sending"
    | "stopping"
    | "workers"
    | "conversations"
    | "activeConversationId"
    | "activeConversation"
    | "activity"
    | "approvals"
    | "decideApproval"
  > => ({
    status: "connected",
    marks: new Map(),
    drafts: new Map(),
    sending: [],
    stopping: new Set(),
    workers: [],
    capabilities: new Set([
      "activity",
      "approvals",
      "diagnostics",
      "usage",
      ...(open.personality ? ["bot.personality"] : []),
    ]),
    conversations: [
      { id: 1, archivedAt: 5, title: "Old chat" },
      { id: 4, kind: "main", name: "Mia", profile: "main", latestEntryId: 3 },
      {
        id: 6,
        kind: "bot",
        name: "Groceries",
        purpose: "Keep the shopping list.",
        profile: "default",
      },
      { id: 7, kind: "cobot", bot: 6, name: "Dinner", purpose: "Plan the week's dinners." },
      { id: 8, owner: { conversationId: 7 } },
      { id: 10, owner: { conversationId: 1 } },
      { id: 11, kind: "chat", name: "Notes" },
      // A fork: a chat of its own, with no bot kind (`clearBotFields`).
      { id: 12, title: "Forked groceries" },
    ],
    approvals: open.waiting
      ? [
          {
            id: "21",
            conversationId: 7,
            tool: "remember",
            summary: "Save my dinner preference",
            reason: "This turn read a web page.",
            arguments: "{}",
          },
        ]
      : [],
    decideApproval: async () => ({ ok: true }),
    activeConversationId: open.id,
    activeConversation: {
      id: open.id,
      entries: [],
      earlier: false,
      gaps: [],
      live: null,
      tools: [],
      compactions: [],
      queued: [],
      typing: [],
      agent: { model: { provider: "opencode-go", modelId: "x" }, tools: ["schedule"] } as never,
    },
    activity: {
      tasks: {
        "9": {
          id: 9,
          kind: "pi.generation",
          conversationId: 8,
          background: false,
          abortRequested: false,
          state: { status: "running", phase: "generate" },
          conversations: [],
        },
      },
    } as never,
  }),
}));

it("lists the main bot by its own name first, then purpose bots with their dots, and no older chat (COD-197)", () => {
  vi.stubGlobal("window", { location: { search: "" } });
  try {
    const html = renderToStaticMarkup(createElement(ChatSession, { sessionId: "test" }));
    expect(html).toContain(">Bots</h2>");
    expect(html).toMatch(/<button class="icon-button new-bot-toggle"[^>]*aria-label="New bot"/);
    expect(html).not.toContain("New conversation");
    // MiPi renamed to Mia: its stored name, pinned first.
    expect(html.indexOf(">Mia<")).toBeGreaterThan(-1);
    expect(html.indexOf(">Mia<")).toBeLessThan(html.indexOf(">Groceries<"));
    // Working, from the activity graph: the cobot whose helper runs, and its bot.
    // A purpose shows in the open bot's details, not in the list.
    expect(html).not.toContain("Keep the shopping list.");
    expect(html.match(/aria-label="Working"/g)).toHaveLength(2);
    // MIPI-136: each bot with its cobots branched under it, then the owner's side chats on their own; no helpers.
    expect(html).toMatch(/>New side chat<\/button>/);
    expect(html).toMatch(
      />Groceries<\/span>.*?<ul class="bot-cobots" aria-label="Groceries&#x27;s cobots"><li>.*?>Dinner<\/span>/,
    );
    expect(html).toMatch(/<h2 id="side-chats-heading">Side chats<\/h2>.*>Notes<\/span>/);
    expect(html.indexOf(">Dinner<")).toBeLessThan(html.indexOf("Side chats</h2>"));
    expect(html).not.toContain("Helpers");
    expect(html).not.toContain("helper-chats");
    expect(html).not.toContain("Subagent (id: 8");
    expect(html).not.toContain("Subagent (id: 10");
    // The archived chat from before bots isn't listed.
    expect(html).not.toContain("Old chat");
    // MiPi can't be archived, so it offers no Archive (COD-233).
    expect(html).not.toContain(">Archive bot</button>");
    // MiPi's profile is shown as text: no picker that would fall back to another profile.
    // By its plain name (COD-244), not its id.
    expect(html).toMatch(/<output id="profile-picker"[^>]*>MiPi&#x27;s toolkit<\/output>/);
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each([
  [6, "Archive bot"],
  [7, "Archive cobot"],
  [11, "Archive side chat"],
])("offers Archive on an open purpose bot, cobot or side chat (COD-233, MIPI-136)", (id, label) => {
  vi.stubGlobal("window", { location: { search: "" } });
  open.id = id;
  try {
    const html = renderToStaticMarkup(createElement(ChatSession, { sessionId: "test" }));
    expect(html).toMatch(new RegExp(`<button class="text-button" type="button">${label}</button>`));
    // A purpose bot's details say what it's for (COD-244).
    if (id === 6) {
      expect(html).toMatch(
        /class="bot-profile-panel"><div class="bot-profile-details"[^>]*><p class="bot-purpose"><span class="bot-purpose-label">Purpose<\/span> Keep the shopping list.<\/p>/,
      );
    }
    // So does a cobot's: the purpose its bot gave it (MIPI-136).
    if (id === 7) {
      expect(html).toMatch(
        /class="bot-profile-panel"><div class="bot-profile-details"[^>]*><p class="bot-purpose"><span class="bot-purpose-label">Purpose<\/span> Plan the week&#x27;s dinners.<\/p>/,
      );
    }
    if (id === 11) expect(html).not.toContain('class="bot-purpose"');
  } finally {
    open.id = 4;
    vi.unstubAllGlobals();
  }
});

it.each([
  [4, true],
  [6, true],
  [7, false],
  [11, false],
  [12, false],
])(
  "shows the Personality rows only for MiPi and purpose bots on an agent that takes them (MIPI-147)",
  (id, shown) => {
    vi.stubGlobal("window", { location: { search: "" } });
    open.id = id;
    try {
      open.personality = false;
      const older = renderToStaticMarkup(createElement(ChatSession, { sessionId: "test" }));
      expect(older).not.toContain('class="bot-personality"');
      open.personality = true;
      const html = renderToStaticMarkup(createElement(ChatSession, { sessionId: "test" }));
      // The details render for each, so a missing row means the gate, not a missing panel.
      expect(html, String(id)).toContain('id="profile-picker"');
      expect(html.includes('class="bot-personality"'), String(id)).toBe(shown);
    } finally {
      open.id = 4;
      open.personality = false;
      vi.unstubAllGlobals();
    }
  },
);

it("puts the cobot approval above the composer and marks it and its parent", () => {
  vi.stubGlobal("window", { location: { search: "" } });
  open.id = 7;
  open.waiting = true;
  try {
    const html = renderToStaticMarkup(createElement(ChatSession, { sessionId: "test" }));
    expect(html.match(/aria-label="Needs your approval"/g)).toHaveLength(2);
    expect(html).toMatch(
      /<ul class="bot-cobots"[^>]*><li><a[^>]*aria-current="page"[^>]*>.*?Dinner/,
    );
    expect(html).toMatch(
      /<\/section><ol class="approval-cards approval-cards--chat".*?Save my dinner preference.*?<\/ol><form class="prompt-bar"/,
    );
    expect(html).not.toContain("drawer-approval-dot");
  } finally {
    open.id = 4;
    open.waiting = false;
    vi.unstubAllGlobals();
  }
});

it("draws Settings as a gear with a hub and a continuous toothed outline", () => {
  const html = renderToStaticMarkup(<SettingsIcon />);
  expect(html).toContain('viewBox="0 0 24 24"');
  expect(html).toContain('<circle cx="12" cy="12" r="3"');
  expect(html).toMatch(/<path d="M10[.]3 2[.]5h3[.]4.*z"/);
});

it("marks MiPi with its logo and any other bot with its initial, in an ink that reads on its colour (COD-274)", () => {
  const main = renderToStaticMarkup(
    <BotMark summary={{ id: 4, kind: "main", name: "Mia" }} activity={undefined} />,
  );
  expect(main).toContain('class="mi-glyph"');
  expect(main).not.toContain(">M<");

  const bot = (id: number, name: string | undefined) =>
    renderToStaticMarkup(<BotMark summary={{ id, kind: "bot", name }} activity={undefined} />);
  expect(bot(6, "groceries")).toMatch(/>G<\/span><\/span>$/);
  expect(bot(6, " Ünder")).toMatch(/>Ü<\/span><\/span>$/);
  expect(bot(6, "👩‍🍳 Cook")).toContain(">👩‍🍳<");
  expect(bot(6, undefined)).toMatch(/"><\/span><\/span>$/);
  // Hue 63 (yellow) takes a dark ink of its own hue; hue 201 (blue) keeps white.
  expect(bot(19, "yolk")).toContain("--bot-ink:hsl(63 90% 18%)");
  expect(bot(13, "sky")).toContain("--bot-ink:#fff");
});
