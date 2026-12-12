import { int, obj, opt, str } from "../../../agent/pi/schema.ts";
import {
  type ConversationId,
  defineDoc,
  type ToolRegistration,
  type Tx,
} from "../../../agent/pi/durable.ts";
import { type Connectors, connectorsOf } from "../../../agent/connectors.ts";
import { routeSchedule } from "../../../agent/archive.ts";
import {
  DeliverScheduledInstruction,
  nextRecurrenceRunAt,
  type ScheduleRecurrence,
  type ScheduledInstruction,
  ScheduleDeliveries,
} from "./schedule-task.ts";
import { MAX_PROMPT_CHARACTERS } from "../../../protocol.ts";
import { AgentSettings } from "../../../agent/settings.ts";
import {
  clipForCard,
  UNTRUSTED_GATE_REASON,
  untrustedGate,
} from "../../../agent/untrusted-gate.ts";
import { DEFAULT_TIME_ZONE } from "../../../agent/stamp.ts";
import {
  describeMoment,
  describeRepeat,
  parseWhen,
  type Repeat,
  WHEN_HELP,
} from "../../../lib/when.ts";
import {
  MAX_ACTIVE_REMINDERS,
  type ReminderDestination,
  type ReminderInput,
  ScheduledReminder,
} from "./reminder-task.ts";

export const SCHEDULE_TOOL_NAME = "schedule";

const REMINDER_ONLY =
  "schedule can't run while carrying out a reminder: a repeating reminder already schedules itself";

/** When a schedule call says it runs, as the approval card shows it. */
function scheduleTiming(args: Readonly<Record<string, unknown>>): string {
  if (typeof args["when"] === "string") return `(${clipForCard(args["when"])})`;
  if (typeof args["at"] === "string") return `(at ${clipForCard(args["at"])})`;
  if (typeof args["delaySeconds"] === "number") return `(in ${args["delaySeconds"]} seconds)`;
  return "";
}

const MAX_DELAY_SECONDS = 366 * 24 * 60 * 60;
const TIMEZONE_SUFFIX = /(?:Z|[+-]\d{2}:\d{2})$/i;

/** When a schedule runs, resolved once: relative times ("in 600 seconds", "tomorrow at 9") count from the ask. */
type ScheduleTiming = { readonly first: number; readonly every?: Repeat };

/** The schedule a tool task created, so a safe replay returns it instead of creating another. */
const ScheduleIntent = defineDoc<{
  scheduled?: ScheduledInstruction;
  reminder?: ReminderInput;
  /** The timing the approval card showed (MIPI-120 review), so an approval later keeps the time it was asked for. */
  timing?: ScheduleTiming;
}>({
  kind: "app.schedule-intent",
  version: 1,
  scope: "task",
  initial: () => ({}),
  // Written at most twice per tool task: the timing when it asks the owner, then what it made.
  checkpointWhen: () => false,
});

type ScheduleArguments = {
  readonly instruction: string;
  readonly delaySeconds?: number;
  readonly at?: string;
  readonly when?: string;
  readonly sourceScheduleId?: string;
};

/** The first time and, for a repeat, the repeat, from exactly one of `delaySeconds`, `at` and `when`. */
function resolveWhen(
  args: ScheduleArguments,
  now: number,
  zone: string,
): { readonly first: number; readonly every?: Repeat } {
  const given = [args.delaySeconds, args.at, args.when].filter((value) => value !== undefined);
  if (given.length !== 1) throw new Error("Provide exactly one of delaySeconds, at, or when");
  if (args.when !== undefined) {
    const parsed = parseWhen(args.when, now, zone);
    if (parsed.rest.length > 0) {
      throw new Error(`when must be only the time, without "${parsed.rest}". ${WHEN_HELP}`);
    }
    return parsed.every === undefined
      ? { first: parsed.next }
      : { first: parsed.next, every: parsed.every };
  }
  return { first: resolveRunAt(args, now) };
}

function resolveRunAt({ delaySeconds, at }: ScheduleArguments, now: number): number {
  if (delaySeconds !== undefined) return now + delaySeconds * 1000;
  const runAt = TIMEZONE_SUFFIX.test(at!) ? Date.parse(at!) : Number.NaN;
  if (!Number.isFinite(runAt)) {
    throw new Error("at must be an ISO 8601 date-time with a timezone offset");
  }
  if (runAt <= now) throw new Error("at must be in the future");
  if (runAt > now + MAX_DELAY_SECONDS * 1000) throw new Error("at is too far in the future");
  return runAt;
}

function copyScheduledInstruction(scheduled: ScheduledInstruction): ScheduledInstruction {
  return {
    id: scheduled.id,
    conversationId: scheduled.conversationId,
    instruction: scheduled.instruction,
    runAt: scheduled.runAt,
    ...(scheduled.previousRequestId === undefined
      ? {}
      : { previousRequestId: scheduled.previousRequestId }),
    ...(scheduled.recurrence === undefined
      ? {}
      : {
          recurrence: {
            cadence: {
              unit: scheduled.recurrence.cadence.unit,
              interval: scheduled.recurrence.cadence.interval,
            },
            timezone: scheduled.recurrence.timezone,
          },
        }),
  };
}

const reminderResult = (reminder: ReminderInput, now: number, connectors: Connectors) => {
  const where = connectors.delivery.describe(reminder.destination);
  const when =
    reminder.every === undefined
      ? describeMoment(reminder.first, reminder.zone, now)
      : `${describeRepeat(reminder.every)}, first ${describeMoment(reminder.first, reminder.zone, now)}`;
  return {
    output: [
      {
        type: "text" as const,
        // MIPI-32: the stop signal stays, framed as a note for the model so it confirms in its own words.
        text: `Scheduled ${when} (${reminder.zone}): ${where} will receive ${JSON.stringify(reminder.instruction)}. Note for you, not to repeat: it runs on its own${reminder.every === undefined ? "" : " every time"}, so nothing further is needed now; confirm it to the owner briefly in your own words.`,
      },
    ],
    details: {
      id: reminder.id,
      instruction: reminder.instruction,
      first: new Date(reminder.first).toISOString(),
      ...(reminder.every === undefined ? {} : { every: describeRepeat(reminder.every) }),
      destination: reminder.destination.kind,
    },
  };
};

/**
 * What the run calling `schedule` is answering, read in the tool's commit through origin: whether every input it placed
 * is automated (a reminder's own run), and where a reply goes, from the first input whose door names a place (the
 * Telegram chat it came from), else the conversation itself. Inputs queued behind the run don't count: the run isn't
 * answering them yet.
 */
async function runInputs(
  tx: Tx,
  connectors: Connectors,
  conversationId: ConversationId,
): Promise<{ readonly reminderOnly: boolean; readonly destination: ReminderDestination }> {
  return {
    reminderOnly: await connectors.origins.runAutomatedOnly(tx, conversationId),
    destination:
      (await connectors.origins.replyTo(tx, conversationId)) ??
      connectors.delivery.transcriptOf(conversationId),
  };
}

const scheduleResult = (scheduled: ScheduledInstruction, now: number) => {
  const runAt = new Date(scheduled.runAt).toISOString();
  const seconds = Math.max(0, Math.round((scheduled.runAt - now) / 1000));
  return {
    output: [
      {
        type: "text" as const,
        text: `Scheduled. At ${runAt} (in ${seconds} seconds) this conversation will receive: ${JSON.stringify(scheduled.instruction)}. Nothing further is needed now.`,
      },
    ],
    details: {
      id: scheduled.id,
      instruction: scheduled.instruction,
      runAt,
      ...(scheduled.recurrence === undefined ? {} : { recurrence: scheduled.recurrence }),
    },
  };
};

/**
 * Creates a delivery task that sleeps until its deadline. The Harness reports the sleep through `onWake`, so the
 * tool does not touch the Durable Object alarm.
 */
export const scheduleTool: ToolRegistration = {
  name: SCHEDULE_TOOL_NAME,
  description:
    "Schedule an instruction to be delivered at a later time, once or repeating. It arrives where the request came from (this Telegram chat, or this conversation on the web) as input, and is carried out with the normal tools. A repeat schedules itself every time. While outside content this chat read, such as a web page, is still in its context (until the chat is reset), the owner is asked to confirm first. Use this whenever the user wants something to happen later; scheduling is the complete response to such a request.",
  parameters: obj({
    instruction: str({
      minLength: 1,
      maxLength: MAX_PROMPT_CHARACTERS,
      description:
        "What to do when the schedule fires, phrased as a self-contained request without timing words, e.g. 'Remind me to call the dentist'",
    }),
    delaySeconds: opt(
      int({
        minimum: 1,
        maximum: MAX_DELAY_SECONDS,
        description: "Run after this many seconds. Use for relative times such as 'in 10 minutes'",
      }),
    ),
    at: opt(
      str({
        description:
          "Run at this ISO 8601 date-time with a timezone offset, e.g. 2026-10-01T09:00:00+02:00. Use for absolute times",
      }),
    ),
    when: opt(
      str({
        minLength: 1,
        maxLength: 200,
        description: `When, in the owner's time zone, as people say it; use for repeats. ${WHEN_HELP} Repeats are at least 10 minutes apart. Provide exactly one of delaySeconds, at, or when`,
      }),
    ),
    sourceScheduleId: opt(
      str({
        description:
          "Only for an older recurring instruction whose delivery asks for it: the schedule ID given in that delivery. Omit delaySeconds, at, and when because the source determines them",
      }),
    ),
  }),
  replay: "safe",
  approval: {
    kind: "self",
    describe: (args) => ({
      summary:
        `Schedule: ${JSON.stringify(clipForCard(String(args["instruction"] ?? "")))} ${scheduleTiming(args)}`.trimEnd(),
      reason: UNTRUSTED_GATE_REASON,
    }),
  },
  execute: async (args: ScheduleArguments, api, context) => {
    const connectors = connectorsOf(api.registry);
    const intent = await api.snapshot(ScheduleIntent, api.taskId, context);
    if (intent?.reminder !== undefined)
      return reminderResult(intent.reminder, api.now(), connectors);
    if (intent?.scheduled !== undefined) return scheduleResult(intent.scheduled, api.now());

    // Deadlines are stored on the Harness clock, which the sleeping delivery task wakes on.
    const now = api.now();
    let persisted: ScheduledInstruction;
    if (args.sourceScheduleId !== undefined) {
      if (args.delaySeconds !== undefined || args.at !== undefined || args.when !== undefined) {
        throw new Error(
          "A recurring successor derives its deadline and recurrence from sourceScheduleId; omit delaySeconds, at, and when",
        );
      }
      persisted = await api.commit(async (tx) => {
        const deliveries = await tx.doc(ScheduleDeliveries);
        const source = deliveries.active.find(
          (delivery) =>
            delivery.conversationId === api.conversationId &&
            delivery.scheduleId === args.sourceScheduleId,
        );
        if (source === undefined) {
          throw new Error("sourceScheduleId does not identify an active scheduled delivery");
        }
        if (source.recurrence === undefined) {
          throw new Error("the source schedule has no structured recurrence policy");
        }
        if (source.successor !== undefined) return copyScheduledInstruction(source.successor);
        const sourceRecurrence: ScheduleRecurrence = {
          cadence: {
            unit: source.recurrence.cadence.unit,
            interval: source.recurrence.cadence.interval,
          },
          timezone: source.recurrence.timezone,
        };
        const scheduled: ScheduledInstruction = {
          id: `schedule:${api.taskId}`,
          conversationId: api.conversationId,
          instruction: source.instruction,
          runAt: nextRecurrenceRunAt(source.runAt, sourceRecurrence, now),
          recurrence: sourceRecurrence,
          previousRequestId: source.scheduleId,
        };
        source.successor = scheduled;
        await tx.createTask(DeliverScheduledInstruction, scheduled, {
          ownership: { kind: "conversation" },
          conversationId: api.conversationId,
          background: true,
        });
        return scheduled;
      }, context);
    } else {
      const zone = (await api.snapshot(AgentSettings, context))?.timeZone ?? DEFAULT_TIME_ZONE;
      // What makes the call invalid, checked before asking (approving a call that can only fail helps no one) and
      // again once the owner said yes. The owner's answer is read first on a wake: a time that passed while the card
      // waited must not turn a denial or a timeout into a validation error.
      const validate = async (asked?: ScheduleTiming): Promise<ScheduleTiming> => {
        // After an approval, the time the card showed, not one resolved again at the answer (MIPI-120 review): a
        // relative time would move by however long the card waited. One that passed meanwhile is refused.
        if (asked !== undefined && asked.first <= now) {
          throw new Error(
            "The time this schedule was for passed while it waited for the owner's approval. Ask again with a new time.",
          );
        }
        const timing = asked ?? resolveWhen(args, now, zone);
        const deliveries = await api.snapshot(ScheduleDeliveries, context);
        if (
          deliveries?.active.some(({ conversationId }) => conversationId === api.conversationId) ===
          true
        ) {
          throw new Error(
            "schedule may run during a scheduled delivery only to create its recurring successor",
          );
        }
        const reminderOnly = await api.commit(
          async (tx) => (await runInputs(tx, connectors, api.conversationId)).reminderOnly,
          context,
        );
        if (reminderOnly) throw new Error(REMINDER_ONLY);
        return timing;
      };
      const asked = api.wake === undefined ? await validate() : undefined;
      // MIPI-120: a turn that read outside content asks the owner before scheduling, so a page can't make itself run
      // again later. A recurring successor (above) copies its stored source instruction, which the model can't change,
      // so it needs no new answer.
      const gate = await untrustedGate(api, context, {
        external: "allow",
        arguments: args,
        baseSummary: () =>
          `Schedule: ${JSON.stringify(clipForCard(args.instruction))} ${scheduleTiming(args)}`.trimEnd(),
        // Only when it asks: the timing the card shows, kept for the answer (MIPI-120 review).
        beforeAsking: async (tx) => {
          if (asked !== undefined) (await tx.doc(ScheduleIntent, api.taskId)).timing = asked;
        },
        // The card names the clock time it pinned, so "in 10 minutes" answered an hour later reads as what it is.
        summary: async () =>
          asked === undefined
            ? undefined
            : `Schedule: ${JSON.stringify(clipForCard(args.instruction))} ${scheduleTiming(args)}, first ${describeMoment(asked.first, zone, now)}`,
      });
      if (gate.kind === "return") return gate.value;
      // A fresh call that went straight through was checked just above. An approved one is checked again, with the
      // timing its card showed.
      const timing =
        asked ??
        (await validate((await api.snapshot(ScheduleIntent, api.taskId, context))?.timing));
      const reminder = await api.commit(async (tx) => {
        const intent = await tx.doc(ScheduleIntent, api.taskId);
        if (intent.reminder !== undefined) return intent.reminder;
        // A reminder's own turn makes no reminders: a repeat already schedules itself, and a reminder that makes
        // reminders could multiply. A turn that also answers someone's message may.
        const run = await runInputs(tx, connectors, api.conversationId);
        if (run.reminderOnly) {
          throw new Error(REMINDER_ONLY);
        }
        const { destination } = run;
        const requested: ReminderInput = {
          id: `reminder:${api.taskId}`,
          conversationId: api.conversationId,
          instruction: args.instruction,
          zone,
          first: timing.first,
          ...(timing.every === undefined ? {} : { every: timing.every }),
          destination,
        };
        if ((await activeReminders(tx)) >= MAX_ACTIVE_REMINDERS) {
          throw new Error(
            `There are already ${MAX_ACTIVE_REMINDERS} schedules waiting, the most there may be. One has to run or be cancelled first.`,
          );
        }
        intent.reminder = requested;
        await tx.createTask(ScheduledReminder, requested, {
          ownership: { kind: "conversation" },
          conversationId: api.conversationId,
          background: true,
        });
        return requested;
      }, context);
      return reminderResult(reminder, now, connectors);
    }
    return scheduleResult(persisted, now);
  },
};

/** Both formats of unfinished schedule, including legacy deliveries still in storage. */
async function* unfinishedSchedules(tx: Tx) {
  for (const kind of [
    ScheduledReminder.definition.name,
    DeliverScheduledInstruction.definition.name,
  ]) {
    // Only states that can still run, so finished schedules are never paged through.
    for (const status of ["pending", "running", "waiting", "sleeping"] as const) {
      let cursor: Parameters<typeof tx.scanTasks>[2];
      do {
        const page = await tx.scanTasks({ kind, status }, MAX_ACTIVE_REMINDERS, cursor);
        for (const task of page.items) yield task;
        cursor = page.next;
      } while (cursor !== undefined);
    }
  }
}

/** Stops counting at the cap. */
async function activeReminders(tx: Tx): Promise<number> {
  let count = 0;
  for await (const _ of unfinishedSchedules(tx)) {
    count += 1;
    if (count >= MAX_ACTIVE_REMINDERS) break;
  }
  return count;
}

export async function readSchedules(tx: Tx) {
  const schedules = [];
  for await (const task of unfinishedSchedules(tx)) {
    const { input, state } = task;
    const modern = task.kind === ScheduledReminder.definition.name;
    // scanTasks returns stored JSON for both formats. A malformed schedule makes health unavailable.
    if (input === null || typeof input !== "object" || Array.isArray(input)) {
      throw new Error("Invalid scheduled task input");
    }
    const checkpoint = state.checkpoint;
    const dueAt = modern
      ? checkpoint !== null && typeof checkpoint === "object" && !Array.isArray(checkpoint)
        ? checkpoint.at
        : undefined
      : input.runAt;
    if (typeof input.id !== "string" || typeof dueAt !== "number" || !Number.isFinite(dueAt)) {
      throw new Error("Invalid scheduled task deadline or id");
    }
    if (typeof input.conversationId !== "number") {
      throw new Error("Invalid scheduled task conversation");
    }
    // An archived bot's schedule is a known hold (COD-198, pi-ledger L11), not an overdue alarm.
    const held = (await routeSchedule(tx, input.conversationId)).kind === "held";
    schedules.push({
      id: input.id,
      dueAt,
      repeating: modern ? input.every !== undefined : input.recurrence !== undefined,
      ...(held ? { held: "archived" as const } : {}),
    });
  }
  return schedules;
}
