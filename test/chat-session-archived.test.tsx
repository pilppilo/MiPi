import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { ChatSession } from "../src/client/ChatSession.tsx";
import { SettingsPanel } from "../src/client/SettingsPanel.tsx";
import type { PiSession } from "../src/client/usePiSession.ts";
import type { ConversationSummary } from "../src/protocol.ts";

const conversations: ConversationSummary[] = [
  { id: 4, kind: "main", name: "MiPi", profile: "main" },
  { id: 20, kind: "bot", name: "Garden", purpose: "Look after it.", archivedAt: 30 },
  { id: 21, kind: "cobot", bot: 20, name: "Seedlings", archivedAt: 30 },
  { id: 1, title: "Plan the trip", profile: "pidu", archivedAt: 10 },
];

/** Which conversation the mocked session has open. */
const open = vi.hoisted(() => ({ id: 21 }));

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
    | "options"
  > => ({
    status: "connected",
    marks: new Map(),
    drafts: new Map(),
    sending: [],
    stopping: new Set(),
    workers: [],
    plans: new Map(),
    capabilities: new Set(["activity", "bot.marks", "diagnostics", "usage"]),
    conversations,
    activeConversationId: open.id,
    options: {
      models: [],
      profiles: [
        { id: "default", name: "" },
        { id: "empty", name: "" },
      ],
      defaultModel: "x",
    },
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
    },
  }),
}));

it("opens an archived cobot read-only, with Restore off until its bot is back (COD-201)", () => {
  vi.stubGlobal("window", { location: { search: "" } });
  try {
    const html = renderToStaticMarkup(createElement(ChatSession, { sessionId: "test" }));
    expect(html).toMatch(/<button[^>]*aria-controls="settings-panel"[^>]*>.*?Settings<\/button>/);
    expect(html).toContain("<p>Archived: read-only.</p>");
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*title="Restore Garden first.">Restore</);
    expect(html).toMatch(
      /<textarea[^>]*placeholder="Archived: restore it to send a message."[^>]*disabled=""/,
    );
    // No rename for an archived cobot, and the sidebar doesn't list archived bots.
    expect(html).not.toContain("Rename cobot");
    expect(html).not.toContain('class="bot-name">Garden');
  } finally {
    vi.unstubAllGlobals();
  }
});

it("offers no Look tab on an archived bot or a cobot: their looks can't change (MIPI-39)", () => {
  vi.stubGlobal("window", { location: { search: "" } });
  try {
    for (const id of [20, 21]) {
      open.id = id;
      const html = renderToStaticMarkup(createElement(ChatSession, { sessionId: "test" }));
      expect(html).toContain('id="bot-profile-details"');
      expect(html).not.toContain('role="tablist"');
    }
  } finally {
    open.id = 21;
    vi.unstubAllGlobals();
  }
});

it("lists archived bots, cobots and earlier chats in Settings, each to open or restore", () => {
  const html = renderToStaticMarkup(
    createElement(SettingsPanel, {
      conversations,
      disabled: false,
      onOpen: () => {},
      onRestore: () => {},
      onClose: () => {},
      initialSection: "archived",
    }),
  );
  expect(html).toContain(">Settings</h2>");
  expect(html).toMatch(/aria-current="page"><svg[^]*?<span>Archived</);
  expect(html.indexOf(">Garden<")).toBeLessThan(html.indexOf(">Seedlings<"));
  expect(html.indexOf(">Seedlings<")).toBeLessThan(html.indexOf(">Plan the trip<"));
  expect(html).toContain("Chat from before bots · comes back as a side chat");
  expect(html).toContain('aria-label="Open Plan the trip read-only"');
  expect(html).toMatch(/aria-label="Restore Plan the trip"><span class="ui-pill-text">Restore</);
  // A side chat whose bot is archived says so, and its Restore waits for the bot.
  expect(html).toContain("Cobot · Restore Garden first.");
  expect(html).toMatch(
    /disabled=""[^>]*aria-label="Restore Seedlings" title="Restore Garden first."/,
  );
  expect(html).not.toContain(">Delete<");
  // MiPi itself is never archived: only the app's own card names it.
  expect(html.slice(html.indexOf('aria-labelledby="archived-heading"'))).not.toContain(">MiPi<");
});

it("shows an archived chat's own profile, even one no picker offers (COD-201)", () => {
  vi.stubGlobal("window", { location: { search: "" } });
  open.id = 1;
  try {
    const html = renderToStaticMarkup(createElement(ChatSession, { sessionId: "test" }));
    expect(html).toContain("Archived: read-only. Restore it to talk to it again.");
    expect(html).toMatch(
      /<button[^>]*id="profile-picker"[^>]*disabled=""[^>]*>.*?class="choice-value">PiDu relay \(earlier\)<\/span>/,
    );
  } finally {
    open.id = 21;
    vi.unstubAllGlobals();
  }
});
