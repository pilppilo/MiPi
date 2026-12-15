/**
 * Settings → Computers in a live DOM (MIPI-153 Milestone 3a): the master switch, each bot's switch (MiPi and live
 * purpose bots, never a cobot, a side chat or "Just chat"), and pairing with the install commands.
 */
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { computerBots, SettingsComputersSection } from "../src/client/SettingsComputersSection.tsx";
import type { ComputersList } from "../src/client/computers-api.ts";
import { type SettingsNav, SettingsNavContext } from "../src/client/settings-nav.tsx";
import type { ConversationSummary } from "../src/protocol.ts";
import { cleanup, click, mount } from "./helpers/dom.tsx";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const nav: SettingsNav = {
  phone: false,
  push: () => {},
  back: () => {},
  setDirty: () => {},
  close: () => {},
};

const conversations: ConversationSummary[] = [
  {
    id: 2,
    kind: "bot",
    name: "Builder",
    purpose: "Build.",
    profile: "default",
    toolGroups: ["computers"],
  },
  { id: 1, kind: "main", name: "MiPi", profile: "main" },
  { id: 3, kind: "cobot", name: "Helper", bot: 2, profile: "default" },
  { id: 4, kind: "chat", name: "Side", profile: "default" },
  { id: 5, kind: "bot", name: "Plain", purpose: "Chat.", profile: "empty" },
  { id: 6, kind: "bot", name: "Old", purpose: "Old.", profile: "default", archivedAt: 1 },
];

function api(initial: ComputersList) {
  const sent: { url: string; method: string; body: unknown }[] = [];
  let current = initial;
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    sent.push({ url: input, method, body });
    if (input === "/api/computers/computers") return Response.json(current);
    if (input === "/api/computers/switch") {
      current = { ...current, enabled: (body as { enabled: boolean }).enabled };
      return Response.json(current);
    }
    if (input === "/api/computers/pair") {
      return Response.json({
        code: "ABCD-EFGH-JKMN-PQRS-TVWX",
        expiresAt: "2026-12-15T12:15:00.000Z",
        gateway: "https://mipi.example",
        piEnvVersion: "1.10.0",
      });
    }
    return Response.json({ error: "Not found" }, { status: 404 });
  });
  return sent;
}

async function show(configure = vi.fn(async () => ({ ok: true as const }))) {
  mount(
    <SettingsNavContext value={nav}>
      <SettingsComputersSection
        disabled={false}
        conversations={conversations}
        label={(conversation) => conversation.name ?? "?"}
        toolGroups={{ configure }}
      />
    </SettingsNavContext>,
  );
  for (let i = 0; i < 6; i++) await act(async () => await new Promise((r) => setTimeout(r, 0)));
  return configure;
}

const switchNamed = (title: string): HTMLButtonElement => {
  const found = [...document.querySelectorAll<HTMLButtonElement>('button[role="switch"]')].find(
    (one) => one.querySelector(".ui-row-title")?.textContent === title,
  );
  if (found === undefined) throw new Error(`No switch ${title}`);
  return found;
};

describe("Settings → Computers", () => {
  it("lists MiPi first, then live purpose bots not on Just chat", () => {
    expect(computerBots(conversations).map(({ id }) => id)).toEqual([1, 2]);
  });

  it("turns computers on, and a bot's switch through conversation.configure", async () => {
    const sent = api({ enabled: false, computers: [] });
    const configure = await show();
    expect(switchNamed("Computers").getAttribute("aria-checked")).toBe("false");
    expect(switchNamed("MiPi").getAttribute("aria-checked")).toBe("false");
    expect(switchNamed("Builder").getAttribute("aria-checked")).toBe("true");
    expect(document.body.textContent).not.toContain("Helper");

    await act(async () => click(switchNamed("Computers")));
    expect(sent.at(-1)).toMatchObject({ url: "/api/computers/switch", body: { enabled: true } });
    expect(switchNamed("Computers").getAttribute("aria-checked")).toBe("true");

    await act(async () => click(switchNamed("MiPi")));
    expect(configure).toHaveBeenCalledWith(1, { toolGroups: { computers: true } });
  });

  it("shows a pairing code once with each system's command, the code on stdin", async () => {
    api({ enabled: true, computers: [] });
    await show();
    const get = [...document.querySelectorAll("button")].find(
      (one) => one.textContent?.trim() === "Get a pairing code",
    )!;
    await act(async () => click(get));
    for (let i = 0; i < 4; i++) await act(async () => await new Promise((r) => setTimeout(r, 0)));
    const text = document.body.textContent ?? "";
    expect(text).toContain("ABCD-EFGH-JKMN-PQRS-TVWX");
    expect(text).toContain(
      "printf '%s' 'ABCD-EFGH-JKMN-PQRS-TVWX' | ./pi-env install --gateway https://mipi.example --code-stdin",
    );
    expect(text).toContain("| .\\pi-env.exe install --gateway https://mipi.example --code-stdin");
  });
});
