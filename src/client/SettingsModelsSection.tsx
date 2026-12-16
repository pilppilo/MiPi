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
import { ChoiceMenu } from "./ChoiceMenu.tsx";
import {
  DEFAULT_MODEL_CONTEXT_WINDOW,
  DEFAULT_MODEL_MAX_TOKENS,
  MAX_MODEL_ID_CHARACTERS,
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
  type ThinkingLevelMap,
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
  tokenCount,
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
import {
  keyedPage,
  Page,
  PageStack,
  SubPages,
  useDirty,
  usePages,
  useSubPage,
} from "./settings-nav.tsx";
import {
  ActionRow,
  Caption,
  CheckRow,
  ChoiceRow,
  DeleteRow,
  Dot,
  FieldRow,
  Footnote,
  Group,
  InfoRow,
  MaskedRow,
  NavRow,
  Notice,
  Pill,
  PILL_ICONS,
  SwitchRow,
} from "./settings-ui.tsx";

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
      <Footnote tone="danger" role="alert">
        {error}
      </Footnote>
    );
  }
  return notice === undefined ? null : <Footnote role="status">{notice}</Footnote>;
}

type ModelsPage =
  | { readonly kind: "provider"; readonly id: string }
  | { readonly kind: "add-provider" }
  | { readonly kind: "fine-tune" };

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
  const { pages, open, back } = usePages<ModelsPage>();
  const locked = lock?.state === "locked";
  const close = () => back({ discard: true });

  const list = (
    <Page title="Models & Providers">
      <section aria-labelledby="models-heading" className="models-settings">
        <h3 id="models-heading" className="visually-hidden">
          Models &amp; Providers
        </h3>
        <Footnote>
          Which models MiPi and its bots run on, how hard they think, and when a long chat is
          summarised. Provider keys are kept in the Vault and never leave it.
        </Footnote>
        {options === undefined ? (
          <Footnote role="status">The model settings haven't arrived yet.</Footnote>
        ) : (
          <>
            {options.modelsError === undefined ||
            options.providers.some(({ connection }) => connection !== undefined) ? null : (
              <Notice tone="danger" role="alert">
                Some model lists can't be read right now: {options.modelsError}
              </Notice>
            )}
            <Providers
              options={options}
              disabled={disabled}
              lock={lock}
              onOpen={(id) => open({ kind: "provider", id })}
              onAdd={() => open({ kind: "add-provider" })}
            />
            <AgentDefaults options={options} disabled={disabled} onSave={actions.updateSettings} />
            <LongChats
              options={options}
              disabled={disabled}
              onSave={actions.updateSettings}
              onFineTune={() => open({ kind: "fine-tune" })}
            />
          </>
        )}
      </section>
    </Page>
  );

  const pageFor = (page: ModelsPage) => {
    if (options === undefined) return null;
    switch (page.kind) {
      case "fine-tune":
        return (
          <CompactionPage
            options={options}
            disabled={disabled}
            onSave={actions.updateSettings}
            onDone={close}
          />
        );
      case "add-provider":
      case "provider": {
        const row =
          page.kind === "provider"
            ? providerRows(options).find(({ id }) => id === page.id)
            : undefined;
        if (page.kind === "provider" && row === undefined) {
          // Deleted meanwhile (another tab, or this one's Delete): nothing is left to edit.
          return (
            <Page title="Provider" backLabel="Models & Providers">
              <Footnote role="status">This provider is no longer configured.</Footnote>
            </Page>
          );
        }
        return (
          <ProviderEditor
            key={row?.id ?? "add"}
            options={options}
            row={row}
            actions={actions}
            keys={keys}
            disabled={disabled}
            locked={locked}
            onKeyChange={refreshLock}
            readLock={readLock}
            onClose={close}
          />
        );
      }
      default: {
        const _: never = page;
        return _;
      }
    }
  };

  return (
    <PageStack>
      {[keyedPage("list", list), ...pages.map(({ key, page }) => keyedPage(key, pageFor(page)))]}
    </PageStack>
  );
}

// ---- Pickers shared with a bot's details ----

/** A model picker grouped by provider. A missing ref is shown as it is. */
export function ModelPicker({
  id,
  options,
  value,
  disabled,
  onChange,
  label,
  className,
  rowTitle,
}: {
  readonly id: string;
  readonly options: ModelOptions;
  readonly value: string;
  readonly disabled: boolean;
  readonly onChange: (key: string) => void;
  readonly label?: string;
  readonly className?: string;
  readonly rowTitle?: string;
}) {
  const groups = groupModels(options);
  const known = options.models.some(
    (model) => modelKey({ provider: model.provider, modelId: model.id }) === value,
  );
  const ref = parseModelKey(value);
  return (
    <ChoiceMenu
      className={className}
      leading={
        rowTitle === undefined ? undefined : <span className="ui-row-title">{rowTitle}</span>
      }
      variant={rowTitle === undefined ? "compact" : "row"}
      title={rowTitle}
      id={id}
      value={value}
      disabled={disabled}
      aria-label={label}
      onChange={onChange}
      options={
        known || ref === undefined
          ? []
          : [{ value, label: `${ref.provider}/${ref.modelId} (not available)` }]
      }
      groups={groups.map((group) => ({
        label: group.name,
        options: group.models.map((model) => ({
          value: modelKey({ provider: model.provider, modelId: model.id }),
          label: model.name,
        })),
      }))}
    />
  );
}

/** The efforts the model takes: a model that doesn't reason offers `Off` alone. */
export function EffortPicker({
  id,
  model,
  value,
  disabled,
  onChange,
  className,
  rowTitle,
  label,
}: {
  readonly id: string;
  readonly model: ModelChoice | undefined;
  readonly value: ModelThinkingLevel;
  readonly disabled: boolean;
  readonly onChange: (level: ModelThinkingLevel) => void;
  readonly className?: string;
  readonly rowTitle?: string;
  readonly label?: string;
}) {
  const levels = effortLevels(model);
  return (
    <ChoiceMenu
      className={className}
      leading={
        rowTitle === undefined ? undefined : <span className="ui-row-title">{rowTitle}</span>
      }
      variant={rowTitle === undefined ? "compact" : "row"}
      title={rowTitle}
      id={id}
      aria-label={label}
      value={clampEffort(model, value)}
      disabled={disabled || levels.length < 2}
      onChange={(choiceValue) => onChange(choiceValue as ModelThinkingLevel)}
      options={levels.map((level) => ({ value: level, label: effortName(level) }))}
    />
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

/** Defaults: the model and the thinking a bot without its own uses. Each choice applies at once. */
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
  const model = findModel(options, parseModelKey(key));

  /** Saves the pair at once; a refusal puts the agent's own values back. */
  const apply = (nextKey: string, nextEffort: ModelThinkingLevel) => {
    const ref = parseModelKey(nextKey);
    const nextModel = findModel(options, ref);
    if (ref === undefined || nextModel === undefined) {
      fail("Pick a model the agent lists");
      return;
    }
    const level = clampEffort(nextModel, nextEffort);
    setKey(nextKey);
    setEffort(level);
    void run(() => onSave({ defaultModel: ref, defaultThinkingLevel: level })).then((ok) => {
      if (!ok) {
        setKey(modelKey(options.defaultModel));
        setEffort(options.defaultThinkingLevel);
      }
    });
  };

  return (
    <section aria-labelledby="models-defaults-heading">
      <Caption id="models-defaults-heading">Defaults</Caption>
      <div className="ui-group" role="group" aria-labelledby="models-defaults-heading">
        <ModelPicker
          rowTitle="Model"
          id="models-default-model"
          className="ui-row ui-row--plain ui-row--choice"
          options={options}
          value={key}
          disabled={disabled || busy}
          onChange={(next) => apply(next, effort)}
        />
        <EffortPicker
          rowTitle="Thinking"
          id="models-default-effort"
          className="ui-row ui-row--plain ui-row--choice"
          model={model}
          value={effort}
          disabled={disabled || busy}
          onChange={(next) => apply(key, next)}
        />
        <ActionRow
          disabled={disabled || busy}
          onClick={() =>
            void run(
              () => onSave({ defaultModel: null, defaultThinkingLevel: null }),
              "Back to the built-in model and effort.",
            )
          }
        >
          Use built-in defaults
        </ActionRow>
      </div>
      <Footnote>
        A bot without its own model or thinking uses these. Changes apply at once.
        {model === undefined ? null : (
          <>
            {" "}
            <ModelFacts model={model} />
          </>
        )}
      </Footnote>
      <Status error={error} notice={notice} />
    </section>
  );
}

/** Long chats: whether a chat is summarised as its context fills up, and the numbers on their own page. */
function LongChats({
  options,
  disabled,
  onSave,
  onFineTune,
}: {
  readonly options: ModelOptions;
  readonly disabled: boolean;
  readonly onSave: (patch: ModelDefaultsPatch) => Promise<MutationResult>;
  readonly onFineTune: () => void;
}) {
  const { busy, error, run } = useAction();
  const { compaction } = options;
  return (
    <section aria-labelledby="models-compaction-heading">
      <Caption id="models-compaction-heading">Long chats</Caption>
      <div className="ui-group" role="group" aria-labelledby="models-compaction-heading">
        <SwitchRow
          title="Summarise when the context fills up"
          checked={compaction.enabled}
          disabled={disabled || busy}
          onChange={(enabled) => void run(() => onSave({ compaction: { ...compaction, enabled } }))}
        />
        <NavRow
          title="Fine-tune"
          value={`Reserve ${tokens(compaction.reserveTokens)} · keep ${tokens(compaction.keepRecentTokens)}`}
          onClick={onFineTune}
        />
      </div>
      <Footnote>
        When a chat nears its model's context window, the older part is summarised so it can go on.
      </Footnote>
      <Status error={error} />
    </section>
  );
}

/** Fine-tune: compaction's numbers, on an edit page of their own. */
function CompactionPage({
  options,
  disabled,
  onSave,
  onDone,
}: {
  readonly options: ModelOptions;
  readonly disabled: boolean;
  readonly onSave: (patch: ModelDefaultsPatch) => Promise<MutationResult>;
  readonly onDone: () => void;
}) {
  const formId = useId();
  const [form, setForm] = useState(() => compactionForm(options.compaction));
  const [dirty, setDirty] = useState(false);
  useResetOn(JSON.stringify(options.compaction), () => {
    if (!dirty) setForm(compactionForm(options.compaction));
  });
  useDirty(dirty);
  const { busy, error, run, fail } = useAction();
  const contextWindow = findModel(options, options.defaultModel)?.contextWindow;
  const save = (event: FormEvent) => {
    event.preventDefault();
    const policy = compactionPolicy(form, contextWindow);
    if (!policy.ok) {
      fail(policy.reason);
      return;
    }
    void run(() => onSave({ compaction: policy.value })).then((ok) => {
      if (!ok) return;
      setDirty(false);
      onDone();
    });
  };
  const field = (name: keyof Omit<CompactionForm, "enabled">, label: string, hint: string) => (
    <FieldRow label={label} htmlFor={`models-compaction-${name}`}>
      <input
        id={`models-compaction-${name}`}
        inputMode="numeric"
        aria-label={`${label} ${hint}`}
        value={form[name]}
        onChange={(event) => {
          setDirty(true);
          setForm({ ...form, [name]: event.currentTarget.value });
        }}
      />
    </FieldRow>
  );
  return (
    <Page
      title="Fine-tune"
      backLabel="Models & Providers"
      actions={
        <Pill
          primary
          type="submit"
          form={formId}
          icon={PILL_ICONS.save}
          disabled={disabled || busy || !dirty}
        >
          {busy ? "Saving…" : "Save"}
        </Pill>
      }
    >
      <form id={formId} aria-labelledby="models-finetune-heading" onSubmit={save}>
        <h3 id="models-finetune-heading" className="visually-hidden">
          Context &amp; compaction
        </h3>
        <fieldset className="ui-fieldset" disabled={disabled || busy}>
          <Group label="Compaction">
            {field("reserveTokens", "Reserve", "(room kept for the answer)")}
            {field("keepRecentTokens", "Keep recent", "(kept word for word)")}
            {field("backgroundTokens", "Background", "(0: off)")}
          </Group>
        </fieldset>
        <Footnote>
          Reserve is the room kept for the answer; the most recent part is kept word for word; a
          background threshold of 0 turns summarising ahead of time off.{" "}
          {contextWindow === undefined
            ? "The default model's context window isn't known."
            : `The default model's context window: ${tokens(contextWindow)} tokens. Summarising starts at ${tokens(
                Math.max(0, contextWindow - (Number(form.reserveTokens) || 0)),
              )}.`}
        </Footnote>
        <Status error={error} />
        <Group label="Built-in">
          <ActionRow
            disabled={disabled || busy}
            onClick={() =>
              void run(() => onSave({ compaction: null })).then((ok) => {
                if (!ok) return;
                setDirty(false);
                onDone();
              })
            }
          >
            Use built-in compaction
          </ActionRow>
        </Group>
      </form>
    </Page>
  );
}

type ModelDetails = Pick<
  DiscoveredModel,
  "contextWindow" | "maxTokens" | "input" | "reasoning" | "supportedThinkingLevels"
>;

/** Published effort maps are complete. Partial owner overrides still need the active catalog facts. */
function completeEfforts(map: ThinkingLevelMap | undefined) {
  return map !== undefined && MODEL_THINKING_LEVELS.every((level) => map[level] !== undefined)
    ? MODEL_THINKING_LEVELS.filter((level) => map[level] !== null)
    : undefined;
}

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
  return <span className="models-facts">{facts.join(" · ")}</span>;
}

// ---- Providers ----

const API_NAMES: Readonly<Record<(typeof PROVIDER_APIS)[number], string>> = {
  "openai-completions": "OpenAI-compatible (chat completions)",
  "openai-responses": "OpenAI-compatible (responses)",
  "anthropic-messages": "Anthropic-compatible",
  "google-generative-ai": "Google-compatible",
};

const CONNECTION_WORDS = {
  connected: "Working",
  error: "Error",
  unchecked: "Not checked",
  no_key: "No key",
  off: "Off",
} as const;

const CONNECTION_DOTS = {
  connected: "ok",
  error: "error",
  unchecked: "off",
  no_key: "waiting",
  off: "off",
} as const;

/** Providers: one row each, its state on the right, then Add provider. */
function Providers({
  options,
  disabled,
  lock,
  onOpen,
  onAdd,
}: {
  readonly options: ModelOptions;
  readonly disabled: boolean;
  readonly lock: VaultLock | undefined;
  readonly onOpen: (id: string) => void;
  readonly onAdd: () => void;
}) {
  const rows = providerRows(options);
  return (
    <section aria-labelledby="models-providers-heading">
      <Caption id="models-providers-heading">Providers</Caption>
      <div className="ui-group" role="group" aria-labelledby="models-providers-heading">
        {rows.map((entry) => {
          const connection = options.providers.find(({ id }) => id === entry.id)?.connection;
          const state = entry.enabled
            ? (connection?.state ?? (hasKey(entry.authSource) ? "unchecked" : "no_key"))
            : "off";
          const reason =
            connection?.state === "error" && entry.enabled ? connection.reason : undefined;
          const detail =
            reason ??
            [
              entry.baseUrl,
              entry.enabled
                ? String(entry.modelCount) + (entry.modelCount === 1 ? " model" : " models")
                : undefined,
              entry.authSource === "none" ? "No key" : authLabel(entry.authSource),
            ]
              .filter(Boolean)
              .join(" · ");
          return (
            <div key={entry.id} className="models-row" data-provider={entry.id}>
              <NavRow
                title={entry.name}
                detail={detail}
                detailTone={reason === undefined ? undefined : "danger"}
                value={
                  <>
                    <Dot state={CONNECTION_DOTS[state]} />
                    {CONNECTION_WORDS[state]}
                  </>
                }
                valueTone={state === "error" ? "danger" : undefined}
                label={`${entry.name}: ${CONNECTION_WORDS[state]}`}
                disabled={disabled}
                onClick={() => onOpen(entry.id)}
              />
            </div>
          );
        })}
        <ActionRow disabled={disabled} onClick={onAdd}>
          Add provider
        </ActionRow>
      </div>
      {rows.length === 0 ? <Footnote>No providers configured.</Footnote> : null}
      {lock?.state === "locked" ? (
        <Footnote role="status">
          The Vault is locked: {lock.reason}. You can still remove stored keys.
        </Footnote>
      ) : null}
    </section>
  );
}

/** A chosen catalog model with its limits known: its facts, with any staged or saved override applied. */
type ModelWithLimits = Pick<
  ModelChoice,
  "id" | "name" | "provider" | "contextWindow" | "maxTokens"
> &
  ModelDetails;

type ModelDraftEditor =
  | {
      readonly kind: "custom";
      readonly form: CustomModelForm;
      readonly editing: boolean;
      readonly defaults?: DiscoveredModel;
    }
  /** A chosen catalog model whose limits can be changed. Its facts are read fresh, so a staged change shows. */
  | { readonly kind: "override"; readonly id: string }
  /** A chosen catalog model whose limits aren't known: only its facts and Remove. */
  | { readonly kind: "catalog"; readonly id: string };

/** A provider page's own pages. */
type ProviderPage = "connection" | "discover" | "model" | "model-fine-tune";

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
  const sub = useSubPage<ProviderPage>();
  const [keyOpen, setKeyOpen] = useState(false);
  const [touched, setTouched] = useState(false);
  useDirty(touched);
  const [api, setApi] = useState(prior?.kind === "custom" ? prior.api : PROVIDER_APIS[0]);
  const [enabled, setEnabled] = useState(prior?.enabled ?? true);
  const [removeKey, setRemoveKey] = useState(false);
  const [chosen, setChosen] = useState<readonly string[]>();
  const [models, setModels] = useState<ReadonlyMap<string, ModelSetting | null>>(new Map());
  const [removedCustom, setRemovedCustom] = useState<
    ReadonlyMap<string, Extract<ModelSetting, { kind: "custom" }>>
  >(new Map());
  const [modelEditor, setModelEditor] = useState<ModelDraftEditor>();
  // Each opening of a chosen model's Fine-tune starts from its current limits: the page stays mounted under the
  // model page, so a new key drops whatever was typed and left there.
  const [fineTuneVisit, setFineTuneVisit] = useState(0);
  const [modelError, setModelError] = useState<string>();
  const [lookingUp, setLookingUp] = useState(false);
  const lookup = useRef<AbortController>(null);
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
  // A formerly custom ID may also be selected in the new catalog. Display and edit the effective row only once.
  const savedCustom = new Set(
    modelSettings.filter((model) => model.kind === "custom").map((model) => model.id),
  );
  const pickedCatalog = picked.filter((modelId) => !savedCustom.has(modelId));
  const isCatalog = (model: DiscoveredModel) =>
    !custom && model.inCatalog && !savedCustom.has(model.id);
  function effectiveCustom(model: Extract<ModelSetting, { kind: "custom" }>) {
    if (!model.reasoning || model.supportedThinkingLevels !== undefined) return model;
    const active = currentModels.find((item) => item.id === model.id && item.source === "custom");
    return active === undefined
      ? model
      : { ...model, supportedThinkingLevels: active.supportedThinkingLevels };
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
    setRemoveKey(false);
    setChosen(undefined);
    setDiscoveredCatalog(new Map());
    setModels(new Map());
    setRemovedCustom(new Map());
    setModelEditor(undefined);
    resetDiscovery();
  }

  function setting(): ProviderSetting {
    const url = baseUrl.trim();
    const urlError = custom || url !== "" ? baseUrlError(url) : undefined;
    if (urlError !== undefined) {
      if (!sub.stack.includes("connection")) sub.open("connection");
      throw new Error(urlError);
    }
    if (custom) {
      const checked = customProviderSetting({ id, name, baseUrl, api }, enabled, headers);
      if (!checked.ok) throw new Error(checked.reason);
      return checked.value;
    }
    return builtinProviderDraft(id, enabled, url, chosen, !blockedSelection);
  }

  /** The provider's live model list, as the form describes the provider now; kept for the pickers below. */
  async function fetchLiveModels(): Promise<readonly DiscoveredModel[]> {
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
    return found;
  }

  async function discover() {
    setDiscoveryError(undefined);
    setDiscovered(undefined);
    setDiscovering(true);
    try {
      await fetchLiveModels();
    } catch (failure) {
      const reason = failure instanceof Error ? failure.message : String(failure);
      if (/base\s*url/i.test(reason) && !sub.stack.includes("connection")) sub.open("connection");
      setDiscoveryError(reason);
    } finally {
      setDiscovering(false);
    }
  }

  function stageModel(modelId: string, model: ModelSetting | null) {
    if (remaining === undefined) {
      const previous = customModels.get(modelId);
      if (model === null && previous?.kind === "custom") {
        setRemovedCustom((removed) => new Map(removed).set(modelId, previous));
      } else if (model !== null && removedCustom.has(modelId)) {
        setRemovedCustom((removed) => {
          const next = new Map(removed);
          next.delete(modelId);
          return next;
        });
      }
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
        if (
          currentSteps[result.completed]?.kind === "provider" &&
          /base\s*url/i.test(result.error) &&
          !sub.stack.includes("connection")
        )
          sub.open("connection");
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

  /** A chosen catalog model's facts with the staged override, else the saved one, applied. */
  function chosenModel(modelId: string) {
    const base = catalog.get(modelId) ?? discoveredCatalog.get(modelId);
    const staged = models.get(modelId);
    const override = staged?.kind === "override" ? staged : overrideOf(options, id, modelId);
    const levels = completeEfforts(override?.thinkingLevelMap);
    const facts =
      base === undefined || levels === undefined
        ? base
        : { ...base, supportedThinkingLevels: levels };
    const contextWindow = override?.contextWindow ?? facts?.contextWindow;
    const maxTokens = override?.maxTokens ?? facts?.maxTokens;
    const model: ModelWithLimits | undefined =
      contextWindow === undefined || maxTokens === undefined
        ? undefined
        : {
            id: modelId,
            provider: id,
            name: facts?.name ?? modelId,
            contextWindow,
            maxTokens,
            reasoning: facts?.reasoning,
            supportedThinkingLevels: facts?.supportedThinkingLevels,
            input: facts?.input,
          };
    return { facts, override, contextWindow, maxTokens, model };
  }
  const overrideEditor = modelEditor?.kind === "override" ? chosenModel(modelEditor.id) : undefined;

  const editModel = (editor: ModelDraftEditor) => {
    setModelError(undefined);
    setModelEditor(editor);
    sub.open("model");
  };

  function cancelLookup() {
    lookup.current?.abort();
    lookup.current = null;
    setLookingUp(false);
  }

  function changeModelForm(form: CustomModelForm) {
    setModelEditor((draft) => {
      if (draft?.kind !== "custom") return draft;
      if (!draft.editing && form.id.trim() !== draft.form.id.trim()) {
        // Another ID: its facts are looked up again. A name the own catalog filled in (read-only) goes with them;
        // one the owner typed stays.
        const filled = !custom && draft.defaults?.inCatalog === true;
        return {
          ...draft,
          defaults: undefined,
          form: { ...EMPTY_MODEL_FORM, provider: id, id: form.id, name: filled ? "" : form.name },
        };
      }
      return { ...draft, form };
    });
    setModelError(undefined);
  }

  async function resolveModel(draft: Extract<ModelDraftEditor, { kind: "custom" }>) {
    if (draft.editing || draft.defaults !== undefined) return draft;
    const modelId = draft.form.id.trim();
    if (modelId === "" || /\s/.test(modelId) || modelId.length > MAX_MODEL_ID_CHARACTERS) {
      setModelError(
        modelId === ""
          ? "Enter the model ID"
          : `Use a model ID of at most ${MAX_MODEL_ID_CHARACTERS} characters without spaces`,
      );
      return undefined;
    }
    // Before a lookup and before Fine-tune opens: a model already on this provider isn't added again.
    if (customModels.has(modelId) || pickedCatalog.includes(modelId)) {
      setModelError("A model with this ID is already selected.");
      return undefined;
    }
    const removed = removedCustom.get(modelId);
    if (removed !== undefined) {
      const restored = {
        ...draft,
        editing: true,
        form: {
          ...customModelForm(effectiveCustom(removed)),
          name: draft.form.name.trim() || removed.name,
        },
      };
      setModelEditor(restored);
      return restored;
    }
    const existing = currentModels.find((model) => model.id === modelId);
    let defaults: Omit<DiscoveredModel, "api"> | undefined =
      discovered?.find((model) => model.id === modelId) ??
      discoveredCatalog.get(modelId) ??
      (existing === undefined
        ? undefined
        : { ...existing, inCatalog: existing.source === "builtin" });
    if (defaults === undefined) {
      if (lookup.current !== null) return undefined;
      const controller = new AbortController();
      lookup.current = controller;
      setLookingUp(true);
      try {
        // MIPI-150: the provider's own list first, so a typed ID gets its real limits and thinking levels (a model
        // that can't turn thinking off doesn't get Off). Any failure falls back to the shipped catalogs.
        defaults = await Promise.race([
          fetchLiveModels()
            .then((found) => found.find((model) => model.id === modelId))
            .catch(() => undefined),
          new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 8000)),
        ]);
        if (controller.signal.aborted) return undefined;
        defaults ??= await keys.lookupModel(
          { provider: id, modelId },
          AbortSignal.any([controller.signal, AbortSignal.timeout(4000)]),
        );
      } catch {
        if (controller.signal.aborted) return undefined;
      } finally {
        if (lookup.current === controller) {
          lookup.current = null;
          setLookingUp(false);
        }
      }
      if (controller.signal.aborted) return undefined;
    }
    defaults ??= { id: modelId, name: modelId, inCatalog: false };
    const resolved = {
      ...draft,
      defaults,
      form: {
        ...modelFormFromDiscovery(id, defaults),
        name: !custom && defaults.inCatalog ? defaults.name : draft.form.name,
      },
    };
    setModelEditor(resolved);
    return resolved;
  }

  async function openModelFineTune(draft: Extract<ModelDraftEditor, { kind: "custom" }>) {
    setModelError(undefined);
    if (await resolveModel(draft)) sub.show("model-fine-tune");
  }

  async function submitModel(draft: Extract<ModelDraftEditor, { kind: "custom" }>) {
    setModelError(undefined);
    const resolved = await resolveModel(draft);
    if (resolved === undefined) return;
    const { form, defaults } = resolved;
    const modelId = form.id.trim();
    if (!resolved.editing && (customModels.has(modelId) || pickedCatalog.includes(modelId))) {
      setModelError("A model with this ID is already selected.");
      return;
    }
    if (!custom && defaults?.inCatalog) {
      const editLimits = catalogDraftOverride(form, defaults);
      if (!editLimits.ok) {
        setModelError(editLimits.reason);
        sub.show("model-fine-tune");
        return;
      }
      selectCatalog(modelId, true);
      setDiscoveredCatalog((previous) => new Map(previous).set(modelId, defaults));
      if (editLimits.value !== undefined) {
        stageModel(modelId, editLimits.value);
      }
    } else {
      const checked = customModelSetting({
        ...form,
        name: form.name.trim() || defaults?.name || "",
      });
      if (!checked.ok) {
        setModelError(checked.reason);
        sub.show("model-fine-tune");
        return;
      }
      const removed = removedCustom.get(modelId);
      let setting = checked.value;
      // Restoring a row as it was should not pin previously inherited effort defaults.
      if (
        setting.kind === "custom" &&
        removed?.reasoning === true &&
        removed.supportedThinkingLevels === undefined &&
        setting.supportedThinkingLevels?.join() ===
          customModelForm(effectiveCustom(removed)).levels.join()
      ) {
        const { supportedThinkingLevels: _levels, ...inherited } = setting;
        setting = inherited;
      }
      stageModel(modelId, setting);
    }
    setTouched(true);
    sub.back();
  }

  function toggleDiscovered(model: DiscoveredModel, checked: boolean) {
    setTouched(true);
    if (isCatalog(model)) {
      selectCatalog(model.id, checked);
      return;
    }
    if (!checked) {
      stageModel(model.id, null);
      return;
    }
    const saved = removedCustom.get(model.id);
    if (saved !== undefined) {
      stageModel(model.id, saved);
      return;
    }
    const next = customModelSetting(modelFormFromDiscovery(id, model));
    if (!next.ok) {
      setDiscoveryError(next.reason);
      return;
    }
    stageModel(model.id, next.value);
  }

  // Fine-tune closed, by its Back, Esc or the browser's back: its error goes with it, so the model page doesn't
  // show it. An error the model page set itself (on Add) stays.
  const shownStack = useRef(sub.stack);
  useEffect(() => {
    if (shownStack.current.includes("model-fine-tune") && !sub.stack.includes("model-fine-tune")) {
      setModelError(undefined);
    }
    shownStack.current = sub.stack;
  }, [sub.stack]);

  // A model's page closed (Back, its own Save): its draft goes with it.
  useEffect(() => {
    if (!sub.stack.includes("model")) {
      lookup.current?.abort();
      lookup.current = null;
      setLookingUp(false);
      setModelEditor(undefined);
    }
  }, [sub.stack]);
  useEffect(() => () => lookup.current?.abort(), []);

  const title = row === undefined ? "Add provider" : row.name;
  const host = (baseUrl.trim() || row?.baseUrl || builtin?.baseUrl || "").replace(
    /^https?:\/\//,
    "",
  );
  const keyStatus =
    authSource === "vault"
      ? "In the Vault"
      : authSource === "env"
        ? "Set for this lane"
        : undefined;
  const connectionError = options.providers.find((provider) => provider.id === id)?.connection;
  const removeModel = (modelId: string, catalogModel: boolean) => {
    setTouched(true);
    if (catalogModel && remaining === undefined) selectCatalog(modelId, false);
    else stageModel(modelId, null);
  };
  const modelRevisable = (modelId: string) =>
    !controlsDisabled && (remaining === undefined || canReviseModel(modelId));
  const keyHint = locked
    ? "The Vault is locked. You can still remove a stored key."
    : !custom && baseUrl.trim() !== ""
      ? "A custom base URL requires a Vault key."
      : authSource === "env" || (prior?.baseUrl !== undefined && shippedEnvKey)
        ? "Env key active. Paste a key to override it in the Vault."
        : authSource === "vault"
          ? "Saved in Vault. Paste a key to replace it."
          : undefined;

  const main = (
    <Page
      title={title}
      backLabel="Models & Providers"
      actions={
        <Pill
          primary
          icon={PILL_ICONS.save}
          disabled={
            controlsDisabled ||
            blockedSelection ||
            modelEditor !== undefined ||
            (row !== undefined && !touched && remaining === undefined)
          }
          onClick={() => void apply()}
        >
          {busy ? "Saving…" : remaining === undefined ? "Save" : "Retry"}
        </Pill>
      }
    >
      <section className="models-editor" aria-labelledby="models-provider-editor">
        <h3 id="models-provider-editor" className="visually-hidden">
          {row === undefined ? "Add provider" : "Edit " + row.name}
        </h3>
        {stale ? (
          <Footnote tone="danger" role="alert">
            The selected provider is no longer available. Choose a provider again.
          </Footnote>
        ) : null}
        {waitingForRollback ? (
          <Footnote role="status">Refreshing provider availability…</Footnote>
        ) : null}
        <fieldset className="ui-fieldset" disabled={editingDisabled}>
          <Group label={title}>
            {row === undefined ? (
              <ChoiceRow
                title="Provider"
                id="provider-editor-choice"
                value={custom ? "custom" : stale ? "" : choice}
                onChange={(choiceValue) => {
                  setTouched(true);
                  selectProvider(choiceValue);
                }}
                options={[
                  { value: "", label: "Choose a provider", disabled: true },
                  ...addable.map((item) => ({ value: item.id, label: item.name })),
                  ...((attempted || waitingForRollback) &&
                  !custom &&
                  !canSubmitBuiltin(addable, choice)
                    ? [{ value: choice, label: builtin?.name ?? choice }]
                    : []),
                  { value: "custom", label: "Custom API" },
                ]}
              />
            ) : null}
            {custom ? (
              <>
                <FieldRow label="ID">
                  <input
                    value={identity}
                    aria-label="Provider ID"
                    placeholder="my-gateway"
                    readOnly={row !== undefined || attempted}
                    onChange={(event) => {
                      setTouched(true);
                      setIdentity(event.currentTarget.value);
                      setKey("");
                      setModels(new Map());
                      setRemovedCustom(new Map());
                      setModelEditor(undefined);
                      resetDiscovery();
                    }}
                  />
                </FieldRow>
                <FieldRow label="Name">
                  <input
                    value={name}
                    placeholder="My gateway"
                    onChange={(event) => {
                      setTouched(true);
                      setName(event.currentTarget.value);
                    }}
                  />
                </FieldRow>
              </>
            ) : null}
            <SwitchRow
              title="On"
              checked={enabled}
              onChange={(next) => {
                setTouched(true);
                setEnabled(next);
              }}
            />
            {keyStatus !== undefined && !keyOpen && key === "" ? (
              <MaskedRow
                label="Key"
                value={removeKey ? "Removed when saved" : keyStatus}
                action="Replace"
                disabled={
                  controlsDisabled ||
                  locked ||
                  (remaining !== undefined && !remaining.some((step) => step.kind === "key"))
                }
                onAction={() => setKeyOpen(true)}
              />
            ) : (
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
                  setTouched(true);
                  setKey(value);
                  setRemoveKey(false);
                  resetDiscovery();
                }}
              />
            )}
            <NavRow
              title="Connection"
              value={[host, custom ? API_NAMES[api] : undefined].filter(Boolean).join(" · ")}
              onClick={() => sub.open("connection")}
            />
          </Group>
        </fieldset>
        {keyHint === undefined ? null : <Footnote>{keyHint}</Footnote>}
        {row !== undefined && (authSource === "vault" || locked) ? (
          <Group label="Stored key">
            <SwitchRow
              title="Remove key on Apply"
              detail="The stored key goes when you save."
              checked={removeKey}
              disabled={editingDisabled}
              onChange={(next) => {
                setTouched(true);
                setRemoveKey(next);
                setKey("");
                resetDiscovery();
              }}
            />
          </Group>
        ) : null}
        {connectionError?.state === "error" && enabled ? (
          <Notice
            tone="danger"
            role="alert"
            action={
              <Pill
                disabled={editingDisabled || blockedSelection || id === ""}
                onClick={() => void discover()}
              >
                Try again
              </Pill>
            }
          >
            {connectionError.reason}
          </Notice>
        ) : null}
        {discoveryError === undefined ? null : (
          <Notice tone="danger" role="alert">
            {discoveryError}
          </Notice>
        )}
        <section aria-label="Selected models">
          <Caption>Models</Caption>
          <div className="ui-group" role="group" aria-label="Models">
            {pickedCatalog.map((modelId) => {
              const { facts, contextWindow, maxTokens, model } = chosenModel(modelId);
              return (
                <div key={modelId} className="models-row" data-model={id + "/" + modelId}>
                  <NavRow
                    title={facts?.name ?? modelId}
                    detail={
                      <>
                        {facts?.name === undefined ? null : (
                          <span className="ui-mono">{modelId}</span>
                        )}
                        {facts?.name === undefined ? null : " · "}
                        <ModelFacts
                          model={{
                            ...facts,
                            ...(contextWindow === undefined ? {} : { contextWindow }),
                            ...(maxTokens === undefined ? {} : { maxTokens }),
                          }}
                        />
                      </>
                    }
                    disabled={!modelRevisable(modelId)}
                    onClick={() =>
                      editModel(
                        model === undefined
                          ? { kind: "catalog", id: modelId }
                          : { kind: "override", id: modelId },
                      )
                    }
                  />
                </div>
              );
            })}
            {[...customModels.values()].map((model) =>
              model.kind === "custom" ? (
                <div
                  key={model.id}
                  className="models-directory-row"
                  data-model={id + "/" + model.id}
                >
                  <NavRow
                    title={model.name}
                    detail={
                      <>
                        <span className="ui-mono">{model.id}</span>
                        {" · "}
                        <ModelFacts
                          model={{
                            ...model,
                            supportedThinkingLevels: customModelForm(effectiveCustom(model)).levels,
                          }}
                        />
                      </>
                    }
                    disabled={!modelRevisable(model.id)}
                    onClick={() =>
                      editModel({
                        kind: "custom",
                        editing: true,
                        form: customModelForm(effectiveCustom(model)),
                      })
                    }
                  />
                </div>
              ) : null,
            )}
            <ActionRow
              disabled={editingDisabled || blockedSelection || id === ""}
              onClick={() =>
                editModel({
                  kind: "custom",
                  editing: false,
                  form: { ...EMPTY_MODEL_FORM, provider: id },
                })
              }
            >
              Add model
            </ActionRow>
            <ActionRow
              disabled={editingDisabled || blockedSelection || id === ""}
              onClick={() => {
                sub.open("discover");
                void discover();
              }}
            >
              {discovering ? "Fetching…" : "Fetch available models"}
            </ActionRow>
          </div>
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
        {row === undefined ? null : (
          <DeleteRow
            label="Delete provider"
            name={row.name}
            note="This removes the provider’s stored Vault key, chosen models, custom models and limit overrides. Any Worker environment key stays configured."
            disabled={busy || discovering}
            onDelete={async () => {
              const result = await actions.deleteProvider(row.id);
              if (!result.ok) throw new Error(result.message);
              onKeyChange();
              onClose();
            }}
          />
        )}
      </section>
    </Page>
  );

  const connection = (
    <Page title="Connection" backLabel={title} onBack={sub.back}>
      <fieldset className="ui-fieldset" disabled={editingDisabled}>
        <Group label="Connection">
          <FieldRow label="Base URL">
            <input
              type="url"
              value={baseUrl}
              aria-label="Base URL"
              placeholder={row?.baseUrl ?? builtin?.baseUrl ?? "https://"}
              onChange={(event) => {
                setTouched(true);
                setBaseUrl(event.currentTarget.value);
                resetDiscovery();
              }}
            />
          </FieldRow>
          {custom ? (
            <ChoiceRow
              title="API"
              id="provider-editor-api"
              value={api}
              onChange={(choiceValue) => {
                setTouched(true);
                setApi(choiceValue as typeof api);
                resetDiscovery();
              }}
              options={PROVIDER_APIS.map((value) => ({ value, label: API_NAMES[value] }))}
            />
          ) : null}
        </Group>
      </fieldset>
      {row !== undefined ? (
        <Footnote>Changing the endpoint clears its stored Vault key.</Footnote>
      ) : null}
      {headers === undefined ? null : (
        <Group
          caption="Headers"
          footnote="Sent with every request. Set when the provider was added."
        >
          {Object.entries(headers).map(([header, value]) => (
            <InfoRow key={header} title={<span className="ui-mono">{header}</span>} value={value} />
          ))}
        </Group>
      )}
      {/* A bad base URL brings this page up: its reason shows here too, not only under it (MIPI-130 review). */}
      {discoveryError === undefined ? null : (
        <Notice tone="danger" role="alert">
          {discoveryError}
        </Notice>
      )}
      <Status error={error} />
    </Page>
  );

  // A refresh proposes changes, never writes them. The normal Save path applies only the rows the owner accepts.
  const effortUpdates = (discovered ?? []).flatMap((found) => {
    const levels = completeEfforts(found.publishedEfforts);
    if (levels === undefined || found.publishedEfforts === undefined) return [];
    const own = customModels.get(found.id);
    const { facts, override } = chosenModel(found.id);
    const current =
      own?.kind === "custom"
        ? customModelForm(effectiveCustom(own)).levels
        : isCatalog(found) && picked.includes(found.id)
          ? facts?.supportedThinkingLevels
          : undefined;
    if (current === undefined || current.join() === levels.join()) return [];
    // Keep deliberate wire aliases on levels that are still supported.
    const thinkingLevelMap = { ...found.publishedEfforts };
    for (const level of levels) {
      const alias = override?.thinkingLevelMap?.[level];
      if (typeof alias === "string") thinkingLevelMap[level] = alias;
    }
    const update: ModelSetting =
      own?.kind === "custom"
        ? { ...own, reasoning: true, supportedThinkingLevels: levels }
        : {
            ...override,
            kind: "override",
            provider: id,
            modelId: found.id,
            thinkingLevelMap,
          };
    return [
      <ActionRow
        key={found.id}
        disabled={editingDisabled}
        onClick={() => {
          setTouched(true);
          stageModel(found.id, update);
        }}
      >
        Use provider efforts for {found.id}: {current.map(effortName).join(", ") || "Off"} →{" "}
        {levels.map(effortName).join(", ")}
      </ActionRow>,
    ];
  });

  function discoveryFacts(found: DiscoveredModel): ModelDetails {
    const selected = customModels.get(found.id);
    const customRow = selected ?? removedCustom.get(found.id);
    if (customRow?.kind === "custom") {
      return {
        ...customRow,
        supportedThinkingLevels: customModelForm(effectiveCustom(customRow)).levels,
      };
    }
    // For catalog rows show the efforts that selecting the row actually uses. Any published
    // difference is shown separately for review, never silently applied by the checkbox.
    return isCatalog(found) ? (chosenModel(found.id).model ?? found) : found;
  }

  const discovery = (
    <Page title="Available models" backLabel={title} onBack={sub.back}>
      <section aria-label="Available models">
        {discovering ? <Footnote role="status">Fetching the models…</Footnote> : null}
        {discoveryError === undefined ? null : (
          <Notice
            tone="danger"
            role="alert"
            action={<Pill onClick={() => void discover()}>Try again</Pill>}
          >
            {discoveryError}
          </Notice>
        )}
        {discovered === undefined ? null : (
          <>
            <Group label="Search">
              <FieldRow label="Search">
                <input
                  type="search"
                  value={query}
                  aria-label="Search models"
                  placeholder="Name or id"
                  onChange={(event) => setQuery(event.currentTarget.value)}
                />
              </FieldRow>
            </Group>
            {effortUpdates.length > 0 ? (
              <Group label="Effort changes · choose which to save">{effortUpdates}</Group>
            ) : null}
            <Group label="Models found">
              {discovered
                .filter((model) =>
                  (model.name + " " + model.id).toLowerCase().includes(query.toLowerCase()),
                )
                .map((model) => (
                  <CheckRow
                    key={model.id}
                    title={model.name}
                    detail={
                      <>
                        <span className="ui-mono">{model.id}</span>
                        {" · "}
                        <ModelFacts model={discoveryFacts(model)} />
                      </>
                    }
                    checked={
                      isCatalog(model)
                        ? pickedCatalog.includes(model.id)
                        : customModels.has(model.id)
                    }
                    disabled={editingDisabled}
                    onChange={(event) => toggleDiscovered(model, event.currentTarget.checked)}
                  />
                ))}
            </Group>
          </>
        )}
      </section>
    </Page>
  );

  const removal = (modelId: string, catalogModel: boolean) =>
    modelRevisable(modelId) ? (
      <DeleteRow
        label={remaining === undefined ? "Remove model" : "Discard model change"}
        verb="Remove"
        name={modelId}
        note="It goes when you save the provider."
        onDelete={async () => {
          removeModel(modelId, catalogModel);
          sub.back();
        }}
      />
    ) : null;

  const ownDraft =
    !custom && modelEditor?.kind === "custom" && modelEditor.defaults?.inCatalog === true;
  const modelPage =
    modelEditor === undefined ? null : modelEditor.kind === "custom" ? (
      <InsertModel
        form={modelEditor.form}
        editing={modelEditor.editing}
        catalog={ownDraft}
        catalogLimits={ownDraft ? modelEditor.defaults : undefined}
        disabled={controlsDisabled || lookingUp}
        busy={lookingUp}
        error={modelError}
        backLabel={title}
        onBack={() => {
          cancelLookup();
          sub.back();
        }}
        onChange={changeModelForm}
        onFineTune={() => void openModelFineTune(modelEditor)}
        onSave={() => void submitModel(modelEditor)}
        removal={modelEditor.editing ? removal(modelEditor.form.id, false) : null}
      />
    ) : modelEditor.kind === "override" && overrideEditor?.model !== undefined ? (
      <Page title={overrideEditor.model.name} backLabel={title} onBack={sub.back}>
        <Group label="Model">
          <InfoRow title="ID" value={overrideEditor.model.id} />
          <InfoRow title="Name" value={overrideEditor.model.name} />
          <NavRow
            title="Fine-tune"
            detail={<ModelFacts model={overrideEditor.model} />}
            onClick={() => {
              setFineTuneVisit((visit) => visit + 1);
              sub.open("model-fine-tune");
            }}
            disabled={controlsDisabled}
          />
        </Group>
        {removal(overrideEditor.model.id, true)}
      </Page>
    ) : (
      <Page title={modelEditor.id} backLabel={title} onBack={sub.back}>
        <Footnote>This model's limits aren't known, so they can't be changed here.</Footnote>
        {removal(modelEditor.id, true)}
      </Page>
    );

  const fineTune =
    modelEditor?.kind === "custom" ? (
      <FineTuneModel
        form={modelEditor.form}
        catalog={ownDraft}
        disabled={controlsDisabled}
        error={modelError}
        backLabel={modelEditor.form.name.trim() || modelEditor.defaults?.name || "Model"}
        onBack={sub.back}
        onChange={changeModelForm}
        onDone={() => {
          const { form } = modelEditor;
          const checked =
            ownDraft && modelEditor.defaults !== undefined
              ? catalogDraftOverride(form, modelEditor.defaults)
              : customModelSetting(form);
          if (checked.ok) sub.back();
          else setModelError(checked.reason);
        }}
      />
    ) : overrideEditor?.model !== undefined ? (
      <OverrideModel
        key={`${overrideEditor.model.id}:${fineTuneVisit}`}
        model={overrideEditor.model}
        existing={overrideEditor.override}
        disabled={controlsDisabled}
        backLabel={overrideEditor.model.name}
        onBack={sub.back}
        onSave={async (model) => {
          setTouched(true);
          stageModel(modelSettingId(model), model);
          return { ok: true };
        }}
        removal={null}
      />
    ) : null;

  return (
    <SubPages
      stack={sub.stack}
      main={main}
      pages={[
        ["connection", connection],
        ["discover", discovery],
        ["model", modelPage],
        ["model-fine-tune", fineTune],
      ]}
    />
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
      {remaining?.some((step) => step.kind === "model" && step.change.kind === "delete") ? (
        <Group label="Waiting removals">
          {remaining.map((step) =>
            step.kind === "model" && step.change.kind === "delete" ? (
              <ActionRow
                key={step.change.id}
                disabled={disabled}
                onClick={() => onDiscard(remaining.filter((candidate) => candidate !== step))}
              >
                Discard removal of {step.change.id}
              </ActionRow>
            ) : null,
          )}
        </Group>
      ) : null}
      {completed.length === 0 ? null : (
        <Footnote role="status">Completed: {completed.join(", ")}.</Footnote>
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
    <FieldRow label="Key" htmlFor={id}>
      <input
        id={id}
        type="password"
        autoComplete="off"
        spellCheck={false}
        aria-label={required ? "API key" : "API key (optional)"}
        placeholder="Paste a key"
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.currentTarget.value)}
      />
    </FieldRow>
  );
}

function catalogDraftOverride(
  form: CustomModelForm,
  defaults: DiscoveredModel,
): ReturnType<typeof overrideSetting> {
  const checked = overrideSetting(
    form.provider,
    form.id.trim(),
    form.contextWindow,
    form.maxTokens,
  );
  if (!checked.ok || checked.value === undefined) return checked;
  const { contextWindow, maxTokens } = checked.value;
  const base = modelFormFromDiscovery(form.provider, defaults);
  if ((maxTokens ?? Number(base.maxTokens)) > (contextWindow ?? Number(base.contextWindow))) {
    return { ok: false, reason: "Max output tokens can't be more than the context window" };
  }
  const context =
    contextWindow !== undefined && contextWindow !== Number(base.contextWindow)
      ? form.contextWindow
      : "";
  const max = maxTokens !== undefined && maxTokens !== Number(base.maxTokens) ? form.maxTokens : "";
  return overrideSetting(form.provider, form.id.trim(), context, max);
}

function modelFormFromDiscovery(provider: string, model: DiscoveredModel): CustomModelForm {
  const contextWindow = model.contextWindow ?? DEFAULT_MODEL_CONTEXT_WINDOW;
  const maxTokens = Math.min(model.maxTokens ?? DEFAULT_MODEL_MAX_TOKENS, contextWindow);
  return {
    ...EMPTY_MODEL_FORM,
    provider,
    id: model.id,
    name: model.name,
    api: model.api ?? "",
    contextWindow: String(contextWindow),
    maxTokens: String(maxTokens),
    reasoning: model.reasoning ?? false,
    vision: model.input?.includes("image") ?? false,
    levels:
      model.supportedThinkingLevels ??
      (model.reasoning ? ["off", "minimal", "low", "medium", "high"] : []),
  };
}

function InsertModel({
  form,
  editing,
  catalog,
  catalogLimits,
  disabled,
  busy,
  error,
  backLabel,
  onBack,
  onChange,
  onFineTune,
  onSave,
  removal,
}: {
  readonly form: CustomModelForm;
  readonly editing: boolean;
  readonly catalog: boolean;
  /** The own catalog's limits: what a cleared limit keeps on save, so the summary shows them too. */
  readonly catalogLimits?: Pick<DiscoveredModel, "contextWindow" | "maxTokens">;
  readonly disabled: boolean;
  readonly busy: boolean;
  readonly error?: string;
  readonly backLabel: string;
  readonly onBack: () => void;
  readonly onChange: (form: CustomModelForm) => void;
  readonly onFineTune: () => void;
  readonly onSave: () => void;
  readonly removal: ReactNode;
}) {
  const formId = useId();
  // The summary reads the limits as a save does ("200,000" and "8_192" count), and falls back as a save does.
  const typed = (text: string): number | undefined => {
    const count = tokenCount("Limit", text, { optional: true });
    return count.ok ? count.value : undefined;
  };
  const contextWindow =
    typed(form.contextWindow) ?? catalogLimits?.contextWindow ?? DEFAULT_MODEL_CONTEXT_WINDOW;
  const maxTokens =
    typed(form.maxTokens) ??
    catalogLimits?.maxTokens ??
    Math.min(DEFAULT_MODEL_MAX_TOKENS, contextWindow);
  return (
    <Page
      title={editing ? form.name || form.id : "New model"}
      backLabel={backLabel}
      onBack={onBack}
      actions={
        <Pill primary type="submit" form={formId} icon={PILL_ICONS.save} disabled={disabled}>
          {busy ? "Looking up…" : editing ? "Save" : "Add"}
        </Pill>
      }
    >
      <form
        id={formId}
        aria-label={editing ? "Edit model" : "Insert model"}
        onSubmit={(event) => {
          event.preventDefault();
          onSave();
        }}
      >
        <fieldset className="ui-fieldset" disabled={disabled}>
          <Group label="Model">
            <FieldRow label="ID">
              <input
                value={form.id}
                readOnly={editing}
                aria-label="Model id"
                spellCheck={false}
                onChange={(event) => onChange({ ...form, id: event.currentTarget.value })}
              />
            </FieldRow>
            <FieldRow label="Name">
              <input
                value={form.name}
                readOnly={catalog}
                placeholder="Optional"
                aria-label="Display name"
                onChange={(event) => onChange({ ...form, name: event.currentTarget.value })}
              />
            </FieldRow>
            <NavRow
              title="Fine-tune"
              detail={
                <ModelFacts
                  model={{
                    contextWindow,
                    maxTokens,
                    reasoning: form.reasoning,
                    input: form.vision ? ["text", "image"] : ["text"],
                    supportedThinkingLevels: form.levels,
                  }}
                />
              }
              onClick={onFineTune}
            />
          </Group>
        </fieldset>
        <Status error={error} />
      </form>
      {removal}
    </Page>
  );
}

function FineTuneModel({
  form,
  catalog,
  disabled,
  error,
  backLabel,
  onBack,
  onChange,
  onDone,
}: {
  readonly form: CustomModelForm;
  readonly catalog: boolean;
  readonly disabled: boolean;
  readonly error?: string;
  readonly backLabel: string;
  readonly onBack: () => void;
  readonly onChange: (form: CustomModelForm) => void;
  readonly onDone: () => void;
}) {
  const set = <K extends keyof CustomModelForm>(field: K, value: CustomModelForm[K]) =>
    onChange({ ...form, [field]: value });
  const input = (field: "contextWindow" | "maxTokens", key: string, label: string) => (
    <FieldRow label={key} htmlFor={`insert-model-${field}`}>
      <input
        id={`insert-model-${field}`}
        value={form[field]}
        spellCheck={false}
        aria-label={label}
        inputMode="numeric"
        onChange={(event) => set(field, event.currentTarget.value)}
      />
    </FieldRow>
  );
  return (
    <Page
      title="Fine-tune"
      backLabel={backLabel}
      onBack={onBack}
      actions={
        <Pill primary icon={PILL_ICONS.save} disabled={disabled} onClick={onDone}>
          Done
        </Pill>
      }
    >
      <fieldset className="ui-fieldset" disabled={disabled}>
        {!catalog ? (
          <Group label="API">
            <ChoiceRow
              title="API"
              id="insert-model-api"
              value={form.api}
              onChange={(choiceValue) => set("api", choiceValue)}
              options={[
                { value: "", label: "The provider's own" },
                ...PROVIDER_APIS.map((api) => ({ value: api, label: API_NAMES[api] })),
              ]}
            />
          </Group>
        ) : null}
        <Group caption="Limits">
          {input("contextWindow", "Context", "Context window (tokens)")}
          {input("maxTokens", "Max output", "Max output tokens")}
        </Group>
        {!catalog ? (
          <>
            <Group caption="What it does">
              <SwitchRow
                title="Reads images"
                checked={form.vision}
                onChange={(vision) => set("vision", vision)}
              />
              <SwitchRow
                title="Thinks before answering"
                checked={form.reasoning}
                onChange={(reasoning) =>
                  onChange({
                    ...form,
                    reasoning,
                    levels:
                      reasoning && form.levels.length === 0
                        ? ["off", "minimal", "low", "medium", "high"]
                        : form.levels,
                  })
                }
              />
            </Group>
            {form.reasoning ? (
              <Group caption="Efforts it takes">
                {MODEL_THINKING_LEVELS.map((level) => (
                  <CheckRow
                    key={level}
                    title={effortName(level)}
                    checked={form.levels.includes(level)}
                    onChange={(event) => {
                      const on = event.currentTarget.checked;
                      onChange({
                        ...form,
                        levels: on
                          ? [...form.levels, level]
                          : form.levels.filter((l) => l !== level),
                      });
                    }}
                  />
                ))}
              </Group>
            ) : null}
            <Group caption="Pricing" footnote="Optional, dollars per million tokens.">
              {(
                [
                  ["input", "Input"],
                  ["output", "Output"],
                  ["cacheRead", "Cache read"],
                  ["cacheWrite", "Cache write"],
                ] as const
              ).map(([field, label]) => (
                <FieldRow key={field} label={label} htmlFor={`insert-model-cost-${field}`}>
                  <input
                    id={`insert-model-cost-${field}`}
                    inputMode="decimal"
                    value={form.cost[field]}
                    onChange={(event) => {
                      const value = event.currentTarget.value;
                      onChange({ ...form, cost: { ...form.cost, [field]: value } });
                    }}
                  />
                </FieldRow>
              ))}
            </Group>
          </>
        ) : null}
      </fieldset>
      <Status error={error} />
    </Page>
  );
}

/** A catalog model's page: its limits, which an override can change. */
function OverrideModel({
  model,
  existing,
  disabled,
  backLabel,
  onBack,
  onSave,
  removal,
}: {
  readonly model: ModelWithLimits;
  /** The override in effect: a save replaces it whole, so its effort map is carried over. */
  readonly existing: Extract<ModelSetting, { kind: "override" }> | undefined;
  readonly disabled: boolean;
  readonly backLabel: string;
  readonly onBack: () => void;
  readonly onSave: (model: ModelSetting) => Promise<MutationResult>;
  readonly removal: ReactNode;
}) {
  const formId = useId();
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
      onBack();
      return;
    }
    const setting =
      existing?.thinkingLevelMap === undefined
        ? checked.value
        : { ...checked.value, thinkingLevelMap: existing.thinkingLevelMap };
    void run(() => onSave(setting)).then((ok) => {
      if (ok) onBack();
    });
  };
  return (
    <Page
      title="Fine-tune"
      backLabel={backLabel}
      onBack={onBack}
      actions={
        <Pill
          primary
          type="submit"
          form={formId}
          icon={PILL_ICONS.save}
          disabled={disabled || busy}
        >
          {busy ? "Saving…" : "Save"}
        </Pill>
      }
    >
      <form id={formId} aria-label={`Edit limits of ${model.name}`} onSubmit={submit}>
        <fieldset className="ui-fieldset" disabled={disabled || busy}>
          <Group caption="Limits" footnote="Compaction follows the new context window at once.">
            <FieldRow label="Context" htmlFor="override-context">
              <input
                id="override-context"
                inputMode="numeric"
                aria-label="Context window (tokens)"
                value={contextWindow}
                onChange={(event) => setContextWindow(event.currentTarget.value)}
              />
            </FieldRow>
            <FieldRow label="Max output" htmlFor="override-max">
              <input
                id="override-max"
                inputMode="numeric"
                aria-label="Max output tokens"
                value={maxTokens}
                onChange={(event) => setMaxTokens(event.currentTarget.value)}
              />
            </FieldRow>
          </Group>
        </fieldset>
        <Status error={error} />
      </form>
      {removal}
    </Page>
  );
}
