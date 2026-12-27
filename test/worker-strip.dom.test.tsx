/** The strip of bots working for the open chat (MIPI-157 PR 4), and the one Stopping state it shares (MIPI-178). */
import { afterEach, describe, expect, it, vi } from "vitest";
import { activityText, WorkerStatusBar, workersOf } from "../src/client/WorkerStatusBar.tsx";
import { stoppingConversations } from "../src/client/session/stopping.ts";
import type {
  PlanStepStatus,
  PlanSummary,
  TaskGraph,
  WorkerActivity,
  WorkerSummary,
} from "../src/protocol.ts";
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

describe("a plan in the box (MIPI-174)", () => {
  const plan = (...statuses: PlanStepStatus[]): PlanSummary => ({
    entries: statuses.map((status, at) => ({ id: `s${at}`, content: `Step ${at + 1}`, status })),
    updatedAt: 1,
  });
  const toggle = (container: HTMLElement) =>
    container.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
  const steps = (container: HTMLElement) =>
    [...container.querySelectorAll(".plan-step")].map((step) => step.textContent);

  it("names the step a bot is on, counts them without the dropped one, and opens to the list", () => {
    const { container, onOpen } = show([
      row(
        6,
        { kind: "thinking" },
        { plan: plan("completed", "cancelled", "in_progress", "pending"), more: 1 },
      ),
    ]);
    expect(container.textContent).toContain("Coder · Step 3");
    expect(container.textContent).toContain("1 of 3 · Fix the test · 1 more");
    expect(steps(container)).toEqual([]);
    click(toggle(container));
    expect(toggle(container).getAttribute("aria-expanded")).toBe("true");
    expect(steps(container)).toEqual([
      "Done: Step 1",
      "Dropped: Step 2",
      "Now: Step 3",
      "To do: Step 4",
    ]);
    expect(onOpen).not.toHaveBeenCalled();
    click(toggle(container));
    expect(steps(container)).toEqual([]);
  });

  it("says what the bot does where the plan can't: it waits, stops, or has no step left", () => {
    const text = (activity: WorkerActivity, of: PlanSummary) =>
      show([row(6, activity, { plan: of })]).container.textContent;
    const open = plan("in_progress", "pending");
    expect(text({ kind: "approval" }, open)).toContain("Coder needs your yes");
    expect(text({ kind: "stopping" }, open)).toContain("Coder is stopping");
    expect(text({ kind: "queued" }, open)).toContain("Coder is waiting its turn");
    expect(text({ kind: "thinking" }, plan("completed"))).toContain("Coder is thinking1 of 1");
    expect(text({ kind: "thinking" }, plan("cancelled"))).toContain(
      "Coder is thinkingFix the test",
    );
  });

  it("shows the open chat's own plan above the bots', with nothing to open or stop", () => {
    const own = { plan: plan("completed", "in_progress"), working: true };
    const { container } = show([row(6, { kind: "thinking" })], { own });
    const [first, second] = [...container.querySelectorAll(".worker-item")];
    expect(first?.textContent).toBe("Step 21 of 2");
    expect(first?.querySelectorAll("button")).toHaveLength(1);
    expect(first?.querySelector(".worker-mark--working")).not.toBeNull();
    expect(second?.textContent).toContain("Coder is thinking");
    // Alone too, and still once nothing runs or no step is left.
    const idle = show([], { own: { ...own, working: false } }).container;
    expect(idle.textContent).toBe("Step 21 of 2");
    expect(idle.querySelector(".worker-mark--working")).toBeNull();
    const done = show([], { own: { plan: plan("completed", "completed"), working: true } });
    expect(done.container.textContent).toBe("Plan done2 of 2");
    expect(done.container.querySelector(".worker-mark--working")).toBeNull();
    expect(done.container.querySelector(".worker-mark--done")).not.toBeNull();
    const dropped = show([], { own: { plan: plan("cancelled"), working: false } });
    expect(dropped.container.textContent).toBe("Plan dropped");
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
