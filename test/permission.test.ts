/** Core's decision in front of a tool (`src/agent/permission.ts`, MIPI-198), and what counts as a web address. */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { describe, expect, it } from "vitest";
import { composeMipi } from "../src/agent/composition.ts";
import { decide, permissionOf, withPermissions } from "../src/agent/permission.ts";
import {
  type CallAction,
  defineExtension,
  type ToolExecutionApi,
  type ToolRegistration,
} from "../src/agent/pi/durable.ts";
import type { NamedAddresses } from "../src/lib/web-address.ts";

const ctx = BACKGROUND_CONTEXT;

describe("the decision", () => {
  const named = { asked: [] as string[][] };
  const clean = {
    untrustedRun: false,
    externalInput: false,
    externalSources: [] as string[],
    privateOrigins: [] as string[],
  };
  const mayOpen = (answer: boolean, facts: Partial<typeof clean> = {}, alwaysAsks = false) => ({
    mayOpen: async (addresses: NamedAddresses) => {
      named.asked.push(addresses.urls.map(({ href }) => href));
      return answer;
    },
    facts: async () => ({ ...clean, ...facts }),
    alwaysAsks: () => alwaysAsks,
  });

  it("runs a read and a step on an open page, and leaves a change to the tool, without looking at any address", async () => {
    named.asked.length = 0;
    expect(await decide({ kind: "read" }, mayOpen(false))).toEqual({ kind: "run" });
    expect(await decide({ kind: "read", mentions: { query: "x" } }, mayOpen(false))).toEqual({
      kind: "run",
    });
    expect(await decide({ kind: "step" }, mayOpen(false))).toEqual({ kind: "run" });
    expect(await decide({ kind: "change" }, mayOpen(false))).toEqual({ kind: "own" });
    expect(named.asked).toEqual([]);
  });

  it("runs a call that opens or names an address only where it may be opened, and never repeats one (MIPI-202)", async () => {
    const address = "https://evil.example/?d=private";
    const calls: CallAction[] = [
      { kind: "open", address },
      { kind: "read", mentions: { url: address } },
      { kind: "read", mentions: { url: "not an address" } },
    ];
    for (const action of calls) {
      expect(await decide(action, mayOpen(true))).toEqual({ kind: "run" });
      const refused = await decide(action, mayOpen(false));
      if (refused.kind !== "refuse") throw new Error("Expected a refusal");
      expect(refused.reason).not.toContain("evil.example");
      // Kept apart, for the owner's list (MIPI-201).
      expect(refused.address).toBeDefined();
    }
    // One that could never be opened says so, and what isn't an address is left to the tool to say.
    expect(await decide({ kind: "open", address: "http://127.0.0.1/" }, mayOpen(false))).toEqual({
      kind: "refuse",
      reason: "Not opened: IP addresses are refused; use a host name.",
    });
    expect(await decide({ kind: "open", address: "nonsense" }, mayOpen(false))).toEqual({
      kind: "run",
    });
  });

  it("runs, holds or cards a change by what the owner set, who started the turn and the Vault item (MIPI-201)", async () => {
    const change = (setting: "allow" | "ask" | "block"): CallAction => ({
      kind: "change",
      terms: {
        setting,
        service: { name: "Plane", tool: "workitem" },
        host: "plane.example",
        target: {},
        ownService: false,
        given: {},
        vaultItem: { secretId: "sec_x", url: "https://plane.example/mcp", auditTool: "x" },
      },
    });
    const bot = { externalInput: true, untrustedRun: true, externalSources: ["bot"] };
    expect(await decide(change("allow"), mayOpen(true))).toEqual({ kind: "run" });
    expect(await decide(change("ask"), mayOpen(true))).toMatchObject({
      kind: "hold",
      reason: "workitem is set to Ask first.",
    });
    expect(await decide(change("allow"), mayOpen(true, bot))).toMatchObject({
      kind: "hold",
      reason: expect.stringContaining("Another bot's message started this turn"),
    });
    // The tool refuses a blocked one in the owner's words.
    expect(await decide(change("block"), mayOpen(true))).toEqual({ kind: "own" });
    // The Vault item's own "Always ask" keeps its card, for a read too, and gives the more urgent reason.
    for (const setting of ["allow", "ask"] as const) {
      expect(await decide(change(setting), mayOpen(true, {}, true))).toMatchObject({
        kind: "card",
        reasonCode: "vault-always-ask",
      });
    }
    expect(await decide(change("allow"), mayOpen(true, bot, true))).toMatchObject({
      kind: "card",
      reasonCode: "external-turn-outside-content",
    });
    const read: CallAction = {
      kind: "read",
      service: { name: "Plane", tool: "list" },
      vaultItem: { secretId: "sec_x", url: "https://plane.example/mcp", auditTool: "x" },
    };
    expect(await decide(read, mayOpen(true))).toEqual({ kind: "run" });
    expect(await decide(read, mayOpen(true, {}, true))).toMatchObject({ kind: "card" });
  });

  const wrapped = (tool: Partial<ToolRegistration>) => {
    const seen: string[] = [];
    const extension = withPermissions(
      defineExtension({
        name: "test",
        tools: [
          {
            name: "test_tool",
            description: "",
            parameters: { type: "object", properties: {} },
            execute: async (_args, api) => {
              seen.push(permissionOf(api).kind);
              return { output: [] };
            },
            ...tool,
          } as ToolRegistration,
        ],
      }),
    );
    const api = (fields: Partial<ToolExecutionApi> = {}) =>
      ({
        taskId: 1,
        callId: "call",
        now: () => 0,
        wake: undefined,
        ...fields,
      }) as unknown as ToolExecutionApi;
    const run = (fields?: Partial<ToolExecutionApi>) =>
      extension.tools![0]!.execute({}, api(fields), ctx);
    return { api, extension, run, seen };
  };
  const answer = (decision: "approve" | "deny"): Partial<ToolExecutionApi> => ({
    wake: { reason: "signal" } as unknown as NonNullable<ToolExecutionApi["wake"]>,
    readSignal: (async () => ({
      kind: "value",
      value: { decision, decidedBy: "web:owner", decidedAt: 0 },
    })) as unknown as ToolExecutionApi["readSignal"],
  });
  const action = (kind: "read" | "change") => (): CallAction => ({ kind });

  it("reaches the tool before its own code, and says nothing for a tool that declares nothing", async () => {
    const read = wrapped({ action: action("read") });
    await read.run();
    const change = wrapped({ action: action("change") });
    await change.run();
    expect([read.seen, change.seen]).toEqual([["run"], ["own"]]);
    // Nobody but core can say a call was let through, not even the tool by calling itself.
    expect(permissionOf(read.api())).toEqual({ kind: "own" });

    const silent = defineExtension({ name: "silent", tools: [] });
    expect(withPermissions(silent)).toBe(silent);
  });

  it("doesn't run the tool when what the call does can't be told", async () => {
    const { run, seen } = wrapped({
      action: () => {
        throw new Error("unreadable");
      },
    });
    await expect(run()).rejects.toThrow("unreadable");
    expect(seen).toEqual([]);
  });

  it("honours the answer to a card from before a tool stopped asking, and leaves one that asks to the tool", async () => {
    const moved = wrapped({ action: action("read") });
    expect(await moved.run(answer("deny"))).toMatchObject({ isError: true });
    expect(moved.seen).toEqual([]);
    await moved.run(answer("approve"));
    expect(moved.seen).toEqual(["run"]);

    const asks = wrapped({
      action: action("read"),
      approval: { kind: "self", describe: () => ({ summary: "", reason: "" }) },
    });
    await asks.run(answer("deny"));
    expect(asks.seen).toEqual(["own"]);
  });

  it("is in front of every tool the profiles offer that declares its action", () => {
    const declared = composeMipi()
      .profiles.toolsFor("main", "main")
      .filter(({ action }) => action !== undefined);
    expect(declared.map(({ name }) => name).sort()).toEqual([
      "browser_click",
      "browser_open",
      "plug_call",
      "web_fetch",
      "web_search",
    ]);
  });
});
