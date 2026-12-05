import {
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type SubmitEvent,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
} from "react";
import {
  BOT_MARKS_CAPABILITY,
  MAX_BOT_NAME_CHARACTERS,
  MAX_BOT_PURPOSE_CHARACTERS,
  MAX_PROMPT_CHARACTERS,
  type ConversationSummary,
  mainConversationId,
  type CompactionPolicy,
  type Options,
  ROOT_CONVERSATION_ID,
  type UsageReadout,
} from "../protocol.ts";
import type { ConversationSnapshot } from "./session/session-state.ts";
import {
  activityByBot,
  advanceLastRead,
  approvalsByBot,
  archivePrompt,
  type BotActivity,
  conversationBranch,
  type LastRead,
  listedBots,
  loadLastRead,
  restoreHintFor,
  saveLastRead,
  unreadByBot,
  unreadIds,
} from "./session/bots-list.ts";
import { ApprovalCard } from "./ApprovalCard.tsx";
import { LookEditor } from "./LookEditor.tsx";
import { ActivityPanel } from "./ActivityPanel.tsx";
import { SettingsPanel } from "./SettingsPanel.tsx";
import {
  CompactionFields,
  EffortPicker,
  ModelPicker,
  readVaultLock,
  useResetOn,
} from "./SettingsModelsSection.tsx";
import {
  clampEffort,
  compactionForm,
  compactionPolicy,
  findModel,
  modelKey,
  modelOptions,
  parseModelKey,
} from "./models-settings.ts";
import type { ConversationChange, MutationResult } from "./session/session-client.ts";
import { askMiPi } from "./diagnostics.ts";
import { DRAWER_CLOSED, drawerReducer } from "./drawer.ts";
import {
  availableSpaces,
  conversationHref,
  shownSpace,
  type SpaceId,
  spaceFromSearch,
} from "./spaces.ts";
import { VaultSpace } from "./VaultSpace.tsx";
import { Workbench } from "./Workbench.tsx";
import {
  modelName,
  profileName,
  profileSummary,
  thinkingName,
  toolName,
  toolSummary,
} from "./names.ts";
import {
  BotMark,
  BotMarksContext,
  MiPiLogo,
  botStatusLabel,
  ChevronIcon,
  CloseIcon,
  MenuIcon,
  SpaceIcon,
  SendIcon,
  SettingsIcon,
  WIDE_LAYOUT,
} from "./marks.tsx";
import { webPlatform } from "./platform/web.ts";
import { Markdown } from "./Markdown.tsx";
import { MessageStamp, MessageText, TranscriptList } from "./Transcript.tsx";
import { usePiSession } from "./usePiSession.ts";

interface ChatSessionProps {
  readonly sessionId: string;
}

const conversationLabel = ({ id, parent, owner, title, name }: ConversationSummary): string => {
  // A bot by its name, which the owner can change (MiPi's too): never a fixed string.
  if (name !== undefined) return name;
  if (owner !== undefined) return `Subagent (id: ${id}, owner: ${owner.conversationId})`;
  if (title !== undefined) return parent === undefined ? title : `${title} (fork)`;
  if (id === ROOT_CONVERSATION_ID) return "Main conversation";
  if (parent !== undefined) return `Fork (id: ${id}, from: ${parent.at})`;
  return "New conversation";
};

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

const statusLabel = {
  connecting: "Connecting",
  connected: "Connected",
  failed: "Connection failed",
} as const;

const TYPING_IDLE_MS = 1_500;

const dollars = (amount: number): string => `$${amount.toFixed(2)}`;

/**
 * Today's spend by MiPi's own estimate, against its cap, then each provider's busiest window (all of them on hover).
 * Marked when background work is held: paused, or over the spend cap.
 */
function UsageLine({ usage }: { readonly usage: UsageReadout }) {
  const spend =
    usage.cap === undefined
      ? `Today ~${dollars(usage.spent)}`
      : `Today ~${dollars(usage.spent)} of ${dollars(usage.cap)}`;
  const providers = usage.providers.map((provider) => {
    switch (provider.status) {
      case "unavailable":
        return `${provider.label}: unavailable`;
      case "ok": {
        const busiest = [...provider.windows].sort(
          (left, right) => right.percent - left.percent,
        )[0];
        return busiest === undefined
          ? provider.label
          : `${provider.label} ${Math.round(busiest.percent)}% ${busiest.name}`;
      }
      default: {
        const _: never = provider;
        throw new Error("Unknown provider usage");
      }
    }
  });
  const held =
    usage.held === "paused"
      ? "paused"
      : usage.held === "spend-cap"
        ? "over the cap"
        : usage.held === "provider-limit"
          ? "provider limit"
          : undefined;
  const details = usage.providers.flatMap((provider) => {
    switch (provider.status) {
      case "unavailable":
        return [`${provider.label}: ${provider.reason}`];
      case "ok":
        return provider.windows.map(
          (window) =>
            `${provider.label} ${window.name}: ${Math.round(window.percent)}%${window.limited ? " (limit reached)" : ""}, resets ${new Date(window.resetsAt).toLocaleString()}`,
        );
      default: {
        const _: never = provider;
        throw new Error("Unknown provider usage");
      }
    }
  });
  return (
    <p
      className={`usage-line${held === undefined ? "" : " usage-line--held"}`}
      title={[
        "MiPi's own estimate at list prices",
        `Scheduled runs: ${usage.runs.used} of ${usage.runs.cap} rounds`,
        ...details,
      ].join("\n")}
    >
      {[spend, ...providers, ...(held === undefined ? [] : [held])].join(" · ")}
    </p>
  );
}

const typingLabel = (usernames: readonly string[]): string => {
  if (usernames.length === 1) return `${usernames[0]} is typing…`;
  if (usernames.length === 2) return `${usernames[0]}, ${usernames[1]} are typing…`;
  return usernames.length > 2 ? "Many are typing…" : "";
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
  const [showSystem, setShowSystem] = useState(false);
  const [draft, setDraft] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [activityOpen, setActivityOpen] = useState(false);
  const [newBotOpen, setNewBotOpen] = useState(false);
  const [newCobotUnder, setNewCobotUnder] = useState<number>();
  const [renamingCobot, setRenamingCobot] = useState<number>();
  const [confirmingArchive, setConfirmingArchive] = useState<number>();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [lookFor, setLookFor] = useState<number>();
  const [collapsed, setCollapsed] = useState(() => new Set<number>());
  // The space shown (COD-249): Chat, or one the agent's capabilities back. `?space=` links straight into one.
  const [chosenSpace, setChosenSpace] = useState<SpaceId>(() =>
    spaceFromSearch(window.location.search),
  );
  // The spaces drawer on narrow screens (COD-244); on wide ones it is the sidebar, always shown.
  const [drawer, dispatchDrawer] = useReducer(drawerReducer, DRAWER_CLOSED);
  const drawerToggleRef = useRef<HTMLButtonElement | null>(null);
  const drawerRef = useRef<HTMLElement | null>(null);
  const newBotToggleRef = useRef<HTMLButtonElement | null>(null);
  const settingsToggleRef = useRef<HTMLButtonElement | null>(null);
  const settingsCloseRef = useRef<HTMLButtonElement | null>(null);
  const activityToggleRef = useRef<HTMLButtonElement | null>(null);
  const activityCloseRef = useRef<HTMLButtonElement | null>(null);
  const conversationHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const promptRef = useRef<HTMLTextAreaElement | null>(null);
  const transcriptRef = useRef<HTMLElement | null>(null);
  const pinToLatestRef = useRef(true);
  const renderedConversationRef = useRef<number | undefined>(undefined);
  const transcriptHeightRef = useRef(0);
  const autoScrollingRef = useRef(false);
  const autoScrollFrameRef = useRef<number | undefined>(undefined);
  const autoScrollStartRef = useRef(0);
  const autoScrollTargetRef = useRef(0);
  const autoScrollStartedAtRef = useRef(0);
  const typingTimeoutRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const typingConversationRef = useRef<number | undefined>(undefined);
  const activeConversationId = session.activeConversationId;
  const activeConversation = session.activeConversation;
  const activeSummary = session.conversations.find(({ id }) => id === activeConversationId);
  // Optional panels follow what the agent advertises (COD-246): one it doesn't is simply not there.
  const hasUsage = session.capabilities.has("usage");
  const hasApprovals = session.capabilities.has("approvals");
  const hasActivity = session.capabilities.has("activity");
  const hasDiagnostics = session.capabilities.has("diagnostics");
  const hasModels = session.capabilities.has("models.configure");
  const hasVault = session.capabilities.has("vault");
  const hasMarks = session.capabilities.has(BOT_MARKS_CAPABILITY);
  const activityGraph = hasActivity ? session.activity : undefined;
  const usage = hasUsage ? session.usage : undefined;
  const listed = listedBots(session.conversations);
  const spaces = availableSpaces(session.capabilities);
  const space = shownSpace(chosenSpace, spaces);
  const topBots = [listed.main, ...listed.bots].filter(
    (bot): bot is ConversationSummary => bot !== undefined,
  );
  const activeBranch =
    activeConversationId === undefined
      ? undefined
      : conversationBranch(
          new Map(session.conversations.map((summary) => [summary.id, summary])),
          activeConversationId,
        );
  const activity = activityByBot(session.conversations, activityGraph);
  const ownUnread = useUnread(
    sessionId,
    session.conversations,
    // Only the Chat space reads a bot's messages; looking at its Workbench leaves them unread.
    space === "chat" ? activeConversationId : undefined,
  );
  const unread = unreadByBot(session.conversations, ownUnread);
  const approvals = hasApprovals ? session.approvals : [];
  const needsApproval = approvalsByBot(session.conversations, approvals);
  const approvalsHere = approvals.filter(
    ({ conversationId }) => conversationId === activeConversationId,
  );
  const approvalsElsewhere = approvals.filter(
    ({ conversationId }) => conversationId !== activeConversationId,
  );
  const activityCount = Object.keys(activityGraph?.tasks ?? {}).length;
  const isConnected = session.status === "connected";
  // An archived conversation opens read-only (COD-201): the agent refuses its messages too.
  const readOnly = activeSummary?.archivedAt !== undefined;
  const restoreHint = restoreHintFor(activeSummary, session.conversations);
  const archiveQuestion = archivePrompt(activeSummary, session.conversations);
  // The bot panel's Look tab (MIPI-39): a live main bot or purpose bot, when the agent keeps looks. It remembers which
  // bot it was opened on, so another bot (or the panel closed) opens on Details again.
  const canLook =
    hasMarks && !readOnly && (activeSummary?.kind === "main" || activeSummary?.kind === "bot");
  const showLook = canLook && lookFor === activeSummary?.id;
  const canSubmit =
    isConnected &&
    activeConversationId !== undefined &&
    !readOnly &&
    !submitting &&
    draft.trim().length > 0;

  const stopTyping = (): void => {
    if (typingTimeoutRef.current !== undefined) clearTimeout(typingTimeoutRef.current);
    typingTimeoutRef.current = undefined;
    const conversationId = typingConversationRef.current;
    typingConversationRef.current = undefined;
    if (conversationId !== undefined) session.setTyping(conversationId, false);
  };

  const updateDraft = (content: string): void => {
    setDraft(content);
    if (!isConnected || activeConversationId === undefined || content.length === 0) {
      stopTyping();
      return;
    }
    if (typingConversationRef.current !== activeConversationId) {
      stopTyping();
      typingConversationRef.current = activeConversationId;
      session.setTyping(activeConversationId, true);
    }
    if (typingTimeoutRef.current !== undefined) clearTimeout(typingTimeoutRef.current);
    typingTimeoutRef.current = setTimeout(stopTyping, TYPING_IDLE_MS);
  };

  const stopAutoScroll = (): void => {
    if (autoScrollFrameRef.current !== undefined) cancelAnimationFrame(autoScrollFrameRef.current);
    autoScrollFrameRef.current = undefined;
    autoScrollingRef.current = false;
  };

  const followLatest = (transcript: HTMLElement): void => {
    const target = Math.max(0, transcript.scrollHeight - transcript.clientHeight);
    if (Math.abs(target - transcript.scrollTop) <= 1) {
      transcript.scrollTop = target;
      stopAutoScroll();
      return;
    }
    autoScrollStartRef.current = transcript.scrollTop;
    autoScrollTargetRef.current = target;
    autoScrollStartedAtRef.current = performance.now();
    if (autoScrollFrameRef.current !== undefined) return;
    autoScrollingRef.current = true;
    const step = (time: number): void => {
      const elapsed = time - autoScrollStartedAtRef.current;
      const progress = Math.min(elapsed / 180, 1);
      const eased = progress * progress * (3 - 2 * progress);
      const start = autoScrollStartRef.current;
      const target = autoScrollTargetRef.current;
      transcript.scrollTop = start + (target - start) * eased;
      if (progress >= 1 || Math.abs(target - transcript.scrollTop) <= 1) {
        transcript.scrollTop = target;
        autoScrollFrameRef.current = undefined;
        autoScrollingRef.current = false;
        return;
      }
      autoScrollFrameRef.current = requestAnimationFrame(step);
    };
    autoScrollFrameRef.current = requestAnimationFrame(step);
  };

  useEffect(() => () => stopTyping(), [activeConversationId, isConnected]);

  useLayoutEffect(() => {
    const transcript = transcriptRef.current;
    if (transcript === null) {
      // Another space shows instead of the transcript: forget its scroll state, so coming back
      // lands on the latest message like opening the conversation fresh.
      renderedConversationRef.current = undefined;
      transcriptHeightRef.current = 0;
      stopAutoScroll();
      return;
    }

    const conversationChanged = renderedConversationRef.current !== activeConversationId;
    const previousHeight = transcriptHeightRef.current;
    transcriptHeightRef.current = transcript.scrollHeight;
    if (conversationChanged) {
      renderedConversationRef.current = activeConversationId;
      pinToLatestRef.current = true;
      stopAutoScroll();
      transcript.scrollTop = transcript.scrollHeight;
      return;
    }
    if (!pinToLatestRef.current || transcript.scrollHeight === previousHeight) return;

    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      stopAutoScroll();
      transcript.scrollTop = transcript.scrollHeight;
      return;
    }

    followLatest(transcript);
  });

  useEffect(() => () => stopAutoScroll(), []);

  const openLinkedConversation = useEffectEvent(() => {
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
      window.history.replaceState(null, "", conversationHref(activeConversationId, space));
    }
  }, [activeConversationId]);

  useEffect(() => {
    const handlePopState = (): void => openLinkedConversation();
    window.addEventListener("popstate", handlePopState);
    return () => window.removeEventListener("popstate", handlePopState);
  }, []);

  // The drawer's focus: into it as it opens, back to its toggle as it closes.
  useEffect(() => {
    if (drawer.focus === "drawer") {
      requestAnimationFrame(() => drawerRef.current?.focus());
    } else if (drawer.focus === "toggle") {
      requestAnimationFrame(() => drawerToggleRef.current?.focus());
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

  const submit = async (event: SubmitEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    const content = draft.trim();
    if (
      content.length === 0 ||
      activeConversationId === undefined ||
      !isConnected ||
      readOnly ||
      submitting
    ) {
      return;
    }
    stopTyping();
    setSubmitting(true);
    try {
      const accepted = await session.submitPrompt(activeConversationId, content);
      if (accepted) setDraft((current) => (current === draft ? "" : current));
    } finally {
      setSubmitting(false);
    }
  };

  const trackTranscriptPosition = (): void => {
    const transcript = transcriptRef.current;
    if (transcript === null || autoScrollingRef.current) return;
    const distanceFromLatest =
      transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight;
    pinToLatestRef.current = distanceFromLatest <= 48;
  };

  const interruptAutoScroll = (): void => {
    if (autoScrollingRef.current) stopAutoScroll();
  };

  const submitWithKeyboardShortcut = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (
      event.key !== "Enter" ||
      (!event.metaKey && !event.ctrlKey) ||
      event.nativeEvent.isComposing
    ) {
      return;
    }
    event.preventDefault();
    event.currentTarget.form?.requestSubmit();
  };

  const followConversationLink = (
    event: MouseEvent<HTMLAnchorElement>,
    conversationId: number,
  ): void => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      return;
    }
    event.preventDefault();
    // Settings covers the conversation: picking one from the sidebar shows it.
    setSettingsOpen(false);
    pickedFromDrawer();
    if (space === "vault") setChosenSpace("chat");
    if (space === "vault" || conversationId !== session.activeConversationId) {
      window.history.pushState(null, "", event.currentTarget.href);
    }
    if (conversationId !== session.activeConversationId) session.openConversation(conversationId);
  };

  const renderConversationLink = (summary: ConversationSummary) => (
    <a
      href={conversationHref(summary.id, space === "vault" ? "chat" : space)}
      className={summary.kind === "main" ? "bot-link bot-link--main" : "bot-link"}
      aria-current={summary.id === activeConversationId ? "page" : undefined}
      onClick={(event) => followConversationLink(event, summary.id)}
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

  const compactActivityLayout = (): boolean => window.matchMedia("(width < 75rem)").matches;

  const toggleActivity = (): void => {
    const opening = !activityOpen;
    setActivityOpen(opening);
    if (opening && compactActivityLayout()) {
      requestAnimationFrame(() => activityCloseRef.current?.focus());
    }
  };

  const closeActivity = (): void => {
    setActivityOpen(false);
    requestAnimationFrame(() => activityToggleRef.current?.focus());
  };

  const toggleSettings = (): void => {
    const opening = !settingsOpen;
    setSettingsOpen(opening);
    if (opening) dispatchDrawer({ type: "settings" });
    requestAnimationFrame(() => (opening ? settingsCloseRef : settingsToggleRef).current?.focus());
  };

  const closeSettings = (): void => {
    setSettingsOpen(false);
    // Settings was opened from the drawer: on a narrow screen its toggle is hidden with it, so the drawer's goes.
    requestAnimationFrame(() =>
      (window.matchMedia(WIDE_LAYOUT).matches
        ? settingsToggleRef
        : drawerToggleRef
      ).current?.focus(),
    );
  };

  /** Shows a space, from the drawer, the sidebar or the tabs; the page's link says which, so a reload keeps it. */
  const pickSpace = (id: SpaceId): void => {
    setChosenSpace(id);
    setSettingsOpen(false);
    const params = new URLSearchParams(window.location.search);
    if (id === "chat") params.delete("space");
    else params.set("space", id);
    const query = params.toString();
    window.history.replaceState(
      null,
      "",
      query.length === 0 ? window.location.pathname : `?${query}`,
    );
    pickedFromDrawer();
  };

  /** Workbench's Other bots: the bot opens, still in Workbench. */
  const openInWorkbench = (conversationId: number): void => {
    if (conversationId === session.activeConversationId) return;
    window.history.pushState(null, "", conversationHref(conversationId, "workbench"));
    session.openConversation(conversationId);
  };

  /** New bot cancelled: the sheet goes, and focus returns to the button that opened it. */
  const closeNewBot = (): void => {
    setNewBotOpen(false);
    requestAnimationFrame(() => newBotToggleRef.current?.focus());
  };

  /** A bot picked in the drawer: it closes, and the conversation takes focus. */
  const pickedFromDrawer = (): void => {
    if (!drawer.open) return;
    dispatchDrawer({ type: "picked" });
    requestAnimationFrame(() => conversationHeadingRef.current?.focus());
  };

  const openFromSettings = (conversationId: number): void => {
    if (conversationId !== session.activeConversationId) {
      window.history.pushState(null, "", conversationHref(conversationId, space));
      session.openConversation(conversationId);
    }
    setSettingsOpen(false);
    requestAnimationFrame(() => conversationHeadingRef.current?.focus());
  };

  /** Ask MiPi (COD-236): MiPi opens with the diagnostics in its composer. Nothing is sent until the owner sends it. */
  const askMiPiFromSettings = (prompt: string): void => {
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
      // Not `updateDraft`: a prepared draft isn't the owner typing, so no typing presence goes out.
      setDraft,
      closeSettings: () => setSettingsOpen(false),
      // After the render that shows the conversation (and enables the composer).
      focusComposer: () => requestAnimationFrame(() => promptRef.current?.focus()),
    });
  };

  const workspaceClass = [
    "session-workspace",
    hasActivity && activityOpen ? "session-workspace--activity-open" : "",
    settingsOpen ? "session-workspace--settings-open" : "",
    drawer.open ? "session-workspace--drawer-open" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const view = (
    <div className={workspaceClass}>
      {/* The spaces drawer on narrow screens, the sidebar on wide ones (COD-244, D · Spaces). */}
      <aside
        ref={drawerRef}
        id="spaces-drawer"
        className="session-sidebar"
        aria-label="Bots and settings"
        tabIndex={-1}
        inert={newBotOpen}
        onKeyDown={(event) => {
          if (event.key === "Escape" && drawer.open) {
            event.stopPropagation();
            dispatchDrawer({ type: "close" });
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
            <span
              className={`connection-dot connection-dot--${session.status}`}
              aria-hidden="true"
            />
            {statusLabel[session.status]}
          </p>
          {usage === undefined ? null : <UsageLine usage={usage} />}
          {usage?.limits?.map((limit) => (
            <p key={limit.provider} className="usage-line usage-line--held" role="status">
              {limit.text}
            </p>
          ))}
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
                    onClick={() => pickSpace(id)}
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
                const where = session.conversations.find(
                  ({ id }) => id === approval.conversationId,
                );
                return (
                  <li key={approval.id}>
                    <a
                      href={conversationHref(
                        approval.conversationId,
                        space === "vault" ? "chat" : space,
                      )}
                      onClick={(event) => followConversationLink(event, approval.conversationId)}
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
            onClick={toggleSettings}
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
            onClick={() => setNewBotOpen((open) => !open)}
            disabled={!isConnected}
          >
            New bot
          </button>
        </div>
      </aside>

      <div className="session-main">
        {/* Behind the open drawer, only the scrim takes a tap: the conversation is inert. */}
        <main
          className={
            space === "vault" ? "conversation-view conversation-view--vault" : "conversation-view"
          }
          inert={drawer.open || newBotOpen}
        >
          <header className="conversation-header">
            <div className="conversation-titlebar">
              <button
                ref={drawerToggleRef}
                className="round-button drawer-toggle"
                type="button"
                aria-label={
                  approvalsElsewhere.length
                    ? "Bots and settings, approval waiting"
                    : "Bots and settings"
                }
                aria-controls="spaces-drawer"
                aria-expanded={drawer.open}
                onClick={() => dispatchDrawer({ type: "toggle" })}
              >
                <MenuIcon />
                {approvalsElsewhere.length === 0 ? null : (
                  <span
                    className="bot-dot bot-dot--approval drawer-approval-dot"
                    aria-hidden="true"
                  />
                )}
              </button>
              {space === "vault" ? (
                <h2
                  className="vault-title"
                  ref={conversationHeadingRef}
                  id="transcript-heading"
                  tabIndex={-1}
                >
                  Vault
                </h2>
              ) : (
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
                    <h2 ref={conversationHeadingRef} id="transcript-heading" tabIndex={-1}>
                      {activeSummary === undefined
                        ? "Conversation"
                        : conversationLabel(activeSummary)}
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
                      <div
                        id="bot-profile-look"
                        role="tabpanel"
                        aria-labelledby="bot-profile-look-tab"
                      >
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
                      {activeSummary?.kind !== "bot" ||
                      activeSummary.purpose === undefined ? null : (
                        <p className="bot-purpose">{activeSummary.purpose}</p>
                      )}
                      {activeConversation === undefined ? null : (
                        <ConversationDetails
                          conversation={activeConversation}
                          profile={activeSummary?.profile}
                          fixedProfile={activeSummary?.kind === "main"}
                          options={session.options}
                          configurable={hasModels}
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
                          activeSummary.kind !== "bot") ? null : newCobotUnder ===
                          activeSummary.id ? (
                          <CobotNameForm
                            key={`cobot-${activeSummary.id}`}
                            label="New cobot"
                            disabled={!isConnected}
                            onSave={async (name) => {
                              const bot = activeSummary.id;
                              if (await session.createCobot(bot, name)) {
                                setNewCobotUnder((current) =>
                                  current === bot ? undefined : current,
                                );
                                setSettingsOpen(false);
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
                        activeSummary === undefined ? null : confirmingArchive ===
                          activeSummary.id ? (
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
                            onChange={(event) => setShowSystem(event.currentTarget.checked)}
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
                            onClick={toggleActivity}
                          >
                            Activity <span aria-hidden="true">{activityCount}</span>
                          </button>
                        ) : null}
                      </div>
                    </div>
                  </div>
                </details>
              )}
              {/* Reserved for voice (D · Spaces): empty until the agent advertises it. */}
              <span className="titlebar-slot" aria-hidden="true" />
            </div>
            {!readOnly || space === "vault" ? null : (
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

          {space === "vault" ? (
            <VaultSpace conversations={session.conversations} label={conversationLabel} />
          ) : space === "workbench" && activeSummary !== undefined ? (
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
                canDecideApproval={isConnected && !readOnly}
                onDecideApproval={session.decideApproval}
                onOpenBot={openInWorkbench}
              />
            </div>
          ) : (
            <section
              ref={transcriptRef}
              className="transcript"
              aria-labelledby="transcript-heading"
              role="log"
              tabIndex={0}
              onScroll={trackTranscriptPosition}
              onWheel={interruptAutoScroll}
              onTouchStart={interruptAutoScroll}
              onPointerDown={interruptAutoScroll}
            >
              {activeConversation === undefined ? (
                <p className="transcript-empty">Loading conversation…</p>
              ) : activeConversation.entries.length === 0 && activeConversation.live === null ? (
                <p className="transcript-empty">Send a message to begin.</p>
              ) : (
                <>
                  {activeConversation.earlier ? (
                    <button
                      className="text-button transcript-load"
                      type="button"
                      onClick={() => session.loadEarlier(activeConversation.id)}
                    >
                      Load earlier messages
                    </button>
                  ) : null}
                  <TranscriptList
                    hideSystem={!showSystem}
                    entries={activeConversation.entries}
                    gaps={activeConversation.gaps}
                    tools={activeConversation.tools}
                    runActive={activeConversation.live !== null}
                    // No forking from the web until forks are cobots (COD-200): a fork is a plain chat, which the bots
                    // list doesn't show, so it would strand the owner in a chat they can't find again.
                    onFork={undefined}
                    onFillGap={(gap) => session.fillGap(activeConversation.id, gap)}
                  />
                </>
              )}

              {activeConversation?.live === null ||
              activeConversation?.live === undefined ? null : (
                <article
                  className="transcript-message transcript-message--assistant transcript-message--live"
                  aria-busy={activeConversation.live.active}
                >
                  <header>
                    <div className="transcript-message-title">
                      <strong>Assistant</strong>
                    </div>
                    <button
                      className="text-button transcript-fork transcript-fork--placeholder"
                      type="button"
                      aria-hidden="true"
                      tabIndex={-1}
                      disabled
                    >
                      Fork
                    </button>
                  </header>
                  {activeConversation.live.text.length === 0 ? (
                    <p className="responding">Responding…</p>
                  ) : (
                    <Markdown text={activeConversation.live.text} />
                  )}
                  {activeConversation.live.retry === undefined ? null : (
                    <p role="status">Retrying: {activeConversation.live.retry.error}</p>
                  )}
                </article>
              )}

              {activeConversation === undefined ||
              activeConversation.compactions.length === 0 ? null : (
                <p className="compaction-status" role="status">
                  {compactionStatusText(activeConversation.compactions)}
                </p>
              )}

              {activeConversation?.failure === undefined ? null : (
                <p className="transcript-error" role="alert">
                  {activeConversation.failure.kind} failed: {activeConversation.failure.message}
                </p>
              )}

              {activeConversation === undefined || activeConversation.queued.length === 0 ? null : (
                <ol className="transcript-list queued-inputs" aria-label="Queued messages">
                  {activeConversation.queued.map((input) => (
                    <li key={input.submissionId}>
                      <article className="transcript-message transcript-message--user transcript-message--queued">
                        <header>
                          <div className="transcript-message-title">
                            <strong>User</strong>
                            <span>Queued</span>
                          </div>
                        </header>
                        {showSystem && input.stamp !== undefined ? (
                          <MessageStamp stamp={input.stamp} />
                        ) : null}
                        <MessageText text={input.text} />
                      </article>
                    </li>
                  ))}
                </ol>
              )}
            </section>
          )}

          {space === "chat" && approvalsHere.length > 0 ? (
            <ol
              className="approval-cards approval-cards--chat"
              aria-label="Waiting for your approval"
              tabIndex={0}
            >
              {approvalsHere.map((approval) => (
                <li key={approval.id}>
                  <ApprovalCard
                    approval={approval}
                    disabled={!isConnected || readOnly}
                    botLabel={(botId) => {
                      const bot = session.conversations.find(({ id }) => id === botId);
                      return bot === undefined ? undefined : conversationLabel(bot);
                    }}
                    onDecide={(decision, note) =>
                      session.decideApproval(approval.id, decision, note)
                    }
                  />
                </li>
              ))}
            </ol>
          ) : null}

          {space === "vault" ? null : (
            <form className="prompt-bar" onSubmit={submit}>
              <label className="visually-hidden" htmlFor="prompt">
                Message
              </label>
              <textarea
                ref={promptRef}
                id="prompt"
                name="prompt"
                rows={1}
                maxLength={MAX_PROMPT_CHARACTERS}
                value={draft}
                placeholder={readOnly ? "Archived: restore it to send a message." : "Message"}
                onChange={(event) => updateDraft(event.currentTarget.value)}
                onKeyDown={submitWithKeyboardShortcut}
                aria-keyshortcuts="Meta+Enter Control+Enter"
                disabled={!isConnected || activeConversationId === undefined || readOnly}
              />
              <button
                className="send-button"
                type="submit"
                disabled={!canSubmit}
                aria-label={submitting ? "Sending" : "Send"}
              >
                <SendIcon />
              </button>
              <p className="typing-indicator" aria-live="polite">
                {typingLabel(activeConversation?.typing ?? [])}
              </p>
            </form>
          )}

          {/* On a phone, the spaces as tabs under the composer; on a wide screen the sidebar lists them. */}
          {spaces.length < 2 ? null : (
            <nav className="space-tabs" aria-label="Spaces">
              {spaces.map(({ id, label }) => (
                <button
                  key={id}
                  type="button"
                  aria-current={space === id ? "page" : undefined}
                  onClick={() => pickSpace(id)}
                >
                  <SpaceIcon id={id} />
                  <span>{label}</span>
                </button>
              ))}
            </nav>
          )}
        </main>

        {/* Over the main screen while the drawer is open: a tap anywhere on it closes the drawer. */}
        <button
          className="drawer-scrim"
          type="button"
          tabIndex={-1}
          aria-hidden="true"
          onClick={() => dispatchDrawer({ type: "close" })}
        />
      </div>

      {/* New bot (COD-244): a sheet over everything; nothing behind it takes input meanwhile. */}
      {newBotOpen ? (
        <div className="sheet-layer">
          <button
            className="sheet-backdrop"
            type="button"
            tabIndex={-1}
            aria-hidden="true"
            onClick={closeNewBot}
          />
          <NewBotForm
            profiles={(session.options?.profiles ?? [{ id: "default", name: "" }]).map(
              ({ id }) => id,
            )}
            options={session.options}
            disabled={!isConnected}
            onCreate={async (bot) => {
              const created = await session.createBot(bot);
              if (created) {
                setNewBotOpen(false);
                setSettingsOpen(false);
                pickedFromDrawer();
              }
              return created;
            }}
            onCancel={closeNewBot}
          />
        </div>
      ) : null}

      {/* Layout-free (`display: contents`), so the panels keep their grid places; inert behind New bot. */}
      <div className="session-panels" inert={newBotOpen}>
        {hasActivity ? (
          <ActivityPanel
            graph={activityGraph}
            activeConversationId={activeConversationId}
            onClose={closeActivity}
            closeButtonRef={activityCloseRef}
            onOpenConversation={(conversationId) => {
              if (conversationId !== session.activeConversationId) {
                window.history.pushState(null, "", conversationHref(conversationId, space));
                session.openConversation(conversationId);
              }
              if (compactActivityLayout()) {
                setActivityOpen(false);
                requestAnimationFrame(() => conversationHeadingRef.current?.focus());
              }
            }}
          />
        ) : null}

        {settingsOpen ? (
          <SettingsPanel
            conversations={session.conversations}
            disabled={!isConnected}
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
          />
        ) : null}
      </div>
    </div>
  );
  // Each bot's look in the web door (MIPI-39): every mark in the view draws it.
  return <BotMarksContext value={session.marks}>{view}</BotMarksContext>;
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

/** "New bot": a name and a purpose (its fixed instructions), on a toolkit the pickers offer (COD-197). */
function NewBotForm({
  profiles,
  options,
  disabled,
  onCreate,
  onCancel,
}: {
  readonly profiles: readonly string[];
  readonly options: Options | undefined;
  readonly disabled: boolean;
  readonly onCreate: (bot: {
    readonly name: string;
    readonly purpose: string;
    readonly profile: string;
  }) => Promise<boolean>;
  readonly onCancel: () => void;
}) {
  const [name, setName] = useState("");
  const [purpose, setPurpose] = useState("");
  const [profile, setProfile] = useState(profiles[0] ?? "default");
  const [creating, setCreating] = useState(false);
  const ready = name.trim().length > 0 && purpose.trim().length > 0 && !creating && !disabled;
  const submit = async (event: SubmitEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (!ready) return;
    setCreating(true);
    try {
      await onCreate({ name: name.trim(), purpose: purpose.trim(), profile });
    } finally {
      setCreating(false);
    }
  };
  return (
    <form
      id="new-bot-form"
      className="new-bot-form sheet"
      role="dialog"
      aria-modal="true"
      aria-labelledby="new-bot-heading"
      onSubmit={submit}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          onCancel();
        }
      }}
    >
      <header className="sheet-header">
        <h2 id="new-bot-heading">New bot</h2>
        <button className="round-button" type="button" aria-label="Cancel" onClick={onCancel}>
          <CloseIcon />
        </button>
      </header>
      <label className="field">
        <span className="field-label">Name</span>
        <input
          value={name}
          maxLength={MAX_BOT_NAME_CHARACTERS}
          placeholder="Planner"
          onChange={(event) => setName(event.currentTarget.value)}
          required
          autoFocus
        />
      </label>
      <label className="field">
        <span className="field-label">What it's for</span>
        <textarea
          value={purpose}
          maxLength={MAX_BOT_PURPOSE_CHARACTERS}
          rows={3}
          placeholder="Plan my week and keep my Linear issues tidy."
          onChange={(event) => setPurpose(event.currentTarget.value)}
          required
        />
        <span className="field-hint">
          This becomes its standing instructions. It can't be changed later.
        </span>
      </label>
      <fieldset className="toolkit-choices">
        <legend className="field-label">What it can use</legend>
        {profiles.map((id) => {
          const summary = profileSummary(id, options);
          return (
            <label key={id} className="toolkit-choice">
              <input
                type="radio"
                name="toolkit"
                value={id}
                checked={profile === id}
                onChange={() => setProfile(id)}
              />
              <span className="toolkit-choice-text">
                <strong>{profileName(id, options)}</strong>
                {summary === undefined ? null : <span>{summary}</span>}
              </span>
            </label>
          );
        })}
      </fieldset>
      <div className="new-bot-actions">
        <button className="primary-button" type="submit" disabled={!ready}>
          {creating ? "Creating…" : "Create bot"}
        </button>
      </div>
    </form>
  );
}

function ConversationDetails({
  conversation,
  profile,
  options,
  configurable,
  disabled,
  onConfigure,
  fixedProfile,
}: {
  readonly conversation: ConversationSnapshot;
  readonly profile: string | undefined;
  /** MiPi always runs on `main`, which no picker offers: shown as text, not a select that falls back to another. */
  readonly fixedProfile: boolean;
  readonly options: Options | undefined;
  /** The agent has `models.configure`: effort and context can be set per bot (COD-273). */
  readonly configurable: boolean;
  readonly disabled: boolean;
  readonly onConfigure: (change: ConversationChange) => Promise<MutationResult> | void;
}) {
  const agent = conversation.agent;
  const totals = usageTotals(conversation.usage);
  const defaultModel = options?.defaultModel;
  const modelId =
    agent?.model?.modelId ??
    (typeof defaultModel === "string" ? defaultModel : defaultModel?.modelId);
  const shownProfile = profile ?? (fixedProfile ? "main" : "default");
  const summary = profileSummary(shownProfile, options);
  // What the bot can use right now, by plain name (`names.ts`); the ids stay in each chip's title.
  const tools =
    agent?.tools === undefined ? undefined : Array.isArray(agent.tools) ? agent.tools : undefined;
  const removed =
    agent?.tools !== undefined && !Array.isArray(agent.tools) ? agent.tools.remove : undefined;
  // A current agent's models carry their provider: the picker groups by it and the bot can set its effort.
  const providerAware = modelOptions(options);
  const ref = agent?.model ?? providerAware?.defaultModel;
  const model = providerAware === undefined ? undefined : findModel(providerAware, ref);
  const effort = agent?.thinkingLevel ?? providerAware?.defaultThinkingLevel ?? "off";

  return (
    <section className="runtime-information" aria-label="Bot settings">
      <div className="detail-rows">
        <div className="detail-row">
          {options === undefined || options.models.length === 0 ? (
            <>
              <span className="detail-label">Model</span>
              <span className="detail-value" title={modelId}>
                {modelId === undefined ? "Provider default" : modelName(modelId, options)}
                {options?.modelsError === undefined ? null : (
                  <span className="detail-hint"> · the model list can't be read right now</span>
                )}
              </span>
            </>
          ) : providerAware !== undefined && ref !== undefined ? (
            <>
              <label className="detail-label" htmlFor="model-picker">
                Model
              </label>
              <ModelPicker
                id="model-picker"
                options={providerAware}
                value={modelKey(ref)}
                disabled={disabled}
                onChange={(key) => {
                  const next = parseModelKey(key);
                  if (next === undefined) return;
                  // With effort settings, the effort goes with it, clamped to what the new model takes. An agent without
                  // them (no `models.configure`) is sent the model alone.
                  void onConfigure(
                    configurable
                      ? {
                          model: next,
                          thinkingLevel: clampEffort(findModel(providerAware, next), effort),
                        }
                      : { model: next },
                  );
                }}
              />
            </>
          ) : (
            <>
              <label className="detail-label" htmlFor="model-picker">
                Model
              </label>
              <select
                id="model-picker"
                value={modelId}
                disabled={disabled}
                onChange={(event) => void onConfigure({ model: event.currentTarget.value })}
              >
                {modelId === undefined || options.models.some(({ id }) => id === modelId) ? null : (
                  <option value={modelId}>{modelName(modelId, options)}</option>
                )}
                {options.models.map((choice) => (
                  <option key={choice.id} value={choice.id}>
                    {choice.name}
                  </option>
                ))}
              </select>
            </>
          )}
        </div>
        {configurable && providerAware !== undefined ? (
          <div className="detail-row">
            <label className="detail-label" htmlFor="effort-picker">
              Thinking
            </label>
            <EffortPicker
              id="effort-picker"
              model={model}
              value={effort}
              disabled={disabled}
              onChange={(thinkingLevel) => void onConfigure({ thinkingLevel })}
            />
          </div>
        ) : null}
        <div className="detail-row">
          <label className="detail-label" htmlFor="profile-picker">
            Toolkit
          </label>
          {fixedProfile ? (
            <output
              id="profile-picker"
              className="detail-value"
              title="MiPi always has its own toolkit"
            >
              {profileName(shownProfile, options)}
            </output>
          ) : (
            <select
              id="profile-picker"
              value={shownProfile}
              disabled={disabled || options === undefined}
              onChange={(event) => onConfigure({ profile: event.currentTarget.value })}
            >
              {/* A profile no picker offers (the relay's old `pidu`) is shown as it is, never as another. */}
              {options === undefined ||
              options.profiles.some(({ id }) => id === shownProfile) ? null : (
                <option value={shownProfile}>{profileName(shownProfile, options)}</option>
              )}
              {(options?.profiles ?? [{ id: shownProfile, name: "" }]).map((choice) => (
                <option key={choice.id} value={choice.id} title={choice.name}>
                  {profileName(choice.id, options)}
                </option>
              ))}
            </select>
          )}
        </div>
        {summary === undefined ? null : <p className="detail-note">{summary}</p>}
      </div>

      {configurable && providerAware !== undefined ? (
        <BotContextOptions
          // Another bot starts over; this bot's own changes refill the form in place (`useResetOn`).
          key={conversation.id}
          own={agent?.compaction}
          defaults={providerAware.compaction}
          contextWindow={model?.contextWindow}
          disabled={disabled}
          onConfigure={onConfigure}
          onReset={() => void onConfigure({ model: null, thinkingLevel: null })}
        />
      ) : null}

      <div className="detail-tools">
        <h3 className="section-label">It can use</h3>
        {tools === undefined ? (
          <p className="detail-note">
            {removed === undefined
              ? "The usual tools"
              : `The usual tools, except ${removed.map((id) => toolName(id, options)).join(", ")}`}
          </p>
        ) : tools.length === 0 ? (
          <p className="detail-note">Nothing but chat</p>
        ) : (
          <ul className="tool-chips">
            {tools.map((id) => (
              <li key={id} title={toolSummary(id, options) ?? id}>
                {toolName(id, options)}
              </li>
            ))}
          </ul>
        )}
      </div>

      <p className="detail-stats">
        {totals.tokens.toLocaleString()} tokens · {formatCached(totals)} cached ·{" "}
        {formatCost(totals.cost)}
        {configurable && providerAware !== undefined
          ? null
          : ` · Thinking: ${thinkingName(agent?.thinkingLevel ?? "off")}`}
      </p>
    </section>
  );
}

/**
 * A bot's own compaction (COD-273), under Context options: the agent's defaults until it sets its own. Saving sends
 * the whole policy; going back to the defaults clears it.
 */
function BotContextOptions({
  own,
  defaults,
  contextWindow,
  disabled,
  onConfigure,
  onReset,
}: {
  readonly own: Readonly<Partial<CompactionPolicy>> | undefined;
  readonly defaults: CompactionPolicy;
  readonly contextWindow: number | undefined;
  readonly disabled: boolean;
  readonly onConfigure: (change: ConversationChange) => Promise<MutationResult> | void;
  readonly onReset: () => void;
}) {
  const fields = ownCompaction(own);
  const hasOwn = Object.keys(fields).length > 0;
  const [custom, setCustom] = useState(hasOwn);
  const [form, setForm] = useState(() => compactionForm({ ...defaults, ...fields }));
  const [error, setError] = useState<string | undefined>();
  const [notice, setNotice] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  // The bot's own values or the agent's defaults changed (here or in another tab): the form follows, staying open.
  useResetOn(JSON.stringify([fields, defaults]), () => {
    setForm(compactionForm({ ...defaults, ...fields }));
    setCustom(hasOwn);
  });
  const send = async (change: ConversationChange, done: string) => {
    setBusy(true);
    setError(undefined);
    setNotice(undefined);
    const result = await onConfigure(change);
    setBusy(false);
    if (result !== undefined && !result.ok) setError(result.message);
    else setNotice(done);
  };
  return (
    <details className="bot-context">
      <summary className="section-label">Context options</summary>
      <fieldset className="vault-fields bot-context-fields" disabled={disabled || busy}>
        <label className="vault-check">
          <input
            type="radio"
            name="bot-context"
            checked={!custom}
            onChange={() => {
              setCustom(false);
              if (hasOwn) void send({ compaction: null }, "Back to the agent's defaults.");
            }}
          />
          Use the agent's defaults
        </label>
        <label className="vault-check">
          <input
            type="radio"
            name="bot-context"
            checked={custom}
            onChange={() => {
              // Starting its own from what it runs on now: the agent's current defaults.
              if (!hasOwn) setForm(compactionForm(defaults));
              setCustom(true);
            }}
          />
          Its own
        </label>
        {custom ? (
          <form
            className="vault-fields"
            onSubmit={(event) => {
              event.preventDefault();
              const policy = compactionPolicy(form, contextWindow);
              if (!policy.ok) {
                setError(policy.reason);
                return;
              }
              void send({ compaction: policy.value }, "Saved.");
            }}
          >
            <CompactionFields
              idPrefix="bot-compaction"
              form={form}
              onChange={setForm}
              contextWindow={contextWindow}
            />
            <div className="vault-actions">
              <button type="submit">Save context options</button>
            </div>
          </form>
        ) : null}
        {error === undefined ? (
          notice === undefined ? null : (
            <p className="vault-muted" role="status">
              {notice}
            </p>
          )
        ) : (
          <p className="vault-error" role="alert">
            {error}
          </p>
        )}
        <div className="vault-actions">
          <button type="button" className="text-button" onClick={onReset}>
            Use the agent's model and effort
          </button>
        </div>
      </fieldset>
    </details>
  );
}

/** The compaction fields a bot set itself, without its per-model overrides. */
function ownCompaction(
  own: Readonly<Partial<CompactionPolicy>> | undefined,
): Partial<CompactionPolicy> {
  if (own === undefined) return {};
  const { enabled, reserveTokens, keepRecentTokens, backgroundTokens } = own;
  return {
    ...(enabled === undefined ? {} : { enabled }),
    ...(reserveTokens === undefined ? {} : { reserveTokens }),
    ...(keepRecentTokens === undefined ? {} : { keepRecentTokens }),
    ...(backgroundTokens === undefined ? {} : { backgroundTokens }),
  };
}

interface UsageTotals {
  readonly tokens: number;
  readonly cost: number;
  /** Prompt tokens served from the provider's cache, and all prompt tokens (cached, written, and uncached). */
  readonly cacheRead: number;
  readonly prompt: number;
}

function usageTotals(usage: ConversationSnapshot["usage"]): UsageTotals {
  let tokens = 0;
  let cost = 0;
  let cacheRead = 0;
  let prompt = 0;
  for (const bucket of [usage?.models ?? {}, usage?.tools ?? {}]) {
    for (const value of Object.values(bucket)) {
      tokens += value.totalTokens;
      cost += value.cost.total;
      cacheRead += value.cacheRead;
      prompt += value.input + value.cacheRead + value.cacheWrite;
    }
  }
  return { tokens, cost, cacheRead, prompt };
}

/** `1,536 (62%)`: how much of the prompt came from the provider's cache, the measure COD-166 keeps high. */
export function formatCached({
  cacheRead,
  prompt,
}: Pick<UsageTotals, "cacheRead" | "prompt">): string {
  if (prompt === 0) return "0";
  return `${cacheRead.toLocaleString()} (${Math.round((cacheRead / prompt) * 100)}%)`;
}

const costFormatter = new Intl.NumberFormat(undefined, {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 6,
});

const formatCost = (cost: number): string => costFormatter.format(cost);

function compactionStatusText(compactions: ConversationSnapshot["compactions"]): string {
  return compactions.some(({ blocking }) => blocking)
    ? "Compacting context before responding…"
    : "Compacting context in the background…";
}
