/** The strip of bots working for the open chat (MIPI-157 PR 4), and the one Stopping state it shares (MIPI-178). */
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  activityText,
  planInChat,
  ANSWER_WAIT_MS,
  workerApprovals,
  WorkerBox,
  WorkerStatusBar,
  workersOf,
} from "../src/client/WorkerStatusBar.tsx";
import { clockTime } from "../src/client/clock-time.ts";
import { stoppingConversations } from "../src/client/session/stopping.ts";
import type {
  ApprovalSummary,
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
    expect(text({ kind: "thinking" }, plan("completed"))).toContain("Coder is thinking, 1 of 1");
    expect(text({ kind: "thinking" }, plan("cancelled"))).toContain(
      "Coder is thinking, Fix the test",
    );
  });

  it("shows the open chat's own plan above the bots', with nothing to open or stop", () => {
    const own = { plan: plan("completed", "in_progress"), working: true, approval: false };
    const { container } = show([row(6, { kind: "thinking" })], { own });
    const [first, second] = [...container.querySelectorAll(".worker-item")];
    expect(first?.textContent).toBe("Step 2, 1 of 2");
    expect(first?.querySelectorAll("button")).toHaveLength(1);
    expect(first?.querySelector(".worker-mark--working")).not.toBeNull();
    expect(second?.textContent).toContain("Coder is thinking");
    // Alone too, and still once nothing runs or no step is left.
    const idle = show([], { own: { ...own, working: false } }).container;
    expect(idle.textContent).toBe("Step 2, 1 of 2");
    expect(idle.querySelector(".worker-mark--working")).toBeNull();
    const done = show([], { own: { ...own, plan: plan("completed", "completed") } });
    expect(done.container.textContent).toBe("Plan done, 2 of 2");
    expect(done.container.querySelector(".worker-mark--working")).toBeNull();
    expect(done.container.querySelector(".worker-mark--done")).not.toBeNull();
    const dropped = show([], { own: { ...own, plan: plan("cancelled"), working: false } });
    expect(dropped.container.textContent).toBe("Plan dropped");
    // Its approval card is in this chat: the run waits, so nothing turns.
    const asks = show([], { own: { ...own, approval: true } }).container;
    expect(asks.querySelector(".worker-mark--approval")).not.toBeNull();
    expect(asks.querySelector(".worker-mark--working")).toBeNull();
    const after = show([], { own: { ...own, plan: plan("completed"), approval: true } }).container;
    expect(after.querySelector(".worker-mark--done")).not.toBeNull();
  });

  it("opens the chat's own list too, and says what the box holds", () => {
    const own = { plan: plan("completed", "pending"), working: true, approval: false };
    const label = (container: HTMLElement) =>
      container.querySelector(".worker-strip")?.getAttribute("aria-label");
    const alone = show([], { own }).container;
    click(toggle(alone));
    expect(steps(alone)).toEqual(["Done: Step 1", "To do: Step 2"]);
    click(toggle(alone));
    expect(steps(alone)).toEqual([]);
    expect(label(alone)).toBe("Plan");
    const bots = [row(6, { kind: "thinking" })];
    expect(label(show(bots, { own }).container)).toBe("Plan, and bots working for this chat");
    expect(label(show(bots).container)).toBe("Bots working for this chat");
  });

  it("says when an opened plan was last updated, with the day when it wasn't today", () => {
    const now = new Date(2026, 11, 27, 18, 0).getTime();
    const today = new Date(2026, 11, 27, 14, 14);
    const before = new Date(2026, 11, 26, 14, 14);
    // As this computer writes a time and a day, which isn't the same everywhere.
    const time = today.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    const day = before.toLocaleDateString([], { month: "short", day: "numeric" });
    expect(clockTime(today.getTime(), now)).toBe(time);
    expect(clockTime(before.getTime(), now)).toBe(`${day}, ${time}`);
    // Years ago, so never today.
    const updatedAt = new Date(2020, 0, 5, 14, 14).getTime();
    const { container } = show([
      row(6, { kind: "thinking" }, { plan: { ...plan("pending"), updatedAt } }),
    ]);
    expect(container.textContent).not.toContain("Updated");
    click(toggle(container));
    expect(container.querySelector(".plan-updated")?.textContent).toBe(
      `Updated ${clockTime(updatedAt)}`,
    );
  });

  it("opens its lists by itself on the Workbench's page, and they still close", () => {
    const { container } = show([row(6, { kind: "thinking" }, { plan: plan("in_progress") })], {
      onPage: true,
    });
    expect(steps(container)).toEqual(["Now: Step 1"]);
    click(toggle(container));
    expect(steps(container)).toEqual([]);
  });

  it("starts the next plan of a bot closed", () => {
    const bar = (of?: PlanSummary) => (
      <WorkerStatusBar
        workers={[row(6, { kind: "thinking" }, of === undefined ? {} : { plan: of })]}
        label={() => "Coder"}
        stopping={new Set()}
        onOpen={() => {}}
      />
    );
    const ui = mount(bar(plan("in_progress")));
    click(toggle(ui.host));
    expect(steps(ui.host)).toHaveLength(1);
    ui.rerender(bar());
    ui.rerender(bar(plan("in_progress", "pending")));
    expect(steps(ui.host)).toEqual([]);
  });

  it("opens a long list with the step it is on in the middle, under its row, and a finished one at its row", () => {
    // A box of 256 at 500, a row of 52 at its top, and steps below it.
    let tall = 40;
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element,
    ) {
      const at = [...document.querySelectorAll(".plan-step")].indexOf(this as HTMLElement);
      if (at !== -1) return new DOMRect(0, 552 + at * tall, 300, tall);
      return new DOMRect(0, 500, 300, this.classList.contains("worker-strip") ? 256 : 52);
    });
    const opened = (...statuses: PlanStepStatus[]) => {
      const { container } = show([row(6, { kind: "thinking" }, { plan: plan(...statuses) })]);
      click(toggle(container));
      const top = container.querySelector(".worker-strip")!.scrollTop;
      cleanup();
      return top;
    };
    const before = Array.from({ length: 6 }, (): PlanStepStatus => "completed");
    // The seventh step's middle, 812, goes to the middle of what is left: 500 + 52 + 102.
    expect(opened(...before, "in_progress", "pending")).toBe(158);
    // None in progress: the next one is the current one.
    expect(opened(...before, "pending", "pending")).toBe(158);
    expect(opened(...before, "completed")).toBe(0);
    // Taller than the 204 that are left: its start goes right under the row.
    tall = 300;
    expect(opened(...before, "in_progress")).toBe(6 * 300);
    vi.restoreAllMocks();
  });
});

describe("the slim row (MIPI-245)", () => {
  const plan = (...statuses: PlanStepStatus[]): PlanSummary => ({
    entries: statuses.map((status, at) => ({ id: `s${at}`, content: `Step ${at + 1}`, status })),
    updatedAt: 1,
  });
  const own = { plan: plan("completed", "in_progress"), working: true, approval: false };
  const box = (overrides: Partial<Parameters<typeof WorkerBox>[0]> = {}) => (
    <WorkerBox
      workers={[]}
      label={(id) => names.get(id) ?? "Bot"}
      stopping={new Set()}
      onOpen={() => {}}
      onStop={() => {}}
      {...overrides}
    />
  );
  const slim = (host: HTMLElement) => host.querySelector<HTMLButtonElement>(".worker-slim")!;
  const says = (overrides: Parameters<typeof box>[0]) =>
    slim(mount(box(overrides)).host).textContent;

  it("is one row for everything at work, and opens to every row and closes again", () => {
    const { host } = mount(
      box({
        own,
        workers: [
          row(6, { kind: "thinking" }, { plan: plan("in_progress", "pending") }),
          row(9, { kind: "queued" }),
        ],
      }),
    );
    expect(host.textContent).toBe("Coder · Step 1, 0 of 2+2, and 2 more");
    expect(host.querySelector('button[aria-label="Stop Coder"]')).toBeNull();
    click(slim(host));
    expect(slim(host).getAttribute("aria-expanded")).toBe("true");
    expect(host.querySelectorAll(".worker-item")).toHaveLength(3);
    expect(host.querySelector('button[aria-label="Stop Coder"]')).not.toBeNull();
    // Several to choose from: no list is open yet.
    expect(host.querySelector(".plan-steps")).toBeNull();
    click(slim(host));
    expect(host.querySelector(".worker-item")).toBeNull();
  });

  it("names what waits for the owner first, then who works, then the chat's plan, then who only waits", () => {
    const busy = row(6, { kind: "thinking" });
    const asks = row(9, { kind: "approval" });
    const queued = row(6, { kind: "queued" });
    expect(says({ own, workers: [busy, asks] })).toMatch(/^Reader needs your yes/);
    expect(says({ own: { ...own, approval: true }, workers: [busy] })).toMatch(/^Step 2/);
    expect(says({ own, workers: [queued, row(9, { kind: "thinking" })] })).toMatch(/^Reader is/);
    expect(says({ own, workers: [queued] })).toMatch(/^Step 2/);
    expect(says({ workers: [queued] })).toMatch(/^Coder is waiting its turn/);
    // A plan with no step left is the last to say something.
    const done = { ...own, plan: plan("completed"), working: false };
    expect(says({ own: done, workers: [queued] })).toMatch(/^Coder is waiting its turn/);
    expect(says({ workers: [row(9, { kind: "stopping" }), busy] })).toMatch(/^Coder is thinking/);
    // Its Stop was pressed: it no longer waits for a yes.
    expect(says({ workers: [asks], stopping: new Set([9]) })).toMatch(/^Reader is stopping/);
  });

  it("opens the list of a single plan with it, and starts closed with the next work", () => {
    const ui = mount(box({ own }));
    click(slim(ui.host));
    expect(ui.host.querySelectorAll(".plan-step")).toHaveLength(2);
    // The slim row already says its step and count: no second row does.
    expect(slim(ui.host).textContent).toBe("Step 2, 1 of 2");
    expect(ui.host.querySelector(".worker-item")).toBeNull();
    ui.rerender(box());
    expect(ui.host.textContent).toBe("");
    ui.rerender(box({ own }));
    expect(slim(ui.host).getAttribute("aria-expanded")).toBe("false");
  });

  it("keeps an open plan, and the box as it is, while a bot's answer is on its way to the chat", () => {
    vi.useFakeTimers();
    try {
      const idle = { ...own, working: false };
      const ui = mount(box({ own: idle, workers: [row(6, { kind: "thinking" })] }));
      const later = (ms: number) => act(() => void vi.advanceTimersByTime(ms));
      click(slim(ui.host));
      // The bot is done, and the chat hasn't begun to read its answer.
      ui.rerender(box({ own: idle }));
      later(ANSWER_WAIT_MS - 1);
      expect(slim(ui.host).getAttribute("aria-expanded")).toBe("true");
      ui.rerender(box({ own }));
      later(ANSWER_WAIT_MS * 2);
      expect(slim(ui.host).getAttribute("aria-expanded")).toBe("true");
      // The chat itself ends, or is stopped: a leftover plan goes at once.
      ui.rerender(box({ own: idle }));
      expect(ui.host.textContent).toBe("");
      // An answer that is held back doesn't keep it either.
      ui.rerender(box({ own: idle, workers: [row(6, { kind: "thinking" })] }));
      ui.rerender(box({ own: idle }));
      expect(ui.host.textContent).not.toBe("");
      later(ANSWER_WAIT_MS);
      expect(ui.host.textContent).toBe("");
    } finally {
      vi.useRealTimers();
    }
  });

  it("puts a leftover plan away at once when the last bot is stopped, or never began", () => {
    const idle = { ...own, working: false };
    const thinking = [row(6, { kind: "thinking" })];
    const pressed = mount(box({ own: idle, workers: thinking }));
    pressed.rerender(box({ own: idle, workers: thinking, stopping: new Set([6]) }));
    pressed.rerender(box({ own: idle }));
    expect(pressed.host.textContent).toBe("");
    const elsewhere = mount(box({ own: idle, workers: thinking }));
    elsewhere.rerender(box({ own: idle, workers: [row(6, { kind: "stopping" })] }));
    elsewhere.rerender(box({ own: idle }));
    expect(elsewhere.host.textContent).toBe("");
    const queued = mount(box({ own: idle, workers: [row(6, { kind: "queued" })] }));
    queued.rerender(box({ own: idle }));
    expect(queued.host.textContent).toBe("");
  });

  it("opens a single bot's list with its row, Open and Stop in reach", () => {
    const { host } = mount(
      box({ workers: [row(6, { kind: "thinking" }, { plan: plan("in_progress", "pending") })] }),
    );
    click(slim(host));
    expect(slim(host).textContent).toBe("Working on this chat");
    expect(host.querySelectorAll(".plan-step")).toHaveLength(2);
    expect(host.querySelector('button[aria-label="Open Coder"]')).not.toBeNull();
    expect(host.querySelector('button[aria-label="Stop Coder"]')).not.toBeNull();
  });

  it("leaves out a plan with steps left once nothing works for the chat, never a finished one", () => {
    const idle = { ...own, working: false };
    expect(planInChat(own, [])).toBe(own);
    expect(planInChat(idle, [])).toBeUndefined();
    expect(mount(box({ own: idle })).host.textContent).toBe("");
    // The chat waits for a bot it gave the work to, or for the owner.
    expect(planInChat(idle, [row(6, { kind: "queued" })])).toBe(idle);
    const asks = { ...idle, approval: true };
    expect(planInChat(asks, [])).toBe(asks);
    const done = { ...idle, plan: plan("completed", "cancelled") };
    expect(planInChat(done, [])).toBe(done);
  });
});

describe("approvals of the bots at work for the open chat (MIPI-174)", () => {
  const asks = (conversationId: number): ApprovalSummary => ({
    id: String(conversationId),
    conversationId,
    tool: "plug_call",
    summary: "Create an issue",
    reason: "r",
    arguments: "{}",
  });
  const shown = (workers: readonly WorkerSummary[], stopping: readonly number[] = []) =>
    workerApprovals([asks(1), asks(6), asks(9)], workers, new Set(stopping)).map(({ id }) => id);

  it("are those of a bot that waits in this chat's work, with or without a plan", () => {
    expect(shown([row(6, { kind: "approval" })])).toEqual(["6"]);
  });

  it("are never those of a bot whose work for this chat only waits, or goes on, or is stopping", () => {
    expect(shown([row(6, { kind: "queued" }), row(9, { kind: "thinking" })])).toEqual([]);
    expect(shown([row(6, { kind: "stopping" })])).toEqual([]);
    expect(shown([row(6, { kind: "approval" })], [6])).toEqual([]);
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
