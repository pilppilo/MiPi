/**
 * The bots working for the open chat (MIPI-157 PR 4, redrawn in MIPI-228): a flat box above the message box, one row
 * each. Its first line is the bot and what it is doing now, its second the task; then Open and Stop. Purpose bots first
 * of all, and a bot's own cobots the same way. The rows come from the agent (`workers.list`), so the box goes when the
 * work does, and MIPI-174 can put a plan under a row.
 */
import type { Options, WorkerActivity, WorkerSummary } from "../protocol.ts";
import { toolDoing } from "./names.ts";
import { Chevron } from "./settings-ui.tsx";

export interface WorkerStatusBarProps {
  /** The open chat's bots only (`workersOf`). */
  readonly workers: readonly WorkerSummary[];
  readonly label: (conversationId: number) => string;
  /** The conversations being stopped (`stoppingConversations`). */
  readonly stopping: ReadonlySet<number>;
  readonly options?: Options | undefined;
  readonly onOpen: (conversationId: number) => void;
  /** Without it (offline, or a read-only chat) there is no Stop. */
  readonly onStop?: ((conversationId: number) => void) | undefined;
}

/** The bots working for `parentId`, by bot. */
export const workersOf = (
  workers: readonly WorkerSummary[],
  parentId: number | undefined,
): readonly WorkerSummary[] => workers.filter((worker) => worker.parentId === parentId);

/** What a bot is doing now, in words that follow its name. Only ever what the agent says it does. */
export function activityText(activity: WorkerActivity, options?: Options): string {
  switch (activity.kind) {
    case "queued":
      return "is waiting its turn";
    case "thinking":
      return "is thinking";
    case "tools":
      return `is ${[...new Set(activity.names.map((name) => toolDoing(name, options)))].join(", ")}`;
    case "approval":
      return "needs your yes";
    case "stopping":
      return "is stopping";
    default: {
      const _: never = activity;
      return "is working";
    }
  }
}

/** The row's mark: a ring that turns while the bot works, a still amber dot for the owner, a gray ring in the queue. */
function StateMark({ kind }: WorkerActivity) {
  if (kind === "approval")
    return <span className="worker-mark worker-mark--approval" aria-hidden="true" />;
  return (
    <svg
      className={kind === "queued" ? "worker-mark" : "worker-mark worker-mark--working"}
      viewBox="0 0 18 18"
      fill="none"
      strokeWidth={2.2}
      strokeLinecap="round"
      aria-hidden="true"
    >
      <circle cx="9" cy="9" r="7" />
      {kind === "queued" ? null : <path d="M9 2a7 7 0 0 1 7 7" />}
    </svg>
  );
}

export function WorkerStatusBar({
  workers,
  label,
  stopping,
  options,
  onOpen,
  onStop,
}: WorkerStatusBarProps) {
  if (workers.length === 0) return null;
  return (
    <ul className="worker-strip" aria-label="Bots working for this chat">
      {workers.map(({ conversationId, task, more, activity }) => {
        const name = label(conversationId);
        const ending = stopping.has(conversationId) && activity.kind !== "queued";
        const now: WorkerActivity = ending ? { kind: "stopping" } : activity;
        const below = [task, more === 0 ? "" : `${more} more`].filter((part) => part !== "");
        return (
          <li key={conversationId} className="worker-row">
            <StateMark {...now} />
            <span className="worker-row-text">
              <span className="worker-row-now">
                <strong>{name}</strong> {activityText(now, options)}
              </span>
              {below.length === 0 ? null : (
                <span className="worker-row-task">{below.join(" · ")}</span>
              )}
            </span>
            <button
              type="button"
              className="worker-row-open"
              aria-label={`Open ${name}`}
              onClick={() => onOpen(conversationId)}
            >
              Open
              <Chevron />
            </button>
            {onStop === undefined || now.kind === "stopping" ? null : (
              <button
                type="button"
                className="worker-row-stop"
                aria-label={`Stop ${name}`}
                title={`Stop ${name}`}
                onClick={() => onStop(conversationId)}
              >
                <svg viewBox="0 0 10 10" aria-hidden="true">
                  <rect width="10" height="10" rx="2" fill="currentColor" />
                </svg>
              </button>
            )}
          </li>
        );
      })}
    </ul>
  );
}
