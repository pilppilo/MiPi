import { act, createRef, useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BotSheet } from "../src/client/BotSheet.tsx";
import { ChatSession } from "../src/client/ChatSession.tsx";
import { ChatHeader } from "../src/client/ChatHeader.tsx";
import { NewBotForm } from "../src/client/NewBotForm.tsx";
import { NameForm } from "../src/client/NameForm.tsx";
import { PHONE_LAYOUT, WIDE_LAYOUT } from "../src/client/marks.tsx";
import { pan } from "../src/client/pan.ts";
import { QuickSwitcher } from "../src/client/QuickSwitcher.tsx";
import { Sidebar } from "../src/client/Sidebar.tsx";
import { SettingsPanel, openSettingsEntry, settingsDepth } from "../src/client/SettingsPanel.tsx";
import { availableSpaces } from "../src/client/spaces.ts";
import { applyTheme } from "../src/client/theme.ts";
import { archivePrompt, listedBots } from "../src/client/session/bots-list.ts";
import type { ConversationSnapshot } from "../src/client/session/session-state.ts";
import { Sheet } from "../src/client/Sheet.tsx";
import { SideChatAlert } from "../src/client/SideChatAlert.tsx";
import { Transcript } from "../src/client/Transcript.tsx";
import type { PiSession } from "../src/client/usePiSession.ts";
import type { BotLook, ConversationSummary } from "../src/protocol.ts";
import { cleanup, click, mount, press, type } from "./helpers/dom.tsx";
import { modelOptionsFixture } from "./helpers/model-options.ts";

const mockedSession = vi.hoisted(() => ({ current: undefined as PiSession | undefined }));
vi.mock("../src/client/usePiSession.ts", () => ({ usePiSession: () => mockedSession.current }));

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(window, "matchMedia").mockImplementation(
    (query) =>
      ({
        matches: query === PHONE_LAYOUT,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }) as unknown as MediaQueryList,
  );
});
afterEach(() => {
  cleanup();
  mockedSession.current = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const bot: ConversationSummary = { id: 2, kind: "bot", name: "Scout", purpose: "Find things" };
const cobot: ConversationSummary = { id: 3, kind: "cobot", bot: 2, name: "Reader" };
const snapshot: ConversationSnapshot = {
  id: 2,
  entries: [
    {
      id: 11,
      conversationId: 2,
      kind: "pi.user",
      role: "user",
      text: "Hello\nWorld",
      canFork: false,
    },
  ],
  earlier: false,
  gaps: [],
  live: null,
  tools: [],
  compactions: [],
  queued: [],
  typing: [],
  agent: { model: { provider: "opencode-go", modelId: "deepseek" }, tools: ["remember"] },
};
const session = (overrides: Partial<PiSession> = {}): PiSession =>
  ({
    status: "connected",
    marks: new Map(),
    capabilities: new Set(["models.configure", "bot.personality", "bot.marks", "bot.avatars"]),
    activeConversationId: 2,
    activeConversation: snapshot,
    conversations: [bot, cobot],
    drafts: new Map([[2, "Existing draft"]]),
    sending: [],
    stopping: new Set(),
    workers: [],
    plans: new Map(),
    options: modelOptionsFixture,
    clearError: vi.fn(),
    setDraft: vi.fn(),
    configureConversation: vi.fn().mockResolvedValue({ ok: true }),
    archiveBot: vi.fn(),
    restoreBot: vi.fn(),
    holds: { held: "paused" },
    ...overrides,
  }) as unknown as PiSession;
const rootMount = (node: ReactNode) => {
  const ui = mount(null);
  ui.host.id = "root";
  ui.rerender(node);
  return ui;
};
const button = (name: string, within: ParentNode = document) =>
  [...within.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => b.getAttribute("aria-label") === name || b.textContent?.trim().startsWith(name),
  )!;
const passes = (ms: number) => act(() => vi.advanceTimersByTime(ms));
const mouse = (target: EventTarget, type: string, x: number, y: number) =>
  act(() => {
    target.dispatchEvent(
      new MouseEvent(type, { bubbles: true, clientX: x, clientY: y, button: 0 }),
    );
  });

describe("native phone layers", () => {
  it("makes a departing sheet inert and calls the current close handler", () => {
    const before = vi.fn();
    const after = vi.fn();
    const ui = rootMount(
      <Sheet title="Sheet" onClose={before}>
        Content
      </Sheet>,
    );
    click(button("Close"));
    expect(document.querySelector<HTMLElement>(".phone-sheet")?.inert).toBe(true);
    ui.rerender(
      <Sheet title="Sheet" onClose={after}>
        Content
      </Sheet>,
    );
    passes(260);
    expect(before).not.toHaveBeenCalled();
    expect(after).toHaveBeenCalledOnce();
  });

  it("cleans up the persistent element halfway through a drag", () => {
    const element = document.createElement("div");
    document.body.append(element);
    const end = vi.fn();
    const stop = pan(element, {
      axis: "x",
      begin: () => true,
      accept: () => true,
      move: (x) => {
        element.style.translate = x + "px";
        element.classList.add("is-held");
      },
      end,
      cancel: () => {
        element.style.removeProperty("translate");
        element.classList.remove("is-held");
      },
    });
    mouse(element, "mousedown", 20, 20);
    mouse(window, "mousemove", 70, 20);
    expect(element.classList.contains("is-held")).toBe(true);
    stop();
    expect(element.classList.contains("is-held")).toBe(false);
    expect(element.style.translate).toBe("");
    expect(end).not.toHaveBeenCalled();
  });

  it("keeps tall sheets counted while stacked and pops a subpage before closing", () => {
    function Example() {
      const [outer, setOuter] = useState(false);
      const [inner, setInner] = useState(false);
      const [page, setPage] = useState(false);
      return (
        <>
          <button onClick={() => setOuter(true)}>Open</button>
          {outer ? (
            <Sheet
              title={page ? "Page" : "Outer"}
              size="tall"
              onClose={() => setOuter(false)}
              onEscape={() => {
                if (!page) return false;
                setPage(false);
                return true;
              }}
            >
              <button onClick={() => setPage(true)}>Page</button>
              <button onClick={() => setInner(true)}>Nested</button>
              {inner ? (
                <Sheet title="Inner" size="tall" onClose={() => setInner(false)}>
                  Inner content
                </Sheet>
              ) : null}
            </Sheet>
          ) : null}
        </>
      );
    }
    const ui = rootMount(<Example />);
    const trigger = button("Open");
    act(() => trigger.focus());
    click(trigger);
    expect(document.documentElement.classList.contains("has-tall-sheet")).toBe(true);
    click(button("Page"));
    click(button("Nested"));
    expect(document.querySelectorAll(".phone-sheet-layer")[0]?.hasAttribute("inert")).toBe(true);
    expect(press("Escape")).toBe(false);
    passes(260);
    expect(document.documentElement.classList.contains("has-tall-sheet")).toBe(true);
    expect(document.querySelector('[aria-label="Page"]')).not.toBeNull();
    press("Escape");
    expect(document.querySelector('[aria-label="Outer"]')).not.toBeNull();
    press("Escape");
    passes(260);
    expect(document.documentElement.classList.contains("has-tall-sheet")).toBe(false);
    expect(ui.host.inert).toBe(false);
    expect(document.activeElement).toBe(trigger);
  });

  it("shows bot capabilities and the real archive confirmation, with Escape returning to the first page", () => {
    const s = session();
    rootMount(
      <BotSheet
        session={s}
        summary={bot}
        showSystem={false}
        onShowSystem={vi.fn()}
        hasActivity
        activityCount={2}
        onActivity={vi.fn()}
        onOpenComputers={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(document.body.textContent).toContain("What it can do");
    expect(document.body.textContent).toContain("Find things");
    expect(button("Appearance")).toBeDefined();
    expect(button("Personality")).toBeDefined();
    expect(button("Activity")).toBeDefined();
    expect(document.body.textContent).not.toContain("Plugs");
    click(button("Model"));
    expect(document.querySelector('[role="radiogroup"]')).not.toBeNull();
    click(button("Use the agent's model and effort"));
    expect(s.configureConversation).toHaveBeenCalledWith(2, { model: null, thinkingLevel: null });
    press("Escape");
    expect(document.querySelector('[aria-label="Bot settings, Scout"]')).not.toBeNull();
    click(button("Archive bot"));
    expect(document.body.textContent).toContain(archivePrompt(bot, s.conversations));
    press("Escape");
    passes(260);
    expect(s.archiveBot).not.toHaveBeenCalled();
    expect(document.querySelectorAll(".phone-sheet-layer")).toHaveLength(1);
  });

  it("leads from what is off to Settings → Computers, once (MIPI-228)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ enabled: true, computers: [] })),
    );
    mockedSession.current = session({
      holds: undefined,
      approvals: [],
      capabilities: new Set(["computers", "bot.toolGroups", "models.configure"]),
    } as Partial<PiSession>);
    rootMount(<ChatSession sessionId="set-up" />);
    click(button("Bot details"));
    click(button("Set up your computers"));
    passes(300);
    await act(async () => undefined);
    const panel = document.querySelector("#settings-panel")!;
    expect(panel.textContent).toContain("Computers");
    // No code came with it: nothing is filled in, previewed or approved.
    expect([...panel.querySelectorAll("input")].every((field) => field.value === "")).toBe(true);
    expect(vi.mocked(fetch).mock.calls.every(([, init]) => (init?.method ?? "GET") === "GET")).toBe(
      true,
    );
    expect(document.querySelector(".phone-sheet")).toBeNull();
  });

  it("offers no Appearance to an agent with the earlier marks alone, and still draws the face (MIPI-225)", () => {
    rootMount(
      <BotSheet
        session={session({ capabilities: new Set(["bot.marks"]) })}
        summary={bot}
        showSystem={false}
        onShowSystem={vi.fn()}
        hasActivity={false}
        activityCount={0}
        onActivity={vi.fn()}
        onOpenComputers={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(button("Appearance")).toBeUndefined();
    expect(document.querySelector(".bot-mark--face")?.getAttribute("data-mood")).toBe("idle");
  });

  it("sleeps, not listens, when a chat with a draft is archived under the cursor (MIPI-225)", () => {
    mockedSession.current = session({ holds: undefined });
    const ui = rootMount(<ChatSession sessionId="archived-draft" />);
    const mood = () => ui.host.querySelector(".title-pill .bot-mark")?.getAttribute("data-mood");
    act(() => document.querySelector<HTMLTextAreaElement>("#prompt")!.focus());
    expect(mood()).toBe("listening");
    mockedSession.current = session({
      holds: undefined,
      conversations: [{ ...bot, archivedAt: 1 }, cobot],
    });
    ui.rerender(<ChatSession sessionId="archived-draft" />);
    expect(mood()).toBe("asleep");
  });

  it("honours missing capabilities and disables disconnected choices", () => {
    const s = session({ status: "failed", capabilities: new Set() });
    rootMount(
      <BotSheet
        session={s}
        summary={bot}
        showSystem={false}
        onShowSystem={vi.fn()}
        hasActivity={false}
        activityCount={0}
        onActivity={vi.fn()}
        onOpenComputers={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(button("Personality")).toBeUndefined();
    expect(button("Appearance")).toBeUndefined();
    expect(button("Context")).toBeUndefined();
    expect(button("Activity")).toBeUndefined();
    expect(button("Archive bot").disabled).toBe(true);
    click(button("Model"));
    expect(
      [...document.querySelectorAll<HTMLButtonElement>('[role="radio"]')].every((b) => b.disabled),
    ).toBe(true);
  });

  it("answers the card of a bot at work for the open chat, by that card's id (MIPI-174)", () => {
    const decideApproval = vi.fn(async () => ({ ok: true as const }));
    mockedSession.current = session({
      capabilities: new Set(["approvals", "workers"]),
      workers: [
        {
          conversationId: 3,
          parentId: 2,
          task: "File it",
          more: 0,
          activity: { kind: "approval" },
        },
      ],
      approvals: [
        {
          id: "77",
          conversationId: 3,
          tool: "plug_call",
          summary: "Create an issue",
          reason: "r",
          arguments: "{}",
        },
      ],
      decideApproval,
    });
    rootMount(<ChatSession sessionId="test" />);
    click(button("Deny", document.querySelector(".approval-cards--chat")!));
    expect(decideApproval).toHaveBeenCalledOnce();
    expect(decideApproval.mock.calls[0]?.slice(0, 2)).toEqual(["77", "deny"]);
  });

  it("keeps the phone approval and hold indicators and archived restore", () => {
    const header = (
      s: PiSession,
      summary: ConversationSummary,
      activity = new Map(),
      { approvalHere = false, typing = false } = {},
    ) => (
      <ChatHeader
        session={s}
        activeSummary={summary}
        activity={activity}
        approvalHere={approvalHere}
        typing={typing}
        approvalElsewhere
        drawerOpen={false}
        space="chat"
        spaces={[]}
        showSystem={false}
        hasActivity={false}
        activityOpen={false}
        activityCount={0}
        drawerToggleRef={null}
        headingRef={null}
        activityToggleRef={null}
        detailsRef={createRef()}
        onToggleDrawer={vi.fn()}
        onShowSystem={vi.fn()}
        onToggleActivity={vi.fn()}
        onPickSpace={vi.fn()}
        onOpenComputers={vi.fn()}
      />
    );
    const ui = rootMount(header(session(), bot));
    expect(ui.host.textContent).not.toContain("Asleep");
    expect(ui.host.textContent).toContain("MiPi is paused.");
    expect(button("Bots and settings, approval waiting")).toBeDefined();
    expect(ui.host.querySelector("details.bot-profile")).toBeNull();
    ui.rerender(header(session(), bot, new Map([[2, "running"]])));
    // Only what the owner must know is a word on screen; a screen reader hears the rest (MIPI-228).
    const word = () => ui.host.querySelector(".conversation-state")?.textContent;
    expect(word()).toBe("Paused");
    const awake = { holds: undefined };
    ui.rerender(header(session(awake), bot, new Map([[2, "running"]])));
    expect(word()).toBeUndefined();
    expect(ui.host.querySelector('.title-pill [role="status"]')?.textContent).toBe("Working");
    ui.rerender(header(session(awake), bot, new Map(), { approvalHere: true }));
    expect(word()).toBe("Needs you");
    // A cobot has no face to show that it works, so its header says it.
    ui.rerender(header(session(awake), cobot, new Map([[3, "running"]])));
    expect(word()).toBe("Working");
    ui.rerender(header(session({ ...awake, status: "connecting" }), bot));
    expect(word()).toBe("Connecting");
    ui.rerender(header(session(), bot, new Map([[2, "running"]])));
    // The face says the same, and what only the open chat knows (MIPI-225).
    const mood = () => ui.host.querySelector(".title-pill .bot-mark")?.getAttribute("data-mood");
    expect(mood()).toBe("working");
    const started = session({
      activeConversation: { ...snapshot, live: { active: true, text: "" } },
    } as Partial<PiSession>);
    ui.rerender(header(started, bot, new Map([[2, "running"]])));
    expect(mood()).toBe("thinking");
    ui.rerender(header(started, bot, new Map([[2, "running"]]), { approvalHere: true }));
    expect(mood()).toBe("needs-you");
    ui.rerender(header(session(), bot));
    expect(mood()).toBe("asleep");
    ui.rerender(header(session({ holds: { held: "spend-cap" } as PiSession["holds"] }), bot));
    expect(mood()).toBe("idle");
    ui.rerender(header(session(), bot, new Map(), { typing: true }));
    expect(mood()).toBe("listening");
    // Another bot has a face of its own, not the last one's still moving; a cobot or a side chat has none.
    const mark = () => ui.host.querySelector(".title-pill .bot-mark");
    const scout = mark();
    ui.rerender(header(session(), bot));
    expect(mark()).toBe(scout);
    ui.rerender(header(session(), { ...bot, id: 9, name: "Money" }));
    expect(mark()).not.toBe(scout);
    ui.rerender(header(session(), cobot));
    expect(mark()).toBeNull();
    ui.rerender(header(session(), { id: 8, kind: "chat", name: "Gift ideas" }));
    expect(mark()).toBeNull();
    const archived = { ...bot, archivedAt: 1 };
    ui.rerender(header(session(), archived));
    expect(ui.host.textContent).toContain("Archived: read-only");
    expect(button("Restore").disabled).toBe(false);
  });

  it("shows the tall New bot form and the search close action", () => {
    const ui = rootMount(
      <NewBotForm
        profiles={["default"]}
        options={modelOptionsFixture}
        firstLook={undefined}
        disabled={false}
        onCreate={async () => true}
        onCreated={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    expect(document.querySelector(".phone-sheet--tall")).not.toBeNull();
    expect(button("Create bot").disabled).toBe(true);
    const close = vi.fn();
    ui.rerender(
      <QuickSwitcher
        providers={[]}
        activity={new Map()}
        unread={new Set()}
        needsApproval={new Set()}
        paused={false}
        onPick={vi.fn()}
        onClose={close}
      />,
    );
    expect(button("Close search")).toBeDefined();
    expect(ui.host.inert).toBe(true);
    press("Escape");
    expect(close).toHaveBeenCalledOnce();
  });

  it("waits for the Settings guard before opening New side chat and returns focus on Escape", () => {
    const s = session({ createSideChat: vi.fn().mockResolvedValue(true) });
    let allowed: (() => void) | undefined;
    const guard = vi.fn((then: () => void) => {
      allowed = then;
    });
    const ui = rootMount(
      <Sidebar
        session={s}
        space="chat"
        workbenchView="activity"
        spaces={availableSpaces(s.capabilities)}
        listed={listedBots(s.conversations)}
        topBots={[bot]}
        activity={new Map()}
        unread={new Set()}
        needsApproval={new Set()}
        approvalsElsewhere={[]}
        drawerOpen
        newBotOpen={false}
        switcherOpen={false}
        settingsOpen={false}
        drawerRef={null}
        newBotToggleRef={null}
        settingsToggleRef={null}
        onCloseDrawer={vi.fn()}
        onHide={vi.fn()}
        onStartSideChat={guard}
        onSideChatCreated={vi.fn()}
        onPickSpace={vi.fn()}
        onFollowLink={vi.fn()}
        onToggleNewBot={vi.fn()}
        onToggleSettings={vi.fn()}
        onOpenSwitcher={vi.fn()}
      />,
    );
    const trigger = button("New");
    click(trigger);
    click(button("Side chat"));
    expect(guard).toHaveBeenCalledOnce();
    expect(document.querySelector('[aria-label="New side chat"][role="dialog"]')).toBeNull();
    act(() => allowed?.());
    expect(document.querySelector('[aria-label="New side chat"][role="dialog"]')).not.toBeNull();
    expect(ui.host.inert).toBe(true);
    press("Escape");
    passes(260);
    expect(ui.host.inert).toBe(false);
    expect(document.activeElement).toBe(trigger);
  });

  it("does not reopen an idle side chat alert after crossing the phone breakpoint", () => {
    let phone = true;
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query) =>
        ({
          matches: query === PHONE_LAYOUT ? phone : query === WIDE_LAYOUT && !phone,
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
        }) as unknown as MediaQueryList,
    );
    mockedSession.current = session({ createSideChat: vi.fn().mockResolvedValue(true) });
    const view = () => <ChatSession sessionId="resize-naming" />;
    const ui = rootMount(view());
    click(button("Bots and settings"));
    click(button("New"));
    click(button("Side chat"));
    expect(document.querySelector(".phone-alert-layer")).not.toBeNull();
    phone = false;
    ui.rerender(view());
    expect(document.querySelector(".phone-alert-layer")).toBeNull();
    phone = true;
    ui.rerender(view());
    expect(document.querySelector(".phone-alert-layer")).toBeNull();
    expect(ui.host.inert).toBe(false);
  });

  it("routes the root Settings pull-down through the existing close callback", () => {
    const close = vi.fn();
    function ClosingSettings() {
      const [leaving, setLeaving] = useState(false);
      return (
        <SettingsPanel
          conversations={[]}
          disabled={false}
          onOpen={vi.fn()}
          onRestore={vi.fn()}
          leaving={leaving}
          onClose={() => {
            close();
            setLeaving(true);
          }}
        />
      );
    }
    const ui = rootMount(<ClosingSettings />);
    const header = ui.host.querySelector(".ui-page-head")!;
    mouse(header, "mousedown", 100, 20);
    mouse(window, "mousemove", 100, 110);
    mouse(window, "mouseup", 100, 110);
    passes(50);
    expect(close).toHaveBeenCalledOnce();
    const panel = ui.host.querySelector<HTMLElement>("#settings-panel")!;
    expect(panel.classList.contains("settings-panel--leaving")).toBe(true);
    expect(panel.style.getPropertyValue("--settings-exit-from")).toBe("90px");
    expect(panel.style.translate).toBe("");
  });

  it("updates both phone and desktop theme-colour metas on an explicit theme choice", () => {
    const metas = [
      "(width < 44rem) and (prefers-color-scheme: light)",
      "(width < 44rem) and (prefers-color-scheme: dark)",
      "(width >= 44rem) and (prefers-color-scheme: light)",
      "(width >= 44rem) and (prefers-color-scheme: dark)",
    ].map((media) => {
      const meta = document.createElement("meta");
      meta.name = "theme-color";
      meta.setAttribute("media", media);
      document.head.append(meta);
      return meta;
    });
    try {
      applyTheme("dark");
      expect(metas.map((meta) => meta.content)).toEqual([
        "#151517",
        "#151517",
        "#1d1d21",
        "#1d1d21",
      ]);
      applyTheme("system");
      expect(metas.map((meta) => meta.content)).toEqual([
        "#ffffff",
        "#151517",
        "#ffffff",
        "#1d1d21",
      ]);
    } finally {
      metas.forEach((meta) => meta.remove());
    }
  });

  it("reports reset and toolkit refusals in the visible BotSheet and groups archive actions", async () => {
    const s = session({
      options: {
        ...modelOptionsFixture,
        profiles: [
          { id: "default", name: "Everyday" },
          { id: "empty", name: "Just chat" },
        ],
      },
      configureConversation: vi
        .fn()
        .mockResolvedValue({ ok: false, message: "The agent refused this change" }),
    });
    rootMount(
      <BotSheet
        session={s}
        summary={bot}
        showSystem={false}
        onShowSystem={vi.fn()}
        hasActivity={false}
        activityCount={0}
        onActivity={vi.fn()}
        onOpenComputers={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    click(button("Model"));
    const page = document.querySelector(".bot-sheet-page--model")!;
    expect(page.querySelector(":scope > .model-list")).not.toBeNull();
    expect(page.querySelector(":scope > .thinking-choice")).not.toBeNull();
    const reset = button("Use the agent's model and effort", page);
    expect(reset.closest(".ui-group")).not.toBeNull();
    await act(async () => reset.click());
    expect(page.querySelector('[role="alert"]')?.textContent).toContain(
      "The agent refused this change",
    );
    expect(s.clearError).toHaveBeenCalled();
    press("Escape");
    click(button("Toolkit"));
    const toolkit = document.querySelector(".bot-sheet-page")!;
    expect(toolkit.querySelector('[role="alert"]')).toBeNull();
    await act(async () => button("Just chat", toolkit).click());
    expect(s.configureConversation).toHaveBeenLastCalledWith(2, { profile: "empty" });
    expect(toolkit.querySelector('[role="alert"]')?.textContent).toContain(
      "The agent refused this change",
    );
    press("Escape");
    const archive = button("Archive bot");
    expect(archive.closest(".ui-group")).not.toBeNull();
    expect(archive.classList.contains("ui-row--danger")).toBe(true);
    click(archive);
    const confirm = document.querySelector('[role="dialog"][aria-label="Archive"]')!;
    expect(button("Archive", confirm).classList.contains("phone-big--danger")).toBe(true);
    click(button("Cancel", confirm));
    // It slides away before it goes.
    expect(document.querySelector('[role="dialog"][aria-label="Archive"]')).not.toBeNull();
    passes(260);
    expect(s.archiveBot).not.toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"][aria-label="Archive"]')).toBeNull();
  });

  it("leaves New bot open while Escape is part of IME composition", () => {
    const close = vi.fn();
    rootMount(
      <NewBotForm
        profiles={["default"]}
        options={modelOptionsFixture}
        firstLook={undefined}
        disabled={false}
        onCreate={async () => true}
        onCreated={vi.fn()}
        onCancel={close}
      />,
    );
    const field = document.querySelector("#new-bot-form input")!;
    act(() =>
      field.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true }),
      ),
    );
    act(() =>
      field.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", keyCode: 229, bubbles: true }),
      ),
    );
    expect(close).not.toHaveBeenCalled();
    press("Escape", field);
    passes(260);
    expect(close).toHaveBeenCalledOnce();
  });

  it("disables drawer dragging while the Activity panel is open and resumes it after Escape", () => {
    mockedSession.current = session({
      capabilities: new Set(["activity"]),
      activity: { tasks: {} },
      openConversation: vi.fn(),
      setTyping: vi.fn(),
    });
    const ui = rootMount(<ChatSession sessionId="phone-review" />);
    click(button("Bot details"));
    click(button("Activity", document.querySelector(".phone-sheet")!));
    passes(260);
    const workspace = ui.host.querySelector(".session-workspace")!;
    const activity = ui.host.querySelector("#activity-panel")!;
    expect(workspace.classList.contains("session-workspace--activity-open")).toBe(true);
    mouse(activity, "mousedown", 40, 50);
    mouse(window, "mousemove", 180, 50);
    expect(workspace.classList.contains("is-dragging")).toBe(false);
    mouse(window, "mouseup", 180, 50);
    expect(workspace.classList.contains("session-workspace--drawer-open")).toBe(false);
    press("Escape", activity);
    expect(workspace.classList.contains("session-workspace--activity-open")).toBe(false);
    mouse(workspace, "mousedown", 40, 50);
    mouse(window, "mousemove", 180, 50);
    expect(workspace.classList.contains("is-dragging")).toBe(true);
    mouse(window, "mouseup", 180, 50);
    passes(50);
    expect(workspace.classList.contains("session-workspace--drawer-open")).toBe(true);
  });

  const settingsWithModels = () => {
    act(() => openSettingsEntry());
    const actions = {
      updateSettings: vi.fn(async () => ({ ok: true as const })),
      saveProvider: vi.fn(async () => ({ ok: true as const })),
      deleteProvider: vi.fn(async () => ({ ok: true as const })),
      saveModel: vi.fn(async () => ({ ok: true as const })),
      deleteModel: vi.fn(async () => ({ ok: true as const })),
    };
    const ui = rootMount(
      <SettingsPanel
        conversations={[]}
        disabled={false}
        models={{ options: modelOptionsFixture, actions }}
        onOpen={vi.fn()}
        onRestore={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    click(button("Models & Providers", ui.host));
    expect(settingsDepth(window.history.state)).toBe(1);
    vi.spyOn(window.history, "back").mockImplementation(() => {
      const depth = settingsDepth(window.history.state)! - 1;
      window.history.replaceState({ mipiSettings: depth }, "", window.location.href);
      window.dispatchEvent(new PopStateEvent("popstate", { state: window.history.state }));
    });
    return ui;
  };

  it("drags the outer page when the Models list has a nested stack with no back page", () => {
    const ui = settingsWithModels();
    const list = ui.host.querySelector(".models-settings")!;
    const inner = list.closest<HTMLElement>(".settings-page.is-top")!;
    const outer = inner.parentElement!.closest<HTMLElement>(".settings-page.is-top")!;
    mouse(list, "mousedown", 40, 50);
    mouse(window, "mousemove", 170, 50);
    expect(inner.classList.contains("is-held")).toBe(false);
    expect(outer.classList.contains("is-held")).toBe(true);
    expect(outer.style.getPropertyValue("--settings-page-exit-from")).toBe("130px");
    // History finishes asynchronously; hold the released position until the pop actually arrives.
    const pop = vi.mocked(window.history.back).getMockImplementation()!;
    vi.mocked(window.history.back).mockImplementation(() => {});
    mouse(window, "mouseup", 170, 50);
    expect(outer.classList.contains("is-held")).toBe(true);
    expect(outer.style.getPropertyValue("--settings-page-exit-from")).toBe("130px");
    act(() => pop());
    expect(outer.classList.contains("is-leaving")).toBe(true);
    expect(outer.classList.contains("is-held")).toBe(false);
    expect(outer.style.getPropertyValue("--settings-page-exit-from")).toBe("130px");
    passes(350);
    expect(settingsDepth(window.history.state)).toBe(0);
    expect(ui.host.querySelector(".models-settings")).toBeNull();
    window.history.replaceState(null, "", window.location.href);
  });

  it("swipes back over the correct nested dirty page and asks before discarding", () => {
    const ui = settingsWithModels();
    click(button("Fine-tune", ui.host.querySelector(".models-settings")!));
    const input = ui.host.querySelector<HTMLInputElement>("#models-compaction-reserveTokens")!;
    type(input, "15000");
    expect(settingsDepth(window.history.state)).toBe(2);
    const inner = input.closest<HTMLElement>(".settings-page.is-top")!;
    const header = inner.querySelector(".ui-page-head")!;
    mouse(header, "mousedown", 40, 50);
    mouse(window, "mousemove", 170, 50);
    expect(inner.classList.contains("is-held")).toBe(true);
    mouse(window, "mouseup", 170, 50);
    passes(50);
    expect(ui.host.querySelector('[role="alertdialog"]')?.textContent).toContain(
      "Discard changes?",
    );
    expect(inner.classList.contains("is-held")).toBe(false);
    expect(inner.style.getPropertyValue("--settings-page-exit-from")).toBe("");
    expect(settingsDepth(window.history.state)).toBe(2);
    click(button("Keep editing", ui.host));
    expect(input.value).toBe("15000");
    expect(ui.host.querySelector('[role="alertdialog"]')).toBeNull();
    window.history.replaceState(null, "", window.location.href);
  });

  it("drops the New menu before a modal takes Escape and ignores composing Escape", () => {
    const s = session();
    const props: Parameters<typeof Sidebar>[0] = {
      session: s,
      space: "chat",
      workbenchView: "activity",
      spaces: availableSpaces(s.capabilities),
      listed: listedBots(s.conversations),
      topBots: [bot],
      activity: new Map(),
      unread: new Set(),
      needsApproval: new Set(),
      approvalsElsewhere: [],
      drawerOpen: true,
      newBotOpen: false,
      switcherOpen: false,
      settingsOpen: false,
      drawerRef: null,
      newBotToggleRef: null,
      settingsToggleRef: null,
      onCloseDrawer: vi.fn(),
      onHide: vi.fn(),
      onStartSideChat: vi.fn(),
      onSideChatCreated: vi.fn(),
      onPickSpace: vi.fn(),
      onFollowLink: vi.fn(),
      onToggleNewBot: vi.fn(),
      onToggleSettings: vi.fn(),
      onOpenSwitcher: vi.fn(),
    };
    const closeSearch = vi.fn();
    const view = (overlay?: "switcherOpen" | "settingsOpen" | "newBotOpen") => (
      <>
        <Sidebar {...props} {...(overlay === undefined ? {} : { [overlay]: true })} />
        {overlay === "switcherOpen" ? (
          <QuickSwitcher
            providers={[]}
            activity={new Map()}
            unread={new Set()}
            needsApproval={new Set()}
            onPick={vi.fn()}
            onClose={closeSearch}
          />
        ) : null}
      </>
    );
    const ui = rootMount(view());
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    click(button("New", ui.host));
    expect(focus).toHaveBeenLastCalledWith({ preventScroll: true });
    const menu = ui.host.querySelector('[role="menu"]')!;
    const item = button("Side chat", menu);
    act(() =>
      item.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true }),
      ),
    );
    act(() =>
      item.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", keyCode: 229, bubbles: true }),
      ),
    );
    expect(ui.host.querySelector('[role="menu"]')).not.toBeNull();
    expect(props.onCloseDrawer).not.toHaveBeenCalled();
    for (const overlay of ["switcherOpen", "settingsOpen", "newBotOpen"] as const) {
      ui.rerender(view(overlay));
      expect(ui.host.querySelector('[role="menu"]')).toBeNull();
      expect(button("New", ui.host).getAttribute("aria-expanded")).toBe("false");
      if (overlay === "switcherOpen") {
        press("Escape", document.querySelector(".switcher-input"));
        expect(closeSearch).toHaveBeenCalledOnce();
      }
      ui.rerender(view());
      expect(ui.host.querySelector('[role="menu"]')).toBeNull();
      click(button("New", ui.host));
      expect(ui.host.querySelector('[role="menu"]')).not.toBeNull();
    }
    press("Escape", button("Side chat", ui.host));
    expect(focus).toHaveBeenLastCalledWith({ preventScroll: true });
    expect(ui.host.querySelector('[role="menu"]')).toBeNull();
    expect(props.onCloseDrawer).not.toHaveBeenCalled();
  });

  it("reserves the Safari edge and selection gestures on a BotSheet subpage", () => {
    rootMount(
      <BotSheet
        session={session()}
        summary={bot}
        showSystem={false}
        onShowSystem={vi.fn()}
        hasActivity={false}
        activityCount={0}
        onActivity={vi.fn()}
        onOpenComputers={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    click(button("Model"));
    const page = document.querySelector<HTMLElement>(".bot-sheet-page")!;
    const pages = document.querySelector<HTMLElement>(".phone-pages")!;
    mouse(page, "mousedown", 16, 50);
    mouse(window, "mousemove", 180, 50);
    expect(pages.classList.contains("is-held")).toBe(false);
    mouse(window, "mouseup", 180, 50);
    const selection = vi
      .spyOn(window, "getSelection")
      .mockReturnValue({ toString: () => "selected text" } as unknown as Selection);
    mouse(page, "mousedown", 40, 50);
    mouse(window, "mousemove", 180, 50);
    expect(pages.classList.contains("is-held")).toBe(false);
    mouse(window, "mouseup", 180, 50);
    selection.mockRestore();
    mouse(page, "mousedown", 40, 50);
    mouse(window, "mousemove", 180, 50);
    expect(pages.classList.contains("is-held")).toBe(true);
    // Both pages are under the finger.
    expect(Number(pages.style.getPropertyValue("--push"))).toBeLessThan(1);
    mouse(window, "mouseup", 180, 50);
    // It slides off from where it was let go, taking no presses, and then goes.
    expect(pages.classList.contains("is-pushed")).toBe(false);
    expect(pages.style.getPropertyValue("--push")).toBe("");
    expect(document.querySelector<HTMLElement>(".bot-sheet-page")?.inert).toBe(true);
    passes(460);
    expect(document.querySelector(".bot-sheet-page")).toBeNull();
  });

  it("releases the held Settings offset if history never responds", () => {
    const ui = settingsWithModels();
    vi.mocked(window.history.back).mockImplementation(() => {});
    const list = ui.host.querySelector(".models-settings")!;
    const inner = list.closest<HTMLElement>(".settings-page.is-top")!;
    const outer = inner.parentElement!.closest<HTMLElement>(".settings-page.is-top")!;
    mouse(list, "mousedown", 40, 50);
    mouse(window, "mousemove", 170, 50);
    mouse(window, "mouseup", 170, 50);
    expect(outer.classList.contains("is-held")).toBe(true);
    expect(outer.style.getPropertyValue("--settings-page-exit-from")).toBe("130px");
    passes(1000);
    expect(outer.classList.contains("is-held")).toBe(false);
    expect(outer.style.getPropertyValue("--settings-page-exit-from")).toBe("");
    expect(settingsDepth(window.history.state)).toBe(1);
    window.history.replaceState(null, "", window.location.href);
  });
});

describe("held messages", () => {
  const down = (element: Element) =>
    act(() => {
      element.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          button: 0,
          pointerId: 1,
          isPrimary: true,
          clientX: 40,
          clientY: 50,
        }),
      );
    });
  it("lifts after 380ms and uses the clipboard and the session draft", async () => {
    const s = session();
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(navigator, "clipboard", "get").mockReturnValue({ writeText } as unknown as Clipboard);
    const ui = rootMount(
      <>
        <Transcript session={s} showSystem={false} readOnly={false} />
        <textarea id="prompt" />
      </>,
    );
    down(ui.host.querySelector(".transcript-message")!);
    passes(379);
    expect(document.querySelector(".held-message-layer")).toBeNull();
    passes(1);
    expect(ui.host.inert).toBe(true);
    await act(async () => button("Copy").click());
    expect(writeText).toHaveBeenCalledWith("Hello\nWorld");
    expect(document.body.textContent).toContain("Copied");
    click(button("Quote in reply"));
    expect(s.setDraft).toHaveBeenCalledWith(2, "> Hello\n> World\n\nExisting draft");
    expect(ui.host.inert).toBe(false);
    expect(document.activeElement).toBe(ui.host.querySelector("#prompt"));
  });

  it("renders the original image-only preview without adding a visible placeholder", () => {
    const s = session({
      activeConversation: {
        ...snapshot,
        entries: [{ ...snapshot.entries[0]!, text: "", images: ["data:image/png;base64,AA=="] }],
      },
    });
    const ui = rootMount(<Transcript session={s} showSystem={false} readOnly={false} />);
    down(ui.host.querySelector(".transcript-message")!);
    passes(380);
    const preview = document.querySelector(".held-message-preview")!;
    expect(preview.querySelector("img")).not.toBeNull();
    expect(preview.textContent).not.toContain("[Image]");
  });
  it("cancels a moving hold, reports clipboard refusal and hides quote on archived chats", async () => {
    const s = session();
    const writeText = vi.fn().mockRejectedValue(new Error("Denied"));
    vi.spyOn(navigator, "clipboard", "get").mockReturnValue({ writeText } as unknown as Clipboard);
    const ui = rootMount(<Transcript session={s} showSystem={false} readOnly />);
    const message = ui.host.querySelector(".transcript-message")!;
    down(message);
    act(() =>
      window.dispatchEvent(
        new PointerEvent("pointermove", { pointerId: 1, clientX: 60, clientY: 50 }),
      ),
    );
    passes(380);
    expect(document.querySelector(".held-message-layer")).toBeNull();
    down(message);
    passes(380);
    expect(button("Quote in reply")).toBeUndefined();
    await act(async () => button("Copy").click());
    expect(document.body.textContent).toContain("Couldn't copy");
    press("Escape");
    passes(200);
    expect(ui.host.inert).toBe(false);
  });

  it("ignores a lifting finger's click, accepts a fresh tap, and stops actions during exit", async () => {
    const s = session();
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(navigator, "clipboard", "get").mockReturnValue({ writeText } as unknown as Clipboard);
    const ui = rootMount(<Transcript session={s} showSystem={false} readOnly={false} />);
    const message = ui.host.querySelector(".transcript-message")!;
    down(message);
    passes(900);
    const layer = document.querySelector<HTMLElement>(".held-message-layer")!;
    const backdrop = layer.querySelector(".held-message-backdrop")!;
    act(() => backdrop.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 })));
    expect(layer.classList.contains("is-open")).toBe(true);
    down(backdrop);
    click(backdrop);
    expect(layer.inert).toBe(true);
    click(button("Quote in reply", layer));
    await act(async () => button("Copy", layer).click());
    expect(s.setDraft).not.toHaveBeenCalled();
    expect(writeText).not.toHaveBeenCalled();
    passes(200);
    expect(ui.host.inert).toBe(false);

    down(message);
    passes(380);
    const fresh = document.querySelector(".held-message-backdrop")!;
    // VoiceOver and keyboard activation can deliver a click without a preceding pointerdown.
    click(fresh);
    passes(200);
    expect(document.querySelector(".held-message-layer")).toBeNull();
  });

  it("ignores a clipboard completion after a message starts leaving", async () => {
    const clipboard = Promise.withResolvers<void>();
    const writeText = vi.fn(() => clipboard.promise);
    vi.spyOn(navigator, "clipboard", "get").mockReturnValue({ writeText } as unknown as Clipboard);
    const ui = rootMount(<Transcript session={session()} showSystem={false} readOnly={false} />);
    down(ui.host.querySelector(".transcript-message")!);
    passes(380);
    click(button("Copy"));
    press("Escape");
    await act(async () => clipboard.resolve());
    expect(document.body.textContent).not.toContain("Copied");
    passes(200);
    expect(document.querySelector(".held-message-layer")).toBeNull();
  });

  it("goes by itself once the message is copied", async () => {
    vi.spyOn(navigator, "clipboard", "get").mockReturnValue({
      writeText: vi.fn().mockResolvedValue(undefined),
    } as unknown as Clipboard);
    const ui = rootMount(<Transcript session={session()} showSystem={false} readOnly={false} />);
    down(ui.host.querySelector(".transcript-message")!);
    passes(380);
    expect(document.querySelector(".held-message-layer.is-open")).not.toBeNull();
    await act(async () => button("Copy").click());
    passes(700);
    passes(200);
    expect(document.querySelector(".held-message-layer")).toBeNull();
    expect(ui.host.inert).toBe(false);

    // Esc doesn't wait for the notice.
    down(ui.host.querySelector(".transcript-message")!);
    passes(380);
    await act(async () => button("Copy").click());
    press("Escape");
    passes(200);
    expect(document.querySelector(".held-message-layer")).toBeNull();
  });
});

describe("where a held message and its menu stand", () => {
  const HEIGHT = 800;
  const MENU = { width: 250, height: 108 };
  /** Lifts a message standing at `from`, whose text needs `text` px, on a phone with a 59px notch and a 34px bar. */
  const lift = (
    role: "user" | "assistant",
    from: DOMRect,
    { text = 60, height = HEIGHT, width = 393 } = {},
  ) => {
    const real = window.getComputedStyle.bind(window);
    vi.spyOn(window, "getComputedStyle").mockImplementation((element, pseudo) =>
      element.classList.contains("held-message-layer")
        ? ({ paddingTop: "71px", paddingBottom: "46px" } as CSSStyleDeclaration)
        : real(element, pseudo),
    );
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(height);
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(width);
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(MENU.width);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (
      this: HTMLElement,
    ) {
      if (!this.classList.contains("held-message-preview")) return MENU.height;
      const padding = role === "assistant" ? 24 : 0;
      return Math.min(text + padding, Number.parseFloat(this.style.maxBlockSize));
    });
    const ui = rootMount(
      <Transcript
        session={session({
          activeConversation: { ...snapshot, entries: [{ ...snapshot.entries[0]!, role }] },
        })}
        showSystem={false}
        readOnly={false}
      />,
    );
    const message = ui.host.querySelector(".transcript-message")!;
    vi.spyOn(message, "getBoundingClientRect").mockReturnValue(from);
    act(() => {
      message.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          button: 0,
          pointerId: 1,
          isPrimary: true,
          clientX: 40,
          clientY: 300,
        }),
      );
    });
    passes(380);
    const preview = document.querySelector<HTMLElement>(".held-message-preview")!;
    const menu = document.querySelector<HTMLElement>(".held-message-menu")!;
    const px = (value: string) => Number.parseFloat(value);
    const top = px(preview.style.insetBlockStart);
    return {
      top,
      bottom: top + preview.offsetHeight,
      left: px(preview.style.insetInlineStart),
      width: px(preview.style.inlineSize),
      menuTop: px(menu.style.insetBlockStart),
      menuBottom: px(menu.style.insetBlockStart) + MENU.height,
      menuLeft: px(menu.style.insetInlineStart),
    };
  };

  it("spreads an answer's bubble round its text, with the menu 10px under it", () => {
    const at = lift("assistant", new DOMRect(18, 200, 357, 60));
    expect(at).toMatchObject({ top: 188, bottom: 272, left: 6, width: 381, menuTop: 282 });
  });

  it("keeps a long answer and its menu clear of the notch and the home indicator", () => {
    const at = lift("assistant", new DOMRect(18, -900, 357, 2000), { text: 2000 });
    expect(at.top).toBe(71);
    expect(at.menuTop - at.bottom).toBe(10);
    expect(at.menuBottom).toBe(HEIGHT - 46);
  });

  it("keeps the menu on the screen when there is hardly any room", () => {
    const at = lift("assistant", new DOMRect(18, 0, 357, 2000), { text: 2000, height: 200 });
    expect(at.menuBottom).toBe(200 - 46);
  });

  it("moves the preview and menu inside the viewport when it shrinks", () => {
    lift("assistant", new DOMRect(18, 600, 357, 200), { text: 200 });
    const layer = document.querySelector<HTMLElement>(".held-message-layer")!;
    const menu = document.querySelector<HTMLElement>(".held-message-menu")!;
    const preview = document.querySelector<HTMLElement>(".held-message-preview")!;
    vi.spyOn(layer, "clientHeight", "get").mockReturnValue(350);
    vi.spyOn(layer, "clientWidth", "get").mockReturnValue(320);
    act(() => window.dispatchEvent(new Event("resize")));
    expect(Number.parseFloat(menu.style.insetBlockStart) + MENU.height).toBe(304);
    expect(Number.parseFloat(preview.style.insetInlineStart)).toBe(0);
    expect(Number.parseFloat(preview.style.inlineSize)).toBe(320);
  });

  it("keeps the menu 12px off either side", () => {
    expect(lift("user", new DOMRect(60, 200, 80, 44), { width: 320 }).menuLeft).toBe(12);
    cleanup();
    vi.restoreAllMocks();
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query) =>
        ({
          matches: query === PHONE_LAYOUT,
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
        }) as unknown as MediaQueryList,
    );
    expect(lift("assistant", new DOMRect(100, 200, 200, 44), { width: 320 }).menuLeft).toBe(58);
  });
});

describe("making a new bot on a phone", () => {
  const fill = () => {
    type(document.querySelector<HTMLInputElement>("#new-bot-form input")!, "Planner");
    const purpose = document.querySelector("#new-bot-form textarea")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
        purpose,
        "Plan my week",
      );
      purpose.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const submit = () =>
    act(async () => {
      document
        .querySelector("#new-bot-form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
  const form = (
    onCreate: Parameters<typeof NewBotForm>[0]["onCreate"],
    onCreated: () => void,
    onCancel: () => void,
    firstLook?: BotLook,
  ) => (
    <NewBotForm
      profiles={["default"]}
      options={modelOptionsFixture}
      firstLook={firstLook}
      disabled={false}
      onCreate={onCreate}
      onCreated={onCreated}
      onCancel={onCancel}
    />
  );

  it("sends the look picked with the bot, and offers none to an agent that can't keep it (MIPI-225)", async () => {
    const first: BotLook = { shape: "dome", hue: 201, text: { kind: "initial" } };
    const create = vi.fn().mockResolvedValue(true);
    rootMount(form(create, vi.fn(), vi.fn(), first));
    // Faces only: Legacy is in Appearance.
    expect(document.querySelectorAll(".look-shapes button")).toHaveLength(8);
    click(button("Crest"));
    click(button("Clay"));
    fill();
    await submit();
    expect(create.mock.calls[0]![0]).toEqual({
      name: "Planner",
      purpose: "Plan my week",
      profile: "default",
      look: { shape: "crest", hue: 17, text: { kind: "initial" } },
    });
    cleanup();
    rootMount(form(create, vi.fn(), vi.fn()));
    expect(document.querySelector(".look-shapes")).toBeNull();
    fill();
    await submit();
    expect(create.mock.calls[1]![0]).not.toHaveProperty("look");
  });

  it("makes it once while the sheet slides away, and never as a cancel", async () => {
    const create = vi.fn().mockResolvedValue(true);
    const created = vi.fn();
    const cancel = vi.fn();
    rootMount(form(create, created, cancel));
    fill();
    await submit();
    expect(button("Create bot").disabled).toBe(true);
    await submit();
    expect(create).toHaveBeenCalledOnce();
    expect(created).not.toHaveBeenCalled();
    passes(260);
    expect(created).toHaveBeenCalledOnce();
    expect(cancel).not.toHaveBeenCalled();
  });

  it("cannot be dismissed or submitted twice while creation is awaiting the agent", async () => {
    let finish!: (value: boolean) => void;
    const request = new Promise<boolean>((resolve) => {
      finish = resolve;
    });
    const create = vi.fn(() => request);
    const created = vi.fn();
    const cancel = vi.fn();
    rootMount(form(create, created, cancel));
    fill();
    await submit();
    await submit();
    expect(create).toHaveBeenCalledOnce();
    expect(button("Close").disabled).toBe(true);
    press("Escape");
    click(document.querySelector(".phone-sheet-dim")!);
    passes(260);
    expect(cancel).not.toHaveBeenCalled();
    expect(created).not.toHaveBeenCalled();

    await act(async () => finish(true));
    passes(260);
    expect(created).toHaveBeenCalledOnce();
    expect(cancel).not.toHaveBeenCalled();
  });

  it("finishes with the latest callback after the agent updates the session", async () => {
    const request = Promise.withResolvers<boolean>();
    const create = vi.fn(() => request.promise);
    const before = vi.fn();
    const after = vi.fn();
    const cancel = vi.fn();
    const ui = rootMount(form(create, before, cancel));
    fill();
    await submit();
    ui.rerender(form(create, after, cancel));
    await act(async () => request.resolve(true));
    passes(260);
    expect(before).not.toHaveBeenCalled();
    expect(after).toHaveBeenCalledOnce();
    expect(cancel).not.toHaveBeenCalled();
  });

  it("settles creation if the layout changes during the phone exit animation", async () => {
    let phone = true;
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query) =>
        ({
          matches: query === PHONE_LAYOUT && phone,
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
        }) as unknown as MediaQueryList,
    );
    const create = vi.fn().mockResolvedValue(true);
    const created = vi.fn();
    const cancel = vi.fn();
    const ui = rootMount(form(create, created, cancel));
    fill();
    await submit();
    expect(created).not.toHaveBeenCalled();
    phone = false;
    ui.rerender(form(create, created, cancel));
    expect(created).toHaveBeenCalledOnce();
    passes(260);
    expect(created).toHaveBeenCalledOnce();
    expect(cancel).not.toHaveBeenCalled();
  });

  it("displays the agent's refusal and can be sent again", async () => {
    const create = vi.fn<Parameters<typeof NewBotForm>[0]["onCreate"]>(async (_bot, onRefusal) => {
      onRefusal("A bot already has that name.");
      return false;
    });
    rootMount(form(create, vi.fn(), vi.fn()));
    fill();
    await submit();
    expect(document.querySelector(".phone-new-bot [role=alert]")?.textContent).toContain(
      "A bot already has that name.",
    );
    expect(button("Create bot").disabled).toBe(false);
    await submit();
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("keeps only the current attempt's refusal and lets a rejected creation be retried", async () => {
    const create = vi
      .fn<Parameters<typeof NewBotForm>[0]["onCreate"]>()
      .mockImplementationOnce(async (_bot, onRefusal) => {
        onRefusal("Previous refusal");
        return false;
      })
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error("Request lost"));
    rootMount(form(create, vi.fn(), vi.fn()));
    fill();
    await submit();
    const alert = () => document.querySelector(".phone-new-bot [role=alert]")?.textContent;
    expect(alert()).toBe("Previous refusal");
    await submit();
    expect(alert()).toBe("Couldn't create the bot. Try again.");
    await submit();
    expect(alert()).toBe("Request lost");
    expect(button("Create bot").disabled).toBe(false);
  });

  it("keeps the desktop New bot form open through Escape and backdrop clicks", async () => {
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query) =>
        ({
          matches: query === WIDE_LAYOUT,
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
        }) as unknown as MediaQueryList,
    );
    const request = Promise.withResolvers<boolean>();
    const createBot = vi.fn(() => request.promise);
    mockedSession.current = session({ createBot });
    const ui = rootMount(<ChatSession sessionId="desktop-create" />);
    click(button("New bot"));
    fill();
    await submit();
    expect(button("Cancel", ui.host).disabled).toBe(true);
    press("Escape");
    click(ui.host.querySelector(".sheet-backdrop")!);
    expect(ui.host.querySelector("#new-bot-form")).not.toBeNull();
    await act(async () => request.resolve(true));
    expect(createBot).toHaveBeenCalledOnce();
    expect(ui.host.querySelector("#new-bot-form")).toBeNull();
  });
});

describe("making a new side chat on a phone", () => {
  it("waits for creation before allowing the alert to leave", async () => {
    let finish!: (value: boolean) => void;
    const request = new Promise<boolean>((resolve) => {
      finish = resolve;
    });
    const create = vi.fn(() => request);
    const created = vi.fn();
    const close = vi.fn();
    const ui = rootMount(
      <SideChatAlert disabled={false} onCreate={create} onCreated={created} onClose={close} />,
    );
    const latestCreated = vi.fn();
    const latestClose = vi.fn();
    const alert = document.querySelector<HTMLElement>(".phone-alert-layer")!;
    type(alert.querySelector("input")!, "Notes");
    const form = alert.querySelector("form")!;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(button("Cancel", alert).disabled).toBe(true);
    press("Escape");
    passes(180);
    expect(close).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledExactlyOnceWith("Notes", expect.any(Function));

    ui.rerender(
      <SideChatAlert
        disabled={false}
        onCreate={create}
        onCreated={latestCreated}
        onClose={latestClose}
      />,
    );
    await act(async () => finish(true));
    expect(alert.querySelector<HTMLElement>(".phone-alert")?.inert).toBe(true);
    passes(180);
    expect(close).not.toHaveBeenCalled();
    expect(created).not.toHaveBeenCalled();
    expect(latestClose).toHaveBeenCalledOnce();
    expect(latestCreated).toHaveBeenCalledOnce();
  });

  it("recovers from a rejected request and does not reuse an earlier refusal", async () => {
    const create = vi
      .fn<Parameters<typeof SideChatAlert>[0]["onCreate"]>()
      .mockImplementationOnce(async (_name, onRefusal) => {
        onRefusal("Previous refusal");
        return false;
      })
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error("Request lost"));
    rootMount(
      <SideChatAlert disabled={false} onCreate={create} onCreated={vi.fn()} onClose={vi.fn()} />,
    );
    const alert = document.querySelector<HTMLElement>(".phone-alert-layer")!;
    type(alert.querySelector("input")!, "Notes");
    const submit = () =>
      act(async () =>
        alert
          .querySelector("form")!
          .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
      );
    await submit();
    expect(alert.querySelector("[role=alert]")?.textContent).toBe("Previous refusal");
    await submit();
    expect(alert.querySelector("[role=alert]")?.textContent).toBe(
      "Couldn't create the side chat. Try again.",
    );
    await submit();
    expect(alert.querySelector("[role=alert]")?.textContent).toBe("Request lost");
    expect(button("Create", alert).disabled).toBe(false);
  });

  it("shows the refusal within the alert", async () => {
    const create = vi.fn<Parameters<typeof SideChatAlert>[0]["onCreate"]>(
      async (_name, onRefusal) => {
        onRefusal("That name is already taken.");
        return false;
      },
    );
    rootMount(
      <SideChatAlert disabled={false} onCreate={create} onCreated={vi.fn()} onClose={vi.fn()} />,
    );
    const alert = document.querySelector<HTMLElement>(".phone-alert")!;
    type(alert.querySelector("input")!, "Notes");
    await act(async () =>
      alert.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true })),
    );
    expect(alert.querySelector("[role=alert]")?.textContent).toContain(
      "That name is already taken.",
    );
    expect(button("Create", alert).disabled).toBe(false);
  });
});

describe("name forms", () => {
  it("guards two synchronous submissions before React can disable the form", async () => {
    const request = Promise.withResolvers<void>();
    const save = vi.fn(() => request.promise);
    const ui = rootMount(
      <NameForm label="Rename" disabled={false} onSave={save} onCancel={vi.fn()} />,
    );
    type(ui.host.querySelector("input")!, "Notes");
    const form = ui.host.querySelector("form")!;
    act(() => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(save).toHaveBeenCalledExactlyOnceWith("Notes");
    await act(async () => request.resolve());
  });
});

describe("moving between chats", () => {
  // A browser scrolls the shell sideways to show a focused element that is still off the screen, and the chat then
  // jumps to its place instead of sliding there.
  it("never lets focus scroll the shell while the drawer moves", () => {
    mockedSession.current = session({
      capabilities: new Set(),
      openConversation: vi.fn(),
      setTyping: vi.fn(),
    });
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    const ui = rootMount(<ChatSession sessionId="phone-focus" />);
    const workspace = ui.host.querySelector(".session-workspace")!;
    const toggle = button("Bots and settings");
    const opens = () => {
      click(toggle);
      passes(50);
      expect(workspace.classList.contains("session-workspace--drawer-open")).toBe(true);
    };
    focus.mockClear();
    opens();
    click(ui.host.querySelector('.bot-link[aria-current="page"]')!);
    passes(50);
    expect(workspace.classList.contains("session-workspace--drawer-open")).toBe(false);
    expect(document.activeElement).toBe(ui.host.querySelector("#transcript-heading"));
    opens();
    click(ui.host.querySelector(".drawer-scrim")!);
    passes(50);
    expect(document.activeElement).toBe(toggle);
    expect(focus.mock.calls.length).toBeGreaterThanOrEqual(4);
    for (const [options] of focus.mock.calls) expect(options).toEqual({ preventScroll: true });
  });

  it("opens a chat on its latest message and glides only to what is said after", () => {
    const entry = (id: number) => ({ ...snapshot.entries[0]!, id });
    const loaded = (ids: readonly number[], earlier: boolean): ConversationSnapshot => ({
      ...snapshot,
      entries: ids.map(entry),
      earlier,
    });
    const view = (activeConversation: ConversationSnapshot | undefined) => (
      <Transcript
        session={session({ activeConversation } as Partial<PiSession>)}
        showSystem={false}
        readOnly={false}
      />
    );
    const ui = rootMount(view(undefined));
    const transcript = ui.host.querySelector<HTMLElement>(".transcript")!;
    let height = 500;
    vi.spyOn(transcript, "scrollHeight", "get").mockImplementation(() => height);
    vi.spyOn(transcript, "clientHeight", "get").mockReturnValue(500);
    const frame = vi.spyOn(window, "requestAnimationFrame");
    const placed: number[] = [];
    let top = 0;
    vi.spyOn(transcript, "scrollTop", "get").mockImplementation(() => top);
    vi.spyOn(transcript, "scrollTop", "set").mockImplementation((next) => {
      top = Math.min(next, height - 500);
      placed.push(top);
    });

    // The last exchange first, as the agent sends it: it stands at the bottom, where it will stay.
    ui.rerender(view(loaded([40, 41], true)));
    expect(transcript.classList.contains("transcript--earlier")).toBe(true);
    // Then the older messages, above it.
    height = 5000;
    ui.rerender(view(loaded([1, 2, 3, 40, 41], false)));
    expect(top).toBe(4500);
    expect(new Set(placed.filter((at) => at > 0))).toEqual(new Set([4500]));
    expect(frame).not.toHaveBeenCalled();

    // Older messages and a new one in the same update: still nothing to scroll past.
    height = 8000;
    ui.rerender(view(loaded([-1, 0, 1, 2, 3, 40, 41, 42], false)));
    expect(top).toBe(7500);
    expect(frame).not.toHaveBeenCalled();

    // A new message glides in.
    height = 8200;
    ui.rerender(view(loaded([-1, 0, 1, 2, 3, 40, 41, 42, 43], false)));
    expect(top).toBe(7500);
    expect(frame).toHaveBeenCalled();
  });

  it("opens on the latest message with one of the owner's still on its way", () => {
    const view = (activeConversation: ConversationSnapshot | undefined) => (
      <Transcript
        session={session({
          activeConversation,
          sending: [{ id: "web:1", conversationId: 2, text: "On its way", state: "sent" }],
        } as unknown as Partial<PiSession>)}
        showSystem={false}
        readOnly={false}
      />
    );
    const ui = rootMount(view(undefined));
    const transcript = ui.host.querySelector<HTMLElement>(".transcript")!;
    vi.spyOn(transcript, "scrollHeight", "get").mockReturnValue(5000);
    vi.spyOn(transcript, "clientHeight", "get").mockReturnValue(500);
    let top = 0;
    vi.spyOn(transcript, "scrollTop", "get").mockImplementation(() => top);
    vi.spyOn(transcript, "scrollTop", "set").mockImplementation((next) => {
      top = Math.min(next, 4500);
    });
    const frame = vi.spyOn(window, "requestAnimationFrame");
    ui.rerender(view(snapshot));
    expect(top).toBe(4500);
    expect(frame).not.toHaveBeenCalled();
  });
});

describe("bot settings pages on a phone", () => {
  const sheet = (s: PiSession, summary: ConversationSummary = bot) => (
    <BotSheet
      session={s}
      summary={summary}
      showSystem={false}
      onShowSystem={vi.fn()}
      hasActivity={false}
      activityCount={0}
      onActivity={vi.fn()}
      onClose={vi.fn()}
    />
  );

  it("saves a personality as it is picked, and notes with Save", async () => {
    const s = session();
    rootMount(sheet(s));
    click(button("Personality"));
    const page = document.querySelector(".bot-sheet-page")!;
    await act(async () => button("Warm", page).click());
    expect(s.configureConversation).toHaveBeenLastCalledWith(2, {
      personality: { preset: "warm" },
    });
    expect(button("Save notes", page)).toBeUndefined();
    const note = page.querySelector("textarea")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
        note,
        "Keep it short",
      );
      note.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button("Save notes", page).click());
    expect(s.configureConversation).toHaveBeenLastCalledWith(2, {
      personality: { preset: "default", note: "Keep it short" },
    });
  });

  it("does not clear a refusal after its page has been popped", async () => {
    const pending = Promise.withResolvers<{ ok: false; message: string }>();
    const configure = vi.fn(() => pending.promise);
    const s = session({ configureConversation: configure });
    rootMount(sheet(s));
    click(button("Personality"));
    const page = document.querySelector(".bot-sheet-page")!;
    act(() => {
      button("Warm", page).click();
      button("Warm", page).click();
    });
    expect(configure).toHaveBeenCalledOnce();
    click(button("Back", page));
    await act(async () => pending.resolve({ ok: false, message: "Refused." }));
    expect(s.clearError).not.toHaveBeenCalled();
    passes(460);
    expect(document.querySelector(".bot-sheet-page")).toBeNull();
  });

  it.each([
    ["Toolkit", "Just chat"],
    ["Model", "Use the agent's model and effort"],
  ] as const)(
    "guards duplicate %s requests and preserves refusals during sheet exit",
    async (title, choice) => {
      const pending = Promise.withResolvers<{ ok: false; message: string }>();
      const configure = vi.fn(() => pending.promise);
      const s = session({
        options: {
          ...modelOptionsFixture,
          profiles: [
            { id: "default", name: "Everyday" },
            { id: "empty", name: "Just chat" },
          ],
        },
        configureConversation: configure,
      });
      rootMount(sheet(s));
      click(button(title));
      const page = document.querySelector(".bot-sheet-page")!;
      act(() => {
        button(choice, page).click();
        button(choice, page).click();
      });
      expect(configure).toHaveBeenCalledOnce();
      click(document.querySelector(".phone-sheet-dim")!);
      expect(document.querySelector<HTMLElement>(".phone-sheet")?.inert).toBe(true);
      await act(async () => pending.resolve({ ok: false, message: "Refused while closing" }));
      expect(s.clearError).not.toHaveBeenCalled();
      expect(page.querySelector("[role=alert]")).toBeNull();
    },
  );

  it.each(["Back", "sheet exit"] as const)(
    "preserves a model pick refusal during %s",
    async (exit) => {
      const pending = Promise.withResolvers<{ ok: false; message: string }>();
      const s = session({ configureConversation: vi.fn(() => pending.promise) });
      rootMount(sheet(s));
      click(button("Model"));
      const page = document.querySelector(".bot-sheet-page")!;
      click(button("Big Model", page));
      if (exit === "Back") click(button("Back", page));
      else click(document.querySelector(".phone-sheet-dim")!);
      await act(async () => pending.resolve({ ok: false, message: "Hidden refusal" }));
      expect(s.clearError).not.toHaveBeenCalled();
      expect(page.querySelector("[role=alert]")).toBeNull();
    },
  );

  it("allows a model reset to be retried after a rejected promise", async () => {
    const configure = vi
      .fn()
      .mockRejectedValueOnce(new Error("Connection lost"))
      .mockResolvedValueOnce({ ok: true });
    const s = session({ configureConversation: configure });
    rootMount(sheet(s));
    click(button("Model"));
    const page = document.querySelector(".bot-sheet-page")!;
    const reset = button("Use the agent's model and effort", page);
    await act(async () => reset.click());
    expect(page.querySelector("[role=alert]")?.textContent).toBe("Connection lost");
    expect(reset.disabled).toBe(false);
    await act(async () => reset.click());
    expect(configure).toHaveBeenCalledTimes(2);
    expect(page.querySelector("[role=alert]")).toBeNull();
  });

  it("drops a failed reset's refusal once a model is picked", async () => {
    const configure = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, message: "Reset refused" })
      .mockResolvedValueOnce({ ok: false, message: "Pick refused" })
      .mockResolvedValueOnce({ ok: true });
    const s = session({ configureConversation: configure });
    rootMount(sheet(s));
    click(button("Model"));
    const page = document.querySelector(".bot-sheet-page")!;
    const alerts = () => [...page.querySelectorAll("[role=alert]")].map((each) => each.textContent);
    await act(async () => button("Use the agent's model and effort", page).click());
    expect(alerts()).toEqual(["Reset refused"]);
    await act(async () => button("Big Model", page).click());
    expect(alerts()).toEqual(["Pick refused"]);
    await act(async () => button("Big Model", page).click());
    expect(configure).toHaveBeenCalledTimes(3);
    expect(alerts()).toEqual([]);
  });

  it.each([
    ["refusal", { ok: false, message: "Refused." }, "[role=alert]"],
    ["notice", { ok: true }, "[role=status]"],
  ] as const)(
    "opens Personality without its last %s before it has slid away",
    async (_, result, line) => {
      const s = session({ configureConversation: vi.fn().mockResolvedValue(result) });
      rootMount(sheet(s));
      click(button("Personality"));
      const page = document.querySelector(".bot-sheet-page")!;
      await act(async () => button("Warm", page).click());
      expect(page.querySelector(line)).not.toBeNull();
      click(button("Back", page));
      passes(100);
      click(button("Personality"));
      // The same page, not a new one.
      expect(document.querySelector(".bot-sheet-page")).toBe(page);
      expect(page.querySelector(line)).toBeNull();
    },
  );

  it("opens Context without its last error before it has slid away", async () => {
    rootMount(sheet(session()));
    click(button("Context"));
    const page = document.querySelector(".bot-sheet-page")!;
    click(button("Custom for this bot", page));
    type(page.querySelector("input")!, "lots");
    await act(async () => button("Save", page).click());
    expect(page.querySelector("[role=alert]")).not.toBeNull();
    click(button("Back", page));
    passes(100);
    click(button("Context"));
    expect(document.querySelector(".bot-sheet-page")).toBe(page);
    expect(page.querySelector("[role=alert]")).toBeNull();
  });

  it("re-enables a page after an unexpected configuration failure", async () => {
    const configureConversation = vi.fn().mockRejectedValue(new Error("Connection lost"));
    const s = session({ configureConversation });
    rootMount(sheet(s));
    click(button("Personality"));
    const page = document.querySelector(".bot-sheet-page")!;
    await act(async () => button("Warm", page).click());
    expect(page.querySelector("[role=alert]")?.textContent).toBe("Connection lost");
    expect(button("Warm", page).disabled).toBe(false);
  });

  it("gives a bot its own context numbers only once they are saved", async () => {
    const s = session();
    rootMount(sheet(s));
    click(button("Context"));
    const page = document.querySelector(".bot-sheet-page")!;
    click(button("Custom for this bot", page));
    expect(s.configureConversation).not.toHaveBeenCalled();
    type(page.querySelector("input")!, "lots");
    await act(async () => button("Save", page).click());
    expect(page.querySelector('[role="alert"]')).not.toBeNull();
    expect(s.configureConversation).not.toHaveBeenCalled();
    type(page.querySelector("input")!, "9000");
    await act(async () => button("Save", page).click());
    expect(s.configureConversation).toHaveBeenCalledWith(2, {
      compaction: { ...modelOptionsFixture.compaction, reserveTokens: 9000 },
    });
  });

  it("keeps the whole bot name in the archive question", () => {
    const named = { ...bot, name: "Why? Later" };
    const s = session({ conversations: [named] });
    rootMount(sheet(s, named));
    click(button("Archive bot"));
    const confirm = document.querySelector('[role="dialog"][aria-label="Archive"]')!;
    expect(confirm.querySelector("h2")?.textContent).toBe("Archive Why? Later?");
  });

  it("archives after both sheets are down", () => {
    const s = session();
    rootMount(sheet(s));
    click(button("Archive bot"));
    click(button("Archive", document.querySelector('[role="dialog"][aria-label="Archive"]')!));
    expect(s.archiveBot).not.toHaveBeenCalled();
    passes(260);
    passes(260);
    expect(s.archiveBot).toHaveBeenCalledExactlyOnceWith(2);
  });
});
