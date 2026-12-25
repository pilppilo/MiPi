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
    // One the list doesn't know is named, never described with made-up words.
    expect(coder).toContain("Coder is reading web pages, using Some new tool");
    expect(coder).toContain("Fix the test · 2 more");
    expect(reader).toContain("Reader is waiting its turn");
    click(button("Open Reader")!);
    expect(onOpen).toHaveBeenCalledExactlyOnceWith(9);
    click(button("Stop Coder")!);
    expect(onStop).toHaveBeenCalledExactlyOnceWith(6);
  });

  it("says it is stopping instead of offering Stop, but never for work that only waits", () => {
    const { container, button } = show([row(6, { kind: "thinking" }), row(9, { kind: "queued" })], {
      stopping: new Set([6, 9]),
    });
    expect(container.querySelector("li")?.textContent).toContain("Coder is stopping");
    expect(button("Stop Coder")).toBeNull();
    // Reader is being stopped in its own chat: this chat's task still waits there.
    expect(button("Stop Reader")).not.toBeNull();
  });

  it("offers no Stop where it can't be used", () => {
    const { button } = show([row(6, { kind: "approval" })], { onStop: undefined });
    expect(button("Open Coder")).not.toBeNull();
    expect(button("Stop Coder")).toBeNull();
    expect(activityText({ kind: "approval" })).toBe("needs your yes");
    expect(activityText({ kind: "thinking" })).toBe("is thinking");
  });

  it("turns a ring only while a bot works, and says each thing once", () => {
    const { container } = show([
      row(6, { kind: "thinking" }),
      row(9, { kind: "queued" }),
      row(12, { kind: "approval" }),
    ]);
    expect(
      [...container.querySelectorAll(".worker-mark")].map((m) => m.getAttribute("class")),
    ).toEqual([
      "worker-mark worker-mark--working",
      "worker-mark",
      "worker-mark worker-mark--approval",
    ]);
    // Two tools that do the same thing.
    expect(activityText({ kind: "tools", names: ["bash", "powershell"] })).toBe(
      "is running commands on your computer",
    );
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
