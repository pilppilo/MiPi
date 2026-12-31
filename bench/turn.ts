/**
 * Reads one turn off the chat's view, the way the web app shows it: the entries stored after the question, and whether
 * the run is over. The answer is the text of the turn's last assistant message and nothing else, so the expected words
 * in an earlier turn, a tool's result or a longer answer never pass for it.
 */
import type { ConversationView, EntryRecord } from "../src/agent/pi/shared.ts";
import { answerOf, type ExpectedTurn, questionOf, type ToolStep } from "./cases.ts";

/** What a turn did, as the chat stored it. */
export type StoredTurn = {
  /** How many messages of the owner's it holds. */
  readonly questions: readonly string[];
  /** Every text the model wrote, in order: one, the answer. */
  readonly texts: readonly string[];
  /** The last assistant message's text; undefined while there is none. */
  readonly answer: string | undefined;
  readonly stopReason: string | undefined;
  /** Every tool call the model made, in order. */
  readonly toolCalls: readonly ToolStep[];
  /** The tools that answered, in order. */
  readonly toolResults: readonly string[];
  /** What the tools answered, as the model reads it, in order. */
  readonly toolTexts: readonly string[];
  /** Tools whose result is an error: refused, held or failed. */
  readonly toolErrors: readonly string[];
};

/** One request the model provider got during a turn. */
export type ModelRequest = {
  readonly model: string;
  /** What is wrong with the messages it holds, as `contextProblem` says. */
  readonly problem: string | null;
  readonly toolsOffered: readonly string[];
  /** Of the tools with their descriptions and schemas. A difference between the arms is noted, not refused. */
  readonly toolsHash: string;
  readonly bytes: number;
};

export type ChatMessage = {
  readonly role: string;
  readonly content?: unknown;
  readonly tool_calls?: readonly unknown[];
};

/** The words of a message without its stamp ("[speaker · time]"), which stands on a line of its own above them. */
const unstamped = (text: string): string => text.split("\n").at(-1)!;

/**
 * Whether a model request holds the whole chat: a system prompt, every question so far, and every answer before this
 * turn's. An agent that forgot the chat would be faster, and wrong. The bench's chats are far too short to be compacted.
 */
export function contextProblem(messages: readonly ChatMessage[], turn: number): string | null {
  if (!messages.some(({ role }) => role === "system" || role === "developer"))
    return "a model request had no system prompt";
  const said = (role: string) =>
    messages.flatMap((message) => {
      const text = message.role === role ? textOf(message.content) : "";
      return text === "" ? [] : [unstamped(text)];
    });
  const upTo = (count: number) => Array.from({ length: count }, (_, i) => i + 1);
  if (!same(said("user"), upTo(turn).map(questionOf)))
    return "a model request didn't hold exactly the questions so far";
  if (!same(said("assistant"), upTo(turn - 1).map(answerOf)))
    return "a model request didn't hold exactly the answers so far";
  return null;
}

export const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content
          .filter((part: { type?: unknown }) => part.type === "text")
          .map((part: { text?: unknown }) => String(part.text))
          .join("")
      : "";

export function storedTurn(entries: readonly EntryRecord[]): StoredTurn {
  const messages = entries.flatMap(({ model }) => model ?? []);
  const last = messages.findLast((message) => message.role === "assistant");
  const assistant = messages.filter((message) => message.role === "assistant");
  return {
    texts: assistant.map(({ content }) => textOf(content)).filter((text) => text !== ""),
    questions: messages.flatMap((message) =>
      message.role === "user" ? [textOf(message.content)] : [],
    ),
    answer: last === undefined ? undefined : textOf(last.content),
    stopReason: last?.stopReason,
    toolCalls: assistant.flatMap(({ content }) =>
      content.flatMap((part) =>
        part.type === "toolCall" ? [{ name: part.name, arguments: part.arguments }] : [],
      ),
    ),
    toolResults: messages.flatMap((message) =>
      message.role === "toolResult" ? [message.toolName] : [],
    ),
    toolTexts: messages.flatMap((message) =>
      message.role === "toolResult" ? [textOf(message.content)] : [],
    ),
    toolErrors: messages.flatMap((message) =>
      message.role === "toolResult" && message.isError ? [message.toolName] : [],
    ),
  };
}

/** Collects a turn's entries across views: the view is a window, so a long turn's first entries leave it. */
export class TurnEntries {
  readonly #after: number;
  readonly #entries = new Map<number, EntryRecord>();
  #running = false;

  /** `after`: the newest entry stored before the question. */
  constructor(after: number) {
    this.#after = after;
  }

  add(view: ConversationView): void {
    for (const entry of view.entries)
      if (entry.id > this.#after) this.#entries.set(entry.id, entry);
    this.#running = view.docs["pi.live"]?.run !== undefined;
  }

  read(): StoredTurn {
    return storedTurn([...this.#entries.values()].toSorted((a, b) => a.id - b.id));
  }

  /** The run is over: nothing is running, and the last assistant message didn't stop to call a tool. */
  get finished(): boolean {
    if (this.#running) return false;
    const { stopReason } = this.read();
    return stopReason !== undefined && stopReason !== "toolUse";
  }
}

/** Whether the view shows text of an answer that is still being written. */
export const showsLiveText = (view: ConversationView): boolean => {
  const live = view.docs["pi.live"] as
    | { readonly generation?: { readonly message?: { readonly content?: unknown } } }
    | undefined;
  return textOf(live?.generation?.message?.content) !== "";
};

export type ObservedTurn = {
  readonly stored: StoredTurn;
  readonly requests: readonly ModelRequest[];
  /** Approval cards on screen when it ended. */
  readonly approvals: number;
  /** Requests to any other address, which the mock refuses. */
  readonly refused: readonly string[];
};

const same = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((value, i) => value === b[i]);
const list = (names: readonly string[]): string => (names.length === 0 ? "none" : names.join(", "));

/** Everything about a turn that isn't what its case says. Empty: the turn may be timed. */
export function turnProblems(turn: ObservedTurn, expected: ExpectedTurn): string[] {
  const { stored, requests } = turn;
  const problems: string[] = [];
  // The stored question carries its stamp ("[speaker · time]") on a line of its own above the words.
  if (stored.questions.length !== 1 || unstamped(stored.questions[0]!) !== expected.question)
    problems.push(
      `the chat holds ${stored.questions.length} questions for this turn, or another one`,
    );
  if (stored.answer === undefined || stored.answer === "") problems.push("no answer");
  else if (stored.answer !== expected.answer)
    problems.push(`wrong answer: "${stored.answer.slice(0, 120)}"`);
  else if (stored.texts.length !== 1)
    problems.push(`${stored.texts.length} messages with text, expected only the answer`);
  if (stored.stopReason !== "stop") problems.push(`the answer ended with ${stored.stopReason}`);
  if (requests.length !== expected.modelRequests)
    problems.push(`${requests.length} model requests, expected ${expected.modelRequests}`);
  const context = requests.find(({ problem }) => problem !== null);
  if (context !== undefined) problems.push(context.problem!);
  const names = expected.toolCalls.map(({ name }) => name);
  const calls = (steps: readonly ToolStep[]) =>
    steps.map((step) => `${step.name}(${JSON.stringify(step.arguments)})`);
  if (!same(calls(stored.toolCalls), calls(expected.toolCalls)))
    problems.push(
      `tools called: ${list(calls(stored.toolCalls))}; expected ${list(calls(expected.toolCalls))}`,
    );
  if (!same(stored.toolResults, names))
    problems.push(`tools that answered: ${list(stored.toolResults)}; expected ${list(names)}`);
  if (stored.toolErrors.length > 0)
    problems.push(`tools refused or failed: ${list(stored.toolErrors)}`);
  if (turn.approvals > 0) problems.push(`${turn.approvals} approval cards appeared`);
  if (turn.refused.length > 0) problems.push(`unexpected request to ${turn.refused[0]}`);
  return problems;
}

/**
 * Where the tools offered differ from the first request's, over every request of both arms. A tool more, fewer, renamed
 * or moved changes what the model reads and may do, so the arms didn't do the same work.
 */
export function offeredProblems(
  requests: readonly { readonly where: string; readonly toolsOffered: readonly string[] }[],
): string[] {
  const [first, ...rest] = requests;
  if (first === undefined) return [];
  const usual = new Set(first.toolsOffered);
  const reported = new Set<string>();
  return rest.flatMap(({ where, toolsOffered }) => {
    if (same(first.toolsOffered, toolsOffered)) return [];
    const now = new Set(toolsOffered);
    const added = toolsOffered.filter((name) => !usual.has(name));
    const removed = first.toolsOffered.filter((name) => !now.has(name));
    const what =
      added.length + removed.length === 0
        ? "same tools in another order or repeated"
        : `added ${list(added)}, removed ${list(removed)}`;
    if (reported.has(what)) return [];
    reported.add(what);
    return [`tools offered in ${where} differ from ${first.where}: ${what}`];
  });
}

/** Every request of both arms must go to one model: another one is other work, whatever it answers here. */
export function modelProblems(requests: readonly { readonly model: string }[]): string[] {
  const models = [...new Set(requests.map(({ model }) => model))].sort();
  return models.length > 1 ? [`the arms asked different models: ${models.join(", ")}`] : [];
}
