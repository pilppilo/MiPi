/**
 * The bench's fixtures (MIPI-263): what the owner asks a purpose bot, what the mocked model answers, and which tools it
 * calls on the way. Everything follows from the seed and the turn's number, so both arms get the same words. What a
 * turn must look like (`expectedTurn`) comes from the same script, never from what an arm did.
 */
import { type ExpectedPlugWire, type PlugServerOptions, READ_TOOL } from "./plug-server.ts";

export type ToolStep = { readonly name: string; readonly arguments: Record<string, unknown> };

export type BenchCase = {
  readonly id: string;
  readonly description: string;
  /** The tool calls the mocked model makes before it answers, one model request each. */
  readonly steps: readonly ToolStep[];
  /** A plug the bot has (MIPI-270): its server, and what a turn may send it. */
  readonly plug?: {
    readonly server: PlugServerOptions;
    /** The server forgets its session before every turn, so each one shakes hands again. */
    readonly forgets?: boolean;
    readonly wire: ExpectedPlugWire;
  };
};

export const SEED = 1;
export const BOT = {
  name: "Garden",
  purpose: "Look after the garden.",
  profile: "default",
} as const;

/** The plug's name in MiPi. */
export const PLUG = "Shed";
const PLUG_HOST = "shed.bench.example";
/** Made up, and only this process ever sees it. */
const PLUG_KEY = "bench-key-0123456789abcdefghij";
const CALL: ToolStep = {
  name: "plug_call",
  arguments: { plug: PLUG, tool: READ_TOOL, arguments: { plant: "beans" } },
};
const WARM_CALL: ExpectedPlugWire = { calls: [200], handshake: false };

export const CASES = {
  "garden-plain": {
    id: "garden-plain",
    description: "The owner asks, the bot answers. One model request, no tool.",
    steps: [],
  },
  "garden-tool": {
    id: "garden-tool",
    description:
      "The bot lists its cobots once, then answers. Two model requests, one read-only tool.",
    steps: [{ name: "list_cobots", arguments: {} }],
  },
  "plug-warm": {
    id: "plug-warm",
    description: "The bot reads from a public plug on a kept session, then answers.",
    steps: [CALL],
    plug: { server: { host: PLUG_HOST }, wire: WARM_CALL },
  },
  "plug-key": {
    id: "plug-key",
    description: "As plug-warm, signed in with a key the Vault adds.",
    steps: [CALL],
    plug: { server: { host: PLUG_HOST, auth: { kind: "key", key: PLUG_KEY } }, wire: WARM_CALL },
  },
  "plug-stale": {
    id: "plug-stale",
    description: "As plug-warm, but the server forgot the session: a 404, a handshake, the call.",
    steps: [CALL],
    plug: {
      server: { host: PLUG_HOST },
      forgets: true,
      wire: { calls: [404, 200], handshake: true },
    },
  },
  "plug-large": {
    id: "plug-large",
    description: "As plug-warm, with about 1 MB of structured data beside the answer.",
    steps: [CALL],
    plug: { server: { host: PLUG_HOST, structuredBytes: 1_000_000 }, wire: WARM_CALL },
  },
} as const satisfies Record<string, BenchCase>;

export type CaseId = keyof typeof CASES;
export const isCaseId = (id: string): id is CaseId => Object.hasOwn(CASES, id);

const PLANTS = ["tomatoes", "beans", "roses", "peppers", "herbs", "squash", "lettuce", "berries"];
const DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

/** A small seeded generator (mulberry32), so a turn's words don't depend on the turns before it. */
function pick<T>(from: readonly T[], turn: number, salt: number): T {
  let state = (SEED * 0x9e3779b1 + turn * 0x85ebca6b + salt * 0xc2b2ae35) | 0;
  state = (state + 0x6d2b79f5) | 0;
  let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
  mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
  return from[((mixed ^ (mixed >>> 14)) >>> 0) % from.length]!;
}

/** Short on purpose: MiPi asks the model for a chat's title when its first message is long, beside the first turn. */
export const questionOf = (turn: number): string =>
  `${turn}: water the ${pick(PLANTS, turn, 1)} when?`;

export const answerOf = (turn: number): string =>
  `Bench answer ${turn}: the ${pick(PLANTS, turn, 1)} need water on ${pick(DAYS, turn, 2)}.`;

export type ExpectedTurn = {
  readonly question: string;
  readonly answer: string;
  readonly modelRequests: number;
  readonly toolCalls: readonly ToolStep[];
};

export const expectedTurn = (benchCase: BenchCase, turn: number): ExpectedTurn => ({
  question: questionOf(turn),
  answer: answerOf(turn),
  modelRequests: benchCase.steps.length + 1,
  toolCalls: benchCase.steps,
});

/** A mistake put into one arm's mock, so `verify` can show that the bench notices it. */
export type Fault =
  | { readonly kind: "none" }
  /** Every model request waits this much longer. */
  | { readonly kind: "delay"; readonly ms: number }
  /** One more tool round, so one more model request, in every turn. */
  | { readonly kind: "extra-request" }
  | { readonly kind: "missing-answer" }
  /** The answer to the turn before: right text, wrong turn, and the chat's history holds it. */
  | { readonly kind: "stale-answer" }
  /** The right answer with one more sentence. */
  | { readonly kind: "longer-answer" }
  /** Odd turns call the case's tools twice and even turns not at all: the totals stay the same. */
  | { readonly kind: "moved-calls" };

/** What the mocked model does in a turn of an arm with `fault`. */
export function scriptOf(
  benchCase: BenchCase,
  turn: number,
  fault: Fault,
): { readonly steps: readonly ToolStep[]; readonly answer: string; readonly delayMs: number } {
  const usual = { steps: benchCase.steps, answer: answerOf(turn), delayMs: 0 };
  switch (fault.kind) {
    case "none":
      return usual;
    case "delay":
      return { ...usual, delayMs: fault.ms };
    case "extra-request":
      return { ...usual, steps: [...benchCase.steps, ...CASES["garden-tool"].steps] };
    case "missing-answer":
      return { ...usual, answer: "" };
    case "stale-answer":
      return { ...usual, answer: answerOf(turn - 1) };
    case "longer-answer":
      return { ...usual, answer: `${answerOf(turn)} Check the soil first.` };
    case "moved-calls":
      return { ...usual, steps: turn % 2 === 1 ? [...benchCase.steps, ...benchCase.steps] : [] };
    default: {
      const _: never = fault;
      return usual;
    }
  }
}
