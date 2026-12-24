import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Composer } from "../src/client/Composer.tsx";
import type { PiSession } from "../src/client/usePiSession.ts";
import type { QueuedInput } from "../src/protocol.ts";

const queued = (submissionId: number, more: Partial<QueuedInput> = {}): QueuedInput => ({
  submissionId,
  mode: "followUp",
  text: `Message ${submissionId}`,
  withdrawable: true,
  ...more,
});

function render({
  draft = "",
  running = true,
  control = true,
  stopping = false,
  readOnly = false,
  inbox = [] as readonly QueuedInput[],
} = {}): string {
  const session: Partial<PiSession> = {
    status: "connected",
    capabilities: new Set(control ? ["run.control"] : []),
    activeConversationId: 1,
    activeConversation: {
      id: 1,
      entries: [],
      earlier: false,
      gaps: [],
      live: running ? { active: true, text: "" } : null,
      tools: [],
      compactions: [],
      queued: inbox,
      typing: [],
    },
    drafts: new Map([[1, draft]]),
    sending: [],
    stopping: new Set(stopping ? [1] : []),
  };
  return renderToStaticMarkup(
    createElement(Composer, {
      session: session as PiSession,
      name: "MiPi",
      readOnly,
      promptRef: null,
    }),
  );
}
const buttons = (html: string) => ({
  stop: html.includes('aria-label="Stop"'),
  send: html.includes('aria-label="Send"'),
});

describe("the composer while a reply runs (MIPI-129)", () => {
  it("shows Stop alone, and Stop with Send once there is text", () => {
    expect(buttons(render())).toEqual({ stop: true, send: false });
    expect(buttons(render({ draft: "next" }))).toEqual({ stop: true, send: true });
    expect(buttons(render({ running: false }))).toEqual({ stop: false, send: true });
  });

  it("offers no Stop from an agent without run control, or in an archived chat", () => {
    for (const html of [render({ control: false }), render({ readOnly: true })]) {
      expect(buttons(html)).toEqual({ stop: false, send: true });
    }
  });

  it("offers one way to send, and shows Stopping until settlement", () => {
    for (const running of [true, false]) {
      const html = render({ draft: "next", running });
      expect(html).toContain('aria-label="Send" title="Send"');
      expect(html).not.toMatch(/Queue|Send now|Steer/);
    }
    expect(render({ draft: "next", stopping: true })).toContain('role="status">Stopping');
  });

  it("leaves waiting messages to the chat (MIPI-157)", () => {
    const html = render({ inbox: [queued(7), queued(8, { mode: "steer" })] });
    expect(html).not.toMatch(/Message [78]|Queued|Steering/);
  });
});
