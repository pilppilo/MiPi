/**
 * Settings → Browser in a live DOM (MIPI-118 PR 3b, PR 3c): its page (title, Back on a phone, Refresh), the meter, and
 * saving the limit. Setup only: starting, stopping and opening the browser are in the Workbench.
 */
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SettingsBrowserSection } from "../src/client/SettingsBrowserSection.tsx";
import { type SettingsNav, SettingsNavContext } from "../src/client/settings-nav.tsx";
import type { BrowserView } from "../src/lib/browser.ts";
import { cleanup, click, mount, type } from "./helpers/dom.tsx";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const LIVE_VIEW = "/api/browser/view/vnc.html?path=api/browser/view/websockify";

const view = (overrides: Partial<BrowserView> = {}): BrowserView => ({
  settings: { backend: "sandbox", hoursPerMonth: 50, screen: "desktop" },
  backends: [{ id: "sandbox", label: "Cloud browser", liveView: true }],
  status: { kind: "running", screen: "desktop", ready: true, startedAt: 0 },
  takeover: { active: false },
  meter: { month: "2026-12", usedSeconds: 41 * 3600, limitHours: 50, percent: 82, overCap: false },
  ...overrides,
});

/** `/api/browser` as a fake: each GET answers the next view, and every request is kept. */
function api(views: BrowserView[], liveView: () => Response, clear?: () => Promise<Response>) {
  const sent: { url: string; method: string; body: unknown }[] = [];
  let next = 0;
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    sent.push({ url: input, method, body });
    if (input === "/api/browser" && method === "GET") {
      return Response.json(views[Math.min(next++, views.length - 1)]);
    }
    if (input === "/api/browser/profile/clear" && clear) return clear();
    if (input === "/api/browser/live-view") return liveView();
    if (input === "/api/browser/settings") {
      const current = views[views.length - 1]!;
      return Response.json({ ...current, settings: { ...current.settings, ...(body as object) } });
    }
    return Response.json({ error: "Not found" }, { status: 404 });
  });
  return sent;
}

const nav = (phone: boolean, back = () => {}): SettingsNav => ({
  phone,
  push: () => {},
  back,
  setDirty: () => {},
  close: () => {},
});

async function show(phone = false, back = () => {}) {
  mount(
    <SettingsNavContext value={nav(phone, back)}>
      <SettingsBrowserSection disabled={false} />
    </SettingsNavContext>,
  );
  for (let i = 0; i < 6; i++) await act(async () => await new Promise((r) => setTimeout(r, 0)));
}

const button = (text: string): HTMLButtonElement => {
  const found = [...document.querySelectorAll("button")].find(
    (one) => one.textContent?.trim() === text || one.getAttribute("aria-label") === text,
  );
  if (found === undefined) throw new Error(`No button ${text}`);
  return found;
};

describe("Settings → Browser", () => {
  it("hides reset on unsupported browsers", async () => {
    api([view()], () => Response.json({}));
    await show();
    expect(document.body.textContent).not.toContain("Clear saved browser data");
  });
  it("confirms in place, cancels, locks pending reset and lets the owner retry a failure", async () => {
    const label = "Clear saved browser data";
    const current = view({
      backends: [{ id: "sandbox", label: "Cloud browser", liveView: true, canClearProfile: true }],
    });
    let answer!: (response: Response) => void;
    const sent = api(
      [current],
      () => Response.json({}),
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    await show();
    click(button(label));
    click(button("Cancel"));
    expect(sent).toHaveLength(1);
    click(button(label));
    click(button("Clear"));
    expect(button("Clear…").disabled).toBe(true);
    expect(button("Refresh").disabled).toBe(true);
    await act(async () => {
      answer(Response.json({ error: "Reset failed" }, { status: 503 }));
    });
    expect(document.body.textContent).toContain("Reset failed");
    click(button("Clear"));
    await act(async () => {
      answer(Response.json(current));
    });
    expect(button(label).disabled).toBe(false);
    expect(document.body.textContent).not.toContain("Reset failed");
    expect(sent.slice(1)).toEqual(
      Array(2).fill({ url: "/api/browser/profile/clear", method: "POST", body: {} }),
    );
  });
  it("is a page with its title, Back to Settings on a phone, and Refresh", async () => {
    api([view()], () => Response.json({ liveViewUrl: LIVE_VIEW }));
    const back = vi.fn();
    await show(true, back);
    expect(document.querySelector(".ui-page-title")?.textContent).toBe("Browser");
    click(button("Back to Settings"));
    expect(back).toHaveBeenCalled();
    expect(button("Refresh")).toBeDefined();
  });

  it("shows the setup and the month's hours, and nothing to start, stop or open (PR 3c)", async () => {
    const sent = api([view()], () => Response.json({ liveViewUrl: LIVE_VIEW }));
    await show();
    expect(document.body.textContent).toContain("41.0 of 50 h used");
    expect(document.querySelector('[role="meter"]')?.getAttribute("aria-valuenow")).toBe("82");
    for (const gone of ["Start", "Stop", "Open"]) {
      expect(
        [...document.querySelectorAll("button, a")].some((one) => one.textContent?.trim() === gone),
        gone,
      ).toBe(false);
    }
    expect(document.body.textContent).not.toContain("Live View");
    expect(document.body.textContent).toContain("open in the Workbench or not");
    // It never asks for the viewer's link.
    expect(sent.some(({ url }) => url === "/api/browser/live-view")).toBe(false);
  });

  it("saves the monthly limit only when asked, and only whole hours from 1 to 744", async () => {
    const sent = api([view({ status: { kind: "stopped" } })], () => Response.json({}));
    await show();
    const input = document.querySelector<HTMLInputElement>('input[type="number"]')!;
    type(input, "800");
    click(button("Save limit"));
    await act(async () => await new Promise((r) => setTimeout(r, 0)));
    // Over the input's max: the form's own check holds it, and nothing is sent.
    expect(sent.some(({ method }) => method === "PUT")).toBe(false);
    type(input, "20");
    click(button("Save limit"));
    for (let i = 0; i < 3; i++) await act(async () => await new Promise((r) => setTimeout(r, 0)));
    expect(sent.filter(({ method }) => method === "PUT")).toEqual([
      { url: "/api/browser/settings", method: "PUT", body: { hoursPerMonth: 20 } },
    ]);
  });
});
