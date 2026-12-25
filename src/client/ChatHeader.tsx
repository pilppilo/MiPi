import { type Ref, type RefObject, useEffect, useState } from "react";
import {
  BOT_AVATARS_CAPABILITY,
  type ConversationSummary,
  type CoreCapability,
} from "../protocol.ts";
import { resolveAvatarMood } from "./avatar-mood.ts";
import { computersOff } from "./BotCapabilities.tsx";
import { BotSheet } from "./BotSheet.tsx";
import { chatDoing } from "./chat-doing.ts";
import { useMedia } from "./useMedia.ts";
import { PHONE_LAYOUT } from "./marks.tsx";
import { NameForm } from "./NameForm.tsx";
import { ConversationDetails } from "./ConversationDetails.tsx";
import { HoldAlerts } from "./HoldAlerts.tsx";
import { mipiHue } from "./chat-colors.ts";
import { LookEditor } from "./LookEditor.tsx";
import { BotMark, botStatusLabel, MenuIcon, PanelIcon, SpaceIcon } from "./marks.tsx";
import { conversationLabel } from "./names.ts";
import { archivePrompt, type BotActivity, restoreHintFor } from "./session/bots-list.ts";
import { statusLabel } from "./Sidebar.tsx";
import type { Space, SpaceId } from "./spaces.ts";
import type { PiSession } from "./usePiSession.ts";

/** MIPI-147: an agent that takes a bot's personality. An older one never shows the rows. */
const PERSONALITY_CAPABILITY: CoreCapability = "bot.personality";

interface ChatHeaderProps {
  readonly session: PiSession;
  readonly activeSummary: ConversationSummary | undefined;
  readonly activity: ReadonlyMap<number, BotActivity>;
  /** This chat, or a cobot's under it, waits for an approval. */
  readonly approvalHere: boolean;
  /** The owner is typing a message here (MIPI-225): the bot's face listens. */
  readonly typing: boolean;
  /** Another chat waits for an approval: the drawer's toggle says so. */
  readonly approvalElsewhere: boolean;
  readonly drawerOpen: boolean;
  readonly space: SpaceId;
  readonly spaces: readonly Space[];
  readonly showSystem: boolean;
  readonly hasActivity: boolean;
  readonly activityOpen: boolean;
  readonly activityCount: number;
  readonly drawerToggleRef: Ref<HTMLButtonElement>;
  readonly headingRef: Ref<HTMLHeadingElement>;
  readonly activityToggleRef: Ref<HTMLButtonElement>;
  readonly onToggleDrawer: () => void;
  readonly onShowSystem: (show: boolean) => void;
  readonly onToggleActivity: () => void;
  readonly onPickSpace: (space: SpaceId) => void;
  /** Settings → Computers, from what is off for the bot. */
  readonly onOpenComputers: () => void;
  readonly detailsRef: RefObject<HTMLDetailsElement | null>;
}

/** The open conversation's name, its bot panel, and what holds or archives it. */
/**
 * Whether a press closes the open bot panel: one outside it does, as with a menu. A choice menu opened from the panel
 * (Model, Thinking, Toolkit, Letters) is portaled outside it, so a press in that menu keeps the panel open.
 */
export function pressClosesPanel(details: HTMLDetailsElement, target: EventTarget | null): boolean {
  return (
    details.open &&
    target instanceof Node &&
    !details.contains(target) &&
    !(target instanceof Element && target.closest("[data-choice-menu]") !== null)
  );
}

export function ChatHeader({
  session,
  activeSummary,
  activity,
  approvalHere,
  typing,
  approvalElsewhere,
  drawerOpen,
  space,
  spaces,
  showSystem,
  hasActivity,
  activityOpen,
  activityCount,
  drawerToggleRef,
  headingRef,
  activityToggleRef,
  onToggleDrawer,
  onShowSystem,
  onToggleActivity,
  onPickSpace,
  onOpenComputers,
  detailsRef,
}: ChatHeaderProps) {
  const phone = useMedia(PHONE_LAYOUT);
  const [sheetFor, setSheetFor] = useState<number>();
  const [renaming, setRenaming] = useState<number>();
  const [confirmingArchive, setConfirmingArchive] = useState<number>();
  const [lookFor, setLookFor] = useState<number>();
  useEffect(() => {
    if (!phone || sheetFor !== activeSummary?.id) setSheetFor(undefined);
  }, [phone, sheetFor, activeSummary?.id]);
  const { activeConversation } = session;
  const isConnected = session.status === "connected";
  const hasAvatars = session.capabilities.has(BOT_AVATARS_CAPABILITY);
  // An archived conversation opens read-only (COD-201): the agent refuses its messages too.
  const readOnly = activeSummary?.archivedAt !== undefined;
  // Only MiPi and purpose bots have a mark, as in the sidebar: a cobot or a side chat shows its name alone.
  const isBot = activeSummary?.kind === "main" || activeSummary?.kind === "bot";
  const restoreHint = restoreHintFor(activeSummary, session.conversations);
  const archiveQuestion = archivePrompt(activeSummary, session.conversations);
  // The bot panel's Look tab (MIPI-39): a live main bot or purpose bot, when the agent takes the shapes it offers
  // (MIPI-225). It remembers which bot it was opened on, so another bot (or the panel closed) opens on Details again.
  const canLook = hasAvatars && !readOnly && isBot;
  const showLook = canLook && lookFor === activeSummary?.id;
  // A cobot or a side chat is renamed here (MIPI-136); a bot keeps the name it was made with.
  const renameLabel =
    activeSummary?.kind === "cobot"
      ? "Rename cobot"
      : activeSummary?.kind === "chat"
        ? "Rename side chat"
        : undefined;

  // The open chat's own run counts too: an agent without the activity graph still shows it working.
  const botActivity =
    (activeSummary === undefined ? undefined : activity.get(activeSummary.id)) ??
    (activeConversation?.live?.active === true ? "running" : undefined);
  const mood = resolveAvatarMood({
    approval: approvalHere,
    activity: botActivity,
    thinking: chatDoing(activeConversation, session.sending, session.options)?.kind === "thinking",
    typing,
    paused: session.holds?.held === "paused",
    archived: readOnly,
  });
  // Only what the owner must know is a word (MIPI-228): the face shows the rest, and a screen reader hears it.
  const word = !isConnected
    ? statusLabel[session.status]
    : approvalHere
      ? "Needs you"
      : session.holds?.held === "paused"
        ? "Paused"
        : !isBot && !readOnly && botActivity !== undefined
          ? botStatusLabel(botActivity) // A cobot or a side chat has no face to show it.
          : undefined;
  const spoken = readOnly
    ? "Archived"
    : botActivity === undefined
      ? ""
      : botStatusLabel(botActivity);
  const state = (
    <span
      className={
        word === undefined
          ? "visually-hidden"
          : `conversation-state${word === "Needs you" ? " conversation-state--needs-you" : ""}${phone ? " title-state" : ""}`
      }
      role="status"
    >
      {word ?? spoken}
    </span>
  );
  // Where the space button leads: the next space, round to Chat again.
  const nextSpace = spaces[(spaces.findIndex(({ id }) => id === space) + 1) % spaces.length];

  // A press anywhere else closes the bot panel, as a menu does.
  useEffect(() => {
    const onPress = (event: PointerEvent): void => {
      const details = detailsRef.current;
      if (details !== null && pressClosesPanel(details, event.target)) details.open = false;
    };
    document.addEventListener("pointerdown", onPress);
    return () => document.removeEventListener("pointerdown", onPress);
  }, [detailsRef]);

  return (
    <header className="conversation-header">
      <div className="conversation-titlebar">
        <button
          ref={drawerToggleRef}
          className={`icon-button drawer-toggle${phone ? " n-glass n-round" : ""}`}
          type="button"
          aria-label={
            approvalElsewhere ? "Bots and settings, approval waiting" : "Bots and settings"
          }
          aria-controls="spaces-drawer"
          aria-expanded={drawerOpen}
          onClick={onToggleDrawer}
        >
          <MenuIcon />
          {!approvalElsewhere ? null : (
            <span className="bot-dot bot-dot--approval drawer-approval-dot" aria-hidden="true" />
          )}
        </button>
        {phone ? (
          <>
            <h2
              className="phone-title"
              ref={headingRef}
              id="transcript-heading"
              tabIndex={-1}
              aria-label={
                activeSummary === undefined ? "Conversation" : conversationLabel(activeSummary)
              }
            >
              <button
                className="n-glass title-pill"
                type="button"
                aria-label="Bot details"
                aria-haspopup="dialog"
                aria-expanded={activeSummary !== undefined && sheetFor === activeSummary.id}
                disabled={activeSummary === undefined}
                onClick={() => setSheetFor(activeSummary?.id)}
              >
                {!isBot ? null : (
                  <BotMark summary={activeSummary} activity={botActivity} mood={mood} />
                )}
                <span className="title-name">
                  {activeSummary === undefined ? "Conversation" : conversationLabel(activeSummary)}
                </span>
                {state}
              </button>
            </h2>
            {activeSummary !== undefined && sheetFor === activeSummary.id ? (
              <BotSheet
                key={activeSummary.id}
                session={session}
                summary={activeSummary}
                showSystem={showSystem}
                onShowSystem={onShowSystem}
                hasActivity={hasActivity}
                activityCount={activityCount}
                onActivity={() => {
                  setSheetFor(undefined);
                  if (!activityOpen) onToggleActivity();
                }}
                onOpenComputers={() => {
                  setSheetFor(undefined);
                  onOpenComputers();
                }}
                onClose={() => setSheetFor(undefined)}
              />
            ) : null}
          </>
        ) : (
          <details
            ref={detailsRef}
            className="bot-profile"
            // Closed, it opens on Details again next time (MIPI-39).
            onToggle={(event) => {
              if (!event.currentTarget.open) setLookFor(undefined);
            }}
          >
            <summary aria-label="Bot details">
              {!isBot ? null : (
                <BotMark summary={activeSummary} activity={botActivity} mood={mood} />
              )}
              <h2 ref={headingRef} id="transcript-heading" tabIndex={-1}>
                {activeSummary === undefined ? "Conversation" : conversationLabel(activeSummary)}
              </h2>
            </summary>
            <div className="bot-profile-panel">
              {!canLook ? null : (
                <div className="bot-profile-tabs" role="tablist" aria-label="Bot panel">
                  <button
                    id="bot-profile-details-tab"
                    type="button"
                    role="tab"
                    aria-selected={!showLook}
                    aria-controls="bot-profile-details"
                    onClick={() => setLookFor(undefined)}
                  >
                    Details
                  </button>
                  <button
                    id="bot-profile-look-tab"
                    type="button"
                    role="tab"
                    aria-selected={showLook}
                    aria-controls="bot-profile-look"
                    onClick={() => setLookFor(activeSummary.id)}
                  >
                    <BotMark summary={activeSummary} activity={undefined} />
                    Look
                  </button>
                </div>
              )}
              {!showLook ? null : (
                <div id="bot-profile-look" role="tabpanel" aria-labelledby="bot-profile-look-tab">
                  <LookEditor
                    key={activeSummary.id}
                    summary={activeSummary}
                    disabled={!isConnected}
                    mipiHue={mipiHue(session.conversations, session.marks)}
                    onSave={(look) => session.setBotMark(activeSummary.id, look)}
                  />
                </div>
              )}
              <div
                className="bot-profile-details"
                id="bot-profile-details"
                hidden={showLook}
                {...(canLook
                  ? { role: "tabpanel", "aria-labelledby": "bot-profile-details-tab" }
                  : {})}
              >
                {/* A purpose bot's purpose, or the one a bot gave its cobot (MIPI-136). */}
                {(activeSummary?.kind !== "bot" && activeSummary?.kind !== "cobot") ||
                activeSummary.purpose === undefined ? null : (
                  <p className="bot-purpose">
                    {/* The space keeps the label and the purpose apart for screen readers and copy and paste. */}
                    <span className="bot-purpose-label">Purpose</span>
                    {` ${activeSummary.purpose}`}
                  </p>
                )}
                {activeConversation === undefined ? null : (
                  <ConversationDetails
                    conversation={activeConversation}
                    profile={activeSummary?.profile}
                    fixedProfile={activeSummary?.kind === "main"}
                    {...(session.capabilities.has(PERSONALITY_CAPABILITY) &&
                    (activeSummary?.kind === "main" || activeSummary?.kind === "bot")
                      ? { personality: { value: activeSummary.personality } }
                      : {})}
                    options={session.options}
                    off={
                      activeSummary !== undefined &&
                      computersOff(activeSummary, session.conversations, session.capabilities)
                        ? [{ label: "your computers", onOpen: onOpenComputers }]
                        : []
                    }
                    configurable={session.capabilities.has("models.configure")}
                    disabled={!isConnected || readOnly}
                    onConfigure={(change) =>
                      session.configureConversation(activeConversation.id, change)
                    }
                  />
                )}
                <div className="bot-profile-links">
                  {renameLabel === undefined ||
                  activeSummary === undefined ||
                  activeSummary.archivedAt !== undefined ? null : renaming === activeSummary.id ? (
                    <NameForm
                      key={activeSummary.id}
                      label={renameLabel}
                      name={activeSummary.name ?? ""}
                      disabled={!isConnected}
                      onSave={(name) => {
                        session.renameBot(activeSummary.id, name);
                        setRenaming(undefined);
                      }}
                      onCancel={() => setRenaming(undefined)}
                    />
                  ) : (
                    <button
                      className="text-button"
                      type="button"
                      disabled={!isConnected}
                      onClick={() => setRenaming(activeSummary.id)}
                    >
                      {renameLabel}
                    </button>
                  )}
                  {archiveQuestion === undefined ||
                  activeSummary === undefined ? null : confirmingArchive === activeSummary.id ? (
                    <div className="archive-confirm" role="group" aria-label="Archive">
                      <p>{archiveQuestion}</p>
                      <button
                        type="button"
                        disabled={!isConnected}
                        onClick={() => {
                          session.archiveBot(activeSummary.id);
                          setConfirmingArchive(undefined);
                        }}
                      >
                        Archive
                      </button>
                      <button type="button" onClick={() => setConfirmingArchive(undefined)}>
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <button
                      className="text-button"
                      type="button"
                      disabled={!isConnected}
                      onClick={() => setConfirmingArchive(activeSummary.id)}
                    >
                      {activeSummary.kind === "cobot"
                        ? "Archive cobot"
                        : activeSummary.kind === "chat"
                          ? "Archive side chat"
                          : "Archive bot"}
                    </button>
                  )}
                </div>
                <div className="bot-profile-actions">
                  <label className="system-toggle">
                    <input
                      type="checkbox"
                      checked={showSystem}
                      onChange={(event) => onShowSystem(event.currentTarget.checked)}
                    />{" "}
                    Show system entries
                  </label>
                  {hasActivity ? (
                    <button
                      className="pill-button activity-toggle"
                      type="button"
                      aria-controls="activity-panel"
                      aria-expanded={activityOpen}
                      onClick={onToggleActivity}
                    >
                      Activity <span aria-hidden="true">{activityCount}</span>
                    </button>
                  ) : null}
                </div>
              </div>
            </div>
          </details>
        )}
        {phone ? null : state}
        <div className="conversation-tools">
          {nextSpace === undefined || nextSpace.id === space ? null : (
            <button
              className={`icon-button space-switch${phone ? " n-glass n-round" : ""}`}
              type="button"
              aria-label={`Open ${nextSpace.label}`}
              title={nextSpace.label}
              onClick={() => onPickSpace(nextSpace.id)}
            >
              <SpaceIcon id={nextSpace.id} />
            </button>
          )}
          {hasActivity && !phone ? (
            <button
              ref={activityToggleRef}
              className="icon-button activity-panel-toggle"
              type="button"
              aria-label="Activity"
              title="Activity"
              aria-controls="activity-panel"
              aria-expanded={activityOpen}
              onClick={onToggleActivity}
            >
              <PanelIcon />
            </button>
          ) : null}
        </div>
      </div>
      {/* The sidebar is a closed drawer on a phone, so what holds MiPi shows here instead (MIPI-126). */}
      <HoldAlerts holds={session.holds} place="chat" />
      {!readOnly ? null : (
        <div className="read-only-banner" role="status">
          <p>
            {restoreHint === undefined
              ? "Archived: read-only. Restore it to talk to it again."
              : "Archived: read-only."}
          </p>
          <button
            type="button"
            disabled={!isConnected || restoreHint !== undefined}
            title={restoreHint}
            onClick={() => session.restoreBot(activeSummary.id)}
          >
            Restore
          </button>
          {restoreHint === undefined ? null : (
            <span className="archived-entry-hint">{restoreHint}</span>
          )}
        </div>
      )}
    </header>
  );
}
