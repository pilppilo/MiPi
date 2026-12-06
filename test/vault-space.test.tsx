import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { BotSecretInfo, ConversationSummary } from "../src/protocol.ts";
import { VaultSpace } from "../src/client/VaultSpace.tsx";
import { makeLaneKey, VaultItemCard } from "../src/client/VaultItems.tsx";
import {
  DEFAULT_INJECT,
  secretCategory,
  secretHasAdvanced,
  VaultSecretForm,
} from "../src/client/VaultSecretForm.tsx";
import { loginHasAdvanced, VaultLoginForm } from "../src/client/VaultLoginForm.tsx";
import { accessFromForm } from "../src/client/VaultAccessFields.tsx";
import { vaultLists } from "../src/client/SettingsVaultSection.tsx";
import {
  accessChoices,
  accessLabel,
  defaultBots,
  hostsText,
  minValueLength,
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
  it("holds only Personal items, and points to Settings → Vault for what MiPi may use", () => {
    const html = renderToStaticMarkup(<VaultSpace />);
    expect(html).toContain('aria-label="Vault"');
    expect(html).toContain("The logins and secrets MiPi may use are in Settings → Vault.");
    expect(html).toContain("Loading personal vault");
  });
});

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

  it("adds a login with just a site, a username and a password, with everything else in closed Advanced", () => {
    const html = renderToStaticMarkup(<VaultLoginForm {...form} locked={false} />);
    expect(html).toContain("Add login");
    expect(html).toContain('name="site"');
    expect(html).toContain('name="username"');
    const value = html.match(/<input(?=[^>]*name="value")[^>]*>/)?.[0]?.toLowerCase();
    expect(value).toContain('type="password"');
    expect(value).toContain('minlength="1"');
    expect(html).toContain('<details class="vault-advanced">');
    // No type to pick, no provider list while MiPi's own is the only one.
    expect(html).not.toContain("Type");
    expect(html).not.toContain("Comes from");
    // MiPi only, asked on first use.
    expect(html).toMatch(/<option value="first-use" selected="">Ask on first use<\/option>/);
    expect(html).toContain('<option value="approve">Ask every time</option>');
    expect(html.match(/<input[^>]*name="bots"[^>]*checked[^>]*>/g)).toEqual([
      expect.stringContaining('value="1"'),
    ]);
    expect(html).not.toContain('name="header"');
  });

  it("adds a secret with a name, a description and a value, sent as a bearer token to any site, asked first", () => {
    const html = renderToStaticMarkup(<VaultSecretForm {...form} locked={false} />);
    expect(html).toContain("Add secret");
    expect(html).toContain('name="name"');
    expect(html).toContain('name="hint"');
    const value = html.match(/<input(?=[^>]*name="value")[^>]*>/)?.[0]?.toLowerCase();
    expect(value).toContain('type="password"');
    expect(value).toContain('minlength="8"');
    expect(html).toContain('<details class="vault-advanced">');
    expect(html).toContain('value="Authorization"');
    expect(html).toContain('value="Bearer {}"');
    expect(html).toContain("Any site: MiPi asks before the first use on each");
    // With no sites listed, reads can't go unasked.
    expect(html).not.toContain('value="auto"');
    expect(DEFAULT_INJECT).toEqual({ header: "Authorization", template: "Bearer {}" });
    expect(secretCategory(undefined, DEFAULT_INJECT)).toBe("token");
    expect(secretCategory(undefined, { header: "X-Api-Key", template: "{}" })).toBe("api-key");
    expect(secretCategory(secret, { header: "X-Api-Key", template: "{}" })).toBe("token");
  });

  it("edits a login or a secret without ever offering the other kind", () => {
    const editLogin = renderToStaticMarkup(
      <VaultLoginForm {...form} item={login} locked={false} />,
    );
    expect(editLogin).toContain("Replace password");
    expect(editLogin).toContain('value="jerome"');
    expect(editLogin).toContain('value="forum.example.com"');
    expect(editLogin).not.toContain('name="value"');
    expect(editLogin).not.toContain('name="header"');
    expect(editLogin).not.toContain("Site login");
    const editSecret = renderToStaticMarkup(
      <VaultSecretForm {...form} item={secret} locked={false} />,
    );
    expect(editSecret).toContain("Replace value");
    expect(editSecret).not.toContain('name="username"');
    expect(editSecret).not.toContain("Site login");
    // A saved secret with settings beyond the defaults opens Advanced.
    expect(editSecret).toContain('<details class="vault-advanced" open="">');
    expect(secretHasAdvanced(secret)).toBe(true);
    expect(loginHasAdvanced(login)).toBe(false);
  });

  it("leaves the site out of a login's subtitle when its name already says it, whatever the case", () => {
    const card = (name: string) =>
      renderToStaticMarkup(
        <VaultItemCard
          item={{ ...login, name }}
          names={{ conversations: [], label: () => "" }}
          edit={() => {}}
          remove={async () => {}}
        />,
      );
    expect(card("Forum.Example.com")).not.toContain("jerome · forum.example.com");
    expect(card("Forum")).toContain("jerome · forum.example.com");
  });

  it("lists the sites approved under Ask on first use, each one able to be forgotten", () => {
    const approved = {
      ...login,
      policy: { ...login.policy, approvedHosts: ["forum.example.com"] },
    };
    const html = renderToStaticMarkup(<VaultLoginForm {...form} item={approved} locked={false} />);
    expect(html).toContain("Approved sites");
    expect(html).toContain(
      '<input type="checkbox" name="approvedHosts" checked="" value="forum.example.com"/>',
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
      { id: "mipi", label: "MiPi", kind: "secret" },
      { id: "bitwarden", label: "Bitwarden", kind: "secret", enabled: true },
      {
        id: "bitwarden-login",
        label: "Bitwarden logins",
        kind: "login",
        enabled: false,
        setup: { fields: [], connected: true, choices: true },
      },
    ] as const;
    expect(offeredProviders(providers, "secret").map(({ id }) => id)).toEqual([
      "mipi",
      "bitwarden",
    ]);
    expect(offeredProviders(providers, "login").map(({ id }) => id)).toEqual(["mipi", "bitwarden"]);
    const on = providers.map((provider) =>
      provider.id === "bitwarden-login" ? { ...provider, enabled: true } : provider,
    );
    expect(offeredProviders(on, "login").map(({ id }) => id)).toEqual([
      "mipi",
      "bitwarden",
      "bitwarden-login",
    ]);
    expect(offeredProviders(on, "secret").map(({ id }) => id)).toEqual(["mipi", "bitwarden"]);
    expect(valueEntry(on[2])).toBe("pick");
    expect(valueEntry({ ...on[2], setup: { ...on[2].setup, connected: false } })).toBe(
      "connect-first",
    );
    expect(valueEntry(on[1])).toBe("typed");
    // A source that is off is never asked for its list: a new value is typed (MIPI-116).
    expect(valueEntry(providers[2])).toBe("typed");
    const html = renderToStaticMarkup(<VaultLoginForm {...form} providers={on} locked={false} />);
    expect(html).toContain("Comes from");
    expect(html).toContain('<option value="mipi" selected="">Typed here</option>');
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
    expect(html).toMatch(/disabled="">Replace value|type="checkbox" disabled=""/);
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

describe("connecting a vault provider (MIPI-112)", () => {
  const provider = (connected: boolean) => ({
    id: "bitwarden-login",
    label: "Bitwarden logins",
    kind: "login" as const,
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
