/**
 * Adding a model in a live DOM (MIPI-137): a model is added with catalog or fallback defaults, and Fine-tune is only
 * for changing them. Ticks stage without a form; a typed unknown ID is added as it is; a typed ID another provider's
 * catalog knows shows those facts in Fine-tune, with this provider's API and blank pricing; a typed ID from the
 * provider's own catalog is selected, not added again as a custom model.
 */
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type ModelsActions,
  type ProviderKeys,
  ProviderEditor,
} from "../src/client/SettingsModelsSection.tsx";
import { providerRows } from "../src/client/models-settings.ts";
import { type SettingsNav, SettingsNavContext } from "../src/client/settings-nav.tsx";
import type { DiscoveredModel, ModelOptions, ModelSetting } from "../src/protocol.ts";
import { choiceTrigger, cleanup, click, mount, type } from "./helpers/dom.tsx";
import { modelOptionsFixture as options } from "./helpers/model-options.ts";

afterEach(cleanup);

const actions = (): ModelsActions => ({
  updateSettings: vi.fn(async () => ({ ok: true as const })),
  saveProvider: vi.fn(async () => ({ ok: true as const })),
  deleteProvider: vi.fn(async () => ({ ok: true as const })),
  saveModel: vi.fn(async () => ({ ok: true as const })),
  deleteModel: vi.fn(async () => ({ ok: true as const })),
});

const fallback = (modelId: string): Omit<DiscoveredModel, "api"> => ({
  id: modelId,
  name: modelId,
  contextWindow: 128_000,
  maxTokens: 16_000,
  reasoning: false,
  input: ["text"],
  inCatalog: false,
});

const keys = (overrides: Partial<ProviderKeys> = {}): ProviderKeys => ({
  lookupModel: vi.fn(async ({ modelId }) => fallback(modelId)),
  save: vi.fn(async () => undefined),
  remove: vi.fn(async () => undefined),
  discover: vi.fn(async () => ({ status: "ok" as const, checkedAt: 0, models: [] })),
  test: vi.fn(async () => ({ status: 200 })),
  ...overrides,
});

/** OpenCode Go with a second catalog model, GLM 5, not yet chosen. */
const withCatalog: ModelOptions = {
  ...options,
  models: [
    ...options.models,
    {
      provider: "opencode-go",
      id: "glm-5",
      name: "GLM 5",
      api: "openai-completions",
      contextWindow: 200_000,
      maxTokens: 64_000,
      reasoning: true,
      supportedThinkingLevels: ["off", "high"],
      input: ["text"],
      source: "builtin",
    },
  ],
  providerConfig: {
    ...options.providerConfig!,
    providers: [
      ...options.providerConfig!.providers,
      { kind: "builtin", id: "opencode-go", enabled: true, chosenModels: ["deepseek"] },
    ],
  },
};

/**
 * Settings' history as the shell keeps it: each page pushed is one entry, and `escape()` takes the top one off, as
 * Esc, the browser's back or a phone's swipe does (none of them runs the page's own Back).
 */
function history() {
  const pops: (() => void)[] = [];
  const nav: SettingsNav = {
    phone: false,
    push: (pop) => void pops.push(pop),
    back: () => pops.pop()?.(),
    setDirty: () => {},
    close: () => {},
  };
  return { nav, escape: () => act(() => pops.pop()?.()) };
}

function provider(
  id: string,
  props: { keys: ProviderKeys; actions: ModelsActions; options?: ModelOptions; nav?: SettingsNav },
) {
  const shown = props.options ?? options;
  return mount(
    <SettingsNavContext value={props.nav}>
      <ProviderEditor
        options={shown}
        row={providerRows(shown).find((row) => row.id === id)}
        actions={props.actions}
        keys={props.keys}
        disabled={false}
        locked={false}
        readLock={undefined}
        onKeyChange={() => {}}
        onClose={() => {}}
      />
    </SettingsNavContext>,
  );
}

const top = (): HTMLElement => {
  const page = document.querySelector<HTMLElement>(".settings-page.is-top");
  if (page === null) throw new Error("No page is shown");
  return page;
};
const title = (): string | undefined => top().querySelector("h2, h1")?.textContent ?? undefined;
const button = (text: string): HTMLButtonElement => {
  const found = [...top().querySelectorAll("button")].find((node) =>
    node.textContent?.trim().startsWith(text),
  );
  if (found === undefined) throw new Error(`No ${text} on ${title()}`);
  return found;
};
const field = (label: string): HTMLInputElement => {
  const found = top().querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
  if (found === null) throw new Error(`No ${label} field on ${title()}`);
  return found;
};
const check = (name: string): HTMLInputElement => {
  const row = [...top().querySelectorAll("label.ui-row--check")].find(
    (label) => label.querySelector(".ui-row-title")?.textContent === name,
  );
  const input = row?.querySelector("input");
  if (input === undefined || input === null) throw new Error(`No ${name} tick on ${title()}`);
  return input;
};
/** Lets a lookup or discovery promise settle. */
const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
const alert = (): string | undefined =>
  top().querySelector('[role="alert"]')?.textContent ?? undefined;
const listed = (): string[] =>
  [...document.querySelectorAll("[data-model]")].map((row) => row.getAttribute("data-model")!);

describe("Available models (MIPI-137)", () => {
  it("adds a model no catalog knows with a tick and fallback limits, without a form", async () => {
    const save = actions();
    provider("gateway", {
      actions: save,
      keys: keys({
        discover: vi.fn(async () => ({
          status: "ok" as const,
          checkedAt: 0,
          models: [{ ...fallback("new-one"), name: "New one" }],
        })),
      }),
    });
    click(button("Fetch available models"));
    await settle();
    expect(title()).toBe("Available models");
    const tick = check("New one");
    expect(tick.checked).toBe(false);
    act(() => tick.click());
    // No form opens: the tick is the whole of it.
    expect(title()).toBe("Available models");
    expect(check("New one").checked).toBe(true);
    click(top().querySelector("button.ui-back")!);
    expect(listed()).toContain("gateway/new-one");
    click(button("Save"));
    await settle();
    expect(save.saveModel).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "custom",
        provider: "gateway",
        id: "new-one",
        name: "New one",
        contextWindow: 128_000,
        maxTokens: 16_000,
      }),
    );
  });
});

it("saves an available model with the discovered API and efforts", async () => {
  const save = actions();
  provider("gateway", {
    actions: save,
    keys: keys({
      discover: vi.fn(async () => ({
        status: "ok" as const,
        checkedAt: 0,
        models: [
          {
            ...fallback("new-reasoner"),
            name: "New reasoner",
            api: "openai-responses" as const,
            reasoning: true,
            supportedThinkingLevels: ["low", "high", "max"] as const,
          },
        ],
      })),
    }),
  });
  click(button("Fetch available models"));
  await settle();
  act(() => check("New reasoner").click());
  click(top().querySelector("button.ui-back")!);
  click(button("Save"));
  await settle();
  expect(save.saveModel).toHaveBeenCalledWith(
    expect.objectContaining({
      id: "new-reasoner",
      api: "openai-responses",
      reasoning: true,
      supportedThinkingLevels: ["low", "high", "max"],
    }),
  );
});

describe("Add model (MIPI-137)", () => {
  it("adds a typed ID no catalog knows without opening Fine-tune", async () => {
    const lookup = keys();
    const save = actions();
    provider("gateway", { actions: save, keys: lookup });
    click(button("Add model"));
    expect(title()).toBe("New model");
    // The page asks only for the ID and an optional name; the limits are a summary row.
    expect(top().querySelectorAll("input")).toHaveLength(2);
    expect(button("Fine-tune").textContent).toContain("128,000 context · 16,000 max output");
    type(field("Model id"), "brand-new");
    click(button("Add"));
    await settle();
    expect(lookup.lookupModel).toHaveBeenCalledWith(
      { provider: "gateway", modelId: "brand-new" },
      expect.any(AbortSignal),
    );
    expect(title()).not.toBe("Fine-tune");
    expect(listed()).toContain("gateway/brand-new");
    click(button("Save"));
    await settle();
    expect(save.saveModel).toHaveBeenCalledWith(
      expect.objectContaining({ id: "brand-new", contextWindow: 128_000, maxTokens: 16_000 }),
    );
  });

  it("takes a typed ID's facts from the provider's live list first, so its thinking levels are the real ones (MIPI-150)", async () => {
    const lookup = keys({
      discover: vi.fn(async () => ({
        status: "ok" as const,
        checkedAt: 0,
        models: [
          {
            id: "muse-ember-1.1-free",
            name: "Muse Ember 1.1 Free",
            contextWindow: 1_048_576,
            maxTokens: 270_000,
            reasoning: true,
            supportedThinkingLevels: ["minimal", "low", "medium", "high", "xhigh", "max"] as const,
            input: ["text", "image"] as const,
            inCatalog: false,
          },
        ],
      })),
    });
    const save = actions();
    provider("gateway", { actions: save, keys: lookup });
    click(button("Add model"));
    type(field("Model id"), "muse-ember-1.1-free");
    click(button("Add"));
    await settle();
    expect(lookup.discover).toHaveBeenCalled();
    // The live list answered: the shipped catalogs aren't asked.
    expect(lookup.lookupModel).not.toHaveBeenCalled();
    click(button("Save"));
    await settle();
    expect(save.saveModel).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "muse-ember-1.1-free",
        contextWindow: 1_048_576,
        maxTokens: 270_000,
        reasoning: true,
        supportedThinkingLevels: ["minimal", "low", "medium", "high", "xhigh", "max"],
      }),
    );
  });

  it("falls back to the shipped catalogs when the live list can't be read (MIPI-150)", async () => {
    const lookup = keys({
      discover: vi.fn(async () => {
        throw new Error("Could not reach the provider");
      }),
    });
    provider("gateway", { actions: actions(), keys: lookup });
    click(button("Add model"));
    type(field("Model id"), "brand-new");
    click(button("Add"));
    await settle();
    expect(lookup.lookupModel).toHaveBeenCalledWith(
      { provider: "gateway", modelId: "brand-new" },
      expect.any(AbortSignal),
    );
    expect(listed()).toContain("gateway/brand-new");
  });

  it("shows another catalog's facts in Fine-tune, with this provider's API and blank pricing", async () => {
    const lookup = keys({
      lookupModel: vi.fn(async ({ modelId }) => ({
        id: modelId,
        name: "Claude Sonnet",
        contextWindow: 200_000,
        maxTokens: 64_000,
        reasoning: true,
        supportedThinkingLevels: ["off", "low", "high"] as const,
        input: ["text", "image"] as const,
        inCatalog: false,
      })),
    });
    provider("gateway", { actions: actions(), keys: lookup });
    click(button("Add model"));
    type(field("Model id"), "anthropic/claude-sonnet");
    click(button("Fine-tune"));
    await settle();
    expect(title()).toBe("Fine-tune");
    expect(field("Context window (tokens)").value).toBe("200000");
    expect(field("Max output tokens").value).toBe("64000");
    // The gateway's own API, not the catalog's.
    expect(choiceTrigger("API", top()).getAttribute("aria-label")).toBe("API, The provider's own");
    const pricing = [...top().querySelectorAll<HTMLInputElement>('input[inputmode="decimal"]')];
    expect(pricing).toHaveLength(4);
    expect(pricing.map((input) => input.value)).toEqual(["", "", "", ""]);
    // Typed limits with separators read as a save reads them.
    type(field("Context window (tokens)"), "100,000");
    type(field("Max output tokens"), "8_192");
    click(button("Done"));
    expect(title()).toBe("New model");
    expect(button("Fine-tune").textContent).toContain("100,000 context · 8,192 max output");
    expect(button("Fine-tune").textContent).toContain("Vision");
  });

  it("selects a typed ID from the provider's own catalog instead of adding it again", async () => {
    const lookup = keys({
      lookupModel: vi.fn(async ({ modelId }) => ({
        id: modelId,
        name: "GLM 5",
        contextWindow: 200_000,
        maxTokens: 64_000,
        reasoning: true,
        input: ["text"] as const,
        inCatalog: true,
      })),
    });
    const save = actions();
    provider("opencode-go", { actions: save, keys: lookup, options: withCatalog });
    click(button("Add model"));
    type(field("Model id"), "glm-5");
    click(button("Add"));
    await settle();
    expect(top().querySelector('[role="alert"]')).toBeNull();
    expect(listed()).toEqual(["opencode-go/deepseek", "opencode-go/glm-5"]);
    click(button("Save"));
    await settle();
    expect(save.saveModel).not.toHaveBeenCalled();
    expect(save.saveProvider).toHaveBeenCalledWith(
      expect.objectContaining({ id: "opencode-go", chosenModels: ["deepseek", "glm-5"] }),
      expect.objectContaining({ chosenModels: ["deepseek"] }),
    );
  });

  it("forgets the own catalog's name when the ID changes", async () => {
    provider("opencode-go", {
      actions: actions(),
      options: withCatalog,
      keys: keys({
        lookupModel: vi.fn(async ({ modelId }) =>
          modelId === "glm-5"
            ? { ...fallback(modelId), name: "GLM 5", inCatalog: true }
            : fallback(modelId),
        ),
      }),
    });
    click(button("Add model"));
    type(field("Model id"), "glm-5");
    click(button("Fine-tune"));
    await settle();
    click(top().querySelector("button.ui-back")!);
    expect(field("Display name").value).toBe("GLM 5");
    expect(field("Display name").readOnly).toBe(true);
    type(field("Model id"), "glm-5-preview");
    expect(field("Display name").value).toBe("");
    expect(field("Display name").readOnly).toBe(false);
  });
});

describe("Add model's checks and errors (MIPI-137 review)", () => {
  it("says an ID is already selected before looking it up or opening Fine-tune", async () => {
    const lookup = keys();
    provider("opencode-go", { actions: actions(), keys: lookup, options: withCatalog });
    click(button("Add model"));
    type(field("Model id"), "deepseek");
    click(button("Fine-tune"));
    await settle();
    expect(title()).toBe("New model");
    expect(alert()).toBe("A model with this ID is already selected.");
    expect(lookup.lookupModel).not.toHaveBeenCalled();
  });

  it.each([
    ["its Back", false],
    ["Esc or the browser's back", true],
  ])("leaves Fine-tune's error behind when going back by %s", async (_, escape) => {
    const shell = history();
    provider("gateway", { actions: actions(), keys: keys(), nav: shell.nav });
    click(button("Add model"));
    type(field("Model id"), "brand-new");
    click(button("Fine-tune"));
    await settle();
    type(field("Context window (tokens)"), "lots");
    click(button("Done"));
    expect(alert()).toContain("Context window");
    if (escape) shell.escape();
    else click(top().querySelector("button.ui-back")!);
    expect(title()).toBe("New model");
    expect(alert()).toBeUndefined();
  });

  it("sums up a cleared limit on an own-catalog model as the catalog's, which a save keeps", async () => {
    provider("opencode-go", {
      actions: actions(),
      options: withCatalog,
      keys: keys({
        lookupModel: vi.fn(async ({ modelId }) => ({
          id: modelId,
          name: "GLM 5",
          contextWindow: 200_000,
          maxTokens: 64_000,
          reasoning: true,
          input: ["text"] as const,
          inCatalog: true,
        })),
      }),
    });
    click(button("Add model"));
    type(field("Model id"), "glm-5");
    click(button("Fine-tune"));
    await settle();
    type(field("Context window (tokens)"), "");
    click(button("Done"));
    expect(title()).toBe("New model");
    expect(button("Fine-tune").textContent).toContain("200,000 context · 64,000 max output");
  });
});

describe("a chosen catalog model's Fine-tune (MIPI-137)", () => {
  it("drops an unsaved edit and its error when you go back and open it again", async () => {
    provider("opencode-go", { actions: actions(), keys: keys(), options: withCatalog });
    click(button("DeepSeek"));
    click(button("Fine-tune"));
    type(field("Context window (tokens)"), "lots");
    click(button("Save"));
    await settle();
    expect(alert()).toContain("Context window");
    click(top().querySelector("button.ui-back")!);
    expect(title()).toBe("DeepSeek");
    click(button("Fine-tune"));
    expect(field("Context window (tokens)").value).toBe("128000");
    expect(alert()).toBeUndefined();
  });

  it("shows the new limits on the model page after a save, and opens with them again", async () => {
    provider("opencode-go", { actions: actions(), keys: keys(), options: withCatalog });
    click(button("DeepSeek"));
    expect(title()).toBe("DeepSeek");
    expect(button("Fine-tune").textContent).toContain("128,000 context · 8,000 max output");
    // The page shows what the list row shows: thinking efforts too.
    expect(button("Fine-tune").textContent).toContain("Effort: Off, Low, High");
    click(button("Fine-tune"));
    type(field("Context window (tokens)"), "64000");
    click(button("Save"));
    await settle();
    expect(title()).toBe("DeepSeek");
    expect(button("Fine-tune").textContent).toContain("64,000 context · 8,000 max output");
    click(button("Fine-tune"));
    expect(field("Context window (tokens)").value).toBe("64000");
  });
});

describe("a hand-added model the provider's catalog lists since (MIPI-189)", () => {
  const handAdded: Extract<ModelSetting, { kind: "custom" }> = {
    kind: "custom",
    provider: "opencode-go",
    id: "glm-5",
    name: "Added by hand",
    contextWindow: 128_000,
    maxTokens: 16_000,
    reasoning: false,
    input: ["text"],
  };
  const catalogRow = withCatalog.models.find(({ id }) => id === handAdded.id)!;
  const customRow = { ...catalogRow, name: handAdded.name, source: "custom" as const };
  const others = withCatalog.models.filter(({ id }) => id !== handAdded.id);
  const models = [...withCatalog.providerConfig!.models, handAdded];

  it.each<[string, ModelOptions]>([
    [
      "a chosen list that leaves it out, as on staging",
      {
        ...withCatalog,
        models: [...others, customRow],
        providerConfig: { ...withCatalog.providerConfig!, models },
      },
    ],
  ])("opens its Pricing in Fine-tune and saves a price: %s", async (_case, shown) => {
    const saved = actions();
    provider("opencode-go", { actions: saved, keys: keys(), options: shown });
    click(button("Added by hand"));
    click(button("Fine-tune"));
    await settle();
    expect(title()).toBe("Fine-tune");
    const pricing = [...top().querySelectorAll<HTMLInputElement>('input[inputmode="decimal"]')];
    expect(pricing.map((input) => input.value)).toEqual(["", "", "", ""]);
    for (const [index, price] of ["0.3", "1.2", "0.006", "0"].entries()) {
      type(pricing[index]!, price);
    }
    click(button("Done"));
    click(button("Save"));
    await settle();
    expect(alert()).toBeUndefined();
    click(button("Save"));
    await settle();
    expect(alert()).toBeUndefined();
    expect(saved.deleteModel).not.toHaveBeenCalled();
    expect(saved.saveModel).toHaveBeenCalledExactlyOnceWith({
      ...handAdded,
      cost: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 },
    });
  });
});

describe("one row per model ID (MIPI-205)", () => {
  const copy: Extract<ModelSetting, { kind: "custom" }> = {
    kind: "custom",
    provider: "opencode-go",
    id: "glm-5",
    name: "Added by hand",
    contextWindow: 128_000,
    maxTokens: 16_000,
    reasoning: false,
    input: ["text"],
  };
  const cost = { input: 9, output: 8, cacheRead: 7, cacheWrite: 6 };
  const base = withCatalog.providerConfig!;
  /** Go with `chosenModels` (its whole catalog without) and the owner's own `models` on it. */
  const go = (
    chosenModels: readonly string[] | undefined,
    models: readonly ModelSetting[],
    more: Partial<ModelOptions> = {},
  ): ModelOptions => ({
    ...withCatalog,
    ...more,
    providerConfig: {
      providers: [
        ...options.providerConfig!.providers,
        {
          kind: "builtin",
          id: "opencode-go",
          enabled: true,
          ...(chosenModels === undefined ? {} : { chosenModels }),
        },
      ],
      models: [...base.models, ...models],
    },
  });
  const inCatalog: DiscoveredModel = { ...fallback("glm-5"), name: "GLM 5", inCatalog: true };
  const finding = (...models: DiscoveredModel[]) =>
    keys({ discover: vi.fn(async () => ({ status: "ok" as const, checkedAt: 0, models })) });
  const available = async () => {
    click(button("Fetch available models"));
    await settle();
  };
  const goBack = () => click(top().querySelector("button.ui-back")!);

  it.each([
    ["chosen", ["deepseek", "glm-5"]],
    ["the whole catalog", undefined],
  ])("shows the catalog's row for a saved copy: %s", (_case, chosen) => {
    provider("opencode-go", { actions: actions(), keys: keys(), options: go(chosen, [copy]) });
    expect(listed()).toEqual(["opencode-go/deepseek", "opencode-go/glm-5"]);
    expect(button("GLM 5").textContent).toContain("200,000 context");
    // A copy without a price does nothing, so the row is an ordinary catalog model's.
    click(button("GLM 5"));
    click(button("Fine-tune"));
    expect(field("Context window (tokens)").value).toBe("200000");
  });

  it("offers only the price of a copy that has one, and keeps the copy when it is saved", async () => {
    const saved = actions();
    provider("opencode-go", {
      actions: saved,
      keys: keys(),
      options: go(["deepseek", "glm-5"], [{ ...copy, cost }]),
    });
    click(button("GLM 5"));
    expect(field("Display name").readOnly).toBe(true);
    click(button("Fine-tune"));
    await settle();
    expect(top().querySelector('input[aria-label="Context window (tokens)"]')).toBeNull();
    const pricing = [...top().querySelectorAll<HTMLInputElement>('input[inputmode="decimal"]')];
    expect(pricing.map((input) => input.value)).toEqual(["9", "8", "7", "6"]);
    type(pricing[0]!, "1");
    click(button("Done"));
    click(button("Save"));
    await settle();
    click(button("Save"));
    await settle();
    expect(alert()).toBeUndefined();
    expect(saved.saveModel).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ kind: "custom", id: "glm-5", cost: { ...cost, input: 1 } }),
    );
  });

  it("shows the catalog's thinking on a priced copy's page, not the copy's own", () => {
    const glm = withCatalog.models.find(({ id }) => id === "glm-5")!;
    provider("opencode-go", {
      actions: actions(),
      keys: keys(),
      options: go(
        ["deepseek", "glm-5"],
        [{ ...copy, cost, reasoning: true, supportedThinkingLevels: ["low", "max"] }],
        {
          models: [
            ...withCatalog.models.filter(({ id }) => id !== "glm-5"),
            { ...glm, reasoning: false, supportedThinkingLevels: ["off"] },
          ],
        },
      ),
    });
    click(button("GLM 5"));
    expect(button("Fine-tune").textContent).toContain("Effort: Off");
    expect(button("Fine-tune").textContent).not.toContain("Low");
  });

  it("unticks both the chosen row and its copy, and ticks them back as they were", async () => {
    const saved = actions();
    provider("opencode-go", {
      actions: saved,
      keys: finding(inCatalog),
      options: go(["deepseek", "glm-5"], [copy]),
    });
    await available();
    expect(check("GLM 5").checked).toBe(true);
    act(() => check("GLM 5").click());
    expect(check("GLM 5").checked).toBe(false);
    act(() => check("GLM 5").click());
    expect(check("GLM 5").checked).toBe(true);
    act(() => check("GLM 5").click());
    goBack();
    expect(listed()).toEqual(["opencode-go/deepseek"]);
    click(button("Save"));
    await settle();
    expect(saved.saveProvider).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ chosenModels: ["deepseek"] }),
      expect.anything(),
    );
    expect(saved.deleteModel).toHaveBeenCalledExactlyOnceWith("opencode-go", "glm-5");
  });

  it("shows a copy that isn't chosen as ticked, and ticking it back doesn't choose the catalog's too", async () => {
    const saved = actions();
    provider("opencode-go", {
      actions: saved,
      keys: finding(inCatalog),
      options: go(["deepseek"], [copy]),
    });
    await available();
    expect(check("GLM 5").checked).toBe(true);
    act(() => check("GLM 5").click());
    expect(check("GLM 5").checked).toBe(false);
    act(() => check("GLM 5").click());
    expect(check("GLM 5").checked).toBe(true);
    goBack();
    click(button("Save"));
    await settle();
    expect(saved.saveProvider).not.toHaveBeenCalled();
    expect(saved.saveModel).not.toHaveBeenCalled();
    expect(saved.deleteModel).not.toHaveBeenCalled();
  });

  describe("a model the provider no longer serves", () => {
    const withdrawn = { ...copy, id: "ember-free", name: "Ember Free" };
    /** `savant-free` is chosen and `ember-free` is the owner's own; the live list has neither. */
    const shown = (checked: boolean) =>
      go(["deepseek", "savant-free"], [withdrawn], {
        providers: withCatalog.providers.map((choice) =>
          choice.id === "opencode-go" && checked ? { ...choice, liveModelsChecked: true } : choice,
        ),
      });
    const flagged = () =>
      [...document.querySelectorAll("[data-model]")]
        .filter((row) => row.textContent?.includes("No longer offered"))
        .map((row) => row.getAttribute("data-model"));

    it("is flagged only when the agent read the provider's list", () => {
      const read = provider("opencode-go", {
        actions: actions(),
        keys: keys(),
        options: shown(true),
      });
      expect(flagged()).toEqual(["opencode-go/savant-free", "opencode-go/ember-free"]);
      click(button("savant-free"));
      expect(top().textContent).toContain("OpenCode Go no longer offers this model");
      read.unmount();
      provider("opencode-go", { actions: actions(), keys: keys(), options: shown(false) });
      expect(flagged()).toEqual([]);
    });

    it("says so on its page even when both its limits were overridden", () => {
      const limits: ModelSetting = {
        kind: "override",
        provider: "opencode-go",
        modelId: "savant-free",
        contextWindow: 64_000,
        maxTokens: 8_000,
      };
      const base = shown(true);
      provider("opencode-go", {
        actions: actions(),
        keys: keys(),
        options: {
          ...base,
          providerConfig: {
            ...base.providerConfig!,
            models: [...base.providerConfig!.models, limits],
          },
        },
      });
      click(button("savant-free"));
      expect(top().textContent).toContain("OpenCode Go no longer offers this model");
      expect(top().textContent).not.toContain("Fine-tune");
      expect(button("Remove model")).toBeDefined();
    });

    it("isn't flagged when it was only just staged, or a newer fetch has it", async () => {
      provider("opencode-go", {
        actions: actions(),
        options: shown(true),
        keys: finding({ ...fallback("brand-new"), name: "Brand new" }, fallback("ember-free")),
      });
      await available();
      act(() => check("Brand new").click());
      goBack();
      expect(listed()).toContain("opencode-go/brand-new");
      expect(flagged()).toEqual(["opencode-go/savant-free"]);
    });

    it("goes with Remove, staged until Save", async () => {
      const saved = actions();
      provider("opencode-go", { actions: saved, keys: keys(), options: shown(true) });
      expect(button("Save").disabled).toBe(true);
      const remove = (name: string) =>
        click(top().querySelector<HTMLButtonElement>(`button[aria-label="Remove ${name}"]`)!);
      remove("savant-free");
      remove("Ember Free");
      expect(listed()).toEqual(["opencode-go/deepseek"]);
      expect(saved.saveProvider).not.toHaveBeenCalled();
      expect(saved.deleteModel).not.toHaveBeenCalled();
      click(button("Save"));
      await settle();
      expect(saved.saveProvider).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ chosenModels: ["deepseek"] }),
        expect.anything(),
      );
      expect(saved.deleteModel).toHaveBeenCalledExactlyOnceWith("opencode-go", "ember-free");
    });
  });
});
