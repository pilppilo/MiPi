import { type SubmitEvent, useCallback, useLayoutEffect, useRef, useState } from "react";
import {
  type BotLook,
  type ConversationSummary,
  FACE_SHAPES,
  MAX_BOT_NAME_CHARACTERS,
  MAX_BOT_PURPOSE_CHARACTERS,
  type Options,
} from "../protocol.ts";
import { ColorPicker, ShapePicker } from "./LookPicker.tsx";
import { BotMark, CheckIcon, CloseIcon, defaultLook, PHONE_LAYOUT } from "./marks.tsx";
import { PickRow } from "./BotSheetPages.tsx";
import { Sheet, SheetBar } from "./Sheet.tsx";
import { Footnote, Group } from "./settings-ui.tsx";
import type { CreationRefusal } from "./session/session-client.ts";
import { useMedia } from "./useMedia.ts";
import { profileName, profileSummary } from "./names.ts";

/** The bot being made: it has no id yet, and always shows the look picked here. */
const DRAFT_BOT: ConversationSummary = { id: 0, kind: "bot" };

/** The look New bot starts on: the one the next conversation's id would have by default. */
export const nextLook = (conversations: readonly ConversationSummary[]): BotLook =>
  defaultLook({ id: Math.max(0, ...conversations.map(({ id }) => id)) + 1, kind: "bot" });

/** Shape and color for a new bot (MIPI-225): faces only, Legacy is in its Appearance. */
function LookRows({
  look,
  disabled,
  onChange,
}: {
  readonly look: BotLook;
  readonly disabled: boolean;
  readonly onChange: (look: BotLook) => void;
}) {
  const setHue = (hue: number): void => onChange({ ...look, hue });
  return (
    <div className="look-rows">
      <ShapePicker
        summary={DRAFT_BOT}
        shapes={FACE_SHAPES}
        look={look}
        disabled={disabled}
        onPick={(shape) => onChange({ ...look, shape })}
      />
      <ColorPicker hue={look.hue} disabled={disabled} onPick={setHue} onSlide={setHue} />
    </div>
  );
}

/** "New bot": a name and a purpose (its fixed instructions), on a toolkit the pickers offer (COD-197). */
export function NewBotForm({
  profiles,
  options,
  firstLook,
  disabled,
  onCreate,
  onCreated,
  onCancel,
}: {
  readonly profiles: readonly string[];
  readonly options: Options | undefined;
  /** The look it starts on, or none when the agent can't save one with the bot. */
  readonly firstLook: BotLook | undefined;
  readonly disabled: boolean;
  readonly onCreate: (
    bot: {
      readonly name: string;
      readonly purpose: string;
      readonly profile: string;
      readonly look?: BotLook;
    },
    onRefusal: CreationRefusal,
  ) => Promise<boolean>;
  /** The bot was made, and a phone's sheet is off the screen. */
  readonly onCreated: () => void;
  readonly onCancel: () => void;
}) {
  const phone = useMedia(PHONE_LAYOUT);
  const [name, setName] = useState("");
  const [purpose, setPurpose] = useState("");
  const [profile, setProfile] = useState(profiles[0] ?? "default");
  const [picked, setPicked] = useState(firstLook);
  // Gone with the agent that could keep it, if an older one answers while this is open.
  const look = firstLook === undefined ? undefined : (picked ?? firstLook);
  const [creating, setCreating] = useState(false);
  const [refusal, setRefusal] = useState<string>();
  const createdRef = useRef(onCreated);
  const formRef = useRef<HTMLFormElement>(null);
  useLayoutEffect(() => {
    createdRef.current = onCreated;
  }, [onCreated]);
  // The bot is made: nothing more is sent while a phone's sheet slides away, and that isn't a cancel.
  const made = useRef(false);
  const pending = useRef(false);
  const completed = useRef(false);
  const finish = useCallback(() => {
    if (completed.current) return;
    completed.current = true;
    createdRef.current();
  }, []);
  useLayoutEffect(() => {
    // A breakpoint change can unmount the departing sheet before its close timer runs.
    if (made.current) finish();
  }, [phone, finish]);
  const ready = name.trim().length > 0 && purpose.trim().length > 0 && !creating && !disabled;
  /** True once the bot is made. `creating` then stays on, so it can't be made twice. */
  const create = async (): Promise<boolean> => {
    if (!ready || pending.current || made.current) return false;
    pending.current = true;
    setCreating(true);
    setRefusal(undefined);
    let reported = false;
    const show = (message: string): boolean => {
      if (formRef.current?.closest("[inert]") !== null) return false;
      reported = true;
      setRefusal(message);
      return true;
    };
    try {
      made.current = await onCreate(
        {
          name: name.trim(),
          purpose: purpose.trim(),
          profile,
          ...(look === undefined ? {} : { look }),
        },
        show,
      );
      if (!made.current && !reported) show("Couldn't create the bot. Try again.");
    } catch (error) {
      show(error instanceof Error ? error.message : String(error));
    } finally {
      pending.current = false;
      if (!made.current) setCreating(false);
    }
    return made.current;
  };
  const submit = async (event: SubmitEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if ((await create()) && formRef.current !== null) finish();
  };

  if (phone) {
    return (
      <Sheet
        title="New bot"
        size="tall"
        bar={false}
        canDismiss={() => !pending.current}
        onClose={() => {
          if (made.current) finish();
          else onCancel();
        }}
      >
        {(close) => (
          <form
            ref={formRef}
            id="new-bot-form"
            className="phone-new-bot"
            onSubmit={(event) => {
              event.preventDefault();
              const submitted = event.currentTarget;
              void create().then((done) => {
                if (!done || formRef.current === null) return;
                if (formRef.current === submitted) close();
                else finish();
              });
            }}
          >
            <SheetBar
              title="New bot"
              closeDisabled={creating}
              onClose={() => close()}
              action={
                <button
                  className="phone-round phone-done"
                  type="submit"
                  disabled={!ready}
                  aria-label="Create bot"
                >
                  <CheckIcon />
                </button>
              }
            />
            <div className="phone-sheet-scroll">
              {refusal !== undefined ? (
                <Footnote tone="danger" role="alert">
                  {refusal}
                </Footnote>
              ) : null}
              <div className="phone-identity phone-identity--new">
                <BotMark
                  summary={DRAFT_BOT}
                  activity={undefined}
                  size="preview"
                  {...(look === undefined ? {} : { look })}
                />
                <input
                  value={name}
                  disabled={creating || disabled}
                  maxLength={MAX_BOT_NAME_CHARACTERS}
                  placeholder="Name"
                  aria-label="Name"
                  autoComplete="off"
                  onChange={(event) => setName(event.currentTarget.value)}
                />
              </div>
              {look === undefined ? null : (
                <LookRows look={look} disabled={creating || disabled} onChange={setPicked} />
              )}
              <Group
                caption="What it's for"
                footnote="This becomes its standing instructions. It can't be changed later."
              >
                <textarea
                  className="phone-note"
                  value={purpose}
                  disabled={creating || disabled}
                  maxLength={MAX_BOT_PURPOSE_CHARACTERS}
                  rows={4}
                  aria-label="What it's for"
                  placeholder="Plan my week and keep my Linear issues tidy."
                  onChange={(event) => setPurpose(event.currentTarget.value)}
                />
              </Group>
              <Group caption="What it can use">
                {profiles.map((id) => (
                  <PickRow
                    key={id}
                    title={profileName(id, options)}
                    detail={profileSummary(id, options)}
                    on={id === profile}
                    disabled={creating || disabled}
                    onPick={() => setProfile(id)}
                  />
                ))}
              </Group>
            </div>
          </form>
        )}
      </Sheet>
    );
  }
  return (
    <form
      ref={formRef}
      id="new-bot-form"
      className="new-bot-form sheet"
      role="dialog"
      aria-modal="true"
      aria-labelledby="new-bot-heading"
      onSubmit={submit}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.nativeEvent.isComposing && event.keyCode !== 229) {
          event.stopPropagation();
          if (!pending.current && !made.current) onCancel();
        }
      }}
    >
      <header className="sheet-header">
        <h2 id="new-bot-heading">New bot</h2>
        <button
          className="round-button"
          type="button"
          aria-label="Cancel"
          disabled={creating}
          onClick={() => {
            if (!pending.current && !made.current) onCancel();
          }}
        >
          <CloseIcon />
        </button>
      </header>
      {refusal === undefined ? null : (
        <Footnote tone="danger" role="alert">
          {refusal}
        </Footnote>
      )}
      <label className="field">
        <span className="field-label">Name</span>
        <input
          value={name}
          disabled={creating}
          maxLength={MAX_BOT_NAME_CHARACTERS}
          placeholder="Planner"
          onChange={(event) => setName(event.currentTarget.value)}
          required
          autoFocus
        />
      </label>
      {look === undefined ? null : (
        <div className="new-bot-look">
          <BotMark summary={DRAFT_BOT} activity={undefined} size="preview" look={look} />
          <LookRows look={look} disabled={creating || disabled} onChange={setPicked} />
        </div>
      )}
      <label className="field">
        <span className="field-label">What it's for</span>
        <textarea
          value={purpose}
          disabled={creating}
          maxLength={MAX_BOT_PURPOSE_CHARACTERS}
          rows={3}
          placeholder="Plan my week and keep my Linear issues tidy."
          onChange={(event) => setPurpose(event.currentTarget.value)}
          required
        />
        <span className="field-hint">
          This becomes its standing instructions. It can't be changed later.
        </span>
      </label>
      <fieldset className="toolkit-choices" disabled={creating}>
        <legend className="field-label">What it can use</legend>
        {profiles.map((id) => {
          const summary = profileSummary(id, options);
          return (
            <label key={id} className="toolkit-choice">
              <input
                type="radio"
                name="toolkit"
                value={id}
                checked={profile === id}
                onChange={() => setProfile(id)}
              />
              <span className="toolkit-choice-text">
                <strong>{profileName(id, options)}</strong>
                {summary === undefined ? null : <span>{summary}</span>}
              </span>
            </label>
          );
        })}
      </fieldset>
      <div className="new-bot-actions">
        <button className="primary-button" type="submit" disabled={!ready}>
          {creating ? "Creating…" : "Create bot"}
        </button>
      </div>
    </form>
  );
}
