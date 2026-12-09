/**
 * The Look tab of a bot's panel (MIPI-39, redrawn on MIPI-130): the owner picks the shape, letters and hue of the bot's
 * mark in the web door. The mark at the top follows every change at once. A pick saves at once, the hue when the
 * slider is let go and the letters on Enter or leaving the field, so a drag or typing never sends a command per step.
 * Reset drops the bot's look, so it goes back to the default (MiPi's logo too). There is no Save.
 */
import { type CSSProperties, type KeyboardEvent, useContext, useId, useRef, useState } from "react";
import { ChoiceMark } from "./settings-ui.tsx";
import {
  BOT_MARK_SHAPES,
  type BotLook,
  type BotMarkShape,
  type BotMarkText,
  botMarkText,
  type ConversationSummary,
} from "../protocol.ts";
import { BotMark, BotMarksContext, defaultLook, MAIN_HUE } from "./marks.tsx";
import { LookSync, sameLook, sameText } from "./look-sync.ts";

const SHAPE_NAMES: Readonly<Record<BotMarkShape, string>> = {
  squircle: "Squircle",
  circle: "Circle",
  rounded: "Rounded",
  hexagon: "Hexagon",
};

/** Five quick hues around the wheel, MiPi's indigo first; the slider takes any other. */
const SWATCHES = [MAIN_HUE, 340, 28, 117, 190] as const;

/** The Letters choice: the default, two letters from the name, none, or the owner's own. */
type LettersChoice = "initial" | "initials" | "none" | "own";

const lettersChoice = (text: BotMarkText, initials: string | undefined): LettersChoice => {
  switch (text.kind) {
    case "initial":
      return "initial";
    case "none":
      return "none";
    case "letters":
      return text.text === initials ? "initials" : "own";
    case "emoji":
      return "own";
    default: {
      const _: never = text;
      return _;
    }
  }
};

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const firstOf = (text: string): string =>
  graphemes.segment(text)[Symbol.iterator]().next().value?.segment ?? "";

/**
 * Two letters for a name: the first of its first two words, its two capitals ("MiPi" → "MP"), or its first two. Only
 * what `botMarkText` takes as letters: a name that starts with an emoji or an invisible character, or whose letter
 * grows when capitalised ("ß" → "SS"), offers no initials chip rather than one the agent would refuse.
 */
export function nameInitials(name: string): string | undefined {
  const candidate = initialsOf(name);
  if (candidate === undefined) return undefined;
  const text = botMarkText(candidate);
  return typeof text !== "string" && text.kind === "letters" && text.text === candidate
    ? candidate
    : undefined;
}

function initialsOf(name: string): string | undefined {
  const words = name
    .trim()
    .split(/\s+/u)
    .filter((word) => word.length > 0);
  if (words.length >= 2) return (firstOf(words[0]!) + firstOf(words[1]!)).toLocaleUpperCase();
  const capitals = [...(words[0] ?? "").matchAll(/\p{Lu}/gu)].map(([capital]) => capital);
  if (capitals.length >= 2) return capitals.slice(0, 2).join("");
  const characters = [...graphemes.segment(words[0] ?? "")].map(({ segment }) => segment);
  if (characters.length < 2) return undefined;
  return characters[0]!.toLocaleUpperCase() + characters[1]!;
}

export function LookEditor({
  summary,
  disabled,
  onSave,
  random = Math.random,
}: {
  readonly summary: ConversationSummary;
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
  const fieldId = useId();
  const hueId = useId();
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

  // "Two letters or an emoji…" picked: its field shows, even before anything is typed in it.
  const [ownOpen, setOwnOpen] = useState(false);

  const commitTyped = (): void => {
    if (typed.trim().length === 0) {
      // Emptied: back to the first letter, and the choice says so instead of "Two letters or an emoji…".
      setOwnOpen(false);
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

  /** The slider's value, saved once it is let go, moved with keys, cancelled mid-touch or left: never twice. */
  const commitHue = (): void => send(draft);

  const shuffle = (): void => {
    const shape = BOT_MARK_SHAPES[Math.floor(random() * BOT_MARK_SHAPES.length)]!;
    save({ ...draft, shape, hue: Math.floor(random() * 360) });
  };

  const reset = (): void => {
    setDraft(fallback);
    setTyped("");
    setRefusal(undefined);
    send(null);
  };

  const initials = nameInitials(summary.name ?? summary.title ?? "");
  const name = summary.name ?? summary.title ?? "This bot";
  const letters = ownOpen ? "own" : lettersChoice(draft.text, initials);
  const unchanged = sync.current.held === null && sameLook(draft, fallback);

  return (
    <section className="look-editor" aria-label="Look">
      <header className="look-top">
        <span className="look-preview" style={{ "--bot-hue": draft.hue } as CSSProperties}>
          <BotMark summary={summary} activity="running" size="preview" look={draft} />
        </span>
        <span className="look-title">
          <strong>{name}</strong>
          <span>How {name} looks everywhere</span>
        </span>
        <button
          className="look-shuffle"
          type="button"
          aria-label="Shuffle the shape and colour"
          title="Shuffle"
          onClick={shuffle}
          disabled={disabled}
        >
          <ShuffleIcon />
        </button>
      </header>

      <div className="ui-group look-group" role="group" aria-label="Look">
        <div className="ui-row ui-row--plain look-row">
          <span className="ui-row-title">Shape</span>
          <span className="look-shapes" role="group" aria-label="Shape">
            {BOT_MARK_SHAPES.map((shape) => (
              <button
                key={shape}
                type="button"
                aria-pressed={draft.shape === shape}
                aria-label={SHAPE_NAMES[shape]}
                title={SHAPE_NAMES[shape]}
                onClick={() => save({ ...draft, shape })}
                disabled={disabled}
              >
                <BotMark
                  summary={summary}
                  activity="waiting"
                  look={{ ...draft, shape, text: { kind: "none" } }}
                />
              </button>
            ))}
          </span>
        </div>

        <label className="ui-row ui-row--plain ui-row--choice look-row">
          <span className="ui-row-title">Letters</span>
          <span className="ui-choice">
            <select
              className="ui-select"
              aria-label="Letters"
              value={letters}
              disabled={disabled}
              onChange={(event) => {
                const next = event.currentTarget.value as LettersChoice;
                setOwnOpen(next === "own");
                if (next === "initial") pickText({ kind: "initial" });
                else if (next === "none") pickText({ kind: "none" });
                else if (next === "initials" && initials !== undefined)
                  pickText({ kind: "letters", text: initials });
              }}
            >
              <option value="initial">
                {summary.kind === "main" ? "Mi logo" : "First letter"}
              </option>
              {initials === undefined ? null : <option value="initials">{initials}</option>}
              <option value="none">None</option>
              <option value="own">Two letters or an emoji…</option>
            </select>
            <ChoiceMark />
          </span>
        </label>
        {letters !== "own" ? null : (
          <label className="ui-row ui-row--plain ui-field look-row" htmlFor={fieldId}>
            <span className="ui-key">Your own</span>
            <input
              id={fieldId}
              value={typed}
              placeholder="Two letters or an emoji"
              aria-label="Your own letters or emoji"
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
          </label>
        )}

        <div className="ui-row ui-row--plain look-row look-colour">
          <span className="look-colour-head">
            <span className="ui-row-title">Colour</span>
            <span className="look-swatches" role="group" aria-label="Quick colours">
              {SWATCHES.map((hue) => (
                <button
                  key={hue}
                  type="button"
                  aria-label={`Hue ${hue}`}
                  aria-pressed={draft.hue === hue}
                  style={{ "--bot-hue": hue } as CSSProperties}
                  onClick={() => save({ ...draft, hue })}
                  disabled={disabled}
                />
              ))}
            </span>
          </span>
          <label className="visually-hidden" htmlFor={hueId}>
            Colour
          </label>
          <input
            id={hueId}
            className="look-hue-slider"
            type="range"
            min={0}
            max={359}
            step={1}
            value={draft.hue}
            style={{ "--bot-hue": draft.hue } as CSSProperties}
            onChange={(event) => setDraft({ ...draft, hue: Number(event.currentTarget.value) })}
            onPointerUp={commitHue}
            onPointerCancel={commitHue}
            onKeyUp={commitHue}
            onBlur={commitHue}
            disabled={disabled}
          />
        </div>
      </div>
      {refusal === undefined ? null : (
        <p className="look-refusal" id={hintId} role="alert">
          {refusal}
        </p>
      )}
      <footer className="look-foot">
        <span>Each pick saves at once.</span>
        <button
          className="ui-link"
          type="button"
          onClick={() => {
            setOwnOpen(false);
            reset();
          }}
          disabled={disabled || unchanged}
        >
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
