import { useState } from "react";
import type { CompactionPolicy, Options } from "../protocol.ts";
import {
  clampEffort,
  compactionForm,
  compactionPolicy,
  findModel,
  modelKey,
  modelOptions,
  parseModelKey,
} from "./models-settings.ts";
import {
  modelName,
  profileName,
  profileSummary,
  thinkingName,
  toolName,
  toolSummary,
} from "./names.ts";
import type { ConversationChange, MutationResult } from "./session/session-client.ts";
import type { ConversationSnapshot } from "./session/session-state.ts";
import {
  CompactionFields,
  EffortPicker,
  ModelPicker,
  useResetOn,
} from "./SettingsModelsSection.tsx";

interface PickerProps {
  readonly id: string;
  /** Names the control where no label stands beside it (the composer). */
  readonly label?: string;
  readonly conversation: ConversationSnapshot;
  readonly options: Options | undefined;
  readonly disabled: boolean;
  readonly onConfigure: (change: ConversationChange) => Promise<MutationResult> | void;
}

/** The conversation's model, in its details and under the composer. Nothing until the agent sent models to choose. */
export function ConversationModelPicker({
  id,
  label,
  conversation,
  options,
  configurable,
  disabled,
  onConfigure,
}: PickerProps & { readonly configurable: boolean }) {
  if (options === undefined || options.models.length === 0) return null;
  const agent = conversation.agent;
  // A current agent's models carry their provider: the picker groups by it and the bot can set its effort.
  const providerAware = modelOptions(options);
  const ref = agent?.model ?? providerAware?.defaultModel;
  if (providerAware !== undefined && ref !== undefined) {
    return (
      <ModelPicker
        id={id}
        label={label}
        options={providerAware}
        value={modelKey(ref)}
        disabled={disabled}
        onChange={(key) => {
          const next = parseModelKey(key);
          if (next === undefined) return;
          const effort = agent?.thinkingLevel ?? providerAware.defaultThinkingLevel ?? "off";
          // With effort settings, the effort goes with it, clamped to what the new model takes. An agent without
          // them (no `models.configure`) is sent the model alone.
          void onConfigure(
            configurable
              ? {
                  model: next,
                  thinkingLevel: clampEffort(findModel(providerAware, next), effort),
                }
              : { model: next },
          );
        }}
      />
    );
  }
  const defaultModel = options.defaultModel;
  const modelId =
    agent?.model?.modelId ??
    (typeof defaultModel === "string" ? defaultModel : defaultModel?.modelId);
  return (
    <select
      id={id}
      aria-label={label}
      value={modelId}
      disabled={disabled}
      onChange={(event) => void onConfigure({ model: event.currentTarget.value })}
    >
      {modelId === undefined || options.models.some((choice) => choice.id === modelId) ? null : (
        <option value={modelId}>{modelName(modelId, options)}</option>
      )}
      {options.models.map((choice) => (
        <option key={choice.id} value={choice.id}>
          {choice.name}
        </option>
      ))}
    </select>
  );
}

/** The conversation's thinking effort, for an agent with `models.configure`. */
export function ConversationEffortPicker({
  id,
  label,
  conversation,
  options,
  disabled,
  onConfigure,
}: PickerProps) {
  const providerAware = modelOptions(options);
  if (providerAware === undefined) return null;
  const agent = conversation.agent;
  return (
    <>
      {label === undefined ? null : <label htmlFor={id}>{label}:</label>}
      <EffortPicker
        id={id}
        model={findModel(providerAware, agent?.model ?? providerAware.defaultModel)}
        value={agent?.thinkingLevel ?? providerAware.defaultThinkingLevel ?? "off"}
        disabled={disabled}
        onChange={(thinkingLevel) => void onConfigure({ thinkingLevel })}
      />
    </>
  );
}

/** A bot's model, thinking, toolkit, context options and tools, in the header's bot panel. */
export function ConversationDetails({
  conversation,
  profile,
  options,
  configurable,
  disabled,
  onConfigure,
  fixedProfile,
}: {
  readonly conversation: ConversationSnapshot;
  readonly profile: string | undefined;
  /** MiPi always runs on `main`, which no picker offers: shown as text, not a select that falls back to another. */
  readonly fixedProfile: boolean;
  readonly options: Options | undefined;
  /** The agent has `models.configure`: effort and context can be set per bot (COD-273). */
  readonly configurable: boolean;
  readonly disabled: boolean;
  readonly onConfigure: (change: ConversationChange) => Promise<MutationResult> | void;
}) {
  const agent = conversation.agent;
  const defaultModel = options?.defaultModel;
  const modelId =
    agent?.model?.modelId ??
    (typeof defaultModel === "string" ? defaultModel : defaultModel?.modelId);
  const shownProfile = profile ?? (fixedProfile ? "main" : "default");
  const summary = profileSummary(shownProfile, options);
  // What the bot can use right now, by plain name (`names.ts`); the ids stay in each chip's title.
  const tools =
    agent?.tools === undefined ? undefined : Array.isArray(agent.tools) ? agent.tools : undefined;
  const removed =
    agent?.tools !== undefined && !Array.isArray(agent.tools) ? agent.tools.remove : undefined;
  // A current agent's models carry their provider: the picker groups by it and the bot can set its effort.
  const providerAware = modelOptions(options);
  const ref = agent?.model ?? providerAware?.defaultModel;
  const model = providerAware === undefined ? undefined : findModel(providerAware, ref);

  return (
    <section className="runtime-information" aria-label="Bot settings">
      <div className="detail-rows">
        <div className="detail-row">
          {options === undefined || options.models.length === 0 ? (
            <>
              <span className="detail-label">Model</span>
              <span className="detail-value" title={modelId}>
                {modelId === undefined ? "Provider default" : modelName(modelId, options)}
                {options?.modelsError === undefined ? null : (
                  <span className="detail-hint"> · the model list can't be read right now</span>
                )}
              </span>
            </>
          ) : (
            <>
              <label className="detail-label" htmlFor="model-picker">
                Model
              </label>
              <ConversationModelPicker
                id="model-picker"
                conversation={conversation}
                options={options}
                configurable={configurable}
                disabled={disabled}
                onConfigure={onConfigure}
              />
            </>
          )}
        </div>
        {configurable && providerAware !== undefined ? (
          <div className="detail-row">
            <label className="detail-label" htmlFor="effort-picker">
              Thinking
            </label>
            <ConversationEffortPicker
              id="effort-picker"
              conversation={conversation}
              options={options}
              disabled={disabled}
              onConfigure={onConfigure}
            />
          </div>
        ) : null}
        <div className="detail-row">
          <label className="detail-label" htmlFor="profile-picker">
            Toolkit
          </label>
          {fixedProfile ? (
            <output
              id="profile-picker"
              className="detail-value"
              title="MiPi always has its own toolkit"
            >
              {profileName(shownProfile, options)}
            </output>
          ) : (
            <select
              id="profile-picker"
              value={shownProfile}
              disabled={disabled || options === undefined}
              onChange={(event) => onConfigure({ profile: event.currentTarget.value })}
            >
              {/* A profile no picker offers (the relay's old `pidu`) is shown as it is, never as another. */}
              {options === undefined ||
              options.profiles.some(({ id }) => id === shownProfile) ? null : (
                <option value={shownProfile}>{profileName(shownProfile, options)}</option>
              )}
              {(options?.profiles ?? [{ id: shownProfile, name: "" }]).map((choice) => (
                <option key={choice.id} value={choice.id} title={choice.name}>
                  {profileName(choice.id, options)}
                </option>
              ))}
            </select>
          )}
        </div>
        {summary === undefined ? null : <p className="detail-note">{summary}</p>}
      </div>

      {configurable && providerAware !== undefined ? (
        <BotContextOptions
          // Another bot starts over; this bot's own changes refill the form in place (`useResetOn`).
          key={conversation.id}
          own={agent?.compaction}
          defaults={providerAware.compaction}
          contextWindow={model?.contextWindow}
          disabled={disabled}
          onConfigure={onConfigure}
          onReset={() => void onConfigure({ model: null, thinkingLevel: null })}
        />
      ) : null}

      <div className="detail-tools">
        <h3 className="section-label">It can use</h3>
        {tools === undefined ? (
          <p className="detail-note">
            {removed === undefined
              ? "The usual tools"
              : `The usual tools, except ${removed.map((id) => toolName(id, options)).join(", ")}`}
          </p>
        ) : tools.length === 0 ? (
          <p className="detail-note">Nothing but chat</p>
        ) : (
          <ul className="tool-chips">
            {tools.map((id) => (
              <li key={id} title={toolSummary(id, options) ?? id}>
                {toolName(id, options)}
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* An agent without effort settings: its effort as text, since there is no picker for it above. */}
      {configurable && providerAware !== undefined ? null : (
        <p className="detail-stats">Thinking: {thinkingName(agent?.thinkingLevel ?? "off")}</p>
      )}
    </section>
  );
}

/**
 * A bot's own compaction (COD-273), under Context options: the agent's defaults until it sets its own. Saving sends
 * the whole policy; going back to the defaults clears it.
 */
function BotContextOptions({
  own,
  defaults,
  contextWindow,
  disabled,
  onConfigure,
  onReset,
}: {
  readonly own: Readonly<Partial<CompactionPolicy>> | undefined;
  readonly defaults: CompactionPolicy;
  readonly contextWindow: number | undefined;
  readonly disabled: boolean;
  readonly onConfigure: (change: ConversationChange) => Promise<MutationResult> | void;
  readonly onReset: () => void;
}) {
  const fields = ownCompaction(own);
  const hasOwn = Object.keys(fields).length > 0;
  const [custom, setCustom] = useState(hasOwn);
  const [form, setForm] = useState(() => compactionForm({ ...defaults, ...fields }));
  const [error, setError] = useState<string | undefined>();
  const [notice, setNotice] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  // The bot's own values or the agent's defaults changed (here or in another tab): the form follows, staying open.
  useResetOn(JSON.stringify([fields, defaults]), () => {
    setForm(compactionForm({ ...defaults, ...fields }));
    setCustom(hasOwn);
  });
  const send = async (change: ConversationChange, done: string) => {
    setBusy(true);
    setError(undefined);
    setNotice(undefined);
    const result = await onConfigure(change);
    setBusy(false);
    if (result !== undefined && !result.ok) setError(result.message);
    else setNotice(done);
  };
  return (
    <details className="bot-context">
      <summary className="section-label">Context options</summary>
      <fieldset className="vault-fields bot-context-fields" disabled={disabled || busy}>
        <label className="vault-check">
          <input
            type="radio"
            name="bot-context"
            checked={!custom}
            onChange={() => {
              setCustom(false);
              if (hasOwn) void send({ compaction: null }, "Back to the agent's defaults.");
            }}
          />
          Use the agent's defaults
        </label>
        <label className="vault-check">
          <input
            type="radio"
            name="bot-context"
            checked={custom}
            onChange={() => {
              // Starting its own from what it runs on now: the agent's current defaults.
              if (!hasOwn) setForm(compactionForm(defaults));
              setCustom(true);
            }}
          />
          Its own
        </label>
        {custom ? (
          <form
            className="vault-fields"
            onSubmit={(event) => {
              event.preventDefault();
              const policy = compactionPolicy(form, contextWindow);
              if (!policy.ok) {
                setError(policy.reason);
                return;
              }
              void send({ compaction: policy.value }, "Saved.");
            }}
          >
            <CompactionFields
              idPrefix="bot-compaction"
              form={form}
              onChange={setForm}
              contextWindow={contextWindow}
            />
            <div className="vault-actions">
              <button type="submit">Save context options</button>
            </div>
          </form>
        ) : null}
        {error === undefined ? (
          notice === undefined ? null : (
            <p className="vault-muted" role="status">
              {notice}
            </p>
          )
        ) : (
          <p className="vault-error" role="alert">
            {error}
          </p>
        )}
        <div className="vault-actions">
          <button type="button" className="text-button" onClick={onReset}>
            Use the agent's model and effort
          </button>
        </div>
      </fieldset>
    </details>
  );
}

/** The compaction fields a bot set itself, without its per-model overrides. */
function ownCompaction(
  own: Readonly<Partial<CompactionPolicy>> | undefined,
): Partial<CompactionPolicy> {
  if (own === undefined) return {};
  const { enabled, reserveTokens, keepRecentTokens, backgroundTokens } = own;
  return {
    ...(enabled === undefined ? {} : { enabled }),
    ...(reserveTokens === undefined ? {} : { reserveTokens }),
    ...(keepRecentTokens === undefined ? {} : { keepRecentTokens }),
    ...(backgroundTokens === undefined ? {} : { backgroundTokens }),
  };
}
