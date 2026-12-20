import { type MouseEvent, type Ref, useState } from "react";
import type { ApprovalSummary, ConversationSummary } from "../protocol.ts";
import { BotRows } from "./BotsHub.tsx";
import { isBotChat, NewIcon, NewSideChat, TabIcon } from "./Modern.tsx";
import { showHub, showPanel, useHub, useModern, useWide } from "./style.ts";
import { BotMark, PlusIcon, SearchIcon, SettingsIcon, SidebarIcon, SpaceIcon } from "./marks.tsx";
import { conversationLabel } from "./names.ts";
import { type BotActivity, type listedBots } from "./session/bots-list.ts";
import {
  type availableSpaces,
  conversationHref,
  type SpaceId,
  type WorkbenchView,
} from "./spaces.ts";
import type { PiSession } from "./usePiSession.ts";

interface SidebarProps {
  readonly session: PiSession;
  readonly space: SpaceId;
  /** What the Workbench shows, so a link to another bot keeps it (`&view=browser`). */
  readonly workbenchView: WorkbenchView;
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
  readonly onStartSideChat: (then: () => void) => void;
  readonly onSideChatCreated: () => void;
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
  workbenchView,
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
  onStartSideChat,
  onSideChatCreated,
  onPickSpace,
  onFollowLink,
  onToggleNewBot,
  onToggleSettings,
  onOpenSwitcher,
}: SidebarProps) {
  const [naming, setNaming] = useState(false);
  const [adding, setAdding] = useState(false);
  const modern = useModern();
  const hub = useHub();
  const home = topBots.find(({ kind }) => kind === "main");
  const { activeConversationId } = session;
  const wide = useWide() && modern;
  const here = session.conversations.find(({ id }) => id === activeConversationId);
  // On a PC the list follows the place: bots while you're with one, chats otherwise.
  const inBots = wide && space === "chat" && (hub !== false || isBotChat(here));
  const openBot = (id: number): void => {
    if (space !== "chat") onPickSpace("chat");
    // In a narrower window they would cover the chat, so there they wait for their button.
    showPanel(window.matchMedia("(width >= 68rem)").matches);
    showHub(id);
    session.openConversation(id);
  };
  const isConnected = session.status === "connected";
  const byId = new Map(session.conversations.map((summary) => [summary.id, summary]));

  const renderConversationLink = (summary: ConversationSummary) => {
    const here = summary.id === activeConversationId;
    return (
      <a
        href={conversationHref(summary.id, space, workbenchView)}
        className="bot-link"
        aria-current={here ? "page" : undefined}
        onClick={(event) => {
          showHub(false);
          onFollowLink(event, summary.id);
        }}
      >
        {summary.kind === "main" || summary.kind === "bot" ? (
          <BotMark summary={summary} activity={activity.get(summary.id)} />
        ) : null}
        <span className="bot-name">{conversationLabel(summary)}</span>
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

  // Each bot with the cobots it made branched under it (MIPI-136). Helpers stay off the sidebar: the Workbench has them.
  const renderBotTree = (bots: readonly ConversationSummary[]) => (
    <ul>
      {bots.map((bot) => {
        const cobots = listed.cobots.get(bot.id) ?? [];
        return (
          <li key={bot.id}>
            {renderConversationLink(bot)}
            {cobots.length === 0
              ? null
              : renderList(cobots, {
                  className: "bot-cobots",
                  "aria-label": `${conversationLabel(bot)}'s cobots`,
                })}
          </li>
        );
      })}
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
      {wide ? (
        <div className="side-top">
          <button className="n-round" type="button" aria-label="Hide sidebar" onClick={onHide}>
            <SidebarIcon />
          </button>
          <button
            className="n-round"
            type="button"
            aria-label="Search"
            title="Search (Ctrl K)"
            onClick={onOpenSwitcher}
          >
            <SearchIcon />
          </button>
          <button
            className="n-round"
            type="button"
            aria-label={inBots ? "New bot" : "New chat"}
            title={inBots ? "New bot" : "New chat"}
            onClick={inBots ? onToggleNewBot : () => onStartSideChat(() => setNaming(true))}
          >
            {inBots ? <PlusIcon /> : <NewIcon />}
          </button>
        </div>
      ) : null}
      <div className="drawer-scroll">
        <header className="session-header">
          <h1>MiPi</h1>
          {isConnected ? null : (
            <p className="connection-status" role="status">
              <span
                className={`connection-dot connection-dot--${session.status}`}
                aria-hidden="true"
              />
              {statusLabel[session.status]}
            </p>
          )}
        </header>

        <nav className="space-navigation" aria-label="Spaces">
          {modern && home !== undefined ? (
            <a
              href={conversationHref(home.id, "chat")}
              className="side-row space-link"
              aria-current={
                hub === false && !inBots && space === "chat" && home.id === activeConversationId
                  ? "page"
                  : undefined
              }
              onClick={(event) => {
                showHub(false);
                if (space !== "chat") onPickSpace("chat");
                onFollowLink(event, home.id);
              }}
            >
              <TabIcon id="chat" />
              MiPi
            </a>
          ) : null}
          {spaces
            .filter(({ id }) => !modern || id !== "chat")
            .map(({ id, label }) => (
              <button
                key={id}
                className="side-row space-link"
                type="button"
                aria-current={hub === false && space === id ? "page" : undefined}
                onClick={() => {
                  showHub(false);
                  onPickSpace(id);
                }}
              >
                {modern ? <TabIcon id={id} /> : <SpaceIcon id={id} />}
                {label}
              </button>
            ))}
          {modern ? (
            <button
              className="side-row space-link space-link--bots"
              type="button"
              aria-current={(wide ? inBots : hub !== false) ? "page" : undefined}
              onClick={() => {
                if (wide) {
                  // The one that needs you, or the first.
                  const next =
                    topBots.find(({ id }) => needsApproval.has(id)) ??
                    topBots.find(({ kind }) => kind === "bot") ??
                    topBots[0];
                  if (!inBots && next !== undefined) openBot(next.id);
                  return;
                }
                showHub(true);
                onCloseDrawer();
              }}
            >
              <TabIcon id="bots" />
              Bots
              {needsApproval.size === 0 ? null : <b>{needsApproval.size}</b>}
            </button>
          ) : null}
        </nav>

        {modern || approvalsElsewhere.length === 0 ? null : (
          <div className="approval-banner" role="status">
            <p>Approvals waiting in other chats</p>
            <ul>
              {approvalsElsewhere.map((approval) => {
                const where = byId.get(approval.conversationId);
                return (
                  <li key={approval.id}>
                    <a
                      href={conversationHref(approval.conversationId, space, workbenchView)}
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

        <nav className="conversation-list" aria-labelledby="conversations-heading">
          <div className="side-heading">
            <h2 id="conversations-heading">{modern && !inBots ? "Chats" : "Bots"}</h2>
          </div>
          {inBots ? (
            <BotRows
              session={session}
              bots={topBots}
              cobots={listed.cobots}
              activity={activity}
              unread={unread}
              current={activeConversationId}
              onPick={openBot}
            />
          ) : modern ? (
            // Side chats only: the bots have a tab, and MiPi is the first link above.
            renderList(listed.sideChats)
          ) : topBots.length === 0 ? (
            <p className="conversation-list-empty">No bots yet.</p>
          ) : (
            renderBotTree(topBots)
          )}
          {modern || listed.sideChats.length === 0 ? null : (
            <>
              <div className="side-heading">
                <h2 id="side-chats-heading">Side chats</h2>
              </div>
              {renderList(listed.sideChats, {
                className: "side-chats",
                "aria-labelledby": "side-chats-heading",
              })}
            </>
          )}
        </nav>
      </div>

      {wide ? (
        <button
          ref={settingsToggleRef}
          className="side-row side-settings"
          type="button"
          aria-expanded={settingsOpen}
          onClick={onToggleSettings}
        >
          <SettingsIcon />
          Settings
        </button>
      ) : null}
      {/* Everything the thumb needs floats at the bottom; the list scrolls away under it. */}
      <div className="drawer-dock" hidden={wide}>
        <button
          {...(wide ? {} : { ref: settingsToggleRef })}
          className="n-round n-glass settings-toggle"
          type="button"
          aria-label="Settings"
          aria-controls="settings-panel"
          aria-expanded={settingsOpen}
          onClick={onToggleSettings}
        >
          <SettingsIcon />
        </button>
        <button
          className="dock-search n-glass"
          type="button"
          aria-haspopup="dialog"
          onClick={onOpenSwitcher}
        >
          <SearchIcon />
          Search
        </button>
        <button
          ref={newBotToggleRef}
          className="n-round dock-new"
          type="button"
          aria-label={modern ? "New chat" : "New"}
          aria-haspopup={modern ? "dialog" : "menu"}
          aria-expanded={adding}
          disabled={!isConnected}
          onClick={() => {
            if (modern) onStartSideChat(() => setNaming(true));
            else setAdding(!adding);
          }}
        >
          {modern ? (
            <>
              <NewIcon />
              New chat
            </>
          ) : (
            <PlusIcon />
          )}
        </button>
      </div>
      {adding ? (
        <div className="dock-menu-layer" onClick={() => setAdding(false)}>
          <div className="n-menu dock-menu" role="menu">
            <button
              type="button"
              role="menuitem"
              onClick={() => onStartSideChat(() => setNaming(true))}
            >
              <span>
                Side chat<small>A chat of your own, under no bot</small>
              </span>
              <SpaceIcon id="chat" />
            </button>
            <button type="button" role="menuitem" onClick={onToggleNewBot}>
              <span>
                Bot<small>With a job and a memory of its own</small>
              </span>
              <PlusIcon />
            </button>
          </div>
        </div>
      ) : null}
      {naming ? (
        <NewSideChat
          session={session}
          onCreated={() => {
            showHub(false);
            onSideChatCreated();
          }}
          onClose={() => setNaming(false)}
        />
      ) : null}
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
