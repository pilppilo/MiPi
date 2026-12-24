/** The strip of bots working for the open chat (MIPI-157 PR 4), and the one Stopping state it shares (MIPI-178). */
import { afterEach, describe, expect, it, vi } from "vitest";
import { activityText, WorkerStatusBar, workersOf } from "../src/client/WorkerStatusBar.tsx";
import { stoppingConversations } from "../src/client/session/stopping.ts";
import type { TaskGraph, WorkerActivity, WorkerSummary } from "../src/protocol.ts";
import { cleanup, click, mount } from "./helpers/dom.tsx";

afterEach(cleanup);

const row = (
  conversationId: number,
  activity: WorkerActivity,
  overrides: Partial<WorkerSummary> = {},
): WorkerSummary => ({
  conversationId,
  parentId: 1,
  task: "Fix the test",
  more: 0,
  activity,
  ...overrides,
});
const names = new Map([
  [6, "Coder"],
  [9, "Reader"],
]);
const show = (
  workers: readonly WorkerSummary[],
  overrides: Partial<Parameters<typeof WorkerStatusBar>[0]> = {},
) => {
  const onOpen = vi.fn();
  const onStop = vi.fn();
  const { host: container } = mount(
    <WorkerStatusBar
      workers={workers}
      label={(id) => names.get(id) ?? "Bot"}
      stopping={new Set()}
      onOpen={onOpen}
      onStop={onStop}
      {...overrides}
    />,
  );
  const button = (label: string) =>
    container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  return { container, onOpen, onStop, button };
};

describe("the strip", () => {
  it("is only for the open chat, and gone when nothing works for it", () => {
    const all = [row(6, { kind: "thinking" }), row(9, { kind: "thinking" }, { parentId: 2 })];
    expect(workersOf(all, 1).map(({ conversationId }) => conversationId)).toEqual([6]);
    expect(workersOf(all, undefined)).toEqual([]);
    expect(show([]).container.textContent).toBe("");
  });

  it("names the bot, its task and what it does now, and opens or stops that bot", () => {
    const { container, onOpen, onStop, button } = show([
      row(6, { kind: "tools", names: ["web_fetch", "some_new_tool"] }, { more: 2 }),
      row(9, { kind: "queued" }),
    ]);
    const [coder, reader] = [...container.querySelectorAll("li")].map((li) => li.textContent);
    expect(coder).toContain("Coder · Fix the test");
    expect(coder).toContain("Web pages, Some new tool · 2 more");
    expect(reader).toContain("Queued");
    click(button("Open Reader")!);
    expect(onOpen).toHaveBeenCalledExactlyOnceWith(9);
    click(button("Stop Coder")!);
    expect(onStop).toHaveBeenCalledExactlyOnceWith(6);
  });

  it("says Stopping… instead of Stop, but never for work that only waits", () => {
    const { container, button } = show([row(6, { kind: "thinking" }), row(9, { kind: "queued" })], {
      stopping: new Set([6, 9]),
    });
    expect(container.querySelector("li")?.textContent).toContain("Stopping…");
    expect(button("Stop Coder")).toBeNull();
    // Reader is being stopped in its own chat: this chat's task still waits there.
    expect(button("Stop Reader")).not.toBeNull();
  });

  it("offers no Stop where it can't be used", () => {
    const { button } = show([row(6, { kind: "approval" })], { onStop: undefined });
    expect(button("Open Coder")).not.toBeNull();
    expect(button("Stop Coder")).toBeNull();
    expect(activityText({ kind: "approval" })).toBe("Waiting for approval");
  });
});

describe("what is stopping (MIPI-178)", () => {
  const graph = (abortRequested: boolean, kind = "pi.generation") =>
    ({
      tasks: { "1": { id: 1, kind, conversationId: 7, abortRequested } },
    }) as unknown as TaskGraph;

  it("is what this tab stopped, and what the agent says is ending anywhere", () => {
    const pressed = new Set([6]);
    expect(stoppingConversations(pressed, graph(false), [])).toBe(pressed);
    expect(stoppingConversations(pressed, graph(true, "pi.tool"), [])).toBe(pressed);
    expect([
      ...stoppingConversations(pressed, graph(true), [
        row(9, { kind: "stopping" }),
        row(6, { kind: "stopping" }),
      ]),
    ]).toEqual([6, 7, 9]);
  });
});
