/**
 * What each app menu offers (MIPI-138). The server-rendered tests see only a closed menu's current value; these open
 * the menus in a live DOM and read the lists: models grouped by provider, a model's own efforts, a bot's toolkits,
 * the Look editor's letters, and the Vault's sources. They also pick, and check the Vault forms' missing-choice error.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConversationDetails } from "../src/client/ConversationDetails.tsx";
import { LookEditor } from "../src/client/LookEditor.tsx";
import { BotMarksContext } from "../src/client/marks.tsx";
import type { ConversationSnapshot } from "../src/client/session/session-state.ts";
import { type ModelsActions, SettingsModelsSection } from "../src/client/SettingsModelsSection.tsx";
import { storeSetupApi } from "../src/client/vault-api.ts";
import { VaultSecretForm } from "../src/client/VaultSecretForm.tsx";
import type { ConversationSummary, VaultProviderInfo } from "../src/protocol.ts";
import {
  choicesOf,
  choiceTrigger,
  cleanup,
  click,
  mount,
  pickChoice,
  type,
} from "./helpers/dom.tsx";
import { modelOptionsFixture as options } from "./helpers/model-options.ts";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const actions: ModelsActions = {
  updateSettings: vi.fn(async () => ({ ok: true as const })),
  saveProvider: vi.fn(async () => ({ ok: true as const })),
  deleteProvider: vi.fn(async () => ({ ok: true as const })),
  saveModel: vi.fn(async () => ({ ok: true as const })),
  deleteModel: vi.fn(async () => ({ ok: true as const })),
};

describe("Settings → Models & Providers' defaults", () => {
  it("offers every model grouped by provider, and only the default model's own efforts", () => {
    mount(<SettingsModelsSection options={options} disabled={false} actions={actions} />);
    expect(choicesOf(choiceTrigger("Model"))).toEqual([
      "# OpenCode Go",
      "✓ DeepSeek",
      "# Gateway",
      "Big Model",
    ]);
    // Extra high isn't one DeepSeek takes: High, the strongest below it, is checked.
    expect(choicesOf(choiceTrigger("Thinking"))).toEqual(["Off", "Low", "✓ High"]);
  });
});

describe("a bot's details", () => {
  const conversation = (agent: ConversationSnapshot["agent"]): ConversationSnapshot => ({
    id: 6,
    entries: [],
    earlier: false,
    gaps: [],
    live: null,
    tools: [],
    compactions: [],
    queued: [],
    typing: [],
    agent,
  });
  const panel = (onConfigure = vi.fn()) =>
    mount(
      <ConversationDetails
        conversation={conversation({
          model: { provider: "opencode-go", modelId: "deepseek" },
          thinkingLevel: "medium",
        })}
        profile="default"
        fixedProfile={false}
        options={{
          ...options,
          profiles: [
            { id: "default", name: "Everyday tools" },
            { id: "empty", name: "No tools" },
          ],
        }}
        configurable
        disabled={false}
        onConfigure={onConfigure}
      />,
    );

  it("picks the bot's model by provider, its effort from that model's own, and its toolkit", () => {
    const onConfigure = vi.fn();
    panel(onConfigure);
    expect(choicesOf(choiceTrigger("Model"))).toEqual([
      "# OpenCode Go",
      "✓ DeepSeek",
      "# Gateway",
      "Big Model",
    ]);
    // The bot asked for Medium; DeepSeek takes Off, Low and High, so Low shows.
    expect(choicesOf(choiceTrigger("Thinking"))).toEqual(["Off", "✓ Low", "High"]);
    expect(choicesOf(choiceTrigger("Toolkit"))).toEqual(["✓ Everyday", "Just chat"]);
    pickChoice(choiceTrigger("Toolkit"), "Just chat");
    expect(onConfigure).toHaveBeenLastCalledWith({ profile: "empty" });
    pickChoice(choiceTrigger("Model"), "Big Model");
    expect(onConfigure).toHaveBeenLastCalledWith({
      model: { provider: "gateway", modelId: "big/model" },
      // Big Model doesn't think: the bot's effort goes with it.
      thinkingLevel: "off",
    });
  });

  it("offers no effort menu for a model that doesn't think", () => {
    mount(
      <ConversationDetails
        conversation={conversation({ model: { provider: "gateway", modelId: "big/model" } })}
        profile="default"
        fixedProfile={false}
        options={options}
        configurable
        disabled={false}
        onConfigure={vi.fn()}
      />,
    );
    const thinking = choiceTrigger("Thinking");
    expect(thinking.disabled).toBe(true);
    expect(thinking.getAttribute("aria-label")).toBe("Thinking, Off");
  });
});

describe("the Look editor's letters", () => {
  const look = (summary: ConversationSummary) =>
    mount(
      <BotMarksContext value={new Map()}>
        <LookEditor summary={summary} disabled={false} onSave={() => {}} />
      </BotMarksContext>,
    );

  it("offers a bot's initials, the default letter, None and its own", () => {
    look({ id: 6, kind: "bot", name: "Groceries" });
    expect(choicesOf(choiceTrigger("Letters"))).toEqual([
      "✓ First letter",
      "Gr",
      "None",
      "Two letters or an emoji…",
    ]);
  });

  it("calls MiPi's default its logo, and offers no initials that couldn't be a mark", () => {
    look({ id: 4, kind: "main", name: "MiPi" });
    expect(choicesOf(choiceTrigger("Letters"))[0]).toBe("✓ Mi logo");
    cleanup();
    look({ id: 9, kind: "bot", name: "🦊 Cook" });
    expect(choicesOf(choiceTrigger("Letters"))).toEqual([
      "✓ First letter",
      "None",
      "Two letters or an emoji…",
    ]);
  });
});

describe("the Vault's sources and picked values", () => {
  const bitwarden = (enabled: boolean): readonly VaultProviderInfo[] => [
    { id: "mipi", label: "MiPi", secrets: true, logins: false },
    {
      id: "bitwarden",
      label: "Bitwarden",
      secrets: true,
      logins: true,
      enabled,
      setup: { fields: [], connected: true, choices: true },
    },
  ];
  const secretForm = (providers: readonly VaultProviderInfo[], create = vi.fn()) =>
    mount(
      <VaultSecretForm
        providers={providers}
        conversations={[{ id: 1, kind: "main", name: "MiPi" }]}
        label={(conversation) => conversation.name ?? ""}
        locked={false}
        create={create}
        update={async () => {}}
        close={() => {}}
      />,
    );

  it("offers Bitwarden as a source only while it is on", () => {
    secretForm(bitwarden(true));
    expect(choicesOf(choiceTrigger("Comes from"))).toEqual(["✓ Typed here", "Bitwarden"]);
    cleanup();
    secretForm(bitwarden(false));
    expect(() => choiceTrigger("Comes from")).toThrow();
  });

  it("asks for a secret before saving one from Bitwarden, and clears the error once one is picked", async () => {
    vi.spyOn(storeSetupApi, "choices").mockResolvedValue({
      choices: [{ reference: "bw-1", label: "Deploy key", detail: "Work" }],
    });
    const create = vi.fn(async () => {});
    const view = secretForm(bitwarden(true), create);
    pickChoice(choiceTrigger("Comes from"), "Bitwarden");
    const picker = await vi.waitFor(() => {
      const trigger = choiceTrigger("Secret in Bitwarden");
      expect(trigger.getAttribute("aria-disabled")).toBeNull();
      return trigger;
    });
    expect(choicesOf(picker)).toEqual(["✓ Choose a secret (off)", "Deploy key · Work"]);
    type(view.host.querySelector<HTMLInputElement>('input[aria-label="Name"], input')!, "Deploy");
    click(document.querySelector('button[type="submit"]')!);
    await vi.waitFor(() => expect(document.body.textContent).toContain("Choose the secret."));
    expect(picker.getAttribute("aria-invalid")).toBe("true");
    expect(create).not.toHaveBeenCalled();
    pickChoice(picker, "Deploy key");
    expect(document.body.textContent).not.toContain("Choose the secret.");
    expect(picker.getAttribute("aria-invalid")).not.toBe("true");
    expect(new FormData(view.host.querySelector("form")!).get("value")).toBe("bw-1");
  });
});
