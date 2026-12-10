/**
 * The quick switcher's message search in a live DOM (MIPI-132): the search runs only when asked, a found message is
 * selected for Enter only while its answer still fits what's typed, and picking one hands back where it is.
 */
import { act } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { conversationLabel } from "../src/client/names.ts";
import { QuickSwitcher } from "../src/client/QuickSwitcher.tsx";
import type { HistorySearchOutcome } from "../src/client/session/session-client.ts";
import { conversationProvider } from "../src/client/session/switcher.ts";
import type { ConversationSummary } from "../src/protocol.ts";
import { cleanup, mount, press, type } from "./helpers/dom.tsx";

afterEach(cleanup);

const conversations: readonly ConversationSummary[] = [
  { id: 1, kind: "main", name: "MiPi", latestEntryId: 10 },
  { id: 2, kind: "bot", name: "Tulip shop", latestEntryId: 40 },
];

const done = (query: string, matches: number): HistorySearchOutcome => ({
  kind: "done",
  answer: {
    query,
    includeArchived: false,
    matches: Array.from({ length: matches }, (_, index) => ({
      conversationId: 1,
      entryId: 100 - index,
      role: "user" as const,
      snippet: `plant ${query}`,
      matchStart: 6,
      matchLength: query.length,
    })),
    moreMatches: false,
    scanLimitHit: false,
  },
});

function setup() {
  const searches: { query: string; resolve: (outcome: HistorySearchOutcome) => void }[] = [];
  const picked: [number, number][] = [];
  mount(
    <QuickSwitcher
      providers={[conversationProvider(conversations, conversationLabel)]}
      activity={new Map()}
      unread={new Set()}
      needsApproval={new Set()}
      onPick={() => {}}
      onClose={() => {}}
      messages={{
        conversations,
        label: conversationLabel,
        search: (query) =>
          new Promise((resolve) => {
            searches.push({ query, resolve });
          }),
        onPick: (conversationId, entryId) => picked.push([conversationId, entryId]),
      }}
    />,
  );
  const input = document.querySelector<HTMLInputElement>(".switcher-input")!;
  const selected = () =>
    document.querySelector('[role="option"][aria-selected="true"]')?.textContent ?? "";
  const answer = async (outcome: HistorySearchOutcome) => {
    await act(async () => {
      searches.at(-1)!.resolve(outcome);
      await Promise.resolve();
    });
  };
  return { input, searches, picked, selected, answer };
}

describe("message search in the quick switcher (MIPI-132)", () => {
  it("searches only when asked, then Enter opens the first message found", async () => {
    const { input, searches, picked, selected, answer } = setup();
    type(input, "tulip");
    expect(searches).toEqual([]);
    // Enter still opens the top bot first; the search row is below it.
    expect(selected()).toContain("Tulip shop");
    press("ArrowDown", input);
    expect(selected()).toContain("Search messages for");
    press("Enter", input);
    expect(searches.map(({ query }) => query)).toEqual(["tulip"]);
    await answer(done("tulip", 2));
    expect(selected()).toContain("plant tulip");
    press("Enter", input);
    expect(picked).toEqual([[1, 100]]);
  });

  it("leaves the selection alone when the answer comes after the text changed, or finds nothing (review of #149)", async () => {
    const { input, selected, answer } = setup();
    type(input, "tulip");
    press("ArrowDown", input);
    press("Enter", input);
    // Typed on while the search was on its way: its answer isn't drawn, and nothing moves.
    type(input, "tulips");
    const before = selected();
    await answer(done("tulip", 2));
    expect(selected()).toBe(before);
    expect(document.querySelector(".switcher-message")).toBeNull();

    press("ArrowDown", input);
    press("Enter", input);
    await answer(done("tulips", 0));
    // Nothing found: the note says so, and the selection stays on the search row.
    expect(document.querySelector(".switcher-note")?.textContent).toBe("No messages found.");
    expect(selected()).toContain("Search messages for");
  });

  it("names the list for what it holds", () => {
    setup();
    expect(document.querySelector('[role="listbox"]')?.getAttribute("aria-label")).toBe(
      "Bots, chats and messages",
    );
  });
});
