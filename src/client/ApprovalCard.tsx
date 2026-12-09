import { type SubmitEvent, useId, useState } from "react";
import {
  type ApprovalDecision,
  type ApprovalSummary,
  MAX_APPROVAL_NOTE_CHARACTERS,
} from "../protocol.ts";
import type { DecisionResult } from "./session/session-client.ts";
import { LoginRequestCard } from "./LoginRequestCard.tsx";
import { MissingSecretCard } from "./MissingSecretCard.tsx";
import { toolName } from "./names.ts";
import { Pill } from "./settings-ui.tsx";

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
export function ApprovalCard({ approval, botLabel, ...props }: ApprovalCardProps) {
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
  readonly onDecide: (decision: ApprovalDecision, note: string) => Promise<DecisionResult>;
}

function ToolApprovalCard({ approval, disabled, onDecide, where, botLabel }: ApprovalCardProps) {
  const [note, setNote] = useState("");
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
    const result = await onDecide(decision, note);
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
      <p className="approval-reason">{approval.reason}</p>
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
