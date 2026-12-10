/**
 * Settings → Plugs' quick add (MIPI-144) in a live DOM: a directory entry the extension sent fills in the Add plug form
 * (name, address, sign-in and the headers it needs), and says what the owner still does. With no directory (an older
 * extension, or none sent), the form has no quick add at all.
 */
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SettingsPlugsSection } from "../src/client/SettingsPlugsSection.tsx";
import { type SettingsNav, SettingsNavContext } from "../src/client/settings-nav.tsx";
import type { PlugDirectoryEntry, PlugsList } from "../src/lib/plugs.ts";
import { ROOT_CONVERSATION_ID } from "../src/protocol.ts";
import { choiceTrigger, choicesOf, cleanup, click, mount, pickChoice } from "./helpers/dom.tsx";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Entries as the extension sends them (`directory.ts`, checked in `plugs-chat.test.ts`). */
const DIRECTORY: readonly PlugDirectoryEntry[] = [
  {
    id: "github",
    name: "GitHub",
    aliases: ["gh"],
    url: "https://api.githubcopilot.com/mcp/",
    auth: "secret",
    secretHint: "Authorization: Bearer <GitHub personal access token>",
    description: "Repositories, issues and pull requests.",
    docsUrl: "https://docs.github.com/",
  },
  {
    id: "plane",
    name: "Plane",
    aliases: [],
    url: "https://mcp.plane.so/http/api-key/mcp",
    auth: "secret",
    secretHint: "Authorization: Bearer <Plane API token>",
    requiredHeaders: [
      { name: "X-Workspace-slug", placeholder: "your-workspace-slug", hint: "From its address" },
    ],
    description: "Work items in a Plane workspace.",
    docsUrl: "https://developers.plane.so/dev-tools/mcp-server",
  },
  {
    id: "exa",
    name: "Exa",
    aliases: [],
    url: "https://mcp.exa.ai/mcp",
    auth: "none",
    description: "Web search.",
    docsUrl: "https://docs.exa.ai/reference/exa-mcp",
  },
];

function api(list: PlugsList) {
  vi.stubGlobal("fetch", async () => Response.json(list));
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

async function openAdd() {
  mount(
    <SettingsNavContext value={nav}>
      <SettingsPlugsSection
        disabled={false}
        conversations={[{ id: ROOT_CONVERSATION_ID, kind: "main", name: "MiPi" } as never]}
        label={() => "MiPi"}
      />
    </SettingsNavContext>,
  );
  await settle();
  const add = [...document.querySelectorAll("button")].find(
    (one) => one.textContent?.trim() === "Add plug",
  );
  if (add === undefined) throw new Error("No Add plug");
  click(add);
  await settle();
}

const input = (label: string): HTMLInputElement | HTMLTextAreaElement => {
  const found = [...document.querySelectorAll("label")].find(
    (one) => one.textContent?.trim() === label,
  );
  const id = found?.getAttribute("for");
  const control = id === null || id === undefined ? null : document.getElementById(id);
  if (control === null) throw new Error(`No field ${label}`);
  return control as HTMLInputElement;
};

describe("Settings → Plugs quick add", () => {
  it("fills in the form from a directory entry, with the headers it needs and what to do next", async () => {
    api({ plugs: [], secrets: [], directory: DIRECTORY });
    await openAdd();
    const service = choiceTrigger("Service");
    const offered = choicesOf(service);
    expect(offered[0]).toMatch(/^✓ Other/);
    expect(offered.some((one) => one.startsWith("GitHub"))).toBe(true);

    pickChoice(service, "Plane");
    await settle();
    expect(input("Name").value).toBe("Plane");
    expect(input("Address").value).toBe("https://mcp.plane.so/http/api-key/mcp");
    expect(choicesOf(choiceTrigger("With"))).toContain(
      "✓ A Vault secret · An API key sent in its header",
    );
    expect(document.querySelector("textarea")?.value).toBe("X-Workspace-slug: ");
    expect(document.body.textContent).toContain("Authorization: Bearer <Plane API token>");
    expect(document.body.textContent).toContain("Fill in X-Workspace-slug under Other headers");
    expect(document.body.textContent).toContain("https://developers.plane.so/dev-tools/mcp-server");

    // Saved with the slug left blank: refused in the form, never sent.
    const save = [...document.querySelectorAll("button")].find(
      (one) => one.textContent?.trim() === "Save",
    )!;
    click(save);
    await settle();
    expect(document.body.textContent).toContain(
      'Fill in a value for "X-Workspace-slug", or remove that line',
    );

    pickChoice(choiceTrigger("Service"), "Exa");
    await settle();
    expect(input("Address").value).toBe("https://mcp.exa.ai/mcp");
    expect(choicesOf(choiceTrigger("With"))).toContain("✓ Nothing · A public service");
  });

  it("doesn't refuse Save over headers hidden by switching away from a Vault secret", async () => {
    for (const sign of ["Nothing", "OAuth 2.1"]) {
      const sent: string[] = [];
      vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
        if (init?.method === "POST" || init?.method === "PUT") {
          sent.push(String(init.body));
          return Response.json({ ok: true });
        }
        return Response.json({ plugs: [], secrets: [], directory: DIRECTORY });
      });
      await openAdd();
      pickChoice(choiceTrigger("Service"), "Plane");
      await settle();
      expect(document.querySelector("textarea")?.value).toBe("X-Workspace-slug: ");
      pickChoice(choiceTrigger("With"), sign);
      await settle();
      expect(document.querySelector("textarea")).toBeNull();
      click(
        [...document.querySelectorAll("button")].find((one) => one.textContent?.trim() === "Save")!,
      );
      await settle();
      expect(document.body.textContent).not.toContain("Fill in a value for");
      expect(sent).toHaveLength(1);
      expect(sent[0]).not.toContain("X-Workspace-slug");
      cleanup();
    }
  });

  it("has no quick add without a directory", async () => {
    api({ plugs: [], secrets: [], directory: [] });
    await openAdd();
    expect(() => choiceTrigger("Service")).toThrow();
    expect(input("Name").value).toBe("");
  });
});
