/**
 * Workbench (COD-249, D · Spaces): the deep view of one bot. What it is doing now, step by step; what it waits on;
 * and how the other bots are. Plain names throughout (`names.ts`). Built from what the session already has: the
 * activity graph, pending approvals, the open conversation's live tools, and the bots list.
 *
 * Where the agent has a browser (MIPI-118 PR 3c), the Workbench shows Activity or Browser: the browser is where the
 * bot's work happens, and where the owner watches it and takes over (`WorkbenchBrowser.tsx`).
 */
import { type MouseEvent, type ReactNode, useEffect, useState } from "react";
import type {
  ApprovalSummary,
  ConversationSummary,
  TaskGraph,
  TaskGraphNode,
} from "../protocol.ts";
import { ApprovalCard } from "./ApprovalCard.tsx";
import { approvalsForBot, type BotActivity, tasksOfBot } from "./session/bots-list.ts";
import { browserTakeoverRequests } from "./session/browser-activity.ts";
import type { SessionClient } from "./session/session-client.ts";
import type { ToolProgress } from "./session/session-state.ts";
import { BotMark, botStatusLabel } from "./marks.tsx";
import { taskName, toolName } from "./names.ts";
import { Pill } from "./settings-ui.tsx";
import type { WorkbenchView } from "./spaces.ts";

export interface WorkbenchProps {
  readonly bot: ConversationSummary;
  readonly label: (summary: ConversationSummary) => string;
  /** The bots the drawer lists (MiPi first), for "Other bots". */
  readonly bots: readonly ConversationSummary[];
  readonly conversations: readonly ConversationSummary[];
  readonly graph: TaskGraph | undefined;
  /** The open conversation's tool calls in its current run: the running task's steps. */
  readonly tools: readonly ToolProgress[];
  readonly activity: ReadonlyMap<number, BotActivity>;
  readonly unread: ReadonlySet<number>;
  readonly approvals: readonly ApprovalSummary[];
  readonly needsApproval: ReadonlySet<number>;
  readonly canDecideApproval: boolean;
  readonly onDecideApproval: SessionClient["decideApproval"];
  readonly onOpenBot: (conversationId: number) => void;
  /**
   * Stop (MIPI-71), when the agent advertises `run.control` and this screen may use it: stops a conversation's run.
   * True once the agent took the stop.
   */
  readonly onStop?: (conversationId: number) => Promise<boolean>;
  /**
   * The Browser (MIPI-118 PR 3c), when the agent has one: its panel, which view shows, and how to switch. Without it
   * the Workbench is the activity alone.
   */
  readonly browser?: {
    readonly panel: ReactNode;
    readonly view: WorkbenchView;
    readonly onView: (view: WorkbenchView) => void;
  };
}

type Group = "running" | "waiting";

const groupOf = (task: TaskGraphNode): Group =>
  task.state.status === "sleeping" || task.state.status === "waiting" ? "waiting" : "running";

/** When a waiting task carries on, in words. */
function wakeText(task: TaskGraphNode): string {
  const state = task.state;
  switch (state.status) {
    case "sleeping":
      return state.until === undefined
        ? "Sleeps until something wakes it"
        : `Wakes ${new Date(state.until).toLocaleString(undefined, {
            weekday: "short",
            hour: "numeric",
            minute: "2-digit",
          })}`;
    case "waiting":
      return state.on.length === 1
        ? "Waiting on another task"
        : `Waiting on ${state.on.length} tasks`;
    case "pending":
      return "About to start";
    case "running":
      return "Working";
    case "completing":
      return "Finishing";
    default: {
      const _: never = state;
      return "";
    }
  }
}

/**
 * Whether Stop is offered on a task: only in one of the owner's own conversations that this screen lists, a bot or a
 * cobot, never a helper's (a subagent's) and never an archived one. A conversation the list doesn't have is
 * someone else's until shown otherwise (MIPI-130 review).
 */
export function canStop(
  conversations: readonly ConversationSummary[],
  task: TaskGraphNode,
): boolean {
  const where = conversations.find(({ id }) => id === task.conversationId);
  return where !== undefined && where.owner === undefined && where.archivedAt === undefined;
}

/** How long a task has run, from when this screen first saw it: "12s", "3m", "1h 5m". */
export function durationText(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** When this screen first saw each running task: the graph carries no start time. */
function useFirstSeen(ids: readonly string[]): ReadonlyMap<string, number> {
  const [seen, setSeen] = useState<ReadonlyMap<string, number>>(new Map());
  const [, setTick] = useState(0);
  const key = ids.join(",");
  useEffect(() => {
    setSeen((current) => {
      const now = Date.now();
      const next = new Map(ids.map((id) => [id, current.get(id) ?? now] as const));
      return next;
    });
    if (ids.length === 0) return;
    const timer = window.setInterval(() => setTick((tick) => tick + 1), 1000);
    return () => window.clearInterval(timer);
  }, [key]);
  return seen;
}

const without = (set: ReadonlySet<number>, value: number): ReadonlySet<number> =>
  new Set([...set].filter((entry) => entry !== value));

const stepMark: Record<ToolProgress["status"], string> = {
  pending: "Queued",
  running: "Running",
  waiting: "Running",
  sleeping: "Running",
  done: "Done",
};

export function Workbench({
  bot,
  label,
  bots,
  conversations,
  graph,
  tools,
  activity,
  unread,
  approvals,
  needsApproval,
  canDecideApproval,
  onDecideApproval,
  onOpenBot,
  onStop,
  browser,
}: WorkbenchProps) {
  const waitingOnOwner = approvalsForBot(conversations, approvals, bot.id);
  const tasks = tasksOfBot(conversations, graph, bot.id);
  const running = tasks.filter((task) => groupOf(task) === "running");
  const waiting = tasks.filter((task) => groupOf(task) === "waiting");
  // The steps are the open conversation's own tool calls: they belong to its answering task, not to a subagent's.
  const stepsFor = (task: TaskGraphNode): readonly ToolProgress[] =>
    task.kind === "pi.generation" && task.conversationId === bot.id ? tools : [];
  const others = bots.filter(({ id }) => id !== bot.id);
  const name = label(bot);
  const firstSeen = useFirstSeen(running.map(({ id }) => String(id)));
  // Stop pressed: the card says "Stopping…" until its run ends.
  const [stopping, setStopping] = useState<ReadonlySet<number>>(new Set());
  const runningIn = new Set<number>(running.map(({ conversationId }) => conversationId));
  if ([...stopping].some((id) => !runningIn.has(id))) {
    setStopping(new Set([...stopping].filter((id) => runningIn.has(id))));
  }
  /** Stop is for the owner's own runs: the bot's and its cobots', never a helper's (MIPI-130). */
  const stoppable = (task: TaskGraphNode): boolean =>
    onStop !== undefined && canStop(conversations, task);
  const stop = (conversationId: number): void => {
    if (onStop === undefined) return;
    setStopping((current) => new Set([...current, conversationId]));
    // Refused or lost: the card offers Stop again, and the session's error line says why.
    void onStop(conversationId).then(
      (taken) => {
        if (!taken) setStopping((current) => without(current, conversationId));
      },
      () => setStopping((current) => without(current, conversationId)),
    );
  };

  /** A task run in a conversation of this bot other than its own: says which kind. */
  const whereText = (conversationId: number) => {
    if (conversationId === bot.id) return undefined;
    const where = conversations.find(({ id }) => id === conversationId);
    // A helper (subagent) is made by a tool call; a cobot is a worker this bot made (MIPI-136).
    return where?.owner !== undefined ? "for a helper" : "for a cobot";
  };
  const taskWhere = (task: TaskGraphNode) => {
    const note = whereText(task.conversationId);
    return note === undefined ? null : <span className="workbench-card-note">{note}</span>;
  };

  const open = (event: MouseEvent<HTMLAnchorElement>, conversationId: number): void => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      return;
    }
    event.preventDefault();
    onOpenBot(conversationId);
  };

  // The Browser tab's dot: a "needs you" card waits on the owner in the browser. The browser is the owner's one
  // browser whichever bot asked, so any bot's card counts, as the Browser panel shows them all.
  const browserNeedsYou = browserTakeoverRequests(approvals, conversations).length > 0;
  const switcher =
    browser === undefined ? null : (
      <div className="workbench-views" role="tablist" aria-label="Workbench">
        {(["activity", "browser"] as const).map((id) => (
          <button
            key={id}
            type="button"
            role="tab"
            id={`workbench-tab-${id}`}
            aria-selected={browser.view === id}
            className="workbench-view-tab"
            onClick={() => browser.onView(id)}
          >
            {id === "activity" ? "Activity" : "Browser"}
            {id === "browser" && browserNeedsYou ? (
              <span className="ui-dot ui-dot--waiting" aria-label="needs you" />
            ) : null}
          </button>
        ))}
      </div>
    );

  if (browser?.view === "browser") {
    return (
      <section className="workbench" aria-labelledby="workbench-heading">
        <h2 id="workbench-heading" className="visually-hidden">
          {name}'s workbench
        </h2>
        {switcher}
        <div id="workbench-view-browser" role="tabpanel" aria-labelledby="workbench-tab-browser">
          {browser.panel}
        </div>
      </section>
    );
  }

  return (
    <section className="workbench" aria-labelledby="workbench-heading">
      <h2 id="workbench-heading" className="visually-hidden">
        {name}'s workbench
      </h2>
      {switcher}

      {waitingOnOwner.length === 0 ? null : (
        <section className="workbench-group" aria-labelledby="workbench-approvals">
          <h3 id="workbench-approvals" className="section-label">
            Waiting on you
          </h3>
          <ol className="approval-cards">
            {waitingOnOwner.map((approval) => {
              const where = whereText(approval.conversationId);
              return (
                <li key={approval.id}>
                  <ApprovalCard
                    approval={approval}
                    disabled={!canDecideApproval}
                    botLabel={(botId) => {
                      const requester = conversations.find(({ id }) => id === botId);
                      return requester === undefined ? undefined : label(requester);
                    }}
                    onDecide={(decision, note, choice) =>
                      onDecideApproval(approval.id, decision, note, choice)
                    }
                    {...(where === undefined ? {} : { where })}
                    {...(browser === undefined
                      ? {}
                      : { onOpenBrowser: () => browser.onView("browser") })}
                  />
                </li>
              );
            })}
          </ol>
        </section>
      )}

      <section className="workbench-group" aria-labelledby="workbench-running">
        <h3 id="workbench-running" className="section-label">
          Running now
        </h3>
        {running.length === 0 ? (
          <p className="workbench-empty">
            Nothing running. {name} is {botStatusLabel(activity.get(bot.id)).toLowerCase()}.
          </p>
        ) : (
          <ul className="workbench-cards">
            {running.map((task) => {
              const steps = stepsFor(task);
              return (
                <li key={task.id} className="workbench-card workbench-card--running">
                  <div className="workbench-card-head">
                    <p className="workbench-card-title">
                      <span className="workbench-pulse" aria-hidden="true" />
                      {taskName(task.kind)}
                      {taskWhere(task)}
                      <span className="workbench-card-time">
                        {durationText(Date.now() - (firstSeen.get(String(task.id)) ?? Date.now()))}
                      </span>
                    </p>
                    {!stoppable(task) ? null : stopping.has(task.conversationId) ||
                      task.abortRequested ? (
                      <span className="workbench-stopping" role="status">
                        Stopping…
                      </span>
                    ) : (
                      <Pill
                        className="workbench-stop"
                        aria-label={`Stop ${taskName(task.kind).toLowerCase()}`}
                        onClick={() => stop(task.conversationId)}
                      >
                        Stop
                      </Pill>
                    )}
                  </div>
                  {steps.length === 0 ? null : (
                    <ol className="workbench-steps" aria-label="Steps">
                      {steps.map((step) => (
                        <li
                          key={step.callId}
                          className={`workbench-step workbench-step--${step.status}`}
                        >
                          <span className="workbench-step-mark" aria-hidden="true" />
                          {toolName(step.name)}
                          <span className="visually-hidden"> · {stepMark[step.status]}</span>
                        </li>
                      ))}
                    </ol>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {waiting.length === 0 ? null : (
        <section className="workbench-group" aria-labelledby="workbench-waiting">
          <h3 id="workbench-waiting" className="section-label">
            Waiting
          </h3>
          <ul className="ui-group workbench-waiting-list">
            {waiting.map((task) => (
              <li key={task.id} className="ui-row workbench-card">
                <svg
                  className="ui-icon"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={1.6}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M12 4a8 8 0 1 0 0 16a8 8 0 1 0 0-16zM12 8v4l3 2" />
                </svg>
                <span className="ui-row-text">
                  <span className="ui-row-title workbench-card-title">
                    {taskName(task.kind)}
                    {taskWhere(task)}
                  </span>
                </span>
                <span className="ui-value workbench-card-note">{wakeText(task)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {others.length === 0 ? null : (
        <section className="workbench-group" aria-labelledby="workbench-others">
          <h3 id="workbench-others" className="section-label">
            Other bots
          </h3>
          <ul className="workbench-bots">
            {others.map((other) => (
              <li key={other.id}>
                <a
                  className="workbench-bot"
                  href={`?conversation=${other.id}&space=workbench`}
                  onClick={(event) => open(event, other.id)}
                >
                  <BotMark summary={other} activity={activity.get(other.id)} />
                  <span className="workbench-bot-text">
                    <strong>{label(other)}</strong>
                    <span>
                      {botStatusLabel(activity.get(other.id))}
                      {unread.has(other.id) ? " · new messages" : ""}
                      {needsApproval.has(other.id) ? " · needs approval" : ""}
                    </span>
                  </span>
                </a>
              </li>
            ))}
          </ul>
        </section>
      )}
    </section>
  );
}
