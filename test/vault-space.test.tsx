import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { BotSecretInfo, ConversationSummary } from "../src/protocol.ts";
import { makeLaneKey, VaultSpace } from "../src/client/VaultSpace.tsx";
import {
  crossesKind,
  minValueLength,
  savedTypeState,
  accessAfterType,
  offeredProviders,
  secretTypeOptions,
  valueEntry,
  loginLayout,
  savedAccountLabel,
  selectSecretType,
  VaultSecretForm,
  warnsShortPassword,
} from "../src/client/VaultSecretForm.tsx";
import {
  defaultLoginPage,
  siteLoginAddresses,
  hasAdvancedPolicy,
  inferSecretType,
  SECRET_PRESETS,
} from "../src/client/vault-presets.ts";
import {
  PassphraseForm,
  PersonalRecoveryKey,
  PersonalUnlockForm,
  PersonalVault,
} from "../src/client/PersonalVault.tsx";
import { UnlockedPersonalVault } from "../src/client/PersonalVaultItems.tsx";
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
  providers: [{ id: "mipi", label: "MiPi", kind: "secret" }],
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

describe("Personal Vault", () => {
  it("renders its loading state and a locked view with category counts and recovery", () => {
    expect(renderToStaticMarkup(<PersonalVault />)).toContain("Loading personal vault");
    const args = {
      counts: { login: 2, payment: 1, contact: 0, note: 4 },
      busy: false,
      unlock: () => {},
      toggle: () => {},
    };
    const locked = renderToStaticMarkup(<PersonalUnlockForm {...args} recovery={false} />);
    expect(locked).toContain("Personal vault locked");
    expect(locked).toContain("2 login · 1 payment · 0 contact · 4 note");
    expect(locked).toContain("Use recovery key");
    expect(locked).not.toContain("minLength");
    expect(locked).not.toContain("Search personal items");
    const recovery = renderToStaticMarkup(<PersonalUnlockForm {...args} recovery />);
    expect(recovery).toContain('type="password"');
    expect(recovery).toContain("Recover vault");
    expect(recovery).toContain("Use passphrase");
  });

  it("requires acknowledging the one-time recovery key before setup can finish", () => {
    const html = renderToStaticMarkup(
      <PersonalRecoveryKey value="MOCK-TEST-ONLY" busy={false} save={() => {}} />,
    );
    expect(html).toContain("shown once");
    expect(html).toContain("MOCK-TEST-ONLY");
    expect(html).toContain("I saved my recovery key");
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Finish setup/);
  });

  it("requires a longer new passphrase and disables cancel while saving", () => {
    const html = renderToStaticMarkup(
      <PassphraseForm
        title="Change passphrase"
        submit="Save passphrase"
        busy
        save={() => {}}
        cancel={() => {}}
      />,
    );
    expect(html.match(/minLength="12"/gi)).toHaveLength(2);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Cancel/);
  });

  it("shows decrypted search headers while keeping item fields out of the list", async () => {
    const passwordSentinel = "vault-test-only-password-sentinel";
    const vaultKey = await crypto.subtle.importKey("raw", new Uint8Array(32), "AES-GCM", false, [
      "encrypt",
    ]);
    const html = renderToStaticMarkup(
      <UnlockedPersonalVault
        vaultKey={vaultKey}
        keyVersion={1}
        unreadable={0}
        initialItems={[
          {
            row: {
              id: "sec_abcdefabcdefabcdefabcdef",
              category: "login",
              ciphertext: "",
              iv: "",
              keyVersion: 1,
              createdAt: 1,
              updatedAt: 1,
            },
            data: {
              name: "Work login",
              hint: "Work",
              fields: { password: passwordSentinel },
            },
          },
        ]}
        passphraseBusy={false}
        passphraseForm={() => null}
        countChanged={() => {}}
      />,
    );
    expect(html).toContain("Work login");
    expect(html).toContain("Search personal items");
    expect(html).toContain("Change passphrase");
    expect(html).not.toContain(passwordSentinel);
  });
});

describe("Vault space", () => {
  it("renders a dedicated loading view", () => {
    const html = renderToStaticMarkup(<VaultSpace {...names} />);
    expect(html).toContain('aria-label="Vault"');
    expect(html).toContain("Loading Vault");
  });

  it("shows the basic fields and keeps the full policy in collapsed Advanced", () => {
    const html = renderToStaticMarkup(<VaultSecretForm {...form} locked={false} />);
    const value = html.match(/<input(?=[^>]*name="value")[^>]*>/)?.[0]?.toLowerCase();
    expect(value).toContain('type="password"');
    expect(value).toContain('autocomplete="off"');
    expect(value).toContain('spellcheck="false"');
    expect(value).toContain('minlength="8"');
    expect(html).toContain(
      "Bot secrets are API keys and tokens attached to HTTPS request headers.",
    );
    expect(html).toContain('<details class="vault-advanced">');
    expect(html).toContain("GET only · Authorization: Bearer {}");
    expect(html).toContain('<option value="generic" selected="">Generic</option>');
    expect(html).toContain('<option value="bearer" selected="">Bearer token</option>');
    expect(html).not.toContain('name="category"');
    for (const field of [
      "botAccess",
      "hosts",
      "port",
      "methods",
      "paths",
      "header",
      "template",
      "expiresAt",
    ]) {
      expect(html).toContain(`name="${field}"`);
    }
    expect(html).toContain("MiPi");
    expect(html).toContain("Planner");
    expect(html).not.toContain("Reader");
    expect(html).not.toContain("Side chat");
    expect(html.match(/<input[^>]*name="bots"[^>]*>/g)).toHaveLength(2);
    // A new secret is for MiPi, asking each time (MIPI-115): only the main bot is ticked, Planner isn't.
    expect(html.match(/<input[^>]*name="bots"[^>]*checked=""[^>]*>/g)).toHaveLength(1);
    expect(html).toMatch(/<input[^>]*name="bots"[^>]*checked=""[^>]*value="1"/);
    expect(html).toMatch(/<option value="approve" selected="">Ask for approval<\/option>/);
  });

  it("recognizes presets, auth types, and advanced policy", () => {
    expect(SECRET_PRESETS).toMatchObject([
      { id: "generic" },
      { id: "github", type: "bearer", host: "api.github.com" },
      {
        id: "linear",
        type: "api-key",
        host: "api.linear.app",
        inject: { header: "Authorization", template: "{}" },
      },
      { id: "cloudflare", type: "bearer", host: "api.cloudflare.com" },
    ]);
    const { botAccess, bots, hosts } = secret.policy;
    const basic = {
      ...secret,
      policy: {
        botAccess,
        bots,
        hosts,
        methods: ["GET"] as const,
        inject: { header: "authorization", template: "Bearer {}" },
      },
    };
    expect(inferSecretType(basic)).toBe("bearer");
    expect(hasAdvancedPolicy(basic)).toBe(false);
    expect(hasAdvancedPolicy({ ...basic, hint: "hint" })).toBe(true);
    expect(hasAdvancedPolicy(secret)).toBe(true);
    const apiKey = {
      ...basic,
      policy: { ...basic.policy, inject: { header: "X-Service-Key", template: "{}" } },
    };
    expect(inferSecretType(apiKey)).toBe("api-key");
    expect(hasAdvancedPolicy(apiKey)).toBe(false);
    expect(
      inferSecretType({
        ...basic,
        policy: { ...basic.policy, inject: { header: "invalid header", template: "{}" } },
      }),
    ).toBe("custom");
  });

  it("shows a site login as a short card: site, username and password, with the form in Advanced", () => {
    const login: BotSecretInfo = {
      ...secret,
      name: "Forum",
      category: "site-login",
      policy: {
        botAccess: "auto",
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
    expect(inferSecretType(login)).toBe("site-login");
    expect(defaultLoginPage("forum.example.com")).toBe("https://forum.example.com/login");
    expect(defaultLoginPage("forum.example.com", "8443")).toBe(
      "https://forum.example.com:8443/login",
    );
    expect(defaultLoginPage("forum.example.com", 443)).toBe("https://forum.example.com/login");
    const host = "forum.example.com";
    const addresses = (page: string, action: string, csrf = false) =>
      siteLoginAddresses({ page, action, csrf, host, port: "" });
    // Nothing given: the default page, POSTed to itself.
    expect(addresses("", "")).toEqual({
      page: "https://forum.example.com/login",
      action: "https://forum.example.com/login",
    });
    // A form address and no page: POSTed directly, no page loaded first (and an edit keeps it that way).
    expect(addresses("", "https://forum.example.com/api/login")).toEqual({
      action: "https://forum.example.com/api/login",
    });
    // A CSRF token has to be read from a page, so the default one comes back.
    expect(addresses("", "https://forum.example.com/api/login", true)).toEqual({
      page: "https://forum.example.com/login",
      action: "https://forum.example.com/api/login",
    });
    expect(addresses(" https://forum.example.com/signin ", "")).toEqual({
      page: "https://forum.example.com/signin",
      action: "https://forum.example.com/signin",
    });
    expect(hasAdvancedPolicy(login)).toBe(false);
    expect(
      hasAdvancedPolicy({
        ...login,
        policy: { ...login.policy, login: { ...login.policy.login!, sessionCookie: "sid" } },
      }),
    ).toBe(true);

    const html = renderToStaticMarkup(<VaultSecretForm {...form} item={login} locked={false} />);
    expect(html).toContain('<details class="vault-advanced">');
    expect(html).toContain("GET only · Login https://forum.example.com/login");
    expect(html).toContain("Username");
    expect(html).toContain('value="jerome"');
    expect(html).toContain("Site <span");
    expect(html).not.toContain('name="header"');
    expect(html).not.toContain('name="template"');
    // In an open vault every type is offered: picking a header type takes a new value (MIPI-114).
    expect(html).toContain('<option value="site-login" selected="">Site login</option>');
    expect(html).toContain('value="bearer"');
    const header = renderToStaticMarkup(<VaultSecretForm {...form} item={secret} locked={false} />);
    expect(header).toContain('value="site-login"');
  });

  it("makes the username an optional label for a login provider's site login, and offers it only there (MIPI-112)", () => {
    const providers = [
      { id: "mipi", label: "MiPi", kind: "secret" },
      { id: "bitwarden-login", label: "Bitwarden logins", kind: "login" },
    ] as const;
    const fromBitwarden: BotSecretInfo = {
      ...secret,
      name: "Reddit (alice)",
      category: "site-login",
      provider: "bitwarden-login",
      policy: {
        botAccess: "auto",
        bots: [1],
        hosts: ["www.reddit.com"],
        methods: ["GET"],
        inject: { header: "Cookie", template: "[site login session]" },
        login: {
          action: "https://www.reddit.com/login",
          usernameField: "username",
          passwordField: "password",
        },
      },
    };
    const html = renderToStaticMarkup(
      <VaultSecretForm {...form} providers={providers} item={fromBitwarden} locked={false} />,
    );
    expect(html).toContain("Account label");
    expect(html).toContain("the provider supplies the username");
    expect(html).toContain("reads the login item&#x27;s username and password from the provider");
    expect(html).not.toMatch(/<input[^>]*autoComplete="off"[^>]*required=""[^>]*maxLength="256"/i);
    // With the provider turned off, a metadata edit still needs no username.
    const off = renderToStaticMarkup(
      <VaultSecretForm {...form} item={fromBitwarden} locked={false} />,
    );
    expect(off).toContain("Account label");
    // A new header secret never offers the login provider: with only MiPi left, there is no choice to show.
    const header = renderToStaticMarkup(
      <VaultSecretForm {...form} providers={providers} locked={false} />,
    );
    expect(header).not.toContain("bitwarden-login");
  });

  it("picks a connected provider's login by name, asks to connect first, and hides a provider that is off (MIPI-114)", () => {
    const login = (enabled: boolean, connected: boolean) =>
      [
        { id: "mipi", label: "MiPi", kind: "secret" },
        {
          id: "bitwarden-login",
          label: "Bitwarden logins",
          kind: "login",
          setup: { fields: [], enabled, connected, choices: true },
        },
      ] as const;
    const newSiteLogin = (providers: ReturnType<typeof login>) =>
      renderToStaticMarkup(
        <VaultSecretForm
          {...form}
          providers={providers}
          item={{
            ...secret,
            category: "site-login",
            provider: "bitwarden-login",
            policy: {
              botAccess: "auto",
              bots: [1],
              hosts: ["www.reddit.com"],
              methods: ["GET"],
              inject: { header: "Cookie", template: "[site login session]" },
              login: {
                action: "https://www.reddit.com/login",
                usernameField: "username",
                passwordField: "password",
              },
            },
          }}
          locked={false}
        />,
      );
    expect(valueEntry(login(true, true)[1])).toBe("pick");
    expect(valueEntry(login(true, false)[1])).toBe("connect-first");
    expect(valueEntry(login(true, true)[0])).toBe("typed");
    expect(valueEntry(undefined)).toBe("typed");
    expect(offeredProviders(login(true, true), true).map(({ id }) => id)).toEqual([
      "mipi",
      "bitwarden-login",
    ]);
    expect(offeredProviders(login(false, true), true).map(({ id }) => id)).toEqual(["mipi"]);
    expect(offeredProviders(login(true, true), false).map(({ id }) => id)).toEqual(["mipi"]);
    // Editing a row whose provider is connected: no item ID field anywhere.
    expect(newSiteLogin(login(true, true))).not.toContain("Login item reference");
  });

  it("puts a login provider's login first and never saves a hidden account label (MIPI-115)", () => {
    const base = { siteLogin: true, loginProvider: true, replacing: true, adding: true } as const;
    expect(loginLayout({ ...base, entry: "pick" })).toEqual({
      providerFirst: true,
      hideLabel: true,
    });
    // Editing a saved login keeps its label; a header secret or MiPi's own login keeps the name first.
    expect(loginLayout({ ...base, entry: "pick", adding: false })).toEqual({
      providerFirst: true,
      hideLabel: false,
    });
    expect(loginLayout({ ...base, entry: "typed", loginProvider: false })).toEqual({
      providerFirst: false,
      hideLabel: false,
    });
    expect(loginLayout({ ...base, entry: "typed", siteLogin: false }).providerFirst).toBe(false);
    expect(loginLayout({ ...base, entry: "pick", replacing: false }).providerFirst).toBe(false);
    // Text typed into the label before switching to a picked login is dropped.
    expect(savedAccountLabel(" typed earlier ", true)).toEqual({});
    expect(savedAccountLabel(" alice ", false)).toEqual({ username: "alice" });
    expect(savedAccountLabel("  ", false)).toEqual({});
  });

  it("keeps the name as controlled state, so moving the field never resets it (MIPI-115)", () => {
    const html = renderToStaticMarkup(
      <VaultSecretForm {...form} item={{ ...secret, name: "Kept name" }} locked={false} />,
    );
    expect(html).toMatch(/<input [^>]*name="name" value="Kept name"/);
  });

  it("takes a short password only for a built-in site login, and warns about it (MIPI-109)", () => {
    // Built-in site login: any non-empty password. Header types and Bitwarden references keep their rules.
    expect(minValueLength(true, true)).toBe(1);
    expect(minValueLength(true, false)).toBe(8);
    expect(minValueLength(false, true)).toBe(1);
    expect(minValueLength(false, false)).toBe(1);
    const warns = (overrides: Partial<Parameters<typeof warnsShortPassword>[0]>) =>
      warnsShortPassword({
        replacing: true,
        siteLogin: true,
        builtIn: true,
        valueLength: 4,
        ...overrides,
      });
    expect(warns({})).toBe(true);
    // Nothing typed yet, or long enough: no warning.
    expect(warns({ valueLength: 0 })).toBe(false);
    expect(warns({ valueLength: 8 })).toBe(false);
    // Not a site login, a Bitwarden reference, or no new value: no warning.
    expect(warns({ siteLogin: false })).toBe(false);
    expect(warns({ builtIn: false })).toBe(false);
    expect(warns({ replacing: false })).toBe(false);
    // A new header secret still asks for 8 characters in the field itself.
    const fresh = renderToStaticMarkup(<VaultSecretForm {...form} locked={false} />);
    expect(fresh).toContain('minLength="8"');
    expect(fresh).not.toContain("vault-warning");
  });

  it("offers the other kind only with a new value, and puts the saved type back without one (MIPI-110)", () => {
    const login: BotSecretInfo = {
      ...secret,
      name: "Forum",
      category: "site-login",
      policy: {
        botAccess: "auto",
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
    const all = ["bearer", "api-key", "custom", "site-login"];
    // New secret, or one that can take a new value: every type (picking the other kind ticks Replace value).
    expect(secretTypeOptions(undefined, true)).toEqual(all);
    expect(secretTypeOptions(secret, true)).toEqual(all);
    expect(secretTypeOptions(login, true)).toEqual(all);
    // Locked, so no new value: every header type for a header secret, only site login for a site login.
    expect(secretTypeOptions(secret, false)).toEqual(["bearer", "api-key", "custom"]);
    expect(secretTypeOptions(login, false)).toEqual(["site-login"]);
    // Bot access across a kind change (MIPI-114 review): a saved auto becomes approve, and comes back with the kind.
    const autoHeader = { ...secret, policy: { ...secret.policy, botAccess: "auto" as const } };
    expect(accessAfterType(autoHeader, "site-login", "auto", false)).toEqual({
      botAccess: "approve",
      reset: true,
    });
    expect(accessAfterType(autoHeader, "bearer", "approve", true)).toEqual({
      botAccess: "auto",
      reset: false,
    });
    expect(accessAfterType(autoHeader, "site-login", "none", false)).toEqual({
      botAccess: "none",
      reset: false,
    });
    expect(accessAfterType(undefined, "site-login", "auto", false)).toEqual({
      botAccess: "auto",
      reset: false,
    });
    // MIPI-114: editing a header secret in an open vault offers Site login without ticking Replace value first.
    const editing = renderToStaticMarkup(
      <VaultSecretForm {...form} item={secret} locked={false} />,
    );
    expect(editing).toContain('value="site-login"');
    const lockedEdit = renderToStaticMarkup(<VaultSecretForm {...form} item={secret} locked />);
    expect(lockedEdit).not.toContain('value="site-login"');
    const header = renderToStaticMarkup(<VaultSecretForm {...form} item={secret} locked={false} />);
    expect(header).toContain('value="api-key"');
    expect(header).toContain('value="custom"');

    // Dropping the new value after crossing kinds puts the saved type, category and header back.
    expect(crossesKind(secret, "site-login")).toBe(true);
    expect(crossesKind(secret, "api-key")).toBe(false);
    expect(crossesKind(login, "bearer")).toBe(true);
    expect(crossesKind(login, "site-login")).toBe(false);
    expect(savedTypeState(secret)).toEqual({
      type: "bearer",
      category: "token",
      inject: { header: "Authorization", template: "Bearer {}" },
    });
    expect(savedTypeState(login)).toEqual({
      type: "site-login",
      category: "site-login",
      inject: { header: "Cookie", template: "[site login session]" },
    });

    // Header secret to site login and back again.
    const asLogin = selectSecretType("site-login", savedTypeState(secret), secret);
    expect(asLogin).toEqual({
      type: "site-login",
      category: "site-login",
      inject: { header: "Cookie", template: "[site login session]" },
    });
    expect(selectSecretType("bearer", asLogin, secret)).toEqual(savedTypeState(secret));
  });

  it("drops a site login's placeholder header and category when it becomes a custom header (MIPI-110)", () => {
    const loginState = {
      type: "site-login" as const,
      category: "site-login",
      inject: { header: "Cookie", template: "[site login session]" },
    };
    // From a saved site login, or a new secret switched to site login and then to custom.
    for (const item of [undefined, { ...secret, category: "site-login" }]) {
      const loginItem =
        item === undefined
          ? undefined
          : {
              ...item,
              policy: {
                ...item.policy,
                login: {
                  username: "jerome",
                  action: "https://api.example.com/login",
                  usernameField: "username",
                  passwordField: "password",
                },
              },
            };
      expect(selectSecretType("custom", loginState, loginItem)).toEqual({
        type: "custom",
        category: "custom",
        inject: { header: "", template: "{}" },
      });
    }
    // A header secret's custom header keeps the header being edited and its own category.
    const editing = {
      type: "api-key" as const,
      category: "token",
      inject: { header: "X-Key", template: "{}" },
    };
    expect(selectSecretType("custom", editing, secret)).toEqual({
      type: "custom",
      category: "token",
      inject: { header: "X-Key", template: "{}" },
    });
    expect(selectSecretType("custom", editing, undefined)).toMatchObject({ category: "custom" });
  });

  it("starts Advanced open when editing a custom secret with a legacy category", () => {
    const item = {
      ...secret,
      category: "legacy-service",
      policy: { ...secret.policy, inject: { header: "X-Service-Key", template: "Prefix {}" } },
    };
    const html = renderToStaticMarkup(<VaultSecretForm {...form} item={item} locked={false} />);
    expect(html).toMatch(/<details class="vault-advanced" open=""/);
    expect(html).toContain('<option value="custom" selected="">Custom header</option>');
    expect(html).toContain('value="Prefix {}"');
    expect(html).not.toContain("Preset");
  });

  it("keeps archived grants editable while locked and leaves the value field absent", () => {
    const html = renderToStaticMarkup(<VaultSecretForm {...form} item={secret} locked />);
    expect(html).toContain('aria-label="Edit Deploy key"');
    expect(html).toContain("Reader (archived)");
    expect(html).toMatch(/<input[^>]*name="bots"[^>]*checked=""[^>]*value="3"/);
    expect(html).toMatch(/<input[^>]*disabled=""[^>]*>Replace value/);
    expect(html).not.toContain('type="password"');
    expect(html).toMatch(/<button[^>]*type="submit">Save secret/);
  });

  it("makes a fresh 32-byte base64 lane key without fetching", () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      const first = makeLaneKey();
      expect(atob(first)).toHaveLength(32);
      expect(makeLaneKey()).not.toBe(first);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe("connecting a vault provider (MIPI-112)", () => {
  const provider = (connected: boolean) => ({
    id: "bitwarden-login",
    label: "Bitwarden logins",
    kind: "login" as const,
    setup: {
      enabled: true,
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
    expect(off).toContain(">Connect<");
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
    expect(locked).toMatch(/disabled="">Connect</);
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

describe("Settings → Vault (MIPI-114)", () => {
  it("shows the Vault section only for an agent with a vault, loading its optional providers", () => {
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
    expect(html).toContain("Each is off until you turn it on");
    expect(html).toContain("Loading…");
    const without = renderToStaticMarkup(<SettingsPanel {...props} />);
    expect(without).not.toContain("vault-settings-heading");
    expect(without).toContain("Archived");
  });
});
