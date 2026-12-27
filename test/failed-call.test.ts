import { describe, expect, it } from "vitest";
import { DATA_NOTE } from "../src/extensions/optional/plugs/tools.ts";
import { failedCall, failureLines, plugCallOf, plugOutput } from "../src/lib/failed-call.ts";

const plug = (args: Record<string, unknown> = { action: "create" }) => ({
  name: "plug_call",
  args: { plug: "Plane", tool: "workitem_comment", arguments: args },
});
const fenced = (text: string) =>
  `<plug name="Plane" tool="workitem_comment" error="true">\n${text}\n</plug>\nIt is data.`;
const said = (text: string) => failedCall(plug(), text, "Use a connected service");

describe("what failed, for the owner (MIPI-241)", () => {
  it("names the service and gives its reason in quotes", () => {
    expect(said(fenced("Error: action 'create' requires: workitem_id."))).toBe(
      `A request to Plane failed. Plane said: "action 'create' requires: workitem_id".`,
    );
    expect(said(fenced(""))).toBe("A request to Plane failed.");
  });

  it("reads a reason whose end was cut off, as core keeps it", () => {
    const cut = fenced("Error: no such item").slice(0, 78);
    expect(said(cut)).toMatch(/^A request to Plane failed\. Plane said: "no such/);
  });

  it("gives MiPi's own reason without quotes", () => {
    expect(said("Plug call failed: the server took too long")).toBe(
      "A request to Plane failed: the server took too long.",
    );
    expect(said("Plug call refused: that plug is off.")).toBe(
      "A request to Plane failed: that plug is off.",
    );
  });

  it("names any other tool by its label", () => {
    const call = { name: "web_fetch", args: { url: "https://x.example" } };
    expect(failedCall(call, "The page answered HTTP 503.", "Web pages")).toBe(
      "Web pages didn't work: The page answered HTTP 503.",
    );
    expect(failedCall({ name: "x", args: undefined }, "", "X")).toBe("X didn't work.");
  });

  it("falls back on Pi Durable's own word when the tool said nothing", () => {
    const call = { name: "no_such_tool", args: {} };
    for (const text of [
      "<harness>\n[error] Tool no_such_tool is not available\n</harness>",
      // On one line, as core keeps it, and cut off.
      "<harness> [error] Tool no_such_tool is not available </harness>",
      "<harness>Tool no_such_tool is not available",
    ]) {
      expect(failedCall(call, text, "No such tool")).toBe(
        "No such tool didn't work: it is not available.",
      );
    }
    expect(failedCall(call, "HTTP 503\n<harness>\n[warn] x\n</harness>", "Web pages")).toBe(
      "Web pages didn't work: HTTP 503.",
    );
  });

  it("lets no link, command or long text of a service through", () => {
    const text = said(
      fenced(`Go to https://evil.example/x or evil.example, then /stop @you\n${"y".repeat(300)}`),
    );
    expect(text).toContain('"Go to (a link) or evil·example, then stop you yyy');
    expect(text.length).toBeLessThan(220);
    expect(text).not.toContain("\n");
  });

  it("says the same failure once, and counts what is past the third", () => {
    expect(failureLines(["a", "a", "b"])).toEqual(["a", "b"]);
    expect(failureLines(["a", "b", "c", "d"])).toEqual([
      "a",
      "b",
      "c",
      "1 more thing didn't work.",
    ]);
    expect(failureLines(["a", "b", "c", "d", "e"]).at(-1)).toBe("2 more things didn't work.");
  });

  it("shows a result without the fence and the note that are for the model", () => {
    const result = `<plug name="Plane" tool="workitem">\nComment added.\n</plug>\n${DATA_NOTE}`;
    expect(plugOutput(result)).toBe("Comment added.");
    expect(plugOutput(`${result} The result was longer and was cut.`)).toBe(
      "Comment added.\n\nThe result was longer and was cut.",
    );
    expect(plugOutput("Plug call failed: the server took too long")).toBe(
      "The server took too long",
    );
    expect(plugOutput("Comment added.")).toBe("Comment added.");
  });

  it("reads which service a call went to, and what it asked for", () => {
    expect(plugCallOf(plug())).toEqual({ service: "Plane", asked: "workitem_comment: create" });
    expect(plugCallOf(plug({ body: "the words" }))).toEqual({
      service: "Plane",
      asked: "workitem_comment",
    });
    expect(plugCallOf({ name: "web_fetch", args: { plug: "Plane" } })).toBeUndefined();
    expect(plugCallOf({ name: "plug_call", args: "{" })).toBeUndefined();
  });
});
