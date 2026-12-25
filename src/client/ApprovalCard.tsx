import { type SubmitEvent, useId, useState } from "react";
import {
  type ApprovalDecision,
  type ApprovalSummary,
  MAX_APPROVAL_NOTE_CHARACTERS,
} from "../protocol.ts";
import { BROWSER_ENABLE_LOCK_REASON } from "../lib/browser.ts";
import type { DecisionResult } from "./session/session-client.ts";
import { CallDetails, CardError, CardHead, CardRow, CardWarning } from "./ApprovalCardParts.tsx";
import { COMPUTER_GRANT, computerReason } from "./computer-reason.ts";
import { LoginRequestCard } from "./LoginRequestCard.tsx";
import { MissingSecretCard } from "./MissingSecretCard.tsx";
import { toolAsk } from "./names.ts";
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

/** Why a card asks when nothing is wrong: a setting of the owner's, or a first use. */
const ROUTINE_REASONS: ReadonlySet<string> = new Set([
  "tool-ask-first",
  "vault-always-ask",
  "vault-first-use",
  "vault-not-allowlisted",
  "vault-shared-name",
]);

/** Anything not known to be routine is a warning, so a reason this build doesn't know is never small print. */
const isWarning = (reasonCode: string | undefined): boolean =>
  reasonCode === undefined || !ROUTINE_REASONS.has(reasonCode);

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
  const expiry = expiryOf(approval);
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
  const busy = sending !== undefined;
  return (
    <article className="approval-card" aria-labelledby={headingId}>
      <CardHead id={headingId} title={`${bot} needs you`} expiry={expiryOf(approval)}>
        <p className="approval-summary">{request.reason}</p>
      </CardHead>
      <CardRow label="Site">
        <code translate="no">{request.site}</code>
      </CardRow>
      <p className="approval-reason">
        Open the browser, take over and do this step, then tap Done, here or in the browser. {bot}{" "}
        carries on after.
      </p>
      <CardError>{error}</CardError>
      <div className="approval-actions">
        <Pill
          className="approval-first"
          onClick={() => void decide("deny")}
          disabled={disabled || busy}
        >
          {sending === "deny" ? "Cancelling…" : "Cancel"}
        </Pill>
        <Pill onClick={() => void decide("approve")} disabled={disabled || busy}>
          {sending === "approve" ? "Finishing…" : "Done"}
        </Pill>
        {onOpenBrowser === undefined ? null : (
          <Pill primary onClick={onOpenBrowser} disabled={busy}>
            Open browser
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
  const headingId = useId();
  const bot = botLabel?.(approval.conversationId) ?? "A bot";
  const busy = sending !== undefined;
  return (
    <article className="approval-card" aria-labelledby={headingId}>
      <CardHead
        id={headingId}
        title={`Let ${inTitle(bot)} turn on the browser?`}
        expiry={expiryOf(approval)}
      >
        <p className="approval-summary">{approval.summary}</p>
      </CardHead>
      <CardRow label="Turns on">{request.backendLabel}</CardRow>
      {/* The step's own words in full (a query, long typed text), which the summary leaves out: the owner approves both. */}
      {approval.arguments === "{}" ? null : (
        <CallDetails tool={approval.tool} args={approval.arguments} />
      )}
      {request.lockedFrom === undefined ? null : (
        <CardWarning>
          {`This chat holds private data from ${request.lockedFrom}. ${BROWSER_ENABLE_LOCK_REASON}`}
        </CardWarning>
      )}
      <p className="approval-reason">
        This turns it on in Settings → Browser. It uses container hours, {request.hoursPerMonth} a
        month at most, and stops after 10 minutes with nothing to do.
      </p>
      <CardError>{error}</CardError>
      <div className="approval-actions">
        <Pill onClick={() => void decide("deny")} disabled={disabled || busy}>
          {sending === "deny" ? "Keeping off…" : "Keep off"}
        </Pill>
        <Pill primary onClick={() => void decide("approve")} disabled={disabled || busy}>
          {sending === "approve" ? "Turning on…" : "Turn on"}
        </Pill>
      </div>
    </article>
  );
}

const expiryOf = ({ expiresAt }: ApprovalSummary): string | undefined =>
  expiresAt === undefined ? undefined : expiryText(expiresAt);

/** "A bot", where the bot's name isn't known, inside a sentence. */
const inTitle = (bot: string): string => (bot === "A bot" ? "a bot" : bot);

function ToolApprovalCard({ approval, disabled, onDecide, where, botLabel }: ApprovalCardProps) {
  const [note, setNote] = useState("");
  const [choice, setChoice] = useState(approval.choice?.options[0]?.id);
  const [sending, setSending] = useState<ApprovalDecision>();
  const [error, setError] = useState<string>();
  const headingId = useId();
  const noteId = useId();
  const bot = botLabel?.(approval.conversationId) ?? "A bot";
  const busy = sending !== undefined;
  // A PC's card approves a stretch of time there, not one call (MIPI-153).
  const computer =
    approval.reasonCode === COMPUTER_GRANT ? computerReason(approval.reason) : undefined;

  const decide = async (decision: ApprovalDecision) => {
    if (disabled || busy) return;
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

  const why =
    approval.reason === "" ? null : isWarning(approval.reasonCode) ? (
      <CardWarning>{computer?.risk ?? approval.reason}</CardWarning>
    ) : (
      <p className="approval-reason">{approval.reason}</p>
    );
  const reasonCode =
    approval.reasonCode === undefined ? {} : { "data-reason": approval.reasonCode };
  return (
    <article className="approval-card" aria-labelledby={headingId} {...reasonCode}>
      <CardHead
        id={headingId}
        title={
          computer === undefined
            ? `${bot} wants to ${toolAsk(approval.tool)}`
            : `Let ${inTitle(bot)} use your computer?`
        }
        expiry={expiryOf(approval)}
      >
        <p className="approval-summary">{approval.summary}</p>
      </CardHead>
      {computer?.folders === undefined ? null : (
        <CardRow label="Folders">
          <code translate="no">{computer.folders}</code>
        </CardRow>
      )}
      {/* A call's reason points to "the arguments below"; a PC's says what the picked time allows. */}
      {computer === undefined ? why : null}
      <CallDetails tool={approval.tool} args={approval.arguments} where={where} />
      {approval.choice === undefined || choice === undefined ? null : (
        <div className="approval-row approval-choice">
          <span className="approval-row-title" aria-hidden="true">
            {approval.choice.label}
          </span>
          <Segmented
            label={approval.choice.label}
            options={approval.choice.options}
            value={choice}
            disabled={disabled || busy}
            onChange={setChoice}
          />
        </div>
      )}
      {computer === undefined ? null : why}
      <CardError>{error}</CardError>
      <form className="approval-actions" onSubmit={submit}>
        <label htmlFor={noteId} className="visually-hidden">
          Note for {bot} (optional)
        </label>
        <input
          id={noteId}
          type="text"
          className="approval-note"
          placeholder="Add a note"
          value={note}
          maxLength={MAX_APPROVAL_NOTE_CHARACTERS}
          onChange={(event) => setNote(event.currentTarget.value)}
          disabled={disabled || busy}
        />
        <Pill onClick={() => void decide("deny")} disabled={disabled || busy}>
          {sending === "deny" ? "Denying…" : "Deny"}
        </Pill>
        <Pill primary type="submit" disabled={disabled || busy}>
          {sending === "approve" ? "Approving…" : "Approve"}
        </Pill>
      </form>
    </article>
  );
}
