import { type CSSProperties, type PointerEvent } from "react";
import type { ModelChoice, ModelThinkingLevel } from "../protocol.ts";
import {
  clampEffort,
  effortLevels,
  effortName,
  findModel,
  groupModels,
  modelOptions,
} from "./models-settings.ts";
import type { PiSession } from "./usePiSession.ts";
import { Sheet, SheetBar } from "./Sheet.tsx";

const size = (tokens: number): string =>
  tokens >= 1_000_000 ? `${+(tokens / 1_000_000).toFixed(1)}M` : `${Math.round(tokens / 1000)}K`;

const about = (model: ModelChoice): string =>
  [
    ...(model.contextWindow === undefined ? [] : [`${size(model.contextWindow)} context`]),
    ...(model.input.includes("image") ? ["reads images"] : []),
  ].join(", ");

/** What the open conversation runs on now, for the pill and the pane. */
export function currentModel(session: PiSession) {
  const options = modelOptions(session.options);
  const agent = session.activeConversation?.agent;
  if (options === undefined) return undefined;
  const ref = agent?.model ?? options.defaultModel;
  const model = findModel(options, ref);
  const effort = clampEffort(model, agent?.thinkingLevel ?? options.defaultThinkingLevel ?? "off");
  return { options, model, name: model?.name ?? ref?.modelId ?? "Model", effort };
}

export const Tick = () => (
  <svg viewBox="0 0 24 24" className="n-tick" aria-hidden="true">
    <path d="M5 12.5l4.6 4.6L19 7.4" />
  </svg>
);

/** The models by provider, then how hard the chosen one thinks. Both save as they are picked. */
export function ModelPane({ session }: { readonly session: PiSession }) {
  const now = currentModel(session);
  const id = session.activeConversationId;
  if (now === undefined || id === undefined) return null;
  const levels = effortLevels(now.model);
  const disabled = session.status !== "connected";
  const setEffort = (thinkingLevel: ModelThinkingLevel) => {
    if (thinkingLevel !== now.effort) void session.configureConversation(id, { thinkingLevel });
  };
  return (
    <>
      <div className="n-scroll n-models" role="radiogroup" aria-label="Model">
        {groupModels(now.options).map((group) => (
          <section key={group.provider}>
            <h3 className="ui-caption">{group.name}</h3>
            <div className="ui-group">
              {group.models.map((model) => {
                const on = model === now.model;
                return (
                  <button
                    key={model.id}
                    type="button"
                    role="radio"
                    aria-checked={on}
                    className="ui-row n-model"
                    disabled={disabled}
                    onClick={() => {
                      if (on) return;
                      void session.configureConversation(id, {
                        model: { provider: model.provider, modelId: model.id },
                        thinkingLevel: clampEffort(model, now.effort),
                      });
                    }}
                  >
                    <span className="ui-row-text">
                      <span className="ui-row-title">{model.name}</span>
                      <small className="ui-row-detail">{about(model)}</small>
                    </span>
                    {on ? <Tick /> : null}
                  </button>
                );
              })}
            </div>
          </section>
        ))}
      </div>
      {session.capabilities.has("models.configure") ? (
        <Thinking levels={levels} value={now.effort} disabled={disabled} onPick={setEffort} />
      ) : null}
    </>
  );
}

/** Thinking as one slider with a stop for each level the model takes, so two levels and seven fit the same space. */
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
  const at = Math.max(0, levels.indexOf(value));
  const last = levels.length - 1;
  const seek = (event: PointerEvent<HTMLDivElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    const part = (event.clientX - box.left - 14) / (box.width - 28);
    const next = levels[Math.round(Math.max(0, Math.min(1, part)) * last)];
    if (next !== undefined) onPick(next);
  };
  return (
    <div className="n-thinking">
      <div className="n-thinking-head">
        <span>Thinking</span>
        <output>{last < 1 ? "Not adjustable" : effortName(value)}</output>
      </div>
      {last < 1 ? null : (
        <div
          className="n-slider"
          data-no-drag
          style={{ "--at": at / last } as CSSProperties}
          onPointerDown={(event) => {
            if (disabled) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            seek(event);
          }}
          onPointerMove={(event) => {
            if (event.currentTarget.hasPointerCapture(event.pointerId)) seek(event);
          }}
        >
          <span className="n-slider-track" aria-hidden="true">
            {levels.map((level, index) => (
              <i key={level} className={index <= at ? "is-on" : ""} />
            ))}
          </span>
          <span className="n-slider-thumb" aria-hidden="true" />
          <input
            type="range"
            min={0}
            max={last}
            step={1}
            value={at}
            disabled={disabled}
            aria-label="Thinking"
            aria-valuetext={effortName(value)}
            onChange={(event) => onPick(levels[event.currentTarget.valueAsNumber]!)}
          />
        </div>
      )}
    </div>
  );
}

export function ModelSheet({
  session,
  name,
  from,
  onClose,
}: {
  readonly from?: DOMRect | undefined;
  readonly session: PiSession;
  readonly name: string | undefined;
  readonly onClose: () => void;
}) {
  return (
    <Sheet label="Model" from={from} onClose={onClose}>
      {(close) => (
        <>
          <SheetBar title="Model" subtitle={name} onLeft={() => close()} />
          <ModelPane session={session} />
        </>
      )}
    </Sheet>
  );
}
