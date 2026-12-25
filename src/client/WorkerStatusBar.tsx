/**
 * The bots working for the open chat (MIPI-157 PR 4): one row each, above the composer, with the task, what the bot is
 * doing now, Open and Stop. Purpose bots first of all, and a bot's own cobots the same way. The rows come from the agent
 * (`workers.list`), so the strip goes when the work does, and MIPI-174 can put a plan under a row.
 */
import type { Options, WorkerActivity, WorkerSummary } from "../protocol.ts";
import { toolName } from "./names.ts";
import { Pill } from "./settings-ui.tsx";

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

/** What a bot is doing now, in words. */
export function activityText(activity: WorkerActivity, options?: Options): string {
  switch (activity.kind) {
    case "queued":
      return "Queued";
    case "thinking":
      return "Thinking";
    case "tools":
      return [...new Set(activity.names.map((name) => toolName(name, options)))].join(", ");
    case "approval":
      return "Waiting for approval";
    case "stopping":
      return "Stopping…";
    default: {
      const _: never = activity;
      return "Working";
    }
  }
}

/** The row's dot: green while the bot works, amber while it waits for the owner, grey while the task waits its turn. */
const dotOf = ({ kind }: WorkerActivity): string => {
  if (kind === "queued") return "ui-dot";
  return kind === "approval" ? "ui-dot ui-dot--waiting" : "ui-dot ui-dot--live";
};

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
        return (
          <li key={conversationId} className="worker-row">
            <span className={dotOf(now)} aria-hidden="true" />
            <span className="worker-row-text">
              <span className="worker-row-task">
                <strong>{name}</strong>
                {task === "" ? null : ` · ${task}`}
              </span>
              <span className="worker-row-now">
                {activityText(now, options)}
                {more === 0 ? "" : ` · ${more} more`}
              </span>
            </span>
            <Pill aria-label={`Open ${name}`} onClick={() => onOpen(conversationId)}>
              Open
            </Pill>
            {onStop === undefined || now.kind === "stopping" ? null : (
              <Pill
                className="worker-row-stop"
                aria-label={`Stop ${name}`}
                onClick={() => onStop(conversationId)}
              >
                Stop
              </Pill>
            )}
          </li>
        );
      })}
    </ul>
  );
}
