/**
 * `remember` and `forget` (M8): the model's hands on memory (`memory.ts`). Both are replay-safe: a rerun of
 * `remember` finds its lesson already kept (a duplicate changes nothing), and a rerun of `forget` finds it gone.
 *
 * In a run that called a tool with untrusted output (`web_fetch`, declared by its extension), `remember` asks the owner
 * first (COD-173): text from a page can't write itself into every later conversation unless the owner says yes to
 * that exact lesson. The check reads the run's committed entries inside `remember`'s own commit, so it holds across a
 * restart mid-run. The call waits for the answer (`awaitApproval`); on approve it saves the lesson it asked about, and
 * on deny or no answer it saves nothing. A turn that isn't the owner's (`ownersRun`) is refused outright: nobody there can approve.
 * `forget` asks the same way (MIPI-120, `untrustedGate`), so a page can't quietly delete a lesson either.
 */
import type { ToolRegistration } from "../../../agent/pi/durable.ts";
import { str, obj } from "../../../agent/pi/schema.ts";
import { connectorsOf } from "../../../agent/connectors.ts";
import { ownersRun } from "../../../agent/origin.ts";
import { outsideContentCounts } from "../../../agent/untrusted.ts";
import { ApprovalSummaryDoc, awaitApproval, CARD_REASON } from "../../../agent/approvals.ts";
import { MAX_APPROVAL_ARGUMENTS_CHARACTERS } from "../../../protocol.ts";
import {
  cardArguments,
  clipForCard,
  UNTRUSTED_GATE_REASON,
  untrustedGate,
} from "../../../agent/untrusted-gate.ts";
import {
  addLesson,
  FORGET_TOOL_NAME,
  forgetLesson,
  MAX_LESSON,
  MAX_LESSONS,
  MemoryDoc,
  normalizeLesson,
  REMEMBER_TOOL_NAME,
} from "./memory.ts";

const text = (value: string) => ({ output: [{ type: "text" as const, text: value }] });

/** How long the owner has to answer a lesson from a turn that read a page. */
export const REMEMBER_APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;

export const rememberTool: ToolRegistration = {
  name: REMEMBER_TOOL_NAME,
  description:
    "Save a short lesson that should hold in every later conversation: a fact about the owner, a preference, or a standing instruction. " +
    `One sentence, at most ${MAX_LESSON} characters; at most ${MAX_LESSONS} lessons are kept. ` +
    "Save only what the owner said or clearly wants kept. When the owner asks to keep something, call this right away, even after reading a web page: if this turn read outside content, the owner gets a card to confirm the lesson, so never ask for confirmation in chat first.",
  parameters: obj({
    text: str({ minLength: 1, description: "The lesson, as one self-contained sentence" }),
  }),
  replay: "safe",
  approval: {
    kind: "self",
    // The lesson as it will be kept (MIPI-120 review): padding and invisible characters are dropped on save, so the card
    // shows the normalized text, never a raw one whose end a long run of spaces pushed off the card.
    describe: (args) => ({
      summary: `Save memory: "${normalizeLesson(String(args["text"] ?? ""))}"`,
      reason:
        "The bot read outside content, such as a web page, in this turn; confirm before this goes into long-term memory.",
    }),
    ttlMs: REMEMBER_APPROVAL_TTL_MS,
  },
  execute: async (args, api, context) => {
    const { text: lesson } = args as { text: string };
    // A lesson that could never be saved is refused before any card (MIPI-120): an oversized one would otherwise ask
    // with a card cut short, then fail on approval. The same rules as `addLesson`, which checks again.
    if (api.wake === undefined) {
      const normalized = normalizeLesson(lesson);
      if (normalized.length === 0) throw new Error("The lesson is empty.");
      const length = [...normalized].length;
      if (length > MAX_LESSON) {
        throw new Error(
          `The lesson is ${length} characters; at most ${MAX_LESSON} are allowed. Say it shorter.`,
        );
      }
    }
    // Woken from the park below: the owner answered this call, with these arguments, or the time ran out.
    let approved = false;
    if (api.wake !== undefined) {
      const step = await awaitApproval(api, context, REMEMBER_APPROVAL_TTL_MS);
      switch (step.kind) {
        case "approved":
          approved = true;
          break;
        case "refused":
          return step.result;
        case "park":
          return step.park;
        default: {
          const _: never = step;
          throw new Error("Unknown approval step");
        }
      }
    }
    const result = await api.commit(async (tx) => {
      const { origins } = connectorsOf(api.registry);
      const inputs = await origins.runInputs(tx, api.conversationId);
      if (!ownersRun(inputs)) {
        throw new Error(
          "Memory cannot be written in a turn that includes a relay message, or bot work that the owner didn't start. Ask the owner to send a new message directly.",
        );
      }
      if (!approved && (await outsideContentCounts(tx, api.registry, api.conversationId, inputs))) {
        // As `untrustedGate`: arguments the card can't show in full are refused, never asked (MIPI-120 review).
        if (cardArguments(args).length > MAX_APPROVAL_ARGUMENTS_CHARACTERS)
          return { kind: "unshowable" as const };
        (await tx.doc(ApprovalSummaryDoc, api.taskId)).reasonCode = CARD_REASON.outsideContent;
        return { kind: "ask" as const };
      }
      const { source } = await origins.runOrigin(tx, api.conversationId);
      return addLesson(
        await tx.doc(MemoryDoc),
        lesson,
        { source, conversationId: api.conversationId },
        api.now(),
      );
    }, context);
    switch (result.kind) {
      case "saved":
        // The id is for `forget` only (MIPI-32): said as a note, so the model doesn't repeat it to the owner.
        return text(
          `Remembered: ${result.lesson.text} (id ${result.lesson.id}, for forget only; don't show it).`,
        );
      case "duplicate":
        return text(
          `Already remembered (id ${result.id}, for forget only; don't show it). Nothing changed.`,
        );
      case "empty":
        throw new Error("The lesson is empty.");
      case "too-long":
        throw new Error(
          `The lesson is ${result.length} characters; at most ${MAX_LESSON} are allowed. Say it shorter.`,
        );
      case "full":
        throw new Error(
          `Memory is full (${MAX_LESSONS} lessons). Forget one that no longer holds first, or ask the owner which to drop.`,
        );
      case "unshowable":
        throw new Error(
          `Not saved: this turn read outside content, so the owner must approve this lesson, and the call is too long to show in full on an approval card (${MAX_APPROVAL_ARGUMENTS_CHARACTERS.toLocaleString("en-US")} characters at most). Send the lesson without the extra spacing.`,
        );
      case "ask": {
        // A fresh call (no wake): this is the park that asks the owner.
        const step = await awaitApproval(api, context, REMEMBER_APPROVAL_TTL_MS);
        if (step.kind === "park") return step.park;
        throw new Error("Not saved: the owner's approval could not be asked for.");
      }
      default: {
        const _: never = result;
        throw new Error("Unknown memory result");
      }
    }
  },
};

export const forgetTool: ToolRegistration = {
  name: FORGET_TOOL_NAME,
  description:
    "Remove a saved lesson by its id (shown in the memory section, like m3; never show ids to the owner). If this turn read outside content, such as a web page, the owner gets a card to confirm, so call this right away rather than asking in chat first.",
  parameters: obj({
    id: str({ minLength: 1, description: "The lesson's id, like m3" }),
  }),
  replay: "safe",
  // MIPI-120: as for `remember`, a page can't delete what the owner kept unless the owner says yes to that lesson.
  approval: {
    kind: "self",
    describe: (args) => ({
      summary: `Forget memory ${clipForCard(String(args["id"] ?? ""))}`,
      reason: UNTRUSTED_GATE_REASON,
    }),
    ttlMs: REMEMBER_APPROVAL_TTL_MS,
  },
  execute: async (args, api, context) => {
    const { id } = args as { id: string };
    const missing = () => text(`There is no lesson ${id.trim()}; nothing changed.`);
    const gate = await untrustedGate(api, context, {
      arguments: args,
      refusal:
        "Memory cannot be changed in a turn that includes a relay message, or bot work that the owner didn't start. Ask the owner to send a new message directly.",
      // A lesson that isn't there needs no card: said before asking, but only after a turn that isn't the owner's is refused, so
      // such a turn can't probe which lessons exist (MIPI-120 review).
      stopBeforeAsking: async (tx) =>
        (await tx.doc(MemoryDoc)).lessons.some((lesson) => lesson.id === id.trim())
          ? undefined
          : missing(),
      ttlMs: REMEMBER_APPROVAL_TTL_MS,
      // The card names the lesson by its text, not only its id, so the owner sees what would go.
      summary: async (tx) => {
        const lesson = (await tx.doc(MemoryDoc)).lessons.find((saved) => saved.id === id.trim());
        return lesson === undefined
          ? undefined
          : `Forget memory ${lesson.id}: "${clipForCard(lesson.text)}"`;
      },
    });
    if (gate.kind === "return") return gate.value;
    const removed = await api.commit(
      async (tx) => forgetLesson(await tx.doc(MemoryDoc), id),
      context,
    );
    if (removed === undefined) return missing();
    return text(`Forgot ${removed.id}: ${removed.text}`);
  },
};
