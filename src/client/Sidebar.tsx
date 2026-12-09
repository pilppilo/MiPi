import { type MouseEvent, type ReactNode, type Ref, useState } from "react";
import type { ApprovalSummary, ConversationSummary } from "../protocol.ts";
import { HoldAlerts } from "./HoldAlerts.tsx";
import {
  BotMark,
  botStatusLabel,
  ChevronIcon,
  MiPiLogo,
  SettingsIcon,
  SpaceIcon,
} from "./marks.tsx";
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
  readonly settingsOpen: boolean;
  readonly drawerRef: Ref<HTMLElement>;
  readonly newBotToggleRef: Ref<HTMLButtonElement>;
  readonly settingsToggleRef: Ref<HTMLButtonElement>;
  readonly onCloseDrawer: () => void;
  readonly onPickSpace: (space: SpaceId) => void;
  readonly onFollowLink: (event: MouseEvent<HTMLAnchorElement>, conversationId: number) => void;
  readonly onToggleNewBot: () => void;
  readonly onToggleSettings: () => void;
}

const statusLabel = {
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
  settingsOpen,
  drawerRef,
  newBotToggleRef,
  settingsToggleRef,
  onCloseDrawer,
  onPickSpace,
  onFollowLink,
  onToggleNewBot,
  onToggleSettings,
}: SidebarProps) {
  const [collapsed, setCollapsed] = useState(() => new Set<number>());
  const { activeConversationId } = session;
  const isConnected = session.status === "connected";
  const activeBranch =
    activeConversationId === undefined
      ? undefined
      : conversationBranch(
          new Map(session.conversations.map((summary) => [summary.id, summary])),
          activeConversationId,
        );

  const renderConversationLink = (summary: ConversationSummary) => (
    <a
      href={conversationHref(summary.id, space)}
      className={summary.kind === "main" ? "bot-link bot-link--main" : "bot-link"}
      aria-current={summary.id === activeConversationId ? "page" : undefined}
      onClick={(event) => onFollowLink(event, summary.id)}
    >
      {summary.kind === "cobot" || summary.owner !== undefined ? null : (
        <BotMark summary={summary} activity={activity.get(summary.id)} />
      )}
      <span className="bot-text">
        <span className="bot-name">
          {conversationLabel(summary)}
          <BotDots
            activity={activity.get(summary.id)}
            unread={unread.has(summary.id)}
            approval={needsApproval.has(summary.id)}
          />
        </span>
        <span className="bot-status">{botStatusLabel(activity.get(summary.id))}</span>
      </span>
    </a>
  );

  const renderChildren = (id: number, hidden = false): ReactNode => {
    const children = listed.children.get(id);
    if (children === undefined) return null;
    return (
      <ul className="bot-children" id={`bot-children-${id}`} hidden={hidden}>
        {children.map((child) => (
          <li key={child.id}>
            {renderConversationLink(child)}
            {renderChildren(child.id)}
          </li>
        ))}
      </ul>
    );
  };

  return (
    <aside
      ref={drawerRef}
      id="spaces-drawer"
      className="session-sidebar"
      aria-label="Bots and settings"
      tabIndex={-1}
      inert={newBotOpen}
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
        <p className="connection-status" role="status">
          <span className={`connection-dot connection-dot--${session.status}`} aria-hidden="true" />
          {statusLabel[session.status]}
        </p>
        {/* What holds MiPi, from the session's snapshot: shown whether or not the agent has usage (MIPI-82). */}
        <HoldAlerts holds={session.holds} place="sidebar" />
      </header>

      {session.error === undefined ? null : (
        <p className="session-error" role="alert">
          {session.error}
        </p>
      )}

      {spaces.length < 2 ? null : (
        <nav className="space-navigation" aria-labelledby="spaces-heading">
          <h2 id="spaces-heading" className="section-label">
            Spaces
          </h2>
          <ul>
            {spaces.map(({ id, label, summary }) => (
              <li key={id}>
                <button
                  className="space-link"
                  type="button"
                  aria-current={space === id ? "page" : undefined}
                  title={summary}
                  onClick={() => onPickSpace(id)}
                >
                  <SpaceIcon id={id} />
                  {label}
                </button>
              </li>
            ))}
          </ul>
        </nav>
      )}

      {approvalsElsewhere.length === 0 ? null : (
        <div className="approval-banner" role="status">
          <p>Approvals waiting in other chats</p>
          <ul>
            {approvalsElsewhere.map((approval) => {
              const where = session.conversations.find(({ id }) => id === approval.conversationId);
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

      <nav className="conversation-navigation" aria-labelledby="conversations-heading">
        <div className="conversation-navigation-header">
          <h2 id="conversations-heading" className="section-label">
            Bots
          </h2>
        </div>
        <div className="conversation-list" tabIndex={0}>
          {topBots.length === 0 ? (
            <p className="conversation-list-empty">No bots yet.</p>
          ) : (
            <ul>
              {topBots.map((bot) => {
                const activeChild = activeConversationId !== bot.id && activeBranch?.has(bot.id);
                const expanded = activeChild || !collapsed.has(bot.id);
                return (
                  <li key={bot.id}>
                    <div className="bot-row">
                      {renderConversationLink(bot)}
                      {listed.children.has(bot.id) ? (
                        <button
                          className="bot-expand"
                          type="button"
                          aria-expanded={expanded}
                          aria-controls={`bot-children-${bot.id}`}
                          aria-label={`${expanded ? "Hide" : "Show"} side chats for ${conversationLabel(bot)}`}
                          aria-disabled={activeChild || undefined}
                          onClick={() => {
                            if (activeChild) return;
                            setCollapsed((current) => {
                              const next = new Set(current);
                              if (next.has(bot.id)) next.delete(bot.id);
                              else next.add(bot.id);
                              return next;
                            });
                          }}
                        >
                          <ChevronIcon />
                        </button>
                      ) : null}
                    </div>
                    {renderChildren(bot.id, !expanded)}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </nav>

      <div className="drawer-footer">
        <button
          ref={settingsToggleRef}
          className="round-button settings-toggle"
          type="button"
          aria-label="Settings"
          aria-controls="settings-panel"
          aria-expanded={settingsOpen}
          onClick={onToggleSettings}
        >
          <SettingsIcon />
        </button>
        <button
          ref={newBotToggleRef}
          className="pill-button new-bot-toggle"
          type="button"
          aria-expanded={newBotOpen}
          aria-controls="new-bot-form"
          aria-haspopup="dialog"
          onClick={onToggleNewBot}
          disabled={!isConnected}
        >
          New bot
        </button>
      </div>
    </aside>
  );
}

/** A bot's dots for pending approvals, activity and unread messages. */
function BotDots({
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
