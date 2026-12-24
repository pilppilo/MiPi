/**
 * Settings → Computers in a live DOM (MIPI-153 Milestone 3a): the master switch, each bot's switch (MiPi and live
 * purpose bots, never a cobot, a side chat or "Just chat"), and pairing with the install commands.
 */
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { computerBots, SettingsComputersSection } from "../src/client/SettingsComputersSection.tsx";
import { ComputersActivity } from "../src/client/ComputersActivity.tsx";
import {
  type ActivityRow,
  childPath,
  type ComputersList,
  parentPath,
} from "../src/client/computers-api.ts";
import { installCommands } from "../src/lib/computer-install.ts";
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
    if (input === "/api/computers/end-access") {
      current = {
        ...current,
        computers: current.computers.map((computer) => ({ ...computer, access: [] })),
      };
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
    const sent = api({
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
    // Bound to that PC, and keeping the name MiPi has for it.
    expect(sent.find(({ url }) => url === "/api/computers/pair")?.body).toEqual({
      computer: "6e7a6359-0000-4000-8000-000000000000",
      name: "Desk PC",
    });
    const text = document.body.textContent ?? "";
    expect(text).toContain("ABCD-EFGH-JKMN-PQRS-TVWX");
    expect(text).toContain(
      "curl -fsSL 'https://mipi.example/v1/pair/install.sh' | MIPI_CODE='ABCD-EFGH-JKMN-PQRS-TVWX' sh",
    );
    expect(text).toContain(
      "$MipiCode = 'ABCD-EFGH-JKMN-PQRS-TVWX'; Invoke-Expression (Invoke-RestMethod 'https://mipi.example/v1/pair/install.ps1')",
    );
  });

  it("quotes the address and the code so the commands paste safely in bash and PowerShell", () => {
    const { linux, windows } = installCommands("https://mipi.example", "a'$(x)`y`");
    expect(linux).toContain("MIPI_CODE='a'\\''$(x)`y`' sh");
    expect(windows).toContain("$MipiCode = 'a''$(x)`y`'; ");
  });

  it("walks a PC's folders in its own spelling", () => {
    expect(childPath("/", "srv")).toBe("/srv");
    expect(childPath("/home/me", "src")).toBe("/home/me/src");
    expect(childPath("C:\\", "Users")).toBe("C:\\Users");
    expect(childPath("C:\\Users", "me")).toBe("C:\\Users\\me");
    expect(parentPath("/home/me")).toBe("/home");
    expect(parentPath("/home")).toBe("/");
    expect(parentPath("/")).toBeUndefined();
    expect(parentPath("C:\\Users\\me")).toBe("C:\\Users");
    expect(parentPath("C:\\Users")).toBe("C:\\");
    expect(parentPath("C:\\")).toBeUndefined();
    expect(parentPath("nowhere")).toBeUndefined();
  });

  /** A server with one online PC, its folders and a folder tree; `roots` may change behind the page's back. */
  function pcServer(
    roots: string[],
    tree: Record<string, { name: string; link?: true }[]> = {},
    others: ComputersList["computers"] = [],
  ) {
    const computer = {
      id: "6e7a6359-0000-4000-8000-000000000000",
      name: "Farmland",
      roots,
      paired: true,
      online: true,
      connectedAt: "2026-12-15T12:00:00.000Z",
      lastAutoPongAt: "2026-12-15T12:05:00.000Z",
      fallbackPings: 2,
    };
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as any) : undefined;
      if (input === "/api/computers/folders") {
        const path = (body.path as string | undefined) ?? "/home/me";
        const folders = tree[path];
        return folders === undefined
          ? Response.json({ error: "The computer refused it: ENOENT" }, { status: 404 })
          : Response.json({ path, folders, truncated: false });
      }
      if (input === "/api/computers/roots") {
        if ((body.roots as string[]).includes("/home/me"))
          return Response.json({ error: "That is a home folder" }, { status: 400 });
        // The server keeps each folder once.
        computer.roots = [...new Set(body.roots as string[])];
        return Response.json(computer);
      }
      return Response.json({ enabled: true, computers: [computer, ...others] });
    });
    return computer;
  }
  const settle = async () => {
    for (let i = 0; i < 8; i++) await act(async () => await new Promise((r) => setTimeout(r, 0)));
  };
  const press = async (label: string) => {
    const button = [...document.querySelectorAll("button")].find(
      (one) => (one.getAttribute("aria-label") ?? one.textContent?.trim()) === label,
    );
    if (button === undefined) throw new Error(`No button ${label}`);
    await act(async () => click(button));
    await settle();
  };

  it("picks a folder from the PC, one level at a time, and never opens a link", async () => {
    const computer = pcServer([], {
      "/home/me": [{ name: "src" }, { name: "work", link: true }],
      "/home/me/src": [{ name: "app" }],
      "/home/me/src/app": [],
    });
    await show();
    expect(document.body.textContent).toContain("No folders yet");
    expect(document.body.textContent).toContain("2 pings woke MiPi");
    await press("Choose a folder…");
    const picker = () => document.querySelector('[aria-label="Choose a folder on Farmland"]');
    expect(picker()?.textContent).toContain("/home/me");
    // A refusal (the home folder) shows, and the picker stays open.
    await press("Use this folder");
    // In the picker, not at the top of the page, which may be off screen.
    expect(picker()?.querySelector('[role="alert"]')?.textContent).toContain("home folder");
    expect(document.querySelectorAll('[role="alert"]')).toHaveLength(1);
    expect(
      [...picker()!.querySelectorAll("button")].some((one) => one.textContent?.includes("work")),
    ).toBe(false);
    await press("src");
    await press("app");
    expect(picker()?.textContent).toContain("No folders in here");
    await press("Open the folder above");
    expect(picker()?.textContent).toContain("/home/me/src");
    await press("app");
    await press("Use this folder");
    expect(computer.roots).toEqual(["/home/me/src/app"]);
    expect(picker()).toBeNull();
    expect(document.body.textContent).toContain("/home/me/src/app");
    // One that is allowed already can't be chosen again.
    await press("Choose a folder…");
    await press("src");
    await press("app");
    const again = [...picker()!.querySelectorAll("button")].find(
      (one) => one.textContent?.trim() === "Already allowed",
    );
    expect(again?.disabled).toBe(true);
  });

  it("adds a typed folder and removes one, keeping a folder approved in chat meanwhile", async () => {
    const computer = pcServer(["/srv/a"]);
    await show();
    const input = document.querySelector<HTMLInputElement>(".computers-typed-path")!;
    // An example, never mistaken for a saved folder.
    expect(input.placeholder).toBe("Example: /home/me/project or C:\\Users\\me\\project");
    computer.roots = ["/srv/a", "/srv/from-chat"];
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setValue.call(input, "  /srv/b  ");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const submit = [...document.querySelectorAll("button")].find(
      (one) => one.textContent?.trim() === "Add folder",
    )!;
    await act(async () => submit.form!.requestSubmit(submit));
    await settle();
    expect(computer.roots).toEqual(["/srv/a", "/srv/from-chat", "/srv/b"]);
    expect(document.querySelector<HTMLInputElement>(".computers-typed-path")!.value).toBe("");
    await press("Remove the folder /srv/a");
    expect(computer.roots).toEqual(["/srv/from-chat", "/srv/b"]);
  });

  it("shows which chats may change files on a PC, and ends that on End now", async () => {
    const computer = {
      id: "6e7a6359-0000-4000-8000-000000000000",
      name: "Desk PC",
      roots: [],
      paired: true,
      online: true,
      access: [{ conversationId: 2, expiresAt: "2026-12-18T21:15:00.000Z" }],
    };
    const sent = api({ enabled: true, computers: [computer] });
    await show();
    expect(document.body.textContent).toContain("May change files and run commands");
    expect(document.body.textContent).toContain("Builder until");
    const end = document.querySelector('[aria-label="End access to Desk PC now"]');
    await act(async () => click(end as HTMLElement));
    await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
    expect(sent.at(-1)).toMatchObject({
      url: "/api/computers/end-access",
      body: { computer: computer.id },
    });
    expect(document.body.textContent).not.toContain("May change files and run commands");
  });

  it("shows each PC's id, and warns when two share a name", async () => {
    pcServer([], {}, [
      {
        id: "7f7a6359-0000-4000-8000-000000000000",
        name: "farmland",
        roots: [],
        paired: false,
        online: false,
      },
    ]);
    await show();
    const text = document.body.textContent ?? "";
    expect(text).toContain("More than one computer is called farmland");
    expect(text).toContain("Farmland (6e7a6359)");
    expect(text).toContain("farmland (7f7a6359)");
    await press("Remove farmland (7f7a6359)");
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain(
      "Remove farmland (7f7a6359)?",
    );
  });

  describe("Activity", () => {
    const DESK_ID = "6e7a6359-0000-4000-8000-000000000000";
    const GONE_ID = "7f7a6359-0000-4000-8000-000000000000";
    const desk = { id: DESK_ID, name: "Desk PC", roots: [], paired: true, online: true };
    const row = (id: number, fields: Partial<ActivityRow> = {}): ActivityRow => ({
      id,
      at: "2026-12-24T12:00:00.000Z",
      computer: DESK_ID,
      computerName: "Desk PC",
      conversationId: 2,
      kind: "tool",
      outcome: "ok",
      summary: `bash: call ${id}`,
      ...fields,
    });
    /** Answers `/audit` with `answer`, and keeps each query. */
    const server = (answer: (query: URLSearchParams) => unknown, enabled = true) => {
      const asked: string[] = [];
      vi.stubGlobal("fetch", async (input: string) => {
        const url = new URL(input, "https://mipi.example");
        if (url.pathname !== "/api/computers/audit") {
          return Response.json({ enabled, computers: [desk] });
        }
        asked.push(url.search);
        const body = answer(url.searchParams);
        return body === undefined
          ? Response.json({ error: "Maintenance in progress" }, { status: 503 })
          : Response.json(body);
      });
      return asked;
    };
    const page = () => document.querySelector(".settings-page.is-top")!;
    const shown = () => [...page().querySelectorAll(".computers-activity-row")];
    const text = (at: number, selector: string) =>
      shown()[at]!.querySelector(selector)?.textContent ?? "";

    it("shows every PC's, with who, where and how it ended, while Computers is off too", async () => {
      const asked = server(
        () => ({
          rows: [
            row(9, { outcome: "refused", summary: "read: .env" }),
            row(8, { outcome: "aborted", conversationId: 77 }),
            row(7, {
              kind: "remove",
              computer: GONE_ID,
              computerName: "desk pc",
              conversationId: null,
            }),
            row(6, { kind: "switch", computer: null, computerName: null, conversationId: null }),
            row(5, { kind: "newer", outcome: "odd" }),
          ],
          hasMore: false,
        }),
        false,
      );
      await show();
      await press("Activity on all computers");
      expect(asked).toEqual(["?limit=25"]);
      expect(page().querySelector("h2")?.textContent).toBe("Activity");
      expect(shown()).toHaveLength(5);
      expect(text(0, ".ui-row-title")).toBe("Tool call");
      expect(text(0, ".vault-badge")).toBe("refused");
      expect(text(0, ".computers-activity-summary")).toBe("read: .env");
      // A removed PC had the same name: both show their ids.
      expect(text(0, ".computers-activity-where")).toMatch(
        /^Desk PC \(6e7a6359\) · Builder · .*2026/,
      );
      expect(text(1, ".vault-badge")).toBe("not finished");
      expect(text(1, ".computers-activity-where")).toContain("Chat 77");
      expect(text(2, ".computers-activity-where")).toMatch(/^desk pc \(7f7a6359\) · [^·]*$/);
      expect(text(3, ".ui-row-title")).toBe("Computers switch");
      expect(text(3, ".computers-activity-where")).not.toContain("·");
      expect(text(4, ".ui-row-title") + text(4, ".vault-badge")).toBe("newerodd");
      expect(page().textContent).toContain("a password typed into one can be read here");
      expect(page().textContent).not.toContain("Load older");
    });

    it("shows one PC's, and loads older rows until the server has no more", async () => {
      const asked = server((query) =>
        query.get("before") === null
          ? // Fewer than a page, and still more: only the server knows.
            { rows: [row(9), row(8)], hasMore: true }
          : { rows: [row(3)], hasMore: false },
      );
      await show();
      await press("Activity on Desk PC");
      expect(page().querySelector("h2")?.textContent).toBe("Activity on Desk PC");
      expect(shown()).toHaveLength(2);
      await press("Load older");
      expect(asked).toEqual([
        `?limit=25&computer=${DESK_ID}`,
        `?limit=25&computer=${DESK_ID}&before=8`,
      ]);
      expect(shown().map((one) => one.querySelector(".ui-mono")?.textContent)).toEqual([
        "bash: call 9",
        "bash: call 8",
        "bash: call 3",
      ]);
      expect(page().textContent).not.toContain("Load older");
    });

    it("says why it couldn't load, keeps what it has, and tries again", async () => {
      let down = true;
      server((query) =>
        down
          ? undefined
          : query.get("before") === null
            ? { rows: [row(9)], hasMore: true }
            : { rows: [], hasMore: false },
      );
      await show();
      await press("Activity on all computers");
      expect(page().querySelector('[role="alert"]')?.textContent).toBe("Maintenance in progress");
      down = false;
      await press("Try again");
      expect(page().querySelector('[role="alert"]')).toBeNull();
      expect(shown()).toHaveLength(1);
      down = true;
      await press("Load older");
      expect(page().querySelector('[role="alert"]')?.textContent).toBe("Maintenance in progress");
      expect(shown()).toHaveLength(1);
      down = false;
      await press("Load older");
      expect(page().querySelector('[role="alert"]')).toBeNull();
      expect(page().textContent).not.toContain("Load older");
    });

    it("says so when nothing has happened, and drops an answer that comes after it closed", async () => {
      server(() => ({ rows: [], hasMore: false }));
      await show();
      await press("Activity on all computers");
      expect(page().textContent).toContain("Nothing has happened yet.");
      const signals: AbortSignal[] = [];
      vi.stubGlobal("fetch", (_input: string, init: RequestInit) => {
        signals.push(init.signal!);
        return new Promise(() => {});
      });
      mount(<ComputersActivity computer={undefined} computers={[]} chatName={String} />).unmount();
      expect(signals.map(({ aborted }) => aborted)).toEqual([true]);
    });
  });

  it("warns with waiting tone when Check reports a pi-env version mismatch", async () => {
    const computer = {
      id: "6e7a6359-0000-4000-8000-000000000000",
      name: "Desk PC",
      roots: [],
      paired: true,
      online: true,
    };
    vi.stubGlobal("fetch", async (input: string) => {
      if (input === "/api/computers/check") {
        return Response.json({
          hello: { version: "1.9.1", expectedVersion: "1.10.0" },
          exec: { exitCode: 0, output: "mipi-check\n" },
          milliseconds: 42,
        });
      }
      return Response.json({ enabled: true, computers: [computer] });
    });
    await show();
    await press("Check");
    const detail = document.querySelector(".ui-row-detail--waiting");
    expect(detail?.closest(".ui-row")?.querySelector(".ui-row-title")?.textContent).toBe("Status");
    expect(detail?.textContent).toContain("pi-env 1.9.1 differs from expected 1.10.0");
    expect(detail?.textContent).toContain("re-run the install command");
  });
});
