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
  type ModelsActions,
  type ProviderKeys,
  ProviderApplyProgress,
  ProviderDeleteConfirmation,
  ProviderEditor,
  SettingsModelsSection,
} from "../src/client/SettingsModelsSection.tsx";
import { providerRows } from "../src/client/models-settings.ts";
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

const keys: ProviderKeys = {
  save: vi.fn(async () => undefined),
  remove: vi.fn(async () => undefined),
  discover: vi.fn(async () => ({ status: "ok" as const, checkedAt: 0, models: [] })),
  test: vi.fn(async () => ({ status: 200 })),
};

function editor(id: string, props: Partial<Parameters<typeof ProviderEditor>[0]> = {}) {
  return renderToStaticMarkup(
    createElement(ProviderEditor, {
      options,
      row: providerRows(options).find((row) => row.id === id),
      actions,
      keys,
      disabled: false,
      locked: false,
      readLock: undefined,
      onKeyChange: () => {},
      onClose: () => {},
      ...props,
    }),
  );
}

describe("provider editor and deletion", () => {
  it("masks key entry, shows the env hint and keeps default advanced fields collapsed", () => {
    const html = editor("opencode-go");
    expect(html).toMatch(
      /id="provider-editor-key" type="password" autoComplete="off" spellCheck="false"/,
    );
    expect(html).toContain("Env key active. Paste a key to override it in the Vault.");
    expect(html).toContain('<details class="vault-advanced">');
    expect(html).not.toContain("Remove key on Apply");
    expect(html).toContain("128,000 context");
  });

  it("shows existing headers read-only, chosen-model IDs and specs, and Vault recovery while locked", () => {
    const original = providerRows(options).find((row) => row.id === "gateway")!;
    if (original.setting?.kind !== "custom") throw new Error("Expected custom provider fixture");
    const row = {
      ...original,
      setting: { ...original.setting, headers: { "X-Account": "owner" } },
    };
    const html = editor("gateway", { row });
    expect(html).toContain("Saved in Vault. Paste a key to replace it.");
    expect(html).toContain('<details class="vault-advanced" open="">');
    expect(html).toContain("<dt>X-Account</dt><dd>owner</dd>");
    expect(html).not.toContain("opencode-go/deepseek");
    expect(html).toContain(">big/model</span>");
    expect(html).toContain("200,000 context · 16,000 max output · Vision");
    const locked = editor("gateway", { locked: true, row: { ...row, authSource: "none" } });
    expect(locked).toMatch(/id="provider-editor-key"[^>]*disabled=""/);
    expect(locked).toMatch(/<input type="checkbox"\/> Remove key on Apply/);
  });

  it("explains that an endpoint override needs Vault auth even with a shipped env key", () => {
    const original = providerRows(options).find((row) => row.id === "opencode-go")!;
    const row = {
      ...original,
      setting: {
        kind: "builtin" as const,
        id: original.id,
        enabled: true,
        baseUrl: "https://proxy.example",
      },
    };
    const html = editor(original.id, { row });
    expect(html).toContain("A custom base URL requires a Vault key.");
    expect(html).not.toContain("Env key active.");
  });

  it("names the provider, credentials and model settings in Delete confirmation", () => {
    const html = renderToStaticMarkup(
      createElement(ProviderDeleteConfirmation, {
        name: "Gateway",
        disabled: false,
        busy: false,
        error: "Choose a different default model first.",
        onCancel: () => {},
        onDelete: () => {},
      }),
    );
    expect(html).toContain("Delete Gateway?");
    expect(html).toContain("stored Vault key, chosen models, custom models and limit overrides");
    expect(html).toContain("Worker environment key stays configured.");
    expect(html).toContain("Choose a different default model first.");
  });

  it("offers to discard an outstanding model removal after partial Apply", () => {
    const html = renderToStaticMarkup(
      createElement(ProviderApplyProgress, {
        completed: ["save enabled provider"],
        remaining: [{ kind: "model", change: { kind: "delete", id: "big/model" } }],
        disabled: false,
        onDiscard: () => {},
      }),
    );
    expect(html).toContain('<button type="button">Discard removal of big/model</button>');
    expect(html).toContain('role="status" class="vault-muted">Completed: save enabled provider.');
  });
});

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
    // Without the section, Settings falls back to General.
    expect(panel()).toMatch(/aria-current="page"><svg[^]*?<span>General</);
    const html = panel({ options, actions });
    expect(html).toMatch(/aria-current="page"><svg[^]*?<span>Models &amp; Providers</);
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

  it("shows compact rows with readable connection status and uniform actions", () => {
    const current: ModelOptions = {
      ...options,
      providers: options.providers.map((provider) => ({
        ...provider,
        connection:
          provider.id === "gateway"
            ? { state: "error", reason: "Gateway answered 401", checkedAt: 10 }
            : { state: "connected", checkedAt: 10 },
      })),
    };
    const html = section({ options: current });
    const go = entry(html, 'data-provider="opencode-go"');
    const gateway = entry(html, 'data-provider="gateway"');
    expect(go).toContain("Connected");
    expect(go).toContain("Env key");
    expect(gateway).toContain("Gateway answered 401");
    expect(gateway).toContain("Vault key");
    for (const row of [go, gateway]) {
      expect(row).toContain(">Edit<");
      expect(row).toContain(">Delete<");
      expect(row).not.toContain('type="password"');
    }
  });

  it("renders tabs and keeps the locked-Vault banner in the Providers panel", () => {
    const html = section({ initialLock: { state: "locked", reason: "Key mismatch" } });
    expect(html).toContain('role="tablist"');
    expect(html.match(/role="tabpanel"/g)).toHaveLength(3);
    expect(html).toMatch(/aria-selected="true"[^>]*>Providers</);
    expect(html).toContain("You can still remove stored keys.");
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
