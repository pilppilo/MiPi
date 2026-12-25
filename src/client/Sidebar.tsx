import { type MouseEvent, type Ref, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ApprovalSummary, ConversationSummary } from "../protocol.ts";
import { NameForm } from "./NameForm.tsx";
import { HoldAlerts } from "./HoldAlerts.tsx";
import { resolveAvatarMood } from "./avatar-mood.ts";
import {
  BotMark,
  MiPiWordmark,
  PlusIcon,
  SearchIcon,
  SettingsIcon,
  SidebarIcon,
  SpaceIcon,
  PHONE_LAYOUT,
} from "./marks.tsx";
import { SideChatAlert } from "./SideChatAlert.tsx";
import { useMedia } from "./useMedia.ts";
import { switcherShortcut } from "./keys.ts";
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
  const [naming, setNaming] = useState<"phone" | "desktop">();
  const phone = useMedia(PHONE_LAYOUT);
  const sideChatPending = useRef(false);
  const phoneRef = useRef(phone);
  const sideChatCreatedRef = useRef(onSideChatCreated);
  useLayoutEffect(() => {
    phoneRef.current = phone;
    sideChatCreatedRef.current = onSideChatCreated;
  }, [phone, onSideChatCreated]);
  useLayoutEffect(() => {
    if (
      naming !== undefined &&
      naming !== (phone ? "phone" : "desktop") &&
      !sideChatPending.current
    )
      setNaming(undefined);
  }, [phone, naming]);
  const createSideChat = async (
    name: string,
    onRefusal?: Parameters<PiSession["createSideChat"]>[1],
  ): Promise<boolean> => {
    if (sideChatPending.current) return false;
    sideChatPending.current = true;
    let made = false;
    try {
      made = await session.createSideChat(name, onRefusal);
      return made;
    } finally {
      // A phone alert that has succeeded must finish leaving even if the layout changes.
      if (!made || naming !== "phone") sideChatPending.current = false;
    }
  };
  const [newMenu, setNewMenu] = useState(false);
  const menuAllowed = phone && drawerOpen && !switcherOpen && !settingsOpen && !newBotOpen;
  const menuOpen = newMenu && menuAllowed;
  const menuRef = useRef<HTMLDivElement>(null);
  const newTrigger = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!menuOpen) return;
    const menu = menuRef.current;
    menu?.querySelector("button")?.focus({ preventScroll: true });
    const dismiss = () => {
      setNewMenu(false);
      newTrigger.current?.focus({ preventScroll: true });
    };
    const outside = (event: PointerEvent) => {
      if (
        event.target instanceof Node &&
        !menu?.contains(event.target) &&
        !newTrigger.current?.contains(event.target)
      )
        dismiss();
    };
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      dismiss();
    };
    document.addEventListener("pointerdown", outside);
    window.addEventListener("keydown", key, true);
    return () => {
      document.removeEventListener("pointerdown", outside);
      window.removeEventListener("keydown", key, true);
    };
  }, [menuOpen]);
  useEffect(() => {
    if (!menuAllowed) setNewMenu(false);
  }, [menuAllowed]);
  const { activeConversationId } = session;
  const isConnected = session.status === "connected";
  const byId = new Map(session.conversations.map((summary) => [summary.id, summary]));

  const renderConversationLink = (summary: ConversationSummary) => {
    const here = summary.id === activeConversationId;
    return (
      <a
        href={conversationHref(summary.id, space, workbenchView)}
        className="bot-link"
        aria-current={here ? "page" : undefined}
        onClick={(event) => onFollowLink(event, summary.id)}
      >
        {summary.kind === "main" || summary.kind === "bot" ? (
          <BotMark
            summary={summary}
            activity={activity.get(summary.id)}
            mood={resolveAvatarMood({
              approval: needsApproval.has(summary.id),
              activity: activity.get(summary.id),
              unread: unread.has(summary.id),
              paused: session.holds?.held === "paused",
              archived: summary.archivedAt !== undefined,
            })}
          />
        ) : summary.kind === "cobot" ? null : (
          // A side chat has no face: the chat icon keeps its name in the column of the others.
          <SpaceIcon id="chat" />
        )}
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

  const connection = (
    <p className="connection-status" role="status">
      <span className={`connection-dot connection-dot--${session.status}`} aria-hidden="true" />
      {statusLabel[session.status]}
    </p>
  );

  const lists = (
    <>
      <header className="session-header">
        <h1>
          <a className="product-link" href="/" aria-label="MiPi">
            <MiPiWordmark />
          </a>
        </h1>
        <button
          className={phone ? "visually-hidden" : "icon-button sidebar-hide"}
          type="button"
          aria-label={phone ? "Close menu" : "Hide sidebar"}
          title={phone ? "Close menu" : "Hide sidebar"}
          onClick={onHide}
        >
          <SidebarIcon />
        </button>
      </header>
      {phone && !isConnected ? connection : null}

      <nav className="space-navigation" aria-label="Spaces">
        {/* The quick switcher's way in on a touch screen, where there is no Ctrl/Cmd+K (decision 6: here only). */}
        {!phone ? (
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
        ) : null}
        {!phone &&
          (naming === "desktop" ? (
            <NameForm
              label="New side chat"
              disabled={!isConnected}
              onSave={async (name) => {
                if (await createSideChat(name)) {
                  setNaming(undefined);
                  sideChatCreatedRef.current();
                } else if (phoneRef.current) setNaming(undefined);
              }}
              onCancel={() => setNaming(undefined)}
            />
          ) : (
            <button
              className="side-row side-row--outlined"
              type="button"
              title="A chat of your own, under no bot"
              disabled={!isConnected}
              onClick={() => {
                if (!sideChatPending.current) onStartSideChat(() => setNaming("desktop"));
              }}
            >
              <PlusIcon />
              New side chat
            </button>
          ))}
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

      <nav
        className="conversation-list"
        aria-labelledby="conversations-heading"
        tabIndex={phone ? undefined : 0}
      >
        <div className="side-heading">
          <h2 id="conversations-heading">Bots</h2>
          {!phone ? (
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
          ) : null}
        </div>
        {topBots.length === 0 ? (
          <p className="conversation-list-empty">No bots yet.</p>
        ) : (
          renderBotTree(topBots)
        )}
        {listed.sideChats.length === 0 ? null : (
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
    </>
  );

  return (
    <aside
      ref={drawerRef}
      id="spaces-drawer"
      className="session-sidebar"
      aria-label="Bots and settings"
      tabIndex={-1}
      inert={newBotOpen || switcherOpen || (phone && settingsOpen && !drawerOpen)}
      onKeyDown={(event) => {
        if (
          event.key === "Escape" &&
          drawerOpen &&
          !event.nativeEvent.isComposing &&
          event.keyCode !== 229
        ) {
          event.stopPropagation();
          onCloseDrawer();
        }
      }}
    >
      {/* A phone's list scrolls away under the dock; a wide screen keeps its header and spaces in place. */}
      {phone ? <div className="drawer-scroll">{lists}</div> : lists}

      <div className="drawer-footer">
        {/* What holds MiPi, from the session's snapshot: shown whether or not the agent has usage (MIPI-82). */}
        <HoldAlerts holds={session.holds} place="sidebar" />
        {phone ? (
          <div className="drawer-dock">
            <button
              ref={settingsToggleRef}
              type="button"
              className="n-glass n-round"
              aria-label="Settings"
              aria-controls="settings-panel"
              onClick={onToggleSettings}
            >
              <SettingsIcon />
            </button>
            <button className="n-glass dock-search" type="button" onClick={onOpenSwitcher}>
              <SearchIcon /> Search
            </button>
            <button
              ref={(element) => {
                newTrigger.current = element;
                if (typeof newBotToggleRef === "function") newBotToggleRef(element);
                else if (newBotToggleRef !== null) newBotToggleRef.current = element;
              }}
              type="button"
              className="n-round dock-new"
              aria-label="New"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              disabled={!isConnected}
              onClick={() => setNewMenu(!menuOpen)}
            >
              <PlusIcon />
            </button>
            {menuOpen ? (
              <div
                ref={menuRef}
                className="dock-menu phone-menu"
                role="menu"
                aria-label="New"
                onKeyDown={(event) => {
                  if (
                    event.nativeEvent.isComposing ||
                    event.keyCode === 229 ||
                    (event.key !== "ArrowUp" && event.key !== "ArrowDown")
                  )
                    return;
                  event.preventDefault();
                  const buttons = [...event.currentTarget.querySelectorAll("button")];
                  const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
                  buttons[
                    (at + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length
                  ]?.focus({ preventScroll: true });
                }}
              >
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setNewMenu(false);
                    newTrigger.current?.focus({ preventScroll: true });
                    if (!sideChatPending.current) onStartSideChat(() => setNaming("phone"));
                  }}
                >
                  <span>
                    Side chat<small>A chat of your own, under no bot</small>
                  </span>
                  <SpaceIcon id="chat" />
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setNewMenu(false);
                    newTrigger.current?.focus({ preventScroll: true });
                    onToggleNewBot();
                  }}
                >
                  <span>
                    Bot<small>With a job and a memory of its own</small>
                  </span>
                  <PlusIcon />
                </button>
              </div>
            ) : null}
          </div>
        ) : (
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
        )}
        {phone ? null : connection}
      </div>
      {naming === "phone" ? (
        <SideChatAlert
          disabled={!isConnected}
          onCreate={createSideChat}
          onCreated={onSideChatCreated}
          onClose={() => {
            sideChatPending.current = false;
            setNaming(undefined);
          }}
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
