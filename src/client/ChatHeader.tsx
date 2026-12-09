import { type Ref, type SubmitEvent, useState } from "react";
import {
  BOT_MARKS_CAPABILITY,
  type ConversationSummary,
  MAX_BOT_NAME_CHARACTERS,
} from "../protocol.ts";
import { ConversationDetails } from "./ConversationDetails.tsx";
import { HoldAlerts } from "./HoldAlerts.tsx";
import { LookEditor } from "./LookEditor.tsx";
import { BotMark, MenuIcon } from "./marks.tsx";
import { conversationLabel } from "./names.ts";
import { archivePrompt, type BotActivity, restoreHintFor } from "./session/bots-list.ts";
import type { PiSession } from "./usePiSession.ts";

interface ChatHeaderProps {
  readonly session: PiSession;
  readonly activeSummary: ConversationSummary | undefined;
  readonly activity: ReadonlyMap<number, BotActivity>;
  /** Another chat waits for an approval: the drawer's toggle says so. */
  readonly approvalElsewhere: boolean;
  readonly drawerOpen: boolean;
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
  readonly onCobotCreated: () => void;
}

/** The open conversation's name, its bot panel, and what holds or archives it. */
export function ChatHeader({
  session,
  activeSummary,
  activity,
  approvalElsewhere,
  drawerOpen,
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
  onCobotCreated,
}: ChatHeaderProps) {
  const [newCobotUnder, setNewCobotUnder] = useState<number>();
  const [renamingCobot, setRenamingCobot] = useState<number>();
  const [confirmingArchive, setConfirmingArchive] = useState<number>();
  const [lookFor, setLookFor] = useState<number>();
  const { activeConversation } = session;
  const isConnected = session.status === "connected";
  const hasMarks = session.capabilities.has(BOT_MARKS_CAPABILITY);
  // An archived conversation opens read-only (COD-201): the agent refuses its messages too.
  const readOnly = activeSummary?.archivedAt !== undefined;
  const restoreHint = restoreHintFor(activeSummary, session.conversations);
  const archiveQuestion = archivePrompt(activeSummary, session.conversations);
  // The bot panel's Look tab (MIPI-39): a live main bot or purpose bot, when the agent keeps looks. It remembers which
  // bot it was opened on, so another bot (or the panel closed) opens on Details again.
  const canLook =
    hasMarks && !readOnly && (activeSummary?.kind === "main" || activeSummary?.kind === "bot");
  const showLook = canLook && lookFor === activeSummary?.id;

  return (
    <header className="conversation-header">
      <div className="conversation-titlebar">
        <button
          ref={drawerToggleRef}
          className="round-button drawer-toggle"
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
        <details
          className="bot-profile"
          // Closed, it opens on Details again next time (MIPI-39).
          onToggle={(event) => {
            if (!event.currentTarget.open) setLookFor(undefined);
          }}
        >
          <summary aria-label="Bot details">
            {activeSummary === undefined ? null : (
              <BotMark
                summary={activeSummary}
                activity={activity.get(activeSummary.id)}
                size="large"
              />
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
                  <BotMark summary={activeSummary} activity="waiting" />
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
              {activeSummary?.kind !== "bot" || activeSummary.purpose === undefined ? null : (
                <p className="bot-purpose">{activeSummary.purpose}</p>
              )}
              {activeConversation === undefined ? null : (
                <ConversationDetails
                  conversation={activeConversation}
                  profile={activeSummary?.profile}
                  fixedProfile={activeSummary?.kind === "main"}
                  options={session.options}
                  configurable={session.capabilities.has("models.configure")}
                  disabled={!isConnected || readOnly}
                  onConfigure={(change) =>
                    session.configureConversation(activeConversation.id, change)
                  }
                />
              )}
              <div className="bot-profile-links">
                {/* A side chat under this bot (COD-200): here, beside its other actions, not under every bot in the list. */}
                {activeSummary === undefined ||
                activeSummary.archivedAt !== undefined ||
                (activeSummary.kind !== "main" &&
                  activeSummary.kind !== "bot") ? null : newCobotUnder === activeSummary.id ? (
                  <CobotNameForm
                    key={`cobot-${activeSummary.id}`}
                    label="New cobot"
                    disabled={!isConnected}
                    onSave={async (name) => {
                      const bot = activeSummary.id;
                      if (await session.createCobot(bot, name)) {
                        setNewCobotUnder((current) => (current === bot ? undefined : current));
                        onCobotCreated();
                      }
                    }}
                    onCancel={() => setNewCobotUnder(undefined)}
                  />
                ) : (
                  <button
                    className="text-button"
                    type="button"
                    aria-expanded={false}
                    onClick={() => setNewCobotUnder(activeSummary.id)}
                    disabled={!isConnected}
                  >
                    New cobot
                  </button>
                )}
                {activeSummary?.kind !== "cobot" ||
                activeSummary.archivedAt !== undefined ? null : renamingCobot ===
                  activeSummary.id ? (
                  <CobotNameForm
                    key={activeSummary.id}
                    label="Rename cobot"
                    name={activeSummary.name ?? ""}
                    disabled={!isConnected}
                    onSave={(name) => {
                      session.renameBot(activeSummary.id, name);
                      setRenamingCobot(undefined);
                    }}
                    onCancel={() => setRenamingCobot(undefined)}
                  />
                ) : (
                  <button
                    className="text-button"
                    type="button"
                    disabled={!isConnected}
                    onClick={() => setRenamingCobot(activeSummary.id)}
                  >
                    Rename cobot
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
                    {activeSummary.kind === "cobot" ? "Archive cobot" : "Archive bot"}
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
                    ref={activityToggleRef}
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
        {/* Reserved for voice (D · Spaces): empty until the agent advertises it. */}
        <span className="titlebar-slot" aria-hidden="true" />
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

function CobotNameForm({
  label,
  name,
  disabled,
  onSave,
  onCancel,
}: {
  readonly label: string;
  readonly name?: string;
  readonly disabled: boolean;
  readonly onSave: (name: string) => void | Promise<void>;
  readonly onCancel: () => void;
}) {
  const [draft, setDraft] = useState(name ?? "");
  const [saving, setSaving] = useState(false);
  const ready = !disabled && !saving && draft.trim().length > 0;
  const submit = async (event: SubmitEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (!ready) return;
    setSaving(true);
    try {
      await onSave(draft.trim());
    } finally {
      setSaving(false);
    }
  };
  return (
    <form className="new-bot-form" aria-label={label} onSubmit={submit}>
      <label>
        Name
        <input
          value={draft}
          maxLength={MAX_BOT_NAME_CHARACTERS}
          onChange={(event) => setDraft(event.currentTarget.value)}
          required
          autoFocus
        />
      </label>
      <div className="new-bot-actions">
        <button type="submit" disabled={!ready}>
          {name === undefined ? "Create" : "Save"}
        </button>
        <button type="button" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}
