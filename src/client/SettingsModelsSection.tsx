/**
 * Settings → Models & Providers (COD-273): the agent's default model, thinking effort and compaction; the providers
 * with their Vault keys; and the models, with the owner's own and their overrides. Behind `models.configure`.
 *
 * Settings travel on the socket (`settings.update`, `provider.save`, `model.save` and their deletes), and the agent
 * answers each change with `options.updated`, which redraws this. A provider's API key never does: it goes over HTTPS
 * alone (`providerKeyApi`), from a password field the browser doesn't fill or keep.
 */
import { type FormEvent, type ReactNode, useCallback, useEffect, useState } from "react";
import {
  MODEL_THINKING_LEVELS,
  PROVIDER_APIS,
  type ModelChoice,
  type ModelDefaultsPatch,
  type ModelOptions,
  type ModelProviderChoice,
  type ModelSetting,
  type ModelThinkingLevel,
  type ProviderSetting,
  type VaultLock,
} from "../protocol.ts";
import {
  addableBuiltins,
  addFormView,
  authLabel,
  clampEffort,
  compactionForm,
  compactionPolicy,
  customModelForm,
  customModelSetting,
  customOf,
  customProviderSetting,
  effortLevels,
  effortName,
  EMPTY_MODEL_FORM,
  findModel,
  groupModels,
  modelKey,
  overrideOf,
  overrideSetting,
  parseModelKey,
  providerRows,
  removesProvider,
  tokens,
  type CompactionForm,
  type CustomModelForm,
  type ProviderRow,
} from "./models-settings.ts";
import type { MutationResult } from "./session/session-client.ts";
import { providerKeyApi, vaultApi } from "./vault-api.ts";

/** What the section changes on the agent (`usePiSession`). */
export interface ModelsActions {
  readonly updateSettings: (patch: ModelDefaultsPatch) => Promise<MutationResult>;
  readonly saveProvider: (provider: ProviderSetting) => Promise<MutationResult>;
  readonly deleteProvider: (providerId: string) => Promise<MutationResult>;
  readonly saveModel: (model: ModelSetting) => Promise<MutationResult>;
  readonly deleteModel: (provider: string, modelId: string) => Promise<MutationResult>;
}

/** A provider's key over HTTPS; `providerKeyApi` unless a test gives its own. */
export type ProviderKeys = typeof providerKeyApi;

/** Whether the Vault is open (`GET /api/vault/items`' status). */
export const readVaultLock = async (): Promise<VaultLock> => (await vaultApi.list()).status;

/** One form's run: busy while it waits, then the agent's refusal or a short note. */
function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [notice, setNotice] = useState<string | undefined>();
  const run = async (
    action: () => Promise<MutationResult | string | void>,
    done?: string,
  ): Promise<boolean> => {
    setBusy(true);
    setError(undefined);
    setNotice(undefined);
    try {
      const result = await action();
      if (typeof result === "object" && !result.ok) {
        setError(result.message);
        return false;
      }
      setNotice(typeof result === "string" ? result : done);
      return true;
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, notice, run, fail: setError };
}

/**
 * Calls `reset` when `basis` changes: new values from the agent (`options.updated`, which arrives before the change's
 * own result) refill a form in place. A remount would drop the form's "Saved." and close what the owner had open.
 */
export function useResetOn(basis: string, reset: () => void): void {
  const [seen, setSeen] = useState(basis);
  if (seen !== basis) {
    setSeen(basis);
    reset();
  }
}

function Status({ error, notice }: { readonly error?: string; readonly notice?: string }) {
  if (error !== undefined) {
    return (
      <p className="vault-error" role="alert">
        {error}
      </p>
    );
  }
  return notice === undefined ? null : (
    <p className="vault-muted" role="status">
      {notice}
    </p>
  );
}

export function SettingsModelsSection({
  options,
  disabled,
  actions,
  keys = providerKeyApi,
  readLock,
  initialLock,
}: {
  /** Undefined until the agent sent them, or from an agent too old to configure. */
  readonly options: ModelOptions | undefined;
  readonly disabled: boolean;
  readonly actions: ModelsActions;
  readonly keys?: ProviderKeys;
  /**
   * Reads whether the Vault is open, for an agent with a vault. While it is locked, a stored key can't be read, so the
   * agent reports no Vault key for any provider: every row then offers Remove key, the locked-Vault recovery.
   */
  readonly readLock?: () => Promise<VaultLock>;
  /** The lock as already known (a test's, or the last read). */
  readonly initialLock?: VaultLock;
}) {
  const [lock, setLock] = useState<VaultLock | undefined>(initialLock);
  const refreshLock = useCallback(() => {
    if (readLock === undefined) return;
    // A status that can't be read changes nothing: the rows go by the agent's key sources alone.
    readLock().then(setLock, () => undefined);
  }, [readLock]);
  useEffect(refreshLock, [refreshLock]);
  return (
    <section aria-labelledby="models-heading" className="settings-section models-settings">
      <header className="settings-section-head">
        <h3 id="models-heading">Models &amp; Providers</h3>
        <p className="settings-note">
          Which models MiPi and its bots run on, how hard they think, and when a long chat is
          summarised. Provider keys are kept in the Vault and never leave it.
        </p>
      </header>
      {options === undefined ? (
        <p className="settings-card settings-empty">The model settings haven't arrived yet.</p>
      ) : (
        <>
          {options.modelsError === undefined ? null : (
            <p className="settings-card vault-error" role="alert">
              Some model lists can't be read right now: {options.modelsError}
            </p>
          )}
          <AgentDefaults options={options} disabled={disabled} onSave={actions.updateSettings} />
          <CompactionDefaults
            options={options}
            disabled={disabled}
            onSave={actions.updateSettings}
          />
          <Providers
            options={options}
            disabled={disabled}
            actions={actions}
            keys={keys}
            lock={lock}
            onKeyChange={refreshLock}
          />
          <Models options={options} disabled={disabled} actions={actions} />
        </>
      )}
    </section>
  );
}

// ---- Pickers shared with a bot's details ----

/** A model `<select>`, grouped by provider. A ref the list doesn't have is shown as it is, never as another. */
export function ModelPicker({
  id,
  options,
  value,
  disabled,
  onChange,
  label,
}: {
  readonly id: string;
  readonly options: ModelOptions;
  readonly value: string;
  readonly disabled: boolean;
  readonly onChange: (key: string) => void;
  readonly label?: string;
}) {
  const groups = groupModels(options);
  const known = options.models.some(
    (model) => modelKey({ provider: model.provider, modelId: model.id }) === value,
  );
  const ref = parseModelKey(value);
  return (
    <select
      id={id}
      value={value}
      disabled={disabled}
      aria-label={label}
      onChange={(event) => onChange(event.currentTarget.value)}
    >
      {known || ref === undefined ? null : (
        <option value={value}>
          {ref.provider}/{ref.modelId} (not available)
        </option>
      )}
      {groups.map((group) => (
        <optgroup key={group.provider} label={group.name}>
          {group.models.map((model) => (
            <option
              key={model.id}
              value={modelKey({ provider: model.provider, modelId: model.id })}
            >
              {model.name}
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  );
}

/** The efforts the model takes: a model that doesn't reason offers `Off` alone. */
export function EffortPicker({
  id,
  model,
  value,
  disabled,
  onChange,
}: {
  readonly id: string;
  readonly model: ModelChoice | undefined;
  readonly value: ModelThinkingLevel;
  readonly disabled: boolean;
  readonly onChange: (level: ModelThinkingLevel) => void;
}) {
  const levels = effortLevels(model);
  return (
    <select
      id={id}
      value={clampEffort(model, value)}
      disabled={disabled || levels.length < 2}
      onChange={(event) => onChange(event.currentTarget.value as ModelThinkingLevel)}
    >
      {levels.map((level) => (
        <option key={level} value={level}>
          {effortName(level)}
        </option>
      ))}
    </select>
  );
}

/** Compaction's four fields; shared by the agent's defaults and a bot's own. */
export function CompactionFields({
  idPrefix,
  form,
  onChange,
  contextWindow,
}: {
  readonly idPrefix: string;
  readonly form: CompactionForm;
  readonly onChange: (form: CompactionForm) => void;
  readonly contextWindow: number | undefined;
}) {
  const field = (name: keyof Omit<CompactionForm, "enabled">, label: string, hint: string) => (
    <label htmlFor={`${idPrefix}-${name}`}>
      {label} <span className="vault-muted">{hint}</span>
      <input
        id={`${idPrefix}-${name}`}
        inputMode="numeric"
        value={form[name]}
        onChange={(event) => onChange({ ...form, [name]: event.currentTarget.value })}
      />
    </label>
  );
  return (
    <>
      <label className="vault-check">
        <input
          type="checkbox"
          checked={form.enabled}
          onChange={(event) => onChange({ ...form, enabled: event.currentTarget.checked })}
        />
        Summarise automatically when the context fills up
      </label>
      <div className="vault-field-grid models-grid">
        {field("reserveTokens", "Reserve tokens", "(room kept for the answer)")}
        {field("keepRecentTokens", "Keep-recent tokens", "(kept word for word)")}
        {field("backgroundTokens", "Background threshold", "(0: off)")}
      </div>
      <p className="vault-muted">
        {contextWindow === undefined
          ? "The model's context window isn't known."
          : `The model's context window: ${tokens(contextWindow)} tokens. Summarising starts at ${tokens(
              Math.max(0, contextWindow - (Number(form.reserveTokens) || 0)),
            )}.`}
      </p>
    </>
  );
}

// ---- Agent defaults ----

function AgentDefaults({
  options,
  disabled,
  onSave,
}: {
  readonly options: ModelOptions;
  readonly disabled: boolean;
  readonly onSave: (patch: ModelDefaultsPatch) => Promise<MutationResult>;
}) {
  const [key, setKey] = useState(() => modelKey(options.defaultModel));
  const [effort, setEffort] = useState<ModelThinkingLevel>(options.defaultThinkingLevel);
  useResetOn(JSON.stringify([options.defaultModel, options.defaultThinkingLevel]), () => {
    setKey(modelKey(options.defaultModel));
    setEffort(options.defaultThinkingLevel);
  });
  const { busy, error, notice, run, fail } = useAction();
  const ref = parseModelKey(key);
  const model = findModel(options, ref);
  const level = clampEffort(model, effort);
  const changed = key !== modelKey(options.defaultModel) || level !== options.defaultThinkingLevel;

  const save = (event: FormEvent) => {
    event.preventDefault();
    if (ref === undefined || model === undefined) {
      fail("Pick a model the agent lists");
      return;
    }
    void run(() => onSave({ defaultModel: ref, defaultThinkingLevel: level }), "Saved.");
  };

  return (
    <form
      className="vault-card models-card"
      aria-labelledby="models-defaults-heading"
      onSubmit={save}
    >
      <h4 id="models-defaults-heading">Agent defaults</h4>
      <p className="vault-muted">
        A bot without its own model or effort uses these. Bots that chose their own keep them.
      </p>
      <fieldset className="vault-fields" disabled={disabled || busy}>
        <div className="vault-field-grid models-grid">
          <label htmlFor="models-default-model">
            Default model
            <ModelPicker
              id="models-default-model"
              options={options}
              value={key}
              disabled={false}
              onChange={setKey}
            />
          </label>
          <label htmlFor="models-default-effort">
            Thinking effort
            <EffortPicker
              id="models-default-effort"
              model={model}
              value={effort}
              disabled={false}
              onChange={setEffort}
            />
          </label>
        </div>
        {model === undefined ? null : <ModelFacts model={model} />}
      </fieldset>
      <Status error={error} notice={notice} />
      <div className="vault-actions">
        <button className="primary-button" type="submit" disabled={disabled || busy || !changed}>
          {busy ? "Saving…" : "Save defaults"}
        </button>
        <button
          className="pill-button"
          type="button"
          disabled={disabled || busy}
          onClick={() =>
            void run(
              () => onSave({ defaultModel: null, defaultThinkingLevel: null }),
              "Back to the built-in model and effort.",
            )
          }
        >
          Use built-in defaults
        </button>
      </div>
    </form>
  );
}

function ModelFacts({ model }: { readonly model: ModelChoice }) {
  return (
    <ul className="models-badges" aria-label="Model details">
      <li className="vault-badge">{tokens(model.contextWindow)} context</li>
      <li className="vault-badge">{tokens(model.maxTokens)} max output</li>
      {model.input.includes("image") ? <li className="vault-badge">Vision</li> : null}
      <li className="vault-badge">
        {model.reasoning
          ? `Effort: ${effortLevels(model).map(effortName).join(", ")}`
          : "No thinking"}
      </li>
      {model.source === "custom" ? <li className="vault-badge">Your model</li> : null}
    </ul>
  );
}

function CompactionDefaults({
  options,
  disabled,
  onSave,
}: {
  readonly options: ModelOptions;
  readonly disabled: boolean;
  readonly onSave: (patch: ModelDefaultsPatch) => Promise<MutationResult>;
}) {
  const [form, setForm] = useState(() => compactionForm(options.compaction));
  useResetOn(JSON.stringify(options.compaction), () => setForm(compactionForm(options.compaction)));
  const { busy, error, notice, run, fail } = useAction();
  const contextWindow = findModel(options, options.defaultModel)?.contextWindow;
  const save = (event: FormEvent) => {
    event.preventDefault();
    const policy = compactionPolicy(form, contextWindow);
    if (!policy.ok) {
      fail(policy.reason);
      return;
    }
    void run(() => onSave({ compaction: policy.value }), "Saved.");
  };
  return (
    <form
      className="vault-card models-card"
      aria-labelledby="models-compaction-heading"
      onSubmit={save}
    >
      <h4 id="models-compaction-heading">Context &amp; compaction</h4>
      <p className="vault-muted">
        When a chat nears its model's context window, the older part is summarised so it can go on.
        Shown for the default model.
      </p>
      <fieldset className="vault-fields" disabled={disabled || busy}>
        <CompactionFields
          idPrefix="models-compaction"
          form={form}
          onChange={setForm}
          contextWindow={contextWindow}
        />
      </fieldset>
      <Status error={error} notice={notice} />
      <div className="vault-actions">
        <button className="primary-button" type="submit" disabled={disabled || busy}>
          {busy ? "Saving…" : "Save compaction"}
        </button>
        <button
          className="pill-button"
          type="button"
          disabled={disabled || busy}
          onClick={() =>
            void run(() => onSave({ compaction: null }), "Back to the built-in compaction.")
          }
        >
          Use built-in compaction
        </button>
      </div>
    </form>
  );
}

// ---- Providers ----

function Providers({
  options,
  disabled,
  actions,
  keys,
  lock,
  onKeyChange,
}: {
  readonly options: ModelOptions;
  readonly disabled: boolean;
  readonly actions: ModelsActions;
  readonly keys: ProviderKeys;
  readonly lock: VaultLock | undefined;
  readonly onKeyChange: () => void;
}) {
  const rows = providerRows(options);
  const [adding, setAdding] = useState(false);
  const locked = lock?.state === "locked";
  return (
    <section className="vault-card models-card" aria-labelledby="models-providers-heading">
      <h4 id="models-providers-heading">Providers</h4>
      {lock?.state === "locked" ? (
        <p className="vault-locked models-locked" role="status">
          The Vault is locked: {lock.reason}. Keys can't be saved or read until it opens, so the
          badges below can't show a Vault key. Remove key still clears a stored one.
        </p>
      ) : null}
      {rows.length === 0 ? (
        <p className="vault-muted">No provider is set up.</p>
      ) : (
        <ul className="models-providers">
          {rows.map((row) => (
            <ProviderEntry
              key={`${row.id}:${row.setting?.kind === "custom" ? row.setting.baseUrl : ""}`}
              row={row}
              locked={locked}
              disabled={disabled}
              actions={actions}
              keys={keys}
              onKeyChange={onKeyChange}
            />
          ))}
        </ul>
      )}
      {adding ? (
        <AddProvider
          options={options}
          disabled={disabled}
          onSave={actions.saveProvider}
          keys={keys}
          locked={locked}
          onKeyChange={onKeyChange}
          onClose={() => setAdding(false)}
        />
      ) : (
        <div className="vault-actions">
          <button
            className="pill-button"
            type="button"
            disabled={disabled}
            onClick={() => setAdding(true)}
          >
            Add provider
          </button>
        </div>
      )}
    </section>
  );
}

function ProviderEntry({
  row,
  locked,
  disabled,
  actions,
  keys,
  onKeyChange,
}: {
  readonly row: ProviderRow;
  /** The Vault is locked: a stored key reads as none, so Remove key is offered on every row. */
  readonly locked: boolean;
  readonly disabled: boolean;
  readonly actions: ModelsActions;
  readonly keys: ProviderKeys;
  /** After a key action: the Vault's lock is read again, since a refused save can mean it just locked. */
  readonly onKeyChange: () => void;
}) {
  const [apiKey, setApiKey] = useState("");
  const [editing, setEditing] = useState(false);
  const { busy, error, notice, run } = useAction();
  const hasVaultKey = row.authSource === "vault";
  // A built-in provider can't answer without a key, so it turns on only once it has one (MIPI-91), as in the add form.
  // Not while the Vault is locked: a stored key reads as none then, and turning on is harmless. A custom endpoint may
  // need no key, and an older agent that doesn't say where keys come from isn't held back either.
  const needsKeyToTurnOn =
    !row.enabled && row.kind === "builtin" && !locked && row.authSource === "none";
  const custom = row.setting?.kind === "custom" ? row.setting : undefined;
  const builtinSetting = row.setting?.kind === "builtin" ? row.setting : undefined;

  const toggle = () =>
    run(
      () =>
        actions.saveProvider(
          custom === undefined
            ? // Turning off and on keeps the chosen models and endpoint override, so the key stays with them too.
              {
                ...(builtinSetting?.chosenModels === undefined
                  ? {}
                  : { chosenModels: builtinSetting.chosenModels }),
                ...(builtinSetting?.baseUrl === undefined
                  ? {}
                  : { baseUrl: builtinSetting.baseUrl }),
                kind: "builtin",
                id: row.id,
                enabled: !row.enabled,
              }
            : { ...custom, enabled: !row.enabled },
        ),
      row.enabled ? "Turned off." : "Turned on.",
    );

  const saveKey = async (event: FormEvent) => {
    event.preventDefault();
    const value = apiKey.trim();
    if (value === "") return;
    // Cleared at once: the key isn't kept in the page any longer than the request needs it.
    setApiKey("");
    await run(() => keys.save(row.id, value), "Key saved in the Vault.");
    onKeyChange();
  };

  return (
    <li className="models-provider" data-provider={row.id}>
      <div className="models-provider-head">
        <strong>{row.name}</strong>
        <span className="vault-muted">{row.id}</span>
        <span className="vault-badge">{row.kind === "custom" ? "Custom" : "Built-in"}</span>
        <span className={`vault-badge ${row.enabled ? "vault-badge--allowed" : ""}`}>
          {row.enabled ? "On" : "Off"}
        </span>
        <span
          className={`vault-badge ${row.authSource === "none" ? "vault-badge--approve" : ""}`}
          title="Where its API key comes from"
        >
          {authLabel(row.authSource)}
        </span>
      </div>
      <ProviderFacts row={row} />
      <form className="models-key" onSubmit={(event) => void saveKey(event)}>
        <label htmlFor={`provider-key-${row.id}`} className="vault-key">
          API key
          <input
            id={`provider-key-${row.id}`}
            type="password"
            autoComplete="off"
            spellCheck={false}
            placeholder={hasVaultKey ? "Saved in the Vault" : "Paste a key"}
            value={apiKey}
            disabled={disabled || busy}
            onChange={(event) => setApiKey(event.currentTarget.value)}
          />
        </label>
        <div className="vault-actions">
          <button
            type="submit"
            disabled={disabled || busy || locked || apiKey.trim() === ""}
            title={locked ? "The Vault is locked" : undefined}
          >
            {hasVaultKey ? "Replace key" : "Save key"}
          </button>
          {/* While the Vault is locked no key reads as stored, so it is offered on every row: removing is a bodyless
              DELETE the agent allows while locked, and does nothing where no key is stored. */}
          {hasVaultKey || locked ? (
            <button
              type="button"
              disabled={disabled || busy}
              onClick={() =>
                void run(
                  () => keys.remove(row.id),
                  locked ? "Any stored key is removed." : "Key removed.",
                ).then(onKeyChange)
              }
            >
              Remove key
            </button>
          ) : null}
          <button
            type="button"
            disabled={disabled || busy || !row.enabled}
            title={row.enabled ? "Read its model list with its key" : "Turn it on to test it"}
            onClick={() =>
              void run(async () => {
                const { status } = await keys.test(row.id);
                return `Reachable: it answered HTTP ${status}.`;
              })
            }
          >
            Test connection
          </button>
          <button
            type="button"
            disabled={disabled || busy || needsKeyToTurnOn}
            title={needsKeyToTurnOn ? "Save its API key first" : undefined}
            onClick={() => void toggle()}
          >
            {row.enabled ? "Turn off" : "Turn on"}
          </button>
          {custom === undefined ? null : (
            <button
              type="button"
              disabled={disabled || busy}
              onClick={() => setEditing((now) => !now)}
            >
              {editing ? "Close" : "Edit"}
            </button>
          )}
          {/* Remove provider takes its Vault key too. Reset only with an older agent (before MIPI-93), for a default-on
              provider (OpenCode Go), which stays on with its key. */}
          {row.setting === undefined ? null : (
            <button
              type="button"
              className="vault-danger"
              disabled={disabled || busy}
              title={
                removesProvider(row)
                  ? "Removes it and any key saved for it in the Vault"
                  : "Puts it back as MiPi ships it"
              }
              onClick={() =>
                void run(
                  () => actions.deleteProvider(row.id),
                  removesProvider(row) ? "Removed." : "Back to its built-in state.",
                ).then(onKeyChange)
              }
            >
              {removesProvider(row) ? "Remove provider" : "Reset"}
            </button>
          )}
        </div>
      </form>
      {editing && custom !== undefined ? (
        <CustomProviderFields
          initial={custom}
          lockId
          disabled={disabled}
          submitLabel="Save provider"
          note="Changing the base URL removes its saved key: the old key isn't sent to a new address."
          onSave={(setting) => actions.saveProvider(setting)}
          onDone={() => setEditing(false)}
        />
      ) : null}
      <Status error={error} notice={notice} />
    </li>
  );
}

/**
 * Turns a built-in provider on with its key in one step (MIPI-91). The key goes first, over HTTPS, so the provider is
 * never on without one; a refused or failed turn-on takes the new key back out, but only where it needed one (there
 * was no key before): a key that replaced an older one can't bring the old one back, so it stays. Throws when the key
 * can't be saved, and then nothing is turned on.
 */
export async function addBuiltinProvider(
  keys: Pick<ProviderKeys, "save" | "remove">,
  onSave: (provider: ProviderSetting) => Promise<MutationResult>,
  id: string,
  apiKey: string,
  needsKey: boolean,
): Promise<MutationResult> {
  if (needsKey && apiKey === "") return { ok: false, message: "It needs its API key" };
  if (apiKey !== "") await keys.save(id, apiKey);
  const undo = async () => {
    if (apiKey !== "" && needsKey) await keys.remove(id).catch(() => undefined);
  };
  let result: MutationResult;
  try {
    result = await onSave({ kind: "builtin", id, enabled: true });
  } catch (failure) {
    await undo();
    throw failure;
  }
  if (!result.ok) await undo();
  return result;
}

/**
 * Adds a custom provider and its key in one submit (MIPI-91). The provider goes first: the agent clears any key under a
 * new provider's id when it saves it, so the key can only follow. A key that then can't be saved leaves the provider
 * added and says so; submitting again saves the same provider (its key kept) and retries the key.
 */
export async function addCustomProvider(
  keys: Pick<ProviderKeys, "save">,
  onSave: (provider: ProviderSetting) => Promise<MutationResult>,
  provider: Extract<ProviderSetting, { kind: "custom" }>,
  apiKey: string,
): Promise<MutationResult> {
  const result = await onSave(provider);
  if (!result.ok || apiKey === "") return result;
  try {
    await keys.save(provider.id, apiKey);
  } catch (failure) {
    throw new Error(
      `The provider is added, but its key wasn't saved: ${
        failure instanceof Error ? failure.message : String(failure)
      }`,
      { cause: failure },
    );
  }
  return result;
}

/** Where a provider sends requests, and how many models it offers: shown on every row, built-in or custom. */
function ProviderFacts({ row }: { readonly row: ProviderRow }) {
  const facts = [
    ...(row.baseUrl === undefined ? [] : [row.baseUrl]),
    ...(row.api === undefined ? [] : [row.api]),
    ...(row.enabled ? [`${row.modelCount} ${row.modelCount === 1 ? "model" : "models"}`] : []),
  ];
  return facts.length === 0 ? null : (
    <p className="vault-muted models-provider-url">{facts.join(" · ")}</p>
  );
}

/**
 * The API key field of the add form: a password field the browser doesn't fill or keep. The key goes over HTTPS alone
 * (`keys.save`), never on the socket.
 */
function KeyField({
  id,
  value,
  required,
  disabled,
  onChange,
}: {
  readonly id: string;
  readonly value: string;
  readonly required: boolean;
  readonly disabled: boolean;
  readonly onChange: (value: string) => void;
}) {
  return (
    <label htmlFor={id} className="vault-key">
      API key {required ? null : <span className="vault-muted">(optional)</span>}
      <input
        id={id}
        type="password"
        autoComplete="off"
        spellCheck={false}
        placeholder="Paste a key"
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.currentTarget.value)}
      />
    </label>
  );
}

/** Exported for its render test; Settings opens it from the Add provider button. */
export function AddProvider({
  options,
  disabled,
  onSave,
  keys,
  locked,
  onKeyChange,
  onClose,
}: {
  readonly options: ModelOptions;
  readonly disabled: boolean;
  readonly onSave: (provider: ProviderSetting) => Promise<MutationResult>;
  readonly keys: ProviderKeys;
  /** The Vault is locked: no key can be saved, so a provider that needs one can't be added yet. */
  readonly locked: boolean;
  readonly onKeyChange: () => void;
  readonly onClose: () => void;
}) {
  const addable = addableBuiltins(options);
  const [chosenKind, setChosenKind] = useState<"builtin" | "custom">(
    addable.length > 0 ? "builtin" : "custom",
  );
  const [chosen, setChosen] = useState(addable[0]?.id ?? "");
  const [apiKey, setApiKey] = useState("");
  // The built-in provider being added, held from submit until the owner picks again (`addFormView`).
  const [pending, setPending] = useState<ModelProviderChoice | undefined>();
  const { builtins, builtin, choice, needsKey, kind } = addFormView(
    addable,
    chosenKind,
    chosen,
    pending,
  );
  const setKind = (next: "builtin" | "custom") => {
    setPending(undefined);
    setChosenKind(next);
  };
  const setBuiltin = (next: string) => {
    setPending(undefined);
    setChosen(next);
  };
  const { busy, error, run } = useAction();
  const keyBlocked = locked && (needsKey || apiKey.trim() !== "");

  const addBuiltin = (): Promise<MutationResult> => {
    const value = apiKey.trim();
    // Cleared at once: the key isn't kept in the page any longer than the request needs it.
    setApiKey("");
    return addBuiltinProvider(keys, onSave, builtin, value, needsKey);
  };

  return (
    <div className="models-add" aria-label="Add provider">
      <fieldset className="vault-choices" disabled={disabled}>
        <legend className="vault-muted">Add</legend>
        <label className="vault-check">
          <input
            type="radio"
            name="provider-kind"
            checked={kind === "builtin"}
            disabled={builtins.length === 0}
            onChange={() => setKind("builtin")}
          />
          A provider MiPi knows
        </label>
        <label className="vault-check">
          <input
            type="radio"
            name="provider-kind"
            checked={kind === "custom"}
            onChange={() => setKind("custom")}
          />
          A compatible endpoint
        </label>
      </fieldset>
      {kind === "builtin" ? (
        <form
          className="vault-fields"
          onSubmit={(event) => {
            event.preventDefault();
            if (needsKey && apiKey.trim() === "") return;
            setPending(choice);
            setChosen(builtin);
            void run(addBuiltin).then((ok) => {
              onKeyChange();
              if (ok) onClose();
            });
          }}
        >
          <label htmlFor="provider-add-builtin">
            Provider
            <select
              id="provider-add-builtin"
              value={builtin}
              disabled={disabled || busy}
              onChange={(event) => setBuiltin(event.currentTarget.value)}
            >
              {builtins.map(({ id, name }) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          {choice?.baseUrl === undefined ? null : (
            <p className="vault-muted models-provider-url">{choice.baseUrl}</p>
          )}
          <KeyField
            id="provider-add-key"
            value={apiKey}
            required={needsKey}
            disabled={disabled || busy}
            onChange={setApiKey}
          />
          <p className="vault-muted">
            {locked
              ? "The Vault is locked: a key can't be saved until it opens."
              : needsKey
                ? "It needs its API key to answer. The key is saved in the Vault."
                : `It already has an ${authLabel(choice?.authSource)}; a key here is saved in the Vault.`}
          </p>
          <Status error={error} />
          <div className="vault-actions">
            <button
              className="primary-button"
              type="submit"
              disabled={
                disabled ||
                busy ||
                builtin === "" ||
                keyBlocked ||
                (needsKey && apiKey.trim() === "")
              }
              title={keyBlocked ? "The Vault is locked" : undefined}
            >
              {busy ? "Adding…" : "Add provider"}
            </button>
            <button className="pill-button" type="button" onClick={onClose}>
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <CustomProviderFields
          initial={undefined}
          lockId={false}
          disabled={disabled}
          submitLabel="Add provider"
          note={
            locked
              ? "The Vault is locked: add it without a key, or wait until it opens."
              : "The key is saved in the Vault. Leave it empty for an endpoint that needs none."
          }
          onSave={onSave}
          withKey={{ keys, locked, onKeyChange }}
          onDone={onClose}
        />
      )}
    </div>
  );
}

function CustomProviderFields({
  initial,
  lockId,
  disabled,
  submitLabel,
  note,
  onSave,
  withKey,
  onDone,
}: {
  readonly initial: Extract<ProviderSetting, { kind: "custom" }> | undefined;
  readonly lockId: boolean;
  readonly disabled: boolean;
  readonly submitLabel: string;
  readonly note: string;
  readonly onSave: (provider: ProviderSetting) => Promise<MutationResult>;
  /** Adding: the form takes the API key too, saved over HTTPS once the provider is. */
  readonly withKey?: {
    readonly keys: ProviderKeys;
    readonly locked: boolean;
    readonly onKeyChange: () => void;
  };
  readonly onDone: () => void;
}) {
  const [apiKey, setApiKey] = useState("");
  const [form, setForm] = useState({
    id: initial?.id ?? "",
    name: initial?.name ?? "",
    baseUrl: initial?.baseUrl ?? "",
    api: initial?.api ?? PROVIDER_APIS[0],
  });
  const { busy, error, run, fail } = useAction();
  const prefix = `custom-provider-${initial?.id ?? "new"}`;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const checked = customProviderSetting(form, initial?.enabled ?? true, initial?.headers);
    if (!checked.ok) {
      fail(checked.reason);
      return;
    }
    const value = withKey === undefined ? "" : apiKey.trim();
    setApiKey("");
    void run(async () => {
      if (withKey === undefined || value === "") return onSave(checked.value);
      try {
        return await addCustomProvider(withKey.keys, onSave, checked.value, value);
      } finally {
        withKey.onKeyChange();
      }
    }).then((ok) => {
      if (ok) onDone();
    });
  };
  const keyBlocked = withKey?.locked === true && apiKey.trim() !== "";
  const text = (field: "id" | "name" | "baseUrl", label: string, extra: ReactNode = null) => (
    <label htmlFor={`${prefix}-${field}`}>
      {label} {extra}
      <input
        id={`${prefix}-${field}`}
        value={form[field]}
        readOnly={field === "id" && lockId}
        spellCheck={false}
        inputMode={field === "baseUrl" ? "url" : undefined}
        onChange={(event) => setForm({ ...form, [field]: event.currentTarget.value })}
      />
    </label>
  );
  return (
    <form className="vault-fields" onSubmit={submit}>
      <fieldset className="vault-fields" disabled={disabled || busy}>
        <div className="vault-field-grid models-grid">
          {text("id", "Id", <span className="vault-muted">(lowercase, digits, dashes)</span>)}
          {text("name", "Name")}
        </div>
        {text("baseUrl", "Base URL", <span className="vault-muted">(https://…)</span>)}
        <label htmlFor={`${prefix}-api`}>
          API
          <select
            id={`${prefix}-api`}
            value={form.api}
            onChange={(event) =>
              setForm({ ...form, api: event.currentTarget.value as (typeof PROVIDER_APIS)[number] })
            }
          >
            {PROVIDER_APIS.map((api) => (
              <option key={api} value={api}>
                {API_NAMES[api]}
              </option>
            ))}
          </select>
        </label>
        {withKey === undefined ? null : (
          <KeyField
            id={`${prefix}-key`}
            value={apiKey}
            required={false}
            disabled={disabled || busy}
            onChange={setApiKey}
          />
        )}
      </fieldset>
      <p className="vault-muted">{note}</p>
      <Status error={error} />
      <div className="vault-actions">
        <button
          className="primary-button"
          type="submit"
          disabled={disabled || busy || keyBlocked}
          title={keyBlocked ? "The Vault is locked" : undefined}
        >
          {busy ? "Saving…" : submitLabel}
        </button>
        <button className="pill-button" type="button" onClick={onDone}>
          Cancel
        </button>
      </div>
    </form>
  );
}

const API_NAMES: Readonly<Record<(typeof PROVIDER_APIS)[number], string>> = {
  "openai-completions": "OpenAI-compatible (chat completions)",
  "openai-responses": "OpenAI-compatible (responses)",
  "anthropic-messages": "Anthropic-compatible",
  "google-generative-ai": "Google-compatible",
};

// ---- Models ----

type ModelEditor =
  | { readonly kind: "closed" }
  | { readonly kind: "insert"; readonly form: CustomModelForm; readonly editing: boolean }
  | { readonly kind: "override"; readonly model: ModelChoice };

function Models({
  options,
  disabled,
  actions,
}: {
  readonly options: ModelOptions;
  readonly disabled: boolean;
  readonly actions: ModelsActions;
}) {
  const groups = groupModels(options);
  const [editor, setEditor] = useState<ModelEditor>({ kind: "closed" });
  const { busy, error, notice, run } = useAction();
  const close = () => setEditor({ kind: "closed" });

  return (
    <section className="vault-card models-card" aria-labelledby="models-list-heading">
      <h4 id="models-list-heading">Models</h4>
      {groups.length === 0 ? <p className="vault-muted">No model is available.</p> : null}
      {groups.map((group) => (
        <div key={group.provider} className="models-group">
          <h5>{group.name}</h5>
          <ul className="models-list">
            {group.models.map((model) => {
              const custom = customOf(options, model.provider, model.id);
              const override = overrideOf(options, model.provider, model.id);
              return (
                <li
                  key={model.id}
                  className="models-entry"
                  data-model={`${model.provider}/${model.id}`}
                >
                  <div className="models-entry-text">
                    <strong>{model.name}</strong>
                    <span className="vault-muted">{model.id}</span>
                    <ModelFacts model={model} />
                    {override === undefined ? null : (
                      <span className="vault-badge">Your limits</span>
                    )}
                  </div>
                  <div className="vault-actions">
                    {custom === undefined ? (
                      <button
                        type="button"
                        disabled={disabled || busy}
                        onClick={() => setEditor({ kind: "override", model })}
                      >
                        Edit limits
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={disabled || busy}
                        onClick={() =>
                          setEditor({
                            kind: "insert",
                            form: customModelForm(custom),
                            editing: true,
                          })
                        }
                      >
                        Edit
                      </button>
                    )}
                    {custom === undefined && override === undefined ? null : (
                      <button
                        type="button"
                        className="vault-danger"
                        disabled={disabled || busy}
                        onClick={() =>
                          void run(
                            () => actions.deleteModel(model.provider, model.id),
                            custom === undefined
                              ? "Back to the catalog's limits."
                              : "Model removed.",
                          )
                        }
                      >
                        {custom === undefined ? "Reset limits" : "Remove"}
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
      <Status error={error} notice={notice} />
      {editor.kind === "insert" ? (
        <InsertModel
          key={`${editor.form.provider}/${editor.form.id}`}
          options={options}
          initial={editor.form}
          editing={editor.editing}
          disabled={disabled}
          onSave={actions.saveModel}
          onClose={close}
        />
      ) : editor.kind === "override" ? (
        <OverrideModel
          key={`${editor.model.provider}/${editor.model.id}`}
          model={editor.model}
          existing={overrideOf(options, editor.model.provider, editor.model.id)}
          disabled={disabled}
          onSave={actions.saveModel}
          onClose={close}
        />
      ) : (
        <div className="vault-actions">
          <button
            className="pill-button"
            type="button"
            disabled={disabled || options.providers.length === 0}
            onClick={() =>
              setEditor({
                kind: "insert",
                form: { ...EMPTY_MODEL_FORM, provider: options.providers[0]?.id ?? "" },
                editing: false,
              })
            }
          >
            Insert model
          </button>
        </div>
      )}
    </section>
  );
}

function InsertModel({
  options,
  initial,
  editing,
  disabled,
  onSave,
  onClose,
}: {
  readonly options: ModelOptions;
  readonly initial: CustomModelForm;
  readonly editing: boolean;
  readonly disabled: boolean;
  readonly onSave: (model: ModelSetting) => Promise<MutationResult>;
  readonly onClose: () => void;
}) {
  const [form, setForm] = useState(initial);
  const { busy, error, run, fail } = useAction();
  const set = <K extends keyof CustomModelForm>(field: K, value: CustomModelForm[K]) =>
    setForm((now) => ({ ...now, [field]: value }));
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const checked = customModelSetting(form);
    if (!checked.ok) {
      fail(checked.reason);
      return;
    }
    void run(() => onSave(checked.value)).then((ok) => {
      if (ok) onClose();
    });
  };
  const input = (
    field: "id" | "name" | "contextWindow" | "maxTokens",
    label: string,
    numeric = false,
  ) => (
    <label htmlFor={`insert-model-${field}`}>
      {label}
      <input
        id={`insert-model-${field}`}
        value={form[field]}
        readOnly={field === "id" && editing}
        spellCheck={false}
        inputMode={numeric ? "numeric" : undefined}
        onChange={(event) => set(field, event.currentTarget.value)}
      />
    </label>
  );
  return (
    <form
      className="models-add vault-fields"
      aria-label={editing ? "Edit model" : "Insert model"}
      onSubmit={submit}
    >
      <h5>{editing ? `Edit ${initial.name || initial.id}` : "Insert model"}</h5>
      <fieldset className="vault-fields" disabled={disabled || busy}>
        <div className="vault-field-grid models-grid">
          <label htmlFor="insert-model-provider">
            Provider
            <select
              id="insert-model-provider"
              value={form.provider}
              disabled={editing}
              onChange={(event) => set("provider", event.currentTarget.value)}
            >
              {options.providers.map(({ id, name }) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          {input("id", "Model id")}
          {input("name", "Display name")}
          <label htmlFor="insert-model-api">
            API
            <select
              id="insert-model-api"
              value={form.api}
              onChange={(event) => set("api", event.currentTarget.value)}
            >
              <option value="">The provider's own</option>
              {PROVIDER_APIS.map((api) => (
                <option key={api} value={api}>
                  {API_NAMES[api]}
                </option>
              ))}
            </select>
          </label>
          {input("contextWindow", "Context window (tokens)", true)}
          {input("maxTokens", "Max output tokens", true)}
        </div>
        <label className="vault-check">
          <input
            type="checkbox"
            checked={form.vision}
            onChange={(event) => set("vision", event.currentTarget.checked)}
          />
          Reads images
        </label>
        <label className="vault-check">
          <input
            type="checkbox"
            checked={form.reasoning}
            onChange={(event) => {
              const reasoning = event.currentTarget.checked;
              setForm((now) => ({
                ...now,
                reasoning,
                levels:
                  reasoning && now.levels.length === 0
                    ? ["off", "minimal", "low", "medium", "high"]
                    : now.levels,
              }));
            }}
          />
          Thinks before answering
        </label>
        {form.reasoning ? (
          <fieldset className="vault-choices">
            <legend className="vault-muted">Efforts it takes</legend>
            {MODEL_THINKING_LEVELS.map((level) => (
              <label key={level} className="vault-check">
                <input
                  type="checkbox"
                  checked={form.levels.includes(level)}
                  onChange={(event) => {
                    const on = event.currentTarget.checked;
                    setForm((now) => ({
                      ...now,
                      levels: on ? [...now.levels, level] : now.levels.filter((l) => l !== level),
                    }));
                  }}
                />
                {effortName(level)}
              </label>
            ))}
          </fieldset>
        ) : null}
        <details className="vault-advanced">
          <summary>
            Pricing <span className="vault-muted">· optional, dollars per million tokens</span>
          </summary>
          <div className="vault-field-grid models-grid">
            {(
              [
                ["input", "Input"],
                ["output", "Output"],
                ["cacheRead", "Cache read"],
                ["cacheWrite", "Cache write"],
              ] as const
            ).map(([field, label]) => (
              <label key={field} htmlFor={`insert-model-cost-${field}`}>
                {label}
                <input
                  id={`insert-model-cost-${field}`}
                  inputMode="decimal"
                  value={form.cost[field]}
                  onChange={(event) => {
                    const value = event.currentTarget.value;
                    setForm((now) => ({ ...now, cost: { ...now.cost, [field]: value } }));
                  }}
                />
              </label>
            ))}
          </div>
        </details>
      </fieldset>
      <Status error={error} />
      <div className="vault-actions">
        <button className="primary-button" type="submit" disabled={disabled || busy}>
          {busy ? "Saving…" : editing ? "Save model" : "Insert model"}
        </button>
        <button className="pill-button" type="button" onClick={onClose}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function OverrideModel({
  model,
  existing,
  disabled,
  onSave,
  onClose,
}: {
  readonly model: ModelChoice;
  /** The override in effect: a save replaces it whole, so its effort map is carried over. */
  readonly existing: Extract<ModelSetting, { kind: "override" }> | undefined;
  readonly disabled: boolean;
  readonly onSave: (model: ModelSetting) => Promise<MutationResult>;
  readonly onClose: () => void;
}) {
  const [contextWindow, setContextWindow] = useState(String(model.contextWindow));
  const [maxTokens, setMaxTokens] = useState(String(model.maxTokens));
  const { busy, error, run, fail } = useAction();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const checked = overrideSetting(model.provider, model.id, contextWindow, maxTokens);
    if (!checked.ok) {
      fail(checked.reason);
      return;
    }
    // Unchanged: no override is made for the catalog's own limits.
    const unchanged =
      contextWindow.trim() === String(model.contextWindow) &&
      maxTokens.trim() === String(model.maxTokens);
    if (checked.value === undefined || unchanged) {
      onClose();
      return;
    }
    const setting =
      existing?.thinkingLevelMap === undefined
        ? checked.value
        : { ...checked.value, thinkingLevelMap: existing.thinkingLevelMap };
    void run(() => onSave(setting)).then((ok) => {
      if (ok) onClose();
    });
  };
  return (
    <form
      className="models-add vault-fields"
      aria-label={`Edit limits of ${model.name}`}
      onSubmit={submit}
    >
      <h5>Limits of {model.name}</h5>
      <fieldset className="vault-fields" disabled={disabled || busy}>
        <div className="vault-field-grid models-grid">
          <label htmlFor="override-context">
            Context window (tokens)
            <input
              id="override-context"
              inputMode="numeric"
              value={contextWindow}
              onChange={(event) => setContextWindow(event.currentTarget.value)}
            />
          </label>
          <label htmlFor="override-max">
            Max output tokens
            <input
              id="override-max"
              inputMode="numeric"
              value={maxTokens}
              onChange={(event) => setMaxTokens(event.currentTarget.value)}
            />
          </label>
        </div>
      </fieldset>
      <p className="vault-muted">Compaction follows the new context window at once.</p>
      <Status error={error} />
      <div className="vault-actions">
        <button className="primary-button" type="submit" disabled={disabled || busy}>
          {busy ? "Saving…" : "Save limits"}
        </button>
        <button className="pill-button" type="button" onClick={onClose}>
          Cancel
        </button>
      </div>
    </form>
  );
}
