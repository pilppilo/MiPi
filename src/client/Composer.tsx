import {
  type Dispatch,
  type KeyboardEvent,
  type Ref,
  type SetStateAction,
  type SubmitEvent,
  useEffect,
  useRef,
  useState,
} from "react";
import { MAX_PROMPT_CHARACTERS } from "../protocol.ts";
import { SendIcon } from "./marks.tsx";
import type { PiSession } from "./usePiSession.ts";

interface ComposerProps {
  readonly session: PiSession;
  /** The open conversation is archived: nothing can be sent. */
  readonly readOnly: boolean;
  /** Held by the shell, since Ask MiPi fills it too. */
  readonly draft: string;
  readonly setDraft: Dispatch<SetStateAction<string>>;
  readonly promptRef: Ref<HTMLTextAreaElement>;
}

const TYPING_IDLE_MS = 1_500;

const typingLabel = (usernames: readonly string[]): string => {
  if (usernames.length === 1) return `${usernames[0]} is typing…`;
  if (usernames.length === 2) return `${usernames[0]}, ${usernames[1]} are typing…`;
  return usernames.length > 2 ? "Many are typing…" : "";
};

/** The message box: what the owner types, its typing presence, and sending it. */
export function Composer({ session, readOnly, draft, setDraft, promptRef }: ComposerProps) {
  const [submitting, setSubmitting] = useState(false);
  const typingTimeoutRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const typingConversationRef = useRef<number | undefined>(undefined);
  const { activeConversation, activeConversationId } = session;
  const isConnected = session.status === "connected";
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

  useEffect(() => () => stopTyping(), [activeConversationId, isConnected]);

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

  return (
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
  );
}
