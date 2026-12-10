import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { BotSecretInfo, ConversationSummary } from "../src/protocol.ts";
import { loginDetail, makeLaneKey, secretDetail } from "../src/client/VaultItems.tsx";
import {
  DEFAULT_INJECT,
  secretCategory,
  secretHasAdvanced,
  VaultSecretForm,
} from "../src/client/VaultSecretForm.tsx";
import { loginHasAdvanced, VaultLoginForm } from "../src/client/VaultLoginForm.tsx";
import { VaultChoicePicker } from "../src/client/VaultChoicePicker.tsx";
import { accessFromForm } from "../src/client/VaultAccessFields.tsx";
import { vaultLists } from "../src/client/SettingsVaultSection.tsx";
import {
  accessChoices,
  accessLabel,
  defaultBots,
  hostsText,
  minValueLength,
  missingSourceValue,
  offeredProviders,
  siteHost,
  valueEntry,
  warnsShortPassword,
} from "../src/client/vault-forms.ts";
import {
  defaultLoginPage,
  movedLoginAddresses,
  siteLoginAddresses,
} from "../src/client/vault-presets.ts";
import { VaultProviderConnect } from "../src/client/VaultProviderConnect.tsx";
import { SettingsPanel } from "../src/client/SettingsPanel.tsx";
import { derivePassphraseKey } from "../src/client/passphrase-kdf.ts";

const conversations: readonly ConversationSummary[] = [
  { id: 1, kind: "main", name: "MiPi" },
  { id: 2, kind: "bot", name: "Planner" },
  { id: 3, kind: "bot", name: "Reader", archivedAt: 20 },
  { id: 4, kind: "cobot", name: "Side chat" },
];
const names = {
  conversations,
  label: (conversation: ConversationSummary) => conversation.name ?? "",
};
const form = {
  ...names,
  providers: [{ id: "mipi", label: "MiPi", secrets: true, logins: false }],
  create: async () => {},
  update: async () => {},
  close: () => {},
};
const secret: BotSecretInfo = {
  id: "sec_1234567890abcdef12345678",
  name: "Deploy key",
  category: "token",
  provider: "mipi",
  createdAt: 1,
  updatedAt: 2,
  policy: {
    botAccess: "approve",
    bots: [3],
    hosts: ["api.example.com"],
    port: 8080,
    methods: ["GET", "POST"],
    paths: ["/projects"],
    inject: { header: "Authorization", template: "Bearer {}" },
    expiresAt: 60_000,
  },
};

describe("Logins and Secrets (MIPI-116)", () => {
  const login: BotSecretInfo = {
    ...secret,
    name: "Forum",
    category: "site-login",
    policy: {
      botAccess: "first-use",
      bots: [1],
      hosts: ["forum.example.com"],
      methods: ["GET"],
      inject: { header: "Cookie", template: "[site login session]" },
      login: {
        username: "jerome",
        page: "https://forum.example.com/login",
        action: "https://forum.example.com/login",
        usernameField: "username",
        passwordField: "password",
      },
    },
  };

  it("adds a login with just a site, a username and a password, with the sign-in form on a page of its own", () => {
    const html = renderToStaticMarkup(<VaultLoginForm {...form} locked={false} />);
    expect(html).toContain('aria-label="Add login"');
    expect(html).toContain('<h2 class="ui-page-title">New login</h2>');
    expect(html).toContain('name="site"');
    expect(html).toContain('name="username"');
    const value = html.match(/<input(?=[^>]*name="value")[^>]*>/)?.[0]?.toLowerCase();
    expect(value).toContain('type="password"');
    expect(value).toContain('minlength="1"');
    // How the site signs in waits on its own page, hidden until opened.
    expect(html).toContain(">How the site signs in</span>");
    expect(html).toMatch(/<div class="settings-page" hidden="" inert="">.*Login page/);
    // Nothing to save until something is typed.
    expect(html).toMatch(/ui-pill--has-icon" form="[^"]+" disabled=""><svg[^]*?>Add<\/span>/);
    // No type to pick, no provider list while MiPi's own is the only one.
    expect(html).not.toContain("Type");
    expect(html).not.toContain("Comes from");
    // MiPi only, asked on first use.
    expect(html).toContain('class="choice-value">On first use</span>');
    expect(html).toMatch(/>Bots<\/span><span class="ui-value">MiPi</);
    expect(html.match(/<input[^>]*name="bots"[^>]*checked[^>]*>/g)).toEqual([
      expect.stringContaining('value="1"'),
    ]);
    expect(html).not.toContain('name="header"');
  });

  it("adds a secret with a name, a description and a value, sent as a bearer token to any site, asked first", () => {
    const html = renderToStaticMarkup(<VaultSecretForm {...form} locked={false} />);
    expect(html).toContain('aria-label="Add secret"');
    expect(html).toContain('<h2 class="ui-page-title">New secret</h2>');
    expect(html).toContain('name="name"');
    expect(html).toContain('name="hint"');
    const value = html.match(/<input(?=[^>]*name="value")[^>]*>/)?.[0]?.toLowerCase();
    expect(value).toContain('type="password"');
    expect(value).toContain('minlength="8"');
    // Sent as a bearer token: the header's own fields wait for Custom header.
    expect(html).toContain('class="choice-value">Bearer token</span>');
    expect(html).not.toContain('name="header"');
    expect(html).toContain("Any site: MiPi asks before the first use on each");
    // With no sites listed, reads can't go unasked.
    expect(html).not.toContain('value="auto"');
    expect(DEFAULT_INJECT).toEqual({ header: "Authorization", template: "Bearer {}" });
    expect(secretCategory(undefined, DEFAULT_INJECT)).toBe("token");
    expect(secretCategory(undefined, { header: "X-Api-Key", template: "{}" })).toBe("api-key");
    expect(secretCategory(secret, { header: "X-Api-Key", template: "{}" })).toBe("token");
  });

  it("allows metadata edits without a username for a login from an uninstalled source", () => {
    const { username: _username, ...siteLogin } = login.policy.login!;
    const item = {
      ...login,
      provider: "removed-source",
      policy: { ...login.policy, login: siteLogin },
    };
    const html = renderToStaticMarkup(<VaultLoginForm {...form} item={item} locked={false} />);
    const username = html.match(/<input[^>]*name="username"[^>]*>/)?.[0];
    expect(username).toContain('value=""');
    expect(username).not.toContain('required=""');
    expect(html).toContain("Account label");
  });

  it("edits a login or a secret without ever offering the other kind", () => {
    const editLogin = renderToStaticMarkup(
      <VaultLoginForm {...form} item={login} locked={false} remove={async () => {}} />,
    );
    expect(editLogin).toMatch(
      /<span class="ui-key">Password<\/span><span class="ui-masked ui-masked--dots">[^<]*<\/span><button type="button" class="ui-link">Replace</,
    );
    expect(editLogin).toContain(">Delete login</span>");
    expect(editLogin).toContain(">Audit</span>");
    expect(editLogin).toContain('value="jerome"');
    expect(editLogin).toContain('value="forum.example.com"');
    expect(editLogin).not.toContain('name="value"');
    expect(editLogin).not.toContain('name="header"');
    expect(editLogin).not.toContain("Site login");
    const editSecret = renderToStaticMarkup(
      <VaultSecretForm {...form} item={secret} locked={false} remove={async () => {}} />,
    );
    expect(editSecret).toMatch(/<span class="ui-key">Value<\/span>.*?>Replace</);
    expect(editSecret).not.toContain('name="username"');
    expect(editSecret).not.toContain("Site login");
    expect(editSecret).toContain("MiPi sends it in the Authorization header. No bot ever sees it.");
    expect(editSecret).toContain(">Delete secret</span>");
    expect(secretHasAdvanced(secret)).toBe(true);
    expect(loginHasAdvanced(login)).toBe(false);
  });

  it("shows a browser login's account label and metadata without offering form settings", () => {
    const item: BotSecretInfo = {
      ...login,
      policy: { ...login.policy, login: { mode: "browser", username: "work account" } },
    };
    const html = renderToStaticMarkup(
      <VaultLoginForm {...form} item={item} locked={false} remove={async () => {}} />,
    );
    expect(html).toContain("This login uses a browser.");
    expect(html).toContain('value="work account"');
    expect(html).toContain('name="name"');
    expect(html).not.toContain("How the site signs in");
    expect(html).not.toContain(">Replace</");
    expect(html).toContain(">Delete login</span>");
  });

  it("leaves the site out of a login's subtitle when its name already says it, whatever the case", () => {
    expect(loginDetail({ ...login, name: "Forum.Example.com" })).toBe("jerome");
    expect(loginDetail({ ...login, name: "Forum" })).toBe("jerome · forum.example.com");
    // A secret's row names who may use it and where it goes.
    expect(secretDetail(secret, names)).toBe("Reader (archived) · api.example.com:8080");
    expect(secretDetail({ ...secret, provider: "bitwarden" }, names, "Bitwarden")).toBe(
      "Reader (archived) · from Bitwarden",
    );
  });

  it("lists the sites approved under Ask on first use, each one able to be forgotten", () => {
    const approved = {
      ...login,
      policy: { ...login.policy, approvedHosts: ["forum.example.com"] },
    };
    const html = renderToStaticMarkup(<VaultLoginForm {...form} item={approved} locked={false} />);
    expect(html).toContain("Approved sites");
    expect(html).toContain(
      '<input type="checkbox" class="ui-check-input" name="approvedHosts" checked="" value="forum.example.com"/>',
    );
    const data = (entries: [string, string][]) => {
      const form = new FormData();
      for (const [key, value] of entries) form.append(key, value);
      return form;
    };
    // Shown and kept ticked: sent back. Unticked: dropped. Another mode: none. Never shown: left out.
    expect(
      accessFromForm(
        data([
          ["bots", "1"],
          ["approvedHosts", "forum.example.com"],
        ]),
        "first-use",
        approved.policy,
      ),
    ).toEqual({ botAccess: "first-use", bots: [1], approvedHosts: ["forum.example.com"] });
    expect(accessFromForm(data([["bots", "1"]]), "first-use", approved.policy)).toEqual({
      botAccess: "first-use",
      bots: [1],
      approvedHosts: [],
    });
    expect(accessFromForm(data([]), "approve", approved.policy)).toEqual({
      botAccess: "approve",
      bots: [],
      approvedHosts: [],
    });
    expect(accessFromForm(data([]), "first-use", login.policy)).toEqual({
      botAccess: "first-use",
      bots: [],
    });
  });

  it("offers a provider only once it's turned on, and a login provider only for logins", () => {
    const providers = [
      { id: "mipi", label: "MiPi", secrets: true, logins: false },
      { id: "secret-source", label: "Secrets", secrets: true, logins: false, enabled: true },
      {
        id: "bitwarden",
        label: "Bitwarden",
        secrets: false,
        logins: true,
        enabled: false,
        setup: { fields: [], connected: true, choices: true },
      },
    ] as const;
    expect(offeredProviders(providers, "secret").map(({ id }) => id)).toEqual([
      "mipi",
      "secret-source",
    ]);
    expect(offeredProviders(providers, "login").map(({ id }) => id)).toEqual([
      "mipi",
      "secret-source",
    ]);
    const on = providers.map((provider) =>
      provider.id === "bitwarden" ? { ...provider, enabled: true } : provider,
    );
    expect(offeredProviders(on, "login").map(({ id }) => id)).toEqual([
      "mipi",
      "secret-source",
      "bitwarden",
    ]);
    expect(offeredProviders(on, "secret").map(({ id }) => id)).toEqual(["mipi", "secret-source"]);
    expect(valueEntry(on[2])).toBe("pick");
    expect(valueEntry({ ...on[2], setup: { ...on[2].setup, connected: false } })).toBe(
      "connect-first",
    );
    expect(valueEntry(on[1])).toBe("typed");
    // A source that is off is never asked for its list: a new value is typed (MIPI-116).
    expect(valueEntry(providers[2])).toBe("typed");
    const html = renderToStaticMarkup(<VaultLoginForm {...form} providers={on} locked={false} />);
    expect(html).toContain("Comes from");
    expect(html).toContain('class="choice-value">Typed here</span>');
  });

  it("offers one Bitwarden source in both forms, and picks a secret by name (MIPI-125)", () => {
    const bitwarden = (enabled: boolean, connected: boolean) => [
      ...form.providers,
      {
        id: "bitwarden",
        label: "Bitwarden",
        secrets: true,
        logins: true,
        enabled,
        setup: { fields: [], connected, choices: true },
      },
    ];
    for (const kind of ["login", "secret"] as const) {
      expect(offeredProviders(bitwarden(false, true), kind).map(({ id }) => id)).toEqual(["mipi"]);
      expect(offeredProviders(bitwarden(true, true), kind).map(({ id }) => id)).toEqual([
        "mipi",
        "bitwarden",
      ]);
    }
    const render = (enabled: boolean, connected: boolean) =>
      renderToStaticMarkup(
        <VaultSecretForm {...form} providers={bitwarden(enabled, connected)} locked={false} />,
      );
    // Which sources it offers is read from the open menu in choice-lists.dom.test.tsx.
    expect(render(true, true)).toContain('aria-label="Comes from, Typed here"');
    expect(render(false, true)).not.toContain("Bitwarden");
    const picker = renderToStaticMarkup(
      <VaultChoicePicker
        provider={{ id: "bitwarden", label: "Bitwarden" }}
        kind="secret"
        picked={() => {}}
      />,
    );
    expect(picker).toContain("Secret in Bitwarden");
    expect(picker).toContain("Choose a secret");
    expect(picker).toMatch(/<input[^>]*type="hidden"[^>]*name="value"/);
  });

  it("says what a value from another source still needs, by how it is entered", () => {
    expect(missingSourceValue("pick", "secret", "Bitwarden")).toBe("Choose the secret.");
    expect(missingSourceValue("connect-first", "secret", "Bitwarden")).toBe(
      "Connect Bitwarden below first, then choose the secret.",
    );
    expect(missingSourceValue("connect-first", "login", "Bitwarden")).toBe(
      "Connect Bitwarden below first, then choose the login.",
    );
    expect(missingSourceValue("typed", "login", "Bitwarden")).toBe("Enter the reference.");
  });

  it("takes a short password for a login and warns about it, and holds a secret to 8 characters", () => {
    expect(minValueLength(true, true)).toBe(1);
    expect(minValueLength(true, false)).toBe(8);
    expect(minValueLength(false, false)).toBe(1);
    expect(warnsShortPassword(true, 4)).toBe(true);
    expect(warnsShortPassword(true, 0)).toBe(false);
    expect(warnsShortPassword(true, 8)).toBe(false);
    expect(warnsShortPassword(false, 4)).toBe(false);
  });

  it("reads a site as typed, a host or an address, and shows where a secret may go", () => {
    expect(siteHost(" Forum.Example.com ")).toBe("forum.example.com");
    expect(siteHost("https://forum.example.com/login")).toBe("forum.example.com");
    expect(siteHost("")).toBe("");
    expect(hostsText({ ...secret.policy, hosts: [] })).toBe("Any site, asked first on each");
    expect(hostsText(secret.policy)).toBe("api.example.com:8080");
    expect(accessChoices(true)).not.toContain("auto");
    expect(accessChoices(false)).toEqual(["first-use", "approve", "auto", "none"]);
    expect(accessLabel["first-use"]).toBe("Ask on first use");
    expect(defaultBots(conversations)).toEqual([1]);
    expect(defaultLoginPage("forum.example.com", "8443")).toBe(
      "https://forum.example.com:8443/login",
    );
    expect(
      siteLoginAddresses({
        page: "",
        action: "https://forum.example.com/api/login",
        csrf: false,
        host: "forum.example.com",
        port: "",
      }),
    ).toEqual({ action: "https://forum.example.com/api/login" });
  });

  it("moves login addresses still at the old site's default with a new site or port (MIPI-116 review)", () => {
    const old = "https://old.example.com/login";
    const from = { host: "old.example.com", port: "" };
    expect(
      movedLoginAddresses({ page: old, action: old, from, host: "new.example.com", port: "" }),
    ).toEqual({ page: "", action: "" });
    expect(
      siteLoginAddresses({ page: "", action: "", csrf: false, host: "new.example.com", port: "" }),
    ).toEqual({ page: "https://new.example.com/login", action: "https://new.example.com/login" });
    // A new port moves them too; addresses set by hand, and an unchanged site, are kept.
    expect(
      movedLoginAddresses({ page: old, action: old, from, host: "old.example.com", port: "8443" }),
    ).toEqual({ page: "", action: "" });
    const custom = "https://old.example.com/session/new";
    expect(
      movedLoginAddresses({ page: custom, action: old, from, host: "new.example.com", port: "" }),
    ).toEqual({ page: custom, action: "" });
    expect(
      movedLoginAddresses({ page: old, action: old, from, host: "old.example.com", port: "" }),
    ).toEqual({ page: old, action: old });
    expect(
      movedLoginAddresses({ page: old, action: old, from: undefined, host: "x.example", port: "" }),
    ).toEqual({ page: old, action: old });
  });

  it("splits the items into two lists by kind, each sorted by name", () => {
    const lists = vaultLists([secret, login, { ...secret, id: "sec_2", name: "Alpha" }]);
    expect(lists.logins.map(({ name }) => name)).toEqual(["Forum"]);
    expect(lists.secrets.map(({ name }) => name)).toEqual(["Alpha", "Deploy key"]);
  });

  it("keeps archived grants editable while locked and leaves the value field absent", () => {
    const html = renderToStaticMarkup(<VaultSecretForm {...form} item={secret} locked />);
    expect(html).toContain("Reader (archived)");
    expect(html).not.toContain('name="value"');
    expect(html).toMatch(/class="ui-link" disabled="">Replace</);
  });

  it("makes a fresh 32-byte base64 lane key without fetching", () => {
    const fetch = vi.spyOn(globalThis, "fetch");
    const first = makeLaneKey();
    const second = makeLaneKey();
    expect(atob(first)).toHaveLength(32);
    expect(first).not.toBe(second);
    expect(fetch).not.toHaveBeenCalled();
    fetch.mockRestore();
  });
});

it("requires a username for a login saved directly in MiPi", () => {
  const html = renderToStaticMarkup(<VaultLoginForm {...form} locked={false} />);
  const username = html.match(/<input[^>]*name="username"[^>]*>/)?.[0];
  expect(username).toContain('required=""');
});

describe("connecting a vault provider (MIPI-112)", () => {
  const provider = (connected: boolean) => ({
    id: "bitwarden",
    label: "Bitwarden",
    secrets: false,
    logins: true,
    enabled: true,
    setup: {
      connected,
      choices: true,
      help: ["Use a separate account for MiPi."],
      fields: [
        { name: "email", label: "Account email", secret: false, local: false },
        { name: "password", label: "Master password", secret: true, local: true },
      ],
    },
  });

  it("offers Connect until connected, then Reconnect and Disconnect, and nothing while locked", () => {
    const off = renderToStaticMarkup(
      <VaultProviderConnect provider={provider(false)} locked={false} changed={() => {}} />,
    );
    expect(off).toContain("Not connected");
    expect(off).toContain(">Connect</span></button>");
    expect(off).toContain('aria-label="Master password (stays in this browser)"');
    expect(off).not.toContain("Disconnect");
    const on = renderToStaticMarkup(
      <VaultProviderConnect provider={provider(true)} locked={false} changed={() => {}} />,
    );
    expect(on).toContain("Connected. Its credential is kept encrypted");
    expect(on).toContain(">Reconnect<");
    expect(on).toContain(">Disconnect<");
    const locked = renderToStaticMarkup(
      <VaultProviderConnect provider={provider(false)} locked changed={() => {}} />,
    );
    expect(locked).toMatch(/disabled=""><svg[^]*?<span class="ui-pill-text">Connect</);
  });

  it("derives the key in the browser with PBKDF2 and with Argon2id", async () => {
    const salt = btoa("somesalt");
    const pbkdf2 = await derivePassphraseKey("password", {
      kind: "pbkdf2-sha256",
      salt,
      iterations: 5000,
    });
    const material = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode("password"),
      "PBKDF2",
      false,
      ["deriveBits"],
    );
    const expected = await crypto.subtle.deriveBits(
      {
        name: "PBKDF2",
        hash: "SHA-256",
        salt: new TextEncoder().encode("somesalt"),
        iterations: 5000,
      },
      material,
      256,
    );
    expect([...pbkdf2]).toEqual([...new Uint8Array(expected)]);
    // The reference implementation's Argon2id vector (password, somesalt, t=2, m=64 MiB, p=1).
    const progress: number[] = [];
    const argon = await derivePassphraseKey(
      "password",
      { kind: "argon2id", salt, iterations: 2, memoryKiB: 65536, parallelism: 1 },
      (value) => progress.push(value),
    );
    expect([...argon].map((byte) => byte.toString(16).padStart(2, "0")).join("")).toBe(
      "09316115d5cf24ed5a15a31a3ba326e5cf32edc24702987c02b6566f61913cf7",
    );
    expect(progress.length).toBeGreaterThan(0);
    await expect(
      derivePassphraseKey("password", { kind: "pbkdf2-sha256", salt: "%%%", iterations: 5000 }),
    ).rejects.toThrow(/malformed salt/);
  }, 30_000);
});

describe("Settings → Vault (MIPI-114, MIPI-116)", () => {
  it("shows the Vault section only for an agent with a vault, loading its lists", () => {
    const props = {
      conversations: [],
      disabled: false,
      onOpen: () => {},
      onRestore: () => {},
      onClose: () => {},
      initialSection: "vault" as const,
    };
    const html = renderToStaticMarkup(<SettingsPanel {...props} vault />);
    expect(html).toContain('id="vault-settings-heading"');
    expect(html).toContain("The logins and secrets MiPi may use for you.");
    expect(html).toContain("Loading Vault");
    const without = renderToStaticMarkup(<SettingsPanel {...props} />);
    expect(without).not.toContain("vault-settings-heading");
    expect(without).toContain("Archived");
  });
});
