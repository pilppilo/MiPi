/**
 * Which piece of work a chat is on (MIPI-282). A piece of work begins with a run and is known by the messages that run
 * answers. It goes on in the bots the run hands something to, and in the run that reads what they answer, however many
 * times that goes back and forth; a run that answers anything else is other work. So what belongs to a piece of work,
 * such as its plan, never has to guess from who wrote last or whether the chat is busy.
 *
 * Pi Durable knows a run's inputs, and an answer names the assignments it is for (`answerFrom`). The one thing neither
 * says is what an assignment was handed out for, so the chat that hands it out keeps that here.
 *
 * Core code: it names no extension.
 */
import { type ConversationId, defineDoc, LiveDoc, type Tx } from "./pi/durable.ts";
import { Proactive } from "./proactive.ts";
import { openOrUnread } from "./worker-control.ts";

/** An assignment the chat handed out: to which bot, and for which work. A steer adds the work of the run it came from. */
type Handed = { worker: number; work: number[] };

/** The chat's assignments, by id. One is dropped at the next handover once its answer was read, or none will come. */
export const HandedWork = defineDoc<{ handed: Record<string, Handed> }>({
  kind: "app.handed-work",
  version: 1,
  scope: "conversation",
  history: "latest",
  // A fork is a chat of its own, and no answer comes to it.
  fork: "initial",
  initial: () => ({ handed: {} }),
  checkpointWhen: () => true,
});

/** The assignments each input of the running turn answers, by input; none for a message that is no bot's answer. */
async function liveAnswers(
  tx: Tx,
  chat: ConversationId,
): Promise<ReadonlyMap<number, readonly string[]>> {
  const inputs = (await tx.doc(LiveDoc, chat)).run?.inputs ?? [];
  const { pending } = await tx.doc(Proactive);
  return new Map(
    inputs.map((id) => [
      id,
      pending.find((input) => input.conversationId === chat && input.submissionId === id)
        ?.answerFrom?.assignments ?? [],
    ]),
  );
}

/** The work the running turn is on; none while the chat runs nothing. */
export async function runWork(tx: Tx, chat: ConversationId): Promise<readonly number[]> {
  const { handed } = await tx.doc(HandedWork, chat);
  const work = new Set<number>();
  for (const [input, assignments] of await liveAnswers(tx, chat)) {
    const from = assignments.flatMap((id) => handed[id]?.work ?? []);
    for (const id of from.length === 0 ? [input] : from) work.add(id);
  }
  return [...work];
}

/** The chat's assignments a bot still has, or whose answer the chat hasn't begun to read. */
async function openHanded(tx: Tx, chat: ConversationId): Promise<ReadonlyMap<string, Handed>> {
  const entries = Object.entries((await tx.doc(HandedWork, chat)).handed);
  const open = new Set<string>();
  for (const worker of new Set(entries.map(([, { worker }]) => worker))) {
    for (const id of await openOrUnread(tx, worker as ConversationId, chat)) open.add(id);
  }
  return new Map(
    entries.flatMap(([id, { worker, work }]) =>
      open.has(id) ? [[id, { worker, work: [...work] }] as const] : [],
    ),
  );
}

/** Every piece of work of the chat that goes on: in its own run, in a bot, or in an answer on its way back. */
export async function activeWork(tx: Tx, chat: ConversationId): Promise<ReadonlySet<number>> {
  const handed = [...(await openHanded(tx, chat)).values()].flatMap(({ work }) => work);
  return new Set([...(await runWork(tx, chat)), ...handed]);
}

/**
 * Gets ready to note that the running turn hands work out. The returned function does it, once the work is admitted, in
 * the same commit: all that is read is read before that, since a transaction reads tables only before it writes one.
 */
export async function handingOut(
  tx: Tx,
  chat: ConversationId,
): Promise<(assignmentId: string, worker: number) => Promise<void>> {
  const work = await runWork(tx, chat);
  const kept = new Map(await openHanded(tx, chat));
  const { handed } = await tx.doc(HandedWork, chat);
  // The run still reads these answers: what it hands out next is for the same work.
  for (const id of [...(await liveAnswers(tx, chat)).values()].flat()) {
    const read = handed[id];
    if (read !== undefined) kept.set(id, { worker: read.worker, work: [...read.work] });
  }
  return async (assignmentId, worker) => {
    const before = kept.get(assignmentId)?.work ?? [];
    kept.set(assignmentId, { worker, work: [...new Set([...before, ...work])] });
    (await tx.doc(HandedWork, chat)).handed = Object.fromEntries(kept);
  };
}
