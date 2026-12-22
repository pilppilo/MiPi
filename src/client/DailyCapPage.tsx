/**
 * Settings → Usage → a daily cap (MIPI-180): the round cap or the spend cap on an edit page of its own. It starts from
 * the cap in force, says whether that is the lane's default or the owner's own, and saves only the one cap.
 */
import { type FormEvent, useId, useRef, useState } from "react";
import {
  type DailyCapsChange,
  runCapProblem,
  spendCapProblem,
  type UsageReadout,
} from "../protocol.ts";
import type { MutationResult } from "./session/session-client.ts";
import { Page, useDirty } from "./settings-nav.tsx";
import {
  ActionRow,
  FieldRow,
  Footnote,
  Group,
  InfoRow,
  Pill,
  PILL_ICONS,
  SwitchRow,
} from "./settings-ui.tsx";
import { formatCost } from "./usage.ts";

export type CapKind = "rounds" | "spend";

/** A cap as the page edits it: the amount as typed, and for spend whether there is a cap at all. */
type CapForm = { readonly amount: string; readonly off: boolean };

const formOf = (kind: CapKind, usage: UsageReadout): CapForm => {
  switch (kind) {
    case "rounds":
      return { amount: String(usage.runs.cap), off: false };
    case "spend":
      return {
        amount: usage.cap === undefined ? "" : String(usage.cap),
        off: usage.cap === undefined,
      };
    default: {
      const _: never = kind;
      return _;
    }
  }
};

const roundsText = (cap: number): string =>
  `${cap.toLocaleString("en-US")} ${cap === 1 ? "round" : "rounds"}`;
const spendText = (cap: number | null): string => (cap === null ? "No cap" : formatCost(cap));

const isCustom = (kind: CapKind, usage: UsageReadout): boolean =>
  (kind === "rounds" ? usage.runs.custom : usage.capCustom) === true;

/** The cap in force and whose it is, for the row that opens the page. */
export function capSummary(kind: CapKind, usage: UsageReadout): string {
  const cap = kind === "rounds" ? roundsText(usage.runs.cap) : spendText(usage.cap ?? null);
  return `${cap} · ${isCustom(kind, usage) ? "custom" : "default"}`;
}

/** What Save sends, or why it can't. Checked here with the agent's own rules, so a slip shows beside the field. */
export function capChange(
  kind: CapKind,
  { amount, off }: CapForm,
):
  | { readonly ok: true; readonly change: DailyCapsChange }
  | { readonly ok: false; readonly reason: string } {
  if (kind === "spend" && off) return { ok: true, change: { dailySpendCap: { kind: "off" } } };
  const typed = amount.trim().replace(kind === "spend" ? /^\$\s*/ : "", "");
  // Commas only as this page writes them, between thousands: "1,50" is refused, never read as 150.
  const text = /^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(typed) ? typed.replaceAll(",", "") : typed;
  // An empty field is no number, never 0, which would hold everything.
  const value = /^\d+(?:\.\d+)?$|^\.\d+$/.test(text) ? Number(text) : Number.NaN;
  const reason = kind === "rounds" ? runCapProblem(value) : spendCapProblem(value);
  if (reason !== undefined) return { ok: false, reason };
  return {
    ok: true,
    change:
      kind === "rounds"
        ? { dailyRunCap: { kind: "value", value } }
        : { dailySpendCap: { kind: "value", value } },
  };
}

export function DailyCapPage({
  kind,
  usage,
  disabled,
  onSave,
  onDone,
}: {
  readonly kind: CapKind;
  readonly usage: UsageReadout;
  readonly disabled: boolean;
  readonly onSave: (change: DailyCapsChange) => Promise<MutationResult>;
  readonly onDone: () => void;
}) {
  const formId = useId();
  const inputId = useId();
  const current = formOf(kind, usage);
  const [edited, setEdited] = useState<CapForm>();
  const [busy, setBusy] = useState(false);
  // Beside the state, which a second submit before the next render would still read as free.
  const sending = useRef(false);
  const [error, setError] = useState<string>();
  // Untouched, the page follows the cap in force (a read that lands while it is open).
  const form = edited ?? current;
  const dirty = form.off !== current.off || (!form.off && form.amount !== current.amount);
  useDirty(dirty);
  const edit = (change: Partial<CapForm>): void => {
    setError(undefined);
    setEdited({ ...form, ...change });
  };
  const send = async (change: DailyCapsChange): Promise<void> => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setError(undefined);
    try {
      const result = await onSave(change);
      if (result.ok) onDone();
      else setError(result.message);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };
  const save = (event: FormEvent): void => {
    event.preventDefault();
    // Enter submits too, whatever the Save button says.
    if (disabled || !dirty) return;
    const checked = capChange(kind, form);
    if (checked.ok) void send(checked.change);
    else setError(checked.reason);
  };
  const rounds = kind === "rounds";
  const title = rounds ? "Daily round cap" : "Daily spend cap";
  const laneDefault = rounds
    ? usage.runs.defaultCap === undefined
      ? undefined
      : roundsText(usage.runs.defaultCap)
    : usage.capDefault === undefined
      ? undefined
      : spendText(usage.capDefault);
  const custom = isCustom(kind, usage);
  return (
    <Page
      title={title}
      backLabel="Usage"
      actions={
        <Pill
          primary
          type="submit"
          form={formId}
          icon={PILL_ICONS.save}
          disabled={disabled || busy || !dirty}
        >
          {busy ? "Saving…" : "Save"}
        </Pill>
      }
    >
      <form id={formId} aria-label={title} onSubmit={save} noValidate>
        <fieldset className="ui-fieldset" disabled={disabled || busy}>
          <Group label={title}>
            {rounds ? null : (
              <SwitchRow
                title="No cap"
                checked={form.off}
                disabled={disabled || busy}
                onChange={(off) => edit({ off })}
              />
            )}
            {form.off ? null : (
              <FieldRow label={rounds ? "Rounds" : "Dollars"} htmlFor={inputId}>
                <input
                  id={inputId}
                  inputMode={rounds ? "numeric" : "decimal"}
                  autoComplete="off"
                  aria-invalid={error === undefined ? undefined : true}
                  value={form.amount}
                  onChange={(event) => edit({ amount: event.currentTarget.value })}
                />
              </FieldRow>
            )}
          </Group>
        </fieldset>
        {error === undefined ? null : (
          <Footnote tone="danger" role="alert">
            {error}
          </Footnote>
        )}
        <Footnote>
          {rounds
            ? "Each model step of a reminder, or of work one bot hands another, counts as one round. 0 pauses reminders, bot work and background memory. Your own chat never counts."
            : "MiPi's own estimate at list prices. At the cap, reminders, bot work and background work stop until midnight in Chicago. Your own messages still go through."}{" "}
          Raising it lets waiting bot replies through and new work start; work the cap already
          stopped doesn't start again.
        </Footnote>
        {laneDefault === undefined && !custom ? null : (
          <Group label="Default">
            {laneDefault === undefined ? null : (
              <InfoRow
                title="Default for this lane"
                detail={custom ? "You set your own cap." : "In use now."}
                value={laneDefault}
              />
            )}
            {custom ? (
              <ActionRow
                disabled={disabled || busy}
                onClick={() =>
                  void send(
                    rounds
                      ? { dailyRunCap: { kind: "default" } }
                      : { dailySpendCap: { kind: "default" } },
                  )
                }
              >
                Reset to default
              </ActionRow>
            ) : null}
          </Group>
        )}
      </form>
    </Page>
  );
}
