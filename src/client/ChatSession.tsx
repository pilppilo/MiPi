import {
  type MouseEvent,
  useEffect,
  useEffectEvent,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  BOT_AVATARS_CAPABILITY,
  type ConversationSummary,
  mainConversationId,
} from "../protocol.ts";
import { ActivityPanel } from "./ActivityPanel.tsx";
import { ApprovalCard } from "./ApprovalCard.tsx";
import { ChatHeader } from "./ChatHeader.tsx";
import { Composer } from "./Composer.tsx";
import { botColorProps, ChatHueContext, chatHue, mipiHue, usePageColors } from "./chat-colors.ts";
import { askMiPi } from "./diagnostics.ts";
import { DRAWER_CLOSED, drawerReducer } from "./drawer.ts";
import { BotMarksContext, CloseIcon, PHONE_LAYOUT, WIDE_LAYOUT } from "./marks.tsx";
import { escapeTarget, togglesSwitcher } from "./keys.ts";
import { modelOptions } from "./models-settings.ts";
import { conversationLabel } from "./names.ts";
import { NewBotForm, nextLook } from "./NewBotForm.tsx";
import { QuickSwitcher } from "./QuickSwitcher.tsx";
import { webPlatform } from "./platform/web.ts";
import {
  activityByBot,
  advanceLastRead,
  approvalsByBot,
  type LastRead,
  listedBots,
  loadLastRead,
  saveLastRead,
  showWaiting,
  unreadByBot,
  unreadIds,
  waitingCount,
} from "./session/bots-list.ts";
import { conversationProvider } from "./session/switcher.ts";
import { readVaultLock } from "./SettingsModelsSection.tsx";
import {
  openSettingsEntry,
  type PlugsLink,
  SettingsPanel,
  type SettingsHandle,
  settingsDepth,
} from "./SettingsPanel.tsx";
import { oauthNoticeOf } from "./SettingsPlugsSection.tsx";
import { settingsHistory } from "./settings-history.ts";
import { Sidebar } from "./Sidebar.tsx";
import {
  availableSpaces,
  conversationHref,
  shownSpace,
  type SpaceId,
  spaceFromSearch,
  spaceSearch,
  type WorkbenchView,
  workbenchViewFromSearch,
} from "./spaces.ts";
import { Transcript } from "./Transcript.tsx";
import { pan } from "./pan.ts";
import { usePhoneViewport } from "./phone-viewport.ts";
import { TOUCH_INPUT, useMedia } from "./useMedia.ts";
import { usePiSession } from "./usePiSession.ts";
import { Workbench } from "./Workbench.tsx";
import { workerApprovals, WorkerBox, workersOf } from "./WorkerStatusBar.tsx";
import { WorkbenchBrowser } from "./WorkbenchBrowser.tsx";
import { browserActivity, browserTakeoverRequests } from "./session/browser-activity.ts";

interface ChatSessionProps {
  readonly sessionId: string;
}

/** Which bots have something unread, remembered on this device (`Platform.storage`), the open one never. */
function useUnread(
  sessionId: string,
  conversations: readonly ConversationSummary[],
  activeConversationId: number | undefined,
): ReadonlySet<number> {
  const [lastRead, setLastRead] = useState<LastRead>(() =>
    loadLastRead(webPlatform.storage, sessionId),
  );
  const next = advanceLastRead(lastRead, conversations, activeConversationId);
  useEffect(() => {
    if (next === lastRead) return;
    setLastRead(next);
    saveLastRead(webPlatform.storage, sessionId, next);
  }, [next, lastRead, sessionId]);
  return unreadIds(next, conversations);
}

const SIDEBAR_KEY = "mipi:sidebar";

/**
 * Settings → Plugs as an OAuth sign-in's return names it (MIPI-139): `?settings=plugs&plug=<id>&oauth=ok|error`. Read
 * before anything rewrites the address.
 */
export const plugsLinkFromLocation = (search: string): PlugsLink | undefined => {
  const params = new URLSearchParams(search);
  if (params.get("settings") !== "plugs") return undefined;
  const plug = params.get("plug");
  const notice = oauthNoticeOf(params);
  return {
    ...(plug !== null && /^plg_[0-9a-f]{16}$/.test(plug) ? { plug } : {}),
    ...(notice === undefined ? {} : { notice }),
  };
};

/** The address without the sign-in return's parameters, so a reload doesn't show its notice again. */
export const withoutPlugsLink = (search: string): string => {
  const params = new URLSearchParams(search);
  for (const name of ["settings", "plug", "oauth", "reason"]) params.delete(name);
  const query = params.toString();
  return query.length === 0 ? "" : `?${query}`;
};

const conversationIdFromLocation = (): number | undefined => {
  const value = new URLSearchParams(window.location.search).get("conversation");
  if (value === null || !/^\d+$/.test(value)) return undefined;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
};

export function ChatSession({ sessionId }: ChatSessionProps) {
  const [initialConversationId] = useState(conversationIdFromLocation);
  const session = usePiSession(sessionId, initialConversationId);
  const phone = useMedia(PHONE_LAYOUT);
  usePhoneViewport(phone);
  const workspaceRef = useRef<HTMLDivElement>(null);
  const [showSystem, setShowSystem] = useState(false);
  const [typingHere, setTypingHere] = useState(false);
  const [activityOpen, setActivityOpen] = useState(false);
  const [newBotOpen, setNewBotOpen] = useState(false);
  const newBotPending = useRef(false);
  // Back from an OAuth sign-in (MIPI-139): Settings opens on the plug, once.
  const [plugsLink, setPlugsLink] = useState(() => plugsLinkFromLocation(window.location.search));
  const [computersLink, setComputersLink] = useState(() =>
    new URLSearchParams(window.location.search).get("settings") === "computers"
      ? { code: new URLSearchParams(window.location.hash.slice(1)).get("user_code") ?? "" }
      : undefined,
  );
  const [settingsOpen, setSettingsOpen] = useState(false);
  // The phone's sheet slides away after it closes (MIPI-130): it stays drawn, inert, for its 420 ms.
  const [settingsLeaving, setSettingsLeaving] = useState(false);
  const [settingsWasOpen, setSettingsWasOpen] = useState(settingsOpen);
  if (settingsWasOpen !== settingsOpen) {
    setSettingsWasOpen(settingsOpen);
    // The sign-in's return is shown once: Settings opened again later opens as usual.
    if (!settingsOpen) setPlugsLink(undefined);
    if (!settingsOpen) setComputersLink(undefined);
    setSettingsLeaving(
      !settingsOpen &&
        !window.matchMedia(WIDE_LAYOUT).matches &&
        !window.matchMedia("(prefers-reduced-motion: reduce)").matches,
    );
  }
  useEffect(() => {
    if (!settingsLeaving) return;
    const timer = window.setTimeout(() => setSettingsLeaving(false), 420);
    return () => window.clearTimeout(timer);
  }, [settingsLeaving]);
  // Back from an OAuth sign-in: its parameters leave the address, and Settings opens on Plugs.
  const openPlugsLink = useEffectEvent(() => {
    if (plugsLink === undefined && computersLink === undefined) return;
    window.history.replaceState(
      window.history.state,
      "",
      `${window.location.pathname}${withoutPlugsLink(window.location.search)}`,
    );
    settingsHistory.after(openSettingsEntry);
    setSettingsOpen(true);
  });
  useEffect(() => openPlugsLink(), []);
  // The quick switcher (MIPI-131), and what had focus before it opened, to give it back.
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const switcherReturnRef = useRef<HTMLElement | null>(null);
  // The sidebar on a wide screen, remembered on this device.
  const [sidebar, setSidebar] = useState<"shown" | "hidden">(() =>
    webPlatform.storage.get(SIDEBAR_KEY) === "hidden" ? "hidden" : "shown",
  );
  // The space shown (COD-249): Chat, or one the agent's capabilities back. `?space=` links straight into one.
  const [chosenSpace, setChosenSpace] = useState<SpaceId>(() =>
    spaceFromSearch(window.location.search),
  );
  // What the Workbench shows (MIPI-118 PR 3c): the activity, or the Browser. `&view=browser` links straight to it.
  const [workbenchView, setWorkbenchView] = useState<WorkbenchView>(() =>
    workbenchViewFromSearch(window.location.search),
  );
  // The spaces drawer on narrow screens (COD-244); on wide ones it is the sidebar, always shown.
  const [drawer, dispatchDrawer] = useReducer(drawerReducer, DRAWER_CLOSED);
  const hasActivity = session.capabilities.has("activity");
  useEffect(() => {
    const workspace = workspaceRef.current;
    if (
      !phone ||
      workspace === null ||
      settingsOpen ||
      newBotOpen ||
      switcherOpen ||
      (hasActivity && activityOpen)
    )
      return;
    const reset = () => {
      workspace.classList.remove("is-dragging");
      workspace.style.removeProperty("--drawer");
    };
    const width = () => Math.min(workspace.clientWidth * 0.84, 340);
    return pan(workspace, {
      axis: "x",
      begin: (target, x) =>
        (drawer.open || x > 16) &&
        target.closest("textarea, input, pre, table, [data-own-drag], [data-choice-menu]") ===
          null &&
        !window.getSelection()?.toString(),
      accept: (distance) => {
        if (drawer.open ? distance >= 0 : distance <= 0) return false;
        // A message was lifted under this finger: the chat behind it stays still.
        if (document.getElementById("root")?.inert === true) return false;
        workspace.classList.add("is-dragging");
        return true;
      },
      move: (distance) => {
        workspace.style.setProperty(
          "--drawer",
          String(Math.max(0, Math.min(1, (drawer.open ? 1 : 0) + distance / Math.max(1, width())))),
        );
      },
      end: (distance, speed) => {
        const motion = drawer.open ? -distance : distance;
        const velocity = drawer.open ? -speed : speed;
        const moves = motion > width() * 0.35 || (motion > 20 && velocity > 0.5);
        // Point to the destination before restoring the transition, as for a sheet's subpage.
        if (moves) workspace.classList.toggle("session-workspace--drawer-open", !drawer.open);
        reset();
        if (moves) dispatchDrawer({ type: "toggle" });
      },
      cancel: reset,
    });
  }, [phone, drawer.open, settingsOpen, newBotOpen, switcherOpen, hasActivity, activityOpen]);
  const drawerToggleRef = useRef<HTMLButtonElement | null>(null);
  const drawerRef = useRef<HTMLElement | null>(null);
  const newBotToggleRef = useRef<HTMLButtonElement | null>(null);
  const settingsToggleRef = useRef<HTMLButtonElement | null>(null);
  const settingsCloseRef = useRef<HTMLButtonElement | null>(null);
  const settingsRef = useRef<SettingsHandle | null>(null);
  const activityToggleRef = useRef<HTMLButtonElement | null>(null);
  const activityCloseRef = useRef<HTMLButtonElement | null>(null);
  const conversationHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const promptRef = useRef<HTMLTextAreaElement | null>(null);
  const detailsRef = useRef<HTMLDetailsElement | null>(null);
  const activeConversationId = session.activeConversationId;
  const activeConversation = session.activeConversation;
  const activeSummary = session.conversations.find(({ id }) => id === activeConversationId);
  // Optional panels follow what the agent advertises (COD-246): one it doesn't is simply not there.
  const hasUsage = session.capabilities.has("usage");
  const hasApprovals = session.capabilities.has("approvals");
  const hasDiagnostics = session.capabilities.has("diagnostics");
  const hasModels = session.capabilities.has("models.configure");
  const hasVault = session.capabilities.has("vault");
  const hasPlugs = session.capabilities.has("plugs");
  const hasBrowser = session.capabilities.has("browser");
  const hasComputers = session.capabilities.has("computers");
  const activityGraph = hasActivity ? session.activity : undefined;
  const listed = listedBots(session.conversations);
  const spaces = availableSpaces(session.capabilities);
  const space = shownSpace(chosenSpace, spaces);
  const topBots = [listed.main, ...listed.bots].filter(
    (bot): bot is ConversationSummary => bot !== undefined,
  );
  const activity = activityByBot(session.conversations, activityGraph);
  const visibility = useSyncExternalStore(
    webPlatform.visibility.subscribe,
    webPlatform.visibility.current,
    () => "visible" as const,
  );
  const ownUnread = useUnread(
    sessionId,
    session.conversations,
    // Only the Chat space reads a bot's messages; looking at its Workbench leaves them unread. So does a hidden window
    // (minimised, another tab): what arrives meanwhile counts on the icon (MIPI-133) until the owner is back.
    space === "chat" && visibility === "visible" ? activeConversationId : undefined,
  );
  const unread = unreadByBot(session.conversations, ownUnread);
  const approvals = hasApprovals ? session.approvals : [];
  // Unknown until the session's list arrives: the icon keeps its last number rather than blinking to none.
  const waiting =
    session.conversations.length === 0
      ? undefined
      : waitingCount(session.conversations, ownUnread, approvals);
  useEffect(() => {
    if (waiting !== undefined) showWaiting(webPlatform, waiting);
  }, [waiting]);
  const needsApproval = approvalsByBot(session.conversations, approvals);
  const approvalsHere = approvals.filter(
    ({ conversationId }) => conversationId === activeConversationId,
  );
  const approvalsElsewhere = approvals.filter(
    ({ conversationId }) => conversationId !== activeConversationId,
  );
  const workers = workersOf(session.workers, activeConversationId);
  // What this chat shows to answer: its own, then what the bots working for it ask (MIPI-174).
  const chatApprovals = [
    ...approvalsHere,
    ...workerApprovals(approvals, workers, session.stopping),
  ];
  const ownPlan =
    activeConversationId === undefined ? undefined : session.plans.get(activeConversationId);
  const activityCount = Object.keys(activityGraph?.tasks ?? {}).length;
  // The Workbench's Browser can open from Chat (MIPI-118 PR 3c) where the agent has both.
  const canOpenBrowser = hasBrowser && spaces.some(({ id }) => id === "workbench");
  // The current run uses the browser: Chat says so, and the line opens the Workbench's Browser.
  const usingBrowser =
    canOpenBrowser && activeConversation?.live != null
      ? browserActivity(activeConversation.tools)
      : undefined;
  const isConnected = session.status === "connected";
  const paused = session.holds?.held === "paused";
  // An archived conversation opens read-only (COD-201): the agent refuses its messages too.
  const readOnly = activeSummary?.archivedAt !== undefined;

  const openLinkedConversation = useEffectEvent(() => {
    // Settings' entries being taken off as it closes: where it lands is handled by what closed it.
    if (settingsHistory.unwinding) return;
    // Back or forward between Settings' own pages: Settings takes them (MIPI-130).
    if (settingsOpen && settingsDepth(window.history.state) !== undefined) return;
    const conversationId =
      conversationIdFromLocation() ?? mainConversationId(session.conversations);
    if (
      conversationId !== undefined &&
      conversationId !== activeConversationId &&
      session.conversations.some(({ id }) => id === conversationId)
    ) {
      session.openConversation(conversationId);
    }
    // Back or forward lands on a conversation, in the space its link names: Settings would hide it.
    setChosenSpace(spaceFromSearch(window.location.search));
    setWorkbenchView(workbenchViewFromSearch(window.location.search));
    setSettingsOpen(false);
  });

  // Moved off a conversation archived under this tab (COD-233): its link goes too, so a reload doesn't reopen it.
  const shownConversationRef = useRef<number | undefined>(undefined);
  useEffect(() => {
    const shown = shownConversationRef.current;
    shownConversationRef.current = activeConversationId;
    const linked = conversationIdFromLocation();
    if (shown === undefined || linked !== shown || activeConversationId === undefined) return;
    if (activeConversationId === shown) return;
    const left = session.conversations.find(({ id }) => id === shown);
    if (
      left?.archivedAt !== undefined &&
      activeConversationId === mainConversationId(session.conversations)
    ) {
      window.history.replaceState(
        null,
        "",
        conversationHref(activeConversationId, space, workbenchView),
      );
    }
  }, [activeConversationId]);

  useEffect(() => {
    const handlePopState = (): void => openLinkedConversation();
    window.addEventListener("popstate", handlePopState);
    return () => window.removeEventListener("popstate", handlePopState);
  }, []);

  // Focus moves while the drawer, Settings or a page is still sliding in or out. Everywhere in this file it keeps the
  // scroll where it is: a browser brings a focused element into view, and scrolling the shell sideways to do that shows
  // the chat in its final place at once, instead of sliding there.
  // The drawer's focus: into it as it opens, back to its toggle as it closes.
  useEffect(() => {
    if (drawer.focus === "drawer") {
      requestAnimationFrame(() => drawerRef.current?.focus({ preventScroll: true }));
    } else if (drawer.focus === "toggle") {
      requestAnimationFrame(() => drawerToggleRef.current?.focus({ preventScroll: true }));
    }
  }, [drawer]);

  // Grown wide while open: the drawer is the sidebar now, and nothing is left inert.
  useEffect(() => {
    const wide = window.matchMedia(WIDE_LAYOUT);
    const onChange = (): void => {
      if (wide.matches) dispatchDrawer({ type: "wide" });
    };
    wide.addEventListener("change", onChange);
    return () => wide.removeEventListener("change", onChange);
  }, []);

  const followConversationLink = (
    event: MouseEvent<HTMLAnchorElement>,
    conversationId: number,
  ): void => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      return;
    }
    event.preventDefault();
    const href = event.currentTarget.href;
    // Settings covers the conversation: picking one from the sidebar shows it, once its changes are settled.
    leaveSettings(() => showLinkedConversation(href, conversationId));
  };

  const showLinkedConversation = (href: string, conversationId: number): void => {
    const fromDrawer = drawer.open;
    pickedFromDrawer();
    // Settings' entries come off first: the conversation's link goes where Settings was opened, not above it.
    exitSettings(() => {
      if (conversationId !== session.activeConversationId) {
        window.history.pushState(null, "", href);
        session.openConversation(conversationId);
      }
    });
    // With a real keyboard, the next thing typed is a message. A screen keyboard would cover the chat.
    if (!fromDrawer && !window.matchMedia(TOUCH_INPUT).matches) {
      requestAnimationFrame(() => promptRef.current?.focus({ preventScroll: true }));
    }
  };

  const changeSidebar = (next: "shown" | "hidden"): void => {
    setSidebar(next);
    webPlatform.storage.set(SIDEBAR_KEY, next);
    if (next === "hidden")
      requestAnimationFrame(() => drawerToggleRef.current?.focus({ preventScroll: true }));
  };

  /** The header's menu button: the drawer on a narrow screen, the hidden sidebar on a wide one. */
  const toggleSidebar = (): void => {
    if (window.matchMedia(WIDE_LAYOUT).matches) changeSidebar("shown");
    else dispatchDrawer({ type: "toggle" });
  };

  const hideSidebar = (): void => {
    if (window.matchMedia(WIDE_LAYOUT).matches) changeSidebar("hidden");
    else dispatchDrawer({ type: "close" });
  };

  const compactActivityLayout = (): boolean => window.matchMedia("(width < 75rem)").matches;

  const toggleActivity = (): void => {
    const opening = !activityOpen;
    setActivityOpen(opening);
    if (opening && compactActivityLayout()) {
      requestAnimationFrame(() => activityCloseRef.current?.focus({ preventScroll: true }));
    }
  };

  const closeActivity = (): void => {
    setActivityOpen(false);
    // On a phone its button is in the bot panel, closed by now.
    requestAnimationFrame(() =>
      (window.matchMedia(WIDE_LAYOUT).matches
        ? activityToggleRef
        : conversationHeadingRef
      ).current?.focus({ preventScroll: true }),
    );
  };

  /** Runs `then` now, or once an open Settings page's unsaved changes are discarded. */
  const leaveSettings = (then: () => void): void => {
    if (settingsOpen && settingsRef.current !== null) settingsRef.current.guard(then);
    else then();
  };

  /**
   * For what opens over Settings and leaves it open (New bot, New side chat): runs `then` now, or once the open page's
   * changes are discarded, and then Settings closes. A discarded page left open would still show its edits, no longer
   * guarded: a Cancel and more typing, and they'd be dropped without asking (MIPI-130 review).
   */
  const settleSettings = (then: () => void): void => {
    if (!settingsOpen || settingsRef.current === null) {
      then();
      return;
    }
    settingsRef.current.guard((discarded) => {
      if (discarded) exitSettings();
      then();
    });
  };

  const toggleSettings = (): void => {
    if (settingsOpen) {
      if (settingsRef.current === null) closeSettings();
      else settingsRef.current.guard(closeSettings);
      return;
    }
    // Its first history entry: Back from its root closes it, as on a phone's own Settings. Reopened while its last
    // entries are still coming off, it waits for them.
    settingsHistory.after(openSettingsEntry);
    setSettingsOpen(true);
    dispatchDrawer({ type: "settings" });
    requestAnimationFrame(() => settingsCloseRef.current?.focus({ preventScroll: true }));
  };

  /** What is off for a bot leads here (MIPI-228): Settings opens on Computers, where the bot's switch is. */
  const openComputersSettings = (): void => {
    if (detailsRef.current !== null) detailsRef.current.open = false;
    if (settingsOpen) return;
    setComputersLink({ code: "" });
    toggleSettings();
  };

  /**
   * Closes Settings and takes its history entries off, its pages' and its own (MIPI-130 review); `then` runs on the
   * entry Settings was opened over, so a link it pushes or replaces is the conversation's, not a Settings page's.
   */
  const exitSettings = (then: () => void = () => undefined): void => {
    const open = settingsOpen;
    setSettingsOpen(false);
    settingsHistory.back(() => {
      const depth = open ? settingsDepth(window.history.state) : undefined;
      return depth === undefined ? 0 : depth + 1;
    }, then);
  };

  const closeSettings = (): void => {
    exitSettings();
    // Settings was opened from the drawer: on a narrow screen its toggle is hidden with it, so the drawer's goes.
    requestAnimationFrame(() =>
      (window.matchMedia(WIDE_LAYOUT).matches ? settingsToggleRef : drawerToggleRef).current?.focus(
        { preventScroll: true },
      ),
    );
  };

  /** Shows a space, from the drawer, the sidebar or the tabs; the page's link says which, so a reload keeps it. */
  const pickSpace = (id: SpaceId): void => leaveSettings(() => showSpace(id));

  /** Puts the space (and the Workbench's view) in the page's link, keeping the conversation. */
  const linkSpace = (id: SpaceId, view: WorkbenchView): void => {
    const search = spaceSearch(window.location.search, id, view);
    window.history.replaceState(null, "", search === "" ? window.location.pathname : search);
  };

  const showSpace = (id: SpaceId, view: WorkbenchView = workbenchView): void => {
    setChosenSpace(id);
    if (id === "workbench") setWorkbenchView(view);
    pickedFromDrawer();
    // The link is the conversation's entry, once Settings' entries are off it.
    exitSettings(() => linkSpace(id, view));
  };

  /** Switches the Workbench between its activity and the Browser; the link says which, so a reload keeps it. */
  const showWorkbenchView = (view: WorkbenchView): void => {
    setWorkbenchView(view);
    linkSpace("workbench", view);
  };

  /** Chat's "Using the browser" line and a "needs you" card: straight to the Workbench's Browser, in one link. */
  const openBrowser = (): void => leaveSettings(() => showSpace("workbench", "browser"));

  /**
   * The strip's Open (MIPI-157 PR 4), and the name over a bot's message (MIPI-253): that bot's chat, as its own entry in
   * the history, so Back returns here.
   */
  const openWorker = (conversationId: number): void => {
    if (conversationId === session.activeConversationId) return;
    window.history.pushState(null, "", conversationHref(conversationId, "chat", workbenchView));
    session.openConversation(conversationId);
    requestAnimationFrame(() => conversationHeadingRef.current?.focus({ preventScroll: true }));
  };

  /** Stops what a bot does for the open chat, in the box and in the Workbench alike. */
  const onStopWorker =
    isConnected && !readOnly && activeConversationId !== undefined
      ? (id: number) => void session.stopWorker(activeConversationId, id)
      : undefined;

  /** Workbench's Other bots, and those working for this one: the bot opens, still in Workbench. */
  const openInWorkbench = (conversationId: number): void => {
    if (conversationId === session.activeConversationId) return;
    window.history.pushState(
      null,
      "",
      conversationHref(conversationId, "workbench", workbenchView),
    );
    session.openConversation(conversationId);
  };

  /** New bot cancelled: the sheet goes, and focus returns to the button that opened it. */
  const closeNewBot = (): void => {
    if (newBotPending.current) return;
    setNewBotOpen(false);
    requestAnimationFrame(() => newBotToggleRef.current?.focus({ preventScroll: true }));
  };

  /** A bot picked in the drawer: it closes, and the conversation takes focus. */
  const pickedFromDrawer = (): void => {
    if (!drawer.open) return;
    dispatchDrawer({ type: "picked" });
    requestAnimationFrame(() => conversationHeadingRef.current?.focus({ preventScroll: true }));
  };

  const openFromSettings = (conversationId: number): void => {
    exitSettings(() => {
      if (conversationId !== session.activeConversationId) {
        window.history.pushState(null, "", conversationHref(conversationId, space, workbenchView));
        session.openConversation(conversationId);
      }
    });
    requestAnimationFrame(() => conversationHeadingRef.current?.focus({ preventScroll: true }));
  };

  /** Ask MiPi (COD-236): MiPi opens with the diagnostics in its composer. Nothing is sent until the owner sends it. */
  const askMiPiFromSettings = (prompt: string): void => {
    // No MiPi to ask yet: Settings stays as it is.
    if (mainConversationId(session.conversations) === undefined) return;
    exitSettings(() => askMiPiNow(prompt));
  };

  const askMiPiNow = (prompt: string): void => {
    askMiPi(prompt, {
      conversations: session.conversations,
      open: (conversationId) => {
        // The prepared draft is for reading and sending: Chat, whichever space was open.
        setChosenSpace("chat");
        if (conversationId !== session.activeConversationId) {
          window.history.pushState(null, "", conversationHref(conversationId, "chat"));
          session.openConversation(conversationId);
        } else {
          window.history.replaceState(null, "", conversationHref(conversationId, "chat"));
        }
      },
      // Beside anything typed to MiPi already; no typing presence, since the owner didn't type it.
      addDraft: session.addToDraft,
      // Closed already, with its history entries (`askMiPiFromSettings`).
      closeSettings: () => undefined,
      // After the render that shows the conversation (and enables the composer).
      focusComposer: () =>
        requestAnimationFrame(() => promptRef.current?.focus({ preventScroll: true })),
    });
  };

  /** Opens the quick switcher; from the drawer, the drawer closes and its toggle takes focus back afterwards. */
  const openSwitcher = (): void => {
    if (drawer.open) {
      dispatchDrawer({ type: "picked" });
      switcherReturnRef.current = drawerToggleRef.current;
    } else {
      const focused = document.activeElement;
      switcherReturnRef.current = focused instanceof HTMLElement ? focused : null;
    }
    setSwitcherOpen(true);
  };

  // A notification clicked while MiPi is open (MIPI-134): the service worker focuses this tab and names the chat.
  const pendingNotification = useRef<number | undefined>(undefined);
  const openFromNotificationRef = useRef<(conversationId: number) => void>(() => undefined);
  openFromNotificationRef.current = (conversationId) => {
    // A suspended tab can receive the click before its refreshed conversation list.
    if (!session.conversations.some(({ id }) => id === conversationId)) {
      pendingNotification.current = conversationId;
      return;
    }
    pendingNotification.current = undefined;
    leaveSettings(() =>
      exitSettings(() => {
        setSwitcherOpen(false);
        switcherReturnRef.current = null;
        setChosenSpace("chat");
        if (conversationId !== session.activeConversationId) {
          window.history.pushState(null, "", conversationHref(conversationId, "chat"));
          session.openConversation(conversationId);
        } else if (space !== "chat") {
          window.history.replaceState(null, "", conversationHref(conversationId, "chat"));
        }
      }),
    );
  };
  useEffect(() => {
    const id = pendingNotification.current;
    if (id !== undefined) openFromNotificationRef.current(id);
  }, [session.conversations]);
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    const onMessage = (event: MessageEvent): void => {
      const data: unknown = event.data;
      if (data === null || typeof data !== "object") return;
      const { type, conversationId } = data as { type?: unknown; conversationId?: unknown };
      if (type !== "mipi.open" || typeof conversationId !== "number") return;
      if (!Number.isSafeInteger(conversationId) || conversationId <= 0) return;
      openFromNotificationRef.current(conversationId);
    };
    navigator.serviceWorker.addEventListener("message", onMessage);
    return () => navigator.serviceWorker.removeEventListener("message", onMessage);
  }, []);

  /** Closed without a pick: focus goes back to where it was. */
  const closeSwitcher = (): void => {
    setSwitcherOpen(false);
    const back = switcherReturnRef.current;
    switcherReturnRef.current = null;
    requestAnimationFrame(() => {
      if (back?.isConnected === true) back.focus({ preventScroll: true });
    });
  };

  /**
   * A message a search found (MIPI-132): its conversation opens over Settings, as a picked chat does, at that message,
   * in Chat whichever space was shown: only the transcript can show a message (as `askMiPiNow`). The transcript scrolls
   * to it once it's loaded (`session.jump`), so focus goes to the conversation's heading.
   */
  const pickMessageFromSwitcher = (conversationId: number, entryId: number): void => {
    setSwitcherOpen(false);
    switcherReturnRef.current = null;
    leaveSettings(() => {
      exitSettings(() => {
        setChosenSpace("chat");
        if (conversationId !== session.activeConversationId) {
          window.history.pushState(null, "", conversationHref(conversationId, "chat"));
        } else if (space !== "chat") {
          window.history.replaceState(null, "", conversationHref(conversationId, "chat"));
        }
        void session.openEntry(conversationId, entryId);
      });
      requestAnimationFrame(() => conversationHeadingRef.current?.focus({ preventScroll: true }));
    });
  };

  /** A bot or chat picked: it opens in the space shown, over Settings, and the next thing typed is a message. */
  const pickFromSwitcher = (conversationId: number): void => {
    setSwitcherOpen(false);
    switcherReturnRef.current = null;
    // Over Settings: a page with changes asks first, and Settings' history entries come off before the
    // conversation's link goes on (MIPI-130).
    leaveSettings(() => {
      exitSettings(() => {
        if (conversationId !== session.activeConversationId) {
          window.history.pushState(
            null,
            "",
            conversationHref(conversationId, space, workbenchView),
          );
          session.openConversation(conversationId);
        }
      });
      // After the render that shows it. A screen keyboard would cover the chat, and an archived chat's composer is
      // off.
      requestAnimationFrame(() => {
        const prompt = promptRef.current;
        if (!window.matchMedia(TOUCH_INPUT).matches && prompt !== null && !prompt.disabled) {
          prompt.focus({ preventScroll: true });
        } else {
          conversationHeadingRef.current?.focus({ preventScroll: true });
        }
      });
    });
  };

  /** Ctrl/Cmd+K from anywhere: beats the browser's own (its search box), and waits while New bot is open. */
  const onShortcut = useEffectEvent((event: globalThis.KeyboardEvent) => {
    if (!togglesSwitcher(event)) return;
    event.preventDefault();
    if (newBotOpen || (phone && settingsOpen)) return;
    if (switcherOpen) closeSwitcher();
    else openSwitcher();
  });

  const onEscape = useEffectEvent((event: globalThis.KeyboardEvent) => {
    const target = event.target;
    // In Settings a field gives Esc back: it goes back a page, and a page with changes asks first (MIPI-130).
    const otherField =
      target !== promptRef.current &&
      target instanceof Element &&
      target.matches("input, textarea") &&
      target.closest("#settings-panel") === null;
    const details = detailsRef.current?.open === true;
    const compact = compactActivityLayout();
    type Layer = "switcher" | "new-bot" | "drawer" | "settings" | "activity" | "details";
    const layers = (
      [
        switcherOpen ? "switcher" : undefined,
        newBotOpen ? "new-bot" : undefined,
        drawer.open ? "drawer" : undefined,
        settingsOpen ? "settings" : undefined,
        activityOpen && hasActivity && compact ? "activity" : undefined,
        details ? "details" : undefined,
        activityOpen && hasActivity && !compact ? "activity" : undefined,
      ] satisfies (Layer | undefined)[]
    ).filter((layer) => layer !== undefined);
    const closing = escapeTarget(event, otherField, layers);
    switch (closing) {
      case undefined:
        return;
      case "switcher":
        closeSwitcher();
        return;
      case "new-bot":
        closeNewBot();
        return;
      case "drawer":
        dispatchDrawer({ type: "close" });
        return;
      case "settings":
        // Back one page; from Settings' root, it closes (MIPI-130).
        if (settingsRef.current === null) closeSettings();
        else settingsRef.current.back();
        return;
      case "activity":
        closeActivity();
        return;
      case "details":
        if (detailsRef.current !== null) detailsRef.current.open = false;
        conversationHeadingRef.current?.focus({ preventScroll: true });
        return;
      case "stop":
        if (
          activeConversation?.live?.active === true &&
          !readOnly &&
          isConnected &&
          session.capabilities.has("run.control")
        ) {
          void session.stopRun(activeConversation.id);
        }
        return;
      default: {
        const _: never = closing;
        return _;
      }
    }
  });
  useEffect(() => {
    const listen = (event: globalThis.KeyboardEvent): void => {
      onShortcut(event);
      onEscape(event);
    };
    window.addEventListener("keydown", listen);
    return () => window.removeEventListener("keydown", listen);
  }, []);

  const workspaceClass = [
    "session-workspace",
    hasActivity && activityOpen ? "session-workspace--activity-open" : "",
    settingsOpen ? "session-workspace--settings-open" : "",
    drawer.open ? "session-workspace--drawer-open" : "",
    sidebar === "hidden" ? "session-workspace--sidebar-hidden" : "",
  ]
    .filter(Boolean)
    .join(" ");

  // The open chat takes its bot's color (MIPI-226). The page, and so the menu, Settings and the Workbench, has MiPi's.
  usePageColors(mipiHue(session.conversations, session.marks));
  const hueHere =
    space === "chat"
      ? chatHue(session.conversations, session.marks, activeConversationId)
      : undefined;

  const view = (
    <div ref={workspaceRef} className={workspaceClass}>
      <Sidebar
        session={session}
        space={space}
        workbenchView={workbenchView}
        spaces={spaces}
        listed={listed}
        topBots={topBots}
        activity={activity}
        unread={unread}
        needsApproval={needsApproval}
        approvalsElsewhere={approvalsElsewhere}
        drawerOpen={drawer.open}
        newBotOpen={newBotOpen}
        switcherOpen={switcherOpen}
        settingsOpen={settingsOpen}
        drawerRef={drawerRef}
        newBotToggleRef={newBotToggleRef}
        settingsToggleRef={settingsToggleRef}
        onCloseDrawer={() => dispatchDrawer({ type: "close" })}
        onHide={hideSidebar}
        onStartSideChat={settleSettings}
        onSideChatCreated={() => {
          // Asked before naming it already; asked again if a Settings page took changes meanwhile (MIPI-130 review).
          leaveSettings(() => exitSettings());
          pickedFromDrawer();
        }}
        onPickSpace={pickSpace}
        onFollowLink={followConversationLink}
        onToggleNewBot={() => {
          // Opening New bot over a Settings page with changes asks first: creating the bot closes Settings.
          if (newBotOpen) closeNewBot();
          else settleSettings(() => setNewBotOpen(true));
        }}
        onToggleSettings={toggleSettings}
        onOpenSwitcher={openSwitcher}
      />

      <div className="session-main">
        <ChatHueContext value={hueHere}>
          {/* Behind the open drawer, only the scrim takes a tap: the conversation is inert. */}
          <main
            className="conversation-view"
            {...botColorProps(hueHere)}
            inert={drawer.open || newBotOpen || switcherOpen || (phone && settingsOpen)}
          >
            <ChatHeader
              session={session}
              activeSummary={activeSummary}
              activity={activity}
              approvalHere={
                activeConversationId !== undefined && needsApproval.has(activeConversationId)
              }
              // An archived chat can't be typed in, though its message box may still have the focus and a draft.
              typing={
                !readOnly &&
                typingHere &&
                activeConversationId !== undefined &&
                (session.drafts.get(activeConversationId) ?? "").trim().length > 0
              }
              approvalElsewhere={approvalsElsewhere.length > 0}
              drawerOpen={drawer.open}
              space={space}
              spaces={spaces}
              showSystem={showSystem}
              hasActivity={hasActivity}
              activityOpen={activityOpen}
              activityCount={activityCount}
              drawerToggleRef={drawerToggleRef}
              headingRef={conversationHeadingRef}
              activityToggleRef={activityToggleRef}
              onToggleDrawer={toggleSidebar}
              onShowSystem={setShowSystem}
              onToggleActivity={toggleActivity}
              onPickSpace={pickSpace}
              onOpenComputers={openComputersSettings}
              detailsRef={detailsRef}
            />

            {space === "workbench" && activeSummary !== undefined ? (
              <div className="workbench-scroll" tabIndex={0}>
                <Workbench
                  bot={activeSummary}
                  label={conversationLabel}
                  bots={topBots}
                  conversations={session.conversations}
                  graph={activityGraph}
                  tools={activeConversation?.tools ?? []}
                  activity={activity}
                  unread={unread}
                  approvals={approvals}
                  needsApproval={needsApproval}
                  paused={paused}
                  canDecideApproval={isConnected && !readOnly}
                  onDecideApproval={session.decideApproval}
                  onOpenBot={openInWorkbench}
                  // Stop on a running card (MIPI-130): only with `run.control`, and never on a read-only chat.
                  {...(session.capabilities.has("run.control") && isConnected && !readOnly
                    ? { onStop: (conversationId: number) => void session.stopRun(conversationId) }
                    : {})}
                  stopping={session.stopping}
                  plan={ownPlan}
                  working={activeConversation?.live?.active === true}
                  workers={workers}
                  options={session.options}
                  onStopWorker={onStopWorker}
                  {...(hasBrowser
                    ? {
                        browser: {
                          view: workbenchView,
                          onView: showWorkbenchView,
                          panel: (
                            <WorkbenchBrowser
                              requests={browserTakeoverRequests(approvals, session.conversations)}
                              // The owner's one browser, not this conversation's: an archived chat open beside it
                              // doesn't lock it (a card of an archived chat is refused by the agent).
                              disabled={!isConnected}
                              settingsOpen={settingsOpen}
                              {...(settingsOpen ? {} : { onOpenSettings: toggleSettings })}
                            />
                          ),
                        },
                      }
                    : {})}
                />
              </div>
            ) : (
              <Transcript
                session={session}
                showSystem={showSystem}
                readOnly={readOnly}
                onOpenConversation={openWorker}
              />
            )}

            {space === "chat" && usingBrowser !== undefined ? (
              <button type="button" className="browser-line" onClick={openBrowser}>
                <span className="ui-dot ui-dot--live" aria-hidden="true" />
                <span className="browser-line-text">
                  Using the browser
                  {usingBrowser.site === undefined ? "" : ` · ${usingBrowser.site}`}
                </span>
                <span className="browser-line-open">Open</span>
              </button>
            ) : null}

            {space === "chat" ? (
              <WorkerBox
                // It opens closed in every chat.
                key={activeConversationId}
                workers={workers}
                own={
                  ownPlan === undefined
                    ? undefined
                    : {
                        plan: ownPlan,
                        working: activeConversation?.live?.active === true,
                        approval: approvalsHere.length > 0,
                      }
                }
                label={(id) => {
                  const bot = session.conversations.find((summary) => summary.id === id);
                  return bot === undefined ? "Bot" : conversationLabel(bot);
                }}
                stopping={session.stopping}
                options={session.options}
                onOpen={openWorker}
                onStop={onStopWorker}
              />
            ) : null}

            {space === "chat" && chatApprovals.length > 0 ? (
              <ol
                className="approval-cards approval-cards--chat"
                aria-label="Waiting for your approval"
                tabIndex={0}
              >
                {chatApprovals.map((approval) => (
                  <li key={approval.id}>
                    <ApprovalCard
                      approval={approval}
                      disabled={!isConnected || readOnly}
                      botLabel={(botId) => {
                        const bot = session.conversations.find(({ id }) => id === botId);
                        return bot === undefined ? undefined : conversationLabel(bot);
                      }}
                      onDecide={(decision, note, choice) =>
                        session.decideApproval(approval.id, decision, note, choice)
                      }
                      {...(canOpenBrowser ? { onOpenBrowser: openBrowser } : {})}
                    />
                  </li>
                ))}
              </ol>
            ) : null}

            <Composer
              session={session}
              readOnly={readOnly}
              name={activeSummary === undefined ? undefined : conversationLabel(activeSummary)}
              promptRef={promptRef}
              typingHere={typingHere}
              onTypingHere={setTypingHere}
            />
          </main>
        </ChatHueContext>

        {/* Over the main screen while the drawer is open: a tap anywhere on it closes the drawer. */}
        <button
          className="drawer-scrim"
          type="button"
          tabIndex={-1}
          aria-hidden="true"
          onClick={() => dispatchDrawer({ type: "close" })}
        />
      </div>

      {/* One place for what went wrong, over whichever screen is open (MIPI-129). */}
      {session.error === undefined ? null : (
        <div className="session-error" role="alert">
          <p>{session.error}</p>
          <button
            className="icon-button"
            type="button"
            aria-label="Dismiss"
            onClick={() => session.clearError()}
          >
            <CloseIcon />
          </button>
        </div>
      )}

      {/* New bot (COD-244): a sheet over everything; nothing behind it takes input meanwhile. */}
      {newBotOpen ? (
        <div className={phone ? "phone-new-bot-host" : "sheet-layer"}>
          {!phone ? (
            <button
              className="sheet-backdrop"
              type="button"
              tabIndex={-1}
              aria-hidden="true"
              onClick={closeNewBot}
            />
          ) : null}
          <NewBotForm
            profiles={(session.options?.profiles ?? [{ id: "default", name: "" }]).map(
              ({ id }) => id,
            )}
            options={session.options}
            // An agent that can't keep a look with a new bot offers none (MIPI-225).
            firstLook={
              session.capabilities.has(BOT_AVATARS_CAPABILITY)
                ? nextLook(session.conversations)
                : undefined
            }
            disabled={!isConnected}
            onCreate={async (bot, onRefusal) => {
              newBotPending.current = true;
              try {
                return await session.createBot(bot, onRefusal);
              } finally {
                newBotPending.current = false;
              }
            }}
            onCreated={() => {
              setNewBotOpen(false);
              leaveSettings(() => exitSettings());
              pickedFromDrawer();
            }}
            onCancel={closeNewBot}
          />
        </div>
      ) : null}

      {/* The quick switcher (MIPI-131): over everything, and nothing behind it takes input meanwhile. */}
      {switcherOpen ? (
        <QuickSwitcher
          providers={[conversationProvider(session.conversations, conversationLabel)]}
          activity={activity}
          unread={unread}
          needsApproval={needsApproval}
          paused={paused}
          onPick={pickFromSwitcher}
          onClose={closeSwitcher}
          {...(session.capabilities.has("history.search")
            ? {
                messages: {
                  conversations: session.conversations,
                  label: conversationLabel,
                  search: session.searchHistory,
                  onPick: pickMessageFromSwitcher,
                },
              }
            : {})}
        />
      ) : null}

      {/* Layout-free (`display: contents`), so the panels keep their grid places; inert behind New bot. */}
      <div className="session-panels" inert={newBotOpen || switcherOpen}>
        {hasActivity ? (
          <ActivityPanel
            graph={activityGraph}
            activeConversationId={activeConversationId}
            onClose={closeActivity}
            closeButtonRef={activityCloseRef}
            onOpenConversation={(conversationId) => {
              // Beside Settings on a wide screen: the conversation shows once Settings is settled and its history
              // entries are off, so its link goes where Settings was opened (MIPI-130 review).
              leaveSettings(() =>
                exitSettings(() => {
                  if (conversationId !== session.activeConversationId) {
                    window.history.pushState(
                      null,
                      "",
                      conversationHref(conversationId, space, workbenchView),
                    );
                    session.openConversation(conversationId);
                  }
                }),
              );
              if (compactActivityLayout()) {
                setActivityOpen(false);
                requestAnimationFrame(() =>
                  conversationHeadingRef.current?.focus({ preventScroll: true }),
                );
              }
            }}
          />
        ) : null}

        {settingsOpen || settingsLeaving ? (
          <SettingsPanel
            conversations={session.conversations}
            label={conversationLabel}
            disabled={!isConnected}
            status={session.status}
            leaving={!settingsOpen}
            handleRef={settingsRef}
            onOpen={openFromSettings}
            onRestore={(conversationId) => session.restoreBot(conversationId)}
            onClose={closeSettings}
            closeButtonRef={settingsCloseRef}
            diagnostics={
              hasDiagnostics
                ? {
                    diag: session.diag,
                    onSubscribe: session.subscribeDiag,
                    onUnsubscribe: session.unsubscribeDiag,
                    onAskMiPi: askMiPiFromSettings,
                  }
                : undefined
            }
            models={
              hasModels
                ? {
                    options: modelOptions(session.options),
                    actions: {
                      updateSettings: session.updateSettings,
                      saveProvider: session.saveProvider,
                      deleteProvider: session.deleteProvider,
                      saveModel: session.saveModel,
                      deleteModel: session.deleteModel,
                    },
                    ...(hasVault ? { readLock: readVaultLock } : {}),
                  }
                : undefined
            }
            vault={hasVault}
            plugs={hasPlugs}
            push={session.capabilities.has("web.push")}
            browser={hasBrowser}
            {...(hasComputers
              ? {
                  computers: {
                    toolGroups: session.capabilities.has("bot.toolGroups")
                      ? { configure: session.configureConversation }
                      : undefined,
                  },
                }
              : {})}
            {...(plugsLink === undefined ? {} : { initialSection: "plugs" as const, plugsLink })}
            {...(computersLink === undefined
              ? {}
              : { initialSection: "computers" as const, computersLink })}
            usage={
              hasUsage
                ? {
                    usage: session.usage,
                    loading: session.usageLoading,
                    error: session.usageError,
                    options: session.options,
                    onRefresh: session.refreshUsage,
                    onLeave: session.leaveUsage,
                    ...(session.capabilities.has("usage.configure")
                      ? { onSaveCaps: session.updateDailyCaps }
                      : {}),
                  }
                : undefined
            }
          />
        ) : null}
      </div>
    </div>
  );
  // Each bot's look in the web door (MIPI-39): every mark in the view draws it.
  return <BotMarksContext value={session.marks}>{view}</BotMarksContext>;
}
