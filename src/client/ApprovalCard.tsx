import { type SubmitEvent, useId, useState } from "react";
import {
  type ApprovalDecision,
  type ApprovalSummary,
  MAX_APPROVAL_NOTE_CHARACTERS,
} from "../protocol.ts";
import { BROWSER_ENABLE_LOCK_REASON } from "../lib/browser.ts";
import type { DecisionResult } from "./session/session-client.ts";
import { LoginRequestCard } from "./LoginRequestCard.tsx";
import { MissingSecretCard } from "./MissingSecretCard.tsx";
import { toolName } from "./names.ts";
import { Pill, Segmented } from "./settings-ui.tsx";

/** When a request times out, as the owner reads it: a time today, or a date and time. */
export function expiryText(expiresAt: number, now: number = Date.now()): string {
  const at = new Date(expiresAt);
  const sameDay = new Date(now).toDateString() === at.toDateString();
  const time = at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return sameDay
    ? `Expires at ${time}`
    : `Expires ${at.toLocaleDateString([], { month: "short", day: "numeric" })}, ${time}`;
}

/**
 * One tool call waiting for the owner (COD-173): what it will do and why it asks, its arguments, when it times out,
 * and Approve / Deny with an optional note. The buttons wait for the agent's answer, so a second click can't send a
 * second decision; a refusal (answered elsewhere, timed out) shows here.
 */
export function ApprovalCard({ approval, botLabel, onOpenBrowser, ...props }: ApprovalCardProps) {
  const browser = approval.browserRequest;
  if (browser !== undefined) {
    switch (browser.kind) {
      case "takeover":
        return (
          <BrowserTakeoverCard
            approval={approval}
            request={browser}
            {...(botLabel === undefined ? {} : { botLabel })}
            {...(onOpenBrowser === undefined ? {} : { onOpenBrowser })}
            {...props}
          />
        );
      case "enable":
        return (
          <BrowserEnableCard
            approval={approval}
            request={browser}
            {...(botLabel === undefined ? {} : { botLabel })}
            {...props}
          />
        );
      default: {
        const _: never = browser;
        return _;
      }
    }
  }
  const request = approval.secretRequest;
  if (request === undefined) {
    return (
      <ToolApprovalCard
        approval={approval}
        {...(botLabel === undefined ? {} : { botLabel })}
        {...props}
      />
    );
  }
  const botName = botLabel?.(request.botId) ?? `#${request.botId}`;
  const expiry = approval.expiresAt === undefined ? undefined : expiryText(approval.expiresAt);
  switch (request.kind) {
    case "secret":
      return (
        <MissingSecretCard
          key={approval.id}
          approval={approval}
          request={request}
          botName={botName}
          expiry={expiry}
          {...props}
        />
      );
    case "login":
      return (
        <LoginRequestCard
          key={approval.id}
          approval={approval}
          request={request}
          botName={botName}
          expiry={expiry}
          {...props}
        />
      );
    default: {
      const _: never = request;
      return _;
    }
  }
}

interface ApprovalCardProps {
  readonly approval: ApprovalSummary;
  readonly disabled: boolean;
  readonly where?: string;
  readonly botLabel?: (id: number) => string | undefined;
  /** `choice` comes only with a yes on a card that offers options. */
  readonly onDecide: (
    decision: ApprovalDecision,
    note: string,
    choice?: string,
  ) => Promise<DecisionResult>;
  /** Opens the Workbench's Browser (MIPI-118 PR 3c), where a "needs you" card is done. */
  readonly onOpenBrowser?: () => void;
}

type BrowserCardProps<K extends NonNullable<ApprovalSummary["browserRequest"]>["kind"]> = Omit<
  ApprovalCardProps,
  "onOpenBrowser"
> & {
  readonly request: Extract<NonNullable<ApprovalSummary["browserRequest"]>, { kind: K }>;
  readonly onOpenBrowser?: () => void;
};

/** A browser card's one decision at a time, and why it was refused. */
function useDecision(
  disabled: boolean,
  onDecide: ApprovalCardProps["onDecide"],
): {
  readonly sending: ApprovalDecision | undefined;
  readonly error: string | undefined;
  readonly decide: (decision: ApprovalDecision) => Promise<void>;
} {
  const [sending, setSending] = useState<ApprovalDecision>();
  const [error, setError] = useState<string>();
  const decide = async (decision: ApprovalDecision) => {
    if (disabled || sending !== undefined) return;
    setSending(decision);
    setError(undefined);
    const result = await onDecide(decision, "");
    if (!result.ok) {
      setError(result.message);
      setSending(undefined);
    }
  };
  return { sending, error, decide };
}

/**
 * "Needs you" (MIPI-118 PR 3c): `browser_ask_owner` waits for the owner in the browser on `site`. The step is done in
 * the Workbench's Browser (Take over there). Done here or there tells the bot the owner finished, and the bot hands the
 * browser back itself as it carries on; Cancel tells it the owner won't.
 */
function BrowserTakeoverCard({
  approval,
  request,
  disabled,
  botLabel,
  onDecide,
  onOpenBrowser,
}: BrowserCardProps<"takeover">) {
  const { sending, error, decide } = useDecision(disabled, onDecide);
  const headingId = useId();
  const bot = botLabel?.(approval.conversationId) ?? "A bot";
  return (
    <article className="approval-card approval-card--browser" aria-labelledby={headingId}>
      <header className="approval-head">
        <span className="ui-dot ui-dot--waiting" aria-hidden="true" />
        <h3 id={headingId}>
          {bot} needs you in the browser on {request.site}
        </h3>
        {approval.expiresAt === undefined ? null : (
          <span className="approval-expiry">{expiryText(approval.expiresAt)}</span>
        )}
      </header>
      <p className="approval-summary">{request.reason}</p>
      <p className="approval-reason">
        Open the Browser, take over and do this step, then tap Done, here or in the Browser. {bot}{" "}
        carries on after.
      </p>
      {error === undefined ? null : (
        <p className="approval-error" role="alert">
          {error}
        </p>
      )}
      <div className="approval-actions">
        <Pill
          className="approval-deny"
          onClick={() => void decide("deny")}
          disabled={disabled || sending !== undefined}
        >
          {sending === "deny" ? "Cancelling…" : "Cancel"}
        </Pill>
        <Pill onClick={() => void decide("approve")} disabled={disabled || sending !== undefined}>
          {sending === "approve" ? "Finishing…" : "Done"}
        </Pill>
        {onOpenBrowser === undefined ? null : (
          <Pill primary onClick={onOpenBrowser} disabled={sending !== undefined}>
            Open Browser
          </Pill>
        )}
      </div>
    </article>
  );
}

/** "Turn on the browser" (MIPI-118 PR 3c): a browser tool needs the browser that is off in Settings → Browser. */
function BrowserEnableCard({
  approval,
  request,
  disabled,
  botLabel,
  onDecide,
}: BrowserCardProps<"enable">) {
  const { sending, error, decide } = useDecision(disabled, onDecide);
  const [details, setDetails] = useState(false);
  const headingId = useId();
  const detailsId = useId();
  const bot = botLabel?.(approval.conversationId) ?? "A bot";
  // The step's own words in full (a query, long typed text), which the summary leaves out: the owner approves both.
  const hasArguments = approval.arguments !== "{}";
  return (
    <article className="approval-card approval-card--browser" aria-labelledby={headingId}>
      <header className="approval-head">
        <span className="ui-dot ui-dot--waiting" aria-hidden="true" />
        <h3 id={headingId}>{bot} wants to turn on the browser</h3>
        {approval.expiresAt === undefined ? null : (
          <span className="approval-expiry">{expiryText(approval.expiresAt)}</span>
        )}
      </header>
      <p className="approval-summary">{approval.summary}</p>
      <p className="approval-reason">
        This turns on {request.backendLabel} in Settings → Browser. It uses container hours (
        {request.hoursPerMonth} a month at most) and stops after 10 minutes with nothing to do.
      </p>
      {request.lockedFrom === undefined ? null : (
        <p className="approval-reason">
          {`This chat holds private data from ${request.lockedFrom}. ${BROWSER_ENABLE_LOCK_REASON}`}
        </p>
      )}
      {hasArguments ? (
        <div className="approval-rows">
          <button
            type="button"
            className="approval-row approval-row--details"
            aria-expanded={details}
            aria-controls={detailsId}
            onClick={() => setDetails(!details)}
          >
            <span className="approval-row-title">Details</span>
            <span className="approval-row-value">
              <span className="approval-tool" title={approval.tool}>
                {toolName(approval.tool)}
              </span>
            </span>
            <svg
              className={details ? "ui-chevron approval-chevron--open" : "ui-chevron"}
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth={2}
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="m9 5 7 7-7 7" />
            </svg>
          </button>
          <pre id={detailsId} className="approval-arguments" hidden={!details}>
            {approval.arguments}
          </pre>
        </div>
      ) : null}
      {error === undefined ? null : (
        <p className="approval-error" role="alert">
          {error}
        </p>
      )}
      <div className="approval-actions">
        <Pill
          className="approval-deny"
          onClick={() => void decide("deny")}
          disabled={disabled || sending !== undefined}
        >
          {sending === "deny" ? "Keeping off…" : "Keep off"}
        </Pill>
        <Pill
          primary
          onClick={() => void decide("approve")}
          disabled={disabled || sending !== undefined}
        >
          {sending === "approve" ? "Turning on…" : "Turn on"}
        </Pill>
      </div>
    </article>
  );
}

function ToolApprovalCard({ approval, disabled, onDecide, where, botLabel }: ApprovalCardProps) {
  const [note, setNote] = useState("");
  const [choice, setChoice] = useState(approval.choice?.options[0]?.id);
  const [sending, setSending] = useState<ApprovalDecision>();
  const [error, setError] = useState<string>();
  const [details, setDetails] = useState(false);
  const headingId = useId();
  const noteId = useId();
  const detailsId = useId();
  const bot = botLabel?.(approval.conversationId) ?? "A bot";
  const action = toolName(approval.tool);
  const hasArguments = approval.arguments !== "{}";

  const decide = async (decision: ApprovalDecision) => {
    if (disabled || sending !== undefined) return;
    setSending(decision);
    setError(undefined);
    const result = await (decision === "approve" && choice !== undefined
      ? onDecide(decision, note, choice)
      : onDecide(decision, note));
    // Taken: the card leaves with the next list. Refused: it says why and can be tried again.
    if (!result.ok) {
      setError(result.message);
      setSending(undefined);
    }
  };

  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    void decide("approve");
  };

  return (
    <article className="approval-card" aria-labelledby={headingId}>
      <header className="approval-head">
        <span className="ui-dot ui-dot--waiting" aria-hidden="true" />
        <h3 id={headingId}>
          {bot} wants to {action.toLowerCase()}
        </h3>
        {approval.expiresAt === undefined ? null : (
          <span className="approval-expiry">{expiryText(approval.expiresAt)}</span>
        )}
      </header>
      <p className="approval-summary">{approval.summary}</p>
      <p
        className="approval-reason"
        {...(approval.reasonCode === undefined ? {} : { "data-reason": approval.reasonCode })}
      >
        {approval.reason}
      </p>
      {approval.choice === undefined || choice === undefined ? null : (
        <div className="approval-choice">
          <span aria-hidden="true">{approval.choice.label}</span>
          <Segmented
            label={approval.choice.label}
            options={approval.choice.options}
            value={choice}
            disabled={disabled || sending !== undefined}
            onChange={setChoice}
          />
        </div>
      )}
      <div className="approval-rows">
        {hasArguments ? (
          <button
            type="button"
            className="approval-row approval-row--details"
            aria-expanded={details}
            aria-controls={detailsId}
            onClick={() => setDetails(!details)}
          >
            <span className="approval-row-title">Details</span>
            <span className="approval-row-value">
              <span className="approval-tool" title={approval.tool}>
                {action}
              </span>
              {where === undefined ? null : ` · ${where}`}
            </span>
            <svg
              className={details ? "ui-chevron approval-chevron--open" : "ui-chevron"}
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth={2}
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="m9 5 7 7-7 7" />
            </svg>
          </button>
        ) : (
          <div className="approval-row">
            <span className="approval-row-title">Details</span>
            <span className="approval-row-value">
              <span className="approval-tool" title={approval.tool}>
                {action}
              </span>
              {where === undefined ? null : ` · ${where}`}
            </span>
          </div>
        )}
        {hasArguments ? (
          <pre id={detailsId} className="approval-arguments" hidden={!details}>
            {approval.arguments}
          </pre>
        ) : null}
        <form id={`${noteId}-form`} className="approval-form" onSubmit={submit}>
          <label htmlFor={noteId} className="visually-hidden">
            Note (optional)
          </label>
          <input
            id={noteId}
            type="text"
            className="approval-note"
            placeholder={`Add a note for ${bot} (optional)`}
            value={note}
            maxLength={MAX_APPROVAL_NOTE_CHARACTERS}
            onChange={(event) => setNote(event.currentTarget.value)}
            disabled={disabled || sending !== undefined}
          />
        </form>
      </div>
      {error === undefined ? null : (
        <p className="approval-error" role="alert">
          {error}
        </p>
      )}
      <div className="approval-actions">
        <Pill
          className="approval-deny"
          onClick={() => void decide("deny")}
          disabled={disabled || sending !== undefined}
        >
          {sending === "deny" ? "Denying…" : "Deny"}
        </Pill>
        <Pill
          primary
          type="submit"
          form={`${noteId}-form`}
          disabled={disabled || sending !== undefined}
        >
          {sending === "approve" ? "Approving…" : "Approve"}
        </Pill>
      </div>
    </article>
  );
}
