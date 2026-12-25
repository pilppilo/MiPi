import {
  type ReactNode,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  BOT_AVATARS_CAPABILITY,
  type ConversationSummary,
  PERSONALITY_PRESET_INFO,
} from "../protocol.ts";
import { ContextPage, PersonalityPage, PickRow } from "./BotSheetPages.tsx";
import { BotCapabilities, computersOff } from "./BotCapabilities.tsx";
import { ConversationModelPicker } from "./ConversationDetails.tsx";
import { mipiHue } from "./chat-colors.ts";
import { LookEditor } from "./LookEditor.tsx";
import { BotMark } from "./marks.tsx";
import { ModelPane, runningModel } from "./ModelSheet.tsx";
import { findModel, modelOptions } from "./models-settings.ts";
import { NameForm } from "./NameForm.tsx";
import { conversationLabel, profileName, profileSummary, thinkingName } from "./names.ts";
import { pan } from "./pan.ts";
import { archivePrompt } from "./session/bots-list.ts";
import { Sheet, SheetBar } from "./Sheet.tsx";
import { Group, ICONS, InfoRow, NavRow, SwitchRow } from "./settings-ui.tsx";
import type { PiSession } from "./usePiSession.ts";

type Page = "Model" | "Toolkit" | "Context" | "Personality" | "Appearance" | "Rename";

const KINDS = {
  main: "Your agent",
  bot: "Purpose bot",
  cobot: "Cobot",
  chat: "Side chat",
} as const;

/** As long as a page takes to slide, in `phone.css`. */
const PAGE_MS = 460;

/**
 * A bot's settings on a phone (MIPI-168): one tall sheet. Each row pushes a page in from the right while the first
 * steps back, and a swipe right takes it off again, both pages under the finger.
 */
export function BotSheet({
  session,
  summary,
  showSystem,
  onShowSystem,
  hasActivity,
  activityCount,
  onActivity,
  onOpenComputers,
  onClose,
}: {
  readonly session: PiSession;
  readonly summary: ConversationSummary;
  readonly showSystem: boolean;
  readonly onShowSystem: (show: boolean) => void;
  readonly hasActivity: boolean;
  readonly activityCount: number;
  readonly onActivity: () => void;
  /** Settings → Computers, where a bot's switch is. */
  readonly onOpenComputers: () => void;
  readonly onClose: () => void;
}) {
  const [requestedPage, setPage] = useState<Page>();
  const [archive, setArchive] = useState(false);
  const [actionError, setActionError] = useState<string>();
  const [actionPending, setActionPending] = useState(false);
  const actionVersion = useRef(0);
  const pending = useRef(false);
  // A page going away stays drawn until it has slid off.
  const [drawn, setDrawn] = useState<Page>();
  const stackRef = useRef<HTMLDivElement>(null);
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
    Appearance: mainOrBot && !readOnly && session.capabilities.has(BOT_AVATARS_CAPABILITY),
    Rename: !mainOrBot && !readOnly,
  };
  const page = requestedPage !== undefined && available[requestedPage] ? requestedPage : undefined;
  if (page !== requestedPage) setPage(page);
  if (page !== undefined && page !== drawn) setDrawn(page);
  // What the agent stopped offering goes at once.
  const shown = page ?? (drawn !== undefined && available[drawn] ? drawn : undefined);
  useLayoutEffect(() => {
    const stack = stackRef.current!;
    // Read once, so the browser starts a new page from off the screen. One going off starts from where it is.
    if (page !== undefined) void stack.offsetHeight;
    stack.classList.toggle("is-pushed", page !== undefined);
    if (page !== undefined) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const timer = setTimeout(() => setDrawn(undefined), reduced ? 0 : PAGE_MS);
    return () => clearTimeout(timer);
  }, [page]);
  useLayoutEffect(() => {
    setActionError(undefined);
    if (page !== undefined) pageRef.current?.focus({ preventScroll: true });
    else returnRef.current?.focus({ preventScroll: true });
    return () => {
      actionVersion.current++;
    };
  }, [page]);

  const isPageVisible = () => pageRef.current?.closest("[inert]") === null;
  const canConfigure = () => !disabled && !pending.current && isPageVisible();
  const configureStandalone = async (
    change: Parameters<PiSession["configureConversation"]>[1],
  ): Promise<void> => {
    if (!canConfigure()) return;
    const version = actionVersion.current;
    pending.current = true;
    setActionPending(true);
    setActionError(undefined);
    const visible = () => version === actionVersion.current && isPageVisible();
    try {
      const result = await onConfigure(change);
      if (visible() && !result.ok) {
        setActionError(result.message);
        session.clearError(result.message);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (visible()) setActionError(message);
    } finally {
      pending.current = false;
      if (stackRef.current !== null) setActionPending(false);
    }
  };

  const pushed = useEffectEvent(() => page !== undefined);
  useEffect(() => {
    const stack = stackRef.current!;
    // 1 with the page all the way over the first, 0 with it off the screen.
    const reset = () => {
      stack.classList.remove("is-held");
      stack.style.removeProperty("--push");
    };
    return pan(stack, {
      axis: "x",
      begin: (target, x) =>
        x > 16 &&
        pushed() &&
        target.closest("input, textarea, [data-own-drag]") === null &&
        !window.getSelection()?.toString(),
      accept: (x) => {
        if (x <= 0) return false;
        stack.classList.add("is-held");
        return true;
      },
      move: (x) => {
        stack.style.setProperty(
          "--push",
          String(1 - Math.min(1, Math.max(0, x) / Math.max(1, stack.offsetWidth))),
        );
      },
      end: (x, speed) => {
        const off = x > stack.offsetWidth * 0.35 || (x > 20 && speed > 0.5);
        // Pointed at where it is going before its transition comes back: it carries on from the finger.
        if (off) stack.classList.remove("is-pushed");
        reset();
        if (off) setPage(undefined);
      },
      cancel: reset,
    });
  }, []);

  const row = (label: Page, icon: string, value?: ReactNode) => (
    <NavRow
      key={label}
      title={label}
      icon={icon}
      value={value}
      onClick={(event) => {
        returnRef.current = event.currentTarget;
        setPage(label);
      }}
    />
  );
  const content = (which: Page) => {
    switch (which) {
      case "Model":
        return (
          <>
            {running !== undefined ? (
              <ModelPane
                running={running}
                configurable={configurable}
                disabled={disabled || actionPending}
                active={page === "Model" && !actionPending}
                canPick={canConfigure}
                onConfigure={(change) => {
                  // A pick shows its own refusal, so a failed reset's goes.
                  setActionError(undefined);
                  return onConfigure(change);
                }}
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
                onConfigure={(change) => void configureStandalone(change)}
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
          <Group label="Toolkit">
            {options?.profiles.some(({ id }) => id === profile) === false ? (
              <PickRow title={profileName(profile, options)} on onPick={() => undefined} />
            ) : null}
            {options?.profiles.map(({ id }) => (
              <PickRow
                key={id}
                title={profileName(id, options)}
                detail={profileSummary(id, options)}
                on={id === profile}
                disabled={disabled || actionPending}
                onPick={() => void configureStandalone({ profile: id })}
              />
            ))}
          </Group>
        );
      case "Context":
        return providerAware === undefined ? null : (
          <ContextPage
            own={conversation?.agent?.compaction}
            defaults={providerAware.compaction}
            contextWindow={
              findModel(providerAware, conversation?.agent?.model ?? providerAware.defaultModel)
                ?.contextWindow
            }
            modelName={running?.name}
            active={page === "Context"}
            isVisible={() => pageRef.current?.closest("[inert]") === null}
            disabled={disabled}
            onConfigure={onConfigure}
            onRefusalSeen={session.clearError}
          />
        );
      case "Personality":
        return (
          <PersonalityPage
            value={summary.personality}
            active={page === "Personality"}
            isVisible={() => pageRef.current?.closest("[inert]") === null}
            disabled={disabled}
            onConfigure={onConfigure}
            onRefusalSeen={session.clearError}
          />
        );
      case "Appearance":
        return (
          <LookEditor
            summary={summary}
            disabled={disabled}
            mipiHue={mipiHue(session.conversations, session.marks)}
            onSave={(look) => session.setBotMark(summary.id, look)}
          />
        );
      case "Rename":
        return (
          <NameForm
            className="phone-name-form"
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
      default: {
        const _: never = which;
        return _;
      }
    }
  };
  const name = conversationLabel(summary);
  const modelId = conversation?.agent?.model?.modelId;
  const preset = PERSONALITY_PRESET_INFO.find(
    ({ id }) => id === (summary.personality?.preset ?? "default"),
  );
  const works = [
    conversation === undefined ? null : available.Model ? (
      row("Model", ICONS.models, running?.name ?? modelId)
    ) : (
      <InfoRow
        key="Model"
        title="Model"
        icon={ICONS.models}
        value={modelId ?? "Provider default"}
        {...(options?.modelsError === undefined
          ? {}
          : { detail: "The model list can't be read right now" })}
      />
    ),
    // An agent without effort settings: its effort as text, since there is no page for it.
    conversation === undefined || (configurable && providerAware !== undefined) ? null : (
      <InfoRow
        key="Thinking"
        title="Thinking"
        icon={ICONS.general}
        value={thinkingName(conversation.agent?.thinkingLevel ?? "off")}
      />
    ),
    available.Toolkit ? (
      row("Toolkit", ICONS.browser, profileName(profile, options))
    ) : (
      <InfoRow
        key="Toolkit"
        title="Toolkit"
        icon={ICONS.browser}
        value={profileName(profile, options)}
      />
    ),
    available.Context ? row("Context", ICONS.usage) : null,
  ];
  const comesAcross = [
    available.Personality ? row("Personality", ICONS.general, preset?.label) : null,
    available.Appearance ? row("Appearance", ICONS.theme) : null,
    available.Rename ? row("Rename", ICONS.general) : null,
  ];
  // "Archive Scout? It stops working…": what it asks, then what happens.
  const [, ask = question, after] = /^(.*\?) (.*)$/s.exec(question ?? "") ?? [];

  return (
    <Sheet
      title={page ?? "Bot settings"}
      subtitle={name}
      size="tall"
      bar={false}
      onClose={onClose}
      onEscape={() => {
        if (page === undefined) return false;
        back();
        return true;
      }}
    >
      {(close) => (
        <>
          <div ref={stackRef} className="phone-pages">
            <div className="phone-page" inert={page !== undefined}>
              <SheetBar title="" onClose={() => close()} />
              <div className="phone-sheet-scroll bot-sheet-home">
                <div className="phone-identity">
                  {/* A cobot or a side chat has no mark, as in the sidebar. */}
                  {mainOrBot ? (
                    <BotMark summary={summary} activity={undefined} size="preview" />
                  ) : null}
                  <h2>{name}</h2>
                  <p>{KINDS[summary.kind ?? "chat"]}</p>
                </div>
                {(summary.kind === "bot" || summary.kind === "cobot") &&
                summary.purpose !== undefined ? (
                  <Group caption="Purpose" plain>
                    <p className="bot-sheet-purpose">{summary.purpose}</p>
                  </Group>
                ) : null}
                <Group label="How it works">{works}</Group>
                {comesAcross.every((each) => each === null) ? null : (
                  <Group label="How it comes across">{comesAcross}</Group>
                )}
                {conversation === undefined ? null : (
                  <BotCapabilities
                    conversation={conversation}
                    options={options}
                    off={
                      computersOff(summary, session.conversations, session.capabilities)
                        ? [{ label: "your computers", onOpen: () => close(onOpenComputers) }]
                        : []
                    }
                  />
                )}
                <Group label="More">
                  {hasActivity ? (
                    <NavRow
                      title="Activity"
                      icon={ICONS.diagnostics}
                      value={activityCount === 0 ? undefined : activityCount}
                      onClick={() => close(onActivity)}
                    />
                  ) : null}
                  <SwitchRow
                    title="Show system entries"
                    icon={ICONS.archived}
                    checked={showSystem}
                    onChange={onShowSystem}
                  />
                </Group>
                {question === undefined ? null : (
                  <Group label="Archive">
                    <button
                      type="button"
                      className="ui-row ui-row--plain ui-row--button ui-row--danger"
                      disabled={disabled}
                      onClick={() => setArchive(true)}
                    >
                      <span className="ui-row-title">
                        Archive {summary.kind === "chat" ? "side chat" : summary.kind}
                      </span>
                    </button>
                  </Group>
                )}
              </div>
            </div>
            {shown === undefined ? null : (
              <div
                key={shown}
                ref={pageRef}
                tabIndex={-1}
                inert={page === undefined}
                className={
                  "phone-page phone-page--sub bot-sheet-page" +
                  (shown === "Model" ? " bot-sheet-page--model" : "")
                }
              >
                <SheetBar title={shown} subtitle={name} back onClose={back} />
                {actionError === undefined ? null : (
                  <p className="ui-footnote ui-footnote--danger" role="alert">
                    {actionError}
                  </p>
                )}
                {shown === "Model" ? (
                  content(shown)
                ) : (
                  <div className="phone-sheet-scroll">{content(shown)}</div>
                )}
              </div>
            )}
          </div>
          {archive && question !== undefined ? (
            <Sheet title="Archive" bar={false} onClose={() => setArchive(false)}>
              {(closeAsk) => (
                <div className="phone-ask">
                  <h2>{ask}</h2> {after === undefined ? null : <p>{after}</p>}
                  <button
                    type="button"
                    className="phone-big phone-big--danger"
                    disabled={disabled}
                    onClick={() => closeAsk(() => close(() => session.archiveBot(summary.id)))}
                  >
                    Archive
                  </button>
                  <button type="button" className="phone-big" onClick={() => closeAsk()}>
                    Cancel
                  </button>
                </div>
              )}
            </Sheet>
          ) : null}
        </>
      )}
    </Sheet>
  );
}
