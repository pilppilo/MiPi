/**
 * A phone's model choice (MIPI-168): one pill in the message box, and the sheet it opens, with the models by provider
 * and how hard the chosen one thinks. Each pick saves at once. A wide screen keeps the two menus.
 */
import {
  type CSSProperties,
  type PointerEvent,
  useEffect,
  useEffectEvent,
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
import { Sheet } from "./Sheet.tsx";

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

const about = (model: ModelChoice): string =>
  `${tokens(model.contextWindow)} context${model.input.includes("image") ? ", reads images" : ""}`;

/**
 * What was just picked, shown at once: until the agent's own value moves, the pick is refused, or it settles unchanged.
 */
function usePicked<T extends string>(
  current: T,
  send: (value: T) => Promise<MutationResult> | void,
  onRefusal: (message: string | undefined) => void,
): readonly [shown: T, pick: (value: T) => void] {
  const [picked, setPicked] = useState<T>();
  const latest = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    clearTimeout(timer.current);
    setPicked(undefined);
  }, [current]);
  useEffect(
    () => () => {
      latest.current++;
      clearTimeout(timer.current);
    },
    [],
  );
  const pick = (value: T): void => {
    if (value === (picked ?? current)) return;
    const turn = ++latest.current;
    clearTimeout(timer.current);
    setPicked(value);
    onRefusal(undefined);
    void Promise.resolve(send(value)).then((result) => {
      // A later pick answers for itself.
      if (turn !== latest.current) return;
      if (result !== undefined && !result.ok) {
        setPicked(undefined);
        onRefusal(result.message);
        return;
      }
      timer.current = setTimeout(() => setPicked(undefined), SETTLE_MS);
    });
  };
  return [picked ?? current, pick];
}

export function ModelSheet({
  name,
  running,
  configurable,
  disabled,
  onConfigure,
  onRefusalSeen,
  onClose,
}: {
  /** The open conversation's name. */
  readonly name: string | undefined;
  readonly running: RunningModel;
  /** The agent has `models.configure`: effort can be set, and goes with a new model. */
  readonly configurable: boolean;
  readonly disabled: boolean;
  readonly onConfigure: (change: ConversationChange) => Promise<MutationResult> | void;
  /** A refusal showed here, so the app needn't show it again once the sheet is gone. */
  readonly onRefusalSeen: () => void;
  readonly onClose: () => void;
}) {
  const { options, chosenEffort } = running;
  // One for both picks: the latest says whether it was taken.
  const [refusal, setRefusal] = useState<string>();
  const [level, pickLevel] = usePicked<ModelThinkingLevel>(
    chosenEffort,
    (thinkingLevel) => onConfigure({ thinkingLevel }),
    setRefusal,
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
    setRefusal,
  );
  const model = findModel(options, parseModelKey(chosen));
  const groups = groupModels(options);
  const seen = useEffectEvent(onRefusalSeen);
  useEffect(() => {
    if (refusal === undefined) return;
    return () => seen();
  }, [refusal]);
  return (
    <Sheet title="Model" subtitle={name} onClose={onClose}>
      <div
        className="phone-sheet-scroll model-list"
        role="radiogroup"
        aria-label="Model"
        onKeyDown={(event) => {
          const direction =
            event.key === "ArrowDown" || event.key === "ArrowRight"
              ? 1
              : event.key === "ArrowUp" || event.key === "ArrowLeft"
                ? -1
                : 0;
          if (direction === 0 || disabled) return;
          const rows = [
            ...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]'),
          ];
          const at = rows.findIndex((row) => row === document.activeElement);
          if (at === -1) return;
          event.preventDefault();
          const next = rows[(at + direction + rows.length) % rows.length]!;
          next.focus();
          next.click();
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
                    disabled={disabled}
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
          disabled={disabled}
          onPick={pickLevel}
        />
      ) : null}
    </Sheet>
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
