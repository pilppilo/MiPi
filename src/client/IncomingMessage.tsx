/**
 * A message from someone other than the owner (MIPI-253): a bot, the relay, a plug's sign-in. On the left, in the
 * sender's color, with its name above; a notice is one muted line. What was sent and by whom is `message-origin.ts`.
 */
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { MessageOrigin, MessageSender } from "../lib/message-origin.ts";
import type { BotLook, ConversationSummary } from "../protocol.ts";
import { botColorProps, senderHue } from "./chat-colors.ts";
import { Markdown } from "./Markdown.tsx";
import { conversationLabel } from "./names.ts";

/** What a sender's name and color are looked up in. */
export interface Senders {
  readonly conversations: readonly ConversationSummary[];
  readonly marks: ReadonlyMap<number, BotLook>;
  readonly onOpen: ((conversationId: number) => void) | undefined;
}

export const SendersContext = createContext<Senders | undefined>(undefined);

export interface ShownSender {
  /** Its name now, else the one saved with the message. */
  readonly name: string;
  /** Undefined: it has no color, and its bubble is neutral. */
  readonly hue: number | undefined;
  readonly open: (() => void) | undefined;
}

export function shownSender(from: MessageSender, senders: Senders | undefined): ShownSender {
  const summary = senders?.conversations?.find(({ id }) => id === from.conversationId);
  if (senders === undefined || summary === undefined) {
    return { name: from.name, hue: undefined, open: undefined };
  }
  const { onOpen } = senders;
  return {
    name: conversationLabel(summary),
    hue: senderHue(senders.conversations, senders.marks, summary.id),
    open: onOpen === undefined ? undefined : () => onOpen(summary.id),
  };
}

/** Every message of one entry, each its own. `data-part` tells a long press which one it is on. */
export function IncomingMessages({
  origin,
  open = false,
  title,
  actions,
}: {
  readonly origin: MessageOrigin;
  /** Shown whole from now on: a search jumped here. */
  readonly open?: boolean;
  readonly title?: string | undefined;
  /** What goes under a message, given its text. */
  readonly actions?: ((text: string) => ReactNode) | undefined;
}) {
  const senders = useContext(SendersContext);
  return origin.parts.map(({ from, text }, index) => {
    const { name, hue, open: openChat } = shownSender(from, senders);
    if (origin.style === "notice") {
      return (
        <article
          key={index}
          className="transcript-message transcript-message--notice"
          data-part={index}
          title={title}
        >
          <span className="visually-hidden">{name}: </span>
          <Fold open={open}>
            <Markdown text={text} />
          </Fold>
        </article>
      );
    }
    return (
      <div key={index} className="message-from" {...botColorProps(hue)}>
        {openChat === undefined ? (
          <span className="message-sender">{name}</span>
        ) : (
          <button
            type="button"
            className="message-sender"
            title={`Open ${name}'s chat`}
            onClick={openChat}
          >
            {name}
          </button>
        )}
        <article
          className={`transcript-message transcript-message--from${
            hue === undefined ? " transcript-message--neutral" : ""
          }`}
          data-part={index}
          title={title}
        >
          <Fold open={open}>
            <Markdown text={text} />
          </Fold>
        </article>
        {actions?.(text)}
      </div>
    );
  });
}

/** How many lines of a long message show before Show more. */
const FOLD_LINES = 8;

/**
 * A long message's first lines, with Show more. Only its height is cut, never its Markdown. Whether it is long is set on
 * the elements as they are measured, not kept as state: the transcript reads its height in the same commit, and a
 * second render would move the latest message after it scrolled there.
 */
function Fold({
  open: opened,
  children,
}: {
  readonly open: boolean;
  readonly children: ReactNode;
}) {
  const [open, setOpen] = useState(opened);
  const [wasOpened, setWasOpened] = useState(opened);
  if (wasOpened !== opened) {
    setWasOpened(opened);
    if (opened) setOpen(true);
  }
  const box = useRef<HTMLDivElement>(null);
  const more = useRef<HTMLButtonElement>(null);
  const id = useId();
  const measure = (): void => {
    const element = box.current!;
    const line = Number.parseFloat(getComputedStyle(element).lineHeight) || 24;
    const long = element.scrollHeight > line * FOLD_LINES + 1;
    element.toggleAttribute("data-long", long);
    more.current!.hidden = !long;
  };
  useLayoutEffect(measure);
  useEffect(() => {
    const observer = new ResizeObserver(measure);
    observer.observe(box.current!);
    return () => observer.disconnect();
  }, []);
  return (
    <>
      <div
        ref={box}
        id={id}
        className={open ? "message-fold" : "message-fold message-fold--closed"}
        // A link past the cut that takes focus would scroll the message inside its bubble.
        onFocus={(event) => {
          const { bottom } = event.currentTarget.getBoundingClientRect();
          if (!open && event.target.getBoundingClientRect().bottom > bottom) setOpen(true);
        }}
      >
        {children}
      </div>
      <button
        ref={more}
        type="button"
        className="text-button message-more"
        aria-expanded={open}
        aria-controls={id}
        hidden
        onClick={() => setOpen(!open)}
      >
        {open ? "Show less" : "Show more"}
      </button>
    </>
  );
}
