import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { conversationLabel } from "../src/client/names.ts";
import { QuickSwitcher } from "../src/client/QuickSwitcher.tsx";
import { conversationProvider } from "../src/client/session/switcher.ts";
import type { ConversationSummary } from "../src/protocol.ts";

/**
 * MIPI-131: the quick switcher as it first draws. What it finds is `switcher.test.ts`; that the keys, a click and focus
 * work was checked in a browser (the PR's notes).
 */
const conversations: readonly ConversationSummary[] = [
  { id: 1, kind: "main", name: "MiPi", latestEntryId: 10 },
  { id: 2, kind: "bot", name: "Groceries", latestEntryId: 40 },
  { id: 4, kind: "cobot", bot: 2, name: "Party list", latestEntryId: 20 },
  { id: 6, kind: "bot", name: "Gardening", archivedAt: 1, latestEntryId: 50 },
];

const render = (): string =>
  renderToStaticMarkup(
    createElement(QuickSwitcher, {
      providers: [conversationProvider(conversations, conversationLabel)],
      activity: new Map([[2, "running" as const]]),
      unread: new Set([4]),
      needsApproval: new Set<number>(),
      onPick: () => {},
      onClose: () => {},
    }),
  );

describe("the quick switcher (MIPI-131)", () => {
  it("is a modal dialog over a backdrop, its field a combobox pointing at the first row", () => {
    const html = render();
    expect(html).toMatch(
      /^<div class="switcher-layer"><button class="switcher-backdrop" type="button" tabindex="-1" aria-hidden="true"><\/button><div class="switcher" role="dialog" aria-modal="true" aria-label="Go to a bot or chat">/,
    );
    const list = /<div id="([^"]+)" class="switcher-list" role="listbox"/.exec(html)?.[1];
    expect(list).toBeDefined();
    const first = /role="option" aria-selected="true"/.exec(html);
    expect(first).not.toBeNull();
    expect(html).toMatch(
      new RegExp(
        `role="combobox" aria-label="Bot or chat name" aria-expanded="true" aria-controls="${list}" aria-autocomplete="list" aria-activedescendant="[^"]+-conversation-2"`,
      ),
    );
  });

  it("lists live bots and side chats under Bots & chats, most recent first, with marks, notes and dots", () => {
    const html = render();
    expect(html).toMatch(/class="switcher-heading" role="presentation">Bots &amp; chats<\/div>/);
    const names = [...html.matchAll(/<span class="bot-name">([^<]+)<\/span>/g)].map(
      ([, name]) => name,
    );
    expect(names).toEqual(["Groceries", "Party list", "MiPi"]);
    // Groceries works; its side chat names it and is unread, with no mark (as in the sidebar).
    expect(html).toMatch(
      /data-mood="working".*?Groceries<\/span><span class="bot-dot bot-dot--running"/,
    );
    expect(html).toMatch(
      /switcher-mark-space" aria-hidden="true"><\/span><span class="bot-name">Party list<\/span><span class="bot-note">Groceries<\/span><span class="bot-dot bot-dot--unread"/,
    );
    // Archived only when asked for, and the box starts unticked.
    expect(html).not.toContain("Gardening");
    expect(html).toMatch(
      /<label class="switcher-archived"><input type="checkbox"\/>Include archived<\/label>/,
    );
  });

  it("shows the keys on a desktop", () => {
    expect(render()).toMatch(/class="switcher-hints" aria-hidden="true">.*<kbd>Esc<\/kbd> close/);
  });
});

describe("the quick switcher with message search (MIPI-132)", () => {
  it("says it finds messages too, only where the agent offers it", () => {
    const html = renderToStaticMarkup(
      createElement(QuickSwitcher, {
        providers: [conversationProvider(conversations, conversationLabel)],
        activity: new Map(),
        unread: new Set<number>(),
        needsApproval: new Set<number>(),
        onPick: () => {},
        onClose: () => {},
        messages: {
          conversations,
          label: conversationLabel,
          search: async () => ({ kind: "superseded" as const }),
          onPick: () => {},
        },
      }),
    );
    expect(html).toContain('aria-label="Go to a bot, chat or message"');
    expect(html).toContain('placeholder="Go to a bot or chat, or search messages…"');
    // Without the capability, the switcher is as before (the first test above).
    expect(render()).toContain('placeholder="Go to a bot or chat…"');
  });
});
