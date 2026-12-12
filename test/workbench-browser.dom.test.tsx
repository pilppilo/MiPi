/**
 * The Workbench's Browser in a live DOM (MIPI-118 PR 3c): watching view-only, Take over and Done, the "needs you"
 * bar answering `browser_ask_owner`, Start and Stop, and no "Live View" wording anywhere.
 */
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkbenchBrowser } from "../src/client/WorkbenchBrowser.tsx";
import type { BrowserView } from "../src/lib/browser.ts";
import type { ApprovalSummary } from "../src/protocol.ts";
import { cleanup, click, mount } from "./helpers/dom.tsx";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const WATCH = "/api/browser/view/vnc.html?path=api/browser/view/websockify&view_only=1";
const CONTROL = "/api/browser/view/vnc.html?path=api/browser/view/websockify";

const SANDBOX = { id: "sandbox", label: "Cloud browser", liveView: true } as const;
const KEYBOARD = { control: "noVNC_keyboard_button", readyClass: "noVNC_connected" } as const;

/** `(pointer: coarse)` matching or not, as `useMedia` reads it. */
const touchScreen = (coarse: boolean) =>
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: coarse && query === "(pointer: coarse)",
    addEventListener() {},
    removeEventListener() {},
  }));

/** The viewer's page as noVNC serves it: its keyboard button, wired once `connected`. */
function viewerPage(connected: boolean) {
  const page = document.implementation.createHTMLDocument("viewer");
  const control = page.createElement("button");
  control.id = KEYBOARD.control;
  const pressed = vi.fn();
  control.addEventListener("click", pressed);
  page.body.append(control);
  if (connected) page.documentElement.classList.add(KEYBOARD.readyClass);
  return { page, pressed };
}

const view = (overrides: Partial<BrowserView> = {}): BrowserView => ({
  settings: { backend: "sandbox", hoursPerMonth: 50, screen: "desktop" },
  backends: [{ id: "sandbox", label: "Cloud browser", liveView: true }],
  status: { kind: "running", screen: "desktop", ready: true, startedAt: 0 },
  takeover: { active: false },
  meter: { month: "2026-12", usedSeconds: 3600, limitHours: 50, percent: 2, overCap: false },
  ...overrides,
});

/** `/api/browser` as a fake that follows take-over and hand-back; every request is kept. */
function api(
  initial: BrowserView,
  gate?: {
    hold?: Promise<void>;
    failNext?: boolean;
    viewerError?: 409 | 503;
    replace?: BrowserView;
  },
) {
  const sent: { url: string; method: string; body: unknown }[] = [];
  let current = initial;
  const viewer = () => (current.takeover.active ? CONTROL : WATCH);
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    sent.push({ url: input, method, body });
    switch (input) {
      case "/api/browser": {
        // The browser changed elsewhere (Settings), or the next read fails once.
        if (gate?.replace !== undefined) {
          current = gate.replace;
          gate.replace = undefined;
        }
        if (gate?.failNext === true) {
          gate.failNext = false;
          return Response.json({ error: "The browser didn't answer" }, { status: 503 });
        }
        // A read can be held in flight, answering with the browser as it was when asked.
        const asked = current;
        const hold = gate?.hold;
        if (hold !== undefined) {
          gate!.hold = undefined;
          await hold;
        }
        return Response.json(asked);
      }
      case "/api/browser/live-view":
        if (gate?.viewerError !== undefined) {
          const status = gate.viewerError;
          gate.viewerError = undefined;
          if (status === 409) current = view({ status: { kind: "stopped" } });
          return Response.json({ error: "Viewer unavailable" }, { status });
        }
        return current.status.kind === "running"
          ? Response.json({ liveViewUrl: viewer() })
          : Response.json({ error: "The browser isn't running. Start it first." }, { status: 409 });
      case "/api/browser/takeover":
        current = { ...current, takeover: { active: true, since: 1 } };
        return Response.json({ view: current, liveViewUrl: viewer() });
      case "/api/browser/release":
        current = { ...current, takeover: { active: false } };
        return Response.json({ view: current, liveViewUrl: viewer() });
      case "/api/browser/start":
        current = { ...current, status: { kind: "running", screen: "desktop", ready: true } };
        return Response.json({ view: current, liveViewUrl: viewer() });
      case "/api/browser/stop":
        current = { ...current, status: { kind: "stopped" } };
        return Response.json(current);
      default:
        return Response.json({ error: "Not found" }, { status: 404 });
    }
  });
  return sent;
}

const settle = async () => {
  for (let i = 0; i < 6; i++) await act(async () => await new Promise((r) => setTimeout(r, 0)));
};

async function show(requests: readonly ApprovalSummary[] = []) {
  mount(<WorkbenchBrowser requests={requests} disabled={false} />);
  await settle();
}

const button = (text: string): HTMLButtonElement => {
  const found = [...document.querySelectorAll("button")].find(
    (one) => one.textContent?.trim() === text,
  );
  if (found === undefined) throw new Error(`No button ${text}`);
  return found;
};
const buttons = (): string[] =>
  [...document.querySelectorAll("button")].map((one) => one.textContent?.trim() ?? "");
const frame = () => document.querySelector<HTMLIFrameElement>('iframe[title="Browser"]');

const needsYou: ApprovalSummary = {
  id: "41",
  conversationId: 4,
  tool: "browser_ask_owner",
  summary: "Do a step in the browser: enter the 2FA code (on accounts.example.com)",
  reason: "MiPi can't do this step itself.",
  arguments: "{}",
  browserRequest: { kind: "takeover", site: "accounts.example.com", reason: "enter the 2FA code" },
};

describe("the Workbench's Browser", () => {
  it("watches view-only, takes over with input, and hands back with Done", async () => {
    const sent = api(view());
    await show();
    expect(frame()?.getAttribute("src")).toBe(WATCH);
    expect(document.body.textContent).toContain("Watching · read-only");

    click(button("Take over"));
    await settle();
    expect(frame()?.getAttribute("src")).toBe(CONTROL);
    expect(document.body.textContent).toContain("You're in control");

    click(button("Done"));
    await settle();
    expect(frame()?.getAttribute("src")).toBe(WATCH);
    expect(
      sent.filter(({ method }) => method === "POST").map(({ url, body }) => [url, body]),
    ).toEqual([
      ["/api/browser/live-view", {}],
      ["/api/browser/takeover", {}],
      ["/api/browser/release", {}],
    ]);
    expect(document.body.textContent).not.toContain("Live View");
  });

  it("shows a needs-you bar that answers the card: Done approves, Cancel denies", async () => {
    let sent = api(view());
    await show([needsYou]);
    expect(document.body.textContent).toContain("MiPi needs you on accounts.example.com");
    expect(document.body.textContent).toContain("enter the 2FA code");
    click(button("Take over"));
    await settle();
    click(button("Done"));
    await settle();
    expect(sent.find(({ url }) => url === "/api/browser/release")?.body).toEqual({
      approvalId: "41",
      decision: "approve",
    });

    cleanup();
    sent = api(view());
    await show([needsYou]);
    click(button("Cancel"));
    await settle();
    expect(sent.find(({ url }) => url === "/api/browser/release")?.body).toEqual({
      approvalId: "41",
      decision: "deny",
    });
  });

  it("on a touch screen, offers Keyboard once taken over, which presses the viewer's own keyboard control", async () => {
    touchScreen(true);
    api(view({ backends: [{ ...SANDBOX, keyboard: KEYBOARD }] }));
    await show();
    // Watching: nothing to type into.
    expect(buttons()).not.toContain("Keyboard");
    click(button("Take over"));
    await settle();
    // The viewer's page, as noVNC serves it from MiPi's origin, connected.
    const { page, pressed } = viewerPage(true);
    Object.defineProperty(frame()!, "contentDocument", { value: page });
    click(button("Keyboard"));
    expect(pressed).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).not.toContain("isn't ready for typing");
  });

  it("says so when Keyboard finds nothing to press in the viewer yet", async () => {
    touchScreen(true);
    api(view({ backends: [{ ...SANDBOX, keyboard: KEYBOARD }] }));
    await show();
    click(button("Take over"));
    await settle();
    Object.defineProperty(frame()!, "contentDocument", {
      value: document.implementation.createHTMLDocument("loading"),
    });
    click(button("Keyboard"));
    expect(document.body.textContent).toContain("The viewer isn't ready for typing yet.");
  });

  it("doesn't press the viewer's button before the viewer has wired it up (review)", async () => {
    touchScreen(true);
    api(view({ backends: [{ ...SANDBOX, keyboard: KEYBOARD }] }));
    await show();
    click(button("Take over"));
    await settle();
    // Just after Take over: noVNC's button is in the page, but its script hasn't wired it or connected yet.
    const { page, pressed } = viewerPage(false);
    Object.defineProperty(frame()!, "contentDocument", { value: page });
    click(button("Keyboard"));
    expect(pressed).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("The viewer isn't ready for typing yet.");
    // Once connected, the next tap opens it.
    page.documentElement.classList.add(KEYBOARD.readyClass);
    click(button("Keyboard"));
    expect(pressed).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).not.toContain("isn't ready for typing");
  });

  it("forgets a 'not ready' hint when the viewer changes or reloads (review)", async () => {
    touchScreen(true);
    api(view({ backends: [{ ...SANDBOX, keyboard: KEYBOARD }] }));
    await show();
    click(button("Take over"));
    await settle();
    click(button("Keyboard"));
    expect(document.body.textContent).toContain("isn't ready for typing");
    // The viewer reloads on its own.
    act(() => {
      frame()!.dispatchEvent(new Event("load"));
    });
    expect(document.body.textContent).not.toContain("isn't ready for typing");

    click(button("Keyboard"));
    expect(document.body.textContent).toContain("isn't ready for typing");
    // Handed back, then taken over again: a new viewer, without the old hint.
    click(button("Done"));
    await settle();
    click(button("Take over"));
    await settle();
    expect(buttons()).toContain("Keyboard");
    expect(document.body.textContent).not.toContain("isn't ready for typing");
  });

  it("offers no Keyboard with a mouse, or for a viewer without a keyboard control", async () => {
    touchScreen(false);
    api(view({ backends: [{ ...SANDBOX, keyboard: KEYBOARD }] }));
    await show();
    click(button("Take over"));
    await settle();
    expect(buttons()).not.toContain("Keyboard");

    cleanup();
    touchScreen(true);
    api(view());
    await show();
    click(button("Take over"));
    await settle();
    expect(buttons()).not.toContain("Keyboard");
  });

  it("starts a stopped browser here, and stops a running one", async () => {
    const sent = api(view({ status: { kind: "stopped" } }));
    await show();
    expect(frame()).toBeNull();
    click(button("Start"));
    await settle();
    expect(frame()?.getAttribute("src")).toBe(WATCH);
    click(button("Stop"));
    await settle();
    expect(frame()).toBeNull();
    expect(sent.filter(({ method }) => method === "POST").map(({ url }) => url)).toContain(
      "/api/browser/stop",
    );
  });

  it("says plainly when the browser is off, and offers no Start", async () => {
    api(
      view({
        settings: { backend: "off", hoursPerMonth: 50, screen: "desktop" },
        status: { kind: "off" },
      }),
    );
    await show();
    expect(document.body.textContent).toContain("The browser is off.");
    expect([...document.querySelectorAll("button")].some((b) => b.textContent === "Start")).toBe(
      false,
    );
  });

  it("never lets a read that was out before Take over put the view back to read-only (review)", async () => {
    let letGo!: () => void;
    const gate: { hold?: Promise<void> } = {};
    api(view(), gate);
    const shown = mount(<WorkbenchBrowser requests={[]} disabled={false} />);
    await settle();
    // A look starts (a card came) and is held; meanwhile the owner takes over.
    gate.hold = new Promise((resolve) => (letGo = resolve));
    shown.rerender(<WorkbenchBrowser requests={[needsYou]} disabled={false} />);
    await settle();
    click(button("Take over"));
    await settle();
    expect(frame()?.getAttribute("src")).toBe(CONTROL);
    letGo();
    await settle();
    expect(frame()?.getAttribute("src")).toBe(CONTROL);
    expect(document.body.textContent).toContain("You're in control");
    expect(document.body.textContent).not.toContain("Watching · read-only");
  });

  it("offers Done before a take-over, for a step finished elsewhere (review)", async () => {
    const sent = api(view());
    await show([needsYou]);
    // A push approved on the phone: nothing to do in the browser, so no Take over first.
    click(button("Done"));
    await settle();
    const posts = sent.filter(({ method }) => method === "POST").map(({ url }) => url);
    expect(posts).not.toContain("/api/browser/takeover");
    expect(sent.find(({ url }) => url === "/api/browser/release")?.body).toEqual({
      approvalId: "41",
      decision: "approve",
    });
  });

  it("doesn't ask for the viewer's link again while the one shown still fits (review)", async () => {
    const sent = api(view());
    const shown = mount(<WorkbenchBrowser requests={[]} disabled={false} />);
    await settle();
    // Another look (a card came): the browser is the same, still watched.
    shown.rerender(<WorkbenchBrowser requests={[needsYou]} disabled={false} />);
    await settle();
    expect(sent.filter(({ url }) => url === "/api/browser").length).toBe(2);
    expect(sent.filter(({ url }) => url === "/api/browser/live-view").length).toBe(1);
    expect(frame()?.getAttribute("src")).toBe(WATCH);
  });

  it("reconnects when a stop and restart fall between reads even with the same viewer URL", async () => {
    const gate: { replace?: BrowserView } = {};
    const sent = api(view(), gate);
    const shown = mount(<WorkbenchBrowser requests={[]} disabled={false} />);
    await settle();
    const old = frame();
    expect(old?.getAttribute("src")).toBe(WATCH);
    gate.replace = view({
      status: { kind: "running", screen: "desktop", ready: true, startedAt: 42 },
    });
    shown.rerender(<WorkbenchBrowser requests={[needsYou]} disabled={false} />);
    await settle();
    expect(frame()?.getAttribute("src")).toBe(WATCH);
    expect(frame()).not.toBe(old);
    expect(sent.filter(({ url }) => url === "/api/browser/live-view")).toHaveLength(2);
  });

  it("Refresh reconnects a frozen viewer without stopping the browser or losing control", async () => {
    const sent = api(view({ takeover: { active: true, since: 1 } }));
    await show();
    const old = frame();
    click(button("Refresh"));
    await settle();
    expect(frame()?.getAttribute("src")).toBe(CONTROL);
    expect(frame()).not.toBe(old);
    expect(sent.filter(({ method }) => method === "POST").map(({ url }) => url)).toEqual([
      "/api/browser/live-view",
      "/api/browser/live-view",
    ]);
  });

  it("keeps control and reports a failed Refresh until the owner retries", async () => {
    const gate: { viewerError?: 503 } = {};
    api(view({ takeover: { active: true } }), gate);
    await show();
    const old = frame();
    gate.viewerError = 503;
    click(button("Refresh"));
    await settle();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Viewer unavailable");
    expect(frame()).toBe(old);
    expect(button("Done").disabled).toBe(false);
    click(button("Refresh"));
    await settle();
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(frame()).not.toBe(old);
    expect(frame()?.getAttribute("src")).toBe(CONTROL);
  });

  it("rechecks status after a stop races Refresh and removes the stale viewer", async () => {
    const gate: { viewerError?: 409 } = {};
    api(view(), gate);
    await show();
    gate.viewerError = 409;
    click(button("Refresh"));
    await settle();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Viewer unavailable");
    expect(frame()).toBeNull();
    expect(button("Start").disabled).toBe(false);
  });

  it("clears a failed look's alert once a later look answers (review)", async () => {
    const gate: { failNext?: boolean } = { failNext: true };
    api(view(), gate);
    const shown = mount(<WorkbenchBrowser requests={[]} disabled={false} />);
    await settle();
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
    // The next look (here: a card came) answers.
    shown.rerender(<WorkbenchBrowser requests={[needsYou]} disabled={false} />);
    await settle();
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(frame()?.getAttribute("src")).toBe(WATCH);
  });

  it("looks again as Settings closes, so a browser just turned on shows at once (review)", async () => {
    const off = view({
      settings: { backend: "off", hoursPerMonth: 50, screen: "desktop" },
      status: { kind: "off" },
    });
    const gate: { replace?: BrowserView } = {};
    api(off, gate);
    const shown = mount(<WorkbenchBrowser requests={[]} disabled={false} settingsOpen={false} />);
    await settle();
    expect(document.body.textContent).toContain("The browser is off.");
    shown.rerender(<WorkbenchBrowser requests={[]} disabled={false} settingsOpen />);
    await settle();
    // Turned on in Settings, then Settings closes.
    gate.replace = view({ status: { kind: "stopped" } });
    shown.rerender(<WorkbenchBrowser requests={[]} disabled={false} settingsOpen={false} />);
    await settle();
    expect(document.body.textContent).not.toContain("The browser is off.");
    expect(document.body.textContent).toContain("The browser is stopped.");
  });

  it("offers one Take over while a needs-you bar is up (review)", async () => {
    api(view());
    await show([needsYou]);
    expect(
      [...document.querySelectorAll("button")].filter((b) => b.textContent === "Take over"),
    ).toHaveLength(1);
  });
});
