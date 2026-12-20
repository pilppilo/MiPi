import { type ReactNode, useEffect, useRef, useState } from "react";
import {
  type CompactionPolicy,
  type ConversationSummary,
  MAX_PERSONALITY_NOTE_CHARACTERS,
  normalizePersonalityNote,
  PERSONALITY_PRESET_INFO,
} from "../protocol.ts";
import { LookEditor } from "./LookEditor.tsx";
import { BotMark } from "./marks.tsx";
import { currentModel, ModelPane, Tick } from "./ModelPane.tsx";
import { compactionForm, compactionPolicy } from "./models-settings.ts";
import { conversationLabel, profileName, profileSummary } from "./names.ts";
import { NameForm } from "./NameForm.tsx";
import { pan } from "./pan.ts";
import { Sheet, SheetBar } from "./Sheet.tsx";
import {
  ActionRow,
  ChoiceRow,
  FieldRow,
  Footnote,
  Group,
  ICONS,
  NavRow,
  SwitchRow,
} from "./settings-ui.tsx";
import type { PiSession } from "./usePiSession.ts";

export type BotSheetPage =
  | "Appearance"
  | "Personality"
  | "Model"
  | "Toolkit"
  | "Context"
  | "Plugs"
  | "Rename";
type Page = BotSheetPage;

const KIND = { main: "Your agent", bot: "Purpose bot", cobot: "Cobot", chat: "Side chat" } as const;

/** Sample only: the mockup's made-up calendar plug, kept per bot while the page is open. */
const PLUG_ACTIONS = ["Read events", "Create events", "Delete events"] as const;
const plugs = new Map<number, readonly string[]>();

/** A bot's settings: one tall sheet. Each row pushes a page in from the right, and a swipe takes it back. */
export function BotSheet({
  session,
  bot,
  showSystem,
  onShowSystem,
  onActivity,
  start,
  onClose,
}: {
  /** Opens on this page: Back from it closes the sheet. */
  readonly start?: BotSheetPage;
  readonly session: PiSession;
  readonly bot: ConversationSummary;
  readonly showSystem: boolean;
  readonly onShowSystem: (show: boolean) => void;
  readonly onActivity?: () => void;
  readonly onClose: () => void;
}) {
  const [page, setPage] = useState<Page | undefined>(start);
  const [pushed, setPushed] = useState(start !== undefined);
  const [archiving, setArchiving] = useState(false);
  const stack = useRef<HTMLDivElement>(null);
  const [access, setAccess] = useState(() => plugs.get(bot.id) ?? ["Allow", "Ask first", "Block"]);
  const name = conversationLabel(bot);
  const isBot = bot.kind === "main" || bot.kind === "bot";
  const options = session.options;
  const configure = (change: Parameters<PiSession["configureConversation"]>[1]) =>
    session.configureConversation(bot.id, change);

  const go = (next: Page) => {
    setPage(next);
    requestAnimationFrame(() => requestAnimationFrame(() => setPushed(true)));
  };
  const back = () => setPushed(false);

  useEffect(() => {
    const el = stack.current!;
    return pan(el, {
      axis: "x",
      begin: (target) =>
        start === undefined &&
        el.classList.contains("is-pushed") &&
        !target.closest("input, textarea, [data-no-drag], .look-shapes"),
      accept: (distance) => {
        if (distance < 0) return false;
        el.classList.add("is-held");
        return true;
      },
      move: (distance) =>
        el.style.setProperty("--push", String(1 - Math.max(0, distance) / el.offsetWidth)),
      end: (distance, speed) => {
        el.classList.remove("is-held");
        el.style.removeProperty("--push");
        if (distance > el.offsetWidth * 0.4 || (speed > 0.4 && distance > 20)) setPushed(false);
      },
    });
  }, []);

  const now = currentModel(session);
  const preset = PERSONALITY_PRESET_INFO.find(
    ({ id }) => id === (bot.personality?.preset ?? "default"),
  );
  const profile = bot.profile ?? (bot.kind === "main" ? "main" : "default");
  const row = (title: Page, icon: string, value?: ReactNode) => (
    <NavRow title={title} icon={icon} value={value} onClick={() => go(title)} />
  );

  const pages: Record<Page, () => ReactNode> = {
    Model: () => <ModelPane session={session} />,
    Appearance: () => (
      <div className="n-scroll">
        <LookEditor
          summary={bot}
          disabled={false}
          onSave={(look) => session.setBotMark(bot.id, look)}
        />
      </div>
    ),
    Personality: () => (
      <Personality bot={bot} onSave={(personality) => configure({ personality })} />
    ),
    Context: () => <Context session={session} onSave={(compaction) => configure({ compaction })} />,
    Toolkit: () => (
      <div className="n-scroll">
        <Group label="Toolkit">
          {(options?.profiles ?? []).map(({ id }) => (
            <PickRow
              key={id}
              title={profileName(id, options)}
              detail={profileSummary(id, options)}
              on={id === profile}
              onPick={() => void configure({ profile: id })}
            />
          ))}
        </Group>
      </div>
    ),
    Plugs: () => (
      <div className="n-scroll">
        <Group
          caption="Calendar"
          footnote={`Ask first pauses ${name} until you approve. Sample data: no calendar is connected.`}
        >
          {PLUG_ACTIONS.map((title, index) => (
            <ChoiceRow
              key={title}
              title={title}
              value={access[index] ?? "Block"}
              options={["Allow", "Ask first", "Block"].map((value) => ({ value, label: value }))}
              onChange={(value) => {
                const next = access.map((old, at) => (at === index ? value : old));
                plugs.set(bot.id, next);
                setAccess(next);
              }}
            />
          ))}
        </Group>
      </div>
    ),
    Rename: () => (
      <div className="n-scroll n-rename">
        <NameForm
          label="Rename"
          name={bot.name ?? ""}
          disabled={false}
          onSave={(next) => {
            session.renameBot(bot.id, next);
            back();
          }}
          onCancel={back}
        />
      </div>
    ),
  };

  return (
    <Sheet
      label={`${name} settings`}
      size="tall"
      onClose={onClose}
      onEscape={() => {
        if (start !== undefined) return false;
        if (pushed) back();
        return pushed;
      }}
    >
      {(close) => (
        <>
          <div ref={stack} className={pushed ? "n-stack is-pushed" : "n-stack"}>
            <div className="n-page" inert={pushed}>
              <SheetBar title="" onLeft={() => close()} />
              <div className="n-scroll">
                <div className="n-identity">
                  <BotMark summary={bot} activity={undefined} size="preview" />
                  <h2>{name}</h2>
                  <p>{KIND[bot.kind ?? "chat"]}</p>
                </div>
                {bot.purpose === undefined ? null : (
                  <Group caption="Purpose" plain>
                    <p className="n-purpose">{bot.purpose}</p>
                  </Group>
                )}
                <Group label="How it works">
                  {row("Model", ICONS.models, now?.name)}
                  {bot.kind === "bot"
                    ? row("Toolkit", ICONS.browser, profileName(profile, options))
                    : null}
                  {isBot
                    ? row(
                        "Plugs",
                        ICONS.plugs,
                        `${access.filter((value) => value !== "Block").length} of 3`,
                      )
                    : null}
                  {row("Context", ICONS.usage)}
                </Group>
                <Group label="How it comes across">
                  {isBot ? row("Personality", ICONS.general, preset?.label) : null}
                  {isBot ? row("Appearance", ICONS.theme) : null}
                  {isBot ? null : row("Rename", ICONS.general)}
                </Group>
                <Group label="More">
                  {onActivity === undefined ? null : (
                    <NavRow
                      title="Activity"
                      icon={ICONS.diagnostics}
                      onClick={() => close(onActivity)}
                    />
                  )}
                  <SwitchRow
                    title="Show system entries"
                    icon={ICONS.archived}
                    checked={showSystem}
                    onChange={onShowSystem}
                  />
                </Group>
                {bot.kind === "main" ? null : (
                  <Group label="Archive">
                    <button
                      type="button"
                      className="ui-row ui-row--button ui-row--danger"
                      onClick={() => setArchiving(true)}
                    >
                      <span className="ui-row-title">Archive {name}</span>
                    </button>
                  </Group>
                )}
              </div>
            </div>
            <div className="n-page n-page--sub" inert={!pushed}>
              {page === undefined ? null : (
                <>
                  <SheetBar
                    title={page}
                    subtitle={name}
                    back={start === undefined}
                    onLeft={start === undefined ? back : () => close()}
                  />
                  {pages[page]()}
                </>
              )}
            </div>
          </div>
          {archiving ? (
            <Sheet label={`Archive ${name}?`} onClose={() => setArchiving(false)}>
              {(closeAsk) => (
                <div className="n-ask">
                  <h2>Archive {name}?</h2>
                  <p>Its chat becomes read-only. You can restore it from Settings.</p>
                  <button
                    type="button"
                    className="n-big n-big--danger"
                    onClick={() => closeAsk(() => close(() => void session.archiveBot(bot.id)))}
                  >
                    Archive
                  </button>
                  <button type="button" className="n-big" onClick={() => closeAsk()}>
                    Cancel
                  </button>
                </div>
              )}
            </Sheet>
          ) : null}
        </>
      )}
    </Sheet>
  );
}

export function PickRow({
  title,
  detail,
  on,
  onPick,
}: {
  readonly title: string;
  readonly detail?: string | undefined;
  readonly on: boolean;
  readonly onPick: () => void;
}) {
  return (
    <button type="button" className="ui-row n-model" aria-pressed={on} onClick={onPick}>
      <span className="ui-row-text">
        <span className="ui-row-title">{title}</span>
        {detail === undefined ? null : <small className="ui-row-detail">{detail}</small>}
      </span>
      {on ? <Tick /> : null}
    </button>
  );
}

function Personality({
  bot,
  onSave,
}: {
  readonly bot: ConversationSummary;
  readonly onSave: (next: NonNullable<ConversationSummary["personality"]>) => unknown;
}) {
  const preset = bot.personality?.preset ?? "default";
  const saved = bot.personality?.note ?? "";
  const [note, setNote] = useState(saved);
  const clean = normalizePersonalityNote(note);
  const length = [...(clean ?? "")].length;
  const save = (next: typeof preset, text: string | undefined) =>
    void onSave(text === undefined ? { preset: next } : { preset: next, note: text });
  return (
    <div className="n-scroll">
      <Group label="Personality">
        {PERSONALITY_PRESET_INFO.map((info) => (
          <PickRow
            key={info.id}
            title={info.label}
            detail={info.description}
            on={info.id === preset}
            onPick={() => save(info.id, bot.personality?.note)}
          />
        ))}
      </Group>
      <Group caption="Style notes">
        <textarea
          className="n-note"
          rows={4}
          value={note}
          aria-label="Style notes"
          placeholder="Dry humor, push back on weak assumptions"
          onChange={(event) => setNote(event.currentTarget.value)}
        />
        {(clean ?? "") === saved ? null : (
          <ActionRow
            disabled={length > MAX_PERSONALITY_NOTE_CHARACTERS}
            onClick={() => save(preset, clean)}
          >
            Save notes
          </ActionRow>
        )}
      </Group>
      <Footnote>
        How it sounds, never what it may do. {length} of {MAX_PERSONALITY_NOTE_CHARACTERS}{" "}
        characters.
      </Footnote>
    </div>
  );
}

function Context({
  session,
  onSave,
}: {
  readonly session: PiSession;
  readonly onSave: (next: CompactionPolicy | null) => unknown;
}) {
  const now = currentModel(session);
  const own = session.activeConversation?.agent?.compaction;
  const custom = own !== undefined && own !== now?.options.compaction;
  const [form, setForm] = useState(() => compactionForm({ ...now!.options.compaction, ...own }));
  const [error, setError] = useState<string>();
  const window = now?.model?.contextWindow;
  const commit = (next: typeof form) => {
    setForm(next);
    const checked = compactionPolicy(next, window);
    if (checked.ok) {
      setError(undefined);
      void onSave(checked.value!);
    } else setError(checked.reason);
  };
  const field = (label: string, key: "reserveTokens" | "keepRecentTokens" | "backgroundTokens") => (
    <FieldRow label={label}>
      <input
        inputMode="numeric"
        value={form[key]}
        onChange={(event) => setForm({ ...form, [key]: event.currentTarget.value })}
        onBlur={() => commit(form)}
      />
    </FieldRow>
  );
  return (
    <div className="n-scroll">
      <Group
        label="Context"
        footnote={
          custom ? undefined : "Off: it follows the defaults in Settings, Models & Providers."
        }
      >
        <SwitchRow
          title="Custom for this bot"
          checked={custom}
          onChange={(on) => {
            setError(undefined);
            if (on) commit(compactionForm(now!.options.compaction));
            else void onSave(null);
          }}
        />
      </Group>
      {custom ? (
        <>
          <Group label="Summaries">
            <SwitchRow
              title="Summarise when full"
              checked={form.enabled}
              onChange={(enabled) => commit({ ...form, enabled })}
            />
            {field("Room for the answer", "reserveTokens")}
            {field("Keep word for word", "keepRecentTokens")}
            {field("Start early at", "backgroundTokens")}
          </Group>
          {error === undefined ? (
            <Footnote>
              In tokens. {now?.name} holds {window?.toLocaleString("en-US")}.
            </Footnote>
          ) : (
            <Footnote tone="danger" role="alert">
              {error}
            </Footnote>
          )}
        </>
      ) : null}
    </div>
  );
}
