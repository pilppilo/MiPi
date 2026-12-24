/** A tool's side request (`askAside`, MIPI-202): what it asks for, and what a failure says. */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Context } from "../src/agent/pi/context.ts";
import type { ToolExecutionApi } from "../src/agent/pi/durable.ts";
import { askAside, THINKING_ROOM_TOKENS } from "../src/agent/side-calls.ts";

type Options = { readonly maxTokens: number; readonly reasoning?: string };

function toolApi(
  completeSimple: (model: unknown, request: unknown, options: Options) => Promise<unknown>,
  model: Record<string, unknown> = {},
) {
  const commit = vi.fn(async () => "session");
  const api = {
    conversationId: 1,
    now: () => 0,
    registry: { extension: () => undefined },
    agent: async () => ({ model: { provider: "p", modelId: "m" } }),
    commit,
    models: {
      getModel: () => ({ provider: "p", id: "m", reasoning: false, maxTokens: 100_000, ...model }),
      completeSimple,
    },
  } as unknown as ToolExecutionApi;
  return { api, commit };
}
const ask = (api: ToolExecutionApi, context: Context = BACKGROUND_CONTEXT) =>
  askAside(api, context, { text: "Q", maxTokens: 1000 });
const reply = (text: string, stopReason = "stop", errorMessage?: string) => ({
  content: [{ type: "text", text }],
  stopReason,
  errorMessage,
  usage: {},
});

afterEach(() => vi.restoreAllMocks());

describe("a tool's side request", () => {
  it("thinks as little as the model allows, with room for it where it can't be off", async () => {
    const seen: Options[] = [];
    const record = async (_model: unknown, _request: unknown, options: Options) => {
      seen.push(options);
      return reply("A");
    };
    const low = { off: null, minimal: null, low: "low", medium: null, high: "high" };
    await ask(toolApi(record).api);
    await ask(toolApi(record, { reasoning: true }).api);
    await ask(toolApi(record, { reasoning: true, thinkingLevelMap: low }).api);
    await ask(toolApi(record, { reasoning: true, thinkingLevelMap: low, maxTokens: 2000 }).api);
    expect(seen.map(({ maxTokens, reasoning }) => [maxTokens, reasoning])).toEqual([
      [1000, undefined],
      [1000, undefined],
      [1000 + THINKING_ROOM_TOKENS, "low"],
      [2000, "low"],
    ]);
  });

  it("says that a request failed, returned or thrown, never in the provider's words", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const fail of [
      async () => reply("", "error", "key sk-1 refused at internal.example"),
      async () => {
        throw new Error("key sk-1 refused at internal.example");
      },
    ]) {
      await expect(ask(toolApi(fail).api)).rejects.toThrow(/^the model request failed$/);
    }
    expect(logged).toHaveBeenCalledTimes(2);
  });

  it("says when time ran out, returned or thrown", async () => {
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort(new Error("timeout")));
    for (const late of [
      async () => reply("", "aborted"),
      async () => {
        throw new Error("The operation was aborted");
      },
    ]) {
      await expect(ask(toolApi(late).api)).rejects.toThrow("no answer within 90 seconds");
    }
  });

  it("ends quietly when the owner stops it, and stores nothing after", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const thrown of [false, true]) {
      const stop = new AbortController();
      const { api, commit } = toolApi(async () => {
        stop.abort();
        if (thrown) throw new Error("aborted");
        return reply("", "aborted");
      });
      const context = { ...BACKGROUND_CONTEXT, abortSignal: stop.signal } as Context;
      await expect(ask(api, context)).rejects.toThrow("it was stopped");
      // Only the read of the provider identity, from before the request.
      expect(commit).toHaveBeenCalledTimes(1);
    }
    expect(logged).not.toHaveBeenCalled();
  });
});
