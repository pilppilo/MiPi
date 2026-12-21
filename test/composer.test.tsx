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
      showSystem: false,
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

  it("offers no Stop or Send now from an agent without run control, or in an archived chat", () => {
    for (const html of [
      render({ control: false, inbox: [queued(7)] }),
      render({ readOnly: true, inbox: [queued(7)] }),
    ]) {
      expect(buttons(html)).toEqual({ stop: false, send: true });
      expect(html).not.toContain("Send now");
      expect(html).toContain("Message 7");
    }
  });

  it("offers Queue for later while busy and shows Stopping until settlement", () => {
    expect(render({ draft: "next" })).toContain("Queue for later");
    expect(render({ draft: "next", running: false })).not.toContain("Queue for later");
    const html = render({ draft: "next", stopping: true });
    expect(html).toContain('role="status">Stopping');
    expect(html).not.toContain("Queue for later");
  });

  it("offers Send now only on the owner's own web messages still waiting", () => {
    const html = render({
      inbox: [queued(7), queued(8, { withdrawable: false }), queued(9, { mode: "steer" })],
    });
    expect(html.match(/>Send now</g)).toHaveLength(1);
    expect(html).toMatch(/Message 7.*Queued.*Send now.*Message 8.*Queued.*Message 9.*Steering/);
  });
});
