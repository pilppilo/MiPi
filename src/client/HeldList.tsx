import { useId, useState } from "react";
import type { AgentHeldAction, ApprovalDecision } from "../protocol.ts";
import { expiryText } from "./ApprovalCard.tsx";
import { Pill } from "./settings-ui.tsx";
import type { DecisionResult } from "./session/session-client.ts";

type Answer = (ids: readonly string[], decision: ApprovalDecision) => Promise<DecisionResult>;

export interface HeldListProps {
  readonly items: readonly AgentHeldAction[];
  readonly disabled: boolean;
  readonly onAnswer: Answer;
}

/**
 * What a chat's last turn left for the owner's yes (MIPI-201): one list, never one card per call. Each line says what
 * the call does and why it waits, with everything it would send behind Details. Yes runs exactly that. A plain "yes" as
 * the next message does the same, on any door.
 */
export function HeldList({ items, disabled, onAnswer }: HeldListProps) {
  const headingId = useId();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string>();
  const waiting = items.filter(({ running }) => running !== true);

  const answer = async (ids: readonly string[], decision: ApprovalDecision) => {
    if (disabled || sending) return;
    setSending(true);
    setError(undefined);
    const result = await onAnswer(ids, decision);
    // Taken: the lines change with the next list. Refused: it says why.
    if (!result.ok) setError(result.message);
    setSending(false);
  };
  const off = disabled || sending;
  const all = waiting.map(({ id }) => id);

  return (
    <article className="approval-card held-list" aria-labelledby={headingId}>
      <header className="approval-head">
        <span className="ui-dot ui-dot--waiting" aria-hidden="true" />
        <h3 id={headingId}>{waiting.length === 0 ? "Doing it now" : "Not done yet"}</h3>
        {waiting[0] === undefined ? null : (
          <span className="approval-expiry">
            {expiryText(Math.min(...waiting.map(({ expiresAt }) => expiresAt)))}
          </span>
        )}
      </header>
      <ol className="held-items">
        {items.map((item) => (
          <li key={item.id} className="held-item" value={item.number}>
            <p className="approval-summary">{item.summary}</p>
            <p className="approval-reason">{item.reason}</p>
            <details>
              <summary>Details</summary>
              <pre className="approval-arguments">{item.arguments}</pre>
            </details>
            {item.running === true ? (
              <p className="approval-reason" role="status">
                Running…
              </p>
            ) : waiting.length > 1 ? (
              <div className="approval-actions">
                <Pill
                  aria-label={`No to ${item.number}`}
                  disabled={off}
                  onClick={() => void answer([item.id], "deny")}
                >
                  No
                </Pill>
                <Pill
                  aria-label={`Yes to ${item.number}`}
                  disabled={off}
                  onClick={() => void answer([item.id], "approve")}
                >
                  Yes
                </Pill>
              </div>
            ) : null}
          </li>
        ))}
      </ol>
      {error === undefined ? null : (
        <p className="approval-error" role="alert">
          {error}
        </p>
      )}
      {waiting.length === 0 ? null : (
        <div className="approval-actions">
          <Pill disabled={off} onClick={() => void answer(all, "deny")}>
            {waiting.length === 1 ? "No" : "No to all"}
          </Pill>
          <Pill primary disabled={off} onClick={() => void answer(all, "approve")}>
            {waiting.length === 1 ? "Yes, do it" : `Yes, do all ${waiting.length}`}
          </Pill>
        </div>
      )}
    </article>
  );
}
