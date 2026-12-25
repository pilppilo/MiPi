import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatSession } from "../src/client/ChatSession.tsx";
import type { PiSession } from "../src/client/usePiSession.ts";
import { BOT_MARKS_CAPABILITY, CORE_CAPABILITIES } from "../src/protocol.ts";

/**
 * COD-246: the web door shows an optional panel only when the agent advertises its capability. Chat itself (the bots
 * list, the transcript, the composer) is always there.
 */
const mocked = vi.hoisted(() => ({ capabilities: new Set<string>() }));

// Every panel that starts closed starts open here, so Settings and Activity render server-side.
vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  return {
    ...react,
    useState: <T,>(initial: T | (() => T)) =>
      react.useState(initial === false ? (true as T) : initial),
  };
});

// Settings itself is tested on its own (`settings-diagnostics.test.tsx`): here, only which sections it gets.
vi.mock("../src/client/SettingsPanel.tsx", () => ({
  SettingsPanel: ({
    diagnostics,
    vault,
    plugs,
    usage,
  }: {
    readonly diagnostics?: unknown;
    readonly vault?: boolean;
    readonly plugs?: boolean;
    readonly usage?: unknown;
  }) =>
    createElement("section", {
      id: "settings-panel",
      "data-diagnostics": diagnostics === undefined ? "off" : "on",
      "data-vault": vault === true ? "on" : "off",
      "data-plugs": plugs === true ? "on" : "off",
      "data-usage": usage === undefined ? "off" : "on",
    }),
}));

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
    | "usage"
    | "approvals"
    | "decideApproval"
    | "held"
    | "answerHeld"
  > => ({
    status: "connected",
    marks: new Map(),
    drafts: new Map(),
    sending: [],
    stopping: new Set(),
    workers: [],
    capabilities: mocked.capabilities,
    conversations: [
      { id: 1, kind: "main", name: "MiPi" },
      { id: 2, kind: "bot", name: "Reader" },
    ],
    approvals: [1, 2].map((conversationId) => ({
      id: String(conversationId),
      conversationId,
      tool: "remember",
      summary: "Save memory",
      reason: "This turn read a web page.",
      arguments: "{}",
    })),
    decideApproval: async () => ({ ok: true }),
    held: [
      {
        id: "3",
        conversationId: 1,
        number: 1,
        tool: "plug_call",
        summary: "Call post on Board",
        reason: "post is set to Ask first.",
        arguments: "{}",
        expiresAt: 0,
        // It runs: no dot of its own beside the approvals'.
        running: true,
      },
    ],
    answerHeld: async () => ({ ok: true }),
    activeConversationId: 1,
    activeConversation: {
      id: 1,
      entries: [],
      earlier: false,
      gaps: [],
      live: null,
      tools: [],
      compactions: [],
      queued: [],
      typing: [],
    },
    activity: { tasks: {} },
    usage: { day: "2026-11-27", spent: 0.5, runs: { used: 1, cap: 50 }, providers: [], models: [] },
  }),
}));

const render = (capabilities: readonly string[]): string => {
  mocked.capabilities = new Set(capabilities);
  vi.stubGlobal("window", { location: { search: "" } });
  return renderToStaticMarkup(createElement(ChatSession, { sessionId: "test" }));
};

/** What the page shows of each optional panel. */
const panels = (html: string) => ({
  vault: html.includes('data-vault="on"'),
  usage: html.includes('data-usage="on"'),
  activity: /class="[^"]*\bactivity-toggle\b/.test(html) && html.includes('id="activity-panel"'),
  approvals: html.includes('class="approval-card"'),
  "actions.held": html.includes("held-list"),
  diagnostics: html.includes('data-diagnostics="on"'),
});

/** Chat works whatever is advertised. */
const expectChat = (html: string) => {
  expect(html).toContain('id="conversations-heading"');
  expect(html).toContain('id="transcript-heading"');
  expect(html).toContain("<textarea");
  expect(html).toContain('id="settings-panel"');
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("capability-gated panels (COD-246)", () => {
  it("shows every panel the agent advertises", () => {
    const html = render(CORE_CAPABILITIES);
    expectChat(html);
    // Usage is only in Settings (MIPI-82): the chat shows no spend.
    expect(html).not.toMatch(/\$\d|Today/);
    expect(panels(html)).toEqual({
      vault: true,
      usage: true,
      activity: true,
      diagnostics: true,
      approvals: true,
      "actions.held": true,
    });
  });

  it("shows chat alone with no capabilities, as from an older agent", () => {
    const html = render([]);
    expectChat(html);
    expect(panels(html)).toEqual({
      vault: false,
      usage: false,
      activity: false,
      diagnostics: false,
      approvals: false,
      "actions.held": false,
    });
    expect(html).not.toContain("session-workspace--activity-open");
  });

  for (const off of CORE_CAPABILITIES) {
    it(`leaves out only ${off} when it is off`, () => {
      const html = render(CORE_CAPABILITIES.filter((id) => id !== off));
      expectChat(html);
      expect(panels(html)).toEqual({
        vault: off !== "vault",
        usage: off !== "usage",
        activity: off !== "activity",
        diagnostics: off !== "diagnostics",
        approvals: off !== "approvals",
        "actions.held": off !== "actions.held",
      });
      expect(html.includes("approval-banner")).toBe(off !== "approvals");
      expect(html.includes("bot-dot--approval")).toBe(off !== "approvals");
      expect(html.includes("drawer-approval-dot")).toBe(off !== "approvals");
    });
  }

  it("offers the bot panel's Look tab only when the agent keeps looks, opening on Details (MIPI-39)", () => {
    const html = render([...CORE_CAPABILITIES, BOT_MARKS_CAPABILITY]);
    expect(html).toMatch(/role="tablist" aria-label="Bot panel"/);
    expect(html).toMatch(
      /role="tab" aria-selected="true" aria-controls="bot-profile-details">Details</,
    );
    expect(html).toMatch(
      /role="tab" aria-selected="false" aria-controls="bot-profile-look">.*Look<\/button>/,
    );
    expect(html).toMatch(/id="bot-profile-details" role="tabpanel"/);
    expect(html).not.toContain('class="look-editor"');

    const older = render(CORE_CAPABILITIES);
    expect(older).not.toContain('role="tablist"');
    expect(older).toMatch(/class="bot-profile-details" id="bot-profile-details">/);
  });

  it("gives Settings a Plugs section only when the agent advertises plugs (MIPI-139)", () => {
    expect(render(CORE_CAPABILITIES)).toContain('data-plugs="off"');
    expect(render([...CORE_CAPABILITIES, "plugs"])).toContain('data-plugs="on"');
  });

  it("ignores a capability it has no panel for", () => {
    expect(panels(render(["future.thing"]))).toEqual({
      vault: false,
      usage: false,
      activity: false,
      diagnostics: false,
      approvals: false,
      "actions.held": false,
    });
  });
});
