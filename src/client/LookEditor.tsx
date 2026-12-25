/**
 * A bot's Appearance (MIPI-39, redrawn on MIPI-225): the owner picks the style of its mark in the web door, Face or
 * Legacy, then the shape, the letters a Legacy mark carries, the color, and whether its chat takes that color or MiPi's. The mark at the top follows every change at
 * once. A pick saves at once, the hue when the slider is let go and the letters on Enter or leaving the field, so a drag
 * or typing never sends a command per step. Reset drops the bot's look, so it goes back to the default. There is no Save.
 */
import { type KeyboardEvent, useContext, useId, useRef, useState } from "react";
import { Group, Segmented } from "./settings-ui.tsx";
import {
  type BotLook,
  type BotMarkShape,
  type BotMarkText,
  botMarkText,
  type ConversationSummary,
  FACE_SHAPES,
  isFaceShape,
  LEGACY_SHAPES,
} from "../protocol.ts";
import { colorsOf } from "./bot-colors.ts";
import { PickRow } from "./BotSheetPages.tsx";
import { botColorProps } from "./chat-colors.ts";
import { ColorPicker, ShapePicker } from "./LookPicker.tsx";
import { BotMark, BotMarksContext, defaultLook, SendIcon } from "./marks.tsx";
import { conversationLabel } from "./names.ts";
import { LookSync, sameLook, sameText } from "./look-sync.ts";

type Style = "face" | "legacy";

const styleOf = (shape: BotMarkShape): Style => (isFaceShape(shape) ? "face" : "legacy");

export function LookEditor({
  summary,
  disabled,
  mipiHue,
  onSave,
  random = Math.random,
}: {
  readonly summary: ConversationSummary;
  /** MiPi's hue now, for the Chat color choice (MIPI-226). */
  readonly mipiHue: number;
  readonly disabled: boolean;
  /** Saves the look, or with null drops it back to the default. */
  readonly onSave: (look: BotLook | null) => void;
  /** For Shuffle; tests pass their own. */
  readonly random?: () => number;
}) {
  const saved = useContext(BotMarksContext).get(summary.id);
  const fallback = defaultLook(summary);
  const [draft, setDraft] = useState<BotLook>(saved ?? fallback);
  const [typed, setTyped] = useState<string>(textField(saved?.text));
  const [refusal, setRefusal] = useState<string | undefined>();
  const hintId = useId();

  // What was sent and not echoed yet: judged against that, not against `saved`, which lags a round trip behind.
  const sync = useRef<LookSync | null>(null);
  sync.current ??= new LookSync(saved);
  // Each `bot.marks` brings the bot's look again. An echo of this editor's own save changes nothing (a drag goes on);
  // what another tab saved shows here too.
  const [seen, setSeen] = useState(saved);
  if (saved !== seen) {
    setSeen(saved);
    if (sync.current.heard(saved) === "theirs") {
      const next = saved ?? fallback;
      setDraft(next);
      setTyped(textField(next.text));
      setRefusal(undefined);
    }
  }

  /** Sends the look unless the agent already has it (or will): a look that is the default stays no look at all. */
  const send = (look: BotLook | null): void => {
    const target =
      look !== null && sync.current!.held === null && sameLook(look, fallback) ? null : look;
    if (sync.current!.send(target)) onSave(target);
  };

  const save = (look: BotLook): void => {
    setDraft(look);
    setRefusal(undefined);
    send(look);
  };

  const pickText = (text: BotMarkText): void => {
    setTyped(textField(text));
    save({ ...draft, text });
  };

  const commitTyped = (): void => {
    if (typed.trim().length === 0) {
      // Emptied: back to the first letter.
      if (draft.text.kind === "letters" || draft.text.kind === "emoji")
        pickText({ kind: "initial" });
      return;
    }
    const text = botMarkText(typed);
    if (typeof text === "string") {
      setRefusal(text);
      return;
    }
    if (!sameText(text, draft.text)) pickText(text);
    else setRefusal(undefined);
  };

  const onFieldKey = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    commitTyped();
  };

  /** The slider's value, saved once it is let go, moved with keys, canceled mid-touch or left: never twice. */
  const commitHue = (): void => send(draft);

  const style = styleOf(draft.shape);
  // The shape says the style, so the other style's shape isn't stored: this remembers it while the editor is open.
  const lastShape = useRef<Record<Style, BotMarkShape>>({
    face: isFaceShape(fallback.shape) ? fallback.shape : "dip",
    legacy: "squircle",
  });
  const pickStyle = (next: Style): void => {
    if (next === style) return;
    lastShape.current[style] = draft.shape;
    save({ ...draft, shape: lastShape.current[next] });
  };

  const shuffle = (): void => {
    const shapes: readonly BotMarkShape[] = style === "face" ? FACE_SHAPES : LEGACY_SHAPES;
    const shape = shapes[Math.floor(random() * shapes.length)]!;
    save({ ...draft, shape, hue: Math.floor(random() * 360) });
  };

  const reset = (): void => {
    setDraft(fallback);
    setTyped("");
    setRefusal(undefined);
    send(null);
  };

  const pickChatColor = (chatColor: BotLook["chatColor"]): void => {
    const { chatColor: _dropped, ...own } = draft;
    save(chatColor === undefined ? own : { ...own, chatColor });
  };

  const unchanged = sync.current.held === null && sameLook(draft, fallback);
  const own = draft.text.kind === "letters" || draft.text.kind === "emoji";

  return (
    <section className="look-editor" aria-label="Look">
      <header className="look-top">
        <BotMark summary={summary} activity={undefined} size="preview" look={draft} />
        <button
          className="look-shuffle"
          type="button"
          aria-label="Shuffle the shape and color"
          title="Shuffle"
          onClick={shuffle}
          disabled={disabled}
        >
          <ShuffleIcon />
        </button>
      </header>

      <Segmented
        label="Style"
        options={[
          { id: "face", label: "Face" },
          { id: "legacy", label: "Legacy" },
        ]}
        value={style}
        disabled={disabled}
        // Its color stays, and so do its letters: a face doesn't show them, and Legacy has them back.
        onChange={pickStyle}
      />

      <ShapePicker
        summary={summary}
        shapes={style === "face" ? FACE_SHAPES : LEGACY_SHAPES}
        look={draft}
        disabled={disabled}
        onPick={(shape) => save({ ...draft, shape })}
      />

      {style === "face" ? null : (
        <div className="look-letters" role="group" aria-label="Letters">
          <button
            type="button"
            aria-pressed={draft.text.kind === "initial"}
            onClick={() => pickText({ kind: "initial" })}
            disabled={disabled}
          >
            {summary.kind === "main" ? "Mi logo" : "First letter"}
          </button>
          <button
            type="button"
            aria-pressed={draft.text.kind === "none"}
            onClick={() => pickText({ kind: "none" })}
            disabled={disabled}
          >
            None
          </button>
          <input
            className={own ? "is-picked" : undefined}
            value={typed}
            placeholder="Your own"
            aria-label="Your own: two letters or an emoji"
            autoComplete="off"
            spellCheck={false}
            aria-invalid={refusal !== undefined}
            aria-describedby={refusal === undefined ? undefined : hintId}
            onChange={(event) => {
              setTyped(event.currentTarget.value);
              setRefusal(undefined);
            }}
            onKeyDown={onFieldKey}
            onBlur={commitTyped}
            disabled={disabled}
          />
        </div>
      )}
      {refusal === undefined ? null : (
        <p className="look-refusal" id={hintId} role="alert">
          {refusal}
        </p>
      )}

      <ColorPicker
        hue={draft.hue}
        disabled={disabled}
        onPick={(hue) => save({ ...draft, hue })}
        onSlide={(hue) => setDraft({ ...draft, hue })}
        onSlid={commitHue}
      />

      {/* MiPi's own chat always has its color: nothing to choose. */}
      {summary.kind === "main" ? null : (
        <div className="look-chat-color">
          <Group caption="Chat color">
            <PickRow
              title={`Match ${conversationLabel(summary)}`}
              detail="Your messages and buttons take its color"
              swatch={colorsOf(draft.hue).action}
              on={draft.chatColor === undefined}
              disabled={disabled}
              onPick={() => pickChatColor(undefined)}
            />
            <PickRow
              title="MiPi's color"
              detail="The same as in MiPi's own chat"
              swatch={colorsOf(mipiHue).action}
              on={draft.chatColor === "mipi"}
              disabled={disabled}
              onPick={() => pickChatColor("mipi")}
            />
          </Group>
        </div>
      )}

      {/* On a phone the page covers the chat, so a small one shows the color as it is picked. */}
      <div
        className="look-preview"
        aria-hidden="true"
        {...botColorProps(draft.chatColor === "mipi" ? mipiHue : draft.hue)}
      >
        <p>Find me a quiet air purifier</p>
        <div>
          Under 200 dollars
          <span>
            <SendIcon />
          </span>
        </div>
      </div>

      <footer className="look-foot">
        <span>Each pick saves at once.</span>
        <button className="ui-link" type="button" onClick={reset} disabled={disabled || unchanged}>
          Reset to default
        </button>
      </footer>
    </section>
  );
}

/** The field shows the owner's own letters or emoji; the default and None leave it empty. */
const textField = (text: BotMarkText | undefined): string =>
  text?.kind === "letters" || text?.kind === "emoji" ? text.text : "";

const ShuffleIcon = () => (
  <svg
    width={18}
    height={18}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth={1.9}
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M4 7h3.5c4 0 5 10 9 10H20M17 14l3 3-3 3M4 17h3.5c1.6 0 2.7-1.6 3.6-3.4M17 4l3 3-3 3M20 7h-3.5c-1.6 0-2.7 1.6-3.6 3.4" />
  </svg>
);
