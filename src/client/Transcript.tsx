import {
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  type WheelEvent,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal, flushSync } from "react-dom";
import { botColorProps, useBotColors } from "./chat-colors.ts";
import {
  IncomingMessages,
  type Senders,
  SendersContext,
  SentMessage,
  shownSender,
} from "./IncomingMessage.tsx";
import { useModalLayer } from "./modal-layer.ts";
import { useMedia } from "./useMedia.ts";
import { Markdown } from "./Markdown.tsx";
import {
  type Options,
  parseScheduledInstruction,
  type Stamp,
  type ToolDiagnostic,
} from "../protocol.ts";
import {
  CheckIcon,
  ChevronIcon,
  ClockIcon,
  CloseIcon,
  CopyIcon,
  BotMark,
  PHONE_LAYOUT,
  QuoteIcon,
  WarningIcon,
} from "./marks.tsx";
import { chatDoing } from "./chat-doing.ts";
import { toolName } from "./names.ts";
import {
  type ChangeEntryData,
  UNNAMED,
  changeDetails,
  changeTexts,
  reminderSubject,
  subjectNames,
} from "../lib/change-line.ts";
import {
  failedCall,
  failureLines,
  outcomeUnknown,
  PLUG_CALL,
  plugCallOf,
  plugOutput,
  serviceIn,
  toldAsUncertain,
  withService,
} from "../lib/failed-call.ts";
import { fixes, type ToolAttempt } from "../lib/fixed-failures.ts";
import { type MessageOrigin, type MessageSender, sentTo } from "../lib/message-origin.ts";
import { isNoSend, visibleAnswer } from "../lib/proactive-text.ts";
import { seenEntry } from "./session/seen.ts";
import { type PendingRow, pendingRows } from "./session/sending.ts";
import {
  type ConversationFailure,
  type ConversationSnapshot,
  readableError,
  type TranscriptEntry,
  type TranscriptGap,
  type TranscriptToolCall,
  type ToolProgress,
} from "./session/session-state.ts";
import type { PiSession } from "./usePiSession.ts";

interface TranscriptProps {
  readonly session: PiSession;
  readonly showSystem: boolean;
  readonly readOnly: boolean;
  /** Opens the chat of a bot whose message is here, by the name above it. */
  readonly onOpenConversation?: (conversationId: number) => void;
}

/**
 * Whose message was lifted, which decides its side, its look and its color. `stored`: another sender's as it was stored,
 * with the system entries.
 */
type HeldKind = "owner" | "reply" | "from" | "neutral" | "notice" | "stored";

/** Close enough to the end to keep following it. */
const atLatest = (transcript: HTMLElement): boolean =>
  transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight <= 48;

/**
 * The open conversation, kept on its latest message until the owner scrolls up. Another space takes its place
 * (unmounts it), so coming back lands on the latest message like opening the conversation fresh.
 */
export function Transcript({ session, showSystem, readOnly, onOpenConversation }: TranscriptProps) {
  const phone = useMedia(PHONE_LAYOUT);
  const [held, setHeld] = useState<{
    conversationId: number;
    text: string;
    kind: HeldKind;
    hue: number | undefined;
    images: readonly string[] | undefined;
    /** Where the message stands on the screen: it lifts from there. */
    from: DOMRect;
  }>();
  const pending = useRef<
    { pointer: number; x: number; y: number; timer: ReturnType<typeof setTimeout> } | undefined
  >(undefined);
  const cancelHold = () => {
    clearTimeout(pending.current?.timer);
    pending.current = undefined;
  };
  useEffect(() => {
    const move = (event: globalThis.PointerEvent) => {
      const press = pending.current;
      if (
        press !== undefined &&
        event.pointerId === press.pointer &&
        Math.hypot(event.clientX - press.x, event.clientY - press.y) > 8
      )
        cancelHold();
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", cancelHold);
    window.addEventListener("pointercancel", cancelHold);
    return () => {
      cancelHold();
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", cancelHold);
      window.removeEventListener("pointercancel", cancelHold);
    };
  }, []);
  const transcriptRef = useRef<HTMLElement | null>(null);
  const pinToLatestRef = useRef(true);
  const renderedConversationRef = useRef<number | undefined>(undefined);
  const transcriptHeightRef = useRef(0);
  const autoScrollingRef = useRef(false);
  const autoScrollFrameRef = useRef<number | undefined>(undefined);
  const autoScrollStartRef = useRef(0);
  const autoScrollTargetRef = useRef(0);
  const autoScrollStartedAtRef = useRef(0);
  const firstEntryRef = useRef<number | undefined>(undefined);
  const lastEntryRef = useRef<number | undefined>(undefined);
  /** The messages on their way at the last look: one not among them was just sent. */
  const sendingRef = useRef<ReadonlySet<string>>(new Set());
  // A jump to a search hit (MIPI-132): scrolling to it, so position tracking mustn't pin to the latest meanwhile; and the
  // row marked, with the timer that unmarks it.
  const jumpScrollCleanupRef = useRef<(() => void) | undefined>(undefined);
  const markedRef = useRef<{ row: HTMLElement; timer: number } | undefined>(undefined);
  const { activeConversation, activeConversationId } = session;
  const senders: Senders = {
    conversations: session.conversations,
    marks: session.marks,
    onOpen: onOpenConversation,
  };
  /** Below the reply: what no run has taken yet. */
  const waiting =
    activeConversation === undefined ? [] : pendingRows(activeConversation, session.sending);
  // The finger is still down as a message lifts: moving it must not scroll the chat behind.
  const lifted = held !== undefined;
  useEffect(() => {
    const transcript = transcriptRef.current;
    if (!lifted || transcript === null) return;
    const still = (event: TouchEvent): void => {
      if (event.cancelable) event.preventDefault();
    };
    transcript.addEventListener("touchmove", still, { passive: false });
    return () => transcript.removeEventListener("touchmove", still);
  }, [lifted]);
  useEffect(() => {
    cancelHold();
    setHeld(undefined);
  }, [phone, activeConversationId]);
  const messageTarget = (target: EventTarget | null): Element | null => {
    const el =
      target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
    return el !== null && el.closest("button, a, summary, pre") === null
      ? el.closest(".transcript-message")
      : null;
  };
  const hold = (event: PointerEvent<HTMLElement>): void => {
    cancelHold();
    if (
      !phone ||
      event.button !== 0 ||
      event.isPrimary === false ||
      activeConversationId === undefined
    )
      return;
    const message = messageTarget(event.target);
    if (message === null) return;
    const entry = activeConversation?.entries.find(
      ({ id }) => String(id) === message.closest("[data-entry-id]")?.getAttribute("data-entry-id"),
    );
    const row = message.closest("[data-pending-id]")?.getAttribute("data-pending-id");
    const pressed = waiting.find((each) => pendingId(each) === row);
    // Another sender's: the one message pressed, of those that came as one. With the system entries, all as stored.
    const place = message.getAttribute("data-part");
    const part =
      place === null
        ? undefined
        : (entry?.origin ?? pressed?.input?.origin)?.parts[Number.parseInt(place, 10)];
    // Or one this chat's bot sent to another.
    const sent = entry?.toolCalls?.find(
      ({ callId }) => callId === message.getAttribute("data-call"),
    );
    const images = entry?.images ?? (pressed === undefined ? undefined : ownPictures(pressed));
    const text =
      sentText(sent) ??
      part?.text ??
      entry?.caption ??
      entry?.rawText ??
      entry?.text ??
      (pressed === undefined
        ? message.classList.contains("transcript-message--live")
          ? activeConversation?.live?.text
          : undefined
        : pendingText(pressed, showSystem));
    if (text === undefined || (text.length === 0 && !images?.length)) return;
    const from = sent === undefined ? part?.from : chatSender(activeConversationId);
    const hue = from === undefined ? undefined : shownSender(from, senders).hue;
    const kind: HeldKind = message.classList.contains("transcript-message--assistant")
      ? "reply"
      : message.classList.contains("transcript-message--notice")
        ? "notice"
        : from === undefined
          ? (entry?.origin ?? pressed?.input?.origin) === undefined
            ? "owner"
            : "stored"
          : hue === undefined
            ? "neutral"
            : "from";
    const timer = setTimeout(() => {
      pending.current = undefined;
      if (message.isConnected) {
        if (document.activeElement === document.body)
          transcriptRef.current?.focus({ preventScroll: true });
        setHeld({
          conversationId: activeConversationId,
          text,
          kind,
          hue,
          images,
          from: message.getBoundingClientRect(),
        });
      }
    }, 380);
    pending.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY, timer };
  };
  const here = phone
    ? session.conversations.find(({ id }) => id === activeConversationId)
    : undefined;
  const jump = session.jump;
  const jumpReady =
    jump !== undefined && jump.status === "ready" && jump.conversationId === activeConversationId;
  const live = activeConversation?.live ?? null;
  // The failed reply's own line already says why, in the quiet chat.
  const failureInChat =
    !showSystem &&
    activeConversation?.entries.findLast(({ changes }) => changes === undefined)?.ended ===
      "failed";
  const doing = chatDoing(activeConversation, session.sending, session.options);
  // A message is on its way and its run hasn't begun: what the last run failed with is over.
  const starting = live?.active !== true && doing !== undefined;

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

  /** Takes the mark off the row a jump marked, and stops its timer. */
  const unmark = (): void => {
    const marked = markedRef.current;
    if (marked === undefined) return;
    window.clearTimeout(marked.timer);
    marked.row.classList.remove("transcript-jumped", "transcript-jumped--still");
    markedRef.current = undefined;
  };

  /** A jump's scroll is over, or the owner took over: position tracking counts again. */
  const endJumpScroll = (): void => {
    jumpScrollCleanupRef.current?.();
    jumpScrollCleanupRef.current = undefined;
  };

  /**
   * A message a search found (MIPI-132): to the middle of the view, which stops following the latest message, and
   * marked for a moment. A row the quiet chat folded or hid has no place of its own: the next row shown stands in for
   * it, else the one before. Runs before the bottom-pinning below, so nothing scrolls to the latest first.
   */
  const scrollToJump = (transcript: HTMLElement, entryId: number): void => {
    const rows = [...transcript.querySelectorAll<HTMLElement>("[data-entry-id]")];
    const idOf = (row: HTMLElement): number => Number(row.dataset["entryId"]);
    const row =
      rows.find((each) => idOf(each) === entryId) ??
      rows.find((each) => idOf(each) > entryId) ??
      rows.findLast((each) => idOf(each) < entryId);
    if (row === undefined) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    pinToLatestRef.current = false;
    stopAutoScroll();
    unmark();
    endJumpScroll();
    if (!reduced) {
      // Smooth scrolling passes near the latest message on its way up: tracking waits until it ends.
      transcript.addEventListener("scrollend", endJumpScroll, { once: true });
      const timer = window.setTimeout(endJumpScroll, 1_000);
      jumpScrollCleanupRef.current = () => {
        transcript.removeEventListener("scrollend", endJumpScroll);
        window.clearTimeout(timer);
      };
    }
    row.scrollIntoView({ block: "center", behavior: reduced ? "auto" : "smooth" });
    const mark = reduced ? "transcript-jumped--still" : "transcript-jumped";
    // Restarts the animation when the same row is marked again.
    void row.offsetWidth;
    row.classList.add(mark);
    markedRef.current = { row, timer: window.setTimeout(unmark, 1_500) };
  };

  useLayoutEffect(() => {
    const transcript = transcriptRef.current;
    if (transcript === null) return;

    if (jumpReady && jump !== undefined) {
      renderedConversationRef.current = activeConversationId;
      firstEntryRef.current = activeConversation?.entries[0]?.id;
      lastEntryRef.current = activeConversation?.entries.at(-1)?.id;
      transcriptHeightRef.current = transcript.scrollHeight;
      scrollToJump(transcript, jump.entryId);
      session.clearJump();
      return;
    }

    const firstEntry = activeConversation?.entries[0]?.id;
    const previousFirst = firstEntryRef.current;
    const lastEntry = activeConversation?.entries.at(-1)?.id;
    const previousLast = lastEntryRef.current;
    lastEntryRef.current = lastEntry;
    firstEntryRef.current = firstEntry;
    // Sending goes back to the latest message, wherever the owner had scrolled.
    const lastSending = session.sending.findLast(
      ({ conversationId }) => conversationId === activeConversationId,
    )?.id;
    // The last one can also change as a later message leaves for the queue and a photo stays: nothing was sent then.
    if (lastSending !== undefined && !sendingRef.current.has(lastSending)) {
      pinToLatestRef.current = true;
    }
    sendingRef.current = new Set(session.sending.map(({ id }) => id));
    const conversationChanged = renderedConversationRef.current !== activeConversationId;
    const previousHeight = transcriptHeightRef.current;
    transcriptHeightRef.current = transcript.scrollHeight;
    if (conversationChanged) {
      renderedConversationRef.current = activeConversationId;
      pinToLatestRef.current = true;
      endJumpScroll();
      stopAutoScroll();
      transcript.scrollTop = transcript.scrollHeight;
      return;
    }
    if (!pinToLatestRef.current) {
      // Earlier messages loaded above: what the owner is reading stays where it is.
      if (firstEntry !== undefined && previousFirst !== undefined && firstEntry < previousFirst) {
        transcript.scrollTop += transcript.scrollHeight - previousHeight;
      }
      return;
    }
    if (transcript.scrollHeight === previousHeight && atLatest(transcript)) return;

    // Only what was said since glides in. A conversation that just loaded, or older messages filled in above, opens on
    // the latest message: there is nothing to scroll past.
    const loaded = previousLast === undefined && lastEntry !== undefined;
    const filledAbove =
      firstEntry !== undefined && previousFirst !== undefined && firstEntry < previousFirst;
    if (loaded || filledAbove || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      stopAutoScroll();
      transcript.scrollTop = transcript.scrollHeight;
      return;
    }

    followLatest(transcript);
  });

  useEffect(
    () => () => {
      stopAutoScroll();
      endJumpScroll();
      unmark();
    },
    [],
  );

  const jumpMissing =
    jump !== undefined && jump.status === "missing" && jump.conversationId === activeConversationId;

  // The composer growing, or the window resizing, takes room from the transcript: the latest message stays in view.
  useEffect(() => {
    const transcript = transcriptRef.current;
    if (transcript === null) return;
    const observer = new ResizeObserver(() => {
      if (!pinToLatestRef.current) return;
      stopAutoScroll();
      transcript.scrollTop = transcript.scrollHeight;
    });
    observer.observe(transcript);
    return () => observer.disconnect();
  }, []);

  const trackTranscriptPosition = (): void => {
    const transcript = transcriptRef.current;
    if (transcript === null || autoScrollingRef.current || jumpScrollCleanupRef.current) return;
    pinToLatestRef.current = atLatest(transcript);
  };

  const interruptAutoScroll = (): void => {
    if (autoScrollingRef.current) stopAutoScroll();
    // The owner scrolls or touches: where they go is theirs to track.
    endJumpScroll();
  };

  /** Scrolling up stops following at once: the next word of a reply can't pull the view back down first. */
  const scrollUp = (): void => {
    interruptAutoScroll();
    if ((transcriptRef.current?.scrollTop ?? 0) > 0) pinToLatestRef.current = false;
  };

  const onWheel = (event: WheelEvent): void => {
    if (event.deltaY < 0) scrollUp();
    else interruptAutoScroll();
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.target !== transcriptRef.current) return;
    if (event.key === "PageUp" || event.key === "Home" || event.key === "ArrowUp") scrollUp();
  };

  return (
    <SendersContext value={senders}>
      <section
        ref={transcriptRef}
        className={[
          "transcript",
          // Older messages are on their way above a short page: what is there stands at the bottom, where it will stay.
          activeConversation?.earlier === true ? "transcript--earlier" : "",
          held === undefined ? "" : "transcript--lifted",
        ]
          .filter(Boolean)
          .join(" ")}
        aria-labelledby="transcript-heading"
        role="log"
        tabIndex={0}
        onScroll={trackTranscriptPosition}
        onWheel={onWheel}
        onKeyDown={onKeyDown}
        onTouchStart={interruptAutoScroll}
        onPointerDown={(event) => {
          interruptAutoScroll();
          hold(event);
        }}
        onContextMenu={(event) => {
          if (phone && messageTarget(event.target) !== null) event.preventDefault();
        }}
      >
        {jumpMissing ? (
          <p className="transcript-notice" role="status">
            That message is no longer in this conversation.{" "}
            <button className="text-button" type="button" onClick={session.clearJump}>
              Dismiss
            </button>
          </p>
        ) : null}
        {activeConversation === undefined ? (
          <p className="transcript-empty transcript-empty--loading">Loading conversation…</p>
        ) : activeConversation.entries.length === 0 && live === null && waiting.length === 0 ? (
          <>
            {phone && here !== undefined && (here.kind === "main" || here.kind === "bot") ? (
              <div className="transcript-start-mark">
                <BotMark summary={here} activity={undefined} size="preview" />
              </div>
            ) : null}
            <p className="transcript-empty transcript-empty--start">
              {readOnly ? "Nothing was said here." : "What should we work on?"}
            </p>
          </>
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
              runActive={live !== null}
              settled={live === null && waiting.length === 0}
              options={session.options}
              // No forking from the web until forks are cobots (COD-200): a fork is a plain chat, which the bots
              // list doesn't show, so it would strand the owner in a chat they can't find again.
              onFork={undefined}
              {...(jumpReady && jump !== undefined ? { jumpTo: jump.entryId } : {})}
              onFillGap={(gap) => session.fillGap(activeConversation.id, gap)}
            />
          </>
        )}

        {live === null || (live.text.length === 0 && live.retry === undefined) ? null : (
          <article
            className="transcript-message transcript-message--assistant transcript-message--live"
            aria-busy={live.active}
          >
            <span className="visually-hidden">Assistant</span>
            <Markdown text={live.text} />
            {live.retry === undefined ? null : (
              <p className="transcript-note" role="status">
                Trying again: {live.retry.error}
              </p>
            )}
          </article>
        )}

        {waiting.length === 0 ? null : (
          <ol className="transcript-list">
            {waiting.map((row) => (
              <li key={pendingId(row)} data-pending-id={pendingId(row)}>
                <PendingMessage row={row} showStamp={showSystem} />
              </li>
            ))}
          </ol>
        )}

        {doing === undefined ? null : (
          <p className="thinking" role="status">
            <span className="thinking-dot" aria-hidden="true" />
            {doing.kind === "thinking" ? "Thinking" : doing.names}
          </p>
        )}

        {activeConversation === undefined || activeConversation.compactions.length === 0 ? null : (
          <p className="compaction-status" role="status">
            {compactionStatusText(activeConversation.compactions)}
          </p>
        )}

        {activeConversation?.failure === undefined || starting || failureInChat ? null : (
          <FailureLine failure={activeConversation.failure} showSystem={showSystem} />
        )}
        {phone && held !== undefined && held.conversationId === activeConversationId ? (
          <HeldMessage
            text={held.text}
            kind={held.kind}
            hue={held.hue}
            images={held.images}
            from={held.from}
            readOnly={readOnly}
            onClose={() => setHeld(undefined)}
            onQuote={() => {
              const draft = session.drafts.get(held.conversationId) ?? "";
              const quote = (held.text || "[Image]")
                .split("\n")
                .map((line) => "> " + line)
                .join("\n");
              // iOS opens its keyboard only while focus is still part of the owner's press.
              // Commit the draft and release the modal's inert lock before focusing the composer.
              flushSync(() => {
                session.setDraft(held.conversationId, quote + "\n\n" + draft);
                setHeld(undefined);
              });
              document.getElementById("prompt")?.focus();
            }}
          />
        ) : null}
      </section>
    </SendersContext>
  );
}

/** Why the last run ended without an answer. A failed compaction shows only with the system entries: replies still work. */
function FailureLine({
  failure,
  showSystem,
}: {
  readonly failure: ConversationFailure;
  readonly showSystem: boolean;
}) {
  switch (failure.kind) {
    case "Run":
      return failure.stopped === true ? (
        <p className="transcript-note" role="status">
          Stopped
        </p>
      ) : (
        <p className="transcript-error" role="alert">
          Run failed: {failure.message}
        </p>
      );
    case "Compaction":
      return showSystem ? (
        <p className="transcript-note" role="status">
          Couldn't shorten this chat: {failure.message}
          {/[.!?]$/.test(failure.message) ? "" : "."} Replies still work.
        </p>
      ) : null;
    default: {
      const _: never = failure;
      return null;
    }
  }
}

/** A photo's row stays the same one as it joins the queue: the message names it, not the queue. */
const pendingId = (row: PendingRow): string =>
  row.kind === "own" ? row.message.id : `queued-${row.input.submissionId}`;

const ownPictures = (row: PendingRow): readonly string[] | undefined =>
  row.kind === "own"
    ? row.message.images?.map(({ mimeType, data }) => `data:${mimeType};base64,${data}`)
    : undefined;

const waitingReminder = (row: PendingRow): string | undefined =>
  row.kind === "queued" && row.input.origin === undefined
    ? parseScheduledInstruction(row.input.text)
    : undefined;

/** Its words as the chat shows them, with `[Image]` for each picture only the agent has: the queue has their number. */
function pendingText(row: PendingRow, asStored: boolean): string {
  if (row.kind === "own") return row.message.text;
  const { imageCount = 0 } = row.input;
  const text = waitingReminder(row) ?? (asStored ? row.input.rawText : undefined) ?? row.input.text;
  return `${text}${" [Image]".repeat(imageCount)}`.trimStart();
}

/** A message waiting to be read, as it will look once it is: a reminder as a reminder, the rest in a bubble. */
function PendingMessage({
  row,
  showStamp,
}: {
  readonly row: PendingRow;
  readonly showStamp: boolean;
}) {
  const phone = useMedia(PHONE_LAYOUT);
  const text = pendingText(row, showStamp);
  const stamp = row.input?.stamp;
  const origin = row.kind === "queued" ? row.input.origin : undefined;
  const shownStamp =
    showStamp && stamp !== undefined ? <MessageStamp stamp={stamp} type={origin?.type} /> : null;
  if (waitingReminder(row) !== undefined) {
    return (
      <article className="transcript-message transcript-message--scheduled">
        <ReminderLine text={text}>{shownStamp}</ReminderLine>
      </article>
    );
  }
  if (origin !== undefined) {
    return showStamp ? (
      <article className="transcript-message transcript-message--event">
        <SenderNames origin={origin} />
        {shownStamp}
        <MessageText text={text} />
      </article>
    ) : (
      <IncomingMessages origin={origin} actions={phone ? undefined : copyMessage(undefined)} />
    );
  }
  return (
    <article
      className={`transcript-message transcript-message--user${
        row.kind === "own" ? " transcript-message--sending" : ""
      }`}
    >
      <span className="visually-hidden">You</span>
      {shownStamp}
      {ownPictures(row)?.map((src, index) => (
        <img key={index} className="chat-thumbnail" src={src} alt={`Attachment ${index + 1}`} />
      ))}
      {text.length === 0 ? null : <MessageText text={text} />}
    </article>
  );
}

/** As long as its way out in `phone.css`. */
const HELD_LEAVE_MS = 200;
/** How long "Copied" shows before the message goes by itself. */
const HELD_NOTICE_MS = 700;
/** Between a lifted message and its menu. */
const HELD_GAP = 10;
/** How far an answer's bubble spreads past its text: it has none in the chat. */
const HELD_BUBBLE = 12;
/** Between the menu and the sides of the screen. */
const HELD_SIDE = 12;

const HELD_CLASS: Readonly<Record<HeldKind, string>> = {
  owner: "transcript-message--user",
  reply: "transcript-message--assistant",
  from: "transcript-message--from",
  neutral: "transcript-message--from transcript-message--neutral",
  notice: "transcript-message--assistant",
  stored: "transcript-message--from transcript-message--neutral",
};

function HeldMessage({
  text,
  kind,
  hue,
  images,
  from,
  readOnly,
  onClose,
  onQuote,
}: {
  readonly text: string;
  readonly kind: HeldKind;
  readonly hue: number | undefined;
  readonly images: readonly string[] | undefined;
  readonly from: DOMRect;
  readonly readOnly: boolean;
  readonly onClose: () => void;
  readonly onQuote: () => void;
}) {
  // A reply and a notice have no bubble in the chat: one spreads under them here.
  const plain = kind === "reply" || kind === "notice";
  const owner = kind === "owner";
  const ref = useRef<HTMLDivElement>(null);
  const previewRef = useRef<HTMLElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [notice, setNotice] = useState<string>();
  const botColors = useBotColors();
  const leaving = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const backdropPressed = useRef(false);
  const noticed = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const closeRef = useRef(onClose);
  useLayoutEffect(() => {
    closeRef.current = onClose;
  }, [onClose]);
  const close = (): void => {
    const layer = ref.current;
    if (layer === null || leaving.current !== undefined) return;
    layer.inert = true;
    layer.classList.remove("is-open");
    clearTimeout(noticed.current);
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    leaving.current = setTimeout(() => closeRef.current(), reduced ? 0 : HELD_LEAVE_MS);
  };
  useModalLayer(ref, close);
  useLayoutEffect(
    () => () => {
      clearTimeout(noticed.current);
      clearTimeout(leaving.current);
    },
    [],
  );
  // It stays where it is, moved only as far as its menu needs to fit under it.
  useLayoutEffect(() => {
    const layer = ref.current!;
    const preview = previewRef.current!;
    const menu = menuRef.current!;
    const place = () => {
      if (leaving.current !== undefined) return;
      // The layer starts below the top while an iPhone's keyboard has pushed the page.
      const spread = plain ? HELD_BUBBLE : 0;
      const start = from.top - layer.getBoundingClientRect().top - spread;
      // The layer's padding is what the status bar and the home indicator take (`phone.css`).
      const { paddingTop, paddingBottom } = getComputedStyle(layer);
      const first = Number.parseFloat(paddingTop) || 0;
      const menuLast =
        layer.clientHeight - (Number.parseFloat(paddingBottom) || 0) - menu.offsetHeight;
      const width = Math.min(from.width + 2 * spread, layer.clientWidth);
      preview.style.maxBlockSize = `${Math.max(0, menuLast - HELD_GAP - first)}px`;
      const previewLeft = Math.max(0, Math.min(from.left - spread, layer.clientWidth - width));
      preview.style.insetInlineStart = `${previewLeft}px`;
      preview.style.inlineSize = `${width}px`;
      const height = preview.offsetHeight;
      const top = Math.max(first, Math.min(start, menuLast - HELD_GAP - height));
      preview.style.insetBlockStart = `${top}px`;
      preview.style.setProperty("--from", `${start - top}px`);
      // With hardly any room, the menu covers the message's end rather than leave the screen.
      menu.style.insetBlockStart = `${Math.max(0, Math.min(top + height + HELD_GAP, menuLast))}px`;
      const left = owner ? from.right - menu.offsetWidth : from.left;
      const widest = layer.clientWidth - menu.offsetWidth - HELD_SIDE;
      menu.style.insetInlineStart = `${Math.max(HELD_SIDE, Math.min(left, widest))}px`;
    };
    place();
    void layer.offsetHeight;
    layer.classList.add("is-open");
    // Late image loads, a changed menu, or the iPhone keyboard moving the viewport can all move the safe bounds.
    const observer = new ResizeObserver(place);
    observer.observe(layer);
    observer.observe(preview);
    observer.observe(menu);
    window.addEventListener("resize", place);
    const viewport = window.visualViewport;
    viewport?.addEventListener("resize", place);
    viewport?.addEventListener("scroll", place);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", place);
      viewport?.removeEventListener("resize", place);
      viewport?.removeEventListener("scroll", place);
    };
  }, [owner, plain, from]);
  return createPortal(
    <div
      ref={ref}
      className="held-message-layer"
      {...botColors}
      role="dialog"
      aria-modal="true"
      aria-label="Message actions"
      tabIndex={-1}
      onPointerDownCapture={() => {
        backdropPressed.current = false;
      }}
    >
      <button
        type="button"
        className="held-message-backdrop"
        tabIndex={-1}
        aria-label="Close message actions"
        onPointerDown={() => {
          // Only a new press on the backdrop dismisses it, even after a long hold.
          backdropPressed.current = true;
        }}
        onPointerCancel={() => {
          backdropPressed.current = false;
        }}
        onClick={(event) => {
          if (backdropPressed.current || event.detail === 0) close();
          backdropPressed.current = false;
        }}
      />
      <article
        ref={previewRef}
        className={"held-message-preview transcript-message " + HELD_CLASS[kind]}
        {...botColorProps(hue)}
      >
        {images?.map((src, index) => (
          <img key={index} className="chat-thumbnail" src={src} alt={"Attachment " + (index + 1)} />
        ))}
        {text.length === 0 ? null : owner || kind === "stored" ? (
          <MessageText text={text} />
        ) : (
          <Markdown text={text} />
        )}
      </article>
      <div
        ref={menuRef}
        className={"held-message-menu phone-menu" + (owner ? " held-message-menu--end" : "")}
      >
        <button
          type="button"
          onClick={async () => {
            if (leaving.current !== undefined) return;
            try {
              await navigator.clipboard.writeText(text || "[Image]");
              if (leaving.current !== undefined || ref.current === null) return;
              setNotice("Copied");
              // A tap outside or Esc still puts it away sooner.
              clearTimeout(noticed.current);
              noticed.current = setTimeout(close, HELD_NOTICE_MS);
            } catch {
              if (leaving.current === undefined && ref.current !== null) setNotice("Couldn't copy");
            }
          }}
        >
          <span role="status">{notice ?? "Copy"}</span>
          {notice === "Copied" ? <CheckIcon /> : <CopyIcon />}
        </button>
        {readOnly ? null : (
          <button
            type="button"
            onClick={() => {
              if (leaving.current === undefined) onQuote();
            }}
          >
            Quote in reply
            <QuoteIcon />
          </button>
        )}
      </div>
    </div>,
    document.body,
  );
}

function compactionStatusText(compactions: ConversationSnapshot["compactions"]): string {
  return compactions.some(({ blocking }) => blocking)
    ? "Compacting context before responding…"
    : "Compacting context in the background…";
}

interface TranscriptListProps {
  readonly entries: readonly TranscriptEntry[];
  /** Missing ranges, each shown after the entry it follows. */
  readonly gaps?: readonly TranscriptGap[];
  readonly tools: readonly ToolProgress[];
  readonly runActive: boolean;
  readonly onFork?: (entryId: number) => void;
  readonly onFillGap?: (gap: TranscriptGap) => void;
  /** Nothing is running or on its way: the last reply's actions show without a hover. */
  readonly settled?: boolean;
  /** The agent's own names for its tools. */
  readonly options?: Options;
  /** The entry a search jumps to now: its messages are shown whole before the view scrolls there. */
  readonly jumpTo?: number;
  /**
   * The quiet chat (MIPI-129): leaves out system entries (prompt sections, tool changes), folds tool calls into one line
   * and drops the labels. Off, every entry shows as it is.
   */
  readonly hideSystem?: boolean;
}

export function TranscriptList({
  entries: allEntries,
  gaps = [],
  tools,
  runActive,
  onFork,
  onFillGap,
  hideSystem = false,
  settled = false,
  options,
  jumpTo,
}: TranscriptListProps) {
  const phone = useMedia(PHONE_LAYOUT);
  const entries = hideSystem ? allEntries.filter((entry) => entry.role !== "system") : allEntries;
  const { resultsByRequest, groupedResultIds } = correlateToolResults(entries);
  const changesOf = changesUnder(entries);
  // Shown under its answer, so it takes no place of its own.
  for (const { entryId } of changesOf.values()) groupedResultIds.add(entryId);
  const progress = new Map(tools.map((tool) => [tool.callId, tool]));
  const gapsAfter = new Map<number, TranscriptGap>(gaps.map((gap) => [gap.after, gap]));
  const checks = silentChecks(entries, options);
  const lastReply = settled ? entries.findLast(isReply)?.id : undefined;
  const seen = seenEntry(entries);
  const folds = hideSystem ? foldTools(entries, groupedResultIds, gapsAfter, sends) : undefined;

  return (
    <ol className="transcript-list">
      {entries.flatMap((entry) => {
        const gap = gapsAfter.get(entry.id);
        const changed = changesOf.get(entry.id);
        const rows = [
          transcriptRow(entry),
          ...(changed === undefined || saysNothing(entry) || !hasWarning(changed.data)
            ? []
            : [
                <li key={`changes-${changed.entryId}`}>
                  <details className="reminder-details">
                    <summary>
                      <ChangeRow warning text={changeTexts(changed.data.changes).maybe!} details />
                    </summary>
                    <ChangeDetails changes={changed.data.changes} />
                  </details>
                </li>,
              ]),
        ];
        return gap === undefined
          ? rows
          : [
              ...rows,
              <li key={`gap-${gap.after}`}>
                <button
                  className="text-button transcript-load"
                  type="button"
                  onClick={() => onFillGap?.(gap)}
                >
                  Load missing messages
                </button>
              </li>,
            ];
      })}
    </ol>
  );

  /** The message a call sent, by its own words, once its result says that it was admitted. */
  function sentBy(turn: TranscriptEntry, call: TranscriptToolCall) {
    const done = resultsByRequest.get(turn.id)?.get(call.callId)?.toolResult;
    const to = done === undefined || done.isError ? undefined : sentTo(done.details);
    const text = sentText(call);
    return to === undefined || text === undefined ? undefined : { to, text };
  }

  function sends(turn: TranscriptEntry): boolean {
    return (turn.toolCalls ?? []).some((call) => sentBy(turn, call) !== undefined);
  }

  /** What a row's calls show, in the order they were made: lines of steps, and the messages sent between them. */
  function turnParts(fold: readonly TranscriptEntry[]): readonly TurnPart[] {
    const parts: TurnPart[] = [];
    const add = (step: ToolStep): void => {
      const last = parts.at(-1);
      if (last?.kind === "steps") last.steps.push(step);
      else parts.push({ kind: "steps", steps: [step] });
    };
    for (const turn of fold) {
      if (turn.toolResult !== undefined) {
        add({
          key: `${turn.id}`,
          call: withService(
            { name: turn.toolResult.name, args: undefined },
            serviceIn(turn.toolResult.details),
          ),
          status: toolStatus(turn, undefined, false),
          output: turn.text,
          result: turn,
        });
      }
      for (const call of turn.toolCalls ?? []) {
        const message = sentBy(turn, call);
        // Making a cobot is a step of its own, before the task it was given.
        if (message === undefined || call.name === CREATE_COBOT) {
          const result = resultsByRequest.get(turn.id)?.get(call.callId);
          const running = progress.get(call.callId);
          add({
            key: `${turn.id}-${call.callId}`,
            call: withService(call, serviceIn(result?.toolResult?.details)),
            status: toolStatus(result, running, runActive),
            output: result?.text ?? running?.output,
            result,
          });
        }
        if (message !== undefined) {
          parts.push({ kind: "sent", callId: call.callId, turn, ...message });
        }
      }
    }
    return parts;
  }

  /** What stayed failed in a check whose answer told nothing of it. */
  function failedQuietly({ id }: TranscriptEntry): readonly string[] {
    const failures = checks.get(id)?.failures ?? [];
    const changes = changesOf.get(id)?.data.changes ?? [];
    return failureLines(
      failures.flatMap(({ call, text, unknown }) =>
        unknown && toldAsUncertain(call, changes) ? [] : [text],
      ),
    );
  }

  /**
   * When the reminder that `subject` names came, for what stands at `id`. Only from the same run: past a gap or an earlier
   * answer, a repeating reminder's last time would pass for this one.
   */
  function cameAt(subject: string, id: number): number | undefined {
    for (const one of entries.toReversed()) {
      if (one.id >= id) continue;
      if (gapsAfter.has(one.id) || one.role === "compaction" || one.role === "reset")
        return undefined;
      if (one.role === "scheduled" && subject.includes(reminderSubject(one.text))) {
        return one.timestamp;
      }
      if (one.role === "assistant" && one.ended === undefined && !one.toolCalls?.length) {
        return undefined;
      }
    }
    return undefined;
  }

  function transcriptRow(entry: TranscriptEntry) {
    if (groupedResultIds.has(entry.id)) return null;

    // An answer that told nothing, though there was something to tell: the card stands in for it.
    const data = changesOf.get(entry.id)?.data;
    const failed = failedQuietly(entry);
    if (failed.length > 0 || (data !== undefined && saysNothing(entry))) {
      const subject = data?.subject ?? checks.get(entry.id)?.subject ?? "";
      return (
        <li key={entry.id} data-entry-id={entry.id}>
          <ChangeCard
            subject={subject}
            changes={data?.changes ?? []}
            failed={failed}
            timestamp={cameAt(subject, entry.id) ?? entry.timestamp}
          />
        </li>
      );
    }

    const fold = folds?.get(entry.id);
    if (fold === "folded") return null;
    if (fold !== undefined) {
      return (
        <li className="transcript-turn" key={entry.id} data-entry-id={entry.id}>
          {entry.toolCalls !== undefined && entry.text.length > 0 ? (
            <QuietMessage entry={entry} />
          ) : null}
          {turnParts(fold).map((part) =>
            part.kind === "steps" ? (
              <ToolFold key={part.steps[0]!.key} options={options} steps={part.steps} />
            ) : (
              <SentMessage
                key={`sent-${part.callId}`}
                from={chatSender(part.turn.conversationId)}
                to={part.to}
                callId={part.callId}
                text={part.text}
                open={entry.id === jumpTo}
                title={timeOf(part.turn)}
                actions={phone ? undefined : copyMessage(dateOf(part.turn))}
              />
            ),
          )}
        </li>
      );
    }

    if (entry.toolCalls !== undefined && entry.toolCalls.length > 0) {
      const results = resultsByRequest.get(entry.id);
      return (
        <li className="transcript-turn" key={entry.id} data-entry-id={entry.id}>
          {entry.text.length > 0 ? (
            <TranscriptMessage
              entry={entry}
              showStamp={!hideSystem}
              onFork={onFork === undefined ? undefined : () => onFork(entry.id)}
            />
          ) : (
            <ToolRequest
              entry={entry}
              onFork={onFork === undefined ? undefined : () => onFork(entry.id)}
            />
          )}
          <ol className="tool-executions" aria-label="Tool calls">
            {entry.toolCalls.map((call) => (
              <li key={call.callId}>
                <ToolExecution
                  call={call}
                  progress={progress.get(call.callId)}
                  result={results?.get(call.callId)}
                  runActive={runActive}
                />
              </li>
            ))}
          </ol>
        </li>
      );
    }

    if (checks.get(entry.id)?.failures.length === 0 && isNoSend(entry.text)) {
      return (
        <li key={entry.id} data-entry-id={entry.id}>
          <p className="transcript-quiet" title={`Entry (id: ${entry.id}): NO_SEND`}>
            Nothing to report
          </p>
        </li>
      );
    }

    if (entry.toolResult !== undefined) {
      return (
        <li key={entry.id} data-entry-id={entry.id}>
          <ToolExecution
            call={{
              callId: entry.toolResult.callId,
              name: entry.toolResult.name,
              args: {},
            }}
            result={entry}
            runActive={false}
            showArguments={false}
          />
        </li>
      );
    }

    if (entry.changes !== undefined) {
      return (
        <li key={entry.id} data-entry-id={entry.id}>
          <ChangeCard
            subject={entry.changes.subject}
            changes={entry.changes.changes}
            timestamp={cameAt(entry.changes.subject, entry.id)}
          />
        </li>
      );
    }

    // Stopped before it said anything: "Stopped" under the chat is enough.
    if (hideSystem && entry.ended === "stopped") return null;

    if (hideSystem) {
      return (
        <li key={entry.id} data-entry-id={entry.id}>
          <QuietMessage
            entry={entry}
            last={entry.id === lastReply}
            open={entry.id === jumpTo}
            onFork={onFork === undefined ? undefined : () => onFork(entry.id)}
          />
          {entry.id === seen ? <Seen /> : null}
        </li>
      );
    }

    return (
      <li key={entry.id} data-entry-id={entry.id}>
        <TranscriptMessage
          entry={entry}
          showStamp={!hideSystem}
          onFork={onFork === undefined ? undefined : () => onFork(entry.id)}
        />
        {entry.id === seen ? <Seen /> : null}
      </li>
    );
  }
}

const hasWarning = ({ changes }: ChangeEntryData): boolean =>
  changes.some(({ outcome }) => outcome === "uncertain");

/** The word that opens the details, in the summary it ends. */
const DetailsWord = () => <span className="reminder-details-word">Details</span>;

/** One thing MiPi says of a reminder's changes, in its own words. */
function ChangeRow({
  text,
  warning = false,
  details = false,
}: {
  readonly text: string;
  readonly warning?: boolean;
  /** It is a summary, and opens the details. */
  readonly details?: boolean;
}) {
  return (
    <span className={`reminder-change${warning ? " reminder-change--warning" : ""}`}>
      {warning ? <WarningIcon /> : <CheckIcon />}
      <span>
        {text}
        {details ? (
          <>
            {" "}
            <DetailsWord />
          </>
        ) : null}
      </span>
    </span>
  );
}

/** What was changed, a row for each kind: short, where the tool row above has each call's whole answer. */
function ChangeDetails({ changes }: { readonly changes: ChangeEntryData["changes"] }) {
  return (
    <ul>
      {changeDetails(changes).map((row, index) => (
        <li key={index}>{row}</li>
      ))}
    </ul>
  );
}

/** What came of a reminder whose bot said nothing of it (MIPI-241). */
function ChangeCard({
  subject,
  changes,
  failed = [],
  timestamp,
}: {
  readonly subject: string;
  readonly changes: ChangeEntryData["changes"];
  /** A sentence for each thing that failed. */
  readonly failed?: readonly string[];
  readonly timestamp: number | undefined;
}) {
  const { made, maybe } = changeTexts(changes);
  const name = (
    <>
      <span>{subjectNames(subject)}</span>
      {timestamp === undefined ? null : <LineTime timestamp={timestamp} />}
    </>
  );
  return (
    <article className="reminder-card">
      {made === undefined ? null : <ChangeRow text={made} />}
      {maybe === undefined ? null : <ChangeRow warning text={maybe} />}
      {failed.map((text) => (
        <ChangeRow key={text} warning text={text} />
      ))}
      {changes.length === 0 ? (
        <span className="reminder-card-name">{name}</span>
      ) : (
        <details className="reminder-details">
          <summary className="reminder-card-name">
            {name}
            <span className="reminder-time">
              {" · "}
              <DetailsWord />
            </span>
          </summary>
          <ChangeDetails changes={changes} />
        </details>
      )}
    </article>
  );
}

/** " · 7:41 PM", after a name that may be cut. */
function LineTime({ timestamp }: { readonly timestamp: number }) {
  return (
    <span className="reminder-time">
      {" · "}
      <MessageTime timestamp={new Date(timestamp)} />
    </span>
  );
}

/** Far more than one line shows. */
const MAX_REMINDER_LINE = 300;

/** A reminder's own message, as one line that opens its full instructions (MIPI-241). */
function ReminderLine({
  text,
  timestamp,
  children,
}: {
  readonly text: string;
  readonly timestamp?: number;
  /** Shown above the instructions, once open. */
  readonly children?: ReactNode;
}) {
  return (
    <details className="reminder-line">
      <summary>
        <ClockIcon />
        <span className="visually-hidden">Reminder: </span>
        <span className="reminder-name">
          {text.trim().replace(/\s+/g, " ").slice(0, MAX_REMINDER_LINE)}
        </span>
        {timestamp === undefined ? null : <LineTime timestamp={timestamp} />}
      </summary>
      <div className="reminder-text">
        {children}
        <MessageText text={text} />
      </div>
    </details>
  );
}

/** Beside the message, never in it: Copy and Quote take the message alone. */
function Seen() {
  return <p className="message-seen">Seen</p>;
}

/** An answer with nothing in it for the owner: `NO_SEND`, or no text. One that failed or was stopped says so itself. */
const saysNothing = ({ role, text, toolCalls, ended }: TranscriptEntry): boolean =>
  role === "assistant" &&
  ended === undefined &&
  (toolCalls ?? []).length === 0 &&
  (isNoSend(text) || visibleAnswer(text) === "");

type FailedStep = {
  readonly call: ToolAttempt;
  /** What failed, as a sentence. */
  readonly text: string;
  /** Nobody knows whether it did its work. */
  readonly unknown: boolean;
};

export type SilentCheck = {
  /** The calls that stayed failed, a sentence each. One that a later round's call fixed doesn't count, as in core. */
  readonly failures: readonly FailedStep[];
  /** The reminders it answered, by name. */
  readonly subject: string;
};

/**
 * Scheduled checks whose answer says nothing (`saysNothing`), by that answer. With no failure, a `NO_SEND` is shown
 * muted (M6), as the Telegram door sends nothing for it. With one, the chat says that something didn't work, as
 * Telegram does (MIPI-240). Only when every input since the last answer was scheduled; otherwise the raw answer stays
 * visible. Failures are judged as core does (`RoundBudget`, MIPI-239).
 */
export function silentChecks(
  entries: readonly TranscriptEntry[],
  options?: Options,
): ReadonlyMap<number, SilentCheck> {
  const checks = new Map<number, SilentCheck>();
  let inputs: TranscriptEntry[] = [];
  let failures: Array<{
    readonly attempt: ToolAttempt | undefined;
    readonly round: number;
    readonly step: FailedStep;
  }> = [];
  let round = 0;
  let calls = new Map<string, ToolAttempt>();
  const settle = () => {
    inputs = [];
    failures = [];
    // A provider may use a call's id again in the next turn.
    calls = new Map();
  };
  for (const entry of entries) {
    switch (entry.role) {
      case "user":
      case "scheduled":
        inputs.push(entry);
        break;
      case "tool": {
        if (entry.toolResult === undefined) break;
        const attempt = calls.get(entry.toolResult.callId);
        if (entry.toolResult.isError) {
          const { name, details } = entry.toolResult;
          const call = withService(attempt ?? { name, args: undefined }, serviceIn(details));
          // The client keeps Pi Durable's own word on a call apart from what the tool said.
          const said = entry.text.trim() || `<harness>${entry.diagnostics?.[0]?.message ?? ""}`;
          const text = failedCall(call, said, toolName(name, options));
          const unknown = outcomeUnknown(details, entry.diagnostics);
          failures.push({ attempt, round, step: { call, text, unknown } });
        } else if (attempt !== undefined) {
          const now = round;
          failures = failures.filter(
            (failure) =>
              failure.round === now ||
              failure.attempt === undefined ||
              !fixes(attempt, failure.attempt),
          );
        }
        break;
      }
      case "assistant":
        if (entry.toolCalls !== undefined && entry.toolCalls.length > 0) {
          round += 1;
          calls = new Map(
            entry.toolCalls.map(({ callId, name, args }) => [callId, { name, args }]),
          );
          break;
        }
        if (
          saysNothing(entry) &&
          inputs.length > 0 &&
          inputs.every(({ role }) => role === "scheduled")
        ) {
          checks.set(entry.id, {
            failures: failures.map(({ step }) => step),
            subject: inputs.map(({ text }) => reminderSubject(text)).join(", "),
          });
        }
        settle();
        break;
      case "compaction":
      case "reset":
        // What came before is summarised or gone; judge only what follows.
        settle();
        break;
      case "system":
      case "event":
        break;
      default: {
        const _: never = entry.role;
        return _;
      }
    }
  }
  return checks;
}

/**
 * What reminders changed (MIPI-236), by the answer it goes under. The entry comes after its answer, and the next run may
 * have begun in between, so the answer is found by its id and never by its place. One whose answer isn't loaded stays
 * where it is, and says which reminder it was.
 */
export function changesUnder(
  entries: readonly TranscriptEntry[],
): ReadonlyMap<number, { readonly entryId: number; readonly data: ChangeEntryData }> {
  const answers = new Set(entries.flatMap(({ id, role }) => (role === "assistant" ? [id] : [])));
  const under = new Map<number, { entryId: number; data: ChangeEntryData }>();
  for (const { id, changes } of entries) {
    if (changes?.answer === undefined || !answers.has(changes.answer)) continue;
    under.set(changes.answer, { entryId: id, data: changes });
  }
  return under;
}

function correlateToolResults(entries: readonly TranscriptEntry[]): {
  readonly resultsByRequest: ReadonlyMap<number, ReadonlyMap<string, TranscriptEntry>>;
  readonly groupedResultIds: Set<number>;
} {
  const pending = new Map<string, number[]>();
  const resultsByRequest = new Map<number, Map<string, TranscriptEntry>>();
  const groupedResultIds = new Set<number>();

  for (const entry of entries) {
    for (const call of entry.toolCalls ?? []) {
      const requests = pending.get(call.callId) ?? [];
      requests.push(entry.id);
      pending.set(call.callId, requests);
    }
    if (entry.toolResult === undefined) continue;

    const requests = pending.get(entry.toolResult.callId);
    const requestId = requests?.shift();
    if (requestId === undefined) continue;
    const results = resultsByRequest.get(requestId) ?? new Map<string, TranscriptEntry>();
    results.set(entry.toolResult.callId, entry);
    resultsByRequest.set(requestId, results);
    groupedResultIds.add(entry.id);
    if (requests?.length === 0) pending.delete(entry.toolResult.callId);
  }

  return { resultsByRequest, groupedResultIds };
}

interface ToolExecutionProps {
  readonly call: TranscriptToolCall;
  readonly progress?: ToolProgress;
  readonly result?: TranscriptEntry;
  readonly runActive: boolean;
  readonly showArguments?: boolean;
}

type ToolDisplayStatus = "waiting" | "running" | "completed" | "failed" | "missing";

function toolStatus(
  result: TranscriptEntry | undefined,
  progress: ToolProgress | undefined,
  runActive: boolean,
): ToolDisplayStatus {
  if (result?.toolResult !== undefined) return result.toolResult.isError ? "failed" : "completed";
  const state = progress?.status;
  switch (state) {
    case "running":
    case "waiting":
    case "sleeping":
      return "running";
    case "done":
      return "completed";
    case "pending":
    case undefined:
      return runActive ? "waiting" : "missing";
    default: {
      const _: never = state;
      return _;
    }
  }
}

/** A reply to the owner, as opposed to what the model says on the way to a tool. */
const isReply = ({ role, text, toolCalls, ended }: TranscriptEntry): boolean =>
  role === "assistant" && ended === undefined && text.length > 0 && (toolCalls ?? []).length === 0;

/**
 * Which entries' tool calls share a line in the quiet chat: a turn with calls, then every turn after it that only calls
 * more tools. The first maps to them all, the rest to `folded`. A gap in the transcript ends a line. A turn that sent
 * a message has a row of its own, where a search can jump and a long press finds it.
 */
function foldTools(
  entries: readonly TranscriptEntry[],
  groupedResultIds: ReadonlySet<number>,
  gapsAfter: ReadonlyMap<number, TranscriptGap>,
  sends: (turn: TranscriptEntry) => boolean,
): ReadonlyMap<number, readonly TranscriptEntry[] | "folded"> {
  const folds = new Map<number, TranscriptEntry[] | "folded">();
  let open: TranscriptEntry[] | undefined;
  for (const entry of entries) {
    if (!groupedResultIds.has(entry.id)) {
      const calls = (entry.toolCalls ?? []).length > 0;
      if (!calls && entry.toolResult === undefined) open = undefined;
      else if (open !== undefined && (!calls || entry.text.length === 0) && !sends(entry)) {
        open.push(entry);
        folds.set(entry.id, "folded");
      } else {
        open = [entry];
        folds.set(entry.id, open);
      }
    }
    if (gapsAfter.has(entry.id)) open = undefined;
  }
  return folds;
}

const CREATE_COBOT = "create_cobot";

/** The words of a message a call sends, as the bot wrote them. */
function sentText(call: TranscriptToolCall | undefined): string | undefined {
  const text = call?.args[call.name === CREATE_COBOT ? "task" : "text"];
  return typeof text === "string" && text.trim() !== "" ? text : undefined;
}

/** The bot whose chat this is, as the sender of what it sent. Its name is looked up. */
const chatSender = (conversationId: number): MessageSender => ({
  name: "This bot",
  conversationId,
});

const dateOf = ({ timestamp }: TranscriptEntry): Date | undefined =>
  timestamp === undefined ? undefined : new Date(timestamp);

const timeOf = (entry: TranscriptEntry): string | undefined => {
  const date = dateOf(entry);
  return date === undefined ? undefined : formatAbsoluteTime(date);
};

/** One line of tool steps, or a message sent to another bot. */
type TurnPart =
  | { readonly kind: "steps"; readonly steps: ToolStep[] }
  | {
      readonly kind: "sent";
      readonly callId: string;
      /** The turn that sent it. */
      readonly turn: TranscriptEntry;
      readonly to: MessageSender;
      readonly text: string;
    };

interface ToolStep {
  readonly key: string;
  readonly call: ToolAttempt;
  readonly status: ToolDisplayStatus;
  readonly output: string | undefined;
  readonly result: TranscriptEntry | undefined;
}

/** What a step used: the service by its own name, or the tool. */
const stepName = (call: ToolAttempt, options: Options | undefined): string => {
  const service = plugCallOf(call)?.service;
  return service === undefined || service === UNNAMED
    ? toolName(call.name, options)
    : `Use ${service}`;
};

/** What a step asked a service for: " · workitem_comment: create". */
const askedFor = (call: ToolAttempt): string => {
  const { tool, action } = plugCallOf(call) ?? {};
  if (tool === undefined) return "";
  return ` · ${tool}${action === undefined ? "" : `: ${action}`}`;
};

/** Tool calls as one quiet line: what was used, by plain name, and whether it worked. Open, each call's result. */
function ToolFold({
  steps,
  options,
}: {
  readonly steps: readonly ToolStep[];
  readonly options: Options | undefined;
}) {
  const counts = new Map<string, number>();
  for (const { call } of steps) {
    const label = stepName(call, options);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const has = (...statuses: ToolDisplayStatus[]) =>
    steps.some(({ status }) => statuses.includes(status));
  const running = has("running", "waiting");
  const problem = running
    ? undefined
    : has("failed")
      ? steps.length === 1
        ? "failed"
        : "some failed"
      : has("missing")
        ? "stopped"
        : undefined;
  return (
    <details className="tool-fold">
      <summary aria-busy={running}>
        {running ? (
          <span className="thinking-dot" aria-hidden="true" />
        ) : problem === undefined ? (
          <CheckIcon />
        ) : (
          <CloseIcon />
        )}
        <span>
          {[...counts]
            .map(([label, count]) => (count === 1 ? label : `${label} (${count})`))
            .join(", ")}
          {problem === undefined ? "" : ` · ${problem}`}
        </span>
        <ChevronIcon />
      </summary>
      <ul>
        {steps.map(({ key, call, status, output, result }) => (
          <li key={key}>
            <strong>{stepName(call, options)}</strong>
            {askedFor(call)} · {toolStatusLabel[status]}
            {result === undefined ? null : <Pictures entry={result} />}
            {output === undefined || output.trim().length === 0 ? null : (
              <ToolOutput
                text={call.name === PLUG_CALL ? plugOutput(output) : output}
                open={false}
              />
            )}
          </li>
        ))}
      </ul>
    </details>
  );
}

/** The Copy under another sender's message, as a reply has. */
const copyMessage = (timestamp: Date | undefined) => (text: string) => (
  <MessageActions
    label="Copy message"
    text={text}
    timestamp={timestamp}
    last={false}
    onFork={undefined}
  />
);

/** Who sent an entry, as the chat names them. */
function SenderNames({ origin }: { readonly origin: MessageOrigin }) {
  const senders = useContext(SendersContext);
  return (
    <strong>{origin.parts.map(({ from }) => shownSender(from, senders).name).join(", ")}</strong>
  );
}

/** A message in the quiet chat: the owner's in a bubble, a reply as plain text with its actions under it. */
function QuietMessage({
  entry,
  last = false,
  open = false,
  onFork,
}: {
  readonly entry: TranscriptEntry;
  readonly last?: boolean;
  /** A search jumps here: a long message from another sender is shown whole. */
  readonly open?: boolean;
  readonly onFork?: () => void;
}) {
  const phone = useMedia(PHONE_LAYOUT);
  const timestamp = entry.timestamp === undefined ? undefined : new Date(entry.timestamp);
  const time = timestamp === undefined ? undefined : formatAbsoluteTime(timestamp);
  switch (entry.role) {
    case "user":
      if (entry.origin !== undefined) {
        return (
          <IncomingMessages
            origin={entry.origin}
            open={open}
            title={time}
            actions={phone ? undefined : copyMessage(timestamp)}
          />
        );
      }
      return (
        <article className="transcript-message transcript-message--user" title={time}>
          <span className="visually-hidden">You</span>
          <Pictures entry={entry} /> <EntryText entry={entry} />
        </article>
      );
    case "assistant":
      if (entry.ended === "failed") {
        return (
          <p className="transcript-error" role="alert" title={entry.text}>
            The reply failed: {readableError(entry.text)}
          </p>
        );
      }
      return (
        <article className="transcript-message transcript-message--assistant">
          <span className="visually-hidden">Assistant</span>
          <Markdown text={entry.text} />
          {entry.diagnostics === undefined ? null : <Diagnostics diagnostics={entry.diagnostics} />}
          {isReply(entry) && (!phone || last) ? (
            <MessageActions
              text={entry.text}
              timestamp={timestamp}
              last={last}
              onFork={entry.canFork ? onFork : undefined}
            />
          ) : null}
        </article>
      );
    case "compaction":
      return (
        <details className="tool-fold">
          <summary>
            <span>Earlier messages were summarised</span>
            <ChevronIcon />
          </summary>
          <Markdown text={entry.text} />
        </details>
      );
    case "system":
    case "tool":
    case "scheduled":
    case "reset":
    case "event":
      return <TranscriptMessage entry={entry} />;
    default: {
      const _: never = entry.role;
      return _;
    }
  }
}

/** Copy (and fork), with the time. Always there on the last reply; on an older one, on hover or focus. */
function MessageActions({
  label = "Copy reply",
  text,
  timestamp,
  last,
  onFork,
}: {
  readonly label?: string;
  readonly text: string;
  readonly timestamp: Date | undefined;
  readonly last: boolean;
  readonly onFork: (() => void) | undefined;
}) {
  const [copied, setCopied] = useState<string>();
  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied("Copied");
    } catch {
      setCopied("Couldn't copy");
    }
  };
  return (
    <footer className={last ? "message-actions message-actions--last" : "message-actions"}>
      <button
        className="icon-button"
        type="button"
        aria-label={label}
        title="Copy"
        onClick={() => void copy()}
        onBlur={() => setCopied(undefined)}
      >
        <CopyIcon />
      </button>
      {onFork === undefined ? null : <ForkAction onFork={onFork} />}
      {timestamp === undefined ? null : <MessageTime timestamp={timestamp} />}
      <span role="status">{copied}</span>
    </footer>
  );
}

function ToolExecution({
  call,
  progress,
  result,
  runActive,
  showArguments = true,
}: ToolExecutionProps) {
  const committed = result?.toolResult;
  const status = toolStatus(result, progress, runActive);
  const output = result?.text ?? progress?.output;
  const details = committed?.details ?? progress?.details;
  const diagnostics = result?.diagnostics ?? progress?.diagnostics;
  const timestamp = result?.timestamp === undefined ? undefined : new Date(result.timestamp);

  return (
    <article
      className={`tool-execution tool-execution--${status}`}
      aria-busy={status === "waiting" || status === "running"}
    >
      <header>
        <strong>{call.name}</strong>
        <span className="tool-status">{toolStatusLabel[status]}</span>
        {timestamp === undefined ? null : <MessageTime timestamp={timestamp} />}
      </header>
      {showArguments ? (
        <details>
          <summary>Arguments</summary>
          <pre>{JSON.stringify(call.args, null, 2)}</pre>
        </details>
      ) : null}
      {result === undefined ? null : <Pictures entry={result} />}
      {output === undefined || output.length === 0 ? null : (
        <ToolOutput text={output} details={details} open={status === "failed"} />
      )}
      {details === undefined ? null : (
        <details>
          <summary>Details</summary>
          <pre>{JSON.stringify(details, null, 2)}</pre>
        </details>
      )}
      {committed?.nestedCalls === undefined ? null : (
        <details>
          <summary>Nested tool calls</summary>
          <pre>{JSON.stringify(committed.nestedCalls, null, 2)}</pre>
        </details>
      )}
      {diagnostics === undefined || diagnostics.length === 0 ? null : (
        <Diagnostics diagnostics={diagnostics} />
      )}
    </article>
  );
}

const toolStatusLabel: Record<ToolDisplayStatus, string> = {
  waiting: "Waiting",
  running: "Running",
  completed: "Completed",
  failed: "Failed",
  missing: "No result",
};

/** Roles whose text is the model's own markdown, shown formatted; everything else is shown as written. */
const formattedRoles: ReadonlySet<TranscriptEntry["role"]> = new Set(["assistant", "compaction"]);

/** Past these, a tool's output starts collapsed: a fetched page can be 50,000 characters. */
export const TOOL_OUTPUT_OPEN_CHARS = 600;
export const TOOL_OUTPUT_OPEN_LINES = 12;

/**
 * A tool's output: shown as written, and collapsed behind a one-line summary when it is long, unless `open` (a
 * failure, so it shows at once). The summary names what the output is about (a fetched page's URL from the tool's
 * details) and how long it is.
 */
export function ToolOutput({
  text,
  details,
  open,
}: {
  readonly text: string;
  readonly details?: unknown;
  readonly open: boolean;
}) {
  const long =
    text.length > TOOL_OUTPUT_OPEN_CHARS || text.split("\n").length > TOOL_OUTPUT_OPEN_LINES;
  if (!long || open) return <MessageText text={text} />;
  // `in` on the tool's own `details` (unknown on the wire): `web_fetch` puts the page's URL there.
  const url =
    typeof details === "object" &&
    details !== null &&
    "url" in details &&
    typeof details.url === "string" &&
    details.url.trim().length > 0
      ? details.url.trim()
      : undefined;
  const firstLine = (text.split("\n").find((line) => line.trim().length > 0) ?? "").trim();
  const subject = url ?? (firstLine.length > 80 ? `${firstLine.slice(0, 79)}…` : firstLine);
  return (
    <details className="tool-output">
      <summary>
        {/* Blank output (all whitespace) has no line to name it by. */}
        {subject.length === 0 ? "Output" : subject} · {text.length.toLocaleString("en-US")}{" "}
        characters
      </summary>
      <MessageText text={text} />
    </details>
  );
}

const roleLabel: Record<TranscriptEntry["role"], string> = {
  user: "User",
  assistant: "Assistant",
  system: "System",
  tool: "Tool",
  scheduled: "Scheduled",
  compaction: "Context summary",
  reset: "Context reset",
  event: "Event",
};

function ToolRequest({
  entry,
  onFork,
}: {
  readonly entry: TranscriptEntry;
  readonly onFork?: () => void;
}) {
  const timestamp = entry.timestamp === undefined ? undefined : new Date(entry.timestamp);

  return (
    <article className="transcript-message transcript-message--assistant transcript-message--tool-request">
      <header>
        <EntryTitle
          entryId={entry.id}
          label="Assistant"
          detail="Tool request"
          timestamp={timestamp}
        />
        {onFork === undefined ? null : <ForkAction onFork={onFork} />}
      </header>
    </article>
  );
}

export function TranscriptMessage({
  entry,
  onFork,
  showStamp = false,
}: {
  readonly entry: TranscriptEntry;
  readonly onFork?: () => void;
  /** With the system entries shown: who sent a user message and when, as the model read it (COD-248). */
  readonly showStamp?: boolean;
}) {
  const timestamp = entry.timestamp === undefined ? undefined : new Date(entry.timestamp);
  const stamp =
    showStamp && entry.stamp !== undefined ? (
      <MessageStamp stamp={entry.stamp} type={entry.origin?.type} />
    ) : null;

  if (entry.role === "scheduled") {
    return (
      <article
        className="transcript-message transcript-message--scheduled"
        title={`Entry (id: ${entry.id})`}
      >
        <ReminderLine text={entry.text} timestamp={entry.timestamp}>
          {stamp}
        </ReminderLine>
      </article>
    );
  }
  return (
    <article
      className={`transcript-message transcript-message--${
        // Never in the owner's bubble: what was stored, tags and all.
        entry.origin === undefined ? entry.role : "event"
      }`}
    >
      <header>
        <EntryTitle
          entryId={entry.id}
          label={
            entry.origin === undefined ? (
              roleLabel[entry.role]
            ) : (
              <SenderNames origin={entry.origin} />
            )
          }
          timestamp={timestamp}
        />
        {!entry.canFork || onFork === undefined ? null : <ForkAction onFork={onFork} />}
      </header>
      {stamp}
      <Pictures entry={entry} />
      {formattedRoles.has(entry.role) ? (
        <Markdown text={entry.text} />
      ) : (
        <EntryText entry={entry} />
      )}
      {entry.diagnostics === undefined ? null : <Diagnostics diagnostics={entry.diagnostics} />}
    </article>
  );
}

function EntryTitle({
  entryId,
  label,
  detail,
  timestamp,
}: {
  readonly entryId: number;
  readonly label: ReactNode;
  readonly detail?: string;
  readonly timestamp?: Date;
}) {
  return (
    <div className="transcript-message-title" title={`Entry (id: ${entryId})`}>
      <strong>{label}</strong>
      {detail === undefined ? null : <span>{detail}</span>}
      {timestamp === undefined ? null : <MessageTime timestamp={timestamp} />}
    </div>
  );
}

function ForkAction({ onFork }: { readonly onFork: () => void }) {
  return (
    <button
      className="text-button transcript-fork"
      type="button"
      aria-label="Fork from this entry"
      onClick={onFork}
    >
      Fork
    </button>
  );
}

function MessageTime({ timestamp }: { readonly timestamp: Date }) {
  return (
    <time dateTime={timestamp.toISOString()} title={formatAbsoluteTime(timestamp)}>
      {formatMessageTime(timestamp)}
    </time>
  );
}

export function Diagnostics({ diagnostics }: { readonly diagnostics: readonly ToolDiagnostic[] }) {
  return (
    <ul className="diagnostics">
      {diagnostics.map((diagnostic, index) => (
        <li key={`${diagnostic.code ?? "diagnostic"}-${index}`}>
          <strong>{capitalize(diagnostic.severity)}</strong>: {diagnostic.message}
        </li>
      ))}
    </ul>
  );
}

/** `jerome · Fri, Nov 27, 2026, 16:32 CST`: the stamp the model read, shown as a quiet line above the message. */
export function MessageStamp({
  stamp,
  type,
}: {
  readonly stamp: Stamp;
  /** What kind of message another sender's is (`work`, `reply`). */
  readonly type?: string | undefined;
}) {
  return (
    <p className="message-stamp">
      {stamp.speaker} · {stamp.time}
      {type === undefined ? "" : ` · ${type}`}
    </p>
  );
}

export function MessageText({ text }: { readonly text: string }) {
  const paragraphs = text.split(/\n{2,}/);
  return (
    <>
      {paragraphs.map((paragraph, index) => (
        <p key={index}>{paragraph}</p>
      ))}
    </>
  );
}

const formatMessageTime = (timestamp: Date): string => {
  const now = new Date();
  const isToday =
    timestamp.getDate() === now.getDate() &&
    timestamp.getMonth() === now.getMonth() &&
    timestamp.getFullYear() === now.getFullYear();
  return timestamp.toLocaleString(undefined, {
    ...(isToday ? {} : { month: "short", day: "numeric" }),
    hour: "numeric",
    minute: "2-digit",
  });
};

const formatAbsoluteTime = (timestamp: Date): string =>
  timestamp.toLocaleString(undefined, {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
  });

const capitalize = (value: string): string =>
  value.length === 0 ? value : value[0].toUpperCase() + value.slice(1);

function EntryText({ entry }: { entry: TranscriptEntry }) {
  const text = entry.caption ?? entry.rawText ?? entry.text;
  return text ? <MessageText text={text} /> : null;
}

function Pictures({ entry }: { entry: TranscriptEntry }) {
  return entry.images?.map((src, index) => (
    <span key={src}>
      <button
        className="chat-picture"
        type="button"
        aria-label={"Open image " + (index + 1)}
        onClick={(event) => {
          const dialog = event.currentTarget.nextElementSibling as HTMLDialogElement;
          const image = dialog.querySelector("img")!;
          image.src = src;
          dialog.showModal();
        }}
      >
        <img
          loading="lazy"
          src={src}
          alt={"Attachment " + (index + 1)}
          className="chat-thumbnail"
        />
      </button>
      <dialog
        className="chat-viewer"
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.stopPropagation();
            event.preventDefault();
            event.currentTarget.close();
          }
        }}
        onClick={(event) => {
          if (event.target === event.currentTarget) event.currentTarget.close();
        }}
        onClose={(event) => event.currentTarget.querySelector("img")?.removeAttribute("src")}
      >
        <button
          type="button"
          autoFocus
          onClick={(event) => event.currentTarget.closest("dialog")?.close()}
        >
          Close
        </button>
        <img alt={"Attachment " + (index + 1)} />
      </dialog>
    </span>
  ));
}
