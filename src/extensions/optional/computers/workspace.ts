/**
 * Where a chat works on the owner's computers (MIPI-153 Milestone 4): one PC and one of its allowed folders at a time,
 * chosen with `computer_use` and used by `read`, `edit`, `write`, `bash` and `powershell`.
 *
 * - The choice is the chat's own: a fork starts without one, and a plain reset ends it. A handoff reset keeps it, since
 *   the work goes on (the owner's grant ends with either, `halts.ts`).
 * - With nothing chosen, the only paired PC's only folder is used, and that is never stored: once there is a second
 *   folder or PC, the chat has to choose.
 * - A choice is checked again on every call. One that no longer holds is refused, never swapped for another folder.
 */
import { RAW_ENTRY_BATCH } from "../../../agent/entry-pages.ts";
import {
  type ConversationId,
  type Cursor,
  defineDoc,
  type EntryId,
  type Tx,
} from "../../../agent/pi/durable.ts";
import { ResetEntry } from "../../../agent/pi/shared.ts";
import { parsePath, type PathFlavor, samePath } from "./paths.ts";
import type { ComputerRecord } from "./store.ts";

/** A chosen PC, by id, and one of its allowed folders, spelled as the PC's record has it. */
export type Choice = { readonly computer: string; readonly root: string };

type ComputerWorkspaceState = {
  computer?: string;
  root?: string;
  /** With a choice: the newest entry read for a plain reset, so each is read once. */
  scannedTo?: number;
};

export const ComputerWorkspace = defineDoc<ComputerWorkspaceState>({
  kind: "app.computer-workspace",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({}),
  checkpointWhen: () => true,
});

/** What the chat chose, if it did and no plain reset came after. Writes only when there were new entries. */
export async function chosen(tx: Tx, conversationId: ConversationId): Promise<Choice | undefined> {
  const doc = await tx.doc(ComputerWorkspace, conversationId);
  const { computer, root } = doc;
  if (computer === undefined || root === undefined) return undefined;
  const from = doc.scannedTo ?? 0;
  const query = { conversationId, minEntryId: (from + 1) as EntryId, order: "ascending" as const };
  let scannedTo = from;
  let cursor: Cursor | undefined;
  do {
    const page = await tx.scanEntries(query, RAW_ENTRY_BATCH, cursor);
    for (const entry of page.items) {
      // A handoff carries on the same work, so it keeps the choice.
      if (ResetEntry.is(entry) && entry.model === undefined) {
        delete doc.computer;
        delete doc.root;
        delete doc.scannedTo;
        return undefined;
      }
      scannedTo = Number(entry.id);
    }
    cursor = page.next;
  } while (cursor !== undefined);
  if (scannedTo !== from) doc.scannedTo = scannedTo;
  return { computer, root };
}

/** Sets what the chat works in, from its newest entry on: no earlier reset matters. */
export async function choose(
  tx: Tx,
  conversationId: ConversationId,
  { computer, root }: Choice,
): Promise<void> {
  const newest = await tx.scanEntries({ conversationId, order: "descending" }, 1);
  const doc = await tx.doc(ComputerWorkspace, conversationId);
  doc.computer = computer;
  doc.root = root;
  doc.scannedTo = Number(newest.items[0]?.id ?? 0);
}

/** What finding a workspace needs of the computers' runtime. */
export interface PairedComputers {
  computers(): readonly ComputerRecord[];
  paired(id: string): boolean;
}

export const pairedComputers = (access: PairedComputers): ComputerRecord[] =>
  access.computers().filter(({ id }) => access.paired(id));

export type Found =
  | { readonly kind: "ok"; readonly computer: ComputerRecord; readonly root: string }
  /** Why there is none, as a sentence after "Not done: ". */
  | { readonly kind: "none"; readonly why: string };

/** The paired PCs and their folders, to choose from. */
const choices = (paired: readonly ComputerRecord[]): string =>
  paired
    .map(
      ({ id, name, roots }) => `${name} (${id}): ${roots.join(", ") || "no folders allowed yet"}`,
    )
    .join("; ");

/** The folder a call works in now: the chat's choice if it still holds, else the only one there is. */
export function findWorkspace(access: PairedComputers, choice: Choice | undefined): Found {
  const paired = pairedComputers(access);
  const revoked = access.computers().filter(({ id }) => !access.paired(id));
  const none = (why: string): Found => ({
    kind: "none",
    why:
      paired.length === 0
        ? revoked.length === 0
          ? `${why} No computer is paired. The owner pairs one in Settings → Computers.`
          : `${why} No computer is paired now. The owner can pair ${revoked.map(({ name }) => name).join(" or ")} again in Settings → Computers.`
        : paired.every(({ roots }) => roots.length === 0)
          ? `${why} No folders are allowed yet. The owner adds them in Settings → Computers, or approves one from computer_add_folder.`
          : `${why} Choose one with computer_use. ${choices(paired)}.`,
  });
  if (choice === undefined) {
    const [only] = paired;
    const [root] = only?.roots ?? [];
    return only !== undefined &&
      root !== undefined &&
      paired.length === 1 &&
      only.roots.length === 1
      ? { kind: "ok", computer: only, root }
      : none("this chat has no computer folder to work in.");
  }
  const computer = access.computers().find(({ id }) => id === choice.computer);
  if (computer === undefined) return none("the computer this chat worked on was removed.");
  if (!access.paired(computer.id)) return none(`${computer.name} was revoked.`);
  if (!computer.roots.includes(choice.root)) {
    return none(`the folder ${choice.root} is no longer allowed on ${computer.name}.`);
  }
  return { kind: "ok", computer, root: choice.root };
}

const flavorOfRoot = (root: string): PathFlavor =>
  /^[A-Za-z]:[\\/]/.test(root) ? "windows" : "posix";

/** The allowed folder `folder` names, as it is stored: the same path, whatever the slashes or, on Windows, the case. */
export function matchRoot(roots: readonly string[], folder: string): string | undefined {
  // The exact text first: two roots may differ only in how they are written.
  if (roots.includes(folder)) return folder;
  return roots.find((root) => {
    const flavor = flavorOfRoot(root);
    const allowed = parsePath(flavor, root);
    const asked = parsePath(flavor, folder);
    return allowed.kind === "path" && asked.kind === "path" && samePath(allowed.path, asked.path);
  });
}
