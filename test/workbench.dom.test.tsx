/** What the Workbench's buttons do for the bots working for the open one (MIPI-174). */
import { afterEach, expect, it, vi } from "vitest";
import { Workbench } from "../src/client/Workbench.tsx";
import type { ConversationSummary, WorkerSummary } from "../src/protocol.ts";
import { cleanup, click, mount } from "./helpers/dom.tsx";

afterEach(cleanup);

const conversations: ConversationSummary[] = [
  { id: 4, kind: "main", name: "Home" },
  { id: 6, kind: "bot", name: "Planner" },
  { id: 9, kind: "bot", name: "Reader" },
];

/** `open`'s Workbench, with `from` at work for it and waiting for a yes. */
function show(open: number, from: number) {
  const worker: WorkerSummary = {
    conversationId: from,
    parentId: open,
    task: "Compare them",
    more: 0,
    activity: { kind: "approval" },
  };
  const calls = {
    onStop: vi.fn(),
    onStopWorker: vi.fn(),
    onOpenBot: vi.fn(),
    onDecideApproval: vi.fn(async () => ({ ok: true as const })),
  };
  const { host } = mount(
    <Workbench
      bot={conversations.find(({ id }) => id === open)!}
      label={({ name }) => name ?? ""}
      bots={conversations}
      conversations={conversations}
      graph={undefined}
      tools={[]}
      activity={new Map()}
      unread={new Set()}
      approvals={[
        {
          id: "77",
          conversationId: from,
          tool: "plug_call",
          summary: "Create an issue",
          reason: "r",
          arguments: "{}",
        },
      ]}
      needsApproval={new Set()}
      paused={false}
      canDecideApproval
      stopping={new Set()}
      workers={[worker]}
      {...calls}
    />,
  );
  const button = (name: string) =>
    [...host.querySelectorAll("button")].find(
      (one) => one.getAttribute("aria-label") === name || one.textContent?.trim() === name,
    )!;
  return { host, button, ...calls };
}

it("stops only what a bot does for the open one, and opens that bot", () => {
  const { button, onStop, onStopWorker, onOpenBot } = show(6, 9);
  click(button("Stop Reader"));
  expect(onStopWorker).toHaveBeenCalledExactlyOnceWith(9);
  expect(onStop).not.toHaveBeenCalled();
  click(button("Open Reader"));
  expect(onOpenBot).toHaveBeenCalledExactlyOnceWith(9);
});

it("answers the card of the bot that asks", () => {
  const { button, onDecideApproval } = show(6, 9);
  click(button("Approve"));
  expect(onDecideApproval).toHaveBeenCalledOnce();
  expect(onDecideApproval.mock.calls[0]?.slice(0, 2)).toEqual(["77", "approve"]);
});

it("calls no lasting bot a cobot, the main one included", () => {
  for (const [open, from] of [
    [6, 9],
    [6, 4],
  ] as const) {
    expect(show(open, from).host.textContent).not.toMatch(/for a (cobot|helper)/);
    cleanup();
  }
});
