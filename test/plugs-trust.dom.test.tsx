/**
 * Settings → Plugs' data trust in a live DOM (MIPI-154): setting a plug as the owner's service waits for a confirm
 * that lists what runs without asking and offers its publishing tools back to Ask first; a refresh's review offers the
 * same for a new publishing tool.
 */
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SettingsPlugsSection } from "../src/client/SettingsPlugsSection.tsx";
import { type SettingsNav, SettingsNavContext } from "../src/client/settings-nav.tsx";
import { PLUG_DIRECTORY } from "../src/extensions/optional/plugs/directory.ts";
import type { PlugRefresh, PlugView } from "../src/lib/plugs.ts";
import { ROOT_CONVERSATION_ID } from "../src/protocol.ts";
import { choiceTrigger, cleanup, click, mount, pickChoice, type } from "./helpers/dom.tsx";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ID = "plg_0123456789abcdef";
const plug: PlugView = {
  id: ID,
  name: "GitHub",
  url: "https://api.githubcopilot.com/mcp/",
  auth: { kind: "none" },
  bots: [ROOT_CONVERSATION_ID],
  permission: "allow",
  toolPermissions: { create_issue: "ask" },
  createdAt: 0,
  updatedAt: 0,
  host: "api.githubcopilot.com",
  toolCount: 3,
  toolCounts: { allowed: 2, ask: 1, block: 0 },
  fetchedAt: 1,
};

const TOOLS = [
  { name: "get_issue", description: "Reads an issue" },
  { name: "add_issue_comment", description: "Comments on an issue" },
  { name: "create_issue", description: "Opens an issue" },
];

const review: PlugRefresh = {
  kind: "review",
  previewToken: "t".repeat(32),
  expiresAt: Date.now() + 600_000,
  added: [
    { name: "push_files", description: "Pushes", allowed: true, publicWrite: true },
    { name: "list_tags", description: "Lists", allowed: true },
  ],
  removed: [],
  changed: [],
  unchanged: 3,
  dropped: 0,
  more: false,
  protocolVersion: "2025-06-18",
  tools: [...TOOLS, { name: "push_files", description: "Pushes" }],
};

function api(options: { readonly plug?: PlugView; readonly tools?: "never" } = {}) {
  const shown = options.plug ?? plug;
  const sent: { url: string; method: string; body: unknown }[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    sent.push({
      url,
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined,
    });
    if (url === "/api/plugs") {
      return Response.json({ plugs: [shown], secrets: [], directory: PLUG_DIRECTORY });
    }
    if (url.endsWith("/tools")) {
      // Tools that never arrive: the confirm must wait for them.
      if (options.tools === "never") return new Promise<Response>(() => {});
      return Response.json({ tools: TOOLS });
    }
    if (url.endsWith("/refresh")) return Response.json(review);
    if (url.endsWith("/refresh/accept")) {
      return Response.json({ ...review, kind: "saved", toolPermissions: {} });
    }
    return Response.json(shown);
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

const button = (text: string): HTMLButtonElement => {
  const found = [...document.querySelectorAll("button")].find(
    (one) => one.textContent?.trim() === text,
  );
  if (found === undefined) throw new Error(`No button ${text}`);
  return found;
};

async function show() {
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
}

describe("Settings → Plugs: data trust (MIPI-154)", () => {
  it("confirms setting a plug as yours, and sets its allowed publishing tools to Ask first", async () => {
    const sent = api();
    await show();
    expect(document.body.textContent).toContain("MiPi suggests My service");
    // What Allow means is said beside the setting, with what it gives up (MIPI-233).
    expect(document.body.textContent).toContain(
      "allowed tool runs without asking on your own turns and reminders, also when the chat holds private data",
    );
    expect(document.body.textContent).toContain("Choose Ask first for a tool you're unsure about");
    pickChoice(choiceTrigger("This service is"), "My service");
    await settle();
    click(button("Save"));
    await settle();
    // Nothing is saved yet: the confirm lists what runs without asking.
    expect(sent.some(({ method }) => method === "PATCH")).toBe(false);
    const panel = document.querySelector('[aria-label="Confirm data trust"]')!;
    expect(panel.querySelector('[role="alert"]')?.textContent).toContain(
      "Set GitHub as your service?",
    );
    // Trust changes what a card warns about, not whether a tool asks (MIPI-233).
    expect(panel.querySelector('[role="alert"]')?.textContent).not.toContain("without asking");
    const rows = [...panel.querySelectorAll(".ui-row")].map((row) => row.textContent ?? "");
    expect(rows.some((row) => row.includes("get_issue") && row.includes("Allowed"))).toBe(true);
    expect(rows.some((row) => row.includes("add_issue_comment") && row.includes("Publishes"))).toBe(
      true,
    );
    expect(rows.some((row) => row.includes("create_issue"))).toBe(false);
    expect(
      [...panel.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].map(
        (box) => box.checked,
      ),
    ).toEqual([true]);
    click(button("Confirm and save"));
    await settle();
    const patch = sent.find(({ method }) => method === "PATCH");
    expect(patch?.body).toMatchObject({
      trust: "mine",
      permission: "allow",
      toolPermissions: { create_issue: "ask", add_issue_comment: "ask" },
    });
  });

  it("offers a new allowed publishing tool back to Ask first in a refresh's review", async () => {
    const sent = api();
    await show();
    click(button("Refresh tools"));
    await settle();
    const panel = document.querySelector('[aria-label="Review tool changes"]')!;
    expect(panel.textContent).toContain("New · Allowed · publishes");
    expect(panel.textContent).toContain("Set new write / publishing tools to Ask first");
    click(button("Accept changes"));
    await settle();
    expect(sent.find(({ url }) => url.endsWith("/refresh/accept"))?.body).toEqual({
      previewToken: "t".repeat(32),
      askChanged: false,
      askPublicWrite: true,
    });
  });

  it("leaves trust out of a save that didn't choose one, so a move to another host resets it", async () => {
    const sent = api({ plug: { ...plug, trust: "mine" } });
    await show();
    expect(choiceTrigger("This service is").textContent).toContain("My service");
    type(
      document.querySelector<HTMLInputElement>('input[type="url"]')!,
      "https://other.example/mcp",
    );
    await settle();
    expect(choiceTrigger("This service is").textContent).toContain("Outside");
    expect(document.body.textContent).toContain("A new host is another service");
    click(button("Save"));
    await settle();
    expect(document.querySelector('[aria-label="Confirm data trust"]')).toBeNull();
    const patch = sent.find(({ method }) => method === "PATCH")!;
    expect(patch.body).toMatchObject({ url: "https://other.example/mcp" });
    expect(patch.body).not.toHaveProperty("trust");
  });

  it("confirms choosing My service again for a plug moved to another host", async () => {
    const sent = api({ plug: { ...plug, trust: "mine" } });
    await show();
    type(
      document.querySelector<HTMLInputElement>('input[type="url"]')!,
      "https://other.example/mcp",
    );
    await settle();
    pickChoice(choiceTrigger("This service is"), "My service");
    await settle();
    click(button("Save"));
    await settle();
    expect(document.querySelector('[aria-label="Confirm data trust"]')).not.toBeNull();
    expect(sent.some(({ method }) => method === "PATCH")).toBe(false);
    click(button("Confirm and save"));
    await settle();
    expect(sent.find(({ method }) => method === "PATCH")?.body).toMatchObject({ trust: "mine" });
  });

  it("waits for the plug's tools before it confirms", async () => {
    const sent = api({ tools: "never" });
    await show();
    pickChoice(choiceTrigger("This service is"), "My service");
    await settle();
    click(button("Save"));
    await settle();
    expect(document.querySelector('[aria-label="Confirm data trust"]')).toBeNull();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("still loading");
    expect(sent.some(({ method }) => method === "PATCH")).toBe(false);
  });

  it("closes the confirm on any edit, and the form's Save asks again rather than saving", async () => {
    const sent = api();
    await show();
    pickChoice(choiceTrigger("This service is"), "My service");
    await settle();
    click(button("Save"));
    await settle();
    expect(document.querySelector('[aria-label="Confirm data trust"]')).not.toBeNull();
    type(document.querySelector<HTMLInputElement>("input:not([type])")!, "GitHub work");
    await settle();
    expect(document.querySelector('[aria-label="Confirm data trust"]')).toBeNull();
    click(button("Save"));
    await settle();
    expect(document.querySelector('[aria-label="Confirm data trust"]')?.textContent).toContain(
      "Set GitHub work as your service?",
    );
    expect(sent.some(({ method }) => method === "PATCH")).toBe(false);
  });
});
