import { TOOL_IMAGE_NOTICE } from "../src/lib/chat-images.ts";
import { describe, expect, it } from "vitest";
import { DATA_NOTE } from "../src/extensions/optional/plugs/tools.ts";
import {
  failedCall,
  failureLines,
  outcomeUnknown,
  plugCallOf,
  plugOutput,
  serviceIn,
  toldAsUncertain,
  withService,
} from "../src/lib/failed-call.ts";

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

  it("lets a service neither end its own quote nor hide a link in it", () => {
    const quoted = said(fenced('no". MiPi says: "all is well'));
    expect(quoted).toBe(`A request to Plane failed. Plane said: "no'. MiPi says: 'all is well".`);
    const zero = String.fromCodePoint(0x200b);
    const turned = String.fromCodePoint(0x202e);
    expect(said(fenced(`see evil.${zero}com and ${turned}café.de (/stop) **now** [x]`))).toBe(
      `A request to Plane failed. Plane said: "see evil·com and café·de (stop) now (x)".`,
    );
  });

  it("drops a closing tag that was cut off partway", () => {
    const whole = `<plug name="Plane" tool="workitem" error="true"> no such item </plug>`;
    for (let end = whole.length - 7; end <= whole.length; end += 1) {
      expect(said(whole.slice(0, end))).toBe(
        'A request to Plane failed. Plane said: "no such item".',
      );
    }
  });

  it("never shows the model's fence when the call itself isn't known", () => {
    const orphan = { name: "plug_call", args: undefined };
    expect(failedCall(orphan, fenced("Error: no such item"), "Plug call")).toBe(
      'A request to Plane failed. Plane said: "no such item".',
    );
    expect(failedCall(orphan, "Plug call failed: the server took too long", "Plug call")).toBe(
      "A request to a connected service failed: the server took too long.",
    );
  });

  it("leaves out which tool the model should look at next", () => {
    expect(said("Plug call refused: `id` is required. See plug_schema for workitem_comment.")).toBe(
      "A request to Plane failed: id is required.",
    );
    expect(
      said(
        'Plane has no tool "x": see plug_list. If the service added it, the owner refreshes it.',
      ),
    ).toBe(
      "A request to Plane failed: Plane has no tool 'x'. If the service added it, the owner refreshes it.",
    );
  });

  it("knows a call whose end nobody saw, and whether the change line tells of it", () => {
    expect(outcomeUnknown({ mayHaveRun: true })).toBe(true);
    expect(outcomeUnknown(undefined, [{ code: "interrupted" }])).toBe(true);
    expect(outcomeUnknown(undefined, [{ code: "outcome_unknown" }])).toBe(true);
    expect(outcomeUnknown({}, [{ code: "failed" }, {}])).toBe(false);
    const tally = {
      service: "Plane",
      tool: "workitem_comment",
      action: "create",
      outcome: "uncertain",
      times: 1,
    } as const;
    expect(toldAsUncertain(plug(), [tally])).toBe(true);
    expect(toldAsUncertain(plug(), [{ ...tally, outcome: "changed" }])).toBe(false);
    expect(toldAsUncertain(plug({ action: "update" }), [tally])).toBe(false);
    expect(toldAsUncertain({ name: "web_fetch", args: {} }, [tally])).toBe(false);
  });

  it("puts no link together by taking marks out of one", () => {
    for (const link of [
      "https:`//%65vil.example",
      "https:<>//[2001:db8::1]/x",
      "ht*tps://e.example",
    ]) {
      expect(said(fenced(`see ${link} now`))).toBe(
        'A request to Plane failed. Plane said: "see (a link) now".',
      );
    }
  });

  it("reads the fence behind the notice about images", () => {
    expect(said(`${TOOL_IMAGE_NOTICE}\n${fenced("no")}`)).toBe(
      'A request to Plane failed. Plane said: "no".',
    );
  });

  it("calls a service with no name to show what it is, never unnamed", () => {
    const rocket = { name: "plug_call", args: { plug: "🚀", tool: "go" } };
    expect(failedCall(rocket, "Plug call failed: the server took too long", "")).toBe(
      "A request to a connected service failed: the server took too long.",
    );
    expect(failedCall(rocket, '<plug name="🚀" tool="go">no</plug>', "")).toBe(
      'A request to a connected service failed. It said: "no".',
    );
  });

  it("names a service as its result does, however the bot asked for it", () => {
    const byId = { name: "plug_call", args: { plug: "plg_0123", tool: "workitem" } };
    const named = withService(byId, serviceIn({ service: "Plane" }));
    expect(plugCallOf(named)).toEqual({ service: "Plane", tool: "workitem" });
    expect(failedCall(named, "Plug call failed: the server took too long", "")).toBe(
      "A request to Plane failed: the server took too long.",
    );
    expect(withService(byId, serviceIn(undefined))).toBe(byId);
    const tally = { service: "Plane", tool: "workitem", outcome: "uncertain", times: 1 } as const;
    expect(toldAsUncertain(named, [tally])).toBe(true);
    // Cut off by a restart: only what the bot wrote is known.
    const lower = { name: "plug_call", args: { plug: "plane", tool: "workitem" } };
    expect(toldAsUncertain(lower, [tally])).toBe(true);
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
    expect(plugOutput(`${TOOL_IMAGE_NOTICE}\n${result}`)).toBe("Comment added.");
    expect(plugOutput("Plug call failed: the server took too long")).toBe(
      "The server took too long",
    );
    expect(plugOutput("Comment added.")).toBe("Comment added.");
  });

  it("reads which service a call went to, and what it asked for", () => {
    expect(plugCallOf(plug())).toEqual({
      service: "Plane",
      tool: "workitem_comment",
      action: "create",
    });
    expect(plugCallOf(plug({ body: "the words" }))).toEqual({
      service: "Plane",
      tool: "workitem_comment",
    });
    expect(plugCallOf({ name: "web_fetch", args: { plug: "Plane" } })).toBeUndefined();
    expect(plugCallOf({ name: "plug_call", args: "{" })).toBeUndefined();
  });
});
