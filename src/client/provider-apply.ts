import {
  PROVIDER_SETTINGS_CHANGED,
  sameProviderSettings,
  type ModelSetting,
  type ProviderSetting,
} from "../protocol.ts";
import { modelSettingId } from "./models-settings.ts";
import type { MutationResult } from "./session/session-client.ts";

type ModelChange =
  | { readonly kind: "save"; readonly model: ModelSetting }
  | { readonly kind: "delete"; readonly id: string };

export interface ProviderApplyDraft {
  readonly provider: ProviderSetting;
  /** The previously committed setting. An implicit default-on provider is normalized by the editor. */
  readonly prior: ProviderSetting | undefined;
  readonly hadVaultKey: boolean;
  readonly shippedEnvKey?: boolean;
  readonly locked: boolean;
  readonly key: string;
  readonly removeKey: boolean;
  readonly models: readonly ModelChange[];
}

interface ProviderApplyActions {
  readonly saveProvider: (
    setting: ProviderSetting,
    expected?: ProviderSetting | null,
  ) => Promise<MutationResult>;
  readonly saveKey: (id: string, key: string, expected?: ProviderSetting | null) => Promise<void>;
  readonly removeKey: (id: string) => Promise<void>;
  readonly saveModel: (model: ModelSetting) => Promise<MutationResult>;
  readonly deleteModel: (provider: string, model: string) => Promise<MutationResult>;
}

export type ProviderApplyStep =
  | { readonly kind: "provider"; readonly setting: ProviderSetting }
  | { readonly kind: "key"; readonly rollbackOnRefusal: boolean }
  | { readonly kind: "remove-key" }
  | { readonly kind: "model"; readonly change: ModelChange };

function sameProvider(left: ProviderSetting | undefined, right: ProviderSetting): boolean {
  return sameProviderSettings(
    left ?? null,
    right,
    right.kind === "builtin" && right.chosenModels === undefined,
  );
}

export function planProviderApply(draft: ProviderApplyDraft): readonly ProviderApplyStep[] {
  const { provider, prior, key, locked, removeKey, models } = draft;
  const steps: ProviderApplyStep[] = [];
  const moving =
    prior?.kind === "builtin" && provider.kind === "builtin" && prior.baseUrl !== provider.baseUrl;
  const addingOverride =
    prior === undefined && provider.kind === "builtin" && provider.baseUrl !== undefined;
  const keyFirst =
    provider.kind === "builtin" &&
    !addingOverride &&
    (prior === undefined || (!moving && !prior.enabled && provider.enabled && !draft.hadVaultKey));
  if (key !== "" && locked) throw new Error("The Vault is locked. Open it to save a key.");
  if (
    (moving || addingOverride) &&
    provider.enabled &&
    key === "" &&
    (provider.baseUrl !== undefined || !draft.shippedEnvKey)
  ) {
    throw new Error("Enter a replacement Vault key before moving an enabled provider.");
  }

  const writeKey = { kind: "key", rollbackOnRefusal: keyFirst && !draft.hadVaultKey } as const;
  if (keyFirst && key !== "") steps.push(writeKey);
  if ((moving || addingOverride) && key !== "") {
    steps.push({ kind: "provider", setting: { ...provider, enabled: false } }, writeKey);
    if (provider.enabled) steps.push({ kind: "provider", setting: provider });
  } else {
    if (!sameProvider(prior, provider)) {
      steps.push({ kind: "provider", setting: provider });
    }
    if (!keyFirst && key !== "") steps.push(writeKey);
  }
  if (removeKey) steps.push({ kind: "remove-key" });
  for (const change of models) steps.push({ kind: "model", change });
  return steps;
}

export function providerModelChanges(
  originals: readonly ModelSetting[],
  staged: ReadonlyMap<string, ModelSetting | null>,
  chosen: readonly string[] | undefined,
): ModelChange[] {
  const changes = new Map(staged);
  const originalIds = new Set(originals.map(modelSettingId));
  const overrides = new Set(
    originals.filter((model) => model.kind === "override").map(modelSettingId),
  );
  if (chosen !== undefined) {
    const picked = new Set(chosen);
    for (const [id, model] of changes) {
      if (model?.kind === "override" && !picked.has(id)) changes.delete(id);
    }
    for (const id of overrides) {
      if (!picked.has(id)) changes.set(id, null);
    }
    // A custom copy removed while its catalog row is chosen (MIPI-205): deleting the ID would unchoose the row too. The
    // agent ignores such a copy but for its price, so only the price goes.
    for (const model of originals) {
      if (model.kind !== "custom" || changes.get(model.id) !== null || !picked.has(model.id))
        continue;
      const { cost, ...unpriced } = model;
      if (cost === undefined) changes.delete(model.id);
      else changes.set(model.id, unpriced);
    }
  }
  return [...changes].flatMap<ModelChange>(([id, model]) =>
    model !== null
      ? [{ kind: "save", model }]
      : originalIds.has(id)
        ? [{ kind: "delete", id }]
        : [],
  );
}

/** Change a refused model write without replaying any of the completed steps. */
export function revisePendingModel(
  steps: readonly ProviderApplyStep[],
  id: string,
  model: ModelSetting | null,
): readonly ProviderApplyStep[] {
  return steps.flatMap<ProviderApplyStep>((step) => {
    if (
      step.kind !== "model" ||
      step.change.kind !== "save" ||
      modelSettingId(step.change.model) !== id
    )
      return [step];
    return model === null ? [] : [{ kind: "model", change: { kind: "save", model } }];
  });
}

export function providerStepLabel(step: ProviderApplyStep): string {
  switch (step.kind) {
    case "provider":
      return step.setting.enabled ? "save enabled provider" : "save disabled provider";
    case "key":
      return "save Vault key";
    case "remove-key":
      return "remove Vault key";
    case "model":
      return step.change.kind === "save"
        ? "save " + modelSettingId(step.change.model)
        : "remove " + step.change.id;
    default: {
      const exhaustive: never = step;
      return exhaustive;
    }
  }
}

/**
 * Whether a resumed Apply must stop because the provider changed since its completed steps ran. Key removal is
 * bodyless (locked-Vault recovery) and model writes carry no provider guard, so the server can't refuse them for
 * a stale editor. The editor checks before it retries. Uses the same strict comparison as the server.
 */
export function staleResume(
  current: ProviderSetting | null,
  expected: ProviderSetting | null | undefined,
): boolean {
  return expected !== undefined && !sameProviderSettings(current, expected);
}

/** Only the current invocation holds the secret. Pending steps are safe to retain after a failure. */
export async function applyProviderSteps(
  actions: ProviderApplyActions,
  id: string,
  steps: readonly ProviderApplyStep[],
  key: string,
  expected?: ProviderSetting | null,
): Promise<{
  readonly completed: number;
  readonly error?: string;
  readonly rolledBackKey?: true;
  readonly expectedProvider?: ProviderSetting | null;
}> {
  let completed = 0;
  const baseline = () => (expected === undefined ? {} : { expectedProvider: expected });
  for (const step of steps) {
    try {
      let result: MutationResult | undefined;
      switch (step.kind) {
        case "provider":
          result =
            expected === undefined
              ? await actions.saveProvider(step.setting)
              : await actions.saveProvider(step.setting, expected);
          if (result.ok && result.providerSetting !== undefined) expected = result.providerSetting;
          break;
        case "key":
          if (key === "") throw new Error("Re-enter the API key to continue.");
          if (expected === undefined) await actions.saveKey(id, key);
          else await actions.saveKey(id, key, expected);
          break;
        case "remove-key":
          await actions.removeKey(id);
          break;
        case "model":
          result =
            step.change.kind === "save"
              ? await actions.saveModel(step.change.model)
              : await actions.deleteModel(id, step.change.id);
          break;
        default: {
          const exhaustive: never = step;
          return exhaustive;
        }
      }
      if (result?.ok === false) {
        const previous = steps[completed - 1];
        if (
          step.kind === "provider" &&
          result.message !== PROVIDER_SETTINGS_CHANGED &&
          previous?.kind === "key" &&
          previous.rollbackOnRefusal
        ) {
          try {
            await actions.removeKey(id);
            return {
              completed: completed - 1,
              error: result.message,
              rolledBackKey: true,
              ...baseline(),
            };
          } catch {
            return {
              completed,
              error: result.message + " The new key could not be removed.",
              ...baseline(),
            };
          }
        }
        return { completed, error: result.message, ...baseline() };
      }
      completed += 1;
    } catch (failure) {
      return {
        completed,
        error: failure instanceof Error ? failure.message : String(failure),
        ...baseline(),
      };
    }
  }
  return { completed, ...baseline() };
}
