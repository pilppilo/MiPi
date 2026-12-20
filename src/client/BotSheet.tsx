import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { BOT_MARKS_CAPABILITY, type ConversationSummary } from "../protocol.ts";
import {
  BotContextOptions,
  BotPersonalitySettings,
  BotTools,
  ConversationModelPicker,
} from "./ConversationDetails.tsx";
import { LookEditor } from "./LookEditor.tsx";
import { BotMark } from "./marks.tsx";
import { ModelPane, runningModel } from "./ModelSheet.tsx";
import { findModel, modelOptions } from "./models-settings.ts";
import { NameForm } from "./NameForm.tsx";
import { conversationLabel, profileName, profileSummary } from "./names.ts";
import { pan } from "./pan.ts";
import { archivePrompt } from "./session/bots-list.ts";
import { Sheet } from "./Sheet.tsx";
import { Pill } from "./settings-ui.tsx";
import type { PiSession } from "./usePiSession.ts";

type Page = "Model" | "Toolkit" | "Context" | "Personality" | "Appearance" | "Rename";
export function BotSheet({
  session,
  summary,
  showSystem,
  onShowSystem,
  hasActivity,
  activityCount,
  onActivity,
  onClose,
}: {
  readonly session: PiSession;
  readonly summary: ConversationSummary;
  readonly showSystem: boolean;
  readonly onShowSystem: (show: boolean) => void;
  readonly hasActivity: boolean;
  readonly activityCount: number;
  readonly onActivity: () => void;
  readonly onClose: () => void;
}) {
  const [requestedPage, setPage] = useState<Page>();
  const [archive, setArchive] = useState(false);
  const [actionError, setActionError] = useState<string>();
  const [actionPending, setActionPending] = useState(false);
  const actionVersion = useRef(0);
  const pageRef = useRef<HTMLDivElement>(null);
  const returnRef = useRef<HTMLElement | null>(null);
  const back = () => {
    setPage(undefined);
  };
  const question = archivePrompt(summary, session.conversations);
  const readOnly = summary.archivedAt !== undefined;
  const disabled = readOnly || session.status !== "connected";
  const mainOrBot = summary.kind === "main" || summary.kind === "bot";
  const configurable = session.capabilities.has("models.configure");
  const conversation = session.activeConversation;
  const options = session.options;
  const providerAware = modelOptions(options);
  const running = conversation === undefined ? undefined : runningModel(options, conversation);
  const onConfigure = (change: Parameters<PiSession["configureConversation"]>[1]) =>
    session.configureConversation(summary.id, change);
  const profile = summary.profile ?? (summary.kind === "main" ? "main" : "default");
  const available: Record<Page, boolean> = {
    Model: conversation !== undefined && (options?.models.length ?? 0) > 0,
    Toolkit: summary.kind !== "main" && options?.profiles !== undefined,
    Context: configurable && providerAware !== undefined,
    Personality: mainOrBot && session.capabilities.has("bot.personality"),
    Appearance: mainOrBot && !readOnly && session.capabilities.has(BOT_MARKS_CAPABILITY),
    Rename: !mainOrBot && !readOnly,
  };
  const page = requestedPage !== undefined && available[requestedPage] ? requestedPage : undefined;
  if (page !== requestedPage) setPage(page);
  useLayoutEffect(() => {
    setActionError(undefined);
    setActionPending(false);
    if (page !== undefined) pageRef.current?.focus({ preventScroll: true });
    else returnRef.current?.focus({ preventScroll: true });
    return () => {
      actionVersion.current++;
    };
  }, [page]);

  const configureStandalone = async (
    change: Parameters<PiSession["configureConversation"]>[1],
  ): Promise<void> => {
    if (disabled || actionPending) return;
    const version = ++actionVersion.current;
    setActionPending(true);
    setActionError(undefined);
    const result = await onConfigure(change);
    if (version !== actionVersion.current) return;
    setActionPending(false);
    if (!result.ok) {
      setActionError(result.message);
      session.clearError();
    }
  };

  useEffect(() => {
    const el = pageRef.current;
    if (el === null || page === undefined) return;
    const reset = () => {
      el.style.removeProperty("translate");
      el.classList.remove("is-held");
    };
    return pan(el, {
      axis: "x",
      begin: (target, x) =>
        x > 16 &&
        target.closest("input, textarea, [data-own-drag], .look-shapes") === null &&
        !window.getSelection()?.toString(),
      accept: (x) => {
        if (x <= 0) return false;
        el.classList.add("is-held");
        return true;
      },
      move: (x) => {
        el.style.translate = Math.max(0, x) + "px 0";
      },
      end: (x, speed) => {
        reset();
        if (x > el.offsetWidth * 0.35 || (x > 20 && speed > 0.5)) setPage(undefined);
      },
      cancel: reset,
    });
  }, [page]);

  const row = (label: Page, value?: string) => (
    <button
      className="ui-row ui-row--button bot-sheet-row"
      type="button"
      onClick={(event) => {
        returnRef.current = event.currentTarget;
        setPage(label);
      }}
    >
      <span>{label}</span>
      {value === undefined ? null : <span className="ui-value">{value}</span>}
      <span aria-hidden="true">›</span>
    </button>
  );
  const content = () => {
    switch (page) {
      case "Model":
        return (
          <>
            {running !== undefined ? (
              <ModelPane
                running={running}
                configurable={configurable}
                disabled={disabled || actionPending}
                onConfigure={onConfigure}
                onRefusalSeen={session.clearError}
              />
            ) : conversation === undefined ? null : (
              <ConversationModelPicker
                id="phone-model-picker"
                label="Model"
                conversation={conversation}
                options={options}
                configurable={configurable}
                disabled={disabled || actionPending}
                onConfigure={onConfigure}
              />
            )}
            {configurable && providerAware !== undefined ? (
              <div className="ui-group bot-model-reset">
                <button
                  type="button"
                  className="ui-row ui-row--button"
                  disabled={disabled || actionPending}
                  onClick={() => void configureStandalone({ model: null, thinkingLevel: null })}
                >
                  Use the agent&apos;s model and effort
                </button>
              </div>
            ) : null}
          </>
        );
      case "Toolkit":
        return (
          <div className="ui-group">
            {options?.profiles.some(({ id }) => id === profile) === false ? (
              <div className="ui-row">{profileName(profile, options)} ✓</div>
            ) : null}
            {options?.profiles.map(({ id }) => (
              <button
                type="button"
                className="ui-row ui-row--button"
                key={id}
                disabled={disabled || actionPending || id === profile}
                onClick={() => void configureStandalone({ profile: id })}
              >
                <span className="ui-row-text">
                  <span className="ui-row-title">{profileName(id, options)}</span>
                  {profileSummary(id, options) === undefined ? null : (
                    <small className="ui-row-detail">{profileSummary(id, options)}</small>
                  )}
                </span>
                {id === profile ? " ✓" : ""}
              </button>
            ))}
          </div>
        );
      case "Context":
        return providerAware === undefined ? null : (
          <BotContextOptions
            own={conversation?.agent?.compaction}
            defaults={providerAware.compaction}
            contextWindow={
              findModel(providerAware, conversation?.agent?.model ?? providerAware.defaultModel)
                ?.contextWindow
            }
            disabled={disabled}
            onConfigure={onConfigure}
            expanded
          />
        );
      case "Personality":
        return (
          <BotPersonalitySettings
            value={summary.personality}
            disabled={disabled}
            onConfigure={onConfigure}
          />
        );
      case "Appearance":
        return (
          <LookEditor
            summary={summary}
            disabled={disabled}
            onSave={(look) => session.setBotMark(summary.id, look)}
          />
        );
      case "Rename":
        return (
          <NameForm
            label={summary.kind === "cobot" ? "Rename cobot" : "Rename side chat"}
            name={summary.name ?? ""}
            disabled={disabled}
            onSave={(name) => {
              session.renameBot(summary.id, name);
              back();
            }}
            onCancel={back}
            autoFocus={false}
          />
        );
      case undefined:
        return null;
      default: {
        const _: never = page;
        return _;
      }
    }
  };
  return (
    <Sheet
      title={page ?? "Bot settings"}
      subtitle={conversationLabel(summary)}
      size="tall"
      onClose={onClose}
      onEscape={() => {
        if (page === undefined) return false;
        back();
        return true;
      }}
      {...(page === undefined ? {} : { back })}
    >
      <div className="bot-sheet-pages">
        <div
          className={
            "phone-sheet-scroll bot-sheet-home" +
            (page === undefined ? "" : " bot-sheet-home--under")
          }
          inert={page !== undefined}
        >
          <div className="bot-sheet-identity">
            <BotMark summary={summary} activity={undefined} size="preview" />
            <h2>{conversationLabel(summary)}</h2>
            <p>
              {summary.kind === "main"
                ? "Agent"
                : summary.kind === "bot"
                  ? "Bot"
                  : summary.kind === "cobot"
                    ? "Cobot"
                    : "Side chat"}
            </p>
          </div>
          {(summary.kind === "bot" || summary.kind === "cobot") && summary.purpose !== undefined ? (
            <p className="bot-purpose">{summary.purpose}</p>
          ) : null}
          <div className="ui-group">
            {conversation === undefined ? null : available.Model ? (
              row("Model", running?.name ?? conversation.agent?.model?.modelId)
            ) : (
              <div className="ui-row">
                Model{" "}
                <span className="ui-value">
                  {conversation.agent?.model?.modelId ?? "Provider default"}
                </span>
              </div>
            )}
            {summary.kind === "main" ? (
              <div className="ui-row">
                Toolkit <span className="ui-value">{profileName(profile, options)}</span>
              </div>
            ) : available.Toolkit ? (
              row("Toolkit", profileName(profile, options))
            ) : null}
            {available.Context ? row("Context") : null}
            {available.Personality ? row("Personality") : null}
            {available.Appearance ? row("Appearance") : null}
            {available.Rename ? row("Rename") : null}
            {hasActivity ? (
              <button
                type="button"
                className="ui-row ui-row--button bot-sheet-row"
                onClick={onActivity}
              >
                Activity <span className="ui-value">{activityCount}</span>
              </button>
            ) : null}
            <label className="ui-row bot-sheet-row">
              Show system entries{" "}
              <input
                type="checkbox"
                checked={showSystem}
                onChange={(event) => onShowSystem(event.currentTarget.checked)}
              />
            </label>
          </div>
          {conversation === undefined ? null : (
            <BotTools conversation={conversation} options={options} />
          )}
          {question === undefined ? null : (
            <div className="ui-group ui-group--danger">
              <button
                type="button"
                className="ui-row ui-row--button ui-row--danger"
                disabled={disabled}
                onClick={() => setArchive(true)}
              >
                Archive {summary.kind === "chat" ? "side chat" : summary.kind}
              </button>
            </div>
          )}
        </div>
        {page === undefined ? null : (
          <div
            key={page}
            ref={pageRef}
            tabIndex={-1}
            className={
              "bot-sheet-page phone-sheet-scroll" +
              (page === "Model" ? " bot-sheet-page--model" : "")
            }
          >
            {actionError === undefined ? null : (
              <p className="ui-footnote ui-footnote--danger" role="alert">
                {actionError}
              </p>
            )}
            {content()}
          </div>
        )}
      </div>
      {archive && question !== undefined ? (
        <Sheet title="Archive" onClose={() => setArchive(false)}>
          <div className="phone-sheet-scroll">
            <p>{question}</p>
            <div className="ui-row-pills">
              <Pill onClick={() => setArchive(false)}>Cancel</Pill>
              <Pill
                tone="danger"
                disabled={disabled}
                onClick={() => {
                  session.archiveBot(summary.id);
                  setArchive(false);
                  onClose();
                }}
              >
                Archive
              </Pill>
            </div>
          </div>
        </Sheet>
      ) : null}
    </Sheet>
  );
}
