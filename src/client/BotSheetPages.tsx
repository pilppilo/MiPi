/** The pages of a phone's bot settings (MIPI-168) that a wide screen draws as menus and forms in its bot panel. */
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import {
  type BotPersonality,
  type CompactionPolicy,
  MAX_PERSONALITY_NOTE_CHARACTERS,
  normalizePersonalityNote,
  PERSONALITY_PRESET_INFO,
  type PersonalityPreset,
} from "../protocol.ts";
import { ownCompaction } from "./ConversationDetails.tsx";
import { CheckIcon } from "./marks.tsx";
import { type CompactionForm, compactionForm, compactionPolicy } from "./models-settings.ts";
import { useResetOn } from "./SettingsModelsSection.tsx";
import type { ConversationChange, MutationResult } from "./session/session-client.ts";
import { ActionRow, FieldRow, Footnote, Group, SwitchRow } from "./settings-ui.tsx";

interface PageProps {
  readonly active: boolean;
  readonly isVisible: () => boolean;
  readonly disabled: boolean;
  readonly onConfigure: (change: ConversationChange) => Promise<MutationResult>;
  /** A refusal was shown here, so it isn't shown again over the chat. */
  readonly onRefusalSeen: (message: string) => void;
}

/** One of a few, with a tick on the chosen one. */
export function PickRow({
  title,
  detail,
  swatch,
  on,
  disabled = false,
  onPick,
}: {
  readonly title: ReactNode;
  readonly detail?: string | undefined;
  /** A dot of this color before the title. */
  readonly swatch?: string;
  readonly on: boolean;
  readonly disabled?: boolean;
  readonly onPick: () => void;
}) {
  return (
    <button
      type="button"
      className="ui-row ui-row--plain ui-row--button pick-row"
      aria-pressed={on}
      disabled={disabled}
      onClick={() => {
        if (!on) onPick();
      }}
    >
      {swatch === undefined ? null : (
        <span className="pick-swatch" style={{ background: swatch }} aria-hidden="true" />
      )}
      <span className="ui-row-text">
        <span className="ui-row-title">{title}</span>
        {detail === undefined ? null : <small className="ui-row-detail">{detail}</small>}
      </span>
      {on ? <CheckIcon /> : null}
    </button>
  );
}

/** Sends a change, and keeps what to say about it. */
function useSend({ active, isVisible, disabled, onConfigure, onRefusalSeen }: PageProps) {
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const mounted = useRef(false);
  const version = useRef(0);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useLayoutEffect(
    () => () => {
      version.current++;
    },
    [active],
  );
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const say = (next: { readonly error?: string; readonly notice?: string }): void => {
    setError(next.error);
    setNotice(next.notice);
  };
  // The page stays mounted while it slides away: opened again before it has gone, it starts clean.
  useLayoutEffect(() => {
    if (!active) say({});
  }, [active]);
  /** True once the agent took it. */
  const send = async (change: ConversationChange, done: string): Promise<boolean> => {
    if (!active || disabled || pending.current) return false;
    const sent = version.current;
    pending.current = true;
    setBusy(true);
    say({});
    try {
      const result = await onConfigure(change);
      if (sent !== version.current || !mounted.current || !isVisible()) return false;
      if (!result.ok) {
        say({ error: result.message });
        onRefusalSeen(result.message);
        return false;
      }
      say({ notice: done });
      return true;
    } catch (error) {
      if (sent === version.current && mounted.current && isVisible())
        say({ error: error instanceof Error ? error.message : String(error) });
      return false;
    } finally {
      pending.current = false;
      if (mounted.current) setBusy(false);
    }
  };
  const status =
    error !== undefined ? (
      <Footnote tone="danger" role="alert">
        {error}
      </Footnote>
    ) : notice !== undefined ? (
      <Footnote role="status">{notice}</Footnote>
    ) : null;
  return { busy, send, say, status };
}

/** How a bot sounds: a preset, saved as it is picked, and an optional note with its own Save and Clear. */
export function PersonalityPage({
  value,
  ...props
}: PageProps & { readonly value: BotPersonality | undefined }) {
  const preset: PersonalityPreset = value?.preset ?? "default";
  const savedNote = value?.note ?? "";
  const [note, setNote] = useState(savedNote);
  const { busy, send, say, status } = useSend(props);
  const disabled = props.disabled || busy;
  // The saved note changed, here or in another tab: the box follows. A preset picked keeps an unsaved draft.
  useResetOn(savedNote, () => setNote(savedNote));
  const clean = normalizePersonalityNote(note);
  const length = [...(clean ?? "")].length;
  const tooLong = length > MAX_PERSONALITY_NOTE_CHARACTERS;
  const personality = (next: PersonalityPreset, text: string | undefined): BotPersonality =>
    text === undefined ? { preset: next } : { preset: next, note: text };
  return (
    <>
      <Group label="Personality">
        {PERSONALITY_PRESET_INFO.map((info) => (
          <PickRow
            key={info.id}
            title={info.label}
            detail={info.description}
            on={info.id === preset}
            disabled={disabled}
            onPick={() => void send({ personality: personality(info.id, value?.note) }, "Saved.")}
          />
        ))}
      </Group>
      <Group
        caption="Style notes"
        footnote={`How it sounds, never what it may do. ${length} of ${MAX_PERSONALITY_NOTE_CHARACTERS} characters.`}
      >
        <textarea
          className="phone-note"
          rows={4}
          value={note}
          disabled={disabled}
          aria-label="Style notes"
          aria-invalid={tooLong}
          placeholder="Dry humor, push back on weak assumptions"
          onChange={(event) => {
            setNote(event.currentTarget.value);
            say({});
          }}
        />
        {note === savedNote ? null : (
          <ActionRow
            disabled={disabled || tooLong}
            onClick={() =>
              void send({ personality: personality(preset, clean) }, "Saved.").then((ok) => {
                // As it was kept, even when it comes to the saved one and no update arrives.
                if (ok) setNote(clean ?? "");
              })
            }
          >
            Save notes
          </ActionRow>
        )}
        {savedNote === "" && note === "" ? null : (
          <ActionRow
            disabled={disabled}
            onClick={() => {
              if (savedNote === "") {
                setNote("");
                say({});
                return;
              }
              // The box empties only once the agent has cleared the note, so a failure keeps it.
              void send({ personality: { preset } }, "Cleared.").then((ok) => {
                if (ok) setNote("");
              });
            }}
          >
            Clear notes
          </ActionRow>
        )}
      </Group>
      {status}
    </>
  );
}

/** When a bot sums up its older messages: the agent's defaults, or numbers of its own with a Save. */
export function ContextPage({
  own,
  defaults,
  contextWindow,
  modelName,
  ...props
}: PageProps & {
  readonly own: Readonly<Partial<CompactionPolicy>> | undefined;
  readonly defaults: CompactionPolicy;
  readonly contextWindow: number | undefined;
  readonly modelName: string | undefined;
}) {
  const fields = ownCompaction(own);
  const hasOwn = Object.keys(fields).length > 0;
  const saved = compactionForm({ ...defaults, ...fields });
  const [custom, setCustom] = useState(hasOwn);
  const [form, setForm] = useState(saved);
  const { busy, send, say, status } = useSend(props);
  const disabled = props.disabled || busy;
  useResetOn(JSON.stringify([fields, defaults]), () => {
    setForm(saved);
    setCustom(hasOwn);
  });
  const change = (next: Partial<CompactionForm>): void => {
    setForm({ ...form, ...next });
    say({});
  };
  const field = (label: string, key: keyof Omit<CompactionForm, "enabled">) => (
    <FieldRow label={label}>
      <input
        inputMode="numeric"
        value={form[key]}
        disabled={disabled}
        onChange={(event) => change({ [key]: event.currentTarget.value })}
      />
    </FieldRow>
  );
  const changed = !hasOwn || JSON.stringify(form) !== JSON.stringify(saved);
  return (
    <>
      <Group
        label="Context"
        {...(custom
          ? {}
          : { footnote: "Off: it follows the defaults in Settings, Models & Providers." })}
      >
        <SwitchRow
          title="Custom for this bot"
          checked={custom}
          disabled={disabled}
          onChange={(on) => {
            say({});
            if (!on && hasOwn) {
              // Off only once the agent dropped them: a refusal leaves the bot's own values showing.
              void send({ compaction: null }, "Back to the agent's defaults.");
              return;
            }
            setForm(saved);
            setCustom(on);
          }}
        />
      </Group>
      {custom ? (
        <Group
          label="Summaries"
          footnote={
            <>
              In tokens. Start early at 0 is off.
              {contextWindow === undefined
                ? ""
                : ` ${modelName ?? "The model"} holds ${contextWindow.toLocaleString("en-US")}.`}
            </>
          }
        >
          <SwitchRow
            title="Summarise when full"
            checked={form.enabled}
            disabled={disabled}
            onChange={(enabled) => change({ enabled })}
          />
          {field("Room for the answer", "reserveTokens")}
          {field("Keep word for word", "keepRecentTokens")}
          {field("Start early at", "backgroundTokens")}
          {changed ? (
            <ActionRow
              disabled={disabled}
              onClick={() => {
                const policy = compactionPolicy(form, contextWindow);
                if (policy.ok) void send({ compaction: policy.value! }, "Saved.");
                else say({ error: policy.reason });
              }}
            >
              Save
            </ActionRow>
          ) : null}
        </Group>
      ) : null}
      {status}
    </>
  );
}
