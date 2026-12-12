/**
 * Settings → Plugs over OAuth in a live DOM (MIPI-139, slice 2): the sign-in's return opens on its plug with MiPi's
 * own notice, Connect sends the browser to the service (a client secret only with Connect, never with Save), and
 * Disconnect signs the plug out.
 */
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { plugsLinkFromLocation, withoutPlugsLink } from "../src/client/ChatSession.tsx";
import {
  browser,
  oauthNoticeOf,
  SettingsPlugsSection,
} from "../src/client/SettingsPlugsSection.tsx";
import { vaultLists } from "../src/client/SettingsVaultSection.tsx";
import type { BotSecretInfo } from "../src/lib/vault.ts";
import { type SettingsNav, SettingsNavContext } from "../src/client/settings-nav.tsx";
import type { PlugsList, PlugView } from "../src/lib/plugs.ts";
import { ROOT_CONVERSATION_ID } from "../src/protocol.ts";
import { choiceTrigger, choicesOf, cleanup, click, mount, type } from "./helpers/dom.tsx";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const ID = "plg_0123456789abcdef";

const plug = (overrides: Partial<PlugView> = {}): PlugView => ({
  id: ID,
  name: "Cloudflare",
  url: "https://mcp.cloudflare.com/mcp",
  auth: { kind: "oauth" },
  bots: [ROOT_CONVERSATION_ID],
  permission: "ask",
  toolPermissions: {},
  createdAt: 0,
  updatedAt: 0,
  host: "mcp.cloudflare.com",
  toolCount: 0,
  toolCounts: { allowed: 0, ask: 0, block: 0 },
  oauth: { status: "needs-sign-in" },
  ...overrides,
});

/** `/api/plugs` as a fake: the list, and every request it was sent. */
function api(list: PlugsList) {
  const sent: { url: string; method: string; body: unknown }[] = [];
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    sent.push({
      url: input,
      method,
      body: typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined,
    });
    if (input === "/api/plugs" && method === "GET") return Response.json(list);
    if (input.endsWith("/oauth/start")) {
      return Response.json({ authorizeUrl: "https://dash.cloudflare.com/oauth2/auth?state=x" });
    }
    if (input.endsWith("/oauth/disconnect")) return Response.json(list.plugs[0]);
    return Response.json({ tools: [] });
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

async function show(props: Partial<Parameters<typeof SettingsPlugsSection>[0]> = {}) {
  mount(
    <SettingsNavContext value={nav}>
      <SettingsPlugsSection
        disabled={false}
        conversations={[{ id: ROOT_CONVERSATION_ID, kind: "main", name: "MiPi" } as never]}
        label={() => "MiPi"}
        {...props}
      />
    </SettingsNavContext>,
  );
  // The list's fetch, then the page it opens.
  for (let i = 0; i < 5; i++) await act(async () => await new Promise((r) => setTimeout(r, 0)));
}

const button = (text: string): HTMLButtonElement => {
  const found = [...document.querySelectorAll("button")].find(
    (one) => one.textContent?.trim() === text,
  );
  if (found === undefined) throw new Error(`No button ${text}`);
  return found;
};

describe("Settings → Plugs over OAuth", () => {
  it("opens on the plug a sign-in returned to, with MiPi's own words for how it went", async () => {
    api({ plugs: [plug()], secrets: [], directory: [] });
    await show({ initialPlug: ID, oauthNotice: { kind: "error", reason: "denied" } });
    expect(document.body.textContent).toContain("Signing in failed. The service said no");
    expect(document.body.textContent).toContain("Not signed in");
  });

  it("connects: the browser goes to the service, with a client secret sent only to start", async () => {
    const sent = api({
      plugs: [plug({ auth: { kind: "oauth", manualClientId: "my-client" } })],
      secrets: [],
      directory: [],
    });
    const go = vi.spyOn(browser, "go").mockImplementation(() => {});
    await show({ initialPlug: ID });
    expect(choicesOf(choiceTrigger("With"))).toContain("✓ OAuth 2.1 · You sign in to the service");
    const secret = document.querySelector<HTMLInputElement>('input[type="password"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
        secret,
        "client-secret-value",
      );
      secret.dispatchEvent(new Event("input", { bubbles: true }));
    });
    // Saving never sends the secret, nor a Vault link.
    click(button("Save"));
    await act(async () => await new Promise((r) => setTimeout(r, 0)));
    const saved = sent.find(({ method }) => method === "PATCH");
    expect(saved?.body).toMatchObject({ auth: { kind: "oauth", manualClientId: "my-client" } });
    expect(JSON.stringify(saved?.body)).not.toContain("client-secret-value");
    expect(JSON.stringify(saved?.body)).not.toContain("secretId");
    click(button("Connect"));
    await act(async () => await new Promise((r) => setTimeout(r, 0)));
    const start = sent.find(({ url }) => url.endsWith("/oauth/start"));
    expect(start).toMatchObject({ method: "POST", body: { clientSecret: "client-secret-value" } });
    expect(go).toHaveBeenCalledWith("https://dash.cloudflare.com/oauth2/auth?state=x");
  });

  it("asks for a save before Connect when the address or the client changed", async () => {
    api({
      plugs: [plug({ auth: { kind: "oauth", manualClientId: "my-client" } })],
      secrets: [],
      directory: [],
    });
    await show({ initialPlug: ID });
    expect(button("Connect").disabled).toBe(false);
    const address = document.querySelector<HTMLInputElement>('input[type="url"]')!;
    type(address, "https://mcp.cloudflare.com/other");
    expect(button("Connect").disabled).toBe(true);
    type(address, "https://mcp.cloudflare.com/mcp");
    expect(button("Connect").disabled).toBe(false);
    // Unticking "Use my own client" drops the saved client: saved first, then Connect.
    const own = [...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find(
      (box) => box.closest("label")?.textContent?.includes("Use my own client") === true,
    )!;
    click(own);
    expect(button("Connect").disabled).toBe(true);
  });

  it("shows a connected plug's state and disconnects it", async () => {
    const sent = api({
      plugs: [
        plug({
          auth: { kind: "oauth", secretId: "sec_000000000000000000000000" },
          oauth: { status: "connected", scopes: ["read"], dcr: true },
        }),
      ],
      secrets: [],
      directory: [],
    });
    await show({ initialPlug: ID, oauthNotice: { kind: "ok" } });
    expect(document.body.textContent).toContain("Signed in.");
    expect(document.body.textContent).toContain("Connected");
    expect(document.body.textContent).toContain("Scopes: read");
    click(button("Disconnect"));
    await act(async () => await new Promise((r) => setTimeout(r, 0)));
    expect(sent.some(({ url }) => url.endsWith("/oauth/disconnect"))).toBe(true);
  });

  it("tells the owner to sign in from the list", async () => {
    api({ plugs: [plug()], secrets: [], directory: [] });
    await show();
    expect(document.body.textContent).toContain("Sign in");
  });
  it("reads the return's link, keeps MiPi's own reasons only, and strips it from the address", () => {
    expect(
      plugsLinkFromLocation("?settings=plugs&plug=plg_0123456789abcdef&oauth=ok&conversation=3"),
    ).toEqual({ plug: "plg_0123456789abcdef", notice: { kind: "ok" } });
    expect(plugsLinkFromLocation("?settings=plugs&oauth=error&reason=<script>")).toEqual({
      notice: { kind: "error", reason: undefined },
    });
    expect(oauthNoticeOf(new URLSearchParams("oauth=error&reason=denied"))).toEqual({
      kind: "error",
      reason: "denied",
    });
    expect(plugsLinkFromLocation("?conversation=3")).toBeUndefined();
    expect(withoutPlugsLink("?settings=plugs&plug=plg_1&oauth=ok&reason=x&conversation=3")).toBe(
      "?conversation=3",
    );
    expect(withoutPlugsLink("?settings=plugs")).toBe("");
  });

  it("lists OAuth sign-ins apart from the secrets the owner edits", () => {
    const item = (id: string, policy: Partial<BotSecretInfo["policy"]>): BotSecretInfo => ({
      id,
      name: id,
      category: "token",
      provider: "mipi",
      createdAt: 0,
      updatedAt: 0,
      policy: {
        botAccess: "auto",
        bots: [1],
        hosts: ["a.example"],
        methods: ["POST"],
        inject: { header: "X-Key", template: "{}" },
        ...policy,
      },
    });
    const oauth = item("connected", {
      oauth: {
        resource: "https://a.example/mcp",
        authorizationEndpoint: "https://a.example/authorize",
        tokenEndpoint: "https://a.example/token",
        clientId: "c",
        hasClientSecret: false,
        tokenAuth: "none",
        dcr: true,
      },
    });
    expect(vaultLists([item("plain", {}), oauth])).toMatchObject({
      secrets: [{ id: "plain" }],
      connected: [{ id: "connected" }],
    });
  });
});
