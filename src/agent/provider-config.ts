/**
 * The owner's non-secret provider and model settings (COD-270): pi-ai's providers turned on or off, custom
 * OpenAI-, Anthropic- or Google-compatible providers, custom models and overrides of catalog models' limits. Stored in
 * the session; the model seam applies them to the agent's `MutableModels` (`ProviderRuntime`, `pi/models.ts`).
 *
 * Keys are not here: no field of a setting carries one, and the socket refuses any that looks like one
 * (`protocol.ts`). Provider keys come from the Worker's bindings until the vault keeps them.
 *
 * Core code: it names no provider. pi-ai's list of providers comes from the model seam.
 */
import { defineDoc } from "./pi/durable.ts";
import { BUILTIN_PROVIDERS, builtinApis, catalogModels } from "./pi/models.ts";
import type { JsonValue, ModelRef } from "./pi/shared.ts";
import { refusedUrl } from "./outbound.ts";
import {
  MAX_CONTEXT_WINDOW,
  MAX_COST_PER_MILLION,
  MAX_CUSTOM_PROVIDERS,
  MAX_MODEL_SETTINGS,
  type ModelSetting,
  parseProviderConfig,
  type ProviderConfig,
  type ProviderSetting,
} from "../protocol.ts";

export const PROVIDER_CONFIG_KIND = "app.provider-config";

/**
 * Stored as plain JSON and parsed when read back (`storedProviderConfig`): the same checks as the socket, so a
 * document an older build wrote, or a restored backup, can't put anything in the seam the socket would refuse.
 */
export const ProviderConfigDoc = defineDoc<{ providers: JsonValue[]; models: JsonValue[] }>({
  kind: PROVIDER_CONFIG_KIND,
  version: 1,
  scope: "session",
  initial: () => ({ providers: [], models: [] }),
  checkpointWhen: () => true,
});

/** The settings as the document stores them. */
export const storedForm = (
  config: ProviderConfig,
): { providers: JsonValue[]; models: JsonValue[] } =>
  JSON.parse(JSON.stringify(config)) as { providers: JsonValue[]; models: JsonValue[] };

export const EMPTY_PROVIDER_CONFIG: ProviderConfig = { providers: [], models: [] };

/**
 * Header names a non-secret header map refuses: authentication, cookies, and the ones `fetch` or the API owns. A name
 * that reads like a key (`x-api-key`, `x-auth-token`) is refused too, since its value would be a secret.
 */
const FORBIDDEN_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "host",
  "content-length",
  "content-type",
  "connection",
  "transfer-encoding",
  "upgrade",
  "te",
  "trailer",
  "keep-alive",
  "expect",
  "origin",
  "referer",
]);
const SECRET_HEADER = /auth|key|token|secret|session|password|credential|cookie|signature|bearer/i;

/** Why an endpoint the owner typed can't be called, or undefined: https, not refused, no query or fragment. */
export function refusedBaseUrl(baseUrl: string, ownHosts: readonly string[]): string | undefined {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return "baseUrl is not a URL";
  }
  if (url.protocol !== "https:") return "baseUrl must use https";
  const refused = refusedUrl(url, ownHosts);
  if (refused !== undefined) return `baseUrl is refused: ${refused}`;
  if (url.search !== "" || url.hash !== "") return "baseUrl can't have a query or a fragment";
  return undefined;
}

/** Why a non-secret header map can't be sent, or undefined. */
export function refusedHeaders(
  headers: Readonly<Record<string, string>> | undefined,
): string | undefined {
  for (const name of Object.keys(headers ?? {})) {
    const lower = name.toLowerCase();
    if (FORBIDDEN_HEADERS.has(lower) || SECRET_HEADER.test(lower)) {
      return `Header ${name} is refused: provider settings carry no secrets or request framing`;
    }
  }
  return undefined;
}

/** Why a provider setting can't be saved, or undefined. `ownHosts`: the hostnames MiPi answers on. */
export function refusedProvider(
  setting: ProviderSetting,
  ownHosts: readonly string[],
): string | undefined {
  switch (setting.kind) {
    case "builtin": {
      if (BUILTIN_PROVIDERS[setting.id] === undefined)
        return `${setting.id} is not one of pi-ai's providers: pick one of ${Object.keys(BUILTIN_PROVIDERS).join(", ")}`;
      if (setting.baseUrl !== undefined) {
        const refused = refusedBaseUrl(setting.baseUrl, ownHosts);
        if (refused !== undefined) return refused;
      }
      const catalog = new Set(catalogModels(setting.id).map(({ id }) => id));
      const unknown = setting.chosenModels?.find((id) => !catalog.has(id));
      return unknown === undefined
        ? undefined
        : `${setting.id}/${unknown} is not in pi-ai's catalog: add it as a custom model instead`;
    }
    case "custom": {
      if (BUILTIN_PROVIDERS[setting.id] !== undefined) {
        return `${setting.id} is a built-in provider's id; give the custom provider another`;
      }
      return refusedBaseUrl(setting.baseUrl, ownHosts) ?? refusedHeaders(setting.headers);
    }
    default: {
      const _: never = setting;
      return _;
    }
  }
}

const tokenRange = (value: number, name: string): string | undefined =>
  value < 1 || value > MAX_CONTEXT_WINDOW
    ? `${name} must be from 1 to ${MAX_CONTEXT_WINDOW}`
    : undefined;

/**
 * Why a model setting's values can't be used, or undefined: its limits' ranges and how they compare, its efforts and
 * prices, and for a custom model on a built-in provider, an API that provider streams. These are the owner's input,
 * so a mistake is a refused command (the socket stays open), not a malformed frame. Whether the provider and catalog
 * model exist is `saveModel`'s to check.
 */
export function refusedModel(setting: ModelSetting): string | undefined {
  switch (setting.kind) {
    case "custom": {
      const range =
        tokenRange(setting.contextWindow, "contextWindow") ??
        tokenRange(setting.maxTokens, "maxTokens");
      if (range !== undefined) return range;
      if (setting.maxTokens > setting.contextWindow) return "maxTokens can't exceed contextWindow";
      if (
        !setting.reasoning &&
        setting.supportedThinkingLevels?.some((level) => level !== "off") === true
      ) {
        return "A model that doesn't reason supports only the off level";
      }
      const cost = setting.cost;
      if (
        cost !== undefined &&
        Object.values(cost).some((rate) => rate < 0 || rate > MAX_COST_PER_MILLION)
      ) {
        return `cost must be dollars per million tokens, 0 to ${MAX_COST_PER_MILLION}`;
      }
      const apis = builtinApis(setting.provider);
      if (BUILTIN_PROVIDERS[setting.provider] !== undefined && setting.api !== undefined) {
        if (!apis.includes(setting.api)) {
          return `${setting.provider} streams ${apis.join(" and ")}, not ${setting.api}`;
        }
      }
      return undefined;
    }
    case "override":
      return (
        (setting.contextWindow === undefined
          ? undefined
          : tokenRange(setting.contextWindow, "contextWindow")) ??
        (setting.maxTokens === undefined ? undefined : tokenRange(setting.maxTokens, "maxTokens"))
      );
    default: {
      const _: never = setting;
      return _;
    }
  }
}

const sameModel = (setting: ModelSetting, provider: string, modelId: string): boolean =>
  setting.provider === provider &&
  (setting.kind === "custom" ? setting.id : setting.modelId) === modelId;

/**
 * Whether `ref` is a model the pickers can offer under `config`: its provider is on, and it is a custom model or in
 * its built-in provider's catalog. A provider no setting names (now or in `ours`) and that isn't pi-ai's, such as a
 * test's own, is outside these settings and always counts.
 */
function available(
  config: ProviderConfig,
  ref: ModelRef,
  defaultOn: ReadonlySet<string>,
  ours: ReadonlySet<string>,
): boolean {
  const builtin = BUILTIN_PROVIDERS[ref.provider] !== undefined;
  if (!builtin && !ours.has(ref.provider)) return true;
  const setting = config.providers.find(({ id }) => id === ref.provider);
  const on = setting === undefined ? builtin && defaultOn.has(ref.provider) : setting.enabled;
  if (!on) return false;
  if (
    config.models.some(
      (model) => model.kind === "custom" && sameModel(model, ref.provider, ref.modelId),
    )
  ) {
    return true;
  }
  if (!builtin || !catalogModels(ref.provider).some(({ id }) => id === ref.modelId)) return false;
  const chosen = chosenFor(setting, defaultOn);
  return chosen === undefined || chosen.includes(ref.modelId);
}

/**
 * The catalog models a built-in provider offers under its setting (MIPI-93), or undefined for its whole catalog: only
 * a provider on by default with no list of its own (OpenCode Go on a fresh install) offers everything. Any other one
 * offers only what the owner chose.
 */
export function chosenFor(
  setting: ProviderSetting | undefined,
  defaultOn: ReadonlySet<string>,
): readonly string[] | undefined {
  if (setting === undefined) return undefined;
  if (setting.kind === "custom" || setting.removed === true) return [];
  if (setting.chosenModels !== undefined) return setting.chosenModels;
  return defaultOn.has(setting.id) ? undefined : [];
}

/**
 * Settings an older build saved (MIPI-93): a built-in provider turned on before chosen lists existed offered its whole
 * catalog (412 models for OpenRouter). Read back, it gets a list holding only the models in `keep` that are its own
 * (the default model), so the pickers stop flooding and the default stays. A provider on by default keeps no list:
 * its whole live-narrowed catalog, as before.
 */
export function withChosenLists(
  config: ProviderConfig,
  defaultOn: ReadonlySet<string>,
  keep: readonly ModelRef[],
): ProviderConfig {
  let changed = false;
  const providers = config.providers.map((setting) => {
    if (setting.kind !== "builtin" || setting.chosenModels !== undefined) return setting;
    if (defaultOn.has(setting.id)) return setting;
    changed = true;
    const catalog = new Set(catalogModels(setting.id).map(({ id }) => id));
    const chosenModels = [
      ...new Set(
        keep
          .filter((ref) => ref.provider === setting.id && catalog.has(ref.modelId))
          .map(({ modelId }) => modelId),
      ),
    ];
    return { ...setting, chosenModels };
  });
  return changed ? { providers, models: config.models } : config;
}

/** Why `next` can't replace `current`, or undefined: a default model must stay available. */
function refusedChange(
  current: ProviderConfig,
  next: ProviderConfig,
  context: ConfigContext,
): string | undefined {
  const ours = new Set([...current.providers, ...next.providers].map(({ id }) => id));
  for (const { ref, name } of context.protectedRefs) {
    if (
      available(current, ref, context.defaultOn, ours) &&
      !available(next, ref, context.defaultOn, ours)
    ) {
      return `${ref.provider}/${ref.modelId} is ${name}: pick another default model first`;
    }
  }
  return undefined;
}

export interface ConfigContext {
  readonly ownHosts: readonly string[];
  /** The agent's default model and the lane's fallback (`MIPI_MODEL`): neither may be taken away. */
  readonly protectedRefs: readonly { readonly ref: ModelRef; readonly name: string }[];
  /** pi-ai's providers on before any setting (OpenCode Go). */
  readonly defaultOn: ReadonlySet<string>;
}

/**
 * The saved models without the custom ones a built-in provider's own catalog row answers for (MIPI-205): the seam
 * ignores all of such a copy but a typed price (MIPI-189), so one without a price does nothing, and would come back to
 * life if its ID left the list. The chosen list itself is never changed here: the editor compares it on its next save.
 */
function withoutAnsweredCopies(
  models: readonly ModelSetting[],
  provider: string,
  setting: ProviderSetting | undefined,
  defaultOn: ReadonlySet<string>,
): readonly ModelSetting[] {
  // No setting and not on by default: it offers nothing, so no row answers for a copy.
  if (setting === undefined && !defaultOn.has(provider)) return models;
  const chosen = chosenFor(setting, defaultOn);
  const offered = new Set(
    catalogModels(provider)
      .map(({ id }) => id)
      .filter((id) => chosen === undefined || chosen.includes(id)),
  );
  return models.filter(
    (model) =>
      model.kind !== "custom" ||
      model.provider !== provider ||
      model.cost !== undefined ||
      !offered.has(model.id),
  );
}

/** `config` with `setting` added or replaced. Throws with the reason when it can't be. */
export function saveProvider(
  config: ProviderConfig,
  setting: ProviderSetting,
  context: ConfigContext,
): ProviderConfig {
  if (setting.kind === "builtin" && setting.removed === true)
    throw new Error("A provider is removed by deleting it");
  const refused = refusedProvider(setting, context.ownHosts);
  if (refused !== undefined) throw new Error(refused);
  const index = config.providers.findIndex(({ id }) => id === setting.id);
  const prior = index === -1 ? undefined : config.providers[index];
  // A save that leaves the chosen list out (a row's Turn on or off) keeps the one saved before, unless the provider
  // had been removed: adding it again starts afresh.
  const saved: ProviderSetting =
    setting.kind === "builtin" &&
    setting.chosenModels === undefined &&
    prior?.kind === "builtin" &&
    prior.removed !== true &&
    prior.chosenModels !== undefined
      ? { ...setting, chosenModels: prior.chosenModels }
      : setting;
  const providers = [...config.providers];
  if (index === -1) providers.push(saved);
  else providers[index] = saved;
  if (providers.filter(({ kind }) => kind === "custom").length > MAX_CUSTOM_PROVIDERS) {
    throw new Error(`At most ${MAX_CUSTOM_PROVIDERS} custom providers`);
  }
  const next = {
    providers,
    models: withoutAnsweredCopies(config.models, saved.id, saved, context.defaultOn),
  };
  const blocked = refusedChange(config, next, context);
  if (blocked !== undefined) throw new Error(blocked);
  return next;
}

/**
 * `config` without the provider (MIPI-93): any provider, custom or built-in, with every custom model and override on
 * it. A provider on by default (OpenCode Go) can't just lose its setting, or it would be back on: it is kept as
 * removed, off, with nothing chosen, until it is added again. Its Vault key is the caller's to remove.
 */
export function deleteProvider(
  config: ProviderConfig,
  id: string,
  context: ConfigContext,
): ProviderConfig {
  const setting = config.providers.find((candidate) => candidate.id === id);
  const defaultOn = context.defaultOn.has(id);
  if (setting === undefined && !defaultOn) throw new Error(`No provider setting for ${id}`);
  if (setting?.kind === "builtin" && setting.removed === true)
    throw new Error(`${id} is already removed`);
  const others = config.providers.filter((candidate) => candidate.id !== id);
  const next = {
    providers: defaultOn
      ? [
          ...others,
          {
            kind: "builtin" as const,
            id,
            enabled: false,
            removed: true as const,
            chosenModels: [],
          },
        ]
      : others,
    models: config.models.filter((model) => model.provider !== id),
  };
  const blocked = refusedChange(config, next, context);
  if (blocked !== undefined) throw new Error(blocked);
  return next;
}

/**
 * `config` with a custom model or an override added or replaced. Throws with the reason when it can't be. A custom copy
 * saved without its price goes when the catalog's row answers for it (`withoutAnsweredCopies`).
 */
export function saveModel(
  config: ProviderConfig,
  setting: ModelSetting,
  context: Pick<ConfigContext, "defaultOn">,
): ProviderConfig {
  const refused = refusedModel(setting);
  if (refused !== undefined) throw new Error(refused);
  const provider = config.providers.find(({ id }) => id === setting.provider);
  const builtin = BUILTIN_PROVIDERS[setting.provider] !== undefined;
  if (provider === undefined && !builtin) {
    throw new Error(`${setting.provider} is not a provider: add it first`);
  }
  const catalog = builtin ? catalogModels(setting.provider) : [];
  switch (setting.kind) {
    case "custom": {
      // One the owner added before pi-ai shipped its ID can still be saved again, to change its price say (MIPI-189).
      const saved = config.models.some(
        (model) => model.kind === "custom" && sameModel(model, setting.provider, setting.id),
      );
      if (!saved && catalog.some(({ id }) => id === setting.id)) {
        throw new Error(
          `${setting.provider}/${setting.id} is in pi-ai's catalog: save an override instead`,
        );
      }
      if (
        config.models.some(
          (model) => model.kind === "override" && sameModel(model, setting.provider, setting.id),
        )
      ) {
        throw new Error(`${setting.provider}/${setting.id} has an override; delete it first`);
      }
      break;
    }
    case "override": {
      const model = catalog.find(({ id }) => id === setting.modelId);
      if (model === undefined) {
        throw new Error(
          `${setting.provider}/${setting.modelId} is not in pi-ai's catalog: a custom model is changed by saving it again`,
        );
      }
      const maxTokens = setting.maxTokens ?? model.maxTokens;
      const contextWindow = setting.contextWindow ?? model.contextWindow;
      if (maxTokens > contextWindow) throw new Error("maxTokens can't exceed contextWindow");
      break;
    }
    default: {
      const _: never = setting;
      return _;
    }
  }
  const id = setting.kind === "custom" ? setting.id : setting.modelId;
  const index = config.models.findIndex((model) => sameModel(model, setting.provider, id));
  const models = [...config.models];
  if (index === -1) models.push(setting);
  else models[index] = setting;
  if (models.length > MAX_MODEL_SETTINGS) {
    throw new Error(`At most ${MAX_MODEL_SETTINGS} custom models and overrides`);
  }
  return {
    providers: config.providers,
    models: withoutAnsweredCopies(models, setting.provider, provider, context.defaultOn),
  };
}

/** `config` without the model's setting. Refuses to take away a default model. */
export function deleteModel(
  config: ProviderConfig,
  ref: ModelRef,
  context: ConfigContext,
): ProviderConfig {
  const setting = config.providers.find(({ id }) => id === ref.provider);
  const chosen = chosenFor(setting, context.defaultOn);
  // A chosen catalog model leaves the list (MIPI-93). One of a provider offering its whole catalog (OpenCode Go with
  // no list) can't: the list it would leave doesn't exist yet. Choose models for it first.
  const inChosen = setting?.kind === "builtin" && chosen?.includes(ref.modelId) === true;
  if (!inChosen && !config.models.some((model) => sameModel(model, ref.provider, ref.modelId))) {
    throw new Error(`No model setting for ${ref.provider}/${ref.modelId}`);
  }
  const next = {
    providers: inChosen
      ? config.providers.map((candidate) =>
          candidate === setting && candidate.kind === "builtin"
            ? { ...candidate, chosenModels: chosen!.filter((id) => id !== ref.modelId) }
            : candidate,
        )
      : config.providers,
    models: config.models.filter((model) => !sameModel(model, ref.provider, ref.modelId)),
  };
  const blocked = refusedChange(config, next, context);
  if (blocked !== undefined) throw new Error(blocked);
  return next;
}

/**
 * The stored settings, read back at a trust boundary: an older build's document, or one restored from a backup. A
 * document that no longer parses is reported and treated as empty, so the agent still opens on its default provider.
 */
export function storedProviderConfig(
  value: unknown,
  ownHosts: readonly string[],
  report: (error: unknown) => void,
): ProviderConfig {
  if (value === undefined) return EMPTY_PROVIDER_CONFIG;
  let config: ProviderConfig;
  try {
    config = parseProviderConfig(value);
  } catch (error) {
    report(error);
    return EMPTY_PROVIDER_CONFIG;
  }
  // A chosen model pi-ai has since dropped (an upgrade, MIPI-105) leaves the list, reported; the provider and its custom
  // models stay. Saving stays strict (`refusedProvider`): only what was stored before the upgrade is pruned here.
  let pruned = false;
  const providers = config.providers.map((setting) => {
    if (setting.kind !== "builtin" || setting.chosenModels === undefined) return setting;
    if (BUILTIN_PROVIDERS[setting.id] === undefined) return setting;
    const catalog = new Set(catalogModels(setting.id).map(({ id }) => id));
    const gone = setting.chosenModels.filter((id) => !catalog.has(id));
    if (gone.length === 0) return setting;
    pruned = true;
    report(
      new Error(
        `Chosen models no longer in pi-ai's catalog are left out: ${gone.map((id) => `${setting.id}/${id}`).join(", ")}`,
      ),
    );
    return { ...setting, chosenModels: setting.chosenModels.filter((id) => catalog.has(id)) };
  });
  if (pruned) config = { ...config, providers };
  // A provider refused now (an own host recorded since, say) is left out with its models, and reported.
  const refused = new Set<string>();
  for (const setting of config.providers) {
    const reason = refusedProvider(setting, ownHosts);
    if (reason === undefined) continue;
    refused.add(setting.id);
    report(new Error(`Provider ${setting.id} is left out: ${reason}`));
  }
  const models = config.models.filter((setting) => {
    if (refused.has(setting.provider)) return false;
    const reason = refusedModel(setting);
    if (reason === undefined) return true;
    report(new Error(`Model setting for ${setting.provider} is left out: ${reason}`));
    return false;
  });
  if (refused.size === 0 && models.length === config.models.length) return config;
  return { providers: config.providers.filter(({ id }) => !refused.has(id)), models };
}
