/**
 * A phone's model choice (MIPI-168): one pill in the message box, and the panel it opens above it (MIPI-228), with how
 * hard the chosen model thinks and the models by provider. Bot settings has the same on a page of its own. Each pick
 * saves at once. A wide screen keeps the two menus.
 */
import {
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type RefObject,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type {
  ModelChoice,
  ModelOptions,
  ModelRef,
  ModelThinkingLevel,
  Options,
} from "../protocol.ts";
import {
  clampEffort,
  effortLevels,
  effortName,
  findModel,
  groupModels,
  modelKey,
  modelOptions,
  parseModelKey,
} from "./models-settings.ts";
import { CheckIcon } from "./marks.tsx";
import { modelName } from "./names.ts";
import type { ConversationChange, MutationResult } from "./session/session-client.ts";
import type { ConversationSnapshot } from "./session/session-state.ts";

/** How long a saved pick shows before what the agent holds wins again, if it never says it changed. */
const SETTLE_MS = 2_000;

export interface RunningModel {
  readonly options: ModelOptions;
  readonly ref: ModelRef;
  /** Undefined when the conversation's model is no longer offered. */
  readonly model: ModelChoice | undefined;
  readonly name: string;
  /** How hard it thinks: `chosenEffort`, as far as the model goes. */
  readonly effort: ModelThinkingLevel;
  /** What was asked for. A new model takes this one, so a model that is gone doesn't turn it off. */
  readonly chosenEffort: ModelThinkingLevel;
}

/** What a conversation runs on now; undefined with no models to pick, or from an agent that sends them by id alone. */
export function runningModel(
  options: Options | undefined,
  conversation: ConversationSnapshot | undefined,
): RunningModel | undefined {
  const known = modelOptions(options);
  if (known === undefined || known.models.length === 0) return undefined;
  const agent = conversation?.agent;
  const ref = agent?.model ?? known.defaultModel;
  const model = findModel(known, ref);
  const chosenEffort = agent?.thinkingLevel ?? known.defaultThinkingLevel ?? "off";
  return {
    options: known,
    ref,
    model,
    name: model?.name ?? modelName(ref.modelId, options),
    effort: clampEffort(model, chosenEffort),
    chosenEffort,
  };
}

const tokens = (count: number): string =>
  count >= 1_000_000 ? `${+(count / 1_000_000).toFixed(1)}M` : `${Math.round(count / 1_000)}K`;

const readsImages = (model: ModelChoice): boolean => model.input.includes("image");

const about = (model: ModelChoice): string =>
  `${tokens(model.contextWindow)} context${readsImages(model) ? ", reads images" : ""}`;

/**
 * What was just picked, shown at once: until the agent's own value moves, the pick is refused, or it settles unchanged.
 */
function usePicked<T extends string>(
  current: T,
  send: (value: T) => Promise<MutationResult> | void,
  onRefusal: (pick: number, message: string | undefined, reported?: boolean) => void,
  beginPick: () => number,
  canPick: () => boolean,
  isVisible: () => boolean,
  active: boolean,
): readonly [shown: T, pick: (value: T) => void] {
  const [picked, setPicked] = useState<T>();
  const requested = useRef<T | undefined>(undefined);
  const latest = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const reset = () => {
    requested.current = undefined;
    setPicked(undefined);
  };
  useEffect(() => {
    clearTimeout(timer.current);
    requested.current = undefined;
    setPicked(undefined);
  }, [current, active]);
  useLayoutEffect(
    () => () => {
      latest.current++;
      clearTimeout(timer.current);
    },
    [active],
  );
  const pick = (value: T): void => {
    if (!canPick() || value === (requested.current ?? picked ?? current)) return;
    const turn = ++latest.current;
    const request = beginPick();
    clearTimeout(timer.current);
    requested.current = value;
    setPicked(value);
    onRefusal(request, undefined);
    const settle = async () => {
      try {
        const result = await send(value);
        if (turn !== latest.current || !isVisible()) return;
        if (result !== undefined && !result.ok) {
          reset();
          onRefusal(request, result.message, true);
          return;
        }
        timer.current = setTimeout(reset, SETTLE_MS);
      } catch (error) {
        if (turn !== latest.current || !isVisible()) return;
        reset();
        onRefusal(request, error instanceof Error ? error.message : String(error));
      }
    };
    void settle();
  };
  return [picked ?? current, pick];
}

interface ModelPaneProps {
  readonly running: RunningModel;
  readonly configurable: boolean;
  readonly disabled: boolean;
  readonly onConfigure: (change: ConversationChange) => Promise<MutationResult> | void;
  readonly onRefusalSeen: (message: string) => void;
  readonly active?: boolean;
  readonly canPick?: () => boolean;
}

/** Moves along a radio group with the arrow keys, picking as it goes. */
function moveRadio(event: KeyboardEvent<HTMLElement>): void {
  const direction =
    event.key === "ArrowDown" || event.key === "ArrowRight"
      ? 1
      : event.key === "ArrowUp" || event.key === "ArrowLeft"
        ? -1
        : 0;
  if (direction === 0) return;
  const rows = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
  const at = rows.findIndex((row) => row === document.activeElement);
  if (at === -1) return;
  event.preventDefault();
  const next = rows[(at + direction + rows.length) % rows.length]!;
  next.focus({ preventScroll: true });
  next.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  next.click();
}

/** Room kept above the panel, so it never runs under the chat's header. */
const PANEL_TOP = 8;
/** With a screen keyboard up it may cover the header, rather than be too low to use. */
const PANEL_LEAST = 200;

/**
 * The panel over the chat, above the message box (MIPI-228). It isn't modal: the message box keeps its focus, and so a
 * phone's keyboard stays up. A press outside it, Esc, the pill or typing closes it.
 */
export function ModelPanel({
  id,
  pillRef,
  imagesAttached,
  focusInside,
  onClose,
  ...props
}: ModelPaneProps & {
  readonly id: string;
  readonly pillRef: RefObject<HTMLButtonElement | null>;
  /** A picture waits in the message box: models that can't read it say so. */
  readonly imagesAttached: boolean;
  /** Opened from the keyboard: its first choice takes the focus, and the pill gets it back. */
  readonly focusInside: boolean;
  readonly onClose: () => void;
}) {
  const { running, configurable, disabled } = props;
  const panelRef = useRef<HTMLDivElement>(null);
  const { listRef, refusal, level, pickLevel, chosen, pickModel, model, groups, canPick } =
    useModelPicks(props);
  const levels = effortLevels(model);
  const shownLevel = clampEffort(model, level);

  useLayoutEffect(() => {
    const panel = panelRef.current!;
    const fit = () => {
      const box = panel.parentElement!.getBoundingClientRect();
      const header = document.querySelector(".conversation-titlebar")?.getBoundingClientRect();
      const room = box.top - Math.max(0, header?.bottom ?? 0) - 2 * PANEL_TOP;
      panel.style.maxBlockSize = `${Math.max(PANEL_LEAST, room)}px`;
    };
    fit();
    // What is chosen is in view, whichever provider has it and however many levels there are.
    for (const row of panel.querySelectorAll<HTMLElement>('[aria-checked="true"]'))
      row.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    if (focusInside)
      panel
        .querySelector<HTMLElement>('[role="radio"][tabindex="0"]')
        ?.focus({ preventScroll: true });
    // The chat's size follows the keyboard, to the end of its animation, and the message box grows with its text.
    const resized = new ResizeObserver(fit);
    resized.observe(panel.parentElement!);
    const view = panel.closest(".conversation-view");
    if (view !== null) resized.observe(view);
    return () => resized.disconnect();
  }, []);

  const close = useEffectEvent((back: boolean) => {
    // The connection may have gone meanwhile, and a pill that is off can't take it.
    if (back && pillRef.current?.disabled === false) pillRef.current.focus({ preventScroll: true });
    onClose();
  });
  useEffect(() => {
    const outside = (event: globalThis.PointerEvent) => {
      if (
        event.target instanceof Node &&
        !panelRef.current?.contains(event.target) &&
        !pillRef.current?.contains(event.target)
      )
        close(false);
    };
    // Before the window's own Esc, which would stop the reply.
    const key = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      close(focusInside || panelRef.current?.contains(document.activeElement) === true);
    };
    document.addEventListener("pointerdown", outside);
    window.addEventListener("keydown", key, true);
    return () => {
      document.removeEventListener("pointerdown", outside);
      window.removeEventListener("keydown", key, true);
    };
  }, []);

  const off = disabled || props.active === false;
  return (
    <div
      ref={panelRef}
      id={id}
      className="model-panel"
      role="dialog"
      aria-label="Model and thinking"
      // A drag in here scrolls it: it never pulls the menu in.
      data-own-drag="true"
    >
      {refusal === undefined ? null : (
        <p className="model-panel-note model-panel-note--danger" role="alert">
          {refusal}
        </p>
      )}
      {configurable ? (
        <>
          <h3>Thinking</h3>
          {levels.length < 2 ? (
            <p className="model-panel-note">Not adjustable on this model</p>
          ) : (
            <div
              className="model-panel-levels"
              role="radiogroup"
              aria-label="Thinking"
              onKeyDown={(event) => {
                if (canPick()) moveRadio(event);
              }}
            >
              {levels.map((each) => (
                <button
                  key={each}
                  type="button"
                  role="radio"
                  aria-checked={each === shownLevel}
                  tabIndex={each === shownLevel ? 0 : -1}
                  disabled={off}
                  onClick={() => pickLevel(each)}
                >
                  {effortName(each)}
                </button>
              ))}
            </div>
          )}
        </>
      ) : null}
      <div
        ref={listRef}
        className="model-panel-list"
        role="radiogroup"
        aria-label="Model"
        onKeyDown={(event) => {
          if (canPick()) moveRadio(event);
        }}
      >
        {model !== undefined ? null : (
          <p className="model-panel-note">{running.name} isn't available any more. Pick another.</p>
        )}
        {groups.map((group) => (
          <section key={group.provider} aria-label={group.name}>
            <h3>{group.name}</h3>
            {group.models.map((choice) => {
              const key = modelKey({ provider: choice.provider, modelId: choice.id });
              const on = key === chosen;
              return (
                <button
                  key={key}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  tabIndex={on || (model === undefined && choice === groups[0]?.models[0]) ? 0 : -1}
                  disabled={off}
                  onClick={() => pickModel(key)}
                >
                  <span className="model-panel-name">
                    {choice.name}
                    {imagesAttached && !readsImages(choice) ? (
                      <small>Can't read images</small>
                    ) : null}
                  </span>
                  <small>
                    {tokens(choice.contextWindow)}
                    <span className="visually-hidden"> context</span>
                  </small>
                  <CheckIcon />
                </button>
              );
            })}
          </section>
        ))}
      </div>
    </div>
  );
}

/** Both picks as they show and save, for the panel and for Bot settings' page. */
function useModelPicks({
  running,
  configurable,
  disabled,
  onConfigure,
  onRefusalSeen,
  active = true,
  canPick: canConfigure,
}: ModelPaneProps) {
  const { options, chosenEffort } = running;
  // One for both picks: the latest says whether it was taken.
  const [refusal, setRefusal] = useState<string>();
  const listRef = useRef<HTMLDivElement>(null);
  const latestPick = useRef(0);
  const beginPick = () => ++latestPick.current;
  const visible = () => active && listRef.current?.closest("[inert]") === null;
  const canPick = () => visible() && !disabled && (canConfigure?.() ?? true);
  const showRefusal = (pick: number, message: string | undefined, reported = false) => {
    if (pick !== latestPick.current) return;
    setRefusal(message);
    if (reported && message !== undefined && visible()) onRefusalSeen(message);
  };
  useLayoutEffect(() => {
    if (!active) setRefusal(undefined);
  }, [active]);
  const [level, pickLevel] = usePicked<ModelThinkingLevel>(
    chosenEffort,
    (thinkingLevel) => onConfigure({ thinkingLevel }),
    showRefusal,
    beginPick,
    canPick,
    visible,
    active,
  );
  const [chosen, pickModel] = usePicked(
    modelKey(running.ref),
    (key) => {
      const ref = parseModelKey(key);
      if (ref === undefined) return;
      return onConfigure(
        configurable
          ? { model: ref, thinkingLevel: clampEffort(findModel(options, ref), level) }
          : { model: ref },
      );
    },
    showRefusal,
    beginPick,
    canPick,
    visible,
    active,
  );
  const model = findModel(options, parseModelKey(chosen));
  const groups = groupModels(options);
  return { listRef, refusal, level, pickLevel, chosen, pickModel, model, groups, canPick };
}

export function ModelPane(props: ModelPaneProps) {
  const { running, configurable, disabled, active = true } = props;
  const { listRef, refusal, level, pickLevel, chosen, pickModel, model, groups, canPick } =
    useModelPicks(props);
  return (
    <>
      <div
        ref={listRef}
        className="phone-sheet-scroll model-list"
        role="radiogroup"
        aria-label="Model"
        onKeyDown={(event) => {
          if (canPick()) moveRadio(event);
        }}
      >
        {refusal === undefined ? null : (
          <p className="ui-footnote ui-footnote--danger" role="alert">
            {refusal}
          </p>
        )}
        {model !== undefined ? null : (
          <p className="ui-footnote">{running.name} isn't available any more. Pick another.</p>
        )}
        {groups.map((group) => (
          <section key={group.provider} aria-label={group.name}>
            <h3 className="ui-caption">{group.name}</h3>
            <div className="ui-group">
              {group.models.map((choice) => {
                const key = modelKey({ provider: choice.provider, modelId: choice.id });
                const on = key === chosen;
                return (
                  <button
                    key={key}
                    className="ui-row ui-row--plain ui-row--button"
                    type="button"
                    role="radio"
                    aria-checked={on}
                    tabIndex={
                      on || (model === undefined && choice === groups[0]?.models[0]) ? 0 : -1
                    }
                    disabled={disabled || !active}
                    onClick={() => pickModel(key)}
                  >
                    <span className="ui-row-text">
                      <span className="ui-row-title">{choice.name}</span>
                      <small className="ui-row-detail">{about(choice)}</small>
                    </span>
                    {on ? <CheckIcon /> : null}
                  </button>
                );
              })}
            </div>
          </section>
        ))}
      </div>
      {configurable ? (
        <Thinking
          levels={effortLevels(model)}
          value={clampEffort(model, level)}
          disabled={disabled || !active}
          onPick={pickLevel}
        />
      ) : null}
    </>
  );
}

/**
 * Thinking as one slider with a stop for each level the model takes, so two levels and seven fit the same space. A
 * drag shows each stop it passes and saves where it is let go; the keyboard and screen readers get a range input.
 */
function Thinking({
  levels,
  value,
  disabled,
  onPick,
}: {
  readonly levels: readonly ModelThinkingLevel[];
  readonly value: ModelThinkingLevel;
  readonly disabled: boolean;
  readonly onPick: (level: ModelThinkingLevel) => void;
}) {
  const [held, setHeld] = useState<ModelThinkingLevel>();
  const pointer = useRef<number | undefined>(undefined);
  const shown = held !== undefined && levels.includes(held) ? held : value;
  const at = levels.indexOf(shown);
  const last = levels.length - 1;
  useEffect(() => {
    if (last >= 1 && !disabled) return;
    pointer.current = undefined;
    setHeld(undefined);
  }, [last, disabled]);
  const cancelDrag = (event: PointerEvent<HTMLElement>): void => {
    if (pointer.current !== event.pointerId) return;
    pointer.current = undefined;
    setHeld(undefined);
  };
  const under = (event: PointerEvent<HTMLElement>): ModelThinkingLevel => {
    const box = event.currentTarget.getBoundingClientRect();
    // The thumb's middle travels between half its width from either end.
    const part = (event.clientX - box.left - 14) / Math.max(1, box.width - 28);
    return levels[Math.round(Math.max(0, Math.min(1, part)) * last)]!;
  };
  return (
    <div className="thinking-choice">
      <div className="thinking-choice-head">
        <span>Thinking</span>
        <span className="ui-value">{last < 1 ? "Not adjustable" : effortName(shown)}</span>
      </div>
      {last < 1 ? null : (
        <div
          className="thinking-slider"
          data-own-drag="true"
          style={{ "--at": at / last } as CSSProperties}
          onPointerDown={(event) => {
            if (disabled || event.button !== 0 || pointer.current !== undefined) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            pointer.current = event.pointerId;
            setHeld(under(event));
          }}
          onPointerMove={(event) => {
            if (pointer.current === event.pointerId) setHeld(under(event));
          }}
          onPointerUp={(event) => {
            if (pointer.current !== event.pointerId) return;
            pointer.current = undefined;
            setHeld(undefined);
            // The connection may have gone while it was held.
            if (!disabled) onPick(under(event));
          }}
          onPointerCancel={cancelDrag}
          onLostPointerCapture={cancelDrag}
        >
          <span className="thinking-track" aria-hidden="true">
            {levels.map((level, index) => (
              <i key={level} className={index <= at ? "is-on" : undefined} />
            ))}
          </span>
          <span className="thinking-thumb" aria-hidden="true" />
          <input
            type="range"
            min={0}
            max={last}
            step={1}
            value={at}
            disabled={disabled}
            aria-label="Thinking"
            aria-valuetext={effortName(shown)}
            onChange={(event) => onPick(levels[Number(event.currentTarget.value)]!)}
          />
        </div>
      )}
    </div>
  );
}
