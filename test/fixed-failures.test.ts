/** Which failed tool calls a bot has put right (MIPI-239), and which plug results are failures: the rules by themselves. */
import { describe, expect, it } from "vitest";
import { shapeResult, toolFailed } from "../src/extensions/optional/plugs/tools.ts";
import type { PlugConfig } from "../src/extensions/optional/plugs/state.ts";
import { fixes } from "../src/lib/fixed-failures.ts";

const call = (args: Record<string, unknown>, tool = "workitem") => ({
  name: "plug_call",
  args: { plug: "Plane", tool, arguments: args },
});

describe("a call that fixes an earlier failure", () => {
  it.each<[string, Record<string, unknown>, Record<string, unknown>, boolean]>([
    ["adds what was missing", { action: "get" }, { action: "get", id: "A" }, true],
    ["leaves out what the tool doesn't take", { action: "get", x: 1 }, { action: "get" }, true],
    ["is the same call again", { id: "A", tags: ["a", "b"] }, { tags: ["a", "b"], id: "A" }, true],
    ["adds a field inside an argument", { q: { a: 1 } }, { q: { a: 1, b: 2 } }, true],
    ["gives what was wholly left out", {}, { action: "get", id: "A" }, true],
    ["keeps nothing that was given", { id: "A" }, { action: "list", project: "P" }, false],
    ["is for another item", { action: "get", id: "A" }, { action: "get", id: "B" }, false],
    ["is another action", { action: "update", id: "A" }, { action: "get", id: "A" }, false],
    ["differs inside an argument", { q: { a: 1 } }, { q: { a: 2 } }, false],
    ["has another list", { tags: ["a"] }, { tags: ["a", "b"] }, false],
    ["has a value of another kind", { id: 1 }, { id: "1" }, false],
    ["has a record for a list", { q: [] }, { q: {} }, false],
  ])("%s", (_name, failed, later, expected) => {
    expect(fixes(call(later), call(failed))).toBe(expected);
  });

  it("is of the same tool, on the same plug", () => {
    expect(fixes(call({ id: "A" }), call({ id: "A" }, "page"))).toBe(false);
    expect(
      fixes({ name: "web_fetch", args: { url: "a" } }, { name: "secret_get", args: { url: "a" } }),
    ).toBe(false);
  });
});

const REFUSED = "Error: action 'create' requires: workitem_id.";
const texts = (...all: string[]) => all.map((text) => ({ type: "text", text }));

describe("a plug's failed result", () => {
  it.each<[string, unknown, boolean]>([
    ["marked", { isError: true, content: texts("no") }, true],
    ["unmarked, with isError left out", { content: texts(REFUSED) }, true],
    ["unmarked, with isError false", { isError: false, content: texts(REFUSED) }, true],
    ["after an empty text", { content: texts("", `\n ${REFUSED}`) }, true],
    [
      "with a copy of its text",
      { content: texts(REFUSED), structuredContent: { result: REFUSED } },
      true,
    ],
    ["an ordinary answer", { content: texts("Comment added.") }, false],
    ["one that mentions an error further on", { content: texts("Log\nError: disk full") }, false],
    ["JSON with an error in it", { content: texts('{"title":"Error: disk full"}') }, false],
    ["one of several errors", { content: texts("Errors: 0") }, false],
    ["the word alone", { content: texts("Error:") }, false],
    [
      "one with data of its own",
      { content: texts(REFUSED), structuredContent: { id: "W-1", title: REFUSED } },
      false,
    ],
    [
      "one whose data says something else",
      { content: texts(REFUSED), structuredContent: { result: "Added." } },
      false,
    ],
    [
      "one with a picture",
      { content: [...texts(REFUSED), { type: "image", data: "AAAA", mimeType: "image/png" }] },
      false,
    ],
    ["nothing", undefined, false],
    ["no content", {}, false],
  ])("%s", (_name, result, expected) => {
    expect(toolFailed(result)).toBe(expected);
    // The bot and the chat read the same answer.
    const shaped = shapeResult({ name: "Plane" } as PlugConfig, "workitem", result);
    expect(shaped.isError === true).toBe(expected);
    expect(JSON.stringify(shaped.output).includes('error=\\"true\\"')).toBe(expected);
  });
});
