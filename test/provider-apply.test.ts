import { describe, expect, it, vi } from "vitest";
import type { ProviderSetting } from "../src/protocol.ts";
import {
  applyProviderSteps,
  planProviderApply,
  type ProviderApplyDraft,
} from "../src/client/provider-apply.ts";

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

  it("disables the moved endpoint before saving its key and retries only unfinished steps", async () => {
    const actions = fixture();
    const steps = planProviderApply(draft());
    actions.saveKey.mockRejectedValueOnce(new Error("Key write failed"));
    const failure = await applyProviderSteps(actions, prior.id, steps, "a-test-key");
    expect(failure).toEqual({ completed: 1, error: "Key write failed" });
    expect(actions.saveProvider.mock.calls).toEqual([[{ ...moved, enabled: false }]]);
    expect(actions.saveProvider.mock.invocationCallOrder[0]).toBeLessThan(
      actions.saveKey.mock.invocationCallOrder[0]!,
    );

    expect(
      await applyProviderSteps(actions, prior.id, steps.slice(failure.completed), "a-new-test-key"),
    ).toEqual({ completed: 2 });
    expect(actions.saveProvider.mock.calls[1]).toEqual([moved]);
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
    });
    expect(actions.saveKey.mock.invocationCallOrder[0]).toBeLessThan(
      refused.mock.invocationCallOrder[0]!,
    );
    expect(actions.removeKey.mock.invocationCallOrder[0]).toBeGreaterThan(
      refused.mock.invocationCallOrder[0]!,
    );
  });
});
