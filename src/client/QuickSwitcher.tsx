/**
 * The quick switcher (MIPI-131): `Ctrl/Cmd+K`, or Search in the sidebar, opens it over everything. Type a name, then
 * Enter or a click opens that bot, cobot or side chat. With message search (MIPI-132), a row below searches messages
 * for what is typed, and a found message opens at its place. What it finds and in what order is `session/switcher.ts`;
 * this only draws the sections its providers give and moves through them.
 */
import { type KeyboardEvent, useEffect, useId, useRef, useState } from "react";
import type { ConversationSummary } from "../protocol.ts";
import { resolveAvatarMood } from "./avatar-mood.ts";
import { BotMark, CloseIcon, PHONE_LAYOUT } from "./marks.tsx";
import { createPortal } from "react-dom";
import { useModalLayer } from "./modal-layer.ts";
import type { BotActivity } from "./session/bots-list.ts";
import type { HistorySearchOutcome } from "./session/session-client.ts";
import {
  type ConversationItem,
  itemKey,
  type MessageItem,
  type MessageSearch,
  messageProvider,
  moveSelection,
  NO_MESSAGE_SEARCH,
  type SwitcherItem,
  type SwitcherProvider,
  switcherItems,
  switcherSections,
} from "./session/switcher.ts";
import { BotStatus } from "./Sidebar.tsx";
import { TOUCH_INPUT, useMedia } from "./useMedia.ts";

interface QuickSwitcherProps {
  /** Bots & chats first; message search (MIPI-132) joins as another provider. */
  readonly providers: readonly SwitcherProvider[];
  readonly activity: ReadonlyMap<number, BotActivity>;
  readonly unread: ReadonlySet<number>;
  readonly needsApproval: ReadonlySet<number>;
  /** MiPi is paused: a bot with nothing else to show sleeps. */
  readonly paused: boolean;
  readonly onPick: (conversationId: number) => void;
  readonly onClose: () => void;
  /** Message search (MIPI-132): only when the agent advertises `history.search`. */
  readonly messages?: {
    readonly conversations: readonly ConversationSummary[];
    readonly label: (summary: ConversationSummary) => string;
    readonly search: (query: string, includeArchived: boolean) => Promise<HistorySearchOutcome>;
    readonly onPick: (conversationId: number, entryId: number) => void;
  };
}

const MOVES: Readonly<Record<string, "up" | "down" | "first" | "last">> = {
  ArrowUp: "up",
  ArrowDown: "down",
  Home: "first",
  End: "last",
};

export function QuickSwitcher({
  providers,
  activity,
  unread,
  needsApproval,
  paused,
  onPick,
  onClose,
  messages,
}: QuickSwitcherProps) {
  const [text, setText] = useState("");
  const [search, setSearch] = useState<MessageSearch>(NO_MESSAGE_SEARCH);
  // A search just answered: once drawn, Enter opens its first message, if it still answers what's typed.
  const toFirstMessageRef = useRef(false);
  // Off each time it opens (decision 6): archived chats are there only when asked for.
  const [includeArchived, setIncludeArchived] = useState(false);
  const [selected, setSelected] = useState(0);
  const touch = useMedia(TOUCH_INPUT);
  const phone = useMedia(PHONE_LAYOUT);
  const layerRef = useRef<HTMLDivElement>(null);
  const id = useId();
  const inputRef = useRef<HTMLInputElement | null>(null);
  useModalLayer(layerRef, onClose, { enabled: phone, focus: inputRef });
  const listId = `${id}-list`;
  const all =
    messages === undefined
      ? providers
      : [...providers, messageProvider(search, messages.conversations, messages.label)];
  const sections = switcherSections(all, { text, includeArchived });
  const items = switcherItems(sections);
  const current = items.length === 0 ? undefined : Math.min(selected, items.length - 1);
  const optionId = (item: SwitcherItem): string => `${id}-${itemKey(item)}`;
  const anyConversation = items.some(({ kind }) => kind === "conversation");

  /** Runs the message search for what is typed now. A newer one's answer replaces it; an older one's is dropped. */
  const runSearch = (query: string): void => {
    if (messages === undefined) return;
    const asked = { query, includeArchived };
    setSearch({ status: "searching", ...asked });
    void messages.search(query, includeArchived).then((outcome) => {
      switch (outcome.kind) {
        case "superseded":
          return;
        case "done":
          toFirstMessageRef.current = true;
          setSearch({ status: "done", answer: outcome.answer });
          return;
        case "failed":
          setSearch({ status: "failed", ...asked, message: outcome.message });
          return;
        default: {
          const _: never = outcome;
          return _;
        }
      }
    });
  };
  const activeId = current === undefined ? undefined : optionId(items[current]!);

  // A search answered: Enter opens its first message next. Only when that answer is still drawn (nothing typed or
  // switched since) and found something; otherwise the selection stays where it was.
  const firstMessage = items.findIndex(({ kind }) => kind === "message");
  useEffect(() => {
    if (!toFirstMessageRef.current) return;
    toFirstMessageRef.current = false;
    if (firstMessage >= 0) setSelected(firstMessage);
  }, [search, firstMessage]);

  // Opened to be typed into.
  useEffect(() => inputRef.current?.focus({ preventScroll: true }), []);

  // The chosen row stays in sight as the arrows walk past the list's edge.
  useEffect(() => {
    if (activeId !== undefined)
      document.getElementById(activeId)?.scrollIntoView({ block: "nearest" });
  }, [activeId]);

  const pick = (item: SwitcherItem): void => {
    switch (item.kind) {
      case "conversation":
        onPick(item.id);
        return;
      case "search":
        if (!item.busy) runSearch(item.query);
        return;
      case "message":
        messages?.onPick(item.conversationId, item.entryId);
        return;
      default: {
        const _: never = item;
        return _;
      }
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      // Its own: the page's Escape would close what's under it, or stop a reply, if this reached it.
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    // The checkbox keeps its own keys.
    if (event.target !== inputRef.current) return;
    const move = MOVES[event.key];
    if (move !== undefined) {
      event.preventDefault();
      setSelected(moveSelection(current ?? 0, items.length, move));
    } else if (event.key === "Enter" && current !== undefined) {
      event.preventDefault();
      pick(items[current]!);
    }
  };

  const field = (
    <input
      className="switcher-input"
      type="text"
      role="combobox"
      aria-label={
        messages === undefined ? "Bot or chat name" : "Bot or chat name, or words to find"
      }
      aria-expanded={items.length > 0}
      aria-controls={listId}
      aria-autocomplete="list"
      aria-activedescendant={activeId}
      placeholder={
        messages === undefined ? "Go to a bot or chat…" : "Go to a bot or chat, or search messages…"
      }
      autoComplete="off"
      autoCapitalize="off"
      spellCheck={false}
      enterKeyHint="go"
      ref={inputRef}
      value={text}
      onChange={(event) => {
        setText(event.target.value);
        setSelected(0);
      }}
    />
  );

  let index = 0;
  const overlay = (
    <div ref={layerRef} className="switcher-layer">
      <button
        className="switcher-backdrop"
        type="button"
        tabIndex={-1}
        aria-hidden="true"
        onClick={onClose}
      />
      <div
        className="switcher"
        role="dialog"
        aria-modal="true"
        aria-label={messages === undefined ? "Go to a bot or chat" : "Go to a bot, chat or message"}
        onKeyDown={onKeyDown}
      >
        {phone ? (
          <div className="switcher-head">
            {field}
            <button
              className="phone-round switcher-close"
              type="button"
              aria-label="Close search"
              onClick={onClose}
            >
              <CloseIcon />
            </button>
          </div>
        ) : (
          field
        )}
        <div
          id={listId}
          className="switcher-list"
          role="listbox"
          aria-label={messages === undefined ? "Bots and chats" : "Bots, chats and messages"}
        >
          {sections.map((section) => (
            <div key={section.id} role="group" aria-labelledby={`${id}-${section.id}`}>
              <div id={`${id}-${section.id}`} className="switcher-heading" role="presentation">
                {section.title}
              </div>
              {section.items.map((item) => {
                const at = index++;
                return (
                  <div
                    key={optionId(item)}
                    id={optionId(item)}
                    className={`switcher-option${item.kind === "message" ? " switcher-message" : ""}`}
                    role="option"
                    aria-selected={at === current}
                    aria-disabled={item.kind === "search" && item.busy ? true : undefined}
                    // The input keeps focus, so typing goes on after a click misses.
                    onMouseDown={(event) => event.preventDefault()}
                    onPointerMove={() => {
                      if (at !== current) setSelected(at);
                    }}
                    onClick={() => pick(item)}
                  >
                    {item.kind === "conversation" ? (
                      <SwitcherRow
                        item={item}
                        activity={activity.get(item.id)}
                        unread={unread.has(item.id)}
                        approval={needsApproval.has(item.id)}
                        paused={paused}
                      />
                    ) : item.kind === "search" ? (
                      <SearchRow query={item.query} busy={item.busy} />
                    ) : (
                      <MessageRow item={item} />
                    )}
                  </div>
                );
              })}
              {section.note === undefined ? null : (
                <p className="switcher-note" role="status">
                  {section.note}
                </p>
              )}
            </div>
          ))}
        </div>
        {!anyConversation && messages === undefined ? (
          <p className="switcher-empty" role="status">
            {text.trim().length === 0 ? "No bots or chats yet." : "No bot or chat by that name."}
          </p>
        ) : !anyConversation && text.trim().length === 0 ? (
          <p className="switcher-empty" role="status">
            No bots or chats yet.
          </p>
        ) : null}
        <div className="switcher-footer">
          <label className="switcher-archived">
            <input
              type="checkbox"
              checked={includeArchived}
              onChange={(event) => {
                setIncludeArchived(event.target.checked);
                setSelected(0);
              }}
            />
            Include archived
          </label>
          {touch ? null : (
            <p className="switcher-hints" aria-hidden="true">
              <span>
                <kbd>↑</kbd>
                <kbd>↓</kbd> move
              </span>
              <span>
                <kbd>↵</kbd> open
              </span>
              <span>
                <kbd>Esc</kbd> close
              </span>
            </p>
          )}
        </div>
      </div>
    </div>
  );
  return phone ? createPortal(overlay, document.body) : overlay;
}

/** The row that searches messages for what is typed. */
function SearchRow({ query, busy }: { readonly query: string; readonly busy: boolean }) {
  return (
    <>
      <span className="switcher-mark-space" aria-hidden="true" />
      <span className="bot-name">
        {busy ? "Searching messages for " : "Search messages for "}
        <q>{query}</q>
        {busy ? "…" : null}
      </span>
    </>
  );
}

/** A message found: where it is, who wrote it, and the words around the match, the match marked. */
function MessageRow({ item }: { readonly item: MessageItem }) {
  const { snippet, matchStart, matchLength } = item;
  return (
    <>
      <span className="switcher-message-head">
        <span className="bot-name">{item.label}</span>
        {item.author === item.label ? null : <span className="bot-note">{item.author}</span>}
        {item.archived ? <span className="switcher-tag">Archived</span> : null}
      </span>
      <span className="switcher-snippet">
        {snippet.slice(0, matchStart)}
        <mark>{snippet.slice(matchStart, matchStart + matchLength)}</mark>
        {snippet.slice(matchStart + matchLength)}
      </span>
    </>
  );
}

/** One row: the bot's mark (bots only, as in the sidebar), its name, a cobot's bot, Archived, and its dots. */
function SwitcherRow({
  item,
  activity,
  unread,
  approval,
  paused,
}: {
  readonly item: ConversationItem;
  readonly activity: BotActivity | undefined;
  readonly unread: boolean;
  readonly approval: boolean;
  readonly paused: boolean;
}) {
  const { summary } = item;
  return (
    <>
      {summary.kind === "main" || summary.kind === "bot" ? (
        <BotMark
          summary={summary}
          activity={activity}
          mood={resolveAvatarMood({
            approval,
            activity,
            unread,
            paused,
            archived: item.archived,
          })}
        />
      ) : (
        <span className="switcher-mark-space" aria-hidden="true" />
      )}
      <span className="bot-name">{item.label}</span>
      {item.bot === undefined ? null : <span className="bot-note">{item.bot}</span>}
      {item.archived ? <span className="switcher-tag">Archived</span> : null}
      <BotStatus activity={activity} unread={unread} approval={approval} />
    </>
  );
}
