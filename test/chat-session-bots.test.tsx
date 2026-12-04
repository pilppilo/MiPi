import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { ChatSession } from "../src/client/ChatSession.tsx";
import { BotMark, SettingsIcon } from "../src/client/marks.tsx";
import type { PiSession } from "../src/client/usePiSession.ts";

/** Which conversation the mocked session has open. */
const open = vi.hoisted(() => ({ id: 4, waiting: false }));

vi.mock("../src/client/usePiSession.ts", () => ({
  usePiSession: (): Pick<
    PiSession,
    | "status"
    | "capabilities"
    | "marks"
    | "conversations"
    | "activeConversationId"
    | "activeConversation"
    | "activity"
    | "approvals"
    | "decideApproval"
  > => ({
    status: "connected",
    marks: new Map(),
    capabilities: new Set(["activity", "approvals", "diagnostics", "usage"]),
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
      { id: 7, kind: "cobot", bot: 6, name: "Dinner" },
      { id: 8, owner: { conversationId: 7 } },
      { id: 10, owner: { conversationId: 1 } },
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
    expect(html).toContain(">New bot</button>");
    expect(html).not.toContain("New conversation");
    // MiPi renamed to Mia: its stored name, pinned first.
    expect(html.indexOf(">Mia<")).toBeGreaterThan(-1);
    expect(html.indexOf(">Mia<")).toBeLessThan(html.indexOf(">Groceries<"));
    // Each bot says what it's doing (COD-244): working from the activity graph, asleep otherwise.
    expect(html).toMatch(/Groceries.*<span class="bot-status">Working<\/span>/);
    expect(html).toMatch(/>Mia<.*<span class="bot-status">Asleep<\/span>/);
    // A purpose shows in the open bot's details, not in the list.
    expect(html).not.toContain("Keep the shopping list.");
    expect(html.match(/aria-label="Working"/g)).toHaveLength(3);
    // New cobot is in the open bot's details, not under every bot in the list (COD-244).
    expect(html.match(/>New cobot<\/button>/g)).toHaveLength(1);
    expect(html).toMatch(/class="bot-profile-panel">.*>New cobot<\/button>/);
    expect(html).not.toContain("Side chats and subagents");
    expect(html).toMatch(
      /<div class="bot-row">.*Groceries.*<button class="bot-expand" type="button" aria-expanded="true" aria-controls="bot-children-6" aria-label="Hide side chats for Groceries"/,
    );
    expect(html.match(/class="bot-expand"/g)).toHaveLength(1);
    expect(html).toMatch(
      /<ul class="bot-children" id="bot-children-6">.*Dinner.*<ul class="bot-children" id="bot-children-7">.*Subagent \(id: 8, owner: 7\)/,
    );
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
])("offers Archive on an open purpose bot or cobot (COD-233)", (id, label) => {
  vi.stubGlobal("window", { location: { search: "" } });
  open.id = id;
  try {
    const html = renderToStaticMarkup(createElement(ChatSession, { sessionId: "test" }));
    expect(html).toMatch(new RegExp(`<button class="text-button" type="button">${label}</button>`));
    // A purpose bot's details say what it's for (COD-244).
    if (id === 6) {
      expect(html).toMatch(
        /class="bot-profile-panel"><div class="bot-profile-details"[^>]*><p class="bot-purpose">Keep the shopping list.<\/p>/,
      );
    }
  } finally {
    open.id = 4;
    vi.unstubAllGlobals();
  }
});

it("puts the cobot approval above the composer and marks it and its parent", () => {
  vi.stubGlobal("window", { location: { search: "" } });
  open.id = 7;
  open.waiting = true;
  try {
    const html = renderToStaticMarkup(createElement(ChatSession, { sessionId: "test" }));
    expect(html.match(/aria-label="Needs your approval"/g)).toHaveLength(2);
    expect(html).toMatch(
      /aria-expanded="true" aria-controls="bot-children-6" aria-label="Hide side chats for Groceries" aria-disabled="true"/,
    );
    expect(html).toMatch(
      /<ul class="bot-children" id="bot-children-6">.*aria-current="page".*Dinner/,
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
