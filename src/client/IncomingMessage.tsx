/**
 * A message from someone other than the owner (MIPI-253): a bot, the relay, a plug's sign-in, or the one this chat's own
 * bot sent to another ("MiPi to cloudy"). On the left, in the sender's color, with its name above; a notice is one muted
 * line. What was sent and by whom is `message-origin.ts`.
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
      <NamedMessage
        key={index}
        names={<SenderName name={name} open={openChat} />}
        hue={hue}
        text={text}
        open={open}
        title={title}
        place={{ "data-part": index }}
        actions={actions}
      />
    );
  });
}

/** A message this chat's bot sent to another, where its tool step was. `data-call` tells a long press which one it is on. */
export function SentMessage({
  from,
  to,
  callId,
  text,
  open = false,
  title,
  actions,
}: {
  readonly from: MessageSender;
  readonly to: MessageSender;
  readonly callId: string;
  readonly text: string;
  readonly open?: boolean;
  readonly title?: string | undefined;
  readonly actions?: ((text: string) => ReactNode) | undefined;
}) {
  const senders = useContext(SendersContext);
  const sender = shownSender(from, senders);
  const receiver = shownSender(to, senders);
  return (
    <NamedMessage
      // This chat is the sender's own: only the other name leads somewhere.
      names={
        <>
          <span className="message-sender">{sender.name} to </span>
          <SenderName name={receiver.name} open={receiver.open} />
        </>
      }
      hue={sender.hue}
      text={text}
      open={open}
      title={title}
      place={{ "data-call": callId }}
      actions={actions}
    />
  );
}

function SenderName({
  name,
  open,
}: {
  readonly name: string;
  readonly open: (() => void) | undefined;
}) {
  return open === undefined ? (
    <span className="message-sender">{name}</span>
  ) : (
    <button type="button" className="message-sender" title={`Open ${name}'s chat`} onClick={open}>
      {name}
    </button>
  );
}

function NamedMessage({
  names,
  hue,
  text,
  open,
  title,
  place,
  actions,
}: {
  readonly names: ReactNode;
  readonly hue: number | undefined;
  readonly text: string;
  readonly open: boolean;
  readonly title: string | undefined;
  /** Which message of its row it is, for a long press. */
  readonly place: { readonly "data-part": number } | { readonly "data-call": string };
  readonly actions: ((text: string) => ReactNode) | undefined;
}) {
  return (
    <div className="message-from" {...botColorProps(hue)}>
      <div className="message-names">{names}</div>
      <article
        className={`transcript-message transcript-message--from${
          hue === undefined ? " transcript-message--neutral" : ""
        }`}
        {...place}
        title={title}
      >
        <Fold open={open}>
          <Markdown text={text} />
        </Fold>
      </article>
      {actions?.(text)}
    </div>
  );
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
