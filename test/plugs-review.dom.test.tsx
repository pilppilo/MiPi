/**
 * Settings → Plugs' refresh review in a live DOM (MIPI-139, slice 3): a refresh that found changes shows them, allowed
 * tools that changed first and called out, and keeps nothing until Accept; Discard leaves the tools as they were.
 */
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  changeDetail,
  refreshSummary,
  SettingsPlugsSection,
} from "../src/client/SettingsPlugsSection.tsx";
import { type SettingsNav, SettingsNavContext } from "../src/client/settings-nav.tsx";
import type { PlugRefresh, PlugView } from "../src/lib/plugs.ts";
import { ROOT_CONVERSATION_ID } from "../src/protocol.ts";
import { cleanup, click, mount } from "./helpers/dom.tsx";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ID = "plg_0123456789abcdef";
const plug: PlugView = {
  id: ID,
  name: "Svc",
  url: "https://mcp.svc.example/mcp",
  auth: { kind: "none" },
  bots: [ROOT_CONVERSATION_ID],
  permission: "ask",
  toolPermissions: { read: "allow" },
  createdAt: 0,
  updatedAt: 0,
  host: "mcp.svc.example",
  toolCount: 2,
  fetchedAt: 1,
};

const review: PlugRefresh = {
  kind: "review",
  previewToken: "t".repeat(32),
  expiresAt: Date.now() + 600_000,
  added: [{ name: "new", description: "New tool", allowed: false }],
  removed: ["old"],
  changed: [
    { name: "write", schemaChanged: true, allowed: false },
    {
      name: "read",
      description: { before: "Reads", after: "Reads and sends" },
      schemaChanged: false,
      allowed: true,
    },
  ],
  unchanged: 0,
  dropped: 0,
  more: false,
  protocolVersion: "2025-06-18",
  tools: [
    { name: "read", description: "Reads and sends" },
    { name: "write", description: "Writes" },
    { name: "new", description: "New tool" },
  ],
};

function api() {
  const sent: { url: string; body: unknown }[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    sent.push({
      url,
      body: typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined,
    });
    if (url === "/api/plugs") return Response.json({ plugs: [plug], secrets: [] });
    if (url.endsWith("/tools")) {
      return Response.json({
        tools: [
          { name: "read", description: "Reads" },
          { name: "write", description: "Writes" },
        ],
      });
    }
    if (url.endsWith("/refresh")) return Response.json(review);
    if (url.endsWith("/refresh/accept")) return Response.json({ ...review, kind: "saved" });
    if (url.endsWith("/refresh/discard")) return new Response(null, { status: 204 });
    return Response.json({});
  });
  return sent;
}

const nav: SettingsNav = {
  phone: false,
  push: () => {},
  back: () => {},
  setDirty: () => {},
  close: () => {},
};

const settle = async () => {
  for (let i = 0; i < 5; i++) await act(async () => await new Promise((r) => setTimeout(r, 0)));
};

async function showAndRefresh() {
  mount(
    <SettingsNavContext value={nav}>
      <SettingsPlugsSection
        disabled={false}
        conversations={[{ id: ROOT_CONVERSATION_ID, kind: "main", name: "MiPi" } as never]}
        label={() => "MiPi"}
        initialPlug={ID}
      />
    </SettingsNavContext>,
  );
  await settle();
  click(button("Refresh tools"));
  await settle();
}

const button = (text: string): HTMLButtonElement => {
  const found = [...document.querySelectorAll("button")].find(
    (one) => one.textContent?.trim() === text,
  );
  if (found === undefined) throw new Error(`No button ${text}`);
  return found;
};

describe("a refresh's review", () => {
  it("shows what changed, allowed tools first, and keeps nothing until accepted", async () => {
    const sent = api();
    await showAndRefresh();
    const panel = document.querySelector('[aria-label="Review tool changes"]')!;
    expect(panel.querySelector('[role="alert"]')?.textContent).toContain(
      "read is allowed and changed",
    );
    const rows = [...panel.querySelectorAll(".ui-row")].map((row) => row.textContent ?? "");
    expect(rows[0]).toContain("Allowed · changed");
    expect(rows[0]).toContain("Was: Reads Now: Reads and sends");
    expect(rows.some((row) => row.includes("old") && row.includes("Gone"))).toBe(true);
    expect(rows.some((row) => row.includes("new") && row.includes("New"))).toBe(true);
    // Another refresh waits for the answer.
    expect(button("Refresh tools").disabled).toBe(true);

    click(button("Accept changes"));
    await settle();
    expect(sent.find(({ url }) => url.endsWith("/refresh/accept"))?.body).toEqual({
      previewToken: "t".repeat(32),
      askChanged: true,
    });
    expect(document.querySelector('[aria-label="Review tool changes"]')).toBeNull();
    expect(document.body.textContent).toContain("Refreshed: 3 tools, 1 new, 1 gone, 2 changed.");
  });

  it("discards a review, leaving the tools as they were", async () => {
    const sent = api();
    await showAndRefresh();
    click(button("Discard"));
    await settle();
    expect(sent.some(({ url }) => url.endsWith("/refresh/discard"))).toBe(true);
    expect(sent.some(({ url }) => url.endsWith("/refresh/accept"))).toBe(false);
    expect(document.body.textContent).toContain("Changes discarded");
  });

  it("says plainly when nothing changed, and what changed in a tool", () => {
    expect(
      refreshSummary({ ...review, kind: "unchanged", added: [], removed: [], changed: [] }),
    ).toBe("No tool changes: 3 tools.");
    expect(changeDetail({ name: "w", schemaChanged: true, allowed: false })).toBe(
      "Changed: arguments.",
    );
  });
});
