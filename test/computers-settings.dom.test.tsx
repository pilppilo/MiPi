/**
 * Settings → Computers in a live DOM (MIPI-153 Milestone 3a): the master switch, each bot's switch (MiPi and live
 * purpose bots, never a cobot, a side chat or "Just chat"), and pairing with the install commands.
 */
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { computerBots, SettingsComputersSection } from "../src/client/SettingsComputersSection.tsx";
import { type ComputersList, installCommands } from "../src/client/computers-api.ts";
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

function api(
  initial: ComputersList,
  previewKind: "new" | "repair" = "repair",
  approvalStatus = 200,
) {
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
    if (input === "/api/computers/device/preview") {
      return Response.json({
        kind: previewKind,
        id: "6e7a6359-0000-4000-8000-000000000000",
        ...(previewKind === "repair" ? { name: "Desk PC" } : {}),
      });
    }
    if (input === "/api/computers/device/approve") {
      return approvalStatus === 200
        ? Response.json({ approved: true })
        : Response.json({ error: "Review the code again." }, { status: approvalStatus });
    }
    return Response.json({ error: "Not found" }, { status: 404 });
  });
  return sent;
}

async function show(configure = vi.fn(async () => ({ ok: true as const })), initialCode = "") {
  mount(
    <SettingsNavContext value={nav}>
      <SettingsComputersSection
        disabled={false}
        conversations={conversations}
        label={(conversation) => conversation.name ?? "?"}
        toolGroups={{ configure }}
        initialCode={initialCode}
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

  it("reviews a linked code and only approves after an explicit click", async () => {
    const sent = api({ enabled: true, computers: [] });
    await show(undefined, "7K2M-PQRS");
    const button = (label: string) =>
      [...document.querySelectorAll("button")].find(
        (element) => element.textContent?.trim() === label,
      )!;
    expect(sent).toHaveLength(1);
    expect(document.body.textContent).toContain("/v1/pair/install.sh");
    expect(document.body.textContent).toContain("/v1/pair/install.ps1");
    await act(async () => {
      button("Review code")
        .closest("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(sent.at(-1)).toMatchObject({
      url: "/api/computers/device/preview",
      body: { code: "7K2M-PQRS" },
    });
    expect(document.body.textContent).toContain("Pair Desk PC again");
    expect(button("Approve")).toHaveProperty("type", "submit");
    await act(async () => button("Approve").form!.requestSubmit(button("Approve")));
    expect(sent.at(-1)).toMatchObject({
      url: "/api/computers/device/approve",
      body: { code: "7K2M-PQRS", kind: "repair", id: "6e7a6359-0000-4000-8000-000000000000" },
    });
    expect(document.body.textContent).toContain("Approved. Wait for pi-env to finish");
    expect(document.querySelector<HTMLInputElement>('input[type="text"]')!.value).toBe("");
  });

  it("lets the owner name a new computer and cancel the review", async () => {
    const sent = api({ enabled: true, computers: [] }, "new");
    await show(undefined, "7K2M-PQRS");
    const button = (label: string) =>
      [...document.querySelectorAll("button")].find(
        (element) => element.textContent?.trim() === label,
      )!;
    const enter = (input: HTMLInputElement, value: string) => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setValue.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };
    const review = () =>
      button("Review code")
        .closest("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await act(async () => {
      review();
    });
    await act(async () => click(button("Cancel")));
    expect(document.body.textContent).not.toContain("Pair a new computer");
    expect(sent.some(({ url }) => url === "/api/computers/device/approve")).toBe(false);
    const field = () => [...document.querySelectorAll<HTMLInputElement>('input[type="text"]')];
    await act(async () => enter(field()[0]!, "7K2M-PQRS"));
    await act(async () => {
      review();
    });
    await act(async () => enter(field()[1]!, "  Desk PC  "));
    await act(async () => button("Approve").form!.requestSubmit(button("Approve")));
    expect(sent.at(-1)).toMatchObject({
      url: "/api/computers/device/approve",
      body: { kind: "new", name: "Desk PC" },
    });
  });

  it.each([404, 409])("returns to code review when approval fails with %i", async (status) => {
    api({ enabled: true, computers: [] }, "new", status);
    await show(undefined, "7K2M-PQRS");
    const button = (label: string) =>
      [...document.querySelectorAll("button")].find(
        (element) => element.textContent?.trim() === label,
      );
    const submit = (label: string) => {
      const submitter = button(label)!;
      submitter.form!.requestSubmit(submitter);
    };
    await act(async () => submit("Review code"));
    await act(async () => submit("Approve"));
    expect(button("Approve")).toBeUndefined();
    expect(button("Review code")?.disabled).toBe(false);
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      "Review the code again.",
    );
  });

  it("keeps a one-time recovery code for a revoked PC", async () => {
    api({
      enabled: true,
      computers: [
        {
          id: "6e7a6359-0000-4000-8000-000000000000",
          name: "Desk PC",
          paired: false,
          online: false,
          roots: [],
        },
      ],
    });
    await show();
    const get = [...document.querySelectorAll("button")].find(
      (one) => one.textContent?.trim() === "Pair again with a recovery code",
    )!;
    await act(async () => click(get));
    for (let i = 0; i < 4; i++) await act(async () => await new Promise((r) => setTimeout(r, 0)));
    const text = document.body.textContent ?? "";
    expect(text).toContain("ABCD-EFGH-JKMN-PQRS-TVWX");
    expect(text).toContain(
      "printf '%s' 'ABCD-EFGH-JKMN-PQRS-TVWX' | ./pi-env install --gateway 'https://mipi.example' --code-stdin --name 'Desk PC'",
    );
    expect(text).toContain(
      "'ABCD-EFGH-JKMN-PQRS-TVWX' | .\\pi-env.exe install --gateway 'https://mipi.example' --code-stdin",
    );
  });

  it("quotes any PC name so the commands paste safely in bash and PowerShell", () => {
    const pairing = {
      code: "ABCD-EFGH-JKMN-PQRS-TVWX",
      expiresAt: "2026-12-15T12:15:00.000Z",
      gateway: "https://mipi.example",
    };
    const { linux, windows } = installCommands(pairing, `Jo's $(rm -rf ~) \`pc\``);
    expect(linux.endsWith(`--name 'Jo'\\''s $(rm -rf ~) \`pc\`'`)).toBe(true);
    expect(windows.endsWith(`--name 'Jo''s $(rm -rf ~) \`pc\`'`)).toBe(true);
  });

  it("shows the folders as saved, normalized, and again after a Refresh", async () => {
    const computer = {
      id: "6e7a6359-0000-4000-8000-000000000000",
      name: "Farmland",
      roots: [] as string[],
      paired: true,
      online: true,
      connectedAt: "2026-12-15T12:00:00.000Z",
      lastAutoPongAt: "2026-12-15T12:05:00.000Z",
      fallbackPings: 2,
    };
    let current: ComputersList = { enabled: true, computers: [computer] };
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as any) : undefined;
      if (input === "/api/computers/roots") {
        // The server keeps each folder once.
        const roots = [...new Set(body.roots as string[])];
        current = { ...current, computers: [{ ...computer, roots }] };
        return Response.json(current.computers[0]);
      }
      return Response.json(current);
    });
    await show();
    // The idle ping shows while online, and the pings that woke MiPi.
    expect(document.body.textContent).toContain("2 pings woke MiPi");
    const area = document.querySelector("textarea")!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => {
      setValue.call(area, "/home/me/src/a\n  /home/me/src/a  \n\n");
      area.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const save = () =>
      [...document.querySelectorAll("button")].find(
        (one) => one.textContent?.trim() === "Save folders",
      );
    await act(async () => click(save()!));
    for (let i = 0; i < 6; i++) await act(async () => await new Promise((r) => setTimeout(r, 0)));
    expect(document.querySelector("textarea")!.value).toBe("/home/me/src/a");
    expect(save()).toBeUndefined();

    // Changed elsewhere (pnpm computers roots), then Refresh: the field shows it.
    current = { ...current, computers: [{ ...computer, roots: ["/srv/b"] }] };
    const refresh = [...document.querySelectorAll("button")].find(
      (one) => one.textContent?.trim() === "Refresh",
    )!;
    await act(async () => click(refresh));
    for (let i = 0; i < 6; i++) await act(async () => await new Promise((r) => setTimeout(r, 0)));
    expect(document.querySelector("textarea")!.value).toBe("/srv/b");
  });

  it("clears Save when a save keeps the same folders it had (a duplicate dropped)", async () => {
    const computer = {
      id: "6e7a6359-0000-4000-8000-000000000001",
      name: "Desk",
      roots: ["/home/me/src/a"],
      paired: true,
      online: false,
    };
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      if (input === "/api/computers/roots") {
        const body = JSON.parse(String(init?.body)) as { roots: string[] };
        return Response.json({
          id: computer.id,
          name: "Desk",
          roots: [...new Set(body.roots)],
          createdAt: 1,
        });
      }
      return Response.json({ enabled: true, computers: [computer] });
    });
    await show();
    const area = document.querySelector("textarea")!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => {
      setValue.call(area, "/home/me/src/a\n/home/me/src/a\n");
      area.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const save = () =>
      [...document.querySelectorAll("button")].find(
        (one) => one.textContent?.trim() === "Save folders",
      );
    await act(async () => click(save()!));
    for (let i = 0; i < 6; i++) await act(async () => await new Promise((r) => setTimeout(r, 0)));
    expect(document.querySelector("textarea")!.value).toBe("/home/me/src/a");
    expect(save()).toBeUndefined();
  });
});
