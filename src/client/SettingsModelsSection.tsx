/**
 * Settings → Models & Providers (COD-273): the agent's default model, thinking effort and compaction; the providers
 * with their Vault keys; and the models, with the owner's own and their overrides. Behind `models.configure`.
 *
 * Settings travel on the socket (`settings.update`, `provider.save`, `model.save` and their deletes), and the agent
 * answers each change with `options.updated`, which redraws this. A provider's API key never does: it goes over HTTPS
 * alone (`providerKeyApi`), from a password field the browser doesn't fill or keep.
 */
import {
  type FormEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import {
  MODEL_THINKING_LEVELS,
  PROVIDER_APIS,
  PROVIDER_SETTINGS_CHANGED,
  sameProviderSettings,
  type ModelChoice,
  type ModelDefaultsPatch,
  type ModelOptions,
  type DiscoveredModel,
  type ModelSetting,
  type ModelThinkingLevel,
  type ProviderSetting,
  type VaultLock,
} from "../protocol.ts";
import {
  addableBuiltins,
  authLabel,
  baseUrlError,
  clampEffort,
  compactionForm,
  compactionPolicy,
  customModelForm,
  customModelSetting,
  customProviderSetting,
  effortLevels,
  effortName,
  EMPTY_MODEL_FORM,
  findModel,
  groupModels,
  hasKey,
  modelSettingId,
  canSubmitBuiltin,
  modelKey,
  overrideOf,
  overrideSetting,
  parseModelKey,
  providerRows,
  providerDiscoveryRequest,
  providerKeyDraft,
  builtinProviderDraft,
  tokens,
  type CompactionForm,
  type CustomModelForm,
  type ProviderRow,
} from "./models-settings.ts";
import {
  applyProviderSteps,
  planProviderApply,
  providerStepLabel,
  providerModelChanges,
  revisePendingModel,
  staleResume,
  type ProviderApplyStep,
} from "./provider-apply.ts";
import type { MutationResult } from "./session/session-client.ts";
import { providerKeyApi, vaultApi } from "./vault-api.ts";

/** What the section changes on the agent (`usePiSession`). */
export interface ModelsActions {
  readonly updateSettings: (patch: ModelDefaultsPatch) => Promise<MutationResult>;
  readonly saveProvider: (
    provider: ProviderSetting,
    expected?: ProviderSetting | null,
  ) => Promise<MutationResult>;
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
          {options.modelsError === undefined ||
          options.providers.some(({ connection }) => connection !== undefined) ? null : (
            <p className="settings-card vault-error" role="alert">
              Some model lists can't be read right now: {options.modelsError}
            </p>
          )}
          <ModelsTabs
            panels={[
              <Providers
                options={options}
                disabled={disabled}
                actions={actions}
                keys={keys}
                lock={lock}
                onKeyChange={refreshLock}
                readLock={readLock}
              />,
              <AgentDefaults
                options={options}
                disabled={disabled}
                onSave={actions.updateSettings}
              />,
              <CompactionDefaults
                options={options}
                disabled={disabled}
                onSave={actions.updateSettings}
              />,
            ]}
          />
        </>
      )}
    </section>
  );
}

// ---- Pickers shared with a bot's details ----

const MODEL_TABS = ["Providers", "Defaults", "Compaction"] as const;

function ModelsTabs({ panels }: { readonly panels: readonly ReactNode[] }) {
  const [active, setActive] = useState(0);
  const id = useId();
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  return (
    <>
      <div className="models-tabs" role="tablist" aria-label="Models and providers">
        {MODEL_TABS.map((label, index) => (
          <button
            key={label}
            type="button"
            role="tab"
            id={id + "-tab-" + index}
            aria-controls={id + "-panel-" + index}
            aria-selected={active === index}
            tabIndex={active === index ? 0 : -1}
            ref={(node) => {
              buttons.current[index] = node;
            }}
            onClick={() => setActive(index)}
            onKeyDown={(event) => {
              let next: number;
              if (event.key === "Home") next = 0;
              else if (event.key === "End") next = MODEL_TABS.length - 1;
              else if (event.key === "ArrowLeft")
                next = (index + MODEL_TABS.length - 1) % MODEL_TABS.length;
              else if (event.key === "ArrowRight") next = (index + 1) % MODEL_TABS.length;
              else return;
              event.preventDefault();
              setActive(next);
              buttons.current[next]?.focus();
            }}
          >
            {label}
          </button>
        ))}
      </div>
      {MODEL_TABS.map((label, index) => (
        <div
          key={label}
          role="tabpanel"
          id={id + "-panel-" + index}
          aria-labelledby={id + "-tab-" + index}
          tabIndex={0}
          hidden={active !== index}
        >
          {panels[index]}
        </div>
      ))}
    </>
  );
}

/** A model picker grouped by provider. A missing ref is shown as it is. */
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

type ModelDetails = Pick<
  DiscoveredModel,
  "contextWindow" | "maxTokens" | "input" | "reasoning" | "supportedThinkingLevels"
>;

function ModelFacts({ model }: { readonly model: ModelDetails }) {
  const levels = MODEL_THINKING_LEVELS.filter((level) =>
    model.supportedThinkingLevels?.includes(level),
  );
  const effort =
    levels.length > 0
      ? "Effort: " + levels.map(effortName).join(", ")
      : model.reasoning === true
        ? "Thinking supported"
        : model.reasoning === false
          ? "No thinking"
          : undefined;
  const facts = [
    model.contextWindow === undefined ? undefined : tokens(model.contextWindow) + " context",
    model.maxTokens === undefined ? undefined : tokens(model.maxTokens) + " max output",
    model.input?.includes("image") ? "Vision" : undefined,
    effort,
  ].filter(Boolean);
  if (facts.length === 0) return null;
  return (
    <p className="vault-muted" aria-label="Model details">
      {facts.join(" · ")}
    </p>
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

const API_NAMES: Readonly<Record<(typeof PROVIDER_APIS)[number], string>> = {
  "openai-completions": "OpenAI-compatible (chat completions)",
  "openai-responses": "OpenAI-compatible (responses)",
  "anthropic-messages": "Anthropic-compatible",
  "google-generative-ai": "Google-compatible",
};

function Providers({
  options,
  disabled,
  actions,
  keys,
  lock,
  onKeyChange,
  readLock,
}: {
  readonly options: ModelOptions;
  readonly disabled: boolean;
  readonly actions: ModelsActions;
  readonly keys: ProviderKeys;
  readonly lock: VaultLock | undefined;
  readonly onKeyChange: () => void;
  readonly readLock: (() => Promise<VaultLock>) | undefined;
}) {
  const rows = providerRows(options);
  const [editor, setEditor] = useState<{ kind: "add" } | { kind: "edit" | "delete"; id: string }>();
  const { busy, error, run, fail } = useAction();
  const close = () => {
    fail(undefined);
    setEditor(undefined);
  };
  const locked = lock?.state === "locked";
  const row =
    editor?.kind === "edit" || editor?.kind === "delete"
      ? rows.find(({ id }) => id === editor.id)
      : undefined;
  useEffect(() => {
    if (editor !== undefined && editor.kind !== "add" && row === undefined) {
      fail(undefined);
      setEditor(undefined);
    }
  }, [editor, row, fail]);

  if (editor?.kind === "add" || (editor?.kind === "edit" && row !== undefined)) {
    return (
      <ProviderEditor
        key={row?.id ?? "add"}
        options={options}
        row={row}
        actions={actions}
        keys={keys}
        disabled={disabled}
        locked={locked}
        onKeyChange={onKeyChange}
        readLock={readLock}
        onClose={close}
      />
    );
  }

  return (
    <section className="vault-card models-card">
      <div className="models-directory-head">
        <h4>Providers</h4>
        <button
          className="primary-button"
          type="button"
          disabled={disabled || busy}
          onClick={() => setEditor({ kind: "add" })}
        >
          + Add provider
        </button>
      </div>
      {locked ? (
        <p role="status" className="vault-muted">
          The Vault is locked: {lock.reason}. You can still remove stored keys.
        </p>
      ) : null}
      {rows.length === 0 ? <p className="vault-muted">No providers configured.</p> : null}
      <ul className="models-directory">
        {rows.map((entry) => {
          const connection = options.providers.find(({ id }) => id === entry.id)?.connection;
          const state = entry.enabled
            ? (connection?.state ?? (hasKey(entry.authSource) ? "unchecked" : "no_key"))
            : "off";
          const label = {
            connected: "Connected",
            error: "Error",
            unchecked: "Not checked",
            no_key: "No key",
            off: "Off",
          }[state];
          const reason =
            connection?.state === "error" && entry.enabled ? connection.reason : undefined;
          const checkedAt =
            connection?.state === "connected"
              ? new Date(connection.checkedAt).toLocaleString()
              : undefined;
          return (
            <li key={entry.id} className="models-directory-row" data-provider={entry.id}>
              <div className="models-directory-details">
                <strong>{entry.name}</strong>
                <span className="models-connection" data-state={state} title={checkedAt}>
                  <span aria-hidden="true" />
                  {label}
                </span>
                <span className="vault-muted">
                  {[
                    entry.baseUrl,
                    entry.enabled
                      ? String(entry.modelCount) + (entry.modelCount === 1 ? " model" : " models")
                      : undefined,
                    entry.authSource === "none" ? "No key" : authLabel(entry.authSource),
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
                {reason === undefined ? null : (
                  <span className="vault-error models-connection-error" tabIndex={0} title={reason}>
                    {reason}
                  </span>
                )}
              </div>
              <div className="vault-actions">
                <button
                  type="button"
                  disabled={disabled || busy}
                  onClick={() => setEditor({ kind: "edit", id: entry.id })}
                >
                  Edit<span className="models-sr-only"> {entry.name}</span>
                </button>
                <button
                  type="button"
                  className="vault-danger"
                  disabled={disabled || busy}
                  onClick={() => {
                    fail(undefined);
                    setEditor({ kind: "delete", id: entry.id });
                  }}
                >
                  Delete<span className="models-sr-only"> {entry.name}</span>
                </button>
              </div>
            </li>
          );
        })}
      </ul>
      {editor?.kind !== "delete" || row === undefined ? null : (
        <ProviderDeleteConfirmation
          name={row.name}
          disabled={disabled}
          busy={busy}
          error={error}
          onCancel={close}
          onDelete={() => {
            void run(() => actions.deleteProvider(row.id)).then((ok) => {
              if (ok) {
                onKeyChange();
                close();
              }
            });
          }}
        />
      )}
    </section>
  );
}

export function ProviderDeleteConfirmation({
  name,
  disabled,
  busy,
  error,
  onCancel,
  onDelete,
}: {
  readonly name: string;
  readonly disabled: boolean;
  readonly busy: boolean;
  readonly error: string | undefined;
  readonly onCancel: () => void;
  readonly onDelete: () => void;
}) {
  return (
    <section className="models-confirm" aria-labelledby="models-delete-title">
      <h5 id="models-delete-title">Delete {name}?</h5>
      <p>
        This removes the provider’s stored Vault key, chosen models, custom models and limit
        overrides. Any Worker environment key stays configured.
      </p>
      <Status error={error} />
      <div className="vault-actions">
        <button
          type="button"
          className="vault-danger"
          disabled={disabled || busy}
          onClick={onDelete}
        >
          {busy ? "Deleting…" : "Delete provider"}
        </button>
        <button type="button" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </section>
  );
}

type ModelWithLimits = Pick<
  ModelChoice,
  "id" | "name" | "provider" | "contextWindow" | "maxTokens"
>;

type ModelDraftEditor =
  | { readonly kind: "custom"; readonly form: CustomModelForm; readonly editing: boolean }
  | { readonly kind: "override"; readonly model: ModelWithLimits };

export function ProviderEditor({
  options,
  row,
  actions,
  keys,
  disabled,
  locked,
  onKeyChange,
  readLock,
  onClose,
}: {
  readonly options: ModelOptions;
  readonly row: ProviderRow | undefined;
  readonly actions: ModelsActions;
  readonly keys: ProviderKeys;
  readonly disabled: boolean;
  readonly locked: boolean;
  readonly onKeyChange: () => void;
  readonly readLock: (() => Promise<VaultLock>) | undefined;
  readonly onClose: () => void;
}) {
  const addable = addableBuiltins(options);
  const [prior] = useState<ProviderSetting | undefined>(
    () =>
      row?.setting ??
      (row?.kind === "builtin" ? { kind: "builtin", id: row.id, enabled: row.enabled } : undefined),
  );
  const [originalSetting] = useState(row?.setting ?? null);
  const [{ choice, key }, setCredentials] = useState(() =>
    providerKeyDraft(row?.id ?? addable[0]?.id ?? ""),
  );
  const setKey = (key: string) => setCredentials((previous) => ({ ...previous, key }));
  const [custom, setCustom] = useState(
    row?.kind === "custom" || (row === undefined && choice === ""),
  );
  const [stale, setStale] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const [rolledBack, setRolledBack] = useState(false);
  const [identity, setIdentity] = useState(prior?.kind === "custom" ? prior.id : "");
  const [name, setName] = useState(prior?.kind === "custom" ? prior.name : "");
  const [baseUrl, setBaseUrl] = useState(prior?.baseUrl ?? "");
  const [showAdvanced, setShowAdvanced] = useState(custom || prior?.baseUrl !== undefined);
  const [api, setApi] = useState(prior?.kind === "custom" ? prior.api : PROVIDER_APIS[0]);
  const [enabled, setEnabled] = useState(prior?.enabled ?? true);
  const [removeKey, setRemoveKey] = useState(false);
  const [chosen, setChosen] = useState<readonly string[]>();
  const [models, setModels] = useState<ReadonlyMap<string, ModelSetting | null>>(new Map());
  const [modelEditor, setModelEditor] = useState<ModelDraftEditor>();
  const [discovered, setDiscovered] = useState<readonly DiscoveredModel[]>();
  const [discoveredCatalog, setDiscoveredCatalog] = useState<ReadonlyMap<string, DiscoveredModel>>(
    new Map(),
  );
  const [discoveryError, setDiscoveryError] = useState<string>();
  const [discovering, setDiscovering] = useState(false);
  const [query, setQuery] = useState("");
  const [remaining, setRemaining] = useState<readonly ProviderApplyStep[]>();
  const [resumeExpected, setResumeExpected] = useState<ProviderSetting | null>();
  const [completed, setCompleted] = useState<readonly string[]>([]);
  const { busy, error, run, fail } = useAction();
  const id = custom ? identity.trim() : choice;
  const builtin = (options.builtinProviders ?? []).find((provider) => provider.id === id);
  const selectionMissing =
    row === undefined && !custom && !attempted && !canSubmitBuiltin(addable, choice);
  // The key write and its rollback use HTTPS. Their options snapshots can still be arriving over the socket.
  const waitingForRollback =
    rolledBack &&
    selectionMissing &&
    builtin?.authSource === "vault" &&
    !options.providers.some((provider) => provider.id === id) &&
    !options.providerConfig?.providers.some((provider) => provider.id === id);
  const blockedSelection = stale || selectionMissing;
  const editConflict =
    row !== undefined &&
    (row.setting?.baseUrl !== prior?.baseUrl || row.enabled !== prior?.enabled);
  useEffect(() => {
    if (waitingForRollback) return;
    if (rolledBack) setRolledBack(false);
    if (selectionMissing) setStale(true);
  }, [waitingForRollback, rolledBack, selectionMissing]);
  const authSource = row?.authSource ?? builtin?.authSource;
  const shippedEnvKey = builtin?.shippedEnvKey === true || authSource === "env";
  const headers = row?.setting?.kind === "custom" ? row.setting.headers : undefined;
  const currentModels = options.models.filter((model) => model.provider === id);
  const currentCatalog = currentModels.filter((model) => model.source === "builtin");
  const savedChosen = row?.setting?.kind === "builtin" ? row.setting.chosenModels : undefined;
  const picked = chosen ?? savedChosen ?? currentCatalog.map((model) => model.id);
  const modelSettings = (options.providerConfig?.models ?? []).filter(
    (model) => model.provider === id,
  );
  const catalog = new Map(currentCatalog.map((model) => [model.id, model]));
  const customModels = new Map<string, ModelSetting>();
  for (const model of modelSettings) if (model.kind === "custom") customModels.set(model.id, model);
  for (const [modelId, model] of models) {
    if (model?.kind === "custom") customModels.set(modelId, model);
    if (model === null) customModels.delete(modelId);
  }
  const controlsDisabled = disabled || busy || discovering;
  const editingDisabled = controlsDisabled || remaining !== undefined;

  function resetDiscovery() {
    setDiscovered(undefined);
    setDiscoveryError(undefined);
    setQuery("");
  }

  function selectProvider(value: string) {
    setCustom(value === "custom");
    setCredentials(providerKeyDraft(value === "custom" ? "" : value));
    setStale(false);
    setAttempted(false);
    setRolledBack(false);
    fail(undefined);
    setBaseUrl("");
    setShowAdvanced(value === "custom");
    setRemoveKey(false);
    setChosen(undefined);
    setDiscoveredCatalog(new Map());
    setModels(new Map());
    setModelEditor(undefined);
    resetDiscovery();
  }

  function setting(): ProviderSetting {
    const url = baseUrl.trim();
    const urlError = custom || url !== "" ? baseUrlError(url) : undefined;
    if (urlError !== undefined) {
      setShowAdvanced(true);
      throw new Error(urlError);
    }
    if (custom) {
      const checked = customProviderSetting({ id, name, baseUrl, api }, enabled, headers);
      if (!checked.ok) throw new Error(checked.reason);
      return checked.value;
    }
    return builtinProviderDraft(id, enabled, url, chosen, !blockedSelection);
  }

  async function discover() {
    setDiscoveryError(undefined);
    setDiscovered(undefined);
    setDiscovering(true);
    try {
      if (editConflict)
        throw new Error("Provider settings changed. Reopen the editor before fetching models.");
      const provider = setting();
      const saved = options.providerConfig?.providers.find((item) => item.id === id);
      const request = providerDiscoveryRequest(
        provider,
        saved,
        row?.enabled === true,
        key,
        removeKey,
      );
      const { models: found } = await keys.discover(request);
      setDiscovered(found);
      setDiscoveredCatalog(
        (previous) =>
          new Map([
            ...previous,
            ...found.filter((model) => model.inCatalog).map((model) => [model.id, model] as const),
          ]),
      );
    } catch (failure) {
      const reason = failure instanceof Error ? failure.message : String(failure);
      if (/base\s*url/i.test(reason)) setShowAdvanced(true);
      setDiscoveryError(reason);
    } finally {
      setDiscovering(false);
    }
  }

  function stageModel(modelId: string, model: ModelSetting | null) {
    if (remaining === undefined) {
      setModels((previous) => new Map(previous).set(modelId, model));
      return;
    }
    const nextSteps = revisePendingModel(remaining, modelId, model);
    if (!nextSteps.length) {
      onClose();
      return;
    }
    setRemaining(nextSteps);
    if (model === null) {
      setModels((previous) => {
        const next = new Map(previous);
        next.delete(modelId);
        return next;
      });
    } else {
      setModels((previous) => new Map(previous).set(modelId, model));
    }
  }

  const canReviseModel = (modelId: string) =>
    remaining?.some(
      (step) =>
        step.kind === "model" &&
        step.change.kind === "save" &&
        modelSettingId(step.change.model) === modelId,
    ) ?? false;

  function selectCatalog(modelId: string, checked: boolean) {
    setChosen(
      checked ? [...new Set([...picked, modelId])] : picked.filter((item) => item !== modelId),
    );
  }

  async function apply() {
    const apiKey = key.trim();
    let steps = remaining;
    let expected = resumeExpected;
    try {
      if (steps === undefined) {
        if (editConflict) {
          setKey("");
          throw new Error("Provider settings changed. Reopen the editor before applying changes.");
        }
        const provider = setting();
        const current = options.providerConfig?.providers.find((item) => item.id === id) ?? null;
        const matchesOriginal = sameProviderSettings(
          current,
          originalSetting,
          chosen === undefined,
        );
        if (
          row === undefined
            ? current !== null && !(current.kind === "builtin" && current.removed)
            : !matchesOriginal
        ) {
          setKey("");
          throw new Error(PROVIDER_SETTINGS_CHANGED);
        }
        expected = current;
        if (
          provider.kind === "builtin" &&
          provider.enabled &&
          !row?.defaultOn &&
          !locked &&
          apiKey === "" &&
          !hasKey(authSource) &&
          row?.enabled !== true
        ) {
          throw new Error("Enter a key before turning this provider on.");
        }
        steps = planProviderApply({
          provider,
          prior,
          hadVaultKey: authSource === "vault",
          shippedEnvKey,
          locked,
          key: apiKey,
          removeKey,
          models: providerModelChanges(modelSettings, models, chosen),
        });
      } else if (
        staleResume(
          options.providerConfig?.providers.find((item) => item.id === id) ?? null,
          expected,
        )
      ) {
        setKey("");
        throw new Error(PROVIDER_SETTINGS_CHANGED);
      }
      if (locked && steps.some((step) => step.kind === "key"))
        throw new Error("The Vault is locked. Open it to save a key.");
      if (apiKey === "" && steps.some((step) => step.kind === "key"))
        throw new Error("Re-enter the API key to continue.");
    } catch (failure) {
      fail(failure instanceof Error ? failure.message : String(failure));
      return;
    }
    setAttempted(true);
    setRolledBack(false);
    setKey("");
    const currentSteps = steps;
    const ok = await run(async () => {
      if (readLock !== undefined && currentSteps.some((step) => step.kind === "key")) {
        try {
          const currentLock = await readLock();
          if (currentLock.state !== "open") {
            if (remaining === undefined) setAttempted(false);
            return { ok: false, message: "Open the Vault before saving a key." };
          }
        } catch {
          if (remaining === undefined) setAttempted(false);
          return { ok: false, message: "Could not check the Vault. Try Apply again." };
        }
      }
      const result = await applyProviderSteps(
        {
          ...actions,
          saveKey: (provider, value, expected) =>
            keys.save(provider, value, baseUrl.trim() || null, expected),
          removeKey: keys.remove,
        },
        id,
        currentSteps,
        apiKey,
        expected,
      );
      setCompleted((previous) => [
        ...previous,
        ...currentSteps.slice(0, result.completed).map(providerStepLabel),
      ]);
      if (result.error !== undefined) {
        if (currentSteps[result.completed]?.kind === "provider" && /base\s*url/i.test(result.error))
          setShowAdvanced(true);
        if (remaining !== undefined || result.completed > 0) {
          setResumeExpected(result.expectedProvider);
          setRemaining(currentSteps.slice(result.completed));
        } else {
          setRolledBack(result.rolledBackKey === true);
          setAttempted(false);
        }
        return { ok: false, message: result.error };
      }
    });
    onKeyChange();
    if (ok) onClose();
  }

  const addModel = (result?: DiscoveredModel) =>
    setModelEditor({
      kind: "custom",
      editing: false,
      form: {
        ...EMPTY_MODEL_FORM,
        provider: id,
        id: result?.id ?? "",
        name: result?.name ?? "",
        api: result?.api ?? "",
        contextWindow: result?.contextWindow?.toString() ?? "",
        maxTokens: result?.maxTokens?.toString() ?? "",
        reasoning: result?.reasoning ?? false,
        vision: result?.input?.includes("image") ?? false,
        levels:
          result?.supportedThinkingLevels ??
          (result?.reasoning ? ["off", "minimal", "low", "medium", "high"] : []),
      },
    });
  const saveDraftModel = async (model: ModelSetting): Promise<MutationResult> => {
    if (
      model.kind === "custom" &&
      modelEditor?.kind === "custom" &&
      !modelEditor.editing &&
      (customModels.has(model.id) || picked.includes(model.id))
    ) {
      return { ok: false, message: "A model with this ID is already selected." };
    }
    stageModel(modelSettingId(model), model);
    return { ok: true };
  };

  return (
    <section
      className="vault-card models-card models-editor"
      aria-labelledby="models-provider-editor"
    >
      <h4 id="models-provider-editor">{row === undefined ? "Add provider" : "Edit " + row.name}</h4>
      {stale ? (
        <p className="vault-error" role="alert">
          The selected provider is no longer available. Choose a provider again.
        </p>
      ) : null}
      {waitingForRollback ? (
        <p className="vault-muted" role="status">
          Refreshing provider availability…
        </p>
      ) : null}
      <fieldset className="vault-fields" disabled={editingDisabled}>
        {row === undefined ? (
          <label>
            Provider
            <select
              value={custom ? "custom" : stale ? "" : choice}
              onChange={(event) => selectProvider(event.currentTarget.value)}
            >
              <option value="" disabled>
                Choose a provider
              </option>
              {addable.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
              {(attempted || waitingForRollback) &&
              !custom &&
              !canSubmitBuiltin(addable, choice) ? (
                <option value={choice}>{builtin?.name ?? choice}</option>
              ) : null}
              <option value="custom">Custom API</option>
            </select>
          </label>
        ) : null}
        {custom ? (
          <div className="vault-field-grid models-grid">
            <label>
              Provider ID
              <input
                value={identity}
                readOnly={row !== undefined || attempted}
                onChange={(event) => {
                  setIdentity(event.currentTarget.value);
                  setKey("");
                  setModels(new Map());
                  setModelEditor(undefined);
                  resetDiscovery();
                }}
              />
            </label>
            <label>
              Name
              <input value={name} onChange={(event) => setName(event.currentTarget.value)} />
            </label>
            <label>
              API
              <select
                value={api}
                onChange={(event) => {
                  setApi(event.currentTarget.value as typeof api);
                  resetDiscovery();
                }}
              >
                {PROVIDER_APIS.map((value) => (
                  <option key={value} value={value}>
                    {API_NAMES[value]}
                  </option>
                ))}
              </select>
            </label>
          </div>
        ) : null}
        <label className="vault-check">
          <input
            type="checkbox"
            checked={enabled}
            onChange={(event) => setEnabled(event.currentTarget.checked)}
          />{" "}
          Enabled
        </label>
        <details
          className="vault-advanced"
          open={showAdvanced}
          onToggle={(event) => setShowAdvanced(event.currentTarget.open)}
        >
          <summary>Customised settings</summary>
          <label>
            Base URL
            <input
              type="url"
              value={baseUrl}
              placeholder={row?.baseUrl ?? builtin?.baseUrl}
              onChange={(event) => {
                setBaseUrl(event.currentTarget.value);
                resetDiscovery();
              }}
            />
          </label>
          {row !== undefined ? (
            <p className="vault-muted">Changing the endpoint clears its stored Vault key.</p>
          ) : null}
          {headers === undefined ? null : (
            <dl>
              {Object.entries(headers).map(([header, value]) => (
                <div key={header}>
                  <dt>{header}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
            </dl>
          )}
        </details>
      </fieldset>
      <KeyField
        id="provider-editor-key"
        value={key}
        required={false}
        disabled={
          controlsDisabled ||
          locked ||
          (remaining !== undefined && !remaining.some((step) => step.kind === "key"))
        }
        onChange={(value) => {
          setKey(value);
          setRemoveKey(false);
          resetDiscovery();
        }}
      />
      <p className="vault-muted">
        {locked
          ? "The Vault is locked. You can still remove a stored key."
          : !custom && baseUrl.trim() !== ""
            ? "A custom base URL requires a Vault key."
            : authSource === "env" || (prior?.baseUrl !== undefined && shippedEnvKey)
              ? "Env key active. Paste a key to override it in the Vault."
              : authSource === "vault"
                ? "Saved in Vault. Paste a key to replace it."
                : null}
      </p>
      {row !== undefined && (authSource === "vault" || locked) ? (
        <label className="vault-check">
          <input
            type="checkbox"
            checked={removeKey}
            disabled={editingDisabled}
            onChange={(event) => {
              setRemoveKey(event.currentTarget.checked);
              setKey("");
              resetDiscovery();
            }}
          />{" "}
          Remove key on Apply
        </label>
      ) : null}
      <section className="models-editor-models" aria-label="Selected models">
        <div className="models-directory-head">
          <h5>Models</h5>
          <div className="vault-actions">
            <button
              type="button"
              disabled={editingDisabled || blockedSelection || id === ""}
              onClick={() => void discover()}
            >
              {discovering ? "Fetching…" : "Fetch available models"}
            </button>
            <button
              type="button"
              disabled={editingDisabled || blockedSelection || id === ""}
              onClick={() => addModel()}
            >
              + Add model
            </button>
          </div>
        </div>
        <Status error={discoveryError} />
        {discovered === undefined ? null : (
          <section className="models-discovery" aria-label="Available models">
            <div className="models-directory-head">
              <h5>Available models</h5>
              <button type="button" onClick={resetDiscovery}>
                Close
              </button>
            </div>
            <label>
              Search models
              <input
                type="search"
                value={query}
                onChange={(event) => setQuery(event.currentTarget.value)}
              />
            </label>
            <ul>
              {discovered
                .filter((model) =>
                  (model.name + " " + model.id).toLowerCase().includes(query.toLowerCase()),
                )
                .map((model) => (
                  <li key={model.id}>
                    {!custom && model.inCatalog ? (
                      <label className="vault-check">
                        <input
                          type="checkbox"
                          checked={picked.includes(model.id)}
                          disabled={editingDisabled}
                          onChange={(event) => selectCatalog(model.id, event.currentTarget.checked)}
                        />{" "}
                        <span>
                          {model.name} <span className="vault-muted">{model.id}</span>
                        </span>
                      </label>
                    ) : (
                      <button
                        type="button"
                        disabled={editingDisabled}
                        onClick={() => addModel(model)}
                      >
                        Add model · {model.name} <span className="vault-muted">{model.id}</span>
                      </button>
                    )}
                    <ModelFacts model={catalog.get(model.id) ?? model} />
                  </li>
                ))}
            </ul>
          </section>
        )}
        <ul className="models-directory">
          {picked.map((modelId) => {
            const live = catalog.get(modelId);
            const found = discoveredCatalog.get(modelId);
            const staged = models.get(modelId);
            const facts = live ?? found;
            const override =
              staged?.kind === "override" ? staged : overrideOf(options, id, modelId);
            const contextWindow = override?.contextWindow ?? facts?.contextWindow;
            const maxTokens = override?.maxTokens ?? facts?.maxTokens;
            const model =
              contextWindow === undefined || maxTokens === undefined
                ? undefined
                : {
                    id: modelId,
                    provider: id,
                    name: facts?.name ?? modelId,
                    contextWindow,
                    maxTokens,
                  };
            return (
              <li key={modelId} className="models-directory-row" data-model={id + "/" + modelId}>
                <div className="models-directory-details">
                  <strong>{facts?.name ?? modelId}</strong>
                  {facts?.name === undefined ? null : (
                    <span className="vault-muted">{modelId}</span>
                  )}
                  <ModelFacts
                    model={{
                      ...facts,
                      ...(contextWindow === undefined ? {} : { contextWindow }),
                      ...(maxTokens === undefined ? {} : { maxTokens }),
                    }}
                  />
                </div>
                <div className="vault-actions">
                  {model === undefined ? null : (
                    <button
                      type="button"
                      disabled={
                        controlsDisabled || (remaining !== undefined && !canReviseModel(modelId))
                      }
                      onClick={() => setModelEditor({ kind: "override", model })}
                    >
                      Edit limits
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={
                      controlsDisabled || (remaining !== undefined && !canReviseModel(modelId))
                    }
                    onClick={() =>
                      remaining === undefined
                        ? selectCatalog(modelId, false)
                        : stageModel(modelId, null)
                    }
                  >
                    {remaining === undefined ? "Remove" : "Discard model change"}
                  </button>
                </div>
              </li>
            );
          })}
          {[...customModels.values()].map((model) =>
            model.kind === "custom" ? (
              <li key={model.id} className="models-directory-row" data-model={id + "/" + model.id}>
                <div className="models-directory-details">
                  <strong>{model.name}</strong>
                  <span className="vault-muted">{model.id}</span>
                  <ModelFacts
                    model={{ ...model, supportedThinkingLevels: customModelForm(model).levels }}
                  />
                </div>
                <div className="vault-actions">
                  <button
                    type="button"
                    disabled={
                      controlsDisabled || (remaining !== undefined && !canReviseModel(model.id))
                    }
                    onClick={() =>
                      setModelEditor({
                        kind: "custom",
                        editing: true,
                        form: customModelForm(model),
                      })
                    }
                  >
                    Edit
                  </button>
                  <button
                    type="button"
                    disabled={
                      controlsDisabled || (remaining !== undefined && !canReviseModel(model.id))
                    }
                    onClick={() => stageModel(model.id, null)}
                  >
                    {remaining === undefined ? "Remove" : "Discard model change"}
                  </button>
                </div>
              </li>
            ) : null,
          )}
        </ul>
        {modelEditor?.kind === "custom" ? (
          <InsertModel
            key={modelEditor.form.id}
            initial={modelEditor.form}
            editing={modelEditor.editing}
            disabled={controlsDisabled}
            onSave={saveDraftModel}
            onClose={() => setModelEditor(undefined)}
          />
        ) : null}
        {modelEditor?.kind === "override" ? (
          <OverrideModel
            key={modelEditor.model.id}
            model={modelEditor.model}
            existing={overrideOf(options, id, modelEditor.model.id)}
            disabled={controlsDisabled}
            onSave={saveDraftModel}
            onClose={() => setModelEditor(undefined)}
          />
        ) : null}
      </section>
      <Status error={error} />
      <ProviderApplyProgress
        completed={completed}
        remaining={remaining}
        disabled={controlsDisabled}
        onDiscard={(next) => {
          if (next.length === 0) onClose();
          else setRemaining(next);
        }}
      />
      <div className="vault-actions">
        <button
          type="button"
          className="primary-button"
          disabled={controlsDisabled || blockedSelection || modelEditor !== undefined}
          onClick={() => void apply()}
        >
          {busy ? "Applying…" : remaining === undefined ? "Apply" : "Retry remaining changes"}
        </button>
        <button type="button" disabled={busy || discovering} onClick={onClose}>
          {remaining === undefined ? "Cancel" : "Close"}
        </button>
      </div>
    </section>
  );
}

export function ProviderApplyProgress({
  completed,
  remaining,
  disabled,
  onDiscard,
}: {
  readonly completed: readonly string[];
  readonly remaining: readonly ProviderApplyStep[] | undefined;
  readonly disabled: boolean;
  readonly onDiscard: (steps: readonly ProviderApplyStep[]) => void;
}) {
  return (
    <>
      {remaining?.map((step) =>
        step.kind === "model" && step.change.kind === "delete" ? (
          <button
            type="button"
            key={step.change.id}
            disabled={disabled}
            onClick={() => onDiscard(remaining.filter((candidate) => candidate !== step))}
          >
            Discard removal of {step.change.id}
          </button>
        ) : null,
      )}
      {completed.length === 0 ? null : (
        <p role="status" className="vault-muted">
          Completed: {completed.join(", ")}.
        </p>
      )}
    </>
  );
}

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

function InsertModel({
  initial,
  editing,
  disabled,
  onSave,
  onClose,
}: {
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
  readonly model: ModelWithLimits;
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
