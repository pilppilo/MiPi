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
import type { DiscoveredModel, ModelOptions } from "../src/protocol.ts";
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

describe("Review refreshed model efforts", () => {
  const publishedEfforts = {
    off: null,
    minimal: null,
    low: "low",
    medium: null,
    high: "high",
    xhigh: null,
    max: "max",
  } as const;
  for (const builtIn of [true, false]) {
    it(
      "stages only accepted efforts without replacing " +
        (builtIn ? "catalog limits" : "custom settings"),
      async () => {
        const id = builtIn ? "deepseek" : "big/model";
        const providerId = builtIn ? "opencode-go" : "gateway";
        const original = builtIn
          ? {
              kind: "override" as const,
              provider: providerId,
              modelId: id,
              maxTokens: 4500,
              thinkingLevelMap: { low: "light" },
            }
          : options.providerConfig!.models[0]!;
        const saved = actions();
        const api = keys({
          discover: vi.fn(async () => ({
            status: "ok" as const,
            checkedAt: 0,
            models: [{ ...fallback(id), inCatalog: builtIn, reasoning: true, publishedEfforts }],
          })),
        });
        provider(providerId, {
          actions: saved,
          keys: api,
          options: {
            ...options,
            providerConfig: { ...options.providerConfig!, models: [original] },
          },
        });
        click(button("Fetch available models"));
        await settle();
        expect(top().textContent).toContain("Low, High, Max");
        expect(saved.saveModel).not.toHaveBeenCalled();
        click(button("Use provider efforts"));
        expect(top().textContent).not.toContain("Use provider efforts");
        expect(saved.saveModel).not.toHaveBeenCalled();
        click(top().querySelector("button.ui-back")!);
        expect(top().querySelector("[data-model]")!.textContent).toContain("Low, High, Max");
        click(button("Save"));
        await settle();
        expect(saved.saveModel).toHaveBeenCalledWith(
          builtIn
            ? { ...original, thinkingLevelMap: { ...publishedEfforts, low: "light" } }
            : { ...original, reasoning: true, supportedThinkingLevels: ["low", "high", "max"] },
        );
        expect(api.save).not.toHaveBeenCalled();
        expect(saved.deleteModel).not.toHaveBeenCalled();
      },
    );
  }
});

describe("Handling a custom model with a shipped ID", () => {
  const id = "deepseek";
  const providerId = "opencode-go";
  const original = {
    kind: "custom",
    provider: providerId,
    id,
    name: "My Flash",
    reasoning: true,
    supportedThinkingLevels: ["high"],
    contextWindow: 64000,
    maxTokens: 8000,
    input: ["text"],
  } as const;
  const opts = (explicit: boolean): ModelOptions => ({
    ...options,
    models: options.models.map((model) =>
      model.id === id
        ? { ...model, name: original.name, source: "custom", supportedThinkingLevels: ["high"] }
        : model,
    ),
    providerConfig: {
      providers: [
        {
          kind: "builtin",
          id: providerId,
          enabled: true,
          ...(explicit ? { chosenModels: [id] } : {}),
        },
      ],
      models: [original],
    },
  });
  const live = () =>
    keys({
      discover: vi.fn(async () => ({
        status: "ok" as const,
        checkedAt: 0,
        models: [
          {
            ...fallback(id),
            name: "Provider Flash",
            inCatalog: true,
            reasoning: true,
            publishedEfforts: {
              off: null,
              minimal: null,
              low: "low",
              medium: null,
              high: "high",
              xhigh: null,
              max: "max",
            },
          },
        ],
      })),
    });
  for (const explicit of [true, false]) {
    it(`restores a staged edit after uncheck and recheck (${explicit ? "explicit" : "implicit"})`, async () => {
      const save = actions();
      provider(providerId, { actions: save, keys: live(), options: opts(explicit) });
      expect(listed().filter((key) => key === providerId + "/" + id)).toHaveLength(1);
      click(button("Fetch available models"));
      await settle();
      click(button("Use provider efforts"));
      const tick = check("Provider Flash");
      expect(tick.checked).toBe(true);
      act(() => tick.click());
      expect(check("Provider Flash").checked).toBe(false);
      act(() => check("Provider Flash").click());
      expect(check("Provider Flash").checked).toBe(true);
      expect(check("Provider Flash").closest("label")?.textContent).toContain("Low, High, Max");
      click(top().querySelector("button.ui-back")!);
      click(button("Save"));
      await settle();
      expect(save.saveModel).toHaveBeenCalledWith({
        ...original,
        supportedThinkingLevels: ["low", "high", "max"],
      });
      expect(save.deleteModel).not.toHaveBeenCalled();
    });
  }
  it("re-adds an ID just removed from a selected custom row by typing it", async () => {
    const save = actions();
    provider(providerId, { actions: save, keys: live(), options: opts(true) });
    click(button("My Flash"));
    click(button("Remove model"));
    click(top().querySelector('[role="alertdialog"] button:last-child')!);
    await settle();
    expect(listed()).not.toContain(providerId + "/" + id);
    click(button("Add model"));
    type(field("Model id"), id);
    click(button("Add"));
    await settle();
    expect(listed().filter((key) => key === providerId + "/" + id)).toHaveLength(1);
    click(button("Save"));
    await settle();
    expect(save.saveModel).toHaveBeenCalledWith(original);
    expect(save.deleteModel).not.toHaveBeenCalled();
  });
});

it("shows the effective catalog efforts before selecting a new row without applying a hidden update", async () => {
  const save = actions();
  provider("opencode-go", {
    actions: save,
    options: withCatalog,
    keys: keys({
      discover: vi.fn(async () => ({
        status: "ok" as const,
        checkedAt: 0,
        models: [
          {
            ...fallback("glm-5"),
            name: "GLM 5",
            inCatalog: true,
            reasoning: true,
            supportedThinkingLevels: ["off", "high"],
            publishedEfforts: {
              off: null,
              minimal: null,
              low: "low",
              medium: null,
              high: "high",
              xhigh: null,
              max: "max",
            },
          },
        ],
      })),
    }),
  });
  click(button("Fetch available models"));
  await settle();
  expect(check("GLM 5").closest("label")?.textContent).toContain("Effort: Off, High");
  expect(top().textContent).not.toContain("Low, High, Max");
  act(() => check("GLM 5").click());
  expect(check("GLM 5").closest("label")?.textContent).toContain("Effort: Off, High");
  expect(button("Use provider efforts").textContent).toContain("Low, High, Max");
  click(top().querySelector("button.ui-back")!);
  click(button("Save"));
  await settle();
  expect(save.saveProvider).toHaveBeenCalledWith(
    expect.objectContaining({ chosenModels: ["deepseek", "glm-5"] }),
    expect.anything(),
  );
  expect(save.saveModel).not.toHaveBeenCalled();
});

it("does not restore a removed model under the old ID when renaming a new custom provider", async () => {
  const save = actions();
  provider("foo", {
    actions: save,
    keys: keys({
      discover: vi.fn(async () => ({
        status: "ok" as const,
        checkedAt: 0,
        models: [fallback("m1")],
      })),
    }),
  });
  type(field("Provider ID"), "foo");
  type(top().querySelector<HTMLInputElement>('input[placeholder="My gateway"]')!, "My gateway");
  click(button("Connection"));
  type(field("Base URL"), "https://proxy.example/v1");
  click(top().querySelector("button.ui-back")!);
  click(button("Fetch available models"));
  await settle();
  act(() => check("m1").click());
  act(() => check("m1").click());
  expect(check("m1").checked).toBe(false);
  click(top().querySelector("button.ui-back")!);

  type(field("Provider ID"), "bar");
  click(button("Fetch available models"));
  await settle();
  act(() => check("m1").click());
  click(top().querySelector("button.ui-back")!);
  click(button("Save"));
  await settle();
  expect(save.saveProvider).toHaveBeenCalledWith(expect.objectContaining({ id: "bar" }), null);
  expect(save.saveModel).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ id: "m1", provider: "bar" }),
  );
});
