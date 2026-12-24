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
import { namedAddresses, type NamedAddresses } from "../src/lib/web-address.ts";

const ctx = BACKGROUND_CONTEXT;

describe("the decision", () => {
  const named = { asked: [] as string[][] };
  const mayOpen = (answer: boolean) => async (addresses: NamedAddresses) => {
    named.asked.push(addresses.urls.map(({ href }) => href));
    return answer;
  };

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
      expect(refused.kind).toBe("refuse");
      expect(JSON.stringify(refused)).not.toContain("evil.example");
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

describe("a web address in a call's arguments", () => {
  const namesOne = (value: unknown): boolean => {
    const { urls, unclear } = namedAddresses(value);
    return unclear || urls.length > 0;
  };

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
      // Another way to write the host, and data in front of it.
      { id: "evil.example./secret" },
      { query: "read https&colon;&sol;&sol;evil&period;example&sol;secret now" },
      { query: "read evil.example.:443/secret now" },
      { query: "read evil.xn--p1ai/secret now" },
      { query: "read evil.example\\secret now" },
      { id: "secret.evil.example/" },
      { query: "read secret.evil.example# now" },
      { id: "secret.evil.example" },
      { domain: "secret.evil.sh" },
      { hosts: "github.com, secret.evil.example" },
      { id: "0x01020304/secret" },
      { id: "198.51.100/secret" },
      { query: "read 2130706433?s=1 now" },
      { query: "is 192.0.2.7, up" },
      { query: "read [2001:db8::dead:beef] now" },
      { hosts: "a.example, [2001:db8::1]" },
      { host: "2001:db8::dead:beef" },
      { host: 2130706433 },
      // A parser drops a tab or a line break, also with a space elsewhere in the text.
      { query: "see evil.\tcom/secret" },
      { query: "see htt\tps:\t/\t/\tevil.\nexample/secret" },
      { id: "16909060/secret" },
    ]) {
      expect(namesOne(value), JSON.stringify(value)).toBe(true);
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
      { domain: "github.com" },
      { id: "vite.config.ts", path: "notes.en.md", file: "docs/a.test.ts" },
      { version: "1.11.0", tag: "0.1.0-alpha.12", score: "9.5/10", when: "24/7, 2026/12" },
      { query: "R&D & more; 100% of it, C:\\users\\me" },
      { query: "First line\n- src/agent next\n\nis it done?" },
      // A search by sender, and numbers with a slash that are no address.
      { query: "from:boss@mail.example.com" },
      { query: "from:boss@example.com is:unread" },
      { query: "rated 9.5/10, 24/7, OAuth 1.0/2.0, at [10:30:15]" },
      { path: "docs/1.2.3/notes.md" },
      // A name alone in a sentence, with nothing after it.
      { query: "is docs.example.org down?" },
    ]) {
      expect(namesOne(value), JSON.stringify(value)).toBe(false);
    }
  });
});
