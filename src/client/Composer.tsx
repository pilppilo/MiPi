import { photo } from "./photo.ts";
import { MAX_FILES, MAX_UPLOAD, decodedLength } from "../lib/chat-images.ts";
import {
  type KeyboardEvent,
  type Ref,
  type SubmitEvent,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { MAX_PROMPT_CHARACTERS } from "../protocol.ts";
import { ConversationEffortPicker, ConversationModelPicker } from "./ConversationDetails.tsx";
import { sendsMessage } from "./keys.ts";
import { PHONE_LAYOUT, PlusIcon, SendIcon, StopIcon } from "./marks.tsx";
import { effortLevels, effortName, findModel, modelOptions } from "./models-settings.ts";
import { ModelPanel, runningModel } from "./ModelSheet.tsx";
import { TOUCH_INPUT, useMedia } from "./useMedia.ts";
import type { PiSession } from "./usePiSession.ts";

interface ComposerProps {
  readonly session: PiSession;
  /** The open conversation's name, for the placeholder. */
  readonly name: string | undefined;
  /** The open conversation is archived: nothing can be sent. */
  readonly readOnly: boolean;
  readonly promptRef: Ref<HTMLTextAreaElement>;
  /** The owner is in the message box. Kept by the chat, whose header shows the bot listening (MIPI-225). */
  readonly typingHere: boolean;
  readonly onTypingHere: (typingHere: boolean) => void;
}

const TYPING_IDLE_MS = 1_500;
const NO_VISION = "Switch to a model that reads images.";

const typingLabel = (usernames: readonly string[]): string => {
  if (usernames.length === 1) return `${usernames[0]} is typing…`;
  if (usernames.length === 2) return `${usernames[0]}, ${usernames[1]} are typing…`;
  return usernames.length > 2 ? "Many are typing…" : "";
};

/**
 * The message box (MIPI-129): the conversation's draft, its model and thinking, and Send and Stop. While a reply runs,
 * Stop shows alone, and beside Send once there is text. Send is the one way to send (MIPI-157): the agent reads the
 * message soon and works out what it means, and the chat shows it meanwhile.
 *
 * On a phone (MIPI-168) it is one line at rest, and opens while it is typed in or holds something. Its model and
 * thinking are one pill, which opens a panel above it (MIPI-228).
 */
export function Composer({
  session,
  name,
  readOnly,
  promptRef,
  typingHere,
  onTypingHere: setTypingHere,
}: ComposerProps) {
  const typingTimeoutRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const typingConversationRef = useRef<number | undefined>(undefined);
  const { activeConversation, activeConversationId, options } = session;
  const touch = useMedia(TOUCH_INPUT);
  const phone = useMedia(PHONE_LAYOUT);
  const [choosingFor, setChoosingFor] = useState<number>();
  const formRef = useRef<HTMLFormElement>(null);
  const pillRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  /** The pill was pressed from the keyboard, so the panel takes the focus and gives it back. */
  const fromKeyboard = useRef(false);
  const isConnected = session.status === "connected";
  const draft =
    activeConversationId === undefined ? "" : (session.drafts.get(activeConversationId) ?? "");
  const picker = useRef<HTMLInputElement>(null);
  const [encoding, setEncoding] = useState<number>();
  const busy = encoding !== undefined && encoding === activeConversationId;
  const generation = useRef(0);
  useLayoutEffect(() => {
    setEncoding(undefined);
    return () => {
      generation.current++;
    };
  }, [activeConversationId]);
  const [error, setError] = useState("");
  const available = session.capabilities.has("chat.images") && !readOnly;
  const known = modelOptions(options);
  const vision =
    known &&
    findModel(known, activeConversation?.agent?.model ?? known.defaultModel)?.input.includes(
      "image",
    );
  const images = session.pictures?.get(activeConversationId ?? -1) ?? [];
  const hasText = draft.trim().length > 0 || images.length > 0;
  const over =
    images.length > MAX_FILES || images.reduce((n, p) => n + decodedLength(p.data), 0) > MAX_UPLOAD;
  const disabled = busy || over || (images.length > 0 && (!vision || !available));
  const attach = async (files: File[]) => {
    if (!available || activeConversationId === undefined || busy) return;
    if (!vision) {
      setError(NO_VISION);
      return;
    }
    if (files.length + images.length > MAX_FILES) {
      setError("Attach up to four images.");
      return;
    }
    const token = ++generation.current;
    setEncoding(activeConversationId);
    setError("");
    try {
      const next = [...images];
      for (const f of files) {
        const prepared = await photo(f);
        if (token !== generation.current) return;
        next.push(prepared);
        if (next.reduce((n, p) => n + decodedLength(p.data), 0) > MAX_UPLOAD)
          throw new Error("Images exceed 2 MiB together. Choose fewer or smaller images.");
      }
      if (token === generation.current) session.setPictures?.(activeConversationId, next);
    } catch (e) {
      if (token === generation.current)
        setError(e instanceof Error ? e.message : "Could not read image.");
    } finally {
      if (token === generation.current) setEncoding(undefined);
    }
  };
  // Another conversation, or a model that can now read what was refused.
  useEffect(() => setError(""), [activeConversationId, vision]);
  const canControl = session.capabilities.has("run.control");
  const running = activeConversation?.live?.active === true;
  const canStop = running && canControl && !readOnly;
  const stopping =
    activeConversationId !== undefined && session.stopping?.has(activeConversationId) === true;
  const configurable = session.capabilities.has("models.configure");

  const stopTyping = (): void => {
    if (typingTimeoutRef.current !== undefined) clearTimeout(typingTimeoutRef.current);
    typingTimeoutRef.current = undefined;
    const conversationId = typingConversationRef.current;
    typingConversationRef.current = undefined;
    if (conversationId !== undefined) session.setTyping(conversationId, false);
  };

  const updateDraft = (content: string): void => {
    if (activeConversationId === undefined) return;
    setError("");
    setChoosingFor(undefined);
    session.setDraft(activeConversationId, content);
    if (!isConnected || content.length === 0) {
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

  useEffect(() => () => stopTyping(), [activeConversationId, isConnected]);

  const send = (): void => {
    if (activeConversationId === undefined || readOnly || disabled || stopping) return;
    if (session.sendDraft(activeConversationId)) stopTyping();
  };

  const submit = (event: SubmitEvent<HTMLFormElement>): void => {
    event.preventDefault();
    send();
  };

  const sendWithKeyboard = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (!sendsMessage(event.nativeEvent, touch)) return;
    event.preventDefault();
    // Held down, it would send again and again.
    if (!event.repeat) event.currentTarget.form?.requestSubmit();
  };

  const now = phone ? runningModel(options, activeConversation) : undefined;
  const canChooseModel = now !== undefined && activeConversation !== undefined;
  const panelOpen =
    choosingFor !== undefined &&
    choosingFor === activeConversationId &&
    choosingFor === activeConversation?.id &&
    phone &&
    canChooseModel;
  const wasOpen = useRef(false);
  useLayoutEffect(() => {
    const closed = wasOpen.current && !panelOpen;
    wasOpen.current = panelOpen;
    // Forget the choice when the conversation changes or the panel can no longer be shown.
    if (!panelOpen && choosingFor !== undefined) setChoosingFor(undefined);
    // What had the focus may have gone with the panel, which no blur says.
    if (!closed) return;
    const focused = document.activeElement;
    // On the pill, an empty box must stay open for it. With a draft it is open anyway, and the owner isn't typing.
    setTypingHere(
      formRef.current?.contains(focused) === true &&
        (!hasText || focused instanceof HTMLTextAreaElement),
    );
  }, [panelOpen, choosingFor]);
  // A current agent with none to pick: a lone thinking menu would say nothing.
  const noModels = phone && known?.models.length === 0;
  const openOnPhone =
    (typingHere && !readOnly) || panelOpen || hasText || busy || error !== "" || stopping;

  return (
    <form
      ref={formRef}
      className={
        phone
          ? `prompt-bar prompt-bar--phone${openOnPhone ? " is-open" : ""}${panelOpen ? " is-choosing" : ""}`
          : "prompt-bar"
      }
      onSubmit={submit}
      onFocus={(event) => {
        if (event.target instanceof HTMLTextAreaElement) setTypingHere(true);
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setTypingHere(false);
      }}
      onMouseDown={(event) => {
        // On a phone, pressing one of its buttons mustn't put the keyboard away, or the box closes under the finger.
        if (phone && event.target instanceof Element && event.target.closest("button") !== null)
          event.preventDefault();
      }}
      onDragOver={(e) => {
        if (available && e.dataTransfer.types.includes("Files")) e.preventDefault();
      }}
      onDrop={(e) => {
        if (e.dataTransfer.files.length) {
          e.preventDefault();
          void attach(Array.from(e.dataTransfer.files));
        }
      }}
      onPaste={(e) => {
        if (e.clipboardData.files.length && available) {
          e.preventDefault();
          void attach(Array.from(e.clipboardData.files));
        }
      }}
    >
      {images.length > 0 && (
        <div className="prompt-pictures">
          {images.map((img, i) => (
            <button
              type="button"
              key={i}
              disabled={busy}
              aria-label={"Remove image " + (i + 1)}
              onClick={() => {
                session.setPictures?.(
                  activeConversationId!,
                  images.filter((_, j) => j !== i),
                );
                setError("");
              }}
            >
              <img src={"data:" + img.mimeType + ";base64," + img.data} alt="" /> ×
            </button>
          ))}
        </div>
      )}
      {available && known && !vision && !error && (!phone || images.length > 0) && (
        <span className="prompt-image-hint">Switch to a vision model to attach images.</span>
      )}
      {(error || over || busy) && (
        <span className="prompt-status" role="status">
          {busy ? "Preparing images…" : over ? "Remove images to fit four files and 2 MiB." : error}
        </span>
      )}
      {stopping && (
        <span className="prompt-status" role="status">
          Stopping
        </span>
      )}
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
        placeholder={
          readOnly
            ? "Archived: restore it to send a message."
            : name === undefined
              ? "Message"
              : `Message ${name}`
        }
        onChange={(event) => updateDraft(event.currentTarget.value)}
        onKeyDown={sendWithKeyboard}
        aria-keyshortcuts={touch ? "Meta+Enter Control+Enter" : "Enter Meta+Enter Control+Enter"}
        disabled={activeConversationId === undefined || readOnly}
      />
      <div className="prompt-controls">
        {available && (
          <>
            <input
              hidden
              type="file"
              multiple
              ref={picker}
              accept="image/png,image/jpeg,image/gif,image/webp,image/bmp"
              onChange={(e) => {
                void attach(Array.from(e.currentTarget.files ?? []));
                e.currentTarget.value = "";
              }}
            />
            <button
              type="button"
              className={phone ? "prompt-add" : undefined}
              // A phone shows no hint beside it, so there it stays pressable and says why.
              disabled={busy || (!vision && !phone) || images.length >= MAX_FILES}
              aria-label={vision ? "Attach images" : "Switch model to attach images"}
              title={vision ? "Attach up to four images" : "Switch to a model that reads images"}
              onClick={() => {
                if (vision) picker.current?.click();
                else setError(NO_VISION);
              }}
            >
              {phone ? <PlusIcon /> : "＋"}
            </button>
          </>
        )}
        {activeConversation === undefined || noModels ? null : now !== undefined ? (
          <button
            ref={pillRef}
            className="model-pill"
            type="button"
            aria-haspopup="dialog"
            aria-expanded={panelOpen}
            aria-controls={panelOpen ? panelId : undefined}
            aria-label={`Model, ${now.name}${configurable ? `, thinking ${effortName(now.effort)}` : ""}`}
            inert={!openOnPhone}
            disabled={!isConnected || readOnly}
            onClick={(event) => {
              fromKeyboard.current = document.activeElement === event.currentTarget;
              setChoosingFor(panelOpen ? undefined : activeConversation.id);
            }}
          >
            <span>{now.name}</span>
            {configurable && effortLevels(now.model).length > 1 ? (
              <em>{effortName(now.effort)}</em>
            ) : null}
          </button>
        ) : (
          <>
            <span className="prompt-picker" inert={phone && !openOnPhone}>
              <ConversationModelPicker
                id="prompt-model"
                label="Model"
                conversation={activeConversation}
                options={options}
                configurable={configurable}
                disabled={!isConnected || readOnly}
                onConfigure={(change) =>
                  session.configureConversation(activeConversation.id, change)
                }
              />
            </span>
            {configurable ? (
              <span className="prompt-picker" inert={phone && !openOnPhone}>
                <ConversationEffortPicker
                  id="prompt-effort"
                  label="Thinking"
                  conversation={activeConversation}
                  options={options}
                  disabled={!isConnected || readOnly}
                  onConfigure={(change) =>
                    session.configureConversation(activeConversation.id, change)
                  }
                />
              </span>
            ) : null}
          </>
        )}
        <p className="typing-indicator" aria-live="polite">
          {typingLabel(activeConversation?.typing ?? [])}
        </p>
        {activeConversationId !== undefined && (canStop || stopping) ? (
          <button
            className="stop-button"
            type="button"
            aria-label={stopping ? "Stopping" : "Stop"}
            title={stopping ? "Stopping" : "Stop (Esc)"}
            disabled={!isConnected || stopping}
            onClick={() => void session.stopRun(activeConversationId)}
          >
            <StopIcon />
          </button>
        ) : null}
        {(canStop || stopping || phone) && !hasText ? null : (
          <button
            className="send-button"
            type="submit"
            disabled={
              !isConnected ||
              activeConversationId === undefined ||
              readOnly ||
              disabled ||
              !hasText ||
              stopping
            }
            aria-label="Send"
            title="Send"
          >
            <SendIcon />
          </button>
        )}
      </div>
      {panelOpen && now !== undefined && activeConversation !== undefined ? (
        <ModelPanel
          key={activeConversation.id}
          id={panelId}
          pillRef={pillRef}
          imagesAttached={images.length > 0}
          focusInside={fromKeyboard.current}
          running={now}
          configurable={configurable}
          disabled={!isConnected || readOnly}
          onConfigure={(change) => session.configureConversation(activeConversation.id, change)}
          onRefusalSeen={session.clearError}
          onClose={() => setChoosingFor(undefined)}
        />
      ) : null}
    </form>
  );
}
