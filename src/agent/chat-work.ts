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

/** An assignment the chat handed out: to which bot, and for which work. A steer or a
 * Redirect adds the work of the run it came from. */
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

/** Those of the chat's assignments that a bot still has, or whose answer the chat hasn't begun to read. */
async function openAmong(
  tx: Tx,
  chat: ConversationId,
  handed: ReadonlyMap<string, Handed>,
): Promise<ReadonlyMap<string, Handed>> {
  const open = new Set<string>();
  for (const worker of new Set([...handed.values()].map((one) => one.worker))) {
    for (const id of await openOrUnread(tx, worker as ConversationId, chat)) open.add(id);
  }
  return new Map([...handed].filter(([id]) => open.has(id)));
}

/** What the chat noted, as copies: what a document holds can't leave its commit. */
async function readHanded(tx: Tx, chat: ConversationId): Promise<ReadonlyMap<string, Handed>> {
  const { handed } = await tx.doc(HandedWork, chat);
  return new Map(
    Object.entries(handed).map(([id, { worker, work }]) => [id, { worker, work: [...work] }]),
  );
}

/**
 * Whether any of these pieces of work of the chat goes on: in its own run, in a bot, or in an answer on its way back.
 * The bots are looked at last, and only those that were handed some of it.
 */
export async function workGoesOn(
  tx: Tx,
  chat: ConversationId,
  work: readonly number[],
): Promise<boolean> {
  const isOfIt = (id: number) => work.includes(id);
  if (work.length === 0) return false;
  if ((await runWork(tx, chat)).some(isOfIt)) return true;
  const its = [...(await readHanded(tx, chat))].filter(([, one]) => one.work.some(isOfIt));
  return (await openAmong(tx, chat, new Map(its))).size > 0;
}

/**
 * Gets ready to note that the running turn hands work out. The returned function does it, once the work is admitted, in
 * the same commit: all that is read is read before that, since a transaction reads tables only before it writes one.
 *
 * `amends`: the assignment a steer adds to or a Redirect replaces. The work that one was for goes on in this one too.
 */
export async function handingOut(
  tx: Tx,
  chat: ConversationId,
  amends?: string,
): Promise<(assignmentId: string, worker: number) => Promise<void>> {
  const work = await runWork(tx, chat);
  const handed = await readHanded(tx, chat);
  const kept = new Map(await openAmong(tx, chat, handed));
  // The run still reads these answers: what it hands out next is for the same work.
  for (const id of [...(await liveAnswers(tx, chat)).values()].flat()) {
    const read = handed.get(id);
    if (read !== undefined) kept.set(id, read);
  }
  const amended = amends === undefined ? [] : (kept.get(amends)?.work ?? []);
  return async (assignmentId, worker) => {
    kept.set(assignmentId, { worker, work: [...new Set([...amended, ...work])] });
    (await tx.doc(HandedWork, chat)).handed = Object.fromEntries(kept);
  };
}
