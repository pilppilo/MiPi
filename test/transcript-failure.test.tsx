import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Transcript } from "../src/client/Transcript.tsx";
import type { ConversationFailure } from "../src/client/session/session-state.ts";
import type { PiSession } from "../src/client/usePiSession.ts";

const render = (failure: ConversationFailure, showSystem: boolean): string => {
  vi.stubGlobal("window", { location: { search: "" } });
  const session = {
    activeConversationId: 1,
    conversations: [],
    sending: [],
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
      failure,
    },
  } as unknown as PiSession;
  return renderToStaticMarkup(
    <Transcript session={session} showSystem={showSystem} readOnly={false} />,
  );
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("what ended without a result, below the chat (MIPI-243)", () => {
  const compaction = (message: string): ConversationFailure => ({
    kind: "Compaction",
    taskId: 10,
    message,
  });

  it("keeps a failed compaction out of the quiet chat", () => {
    const html = render(compaction("No credits remaining"), false);
    expect(html).not.toContain("No credits remaining");
    expect(html).not.toContain("transcript-note");
    expect(html).not.toContain("transcript-error");
  });

  it("says it in a plain note with the system entries, ending the sentence once", () => {
    for (const message of ["No credits remaining", "No credits remaining."]) {
      const html = render(compaction(message), true);
      expect(html).toContain(
        '<p class="transcript-note" role="status">Couldn&#x27;t shorten this chat: ' +
          "No credits remaining. Replies still work.</p>",
      );
      expect(html).not.toContain("transcript-error");
    }
  });

  it("shows a failed run in both", () => {
    for (const showSystem of [false, true]) {
      expect(render({ kind: "Run", taskId: 9, message: "No credits" }, showSystem)).toContain(
        '<p class="transcript-error" role="alert">Run failed: No credits</p>',
      );
    }
  });
});
