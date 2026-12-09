/**
 * The quick switcher (MIPI-131): `Ctrl/Cmd+K`, or Search in the sidebar, opens it over everything. Type a name, then
 * Enter or a click opens that bot, cobot or side chat. What it finds and in what order is `session/switcher.ts`; this only
 * draws the sections its providers give and moves through them.
 */
import { type KeyboardEvent, useEffect, useId, useRef, useState } from "react";
import { BotMark } from "./marks.tsx";
import type { BotActivity } from "./session/bots-list.ts";
import {
  moveSelection,
  type SwitcherItem,
  type SwitcherProvider,
  switcherItems,
  switcherSections,
} from "./session/switcher.ts";
import { BotDots } from "./Sidebar.tsx";
import { TOUCH_INPUT, useMedia } from "./useMedia.ts";

interface QuickSwitcherProps {
  /** Bots & chats first; message search (MIPI-132) joins as another provider. */
  readonly providers: readonly SwitcherProvider[];
  readonly activity: ReadonlyMap<number, BotActivity>;
  readonly unread: ReadonlySet<number>;
  readonly needsApproval: ReadonlySet<number>;
  readonly onPick: (conversationId: number) => void;
  readonly onClose: () => void;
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
  onPick,
  onClose,
}: QuickSwitcherProps) {
  const [text, setText] = useState("");
  // Off each time it opens (decision 6): archived chats are there only when asked for.
  const [includeArchived, setIncludeArchived] = useState(false);
  const [selected, setSelected] = useState(0);
  const touch = useMedia(TOUCH_INPUT);
  const id = useId();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listId = `${id}-list`;
  const sections = switcherSections(providers, { text, includeArchived });
  const items = switcherItems(sections);
  const current = items.length === 0 ? undefined : Math.min(selected, items.length - 1);
  const optionId = (item: SwitcherItem): string => `${id}-${item.kind}-${item.id}`;
  const activeId = current === undefined ? undefined : optionId(items[current]!);

  // Opened to be typed into.
  useEffect(() => inputRef.current?.focus(), []);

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
      default: {
        const _: never = item.kind;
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

  let index = 0;
  return (
    <div className="switcher-layer">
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
        aria-label="Go to a bot or chat"
        onKeyDown={onKeyDown}
      >
        <input
          className="switcher-input"
          type="text"
          role="combobox"
          aria-label="Bot or chat name"
          aria-expanded={items.length > 0}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={activeId}
          placeholder="Go to a bot or chat…"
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
        <div id={listId} className="switcher-list" role="listbox" aria-label="Bots and chats">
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
                    className="switcher-option"
                    role="option"
                    aria-selected={at === current}
                    // The input keeps focus, so typing goes on after a click misses.
                    onMouseDown={(event) => event.preventDefault()}
                    onPointerMove={() => {
                      if (at !== current) setSelected(at);
                    }}
                    onClick={() => pick(item)}
                  >
                    <SwitcherRow
                      item={item}
                      activity={activity.get(item.id)}
                      unread={unread.has(item.id)}
                      approval={needsApproval.has(item.id)}
                    />
                  </div>
                );
              })}
            </div>
          ))}
        </div>
        {items.length === 0 ? (
          <p className="switcher-empty" role="status">
            {text.trim().length === 0 ? "No bots or chats yet." : "No bot or chat by that name."}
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
}

/** One row: the bot's mark (bots only, as in the sidebar), its name, a cobot's bot, Archived, and its dots. */
function SwitcherRow({
  item,
  activity,
  unread,
  approval,
}: {
  readonly item: SwitcherItem;
  readonly activity: BotActivity | undefined;
  readonly unread: boolean;
  readonly approval: boolean;
}) {
  const { summary } = item;
  return (
    <>
      {summary.kind === "main" || summary.kind === "bot" ? (
        <BotMark summary={summary} activity={activity} />
      ) : (
        <span className="switcher-mark-space" aria-hidden="true" />
      )}
      <span className="bot-name">{item.label}</span>
      {item.bot === undefined ? null : <span className="bot-note">{item.bot}</span>}
      {item.archived ? <span className="switcher-tag">Archived</span> : null}
      <BotDots activity={activity} unread={unread} approval={approval} />
    </>
  );
}
