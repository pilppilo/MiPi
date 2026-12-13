import { photo } from "./photo.ts";
import { MAX_FILES, MAX_UPLOAD, decodedLength } from "../lib/chat-images.ts";
import { findModel, modelOptions } from "./models-settings.ts";
import {
  type KeyboardEvent,
  type Ref,
  type SubmitEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { MAX_PROMPT_CHARACTERS } from "../protocol.ts";
import { ConversationEffortPicker, ConversationModelPicker } from "./ConversationDetails.tsx";
import { sendsMessage } from "./keys.ts";
import { SendIcon, StopIcon } from "./marks.tsx";
import { queuedRows } from "./session/sending.ts";
import { MessageStamp } from "./Transcript.tsx";
import { TOUCH_INPUT, useMedia } from "./useMedia.ts";
import type { PiSession } from "./usePiSession.ts";

interface ComposerProps {
  readonly session: PiSession;
  /** The open conversation's name, for the placeholder. */
  readonly name: string | undefined;
  /** The open conversation is archived: nothing can be sent. */
  readonly readOnly: boolean;
  readonly showSystem: boolean;
  readonly promptRef: Ref<HTMLTextAreaElement>;
}

const TYPING_IDLE_MS = 1_500;

const typingLabel = (usernames: readonly string[]): string => {
  if (usernames.length === 1) return `${usernames[0]} is typing…`;
  if (usernames.length === 2) return `${usernames[0]}, ${usernames[1]} are typing…`;
  return usernames.length > 2 ? "Many are typing…" : "";
};

/**
 * The message box (MIPI-129): the conversation's draft, what is queued behind a running reply, its model and thinking,
 * and Send and Stop. While a reply runs, Stop shows alone, and beside Send once there is text, so a phone can queue.
 */
export function Composer({ session, name, readOnly, showSystem, promptRef }: ComposerProps) {
  const typingTimeoutRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const typingConversationRef = useRef<number | undefined>(undefined);
  const { activeConversation, activeConversationId, options } = session;
  const touch = useMedia(TOUCH_INPUT);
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
      setError("Switch to a model that reads images.");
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
  useEffect(() => setError(""), [activeConversationId]);
  const canControl = session.capabilities.has("run.control");
  const running = activeConversation?.live?.active === true;
  const canStop = running && canControl && !readOnly;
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

  const submit = (event: SubmitEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (activeConversationId === undefined || readOnly || disabled) return;
    if (session.sendDraft(activeConversationId)) stopTyping();
  };

  const sendWithKeyboard = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (!sendsMessage(event.nativeEvent, touch)) return;
    event.preventDefault();
    // Held down, it would send again and again.
    if (!event.repeat) event.currentTarget.form?.requestSubmit();
  };

  const queued =
    activeConversation === undefined ? [] : queuedRows(activeConversation, session.sending);
  // Behind a running reply, a message on its way is on its way to the queue.
  const joining = running
    ? session.sending.filter(({ conversationId }) => conversationId === activeConversationId)
    : [];

  return (
    <form
      className="prompt-bar"
      onSubmit={submit}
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
      {available && known && !vision && !error && (
        <span className="prompt-image-hint">Switch to a vision model to attach images.</span>
      )}
      {(error || over || busy) && (
        <span role="status">
          {busy ? "Preparing images…" : over ? "Remove images to fit four files and 2 MiB." : error}
        </span>
      )}
      {queued.length + joining.length === 0 ? null : (
        <ol className="queued-inputs" aria-label="Queued messages">
          {queued.map((input) => (
            <li key={input.submissionId}>
              <div className="queued-text">
                {showSystem && input.stamp !== undefined ? (
                  <MessageStamp stamp={input.stamp} />
                ) : null}
                {input.text}
                {input.imageCount
                  ? (input.text ? " " : "") + "[Image] ".repeat(input.imageCount).trimEnd()
                  : null}
              </div>
              {input.mode === "steer" ? (
                <span className="queued-state">Joining the reply</span>
              ) : running && canControl && input.withdrawable && !readOnly ? (
                <button
                  className="queued-send"
                  type="button"
                  disabled={!isConnected}
                  title="Add it to the reply being written, instead of after it"
                  onClick={() => void session.sendNow(activeConversation!.id, input.submissionId)}
                >
                  Send now
                </button>
              ) : (
                <span className="queued-state">Queued</span>
              )}
            </li>
          ))}
          {joining.map((message) => (
            <li key={message.id}>
              <div className="queued-text">
                {message.text}
                {message.images
                  ? (message.text ? " " : "") + "[Image] ".repeat(message.images.length).trimEnd()
                  : null}
              </div>
              <span className="queued-state">Sending</span>
            </li>
          ))}
        </ol>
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
              disabled={busy || !vision || images.length >= MAX_FILES}
              aria-label={vision ? "Attach images" : "Switch model to attach images"}
              title={vision ? "Attach up to four images" : "Switch to a model that reads images"}
              onClick={() => picker.current?.click()}
            >
              ＋
            </button>
          </>
        )}
        {activeConversation === undefined ? null : (
          <>
            <span className="prompt-picker">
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
              <span className="prompt-picker">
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
        {canStop ? (
          <button
            className="stop-button"
            type="button"
            aria-label="Stop"
            title="Stop (Esc)"
            disabled={!isConnected}
            onClick={() => void session.stopRun(activeConversation.id)}
          >
            <StopIcon />
          </button>
        ) : null}
        {canStop && !hasText ? null : (
          <button
            className="send-button"
            type="submit"
            disabled={
              !isConnected || activeConversationId === undefined || readOnly || disabled || !hasText
            }
            aria-label="Send"
            title={running ? "Send after this reply" : "Send"}
          >
            <SendIcon />
          </button>
        )}
      </div>
    </form>
  );
}
