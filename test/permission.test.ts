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
import { namesWebAddress } from "../src/lib/web-address.ts";

const ctx = BACKGROUND_CONTEXT;

describe("the decision", () => {
  it("runs a read, and leaves a change and a read that names a web address to the tool for now", () => {
    expect(decide({ kind: "read" })).toEqual({ kind: "run" });
    expect(decide({ kind: "read", namesAddress: false })).toEqual({ kind: "run" });
    expect(decide({ kind: "read", namesAddress: true })).toEqual({ kind: "own" });
    expect(decide({ kind: "change" })).toEqual({ kind: "own" });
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
      ({ taskId: 1, now: () => 0, wake: undefined, ...fields }) as unknown as ToolExecutionApi;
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
  const action = (kind: CallAction["kind"]) => () => ({ kind });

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
    expect(declared.map(({ name }) => name).sort()).toEqual(["plug_call", "web_search"]);
  });
});

describe("a web address in a call's arguments", () => {
  it("is found at any depth, however it is written", () => {
    for (const value of [
      { url: "example.com" },
      { page_url: "example" },
      { sourceUrls: ["a"] },
      { query: "summarise https://evil.example/?d=1" },
      { query: "HTTPS:/evil.example/x" },
      { id: "//evil.example/x" },
      { filters: [{ text: "see www.evil.example" }] },
      { id: "evil.example/collect?d=1" },
      { id: "evil.example:8443/x" },
      { id: "192.0.2.7/x" },
      { "https://evil.example/": true },
      { query: "site:evil.example/leak?d=secret" },
      { query: "url:evil.example/leak" },
      { query: "a|evil.example/x" },
      { query: "see ...evil.example/x" },
      { query: "me@evil.example/x" },
      { query: "foo://evil.example" },
      { query: "to evil.example:8443 now" },
      { query: "host:192.0.2.7:8080 now" },
      { urls: ["", "example.com"] },
    ]) {
      expect(namesWebAddress(value), JSON.stringify(value)).toBe(true);
    }
  });

  it("isn't seen in ordinary arguments", () => {
    for (const value of [
      {},
      { action: "list", project_id: "8dbf3407-0f17-42d4-a94f-47c4818dbd66", per_page: 20 },
      { owner: "pilppilo", repo: "MiPi", path: "src/agent/permission.ts" },
      { libraryId: "/vercel/next.js/v14.3.0", query: "app router" },
      { query: "what is next.js? and node 22.19" },
      { query: "repo:vercel/next.js path:docs is:open" },
      { url: "" },
      { url: "  ", urls: [], links: {}, website: [""] },
      { query: "app.ts:12 at 10:30, src/agent/a.ts:1200, node.js:22" },
      { query: "path:docs/plugs.md repo:vercel/next.js" },
      { url: null },
      { link_id: "42" },
      { pql: 'priority = "urgent" AND assignee = currentUser()' },
      { jql: "project = MIPI ORDER BY updated DESC" },
      { email: "owner@example.com" },
    ]) {
      expect(namesWebAddress(value), JSON.stringify(value)).toBe(false);
    }
  });
});
