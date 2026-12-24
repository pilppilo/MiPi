import { describe, expect, it, vi } from "vitest";
import type { ModelSetting, ProviderSetting } from "../src/protocol.ts";
import {
  applyProviderSteps,
  planProviderApply,
  providerModelChanges,
  revisePendingModel,
  staleResume,
  type ProviderApplyDraft,
} from "../src/client/provider-apply.ts";

import { builtinProviderDraft } from "../src/client/models-settings.ts";

const prior = { kind: "builtin", id: "opencode-go", enabled: true } satisfies ProviderSetting;
const moved = { ...prior, baseUrl: "https://proxy.example/v1" };
const draft = (changes: Partial<ProviderApplyDraft> = {}): ProviderApplyDraft => ({
  provider: moved,
  prior,
  key: "a-test-key",
  locked: false,
  hadVaultKey: false,
  removeKey: false,
  models: [],
  ...changes,
});

function fixture() {
  return {
    saveProvider: vi.fn(async (_setting: ProviderSetting) => ({ ok: true as const })),
    saveKey: vi.fn(async (_id: string, _key: string) => undefined),
    removeKey: vi.fn(async (_id: string) => undefined),
    saveModel: vi.fn(async () => ({ ok: true as const })),
    deleteModel: vi.fn(async () => ({ ok: true as const })),
  };
}

describe("provider editor Apply", () => {
  it("blocks a move before any write if the Vault is locked or the replacement key is missing", () => {
    expect(() => planProviderApply(draft({ locked: true }))).toThrow("Vault is locked");
    expect(() => planProviderApply(draft({ key: "" }))).toThrow("replacement Vault key");
  });

  it("requires an override key on Add even when a shipped env binding exists", () => {
    expect(() =>
      planProviderApply(draft({ prior: undefined, key: "", shippedEnvKey: true })),
    ).toThrow("replacement Vault key");
    expect(planProviderApply(draft({ prior: undefined })).map((step) => step.kind)).toEqual([
      "provider",
      "key",
      "provider",
    ]);
  });

  it("allows a move that leaves the provider disabled without a key, even while locked", () => {
    const provider = { ...moved, enabled: false };
    expect(planProviderApply(draft({ provider, key: "", locked: true }))).toEqual([
      { kind: "provider", setting: provider },
    ]);
  });

  it("requires replacement auth when moving back to the shipped endpoint", () => {
    const changes = { provider: prior, prior: moved, key: "", hadVaultKey: true };
    expect(() => planProviderApply(draft(changes))).toThrow("replacement Vault key");
    expect(planProviderApply(draft({ ...changes, shippedEnvKey: true }))).toEqual([
      { kind: "provider", setting: prior },
    ]);
    expect(() => planProviderApply(draft({ key: "", shippedEnvKey: true }))).toThrow(
      "replacement Vault key",
    );
  });

  it.each([false, true])(
    "saves custom provider settings before the key (editing: %s)",
    async (editing) => {
      const provider = {
        kind: "custom",
        id: "gateway",
        name: "Gateway",
        api: "openai-completions",
        enabled: true,
        baseUrl: "https://gateway.example/v1",
      } satisfies ProviderSetting;
      const steps = planProviderApply(
        draft({ provider, prior: editing ? { ...provider, name: "Old" } : undefined }),
      );
      const actions = fixture();
      expect(await applyProviderSteps(actions, provider.id, steps, "a-test-key")).toEqual({
        completed: 2,
      });
      expect(actions.saveProvider).toHaveBeenCalledWith(provider);
      expect(actions.saveProvider.mock.invocationCallOrder[0]).toBeLessThan(
        actions.saveKey.mock.invocationCallOrder[0]!,
      );
    },
  );

  it("keeps unedited OpenCode Go models implicit and cleans up existing overrides when deselected", async () => {
    expect(builtinProviderDraft(prior.id, true, "", undefined)).not.toHaveProperty("chosenModels");
    const provider = builtinProviderDraft(prior.id, true, "", ["kept"]);
    const override = (modelId: string) => ({
      kind: "override" as const,
      provider: prior.id,
      modelId,
      maxTokens: 1,
    });
    const models = providerModelChanges(
      [override("removed"), override("kept")],
      new Map([["uncommitted", override("uncommitted")]]),
      provider.chosenModels,
    );
    const steps = planProviderApply(draft({ provider, key: "", models }));
    const actions = fixture();
    await applyProviderSteps(actions, prior.id, steps, "");
    expect(actions.saveProvider).toHaveBeenCalledWith(provider);
    expect(actions.deleteModel).toHaveBeenCalledExactlyOnceWith(prior.id, "removed");
    expect(actions.saveModel).not.toHaveBeenCalled();
  });

  it("removes a custom copy without unchoosing the catalog model with its ID (MIPI-205)", () => {
    const copy = (id: string, cost?: Extract<ModelSetting, { kind: "custom" }>["cost"]) => ({
      kind: "custom" as const,
      provider: prior.id,
      id,
      name: id,
      contextWindow: 1000,
      maxTokens: 100,
      reasoning: false,
      input: ["text" as const],
      ...(cost === undefined ? {} : { cost }),
    });
    const cost = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
    const originals = [copy("chosen"), copy("priced", cost), copy("gone")];
    const staged = new Map(originals.map(({ id }) => [id, null]));
    expect(providerModelChanges(originals, staged, ["chosen", "priced"])).toEqual([
      // The copy itself has no effect: only its price has to go.
      { kind: "save", model: copy("priced") },
      { kind: "delete", id: "gone" },
    ]);
  });

  it("leaves an existing model selection out of provider-only saves", async () => {
    const original = { ...prior, chosenModels: ["before the other tab saved"] };
    const unchanged = builtinProviderDraft(prior.id, true, "", undefined);
    expect(planProviderApply(draft({ prior: original, provider: unchanged, key: "" }))).toEqual([]);

    const disabled = builtinProviderDraft(prior.id, false, "", undefined);
    const steps = planProviderApply(draft({ prior: original, provider: disabled, key: "" }));
    const actions = fixture();
    await applyProviderSteps(actions, prior.id, steps, "");
    expect(actions.saveProvider).toHaveBeenCalledExactlyOnceWith({ ...prior, enabled: false });
    expect(actions.saveProvider.mock.calls[0]?.[0]).not.toHaveProperty("chosenModels");
  });

  it("sends an explicit empty model selection when the owner clears the list", () => {
    const provider = builtinProviderDraft(prior.id, true, "", []);
    expect(
      planProviderApply(draft({ prior: { ...prior, chosenModels: ["one"] }, provider, key: "" })),
    ).toEqual([{ kind: "provider", setting: { ...prior, chosenModels: [] } }]);
  });

  it("repairs or discards a refused model change without replaying the provider write", async () => {
    const bad = {
      kind: "override",
      provider: prior.id,
      modelId: "one",
      maxTokens: 1,
    } satisfies ModelSetting;
    const good = { ...bad, maxTokens: 256 };
    const provider = { ...prior, chosenModels: ["one"] };
    const steps = planProviderApply(
      draft({ provider, key: "", models: [{ kind: "save", model: bad }] }),
    );
    const saveModel = vi.fn(async (model: ModelSetting) =>
      model === bad ? { ok: false as const, message: "Model refused" } : { ok: true as const },
    );
    const actions = { ...fixture(), saveModel };
    const result = await applyProviderSteps(actions, prior.id, steps, "");
    expect(result).toEqual({ completed: 1, error: "Model refused" });
    const pending = steps.slice(result.completed);
    expect(revisePendingModel(pending, "one", null)).toEqual([]);
    expect(
      await applyProviderSteps(actions, prior.id, revisePendingModel(pending, "one", good), ""),
    ).toEqual({ completed: 1 });
    expect(actions.saveProvider).toHaveBeenCalledExactlyOnceWith(provider);
    expect(saveModel.mock.calls).toEqual([[bad], [good]]);
  });

  it("disables the moved endpoint before saving its key and retries only unfinished steps", async () => {
    const disabledMove = { ...moved, enabled: false };
    const actions = {
      ...fixture(),
      saveProvider: vi.fn(async (setting: ProviderSetting, _expected?: ProviderSetting | null) => ({
        ok: true as const,
        providerSetting: setting,
      })),
    };
    const steps = planProviderApply(draft());
    actions.saveKey.mockRejectedValueOnce(new Error("Key write failed"));
    const failure = await applyProviderSteps(actions, prior.id, steps, "a-test-key", prior);
    expect(failure).toEqual({
      completed: 1,
      error: "Key write failed",
      expectedProvider: disabledMove,
    });
    expect(actions.saveProvider.mock.calls).toEqual([[disabledMove, prior]]);
    expect(actions.saveProvider.mock.invocationCallOrder[0]).toBeLessThan(
      actions.saveKey.mock.invocationCallOrder[0]!,
    );

    const pending = steps.slice(failure.completed);
    expect(await applyProviderSteps(actions, prior.id, pending, "")).toEqual({
      completed: 0,
      error: "Re-enter the API key to continue.",
    });
    expect(actions.saveKey).toHaveBeenCalledTimes(1);
    expect(
      await applyProviderSteps(
        actions,
        prior.id,
        pending,
        "a-new-test-key",
        failure.expectedProvider,
      ),
    ).toEqual({
      completed: 2,
      expectedProvider: moved,
    });
    expect(actions.saveKey).toHaveBeenLastCalledWith(prior.id, "a-new-test-key", disabledMove);
    expect(actions.saveProvider.mock.calls[1]).toEqual([moved, disabledMove]);
    expect(actions.saveKey.mock.invocationCallOrder[1]).toBeLessThan(
      actions.saveProvider.mock.invocationCallOrder[1]!,
    );
  });

  it("runs only key removal for a recovery Apply even while locked", async () => {
    const actions = fixture();
    const steps = planProviderApply(
      draft({ provider: prior, key: "", locked: true, removeKey: true }),
    );
    expect(await applyProviderSteps(actions, prior.id, steps, "")).toEqual({ completed: 1 });
    expect(actions.removeKey).toHaveBeenCalledWith(prior.id);
    expect(actions.saveProvider).not.toHaveBeenCalled();
  });

  it("refuses a stale retry of key removal and model writes after another editor saved", async () => {
    const changed = { ...prior, chosenModels: ["one"] };
    const actions = {
      ...fixture(),
      saveProvider: vi.fn(async (setting: ProviderSetting, _expected?: ProviderSetting | null) => ({
        ok: true as const,
        providerSetting: setting,
      })),
    };
    const model = {
      kind: "override",
      provider: prior.id,
      modelId: "one",
      contextWindow: 1_000,
    } satisfies ModelSetting;
    const steps = planProviderApply(
      draft({
        provider: changed,
        key: "",
        removeKey: true,
        models: [{ kind: "save", model }],
      }),
    );
    actions.removeKey.mockRejectedValueOnce(new Error("Network error"));
    const failure = await applyProviderSteps(actions, prior.id, steps, "", prior);
    expect(failure).toEqual({ completed: 1, error: "Network error", expectedProvider: changed });
    const pending = steps.slice(failure.completed);
    expect(pending.map((step) => step.kind)).toEqual(["remove-key", "model"]);

    // Another tab moved the endpoint (and saved a new key there): the retry must not run.
    const otherTab = { ...changed, baseUrl: "https://other.example/v1" };
    expect(staleResume(otherTab, failure.expectedProvider)).toBe(true);
    expect(staleResume(null, failure.expectedProvider)).toBe(true);
    expect(staleResume({ ...changed, chosenModels: ["two"] }, failure.expectedProvider)).toBe(true);

    // Nothing changed elsewhere: the same editor resumes, removing the key and saving the model once.
    expect(staleResume({ ...changed }, failure.expectedProvider)).toBe(false);
    expect(staleResume(otherTab, undefined)).toBe(false);
    expect(
      await applyProviderSteps(actions, prior.id, pending, "", failure.expectedProvider),
    ).toEqual({ completed: 2, expectedProvider: changed });
    expect(actions.removeKey).toHaveBeenCalledTimes(2);
    expect(actions.saveModel).toHaveBeenCalledExactlyOnceWith(model);
    expect(actions.saveProvider).toHaveBeenCalledTimes(1);
  });

  it("saves changes to the enabled provider before removing its key", async () => {
    const actions = fixture();
    const changed = { ...prior, chosenModels: ["one"] };
    const steps = planProviderApply(draft({ provider: changed, key: "", removeKey: true }));
    await applyProviderSteps(actions, prior.id, steps, "");
    expect(actions.saveProvider).toHaveBeenCalledWith(changed);
    expect(actions.saveProvider.mock.invocationCallOrder[0]).toBeLessThan(
      actions.removeKey.mock.invocationCallOrder[0]!,
    );
  });

  it("uses a new key for built-in Add and removes it if the provider save is refused", async () => {
    const actions = fixture();
    const refused = vi.fn(async () => ({ ok: false as const, message: "Provider refused" }));
    const steps = planProviderApply(draft({ provider: prior, prior: undefined }));
    expect(
      await applyProviderSteps(
        { ...actions, saveProvider: refused },
        prior.id,
        steps,
        "a-test-key",
      ),
    ).toEqual({
      completed: 0,
      error: "Provider refused",
      rolledBackKey: true,
    });
    expect(actions.saveKey.mock.invocationCallOrder[0]).toBeLessThan(
      refused.mock.invocationCallOrder[0]!,
    );
    expect(actions.removeKey.mock.invocationCallOrder[0]).toBeGreaterThan(
      refused.mock.invocationCallOrder[0]!,
    );
  });
});
