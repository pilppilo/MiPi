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
import { BUILTIN_PROVIDERS, catalogModels } from "./pi/models.ts";
import type { JsonValue, ModelRef } from "./pi/shared.ts";
import { refusedUrl } from "./outbound.ts";
import {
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
const SECRET_HEADER = /auth|key|token|secret|session|password|credential|cookie|signature/i;

/** Why a provider setting can't be saved, or undefined. `ownHosts`: the hostnames MiPi answers on. */
export function refusedProvider(
  setting: ProviderSetting,
  ownHosts: readonly string[],
): string | undefined {
  switch (setting.kind) {
    case "builtin":
      return BUILTIN_PROVIDERS[setting.id] === undefined
        ? `${setting.id} is not one of pi-ai's providers: pick one of ${Object.keys(BUILTIN_PROVIDERS).join(", ")}`
        : undefined;
    case "custom": {
      if (BUILTIN_PROVIDERS[setting.id] !== undefined) {
        return `${setting.id} is a built-in provider's id; give the custom provider another`;
      }
      let url: URL;
      try {
        url = new URL(setting.baseUrl);
      } catch {
        return "baseUrl is not a URL";
      }
      if (url.protocol !== "https:") return "baseUrl must use https";
      const refused = refusedUrl(url, ownHosts);
      if (refused !== undefined) return `baseUrl is refused: ${refused}`;
      if (url.search !== "" || url.hash !== "") return "baseUrl can't have a query or a fragment";
      for (const name of Object.keys(setting.headers ?? {})) {
        const lower = name.toLowerCase();
        if (FORBIDDEN_HEADERS.has(lower) || SECRET_HEADER.test(lower)) {
          return `Header ${name} is refused: provider settings carry no secrets or request framing`;
        }
      }
      return undefined;
    }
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
  return builtin && catalogModels(ref.provider).some(({ id }) => id === ref.modelId);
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

/** `config` with `setting` added or replaced. Throws with the reason when it can't be. */
export function saveProvider(
  config: ProviderConfig,
  setting: ProviderSetting,
  context: ConfigContext,
): ProviderConfig {
  const refused = refusedProvider(setting, context.ownHosts);
  if (refused !== undefined) throw new Error(refused);
  const index = config.providers.findIndex(({ id }) => id === setting.id);
  const providers = [...config.providers];
  if (index === -1) providers.push(setting);
  else providers[index] = setting;
  if (providers.filter(({ kind }) => kind === "custom").length > MAX_CUSTOM_PROVIDERS) {
    throw new Error(`At most ${MAX_CUSTOM_PROVIDERS} custom providers`);
  }
  const next = { providers, models: config.models };
  const blocked = refusedChange(config, next, context);
  if (blocked !== undefined) throw new Error(blocked);
  return next;
}

/** `config` without the provider (and a custom provider's models and overrides). */
export function deleteProvider(
  config: ProviderConfig,
  id: string,
  context: ConfigContext,
): ProviderConfig {
  const setting = config.providers.find((candidate) => candidate.id === id);
  if (setting === undefined) throw new Error(`No provider setting for ${id}`);
  const next = {
    providers: config.providers.filter((candidate) => candidate.id !== id),
    models:
      setting.kind === "custom"
        ? config.models.filter((model) => model.provider !== id)
        : config.models,
  };
  const blocked = refusedChange(config, next, context);
  if (blocked !== undefined) throw new Error(blocked);
  return next;
}

/** `config` with a custom model or an override added or replaced. Throws with the reason when it can't be. */
export function saveModel(config: ProviderConfig, setting: ModelSetting): ProviderConfig {
  const provider = config.providers.find(({ id }) => id === setting.provider);
  const builtin = BUILTIN_PROVIDERS[setting.provider] !== undefined;
  if (provider === undefined && !builtin) {
    throw new Error(`${setting.provider} is not a provider: add it first`);
  }
  const catalog = builtin ? catalogModels(setting.provider) : [];
  switch (setting.kind) {
    case "custom": {
      if (catalog.some(({ id }) => id === setting.id)) {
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
  return { providers: config.providers, models };
}

/** `config` without the model's setting. Refuses to take away a default model. */
export function deleteModel(
  config: ProviderConfig,
  ref: ModelRef,
  context: ConfigContext,
): ProviderConfig {
  if (!config.models.some((model) => sameModel(model, ref.provider, ref.modelId))) {
    throw new Error(`No model setting for ${ref.provider}/${ref.modelId}`);
  }
  const next = {
    providers: config.providers,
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
  // A provider refused now (an own host recorded since, say) is left out with its models, and reported.
  const refused = new Set<string>();
  for (const setting of config.providers) {
    const reason = refusedProvider(setting, ownHosts);
    if (reason === undefined) continue;
    refused.add(setting.id);
    report(new Error(`Provider ${setting.id} is left out: ${reason}`));
  }
  if (refused.size === 0) return config;
  return {
    providers: config.providers.filter(({ id }) => !refused.has(id)),
    models: config.models.filter(({ provider }) => !refused.has(provider)),
  };
}
