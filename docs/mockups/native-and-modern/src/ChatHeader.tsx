import { type Ref, type RefObject, useState } from "react";
import type { ConversationSummary } from "../protocol.ts";
import { BotSheet } from "./BotSheet.tsx";
import { HoldAlerts } from "./HoldAlerts.tsx";
import { BotMark, MenuIcon, SpaceIcon } from "./marks.tsx";
import { conversationLabel } from "./names.ts";
import { type BotActivity, restoreHintFor } from "./session/bots-list.ts";
import { statusLabel } from "./Sidebar.tsx";
import type { Space, SpaceId } from "./spaces.ts";
import { ChatActions, isBotChat, TuneIcon } from "./Modern.tsx";
import { ChevronBackIcon } from "./settings-ui.tsx";
import { showHub, showPanel, useHub, useModern, usePanel, useWide } from "./style.ts";
import type { PiSession } from "./usePiSession.ts";

interface ChatHeaderProps {
  readonly session: PiSession;
  readonly activeSummary: ConversationSummary | undefined;
  readonly activity: ReadonlyMap<number, BotActivity>;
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
  readonly detailsRef: RefObject<HTMLDetailsElement | null>;
}

/** No bar: three glass controls float over the chat, and the chat scrolls away under them. */
export function ChatHeader({
  session,
  activeSummary,
  activity,
  approvalElsewhere,
  drawerOpen,
  space,
  spaces,
  showSystem,
  activityOpen,
  hasActivity,
  drawerToggleRef,
  headingRef,
  onToggleDrawer,
  onShowSystem,
  onToggleActivity,
  onPickSpace,
}: ChatHeaderProps) {
  const [settings, setSettings] = useState(false);
  const modern = useModern();
  // In Modern a bot is a place of its own: its chat goes back to its page, not to the menu.
  const wide = useWide();
  const hub = useHub();
  const panel = usePanel();
  // On a PC: a bot's controls open beside its chat, anything else's in a window.
  const beside =
    modern &&
    wide &&
    (isBotChat(activeSummary) || (hub !== false && activeSummary?.kind === "main"));
  const toggleBeside = () => showPanel(!panel);
  const botChat = modern && !wide && space === "chat" && isBotChat(activeSummary);
  const toBot = () => showHub(activeSummary?.bot ?? activeSummary?.id ?? true);
  const isConnected = session.status === "connected";
  const readOnly = activeSummary?.archivedAt !== undefined;
  const restoreHint = restoreHintFor(activeSummary, session.conversations);
  const working =
    (activeSummary === undefined ? undefined : activity.get(activeSummary.id)) ??
    (session.activeConversation?.live?.active === true ? "running" : undefined);
  // Only what is worth saying: asleep is the normal state, so it goes without words.
  const state = !isConnected
    ? statusLabel[session.status]
    : readOnly
      ? "Archived"
      : working === "running"
        ? "Working"
        : working === "waiting"
          ? "Waiting"
          : undefined;
  const nextSpace = spaces[(spaces.findIndex(({ id }) => id === space) + 1) % spaces.length];
  const name = activeSummary === undefined ? "Conversation" : conversationLabel(activeSummary);
  return (
    <header className="conversation-header">
      <div className="conversation-titlebar">
        {botChat ? (
          <button
            className="n-round n-glass chat-back"
            type="button"
            aria-label={`About ${name}`}
            onClick={toBot}
          >
            <ChevronBackIcon />
          </button>
        ) : null}
        <button
          ref={drawerToggleRef}
          hidden={botChat}
          className="n-round n-glass drawer-toggle"
          type="button"
          aria-label={
            approvalElsewhere ? "Bots and settings, approval waiting" : "Bots and settings"
          }
          aria-controls="spaces-drawer"
          aria-expanded={drawerOpen}
          onClick={onToggleDrawer}
        >
          <MenuIcon />
          {approvalElsewhere ? <span className="bot-dot bot-dot--approval n-badge" /> : null}
        </button>
        <button
          className={`title-pill n-glass${botChat ? " title-pill--bot" : activeSummary?.kind === "chat" ? " title-pill--chat" : ""}`}
          type="button"
          aria-haspopup="dialog"
          disabled={activeSummary === undefined}
          onClick={botChat ? toBot : beside ? toggleBeside : () => setSettings(true)}
        >
          {activeSummary === undefined ? null : (
            <BotMark summary={activeSummary} activity={working} />
          )}
          <h2 ref={headingRef} id="transcript-heading" tabIndex={-1}>
            {name}
          </h2>
          <span className="title-state" role="status">
            {state}
          </span>
        </button>
        {botChat ? (
          <button
            className="n-round n-glass chat-tune"
            type="button"
            aria-label="Bot settings"
            onClick={() => setSettings(true)}
          >
            <TuneIcon />
          </button>
        ) : modern && wide ? (
          <button
            className="n-round chat-tune"
            type="button"
            aria-label={beside ? "Bot controls" : "Chat settings"}
            aria-pressed={beside ? panel : undefined}
            onClick={beside ? toggleBeside : () => setSettings(true)}
          >
            <TuneIcon />
          </button>
        ) : modern ? (
          <ChatActions session={session} onSettings={() => setSettings(true)} />
        ) : nextSpace === undefined || nextSpace.id === space ? (
          <span />
        ) : (
          <button
            className="n-round n-glass"
            type="button"
            aria-label={`Open ${nextSpace.label}`}
            onClick={() => onPickSpace(nextSpace.id)}
          >
            <SpaceIcon id={nextSpace.id} />
          </button>
        )}
      </div>
      <HoldAlerts holds={session.holds} place="chat" />
      {!readOnly ? null : (
        <div className="read-only-banner" role="status">
          <p>{restoreHint ?? "Archived. Restore it to keep talking."}</p>
          <button
            type="button"
            disabled={!isConnected || restoreHint !== undefined}
            onClick={() => session.restoreBot(activeSummary.id)}
          >
            Restore
          </button>
        </div>
      )}
      {settings && activeSummary !== undefined ? (
        <BotSheet
          session={session}
          bot={activeSummary}
          showSystem={showSystem}
          onShowSystem={onShowSystem}
          {...(hasActivity && !activityOpen ? { onActivity: onToggleActivity } : {})}
          onClose={() => setSettings(false)}
        />
      ) : null}
    </header>
  );
}
