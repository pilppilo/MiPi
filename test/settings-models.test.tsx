/**
 * Settings → Models & Providers as it renders (COD-273): the section is there only with `models.configure`, the
 * pickers group by provider and offer a model's own efforts, and the key field is a password field the browser
 * doesn't fill.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { SettingsPanel } from "../src/client/SettingsPanel.tsx";
import { type ModelsActions, SettingsModelsSection } from "../src/client/SettingsModelsSection.tsx";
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
    expect(gw).toContain("https://gateway.example/v1 · openai-completions");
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
