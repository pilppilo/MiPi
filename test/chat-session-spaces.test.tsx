import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatSession } from "../src/client/ChatSession.tsx";
import type { PiSession } from "../src/client/usePiSession.ts";

/** COD-249: the page's spaces follow the agent's capabilities, and `?space=workbench` opens Workbench. */
const mocked = vi.hoisted(() => ({ capabilities: new Set<string>() }));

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
  > => ({
    status: "connected",
    marks: new Map(),
    drafts: new Map(),
    sending: [],
    stopping: new Set(),
    workers: [],
    plans: new Map(),
    capabilities: mocked.capabilities,
    conversations: [
      { id: 4, kind: "main", name: "MiPi", latestEntryId: 12 },
      { id: 6, kind: "bot", name: "Planner" },
    ],
    activeConversationId: 4,
    activeConversation: {
      id: 4,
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
  }),
}));

const render = (
  capabilities: readonly string[],
  search = "",
  stored: Record<string, string> = {},
): string => {
  mocked.capabilities = new Set(capabilities);
  vi.stubGlobal("window", {
    location: { search },
    localStorage: { getItem: (key: string) => stored[key] ?? null, setItem: () => {} },
  });
  return renderToStaticMarkup(createElement(ChatSession, { sessionId: "test" }));
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("spaces on the page (COD-249)", () => {
  it("shows Chat alone, with no way to another space, when the agent backs no other space", () => {
    const html = render([]);
    expect(html).not.toContain("space-link");
    expect(html).not.toContain("space-switch");
    expect(html).toContain('class="transcript"');
    // A link into Workbench lands on Chat when nothing backs it.
    expect(render([], "?space=workbench")).not.toContain('class="workbench"');
  });

  it("offers Workbench in the sidebar and the header once the agent advertises activity", () => {
    const html = render(["activity"]);
    expect(html.match(/space-link/g)).toHaveLength(1);
    expect(html).toMatch(/class="icon-button space-switch"[^>]*aria-label="Open Workbench"/);
    expect(html).toContain('class="transcript"');
  });

  it("opens Workbench from the page's link, in place of the transcript", () => {
    const html = render(["activity"], "?space=workbench");
    expect(html).toContain('class="workbench"');
    expect(html).not.toContain('class="transcript"');
    expect(html).toContain("Nothing running. MiPi is asleep.");
    expect(html).toMatch(/<strong>Planner<\/strong>/);
    expect(html).toMatch(/space-link" type="button" aria-current="page"/);
    expect(html).toContain('aria-label="Open Chat"');
  });

  it("keeps the space in the drawer's bot links, so opening a bot stays in Workbench", () => {
    expect(render(["activity"], "?space=workbench")).toContain(
      'href="?conversation=6&amp;space=workbench"',
    );
    const chat = render(["activity"]);
    expect(chat).toContain('href="?conversation=6"');
    expect(chat).not.toContain('space=workbench"');
  });

  it("opens Chat from a retired Vault link even when the vault capability is available", () => {
    const html = render(["activity", "vault"], "?space=vault");
    expect(html).not.toContain('class="vault-scroll"');
    expect(html).toContain('class="transcript"');
    expect(html).toContain('class="prompt-bar"');
    expect(html).toContain('href="?conversation=6"');
    expect(html).not.toContain("space=vault");
  });

  it("leaves the open bot's new messages unread while its Workbench shows", () => {
    // MiPi was read up to entry 10 on this device, and has 12.
    const stored = {
      "mipi:last-read:test": JSON.stringify({ seeded: true, entries: { "4": 10 } }),
    };
    expect(render(["activity"], "?space=workbench", stored)).toContain("bot-dot--unread");
    expect(render(["activity"], "", stored)).not.toContain("bot-dot--unread");
  });
});
