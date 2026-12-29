/**
 * Worker supersession epochs (MIPI-157): a counter per worker and parent, bumped in the commit of every Stop or Redirect
 * that parent sends the worker (`worker-control.ts`). Each assignment the parent hands the worker is stamped with the
 * epoch it was admitted under; once the epoch moves on, an answer to that assignment is stale. The control stamps the
 * parent's assignments it didn't cancel with the new epoch, so only the cancelled ones fall behind. Answer settlement and
 * reply delivery drop it, so a worker that finished just before a Stop never reaches its parent with the old answer.
 *
 * Keyed by worker and parent, so one parent's Stop never silences another's work. Core code: it names no door.
 */
import { defineDoc, type Tx } from "./pi/durable.ts";

export const WORKER_EPOCHS_KIND = "app.worker-epochs";

export const WorkerEpochs = defineDoc<{ epochs: Record<string, number> }>({
  kind: WORKER_EPOCHS_KIND,
  version: 1,
  scope: "session",
  initial: () => ({ epochs: {} }),
  checkpointWhen: () => true,
});

const key = (worker: number, parent: number) => `${worker}:${parent}`;

/** The worker's current epoch for work from `parent`: 0 until the parent first stops or redirects it. */
export async function workerEpoch(tx: Tx, worker: number, parent: number): Promise<number> {
  const stored = (await tx.doc(WorkerEpochs)).epochs[key(worker, parent)];
  // Stored data: a value that isn't a whole number reads as never bumped.
  return Number.isSafeInteger(stored) ? stored! : 0;
}

/** Moves the worker's epoch for `parent` on by one, in the caller's commit, and returns the new epoch. */
export async function bumpWorkerEpoch(tx: Tx, worker: number, parent: number): Promise<number> {
  const next = (await workerEpoch(tx, worker, parent)) + 1;
  const state = await tx.doc(WorkerEpochs);
  state.epochs = { ...state.epochs, [key(worker, parent)]: next };
  return next;
}

/**
 * Whether stored work stamped with `epoch` was superseded: only a stamp below the current epoch is. No stamp (an older
 * build's, or work that isn't a parent's assignment) never is.
 */
export async function isSuperseded(
  tx: Tx,
  stamp: { readonly worker: unknown; readonly parent: unknown; readonly epoch: unknown },
): Promise<boolean> {
  const { worker, parent, epoch } = stamp;
  if (typeof worker !== "number" || typeof parent !== "number" || typeof epoch !== "number") {
    return false;
  }
  return epoch < (await workerEpoch(tx, worker, parent));
}
