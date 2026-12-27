import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatSession } from "../src/client/ChatSession.tsx";
import type { PiSession } from "../src/client/usePiSession.ts";
import type { ApprovalSummary, PlanSummary, SessionHolds, WorkerSummary } from "../src/protocol.ts";

const mocked = vi.hoisted(() => ({
  holds: undefined as SessionHolds | undefined,
  capabilities: new Set<string>(),
  plans: new Map<number, PlanSummary>(),
  workers: [] as WorkerSummary[],
  approvals: [] as ApprovalSummary[],
}));

const counters = {
  input: 1_000,
  output: 500,
  cacheRead: 3_000,
  cacheWrite: 0,
  totalTokens: 4_500,
  cost: { input: 0.1, output: 0.2, cacheRead: 0.12, cacheWrite: 0, total: 0.42 },
};

vi.mock("../src/client/usePiSession.ts", () => ({
  usePiSession: (): Partial<PiSession> => ({
    status: "connected",
    marks: new Map(),
    drafts: new Map(),
    sending: [],
    stopping: new Set(),
    workers: mocked.workers,
    plans: mocked.plans,
    capabilities: mocked.capabilities,
    conversations: [
      { id: 1, kind: "main", name: "MiPi" },
      { id: 2, kind: "bot", name: "Rex" },
    ],
    approvals: mocked.approvals,
    activeConversationId: 1,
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
      usage: { models: { "go/kimi": counters }, tools: {} } as never,
      failure: { taskId: 9, kind: "Run", message: "The model request failed: 401 Unauthorized" },
    },
    holds: mocked.holds,
    // A readout Settings → Usage loaded earlier: the chat shows none of it.
    usage: {
      day: "2026-11-24",
      spent: 0.5,
      cap: 2,
      runs: { used: 7, cap: 50 },
      providers: [
        {
          provider: "go",
          label: "OpenCode Go",
          status: "ok",
          windows: [{ name: "weekly", percent: 61, limited: false, resetsAt: 1 }],
        },
      ],
      models: [],
    },
  }),
}));

const render = (holds?: SessionHolds, capabilities: readonly string[] = ["usage"]): string => {
  mocked.holds = holds;
  mocked.capabilities = new Set(capabilities);
  vi.stubGlobal("window", { location: { search: "" } });
  return renderToStaticMarkup(createElement(ChatSession, { sessionId: "test" }));
};
/** The alerts, the same in the sidebar (wide) and the conversation header (a phone, MIPI-126); CSS shows one. */
const alerts = (html: string): string[] => {
  const [, sidebar, chat] = html.match(/<aside(.*?)<\/aside>.*?<main(.*?)<\/main>/s)!;
  const shown = (part: string, place: string) =>
    [
      ...part.matchAll(
        new RegExp(`<p class="hold-alert hold-alert--${place}" role="status">(.*?)</p>`, "g"),
      ),
    ].map(([, text]) => text!);
  expect(shown(chat!, "chat")).toEqual(shown(sidebar!, "sidebar"));
  return shown(chat!, "chat");
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("what holds MiPi, in the chat header (MIPI-82)", () => {
  const limit = { provider: "go", label: "OpenCode Go", text: "OpenCode Go usage limit reached" };

  it("shows the open chat's own plan above the message box, and no other chat's (MIPI-174)", () => {
    const plan: PlanSummary = {
      entries: [
        { id: "s1", content: "Find the pages", status: "completed" },
        { id: "s2", content: "Read them", status: "in_progress" },
      ],
      updatedAt: 1,
    };
    mocked.plans = new Map([[2, plan]]);
    expect(render()).not.toContain("worker-box");
    mocked.plans = new Map([[1, plan]]);
    // Left over: nothing works on it (MIPI-245).
    expect(render()).not.toContain("worker-box");
    mocked.workers = [
      { conversationId: 2, parentId: 1, task: "Help", more: 0, activity: { kind: "queued" } },
    ];
    const html = render();
    mocked.plans = new Map();
    mocked.workers = [];
    expect(html).toContain("Read them");
    expect(html).toContain("1 of 2");
    expect(html.indexOf("worker-box")).toBeLessThan(html.indexOf("prompt-bar"));
  });

  it("shows the card of a bot at work for this chat after its own, below the box (MIPI-174)", () => {
    const asks = (conversationId: number, summary: string): ApprovalSummary => ({
      id: String(conversationId),
      conversationId,
      tool: "plug_call",
      summary,
      reason: "r",
      arguments: "{}",
    });
    const rex: WorkerSummary = {
      conversationId: 2,
      parentId: 1,
      task: "File it",
      more: 0,
      activity: { kind: "approval" },
    };
    const cards = (html: string) =>
      html.match(/<ol class="approval-cards approval-cards--chat".*?<\/ol>/s)?.[0] ?? "";
    mocked.approvals = [asks(2, "Rex files an issue"), asks(1, "MiPi saves a lesson")];
    mocked.workers = [rex];
    const both = render(undefined, ["approvals"]);
    mocked.workers = [{ ...rex, activity: { kind: "queued" } }];
    const queued = render(undefined, ["approvals"]);
    mocked.workers = [];
    mocked.approvals = [];
    expect(cards(both).match(/class="approval-card"/g)).toHaveLength(2);
    expect(cards(both).indexOf("MiPi saves")).toBeLessThan(cards(both).indexOf("Rex files"));
    expect(both.indexOf("worker-box")).toBeLessThan(both.indexOf("approval-cards--chat"));
    // Rex asks for something else while this chat's work waits: that stays in Rex's chat.
    expect(cards(queued)).toContain("MiPi saves");
    expect(cards(queued)).not.toContain("Rex files");
  });

  it("renders the provider hold alongside the original turn failure", () => {
    const html = render({ held: "provider-limit", limits: [limit] });
    expect(alerts(html)).toEqual([limit.text]);
    expect(html).toContain(
      'role="alert">Run failed: The model request failed: 401 Unauthorized</p>',
    );
  });

  it("says why MiPi is held, with or without the usage capability", () => {
    for (const capabilities of [["usage"], []]) {
      const shown = (holds?: SessionHolds) => alerts(render(holds, capabilities));
      expect(shown()).toEqual([]);
      expect(shown({ held: "paused" })).toEqual(["MiPi is paused."]);
      expect(shown({ held: "spend-cap", limits: [limit] })).toEqual([
        "Daily spend cap reached: reminders and bot work stop until tomorrow, unless you raise it in Settings → Usage.",
        limit.text,
      ]);
      expect(shown({ held: "provider-limit" })).toEqual([
        "A provider&#x27;s usage limit is reached.",
      ]);
    }
  });

  it("shows no meters, tokens, cache share or cost in the header or the bot's details", () => {
    // A face's picture is placed and tilted in percent: only what is written counts here.
    const html = render({ held: "spend-cap" }).replace(/ style="[^"]*"/g, "");
    expect(html).toContain('class="runtime-information"');
    expect(html).not.toMatch(/\$\d|\d%|tokens|cached|4,500|rounds|role="meter"/);
    // This agent has no effort settings, so its effort stays, as text.
    expect(html).toContain('<p class="detail-stats">Thinking: Off</p>');
  });
});
