import { afterEach, expect, it, vi } from "vitest";
import type { ConversationSnapshot } from "../src/client/session/session-state.ts";
import { Transcript } from "../src/client/Transcript.tsx";
import type { PiSession } from "../src/client/usePiSession.ts";
import { cleanup, mount } from "./helpers/dom.tsx";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("clears the previous scroll timeout and listener when jumping again", () => {
  vi.useFakeTimers();
  const setTimeout = vi.spyOn(window, "setTimeout");
  const clearTimeout = vi.spyOn(window, "clearTimeout");
  const conversation: ConversationSnapshot = {
    id: 1,
    entries: [1, 2].map((id) => ({
      id,
      conversationId: 1,
      kind: "pi.user",
      role: "user",
      text: "Message",
      canFork: false,
    })),
    earlier: false,
    gaps: [],
    live: null,
    tools: [],
    compactions: [],
    queued: [],
    typing: [],
    agent: { model: { provider: "opencode-go", modelId: "deepseek" } },
  };
  const view = (entryId: number) => {
    const session = {
      activeConversationId: conversation.id,
      activeConversation: conversation,
      sending: [],
      jump: { status: "ready", conversationId: conversation.id, entryId },
      clearJump: vi.fn(),
    } as Pick<
      PiSession,
      "activeConversationId" | "activeConversation" | "sending" | "jump" | "clearJump"
    >;
    return <Transcript session={session as PiSession} showSystem={false} readOnly={false} />;
  };
  const mounted = mount(view(1));
  const transcript = document.querySelector(".transcript")!;
  const removeListener = vi.spyOn(transcript, "removeEventListener");
  const timerIndex = setTimeout.mock.calls.findIndex(([, delay]) => delay === 1_000);
  expect(timerIndex).toBeGreaterThanOrEqual(0);
  const firstTimer = setTimeout.mock.results[timerIndex]?.value;

  mounted.rerender(view(2));

  expect(clearTimeout).toHaveBeenCalledWith(firstTimer);
  expect(removeListener).toHaveBeenCalledWith("scrollend", expect.any(Function));
  expect(document.querySelector("[data-entry-id='2']")?.classList).toContain("transcript-jumped");
});
