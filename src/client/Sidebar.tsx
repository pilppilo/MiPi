import { type MouseEvent, type Ref, useState } from "react";
import type { ApprovalSummary, ConversationSummary } from "../protocol.ts";
import { CobotNameForm } from "./CobotNameForm.tsx";
import { HoldAlerts } from "./HoldAlerts.tsx";
import {
  BotMark,
  ChevronIcon,
  MiPiLogo,
  PlusIcon,
  SearchIcon,
  SettingsIcon,
  SidebarIcon,
  SpaceIcon,
} from "./marks.tsx";
import { switcherShortcut } from "./keys.ts";
import { conversationLabel } from "./names.ts";
import { type BotActivity, conversationBranch, type listedBots } from "./session/bots-list.ts";
import { type availableSpaces, conversationHref, type SpaceId } from "./spaces.ts";
import type { PiSession } from "./usePiSession.ts";

interface SidebarProps {
  readonly session: PiSession;
  readonly space: SpaceId;
  readonly spaces: ReturnType<typeof availableSpaces>;
  readonly listed: ReturnType<typeof listedBots>;
  /** MiPi, then the purpose bots. */
  readonly topBots: readonly ConversationSummary[];
  readonly activity: ReadonlyMap<number, BotActivity>;
  readonly unread: ReadonlySet<number>;
  readonly needsApproval: ReadonlySet<number>;
  readonly approvalsElsewhere: readonly ApprovalSummary[];
  readonly drawerOpen: boolean;
  readonly newBotOpen: boolean;
  /** The quick switcher is open over everything: the sidebar takes no input meanwhile. */
  readonly switcherOpen: boolean;
  readonly settingsOpen: boolean;
  readonly drawerRef: Ref<HTMLElement>;
  readonly newBotToggleRef: Ref<HTMLButtonElement>;
  readonly settingsToggleRef: Ref<HTMLButtonElement>;
  readonly onCloseDrawer: () => void;
  /** Hides the sidebar on a wide screen, or closes the drawer. */
  readonly onHide: () => void;
  /** Runs `then` once an open Settings page's unsaved changes are settled: naming a side chat ends in closing it. */
  readonly onStartCobot: (then: () => void) => void;
  readonly onCobotCreated: () => void;
  readonly onPickSpace: (space: SpaceId) => void;
  readonly onFollowLink: (event: MouseEvent<HTMLAnchorElement>, conversationId: number) => void;
  readonly onToggleNewBot: () => void;
  readonly onToggleSettings: () => void;
  /** Search: the quick switcher (MIPI-131). */
  readonly onOpenSwitcher: () => void;
}

export const statusLabel = {
  connecting: "Connecting",
  connected: "Connected",
  failed: "Connection failed",
} as const;

/** The spaces drawer on narrow screens, the sidebar on wide ones (COD-244, D · Spaces). */
export function Sidebar({
  session,
  space,
  spaces,
  listed,
  topBots,
  activity,
  unread,
  needsApproval,
  approvalsElsewhere,
  drawerOpen,
  newBotOpen,
  switcherOpen,
  settingsOpen,
  drawerRef,
  newBotToggleRef,
  settingsToggleRef,
  onCloseDrawer,
  onHide,
  onStartCobot,
  onCobotCreated,
  onPickSpace,
  onFollowLink,
  onToggleNewBot,
  onToggleSettings,
  onOpenSwitcher,
}: SidebarProps) {
  const [helpersOpen, setHelpersOpen] = useState<"open" | "closed">("closed");
  const [namingUnder, setNamingUnder] = useState<number>();
  const { activeConversationId } = session;
  const isConnected = session.status === "connected";
  const byId = new Map(session.conversations.map((summary) => [summary.id, summary]));
  const branch =
    activeConversationId === undefined ? [] : [...conversationBranch(byId, activeConversationId)];
  // A new side chat goes under the open bot, or the open side chat's bot; MiPi while an archived one is open.
  const botHere = topBots.find(({ id }) => branch.includes(id)) ?? listed.main;
  const inBranchOrder = (id: number): readonly ConversationSummary[] =>
    (listed.children.get(id) ?? []).flatMap((child) => [child, ...inBranchOrder(child.id)]);
  const children = topBots.flatMap(({ id }) => inBranchOrder(id));
  const sideChats = children.filter(({ kind }) => kind === "cobot");
  // Conversations a bot's own tools made (a history search). They pile up, so they stay folded until one is open.
  const helpers = children.filter(({ owner }) => owner !== undefined);
  const helperHere = helpers.some(({ id }) => id === activeConversationId);
  const showHelpers = helperHere || helpersOpen === "open";

  const renderConversationLink = (summary: ConversationSummary) => {
    const bot = summary.kind === "cobot" ? byId.get(summary.bot ?? 0) : undefined;
    const here = summary.id === activeConversationId;
    return (
      <a
        href={conversationHref(summary.id, space)}
        className="bot-link"
        aria-current={here ? "page" : undefined}
        onClick={(event) => onFollowLink(event, summary.id)}
      >
        {summary.kind === "main" || summary.kind === "bot" ? (
          <BotMark summary={summary} activity={activity.get(summary.id)} />
        ) : null}
        <span className="bot-name">{conversationLabel(summary)}</span>
        {bot === undefined || bot.kind === "main" ? null : (
          <span className="bot-note">{conversationLabel(bot)}</span>
        )}
        {here || (session.drafts.get(summary.id) ?? "").trim().length === 0 ? null : (
          <span className="bot-note">Draft</span>
        )}
        <BotDots
          activity={activity.get(summary.id)}
          unread={unread.has(summary.id)}
          approval={needsApproval.has(summary.id)}
        />
      </a>
    );
  };

  const renderList = (summaries: readonly ConversationSummary[], more?: object) => (
    <ul {...more}>
      {summaries.map((summary) => (
        <li key={summary.id}>{renderConversationLink(summary)}</li>
      ))}
    </ul>
  );

  return (
    <aside
      ref={drawerRef}
      id="spaces-drawer"
      className="session-sidebar"
      aria-label="Bots and settings"
      tabIndex={-1}
      inert={newBotOpen || switcherOpen}
      onKeyDown={(event) => {
        if (event.key === "Escape" && drawerOpen) {
          event.stopPropagation();
          onCloseDrawer();
        }
      }}
    >
      <header className="session-header">
        <h1>
          <a className="product-link" href="/">
            <MiPiLogo />
            MiPi
          </a>
        </h1>
        <button
          className="icon-button sidebar-hide"
          type="button"
          aria-label="Hide sidebar"
          title="Hide sidebar"
          onClick={onHide}
        >
          <SidebarIcon />
        </button>
      </header>

      <nav className="space-navigation" aria-label="Spaces">
        {/* The quick switcher's way in on a touch screen, where there is no Ctrl/Cmd+K (decision 6: here only). */}
        <button
          className="side-row search-row"
          type="button"
          aria-haspopup="dialog"
          aria-keyshortcuts="Control+K Meta+K"
          onClick={onOpenSwitcher}
        >
          <SearchIcon />
          <span className="bot-name">Search</span>
          <kbd className="side-row-hint" aria-hidden="true">
            {switcherShortcut(typeof navigator === "undefined" ? "" : navigator.userAgent)}
          </kbd>
        </button>
        {botHere === undefined ? null : namingUnder === botHere.id ? (
          <CobotNameForm
            key={botHere.id}
            label={`New side chat with ${conversationLabel(botHere)}`}
            disabled={!isConnected}
            onSave={async (name) => {
              if (await session.createCobot(botHere.id, name)) {
                setNamingUnder(undefined);
                onCobotCreated();
              }
            }}
            onCancel={() => setNamingUnder(undefined)}
          />
        ) : (
          <button
            className="side-row side-row--outlined"
            type="button"
            title={`A side chat with ${conversationLabel(botHere)}`}
            disabled={!isConnected}
            onClick={() => onStartCobot(() => setNamingUnder(botHere.id))}
          >
            <PlusIcon />
            New side chat
          </button>
        )}
        {/* Chat is where every bot below opens, so only the other spaces need a row. */}
        {spaces
          .filter(({ id }) => id !== "chat")
          .map(({ id, label, summary }) => (
            <button
              key={id}
              className="side-row space-link"
              type="button"
              aria-current={space === id ? "page" : undefined}
              title={summary}
              onClick={() => onPickSpace(id)}
            >
              <SpaceIcon id={id} />
              {label}
            </button>
          ))}
      </nav>

      {approvalsElsewhere.length === 0 ? null : (
        <div className="approval-banner" role="status">
          <p>Approvals waiting in other chats</p>
          <ul>
            {approvalsElsewhere.map((approval) => {
              const where = byId.get(approval.conversationId);
              return (
                <li key={approval.id}>
                  <a
                    href={conversationHref(approval.conversationId, space)}
                    onClick={(event) => onFollowLink(event, approval.conversationId)}
                  >
                    {where === undefined ? "A bot" : conversationLabel(where)}
                  </a>
                  {" · "}
                  {approval.summary}
                </li>
              );
            })}
          </ul>
        </div>
      )}

      <nav className="conversation-list" aria-labelledby="conversations-heading" tabIndex={0}>
        <div className="side-heading">
          <h2 id="conversations-heading">Bots</h2>
          <button
            ref={newBotToggleRef}
            className="icon-button new-bot-toggle"
            type="button"
            aria-label="New bot"
            title="New bot"
            aria-expanded={newBotOpen}
            aria-controls="new-bot-form"
            aria-haspopup="dialog"
            onClick={onToggleNewBot}
            disabled={!isConnected}
          >
            <PlusIcon />
          </button>
        </div>
        {topBots.length === 0 ? (
          <p className="conversation-list-empty">No bots yet.</p>
        ) : (
          renderList(topBots)
        )}
        {sideChats.length === 0 ? null : (
          <>
            <div className="side-heading">
              <h2>Side chats</h2>
            </div>
            {renderList(sideChats, { className: "side-chats" })}
          </>
        )}
        {helpers.length === 0 ? null : (
          <>
            <button
              className="side-heading helpers-toggle"
              type="button"
              aria-expanded={showHelpers}
              aria-controls="helper-chats"
              disabled={helperHere}
              onClick={() => setHelpersOpen(showHelpers ? "closed" : "open")}
            >
              Helpers ({helpers.length})
              <ChevronIcon />
            </button>
            {showHelpers
              ? renderList(helpers, { className: "side-chats", id: "helper-chats" })
              : null}
          </>
        )}
      </nav>

      <div className="drawer-footer">
        {/* What holds MiPi, from the session's snapshot: shown whether or not the agent has usage (MIPI-82). */}
        <HoldAlerts holds={session.holds} place="sidebar" />
        <button
          ref={settingsToggleRef}
          className="side-row settings-toggle"
          type="button"
          aria-controls="settings-panel"
          aria-expanded={settingsOpen}
          onClick={onToggleSettings}
        >
          <SettingsIcon />
          Settings
        </button>
        <p className="connection-status" role="status">
          <span className={`connection-dot connection-dot--${session.status}`} aria-hidden="true" />
          {statusLabel[session.status]}
        </p>
      </div>
    </aside>
  );
}

/** A bot's dots for pending approvals, activity and unread messages. */
export function BotDots({
  activity,
  unread,
  approval,
}: {
  readonly activity: BotActivity | undefined;
  readonly unread: boolean;
  readonly approval: boolean;
}) {
  return (
    <>
      {approval ? (
        <span
          className="bot-dot bot-dot--approval"
          role="img"
          aria-label="Needs your approval"
          title="Needs your approval"
        />
      ) : null}
      {activity === undefined ? null : (
        <span
          className={`bot-dot bot-dot--${activity}`}
          role="img"
          aria-label={activity === "running" ? "Working" : "Waiting"}
          title={activity === "running" ? "Working" : "Waiting"}
        />
      )}
      {unread ? (
        <span className="bot-dot bot-dot--unread" role="img" aria-label="Unread" title="Unread" />
      ) : null}
    </>
  );
}
