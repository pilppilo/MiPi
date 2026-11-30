/**
 * Settings → Models & Providers as it renders (COD-273): the section is there only with `models.configure`, the
 * pickers group by provider and offer a model's own efforts, and the key field is a password field the browser
 * doesn't fill.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { SettingsPanel } from "../src/client/SettingsPanel.tsx";
import {
  AddProvider,
  addBuiltinProvider,
  addCustomProvider,
  type ModelsActions,
  SettingsModelsSection,
} from "../src/client/SettingsModelsSection.tsx";
import type { ModelOptions } from "../src/protocol.ts";

const actions: ModelsActions = {
  updateSettings: vi.fn(async () => ({ ok: true as const })),
  saveProvider: vi.fn(async () => ({ ok: true as const })),
  deleteProvider: vi.fn(async () => ({ ok: true as const })),
  saveModel: vi.fn(async () => ({ ok: true as const })),
  deleteModel: vi.fn(async () => ({ ok: true as const })),
};

const options: ModelOptions = {
  models: [
    {
      provider: "opencode-go",
      id: "deepseek",
      name: "DeepSeek",
      api: "openai-completions",
      contextWindow: 128_000,
      maxTokens: 8_000,
      reasoning: true,
      supportedThinkingLevels: ["off", "low", "high"],
      input: ["text"],
      source: "builtin",
    },
    {
      provider: "gateway",
      id: "big/model",
      name: "Big Model",
      api: "openai-completions",
      contextWindow: 200_000,
      maxTokens: 16_000,
      reasoning: false,
      supportedThinkingLevels: ["off"],
      input: ["text", "image"],
      source: "custom",
    },
  ],
  providers: [
    { id: "opencode-go", name: "OpenCode Go", authSource: "env" },
    { id: "gateway", name: "Gateway", authSource: "vault" },
  ],
  profiles: [],
  tools: [],
  defaultModel: { provider: "opencode-go", modelId: "deepseek" },
  defaultThinkingLevel: "xhigh",
  compaction: {
    enabled: true,
    reserveTokens: 16_384,
    keepRecentTokens: 20_000,
    backgroundTokens: 8_000,
  },
  builtinProviders: [{ id: "opencode-go", name: "OpenCode Go", authSource: "env" }],
  providerConfig: {
    providers: [
      {
        kind: "custom",
        id: "gateway",
        name: "Gateway",
        baseUrl: "https://gateway.example/v1",
        api: "openai-completions",
        enabled: true,
      },
    ],
    models: [
      {
        kind: "custom",
        provider: "gateway",
        id: "big/model",
        name: "Big Model",
        contextWindow: 200_000,
        maxTokens: 16_000,
        reasoning: false,
        input: ["text", "image"],
      },
    ],
  },
};

/** One entry's markup: from its marker to the next entry's, or the end of its card. */
const entry = (html: string, marker: string): string => {
  const start = html.indexOf(marker);
  if (start < 0) return "";
  const rest = html.slice(start + marker.length);
  const next = rest.search(/data-(provider|model)="|<\/section>/);
  return next < 0 ? rest : rest.slice(0, next);
};

const section = (props: Partial<Parameters<typeof SettingsModelsSection>[0]> = {}) =>
  renderToStaticMarkup(
    createElement(SettingsModelsSection, { options, disabled: false, actions, ...props }),
  );

describe("Settings → Models & Providers", () => {
  it("appears in Settings only for an agent with models.configure", () => {
    const panel = (models?: Parameters<typeof SettingsPanel>[0]["models"]) =>
      renderToStaticMarkup(
        createElement(SettingsPanel, {
          conversations: [],
          disabled: false,
          onOpen: () => {},
          onRestore: () => {},
          onClose: () => {},
          initialSection: "models",
          ...(models === undefined ? {} : { models }),
        }),
      );
    expect(panel()).not.toContain("Models &amp; Providers");
    // Without the section, Settings falls back to the first one.
    expect(panel()).toContain('id="archived-heading"');
    const html = panel({ options, actions });
    expect(html).toMatch(/aria-current="page">Models &amp; Providers</);
    expect(html).toContain('id="models-heading"');
  });

  it("picks the default model grouped by provider, with the model's own efforts", () => {
    const html = section();
    const picker = html.match(/<select id="models-default-model">(.*?)<\/select>/)?.[1];
    expect(picker).toMatch(
      /<optgroup label="OpenCode Go"><option value="\[&quot;opencode-go&quot;,&quot;deepseek&quot;\]" selected="">DeepSeek<\/option><\/optgroup><optgroup label="Gateway"><option value="\[&quot;gateway&quot;,&quot;big\/model&quot;\]">Big Model<\/option><\/optgroup>/,
    );
    // Extra high isn't one DeepSeek takes: the picker shows High, the strongest below it.
    const effort = html.match(/<select id="models-default-effort">(.*?)<\/select>/)?.[1];
    expect(effort).toBe(
      '<option value="off">Off</option><option value="low">Low</option><option value="high" selected="">High</option>',
    );
    expect(html).toContain("128,000 context");
    expect(html).toContain("Effort: Off, Low, High");
  });

  it("shows compaction with the default model's context window", () => {
    const html = section();
    expect(html).toMatch(
      /<input id="models-compaction-reserveTokens" inputMode="numeric" value="16384"\/>/,
    );
    expect(html).toContain(
      "The model&#x27;s context window: 128,000 tokens. Summarising starts at 111,616.",
    );
  });

  it("lists providers with where their key comes from, and a key field the browser doesn't fill", () => {
    const html = section();
    const go = entry(html, 'data-provider="opencode-go"');
    const gw = entry(html, 'data-provider="gateway"');
    expect(go).toContain("Env key");
    expect(go).toContain(">Save key<");
    // A built-in provider with no setting of the owner's has nothing to remove or edit.
    expect(go).not.toContain("Remove key");
    expect(go).not.toContain(">Reset<");
    expect(gw).toContain("Vault key");
    expect(gw).toContain("https://gateway.example/v1 · openai-completions · 1 model");
    expect(gw).toContain(">Replace key<");
    expect(gw).toContain(">Remove key<");
    expect(gw).toContain(">Remove provider<");
    const field = gw.match(/<input id="provider-key-gateway"[^>]*>/)?.[0];
    expect(field).toContain('type="password"');
    expect(field).toContain('autoComplete="off"');
    expect(field).toContain('placeholder="Saved in the Vault"');
    expect(field).toContain('value=""');
  });

  it("offers Remove key on every provider while the Vault is locked, since no key reads as stored then", () => {
    // Locked: the agent reports Env key or Unconfigured even where a Vault key is stored.
    const locked = {
      ...options,
      providers: options.providers.map((provider) => ({
        ...provider,
        authSource: "none" as const,
      })),
    };
    const html = section({
      options: locked,
      initialLock: { state: "locked", reason: "MIPI_VAULT_KEY doesn't match" },
    });
    expect(html).toContain("The Vault is locked: MIPI_VAULT_KEY doesn&#x27;t match.");
    for (const id of ["opencode-go", "gateway"]) {
      const row = entry(html, `data-provider="${id}"`);
      expect(row).toContain(">Remove key<");
      // Saving can't work until it opens.
      expect(row).toMatch(
        /<button type="submit" disabled="" title="The Vault is locked">Save key</,
      );
    }
    // Open again: Remove key only where a Vault key is stored.
    const open = section({ options: locked, initialLock: { state: "open" } });
    expect(open).not.toContain("The Vault is locked");
    expect(entry(open, 'data-provider="gateway"')).not.toContain(">Remove key<");
  });

  it("shows a built-in provider's endpoint and models, and removes an added one but resets a default-on one", () => {
    const current: ModelOptions = {
      ...options,
      providers: [
        {
          id: "opencode-go",
          name: "OpenCode Go",
          authSource: "env",
          baseUrl: "https://opencode.ai/zen/go/v1",
          defaultOn: true,
        },
        {
          id: "gateway",
          name: "Gateway",
          authSource: "vault",
          baseUrl: "https://gateway.example/v1",
        },
        {
          id: "anthropic",
          name: "Anthropic",
          authSource: "vault",
          baseUrl: "https://api.anthropic.com",
        },
      ],
      providerConfig: {
        ...options.providerConfig!,
        providers: [
          ...options.providerConfig!.providers,
          { kind: "builtin", id: "anthropic", enabled: true },
          { kind: "builtin", id: "opencode-go", enabled: true },
        ],
      },
    };
    const html = section({ options: current });
    const go = entry(html, 'data-provider="opencode-go"');
    expect(go).toContain("https://opencode.ai/zen/go/v1 · 1 model");
    expect(go).toContain(">Reset<");
    expect(go).not.toContain(">Remove provider<");
    const anthropic = entry(html, 'data-provider="anthropic"');
    expect(anthropic).toContain("https://api.anthropic.com · 0 models");
    expect(anthropic).toContain(">Remove provider<");
    expect(anthropic).not.toContain(">Reset<");
  });

  it("turns a built-in provider on from its row only once it has a key", () => {
    const off: ModelOptions = {
      ...options,
      providerConfig: {
        ...options.providerConfig!,
        providers: [
          ...options.providerConfig!.providers,
          { kind: "builtin", id: "anthropic", enabled: false },
          { kind: "builtin", id: "openai", enabled: false },
        ],
      },
      builtinProviders: [
        ...options.builtinProviders!,
        { id: "anthropic", name: "Anthropic", authSource: "none" },
        { id: "openai", name: "OpenAI", authSource: "vault" },
      ],
    };
    const turnOn =
      /<button type="button"( disabled="")?( title="Save its API key first")?>Turn on</;
    const unkeyed = entry(section({ options: off }), 'data-provider="anthropic"').match(turnOn);
    expect(unkeyed?.[1]).toBe(' disabled=""');
    expect(unkeyed?.[2]).toBeDefined();
    const keyed = entry(section({ options: off }), 'data-provider="openai"').match(turnOn);
    expect(keyed?.[1]).toBeUndefined();
    // Locked, no key reads as stored: turning on isn't held back.
    const locked = section({ options: off, initialLock: { state: "locked", reason: "x" } });
    expect(entry(locked, 'data-provider="anthropic"').match(turnOn)?.[1]).toBeUndefined();
  });

  it("asks for the API key in the add form, required for a built-in provider without one", () => {
    const keys = { save: vi.fn(), remove: vi.fn(), test: vi.fn() };
    const add = (props: { options: ModelOptions; locked?: boolean }) =>
      renderToStaticMarkup(
        createElement(AddProvider, {
          disabled: false,
          onSave: actions.saveProvider,
          keys,
          locked: false,
          onKeyChange: () => {},
          onClose: () => {},
          ...props,
        }),
      );
    const addable: ModelOptions = {
      ...options,
      builtinProviders: [
        ...options.builtinProviders!,
        {
          id: "anthropic",
          name: "Anthropic",
          authSource: "none",
          baseUrl: "https://api.anthropic.com",
        },
      ],
    };
    const html = add({ options: addable });
    const field = html.match(/<input id="provider-add-key"[^>]*>/)?.[0];
    expect(field).toContain('type="password"');
    expect(field).toContain('autoComplete="off"');
    expect(html).toContain("https://api.anthropic.com");
    expect(html).toContain("It needs its API key to answer.");
    // Empty key: Add provider waits for one.
    expect(html).toMatch(/<button class="primary-button" type="submit" disabled="">Add provider</);
    expect(add({ options: addable, locked: true })).toContain(
      "The Vault is locked: a key can&#x27;t be saved until it opens.",
    );
    // No built-in left to add: the custom form, with its own optional key field.
    const custom = add({ options: { ...options, builtinProviders: [] } });
    expect(custom).toMatch(/<input id="custom-provider-new-key" type="password"/);
    expect(custom).toContain("(optional)");
  });

  it("saves a built-in provider's key before turning it on, and takes it back if the turn-on is refused", async () => {
    const calls: string[] = [];
    const keys = {
      save: vi.fn(async (id: string) => void calls.push("save " + id)),
      remove: vi.fn(async (id: string) => void calls.push("remove " + id)),
    };
    const ok = vi.fn(async () => (calls.push("provider.save"), { ok: true as const }));
    expect(await addBuiltinProvider(keys, ok, "anthropic", "sk-a", true)).toEqual({ ok: true });
    expect(calls).toEqual(["save anthropic", "provider.save"]);
    expect(ok).toHaveBeenCalledWith({ kind: "builtin", id: "anthropic", enabled: true });

    calls.length = 0;
    const refused = vi.fn(
      async () => (
        calls.push("provider.save"),
        {
          ok: false as const,
          message: "no",
        }
      ),
    );
    expect(await addBuiltinProvider(keys, refused, "anthropic", "sk-a", true)).toMatchObject({
      ok: false,
    });
    expect(calls).toEqual(["save anthropic", "provider.save", "remove anthropic"]);

    // A key it didn't need replaced nothing it can restore: it stays.
    calls.length = 0;
    await addBuiltinProvider(keys, refused, "anthropic", "sk-a", false);
    expect(calls).toEqual(["save anthropic", "provider.save"]);

    // No key where one is needed: nothing is sent at all.
    calls.length = 0;
    expect(await addBuiltinProvider(keys, ok, "anthropic", "", true)).toMatchObject({ ok: false });
    expect(calls).toEqual([]);

    // A key the Vault refuses: the provider stays off.
    calls.length = 0;
    const lockedKeys = {
      save: vi.fn(async () => {
        throw new Error("The Vault is locked");
      }),
      remove: keys.remove,
    };
    await expect(addBuiltinProvider(lockedKeys, ok, "anthropic", "sk-a", true)).rejects.toThrow(
      "The Vault is locked",
    );
    expect(calls).toEqual([]);
  });

  it("adds a custom provider before its key, and says so if only the key failed", async () => {
    const gateway = {
      kind: "custom",
      id: "gw",
      name: "Gw",
      baseUrl: "https://gw.example/v1",
      api: "openai-completions",
      enabled: true,
    } as const;
    const calls: string[] = [];
    const save = vi.fn(async () => (calls.push("provider.save"), { ok: true as const }));
    const keys = { save: vi.fn(async (id: string) => void calls.push("save " + id)) };
    expect(await addCustomProvider(keys, save, gateway, "sk-g")).toEqual({ ok: true });
    expect(calls).toEqual(["provider.save", "save gw"]);
    calls.length = 0;
    await addCustomProvider(keys, save, gateway, "");
    expect(calls).toEqual(["provider.save"]);
    const failing = {
      save: vi.fn(async () => {
        throw new Error("The Vault is locked");
      }),
    };
    await expect(addCustomProvider(failing, save, gateway, "sk-g")).rejects.toThrow(
      "The provider is added, but its key wasn't saved: The Vault is locked",
    );
  });

  it("lists models by provider with their limits, and lets the owner edit or remove their own", () => {
    const html = section();
    const mine = entry(html, 'data-model="gateway/big/model"');
    expect(mine).toContain("200,000 context");
    expect(mine).toContain("Vision");
    expect(mine).toContain("No thinking");
    expect(mine).toContain("Your model");
    expect(mine).toContain(">Edit<");
    expect(mine).toContain(">Remove<");
    const catalog = entry(html, 'data-model="opencode-go/deepseek"');
    expect(catalog).toContain(">Edit limits<");
    expect(catalog).not.toContain("Reset limits");
    expect(html).toContain(">Insert model<");
  });

  it("says so while the settings haven't arrived, and shows a model list that can't be read", () => {
    expect(section({ options: undefined })).toContain(
      "The model settings haven&#x27;t arrived yet.",
    );
    expect(section({ options: { ...options, modelsError: "Gateway answered 401" } })).toContain(
      "Some model lists can&#x27;t be read right now: Gateway answered 401",
    );
  });
});
