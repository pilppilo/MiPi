/**
 * The bots working for the open chat (MIPI-157 PR 4, redrawn in MIPI-228), and the chat's own plan (MIPI-174).
 *
 * - `WorkerBox`, above the message box: one slim row for all of it (MIPI-245), which opens to the rows.
 * - `WorkerStatusBar`, the rows: one for each bot, purpose bots first of all, and a bot's own cobots the same way. A
 *   row's first line is the bot and what it is doing now, its second the task; then Open and Stop. With a plan it names
 *   the step it is on, counts the steps, and opens to the whole list. The chat's own plan is a row above the bots'.
 *
 * The rows come from the agent (`workers.list`), so they go when the work does. The Workbench shows the same rows on its
 * page, at their full height and with every list open.
 */
import { type ReactNode, type RefObject, useEffect, useId, useRef, useState } from "react";
import {
  type ApprovalSummary,
  isPlanStepOpen,
  type Options,
  planProgress,
  type PlanStep,
  type PlanStepStatus,
  type PlanSummary,
  type WorkerActivity,
  type WorkerSummary,
} from "../protocol.ts";
import { clockTime } from "./clock-time.ts";
import { toolDoing } from "./names.ts";
import { Chevron } from "./settings-ui.tsx";

export interface WorkerStatusBarProps {
  /** The open chat's bots only (`workersOf`). */
  readonly workers: readonly WorkerSummary[];
  /** The open chat's own plan, whether a run is on, and whether it waits for the owner's yes. */
  readonly own?:
    | { readonly plan: PlanSummary; readonly working: boolean; readonly approval: boolean }
    | undefined;
  readonly label: (conversationId: number) => string;
  /** The conversations being stopped (`stoppingConversations`). */
  readonly stopping: ReadonlySet<number>;
  readonly options?: Options | undefined;
  readonly onOpen: (conversationId: number) => void;
  /** Without it (offline, or a read-only chat) there is no Stop. */
  readonly onStop?: ((conversationId: number) => void) | undefined;
  /** On the Workbench's page rather than in the box above the message box. */
  readonly onPage?: boolean | undefined;
  /** Whether the lists are open to begin with: on the page they are. */
  readonly startOpen?: boolean | undefined;
}

/** What the open chat keeps of its own above the message box. */
type OwnPlan = NonNullable<WorkerStatusBarProps["own"]>;

/** The bots working for `parentId`, by bot. */
export const workersOf = (
  workers: readonly WorkerSummary[],
  parentId: number | undefined,
): readonly WorkerSummary[] => workers.filter((worker) => worker.parentId === parentId);

/**
 * The approvals the open chat's bots wait for in the work they do for it, to answer beside its own. Only while the row
 * says so: a bot whose work for this chat only waits may ask for something else, which is none of this chat's.
 */
export function workerApprovals(
  approvals: readonly ApprovalSummary[],
  workers: readonly WorkerSummary[],
  stopping: ReadonlySet<number>,
): readonly ApprovalSummary[] {
  const asking = new Set(
    workers
      .filter(
        ({ conversationId, activity }) =>
          activity.kind === "approval" && !stopping.has(conversationId),
      )
      .map(({ conversationId }) => conversationId),
  );
  return approvals.filter(({ conversationId }) => asking.has(conversationId));
}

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

/** The row's mark: a ring that turns while the bot works, a still amber dot for the owner, a gray ring in the queue, a check once done. */
type RowKind = WorkerActivity["kind"] | "idle" | "done";

function StateMark({ kind }: { readonly kind: RowKind }) {
  if (kind === "done")
    return (
      <svg className="worker-mark worker-mark--done" viewBox="0 0 24 24" aria-hidden="true">
        <path d="M5 12.5l4.5 4.5L19 7.5" />
      </svg>
    );
  if (kind === "approval")
    return <span className="worker-mark worker-mark--approval" aria-hidden="true" />;
  const still = kind === "queued" || kind === "idle";
  return (
    <svg
      className={still ? "worker-mark" : "worker-mark worker-mark--working"}
      viewBox="0 0 18 18"
      fill="none"
      strokeWidth={2.2}
      strokeLinecap="round"
      aria-hidden="true"
    >
      <circle cx="9" cy="9" r="7" />
      {still ? null : <path d="M9 2a7 7 0 0 1 7 7" />}
    </svg>
  );
}

/** Said before a step for a screen reader, which can't see its mark. */
const STEP_SAID: Readonly<Record<PlanStepStatus, string>> = {
  pending: "To do",
  in_progress: "Now",
  completed: "Done",
  cancelled: "Dropped",
};

function StepMark({ status }: Pick<PlanStep, "status">) {
  switch (status) {
    case "in_progress":
    case "pending":
      return <span className="plan-dot" aria-hidden="true" />;
    case "completed":
    case "cancelled":
      return (
        <svg className="plan-tick" viewBox="0 0 24 24" aria-hidden="true">
          <path d={status === "completed" ? "M5 12.5l4.5 4.5L19 7.5" : "M7 7l10 10M17 7L7 17"} />
        </svg>
      );
    default: {
      const _: never = status;
      return null;
    }
  }
}

/** "2 of 5"; nothing for a plan whose every step was dropped. */
function countText(plan: PlanSummary | undefined): string {
  if (plan === undefined) return "";
  const { completed, total } = planProgress(plan.entries);
  return total === 0 ? "" : `${completed} of ${total}`;
}

/** A plan's steps, and when it last changed. `at` gets the step it is on. */
function PlanList({
  plan,
  at,
}: {
  readonly plan: PlanSummary;
  readonly at: RefObject<HTMLLIElement | null>;
}) {
  const current = planProgress(plan.entries).current?.id;
  return (
    <>
      <ul className="plan-steps">
        {plan.entries.map(({ id, content, status }) => (
          <li
            key={id}
            ref={id === current ? at : undefined}
            className={`plan-step plan-step--${status}`}
          >
            <StepMark status={status} />
            <span className="visually-hidden">{STEP_SAID[status]}: </span>
            <span>{content}</span>
          </li>
        ))}
      </ul>
      <p className="plan-updated">Updated {clockTime(plan.updatedAt)}</p>
    </>
  );
}

/** Scrolls `box` until a step is in the middle of what `head`, which stays on top, leaves free. */
function showStep(box: HTMLElement, at: HTMLElement, head: number): void {
  const frame = box.getBoundingClientRect();
  const step = at.getBoundingClientRect();
  // A step taller than what is left, as on a phone held sideways, shows its start.
  box.scrollTop += Math.min(
    step.top + step.height / 2 - (frame.top + head + (frame.height - head) / 2),
    step.top - (frame.top + head),
  );
}

/** The chat's own plan alone, under the slim row, which already names its step and counts them. */
function OwnList({ plan }: { readonly plan: PlanSummary }) {
  const box = useRef<HTMLDivElement>(null);
  const at = useRef<HTMLLIElement>(null);
  // Only on opening, as a row's list.
  useEffect(() => {
    if (box.current !== null && at.current !== null) showStep(box.current, at.current, 0);
  }, []);
  return (
    <div className="worker-strip worker-strip--own" ref={box}>
      <PlanList plan={plan} at={at} />
    </div>
  );
}

/** One row of the box. With a plan, its text opens and closes the list; `children` are its other buttons. */
function Row({
  kind,
  now,
  below,
  plan,
  onPage,
  startOpen,
  children,
}: {
  readonly kind: RowKind;
  readonly now: ReactNode;
  readonly below: readonly string[];
  readonly plan: PlanSummary | undefined;
  readonly onPage: boolean;
  /** Whether its list is open to begin with. */
  readonly startOpen: boolean;
  readonly children?: ReactNode;
}) {
  const [open, setOpen] = useState(startOpen);
  const steps = useId();
  const row = useRef<HTMLLIElement>(null);
  // The next plan of this bot starts as the first did.
  if (plan === undefined && open !== startOpen) setOpen(startOpen);
  const at = useRef<HTMLLIElement>(null);
  // The box is small: a list opens with the step it is on in the middle of what its own row, which stays on top, leaves
  // free. One with no step left opens at its row. Only on opening, so a step that is done never moves what is read.
  useEffect(() => {
    const item = row.current;
    const box = item?.closest<HTMLElement>(".worker-strip");
    if (onPage || !open || item == null || box == null) return;
    const frame = box.getBoundingClientRect();
    if (at.current === null) {
      box.scrollTop += item.getBoundingClientRect().top - frame.top;
      return;
    }
    showStep(box, at.current, item.firstElementChild?.getBoundingClientRect().height ?? 0);
  }, [open, onPage]);
  const more = below.filter((part) => part !== "").join(" · ");
  const text = (
    <>
      <StateMark kind={kind} />
      <span className="worker-row-text">
        <span className="worker-row-now">{now}</span>
        {more === "" ? null : (
          <>
            {/* Two lines to see, one name to hear: "Check PR 2" and "1 of 3" would run together. */}
            <span className="visually-hidden">, </span>
            <span className="worker-row-task">{more}</span>
          </>
        )}
      </span>
    </>
  );
  return (
    <li className="worker-item" ref={row}>
      <div className="worker-row">
        {plan === undefined ? (
          text
        ) : (
          <button
            type="button"
            className="worker-row-plan"
            aria-expanded={open}
            aria-controls={open ? steps : undefined}
            onClick={() => setOpen(!open)}
          >
            {text}
          </button>
        )}
        {children}
      </div>
      {plan === undefined || !open ? null : (
        <div className="plan-list" id={steps}>
          <PlanList plan={plan} at={at} />
        </div>
      )}
    </li>
  );
}

/** The mark of the open chat's own row. */
function ownKind({ plan: { entries }, working, approval }: OwnPlan): RowKind {
  // An approval after the last step isn't about the plan: that one stays done.
  if (entries.some(isPlanStepOpen)) return approval ? "approval" : working ? "thinking" : "idle";
  return entries.some(({ status }) => status === "completed") ? "done" : "idle";
}

/** The step a plan is on, or what became of it once none is open. */
function planNow({ entries }: PlanSummary): string {
  const { current, total } = planProgress(entries);
  return current?.content ?? (total === 0 ? "Plan dropped" : "Plan done");
}

/** What a bot does now, as the owner sees it: a Stop pressed here shows before the agent says so. */
const nowOf = (
  { conversationId, activity }: WorkerSummary,
  stopping: ReadonlySet<number>,
): WorkerActivity =>
  stopping.has(conversationId) && activity.kind !== "queued" ? { kind: "stopping" } : activity;

/** A bot and what it does now, on one line. The step it is on says more than "is thinking", but not more than that it waits, or stops. */
function workerNow(
  name: string,
  now: WorkerActivity,
  plan: PlanSummary | undefined,
  options: Options | undefined,
): ReactNode {
  const step =
    now.kind === "thinking" || now.kind === "tools"
      ? planProgress(plan?.entries ?? []).current?.content
      : undefined;
  return (
    <>
      <strong>{name}</strong>
      {step === undefined ? ` ${activityText(now, options)}` : ` · ${step}`}
    </>
  );
}

/**
 * The chat's own plan, unless it is left over (MIPI-245): one with steps open while neither the chat nor a bot working
 * for it is at work. A bot that forgot its last step, or was stopped, would leave it above the message box for good. The
 * Workbench still shows it, and it is back once work goes on.
 */
export const planInChat = (
  own: OwnPlan | undefined,
  workers: readonly WorkerSummary[],
): OwnPlan | undefined =>
  own === undefined ||
  own.working ||
  own.approval ||
  workers.length > 0 ||
  !own.plan.entries.some(isPlanStepOpen)
    ? own
    : undefined;

/** How long the chat may take to begin reading an answer: until then nothing is at work. */
export const ANSWER_WAIT_MS = 5_000;

/**
 * Whether a bot's answer is on its way to the chat: the last bot at work has just ended by itself. One that was stopped,
 * or whose work never began, sends none, so a Stop puts a leftover plan away at once.
 */
function useAnswerDue(
  workers: readonly WorkerSummary[],
  stopping: ReadonlySet<number>,
  reading: boolean,
): boolean {
  const answers = workers.some((worker) => {
    const { kind } = nowOf(worker, stopping);
    return kind !== "queued" && kind !== "stopping";
  });
  const [answering, setAnswering] = useState(answers);
  const [wasDue, setDue] = useState(false);
  // Worked out in this very render: a moment later the box would already have closed.
  const due =
    !reading && workers.length === 0 && (answers === answering ? wasDue : answering && !answers);
  if (answers !== answering) setAnswering(answers);
  if (due !== wasDue) setDue(due);
  useEffect(() => {
    if (!due) return;
    const timer = window.setTimeout(() => setDue(false), ANSWER_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [due]);
  return due;
}

/** Whose work the slim row names: undefined for the chat's own plan. What waits for the owner comes first. */
function leadOf(
  workers: readonly WorkerSummary[],
  own: OwnPlan | undefined,
  stopping: ReadonlySet<number>,
): WorkerSummary | undefined {
  const asking = workers.find((worker) => nowOf(worker, stopping).kind === "approval");
  if (asking !== undefined) return asking;
  if (own !== undefined && ownKind(own) === "approval") return undefined;
  const at = (...kinds: readonly WorkerActivity["kind"][]) =>
    workers.find((worker) => kinds.includes(nowOf(worker, stopping).kind));
  const busy = at("thinking", "tools") ?? at("stopping");
  if (busy !== undefined) return busy;
  // A plan with no step left says less than a bot that is still to start.
  return own?.plan.entries.some(isPlanStepOpen) === true ? undefined : workers[0];
}

/** The box above the message box: one slim row for everything at work, which opens to the rows and closes them again. */
export function WorkerBox({
  own: plan,
  ...props
}: Omit<WorkerStatusBarProps, "onPage" | "startOpen">) {
  const { workers, stopping, label, options } = props;
  const answerDue = useAnswerDue(workers, stopping, plan?.working === true);
  // An open plan, and the box the owner opened, don't blink between a bot's end and the chat reading its answer.
  const own = answerDue ? plan : planInChat(plan, workers);
  const [open, setOpen] = useState(false);
  const rows = useId();
  const count = workers.length + (own === undefined ? 0 : 1);
  // The next work starts closed.
  if (count === 0 && open) setOpen(false);
  if (count === 0) return null;
  const lead = leadOf(workers, own, stopping);
  const leadPlan = lead === undefined ? own?.plan : lead.plan;
  const steps = countText(leadPlan);
  const now = lead === undefined ? undefined : nowOf(lead, stopping);
  return (
    <div className="worker-box">
      <button
        type="button"
        className="worker-slim"
        aria-expanded={open}
        aria-controls={open ? rows : undefined}
        onClick={() => setOpen(!open)}
      >
        {open && workers.length > 0 ? (
          <span className="worker-slim-text worker-slim-title">Working on this chat</span>
        ) : (
          <>
            <StateMark kind={now?.kind ?? (own === undefined ? "idle" : ownKind(own))} />
            <span className="worker-slim-text">
              {lead === undefined || now === undefined
                ? own === undefined
                  ? null
                  : planNow(own.plan)
                : workerNow(label(lead.conversationId), now, lead.plan, options)}
            </span>
            {steps === "" ? null : (
              <span className="worker-slim-count">
                <span className="visually-hidden">, </span>
                {steps}
              </span>
            )}
            {count === 1 ? null : (
              <span className="worker-slim-more">
                <span aria-hidden="true">+{count - 1}</span>
                <span className="visually-hidden">, and {count - 1} more</span>
              </span>
            )}
          </>
        )}
        <svg className="worker-slim-chevron" viewBox="0 0 24 24" aria-hidden="true">
          <path d={open ? "M6 15l6-6 6 6" : "M6 9l6 6 6-6"} />
        </svg>
      </button>
      {open ? (
        <div id={rows}>
          {workers.length === 0 && own !== undefined ? (
            <OwnList plan={own.plan} />
          ) : (
            // With one row there is nothing else to choose from: its list opens with it.
            <WorkerStatusBar {...props} own={own} startOpen={count === 1} />
          )}
        </div>
      ) : null}
    </div>
  );
}

export function WorkerStatusBar({
  workers,
  own,
  label,
  stopping,
  options,
  onOpen,
  onStop,
  onPage = false,
  startOpen = onPage,
}: WorkerStatusBarProps) {
  if (workers.length === 0 && own === undefined) return null;
  return (
    <ul
      className={onPage ? "worker-strip worker-strip--page" : "worker-strip"}
      aria-label={
        // On the page its section says what it is.
        onPage
          ? undefined
          : own === undefined
            ? "Bots working for this chat"
            : workers.length === 0
              ? "Plan"
              : "Plan, and bots working for this chat"
      }
    >
      {own === undefined ? null : (
        <Row
          key="own"
          kind={ownKind(own)}
          now={planNow(own.plan)}
          below={[countText(own.plan)]}
          plan={own.plan}
          onPage={onPage}
          startOpen={startOpen}
        />
      )}
      {workers.map((worker) => {
        const { conversationId, task, more, plan } = worker;
        const name = label(conversationId);
        const now = nowOf(worker, stopping);
        return (
          <Row
            key={conversationId}
            kind={now.kind}
            now={workerNow(name, now, plan, options)}
            below={[countText(plan), task, more === 0 ? "" : `${more} more`]}
            plan={plan}
            onPage={onPage}
            startOpen={startOpen}
          >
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
          </Row>
        );
      })}
    </ul>
  );
}
