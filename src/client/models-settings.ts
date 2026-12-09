/**
 * What Settings → Models & Providers and a bot's details work out from `options.list` (COD-273): models grouped by
 * provider, the efforts a model takes, the provider rows with their key and on/off state, and the custom-model form's
 * check. Plain TypeScript, no React, so it is tested on its own. The agent checks everything again: these only keep a
 * form from sending what it would refuse, and say why in the owner's words.
 */
import {
  MODEL_THINKING_LEVELS,
  PROVIDER_APIS,
  DEFAULT_MODEL_CONTEXT_WINDOW,
  DEFAULT_MODEL_MAX_TOKENS,
  PROVIDER_ID,
  type CompactionPolicy,
  type ModelChoice,
  type ModelCostRates,
  type ModelOptions,
  type ModelProviderChoice,
  type ModelRef,
  type ModelSetting,
  type ModelThinkingLevel,
  type Options,
  type ProviderApi,
  type ProviderAuthSource,
  type ProviderDiscoverRequest,
  type ProviderSetting,
} from "../protocol.ts";

/** The provider-aware options of a current agent; undefined for an older one that sends model ids alone. */
export const modelOptions = (options: Options | undefined): ModelOptions | undefined =>
  options === undefined || typeof options.defaultModel === "string"
    ? undefined
    : (options as ModelOptions);

/** A model ref as one choice value. JSON, since a model id can hold a slash. */
export const modelKey = ({ provider, modelId }: ModelRef): string =>
  JSON.stringify([provider, modelId]);

export function parseModelKey(key: string): ModelRef | undefined {
  try {
    const value: unknown = JSON.parse(key);
    return Array.isArray(value) &&
      value.length === 2 &&
      typeof value[0] === "string" &&
      typeof value[1] === "string"
      ? { provider: value[0], modelId: value[1] }
      : undefined;
  } catch {
    return undefined;
  }
}

export const findModel = (
  options: ModelOptions,
  ref: ModelRef | undefined,
): ModelChoice | undefined =>
  ref === undefined
    ? undefined
    : options.models.find(({ provider, id }) => provider === ref.provider && id === ref.modelId);

export interface ModelGroup {
  readonly provider: string;
  readonly name: string;
  readonly models: readonly ModelChoice[];
}

/** The pickable models by provider, in the agent's provider order; a provider with no model is left out. */
export function groupModels(options: ModelOptions): ModelGroup[] {
  const names = new Map(options.providers.map(({ id, name }) => [id, name]));
  const groups = new Map<string, ModelChoice[]>();
  for (const provider of options.providers) groups.set(provider.id, []);
  for (const model of options.models) {
    const list = groups.get(model.provider) ?? [];
    list.push(model);
    groups.set(model.provider, list);
  }
  return [...groups].flatMap(([provider, models]) =>
    models.length === 0 ? [] : [{ provider, name: names.get(provider) ?? provider, models }],
  );
}

const EFFORT: Readonly<Record<ModelThinkingLevel, string>> = {
  off: "Off",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
};

/** A thinking effort as the pickers name it. */
export const effortName = (level: ModelThinkingLevel): string => EFFORT[level];

/** The efforts a model takes, weakest first; `off` alone for one that doesn't reason. */
export const effortLevels = (model: ModelChoice | undefined): readonly ModelThinkingLevel[] =>
  model === undefined || model.supportedThinkingLevels.length === 0
    ? ["off"]
    : MODEL_THINKING_LEVELS.filter((level) => model.supportedThinkingLevels.includes(level));

/** `level` if the model takes it, else the strongest it takes below it, else its weakest. As pi-ai clamps. */
export function clampEffort(
  model: ModelChoice | undefined,
  level: ModelThinkingLevel,
): ModelThinkingLevel {
  const levels = effortLevels(model);
  if (levels.includes(level)) return level;
  const wanted = MODEL_THINKING_LEVELS.indexOf(level);
  const below = levels.filter((candidate) => MODEL_THINKING_LEVELS.indexOf(candidate) < wanted);
  return below.at(-1) ?? levels[0]!;
}

const AUTH: Readonly<Record<ProviderAuthSource, string>> = {
  vault: "Vault key",
  env: "Env key",
  none: "Unconfigured",
};

export const authLabel = (source: ProviderAuthSource | undefined): string =>
  source === undefined ? "Key unknown" : AUTH[source];

/** One provider as Settings lists it. */
export interface ProviderRow {
  readonly id: string;
  readonly name: string;
  readonly kind: "builtin" | "custom";
  readonly enabled: boolean;
  readonly authSource: ProviderAuthSource | undefined;
  /** The owner's setting for it, if any: a built-in one without it is as pi-ai registers it. */
  readonly setting: ProviderSetting | undefined;
  /** The endpoint it calls, when known (MIPI-91). */
  readonly baseUrl: string | undefined;
  /** A custom provider's API; undefined for a built-in one, which speaks its catalog's. */
  readonly api: ProviderApi | undefined;
  /** How many of its models the pickers offer. */
  readonly modelCount: number;
  /**
   * On before any setting (OpenCode Go): deleting its setting is a reset. Undefined from an older agent that doesn't
   * say, where a built-in one is taken as default-on, as Settings treated every built-in provider before MIPI-91.
   */
  readonly defaultOn: boolean | undefined;
  /**
   * The agent deletes any provider outright, OpenCode Go and its key included (MIPI-93); such an agent reports each
   * provider's connection. False from an older one, which resets a default-on provider instead.
   */
  readonly deletesAny: boolean;
}

/** A provider has a key MiPi can use: one set in the lane's environment or saved in the Vault. */
export const hasKey = (source: ProviderAuthSource | undefined): boolean =>
  source === "env" || source === "vault";

/**
 * Deleting the row's setting removes the provider and its key. An older agent (before MIPI-93) instead puts a
 * default-on provider back as it ships.
 */
export const removesProvider = (row: ProviderRow): boolean =>
  row.kind === "custom" || row.deletesAny || row.defaultOn === false;

/**
 * Every provider the owner can manage: those on (the pickers' list), then the owner's custom providers that are off,
 * then the built-in providers a setting turned off, then built-in providers that are off but already have a key (an
 * env key in the lane, or one left in the Vault), so a connected provider is never hidden in the add form (MIPI-91).
 * Built-in providers never mentioned, off and without a key are offered by the add form, not listed, and so is a
 * built-in provider the owner removed (MIPI-93), even with an env key in the lane: it stays removed until added again.
 */
export function providerRows(options: ModelOptions): ProviderRow[] {
  const settings = new Map(
    (options.providerConfig?.providers ?? []).map((setting) => [setting.id, setting]),
  );
  const builtin = new Set((options.builtinProviders ?? []).map(({ id }) => id));
  // An agent that sends endpoints (MIPI-91) also marks the default-on providers; an older one marks none.
  const current = [...options.providers, ...(options.builtinProviders ?? [])].some(
    ({ baseUrl, defaultOn }) => baseUrl !== undefined || defaultOn === true,
  );
  const removed = (id: string) => {
    const setting = settings.get(id);
    return setting?.kind === "builtin" && setting.removed === true;
  };
  const counts = new Map<string, number>();
  for (const { provider } of options.models) counts.set(provider, (counts.get(provider) ?? 0) + 1);
  const row = (choice: ModelProviderChoice, enabled: boolean): ProviderRow => {
    const setting = settings.get(choice.id);
    const kind = setting?.kind ?? (builtin.has(choice.id) ? "builtin" : "custom");
    const custom = setting?.kind === "custom" ? setting : undefined;
    return {
      id: choice.id,
      name: choice.name,
      kind,
      enabled,
      authSource: choice.authSource,
      setting,
      baseUrl: custom?.baseUrl ?? choice.baseUrl,
      api: custom?.api,
      modelCount: enabled ? (counts.get(choice.id) ?? 0) : 0,
      defaultOn:
        kind === "custom" ? false : choice.defaultOn === true ? true : current ? false : undefined,
      deletesAny: choice.connection !== undefined,
    };
  };
  const rows = options.providers.map((choice) => row(choice, true));
  const seen = new Set(rows.map(({ id }) => id));
  for (const choice of options.disabledCustomProviders ?? []) {
    if (seen.has(choice.id)) continue;
    rows.push(row(choice, false));
    seen.add(choice.id);
  }
  for (const choice of options.builtinProviders ?? []) {
    const setting = settings.get(choice.id);
    if (removed(choice.id)) continue;
    if (!seen.has(choice.id) && setting?.kind === "builtin" && !setting.enabled) {
      rows.push(row(choice, false));
      seen.add(choice.id);
    }
  }
  for (const choice of options.builtinProviders ?? []) {
    if (!seen.has(choice.id) && !removed(choice.id) && hasKey(choice.authSource)) {
      rows.push(row(choice, false));
      seen.add(choice.id);
    }
  }
  return rows;
}

/** Built-in providers the add form can turn on: those not listed already. */
export const addableBuiltins = (options: ModelOptions): ModelProviderChoice[] => {
  const listed = new Set(providerRows(options).map(({ id }) => id));
  return (options.builtinProviders ?? []).filter(({ id }) => !listed.has(id));
};

/** A built-in Add draft stays bound to its explicit selection when the list changes. */
export const canSubmitBuiltin = (
  addable: readonly ModelProviderChoice[],
  selected: string,
): boolean => addable.some(({ id }) => id === selected);

/** A new selection always starts with an empty credential. */
export const providerKeyDraft = (choice: string) => ({ choice, key: "" });

/** An untouched implicit catalog stays implicit, including the fresh OpenCode Go catalog. */
export function builtinProviderDraft(
  id: string,
  enabled: boolean,
  baseUrl: string,
  chosenModels: readonly string[] | undefined,
  available = true,
): Extract<ProviderSetting, { kind: "builtin" }> {
  if (!available || id === "") throw new Error("Choose a provider again before continuing.");
  return {
    kind: "builtin",
    id,
    enabled,
    ...(baseUrl === "" ? {} : { baseUrl }),
    ...(chosenModels === undefined ? {} : { chosenModels }),
  };
}

/** Saved discovery uses live auth only when the draft still describes the enabled provider. */
export function providerDiscoveryRequest(
  provider: ProviderSetting,
  saved: ProviderSetting | undefined,
  existingEnabled: boolean,
  key: string,
  removeKey: boolean,
): ProviderDiscoverRequest {
  const apiKey = key.trim();
  const sameEndpoint = provider.baseUrl === saved?.baseUrl;
  const sameApi =
    provider.kind === "builtin" ||
    (saved?.kind === "custom" &&
      provider.api === saved.api &&
      JSON.stringify(provider.headers) === JSON.stringify(saved.headers));
  if (
    existingEnabled &&
    provider.enabled &&
    sameEndpoint &&
    sameApi &&
    apiKey === "" &&
    !removeKey
  ) {
    return { kind: "saved", provider: provider.id };
  }
  const credentials = apiKey === "" ? {} : { apiKey };
  if (provider.kind === "builtin") {
    return {
      kind: "builtin",
      provider: provider.id,
      ...(provider.baseUrl === undefined ? {} : { baseUrl: provider.baseUrl }),
      ...credentials,
    };
  }
  return {
    kind: "custom",
    baseUrl: provider.baseUrl,
    api: provider.api,
    ...(provider.headers === undefined ? {} : { headers: provider.headers }),
    ...credentials,
  };
}

export const modelSettingId = (model: ModelSetting): string =>
  model.kind === "custom" ? model.id : model.modelId;

/** The owner's override of a catalog model, if any. */
export const overrideOf = (
  options: ModelOptions,
  provider: string,
  modelId: string,
): Extract<ModelSetting, { kind: "override" }> | undefined =>
  options.providerConfig?.models.find(
    (setting): setting is Extract<ModelSetting, { kind: "override" }> =>
      setting.kind === "override" && setting.provider === provider && setting.modelId === modelId,
  );

/** The owner's custom model, if it is one. */
export const customOf = (
  options: ModelOptions,
  provider: string,
  modelId: string,
): Extract<ModelSetting, { kind: "custom" }> | undefined =>
  options.providerConfig?.models.find(
    (setting): setting is Extract<ModelSetting, { kind: "custom" }> =>
      setting.kind === "custom" && setting.provider === provider && setting.id === modelId,
  );

// ---- Forms ----

type Checked<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: string };

/** A whole number of tokens from a form field, or a reason. `optional` lets an empty field through as undefined. */
export function tokenCount(
  label: string,
  text: string,
  { optional = false, min = 1 }: { readonly optional?: boolean; readonly min?: number } = {},
): Checked<number | undefined> {
  const trimmed = text.trim().replaceAll(",", "").replaceAll("_", "");
  if (trimmed === "") {
    return optional ? { ok: true, value: undefined } : { ok: false, reason: `${label} is needed` };
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < min) {
    return { ok: false, reason: `${label} must be a whole number of at least ${min}` };
  }
  return { ok: true, value };
}

export interface CustomProviderForm {
  readonly id: string;
  readonly name: string;
  readonly baseUrl: string;
  readonly api: string;
}

export function baseUrlError(baseUrl: string): string | undefined {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return baseUrl === "" ? "Enter a base URL" : "The base URL isn't a URL";
  }
  if (url.protocol !== "https:") return "The base URL must use https://";
  if (url.search !== "" || url.hash !== "")
    return "The base URL cannot include a query or fragment";
}

export function customProviderSetting(
  form: CustomProviderForm,
  enabled: boolean,
  headers?: Readonly<Record<string, string>>,
): Checked<Extract<ProviderSetting, { kind: "custom" }>> {
  const id = form.id.trim();
  const name = form.name.trim();
  const baseUrl = form.baseUrl.trim();
  if (!PROVIDER_ID.test(id)) {
    return {
      ok: false,
      reason:
        "The id takes lowercase letters, digits and dashes, and starts with a letter or digit",
    };
  }
  if (name === "") return { ok: false, reason: "The provider needs a name" };
  const urlError = baseUrlError(baseUrl);
  if (urlError !== undefined) return { ok: false, reason: urlError };
  if (!(PROVIDER_APIS as readonly string[]).includes(form.api)) {
    return { ok: false, reason: "Pick the API the endpoint speaks" };
  }
  return {
    ok: true,
    value: {
      kind: "custom",
      id,
      name,
      baseUrl,
      api: form.api as ProviderApi,
      ...(headers === undefined || Object.keys(headers).length === 0 ? {} : { headers }),
      enabled,
    },
  };
}

export interface CustomModelForm {
  readonly provider: string;
  readonly id: string;
  readonly name: string;
  /** Empty: the provider's own API. */
  readonly api: string;
  readonly contextWindow: string;
  readonly maxTokens: string;
  readonly reasoning: boolean;
  readonly levels: readonly ModelThinkingLevel[];
  readonly vision: boolean;
  /** Dollars per million tokens; all empty for none. */
  readonly cost: Readonly<Record<keyof ModelCostRates, string>>;
}

const COST_LABELS: Readonly<Record<keyof ModelCostRates, string>> = {
  input: "Input price",
  output: "Output price",
  cacheRead: "Cache read price",
  cacheWrite: "Cache write price",
};

export function customModelSetting(form: CustomModelForm): Checked<ModelSetting> {
  const id = form.id.trim();
  const name = form.name.trim() || id;
  if (form.provider === "") return { ok: false, reason: "Pick a provider" };
  if (id === "") return { ok: false, reason: "The model needs its id, as the provider names it" };
  if (form.api !== "" && !(PROVIDER_APIS as readonly string[]).includes(form.api)) {
    return { ok: false, reason: "Pick the API the model speaks" };
  }
  const context = tokenCount("Context window", form.contextWindow, {
    optional: form.contextWindow.trim() === "",
  });
  if (!context.ok) return context;
  const contextWindow = context.value ?? DEFAULT_MODEL_CONTEXT_WINDOW;
  const output = tokenCount("Max output tokens", form.maxTokens, {
    optional: form.maxTokens.trim() === "",
  });
  if (!output.ok) return output;
  const maxTokens = output.value ?? Math.min(DEFAULT_MODEL_MAX_TOKENS, contextWindow);
  if (maxTokens > contextWindow) {
    return { ok: false, reason: "Max output tokens can't be more than the context window" };
  }
  if (form.reasoning && form.levels.length === 0) {
    return { ok: false, reason: "Pick the thinking efforts it takes" };
  }
  const prices = Object.entries(form.cost) as [keyof ModelCostRates, string][];
  let cost: ModelCostRates | undefined;
  if (prices.some(([, text]) => text.trim() !== "")) {
    const rates: Partial<Record<keyof ModelCostRates, number>> = {};
    for (const [field, text] of prices) {
      const value = Number(text.trim() === "" ? "0" : text.trim());
      if (!Number.isFinite(value) || value < 0) {
        return {
          ok: false,
          reason: `${COST_LABELS[field]} must be a number of dollars, 0 or more`,
        };
      }
      rates[field] = value;
    }
    cost = rates as ModelCostRates;
  }
  return {
    ok: true,
    value: {
      kind: "custom",
      provider: form.provider,
      id,
      name,
      ...(form.api === "" ? {} : { api: form.api as ProviderApi }),
      contextWindow,
      maxTokens,
      reasoning: form.reasoning,
      ...(form.reasoning
        ? { supportedThinkingLevels: MODEL_THINKING_LEVELS.filter((l) => form.levels.includes(l)) }
        : {}),
      input: form.vision ? ["text", "image"] : ["text"],
      ...(cost === undefined ? {} : { cost }),
    },
  };
}

/** A custom model's setting as the form shows it, for editing. */
export function customModelForm(
  setting: Extract<ModelSetting, { kind: "custom" }>,
): CustomModelForm {
  const price = (value: number | undefined) => (value === undefined ? "" : String(value));
  return {
    provider: setting.provider,
    id: setting.id,
    name: setting.name,
    api: setting.api ?? "",
    contextWindow: String(setting.contextWindow),
    maxTokens: String(setting.maxTokens),
    reasoning: setting.reasoning,
    levels:
      setting.supportedThinkingLevels ??
      (setting.reasoning ? ["off", "minimal", "low", "medium", "high"] : []),
    vision: setting.input.includes("image"),
    cost: {
      input: price(setting.cost?.input),
      output: price(setting.cost?.output),
      cacheRead: price(setting.cost?.cacheRead),
      cacheWrite: price(setting.cost?.cacheWrite),
    },
  };
}

export const EMPTY_MODEL_FORM: CustomModelForm = {
  provider: "",
  id: "",
  name: "",
  api: "",
  contextWindow: "",
  maxTokens: "",
  reasoning: false,
  levels: [],
  vision: false,
  cost: { input: "", output: "", cacheRead: "", cacheWrite: "" },
};

/** An override of a catalog model's limits; empty fields keep the catalog's. Undefined when nothing is overridden. */
export function overrideSetting(
  provider: string,
  modelId: string,
  contextWindowText: string,
  maxTokensText: string,
): Checked<Extract<ModelSetting, { kind: "override" }> | undefined> {
  const contextWindow = tokenCount("Context window", contextWindowText, { optional: true });
  if (!contextWindow.ok) return contextWindow;
  const maxTokens = tokenCount("Max output tokens", maxTokensText, { optional: true });
  if (!maxTokens.ok) return maxTokens;
  if (contextWindow.value === undefined && maxTokens.value === undefined) {
    return { ok: true, value: undefined };
  }
  return {
    ok: true,
    value: {
      kind: "override",
      provider,
      modelId,
      ...(contextWindow.value === undefined ? {} : { contextWindow: contextWindow.value }),
      ...(maxTokens.value === undefined ? {} : { maxTokens: maxTokens.value }),
    },
  };
}

export interface CompactionForm {
  readonly enabled: boolean;
  readonly reserveTokens: string;
  readonly keepRecentTokens: string;
  readonly backgroundTokens: string;
}

export const compactionForm = (policy: CompactionPolicy): CompactionForm => ({
  enabled: policy.enabled,
  reserveTokens: String(policy.reserveTokens),
  keepRecentTokens: String(policy.keepRecentTokens),
  backgroundTokens: String(policy.backgroundTokens),
});

/** The compaction fields as a policy, checked against the context window when one is known. */
export function compactionPolicy(
  form: CompactionForm,
  contextWindow: number | undefined,
): Checked<CompactionPolicy> {
  const reserve = tokenCount("Reserve tokens", form.reserveTokens);
  if (!reserve.ok) return reserve;
  const keep = tokenCount("Keep-recent tokens", form.keepRecentTokens);
  if (!keep.ok) return keep;
  const background = tokenCount("Background threshold", form.backgroundTokens, { min: 0 });
  if (!background.ok) return background;
  if (contextWindow !== undefined && reserve.value! >= contextWindow) {
    return { ok: false, reason: "Reserve tokens must be less than the model's context window" };
  }
  return {
    ok: true,
    value: {
      enabled: form.enabled,
      reserveTokens: reserve.value!,
      keepRecentTokens: keep.value!,
      backgroundTokens: background.value!,
    },
  };
}

/** `200,000`, or `200K` when short. */
export const tokens = (count: number): string => count.toLocaleString("en-US");
