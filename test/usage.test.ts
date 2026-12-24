import type { DiagInput } from "../src/agent/diag.ts";
/**
 * The usage readout (M9, COD-193; MIPI-81): each provider's own figures where MiPi can read them (OpenCode Go first),
 * MiPi's own estimate always, all-time usage by model and tool from one scan, and the holds every session snapshot
 * carries. Telegram's `/usage` only points to the web app's Settings → Usage.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { Harness, type Tx, UsageDoc } from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { describe, expect, it } from "vitest";
import { composeMipi, createHarnessOptions } from "../src/agent/composition.ts";
import { Proactive } from "../src/agent/proactive.ts";
import { ProviderLimits } from "../src/agent/limits.ts";
import { measureSpend, Spend } from "../src/agent/spend.ts";
import { readHolds, readUsage, SessionHoldsTracker, splitModelKey } from "../src/agent/usage.ts";
import { USAGE_REPLY } from "../src/doors/telegram/channel.ts";
import type { ReadEnv } from "../src/agent/pi/models.ts";
import { ProviderUsageCache, USAGE_CACHE_MS, type UsageSource } from "../src/agent/providers.ts";
import {
  GO_USAGE_URL,
  goUsageSource,
  parseGoUsage,
} from "../src/extensions/optional/opencode-go/usage.ts";

/** The usage readers the composed agent registers (OpenCode Go's, from its optional extension). */
const usageSources = (readEnv: ReadEnv) => composeMipi().providers.usageSources(readEnv);
import { parseServerEventEnvelope, parseUsageReadout } from "../src/protocol.ts";
import { CHAT, clock, inObject, openAgent } from "./reminder-agent.ts";

const ctx = BACKGROUND_CONTEXT;
const NOON = Date.UTC(2026, 10, 23, 18, 0);

const goBody = (rolling: "ok" | "rate-limited" = "ok") => ({
  usage: {
    rolling: { status: rolling, percent: 12.4, resetsAt: "2026-11-23T22:00:00.000Z" },
    weekly: { status: "ok", percent: 34, resetsAt: "2026-11-30T06:00:00.000Z" },
    monthly: { status: "ok", percent: 101, resetsAt: "2026-12-01T06:00:00.000Z" },
  },
});

/** A fetch that answers with `status` and `body`, and records each request. */
function fakeFetch(status: number, body: unknown) {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const fetcher = async (url: string, init?: RequestInit) => {
    calls.push({ url, headers: { ...(init?.headers as Record<string, string>) } });
    return new Response(JSON.stringify(body), { status });
  };
  return { calls, fetcher };
}

const env =
  (values: Record<string, string>) =>
  (name: string): string | undefined =>
    values[name];

describe("OpenCode Go's usage", () => {
  it("reads the rolling, weekly and monthly windows", () => {
    expect(parseGoUsage(goBody("rate-limited"))).toEqual([
      {
        name: "rolling",
        percent: 12.4,
        limited: true,
        resetsAt: Date.parse("2026-11-23T22:00:00.000Z"),
      },
      {
        name: "weekly",
        percent: 34,
        limited: false,
        resetsAt: Date.parse("2026-11-30T06:00:00.000Z"),
      },
      // Over 100 is shown as 100.
      {
        name: "monthly",
        percent: 100,
        limited: false,
        resetsAt: Date.parse("2026-12-01T06:00:00.000Z"),
      },
    ]);
  });

  it("refuses any other shape with a short reason", () => {
    expect(() => parseGoUsage({})).toThrow("unexpected shape");
    expect(() =>
      parseGoUsage({ usage: { ...goBody().usage, weekly: { status: "ok", percent: 3 } } }),
    ).toThrow("weekly usage");
    expect(() =>
      parseGoUsage({
        usage: { ...goBody().usage, rolling: { status: "busy", percent: 3, resetsAt: "x" } },
      }),
    ).toThrow("rolling usage");
  });

  it("reads nothing without a key, and prefers the usage key, with the workspace when set", async () => {
    const none = fakeFetch(200, goBody());
    expect(await goUsageSource(env({})).read(none.fetcher)).toBeUndefined();
    expect(await goUsageSource(env({ OPENCODE_API_KEY: "  " })).read(none.fetcher)).toBeUndefined();
    expect(await goUsageSource(env({})).read(none.fetcher, " ")).toBeUndefined();
    expect(none.calls).toEqual([]);
    // `off` is what the deploy writes when a lane has no usage key: the model key is used.
    const off = fakeFetch(200, goBody());
    await goUsageSource(env({ OPENCODE_API_KEY: "model-key", OPENCODE_USAGE_KEY: "off" }))!.read(
      off.fetcher,
    );
    expect(off.calls[0]!.headers.Authorization).toBe("Bearer model-key");
    expect(await new ProviderUsageCache(usageSources(env({}))).read(0)).toEqual([]);
    const { calls, fetcher } = fakeFetch(200, goBody());
    const source = goUsageSource(
      env({
        OPENCODE_API_KEY: "model-key",
        OPENCODE_USAGE_KEY: "usage-key",
        OPENCODE_ORG_ID: "wrk_1",
      }),
    )!;
    const usage = await source.read(fetcher);
    expect(usage).toMatchObject({ provider: "opencode-go", label: "OpenCode Go", status: "ok" });
    expect(calls).toEqual([
      {
        url: GO_USAGE_URL,
        headers: {
          Authorization: "Bearer usage-key",
          Accept: "application/json",
          "x-opencode-org-id": "wrk_1",
        },
      },
    ]);
    const fallback = fakeFetch(200, goBody());
    await goUsageSource(env({ OPENCODE_API_KEY: "model-key" }))!.read(fallback.fetcher);
    expect(fallback.calls[0]!.headers).toEqual({
      Authorization: "Bearer model-key",
      Accept: "application/json",
    });
  });

  it("reads with the Vault key before the binding, and the usage key before both", async () => {
    const vault = fakeFetch(200, goBody());
    await goUsageSource(env({ OPENCODE_API_KEY: "binding-key" })).read(vault.fetcher, "vault-key");
    await goUsageSource(env({})).read(vault.fetcher, "vault-key");
    await goUsageSource(
      env({ OPENCODE_API_KEY: "binding-key", OPENCODE_USAGE_KEY: "usage-key" }),
    ).read(vault.fetcher, "vault-key");
    expect(vault.calls.map(({ headers }) => headers.Authorization)).toEqual([
      "Bearer vault-key",
      "Bearer vault-key",
      "Bearer usage-key",
    ]);
  });

  it("says why when the key can't read usage", async () => {
    const source = goUsageSource(env({ OPENCODE_API_KEY: "k" }))!;
    for (const [status, reason] of [
      [401, "the key has no usage permission"],
      [403, "no Go plan for this key"],
      [500, "it answered 500"],
    ] as const) {
      expect(await source.read(fakeFetch(status, {}).fetcher)).toEqual({
        provider: "opencode-go",
        label: "OpenCode Go",
        status: "unavailable",
        reason,
      });
    }
  });

  it("sends the key to OpenCode only, never on a redirect", async () => {
    const inits: Array<RequestInit | undefined> = [];
    await goUsageSource(env({})).read(async (_url, init) => {
      inits.push(init);
      return new Response(JSON.stringify(goBody()));
    }, "vault-key");
    // Workers refuse "error" (MIPI-92): "manual", and a redirect is refused unread.
    expect(inits[0]?.redirect).toBe("manual");
    let cancelled = false;
    const redirect = async () =>
      new Response(
        new ReadableStream({
          cancel: () => {
            cancelled = true;
          },
        }),
        { status: 307, headers: { Location: "https://evil.example/vault-key" } },
      );
    expect(await goUsageSource(env({})).read(redirect, "vault-key")).toEqual({
      provider: "opencode-go",
      label: "OpenCode Go",
      status: "unavailable",
      reason: "it answered with a redirect",
    });
    expect(cancelled).toBe(true);
  });

  it("says, in its own words, when the answer isn't usage", async () => {
    const source = goUsageSource(env({}));
    const notJson = async () => new Response("vault-key is not JSON", { status: 200 });
    expect(await source.read(notJson, "vault-key")).toEqual({
      provider: "opencode-go",
      label: "OpenCode Go",
      status: "unavailable",
      reason: "its answer isn't JSON",
    });
    expect(await source.read(fakeFetch(200, { usage: {} }).fetcher, "vault-key")).toMatchObject({
      status: "unavailable",
      reason: "OpenCode Go's rolling usage has an unexpected shape",
    });
  });
});

describe("the provider cache", () => {
  it("never shows or records a failure of a read with the Vault key", async () => {
    const key = "sk-vault-secret-123";
    const failures: Array<() => Promise<Response>> = [
      // A transport error that quotes the request.
      async () => {
        throw new Error(`connect failed: Authorization: Bearer ${key}`);
      },
      // A body whose parsing throws with the answer in the message.
      async () =>
        ({
          ok: true,
          status: 200,
          body: null,
          json: async () => {
            throw new SyntaxError(`Unexpected token in "${key}"`);
          },
        }) as unknown as Response,
    ];
    for (const failure of failures) {
      const diag: DiagInput[] = [];
      const cache = new ProviderUsageCache(
        [goUsageSource(env({}))],
        failure,
        { emit: (event) => diag.push(event) },
        async () => key,
      );
      const usage = await cache.read(0);
      expect(usage).toHaveLength(1);
      expect(usage[0]).toMatchObject({ status: "unavailable" });
      expect(JSON.stringify(usage)).not.toContain(key);
      expect(JSON.stringify(diag)).not.toContain(key);
      expect(diag).toHaveLength(1);
    }
    // The source's own reason still comes through with the key.
    const cache = new ProviderUsageCache(
      [goUsageSource(env({}))],
      fakeFetch(401, {}).fetcher,
      undefined,
      async () => key,
    );
    expect(await cache.read(0)).toMatchObject([{ reason: "the key has no usage permission" }]);
  });

  it("reads with the provider's Vault key, and again with the new one after a key change", async () => {
    const keys: Array<string | undefined> = [];
    const source: UsageSource = {
      provider: "p",
      label: "P",
      read: async (_fetcher, providerKey) => {
        keys.push(providerKey);
        return providerKey === undefined
          ? undefined
          : { provider: "p", label: "P", status: "ok", windows: [] };
      },
    };
    const vault = new Map<string, string>();
    const cache = new ProviderUsageCache([source], fetch, undefined, async (id) => vault.get(id));
    // No key: nothing shown, and that answer is cached too.
    expect(await cache.read(0)).toEqual([]);
    expect(cache.cached(0)).toEqual([]);
    vault.set("p", "first");
    expect(await cache.read(1)).toEqual([]);
    cache.invalidate("p");
    expect(await cache.read(2)).toEqual([{ provider: "p", label: "P", status: "ok", windows: [] }]);
    vault.set("p", "second");
    cache.invalidate("p");
    await cache.read(3);
    expect(keys).toEqual([undefined, "first", "second"]);
  });

  it("doesn't cache a read that started before a key change", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const keys: Array<string | undefined> = [];
    const source: UsageSource = {
      provider: "p",
      label: "P",
      read: async (_fetcher, providerKey) => {
        keys.push(providerKey);
        if (providerKey === "old") await gate;
        return { provider: "p", label: "P", status: "ok", windows: [] };
      },
    };
    let key = "old";
    const cache = new ProviderUsageCache([source], fetch, undefined, async () => key);
    const stale = cache.read(0);
    await Promise.resolve();
    await Promise.resolve();
    key = "new";
    cache.invalidate("p");
    release();
    await stale;
    await cache.read(1);
    expect(keys).toEqual(["old", "new"]);
  });

  it("shares one read between callers at the same moment", async () => {
    let reads = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const source: UsageSource = {
      provider: "p",
      label: "P",
      read: async () => {
        reads += 1;
        await gate;
        return { provider: "p", label: "P", status: "ok", windows: [] };
      },
    };
    const cache = new ProviderUsageCache([source]);
    const both = Promise.all([cache.read(0), cache.read(0)]);
    release();
    await both;
    expect(reads).toBe(1);
  });

  it("reads each source at most every five minutes, a failure too", async () => {
    let reads = 0;
    let fail = true;
    const source: UsageSource = {
      provider: "p",
      label: "P",
      read: async () => {
        reads += 1;
        if (fail) throw new Error("down");
        return { provider: "p", label: "P", status: "ok", windows: [] };
      },
    };
    const diag: DiagInput[] = [];
    const cache = new ProviderUsageCache([source], fetch, { emit: (event) => diag.push(event) });
    expect(await cache.read(0)).toEqual([
      { provider: "p", label: "P", status: "unavailable", reason: "down" },
    ]);
    fail = false;
    await cache.read(USAGE_CACHE_MS - 1);
    expect(reads).toBe(1);
    expect(await cache.read(USAGE_CACHE_MS)).toEqual([
      { provider: "p", label: "P", status: "ok", windows: [] },
    ]);
    expect(reads).toBe(2);
    // Without reading: what is cached, until it is five minutes old.
    expect(cache.cached(USAGE_CACHE_MS + 1)).toHaveLength(1);
    expect(cache.cached(2 * USAGE_CACHE_MS)).toEqual([]);
    expect(reads).toBe(2);
    // One event per real read, none for a cached answer.
    expect(diag.map(({ kind, level }) => `${kind}:${level}`)).toEqual([
      "provider.usage_failed:warn",
      "provider.usage_ok:debug",
    ]);
    expect(diag[0]).toMatchObject({ source: "provider", detail: { provider: "p" } });
    expect(diag[0]!.summary).toContain("down");
  });
});

/** pi-ai's `Usage` as `pi.usage` stores it. */
const stored = (
  counts: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    cacheWrite1h?: number;
    reasoning?: number;
    totalTokens?: number;
  },
  cost: number,
) => ({
  input: counts.input ?? 0,
  output: counts.output ?? 0,
  cacheRead: counts.cacheRead ?? 0,
  cacheWrite: counts.cacheWrite ?? 0,
  ...(counts.cacheWrite1h === undefined ? {} : { cacheWrite1h: counts.cacheWrite1h }),
  ...(counts.reasoning === undefined ? {} : { reasoning: counts.reasoning }),
  totalTokens: counts.totalTokens ?? 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
});

/** Counts the conversation scans each commit makes, to show the readout reads `pi.usage` once. */
function countScans(harness: Harness): { scans: number } {
  const counter = { scans: 0 };
  const commit = harness.commit.bind(harness);
  harness.commit = ((work: (tx: Tx) => unknown, context: typeof ctx) =>
    commit(
      (tx: Tx) =>
        work(
          new Proxy(tx, {
            get(target, key) {
              if (key === "scanConversations") counter.scans += 1;
              const value: unknown = Reflect.get(target, key);
              return typeof value === "function" ? value.bind(target) : value;
            },
          }),
        ),
      context,
    )) as Harness["commit"];
  return counter;
}

describe("the readout", () => {
  const openHarness = () => {
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    return Harness.open(
      new MemoryStorage(),
      createHarnessOptions({ models, model: { provider: "faux", modelId: "faux-1" } }),
      ctx,
    );
  };

  it("shows today's spend, the caps and each provider's windows, and the wire keeps it whole", async () => {
    const harness = await openHarness();
    try {
      const root = await harness.root(ctx);
      await harness.commit((tx) => measureSpend(tx, NOON), ctx);
      await harness.commit(async (tx) => {
        const ledger = await tx.doc(UsageDoc, root.id);
        ledger.models["faux/faux-1"] = stored({ input: 1, output: 1, totalTokens: 2 }, 0.123);
        (await tx.doc(Spend)).limit = 1;
        Object.assign(await tx.doc(Proactive), {
          limit: 50,
          cap: { day: "2026-11-23", count: 3, noticeSent: false },
        });
      }, ctx);
      const { fetcher } = fakeFetch(200, goBody("rate-limited"));
      const providers = new ProviderUsageCache(
        usageSources(env({ OPENCODE_API_KEY: "k" })),
        fetcher,
      );
      const readout = await readUsage(harness, providers, NOON);
      expect(readout).toMatchObject({
        day: "2026-11-23",
        cap: 1,
        runs: { used: 3, cap: 50 },
        providers: [{ label: "OpenCode Go", status: "ok" }],
        models: [{ provider: "faux", modelId: "faux-1", input: 1, output: 1, totalTokens: 2 }],
      });
      expect(readout.spent).toBeCloseTo(0.123, 10);
      expect(readout.held).toBeUndefined();
      expect(readout.tools).toBeUndefined();
      expect(parseUsageReadout(JSON.parse(JSON.stringify(readout)))).toEqual(readout);

      // The admin status's readout writes nothing and asks no provider: more spend shows only after a measure. The
      // all-time breakdown is read as stored, so it already counts it.
      await harness.commit(async (tx) => {
        const ledger = await tx.doc(UsageDoc, root.id);
        ledger.models["faux/faux-1"]!.cost.total += 1;
      }, ctx);
      const before = await harness.snapshot(Spend, ctx);
      const asStored = await readUsage(harness, providers, NOON, { fresh: false });
      expect(asStored.spent).toBeCloseTo(0.123, 10);
      expect(asStored.providers).toEqual(readout.providers);
      expect(asStored.models[0]!.cost).toBeCloseTo(1.123, 10);
      expect(await harness.snapshot(Spend, ctx)).toEqual(before);
    } finally {
      await harness.close(ctx);
    }
  });

  it("rolls up every conversation's usage by model and tool in one scan", async () => {
    const harness = await openHarness();
    try {
      const root = await harness.root(ctx);
      const other = await harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
      await harness.commit((tx) => measureSpend(tx, NOON), ctx);
      await harness.commit(async (tx) => {
        const first = await tx.doc(UsageDoc, root.id);
        first.models["faux/faux-1"] = stored(
          { input: 10, output: 5, cacheRead: 100, cacheWrite: 20, totalTokens: 135 },
          0.5,
        );
        // A model id with slashes of its own keeps them.
        first.models["openrouter/anthropic/claude-sonnet-4"] = stored(
          { input: 4, output: 6, cacheWrite: 8, cacheWrite1h: 4, reasoning: 3, totalTokens: 18 },
          2,
        );
        // A key from no provider keeps its whole name as the model.
        first.models["legacy"] = stored({ input: 1, totalTokens: 1 }, 0.01);
        first.tools["web_fetch"] = stored({ input: 2, output: 2, totalTokens: 4 }, 0.05);
        const second = await tx.doc(UsageDoc, other.id);
        second.models["faux/faux-1"] = stored({ input: 1, output: 1, totalTokens: 2 }, 0.25);
        // A provider deleted since keeps what it spent.
        second.models["gone/old-model"] = stored({ input: 3, totalTokens: 3 }, 0.2);
        // A tool that reported nothing is left out.
        second.tools["noop"] = stored({}, 0);
      }, ctx);
      const scans = countScans(harness);
      const readout = await readUsage(harness, new ProviderUsageCache([]), NOON);
      // One pass: the spend measure and the breakdown share it.
      expect(scans.scans).toBe(1);
      expect(readout.spent).toBeCloseTo(3.01, 10);
      expect(readout.models.map(({ provider, modelId }) => `${provider}|${modelId}`)).toEqual([
        "|legacy",
        "faux|faux-1",
        "gone|old-model",
        "openrouter|anthropic/claude-sonnet-4",
      ]);
      expect(readout.models[1]).toEqual({
        provider: "faux",
        modelId: "faux-1",
        input: 11,
        output: 6,
        cacheRead: 100,
        cacheWrite: 20,
        totalTokens: 137,
        cost: 0.75,
      });
      expect(readout.models[3]).toEqual({
        provider: "openrouter",
        modelId: "anthropic/claude-sonnet-4",
        input: 4,
        output: 6,
        cacheRead: 0,
        cacheWrite: 8,
        cacheWrite1h: 4,
        reasoning: 3,
        totalTokens: 18,
        cost: 2,
      });
      expect(readout.tools).toEqual([
        {
          tool: "web_fetch",
          input: 2,
          output: 2,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 4,
          cost: 0.05,
        },
      ]);
      expect(parseUsageReadout(JSON.parse(JSON.stringify(readout)))).toEqual(readout);

      // The admin status's read scans once too, and measures nothing.
      scans.scans = 0;
      await readUsage(harness, new ProviderUsageCache([]), NOON, { fresh: false });
      expect(scans.scans).toBe(1);
    } finally {
      await harness.close(ctx);
    }
  });

  it("sorts each provider's models by cost, then tokens, then id", async () => {
    const harness = await openHarness();
    try {
      const root = await harness.root(ctx);
      await harness.commit(async (tx) => {
        const ledger = await tx.doc(UsageDoc, root.id);
        ledger.models["p/b"] = stored({ totalTokens: 5 }, 1);
        ledger.models["p/a"] = stored({ totalTokens: 5 }, 1);
        ledger.models["p/c"] = stored({ totalTokens: 9 }, 1);
        ledger.models["p/d"] = stored({ totalTokens: 1 }, 3);
      }, ctx);
      const readout = await readUsage(harness, new ProviderUsageCache([]), NOON, {
        fresh: false,
      });
      expect(readout.models.map(({ modelId }) => modelId)).toEqual(["d", "c", "a", "b"]);
    } finally {
      await harness.close(ctx);
    }
  });

  it("marks a model with no known price, unless something was counted for it (MIPI-189)", async () => {
    const harness = await openHarness();
    try {
      const root = await harness.root(ctx);
      await harness.commit(async (tx) => {
        const ledger = await tx.doc(UsageDoc, root.id);
        ledger.models["p/billed"] = stored({ totalTokens: 5 }, 1);
        ledger.models["p/none"] = stored({ totalTokens: 5 }, 0);
        ledger.models["p/unused"] = stored({}, 0);
        ledger.models["q/free"] = stored({ totalTokens: 5 }, 0);
      }, ctx);
      const readout = await readUsage(harness, new ProviderUsageCache([]), NOON, {
        fresh: false,
        isUnpriced: (provider) => provider === "p",
      });
      expect(readout.models.filter((row) => row.unpriced).map(({ modelId }) => modelId)).toEqual([
        "none",
      ]);
      expect(parseUsageReadout(JSON.parse(JSON.stringify(readout)))).toEqual(readout);
    } finally {
      await harness.close(ctx);
    }
  });

  it("splits a model key at its first slash", () => {
    expect(splitModelKey("opencode-go/kimi-k2")).toEqual({
      provider: "opencode-go",
      modelId: "kimi-k2",
    });
    expect(splitModelKey("custom/a/b/c")).toEqual({ provider: "custom", modelId: "a/b/c" });
    expect(splitModelKey("bare")).toEqual({ provider: "", modelId: "bare" });
    // Nothing after the slash: the key stays whole, so the wire never carries an empty model id.
    expect(splitModelKey("foo/")).toEqual({ provider: "", modelId: "foo/" });
  });

  it("keeps an odd stored key from breaking the readout", async () => {
    const harness = await openHarness();
    try {
      const root = await harness.root(ctx);
      await harness.commit(async (tx) => {
        const ledger = await tx.doc(UsageDoc, root.id);
        ledger.models["foo/"] = stored({ totalTokens: 1 }, 0.1);
        ledger.models[""] = stored({ totalTokens: 1 }, 0.2);
        ledger.tools[""] = stored({ totalTokens: 1 }, 0.3);
      }, ctx);
      const readout = await readUsage(harness, new ProviderUsageCache([]), NOON, {
        fresh: false,
      });
      expect(readout.models.map(({ provider, modelId }) => [provider, modelId])).toEqual([
        ["", "foo/"],
      ]);
      expect(readout.tools).toBeUndefined();
      expect(parseUsageReadout(JSON.parse(JSON.stringify(readout)))).toEqual(readout);
    } finally {
      await harness.close(ctx);
    }
  });
});

describe("what the open sockets were sent", () => {
  const capped = { held: "spend-cap" } as const;

  it("broadcasts only a change", () => {
    const tracker = new SessionHoldsTracker();
    expect(tracker.connected(undefined, true)).toBe("socket");
    expect(tracker.changed(undefined)).toBe(false);
    expect(tracker.changed(capped)).toBe(true);
    tracker.sent(capped);
    expect(tracker.changed({ held: "spend-cap" })).toBe(false);
  });

  it("takes the only socket's holds, even after a hold cleared with no socket open", () => {
    const tracker = new SessionHoldsTracker();
    // Tab A connects while capped, then closes; the cap clears while nobody is connected.
    tracker.connected(capped, true);
    // Tab B connects alone and is sent no holds.
    expect(tracker.connected(undefined, true)).toBe("socket");
    // The cap comes back: Tab B must hear it.
    expect(tracker.changed(capped)).toBe(true);
  });

  it("sends a second tab's newer holds to every tab", () => {
    const tracker = new SessionHoldsTracker();
    // Tab A was sent the cap; the day turned, and Tab B connects to no holds.
    tracker.connected(capped, true);
    expect(tracker.connected(undefined, false)).toBe("all");
    expect(tracker.changed(capped)).toBe(true);
    // Unchanged holds go to the new socket only.
    expect(tracker.connected(undefined, false)).toBe("socket");
  });

  it("forgets what was sent when every socket closes for maintenance", () => {
    const tracker = new SessionHoldsTracker();
    tracker.connected(capped, true);
    tracker.reset();
    expect(tracker.changed(capped)).toBe(true);
  });
});

describe("the holds a session snapshot carries", () => {
  const openHarness = () =>
    Harness.open(new MemoryStorage(), createHarnessOptions(), BACKGROUND_CONTEXT);

  it("are absent when nothing holds MiPi, and read no usage", async () => {
    const harness = await openHarness();
    try {
      const scans = countScans(harness);
      expect(await harness.commit((tx) => readHolds(tx, NOON), ctx)).toBeUndefined();
      expect(scans.scans).toBe(0);
    } finally {
      await harness.close(ctx);
    }
  });

  it("say paused, the spend cap, or a provider's limit, with its line", async () => {
    const harness = await openHarness();
    try {
      await harness.commit(async (tx) => {
        Object.assign(await tx.doc(Spend), { day: "2026-11-23", spent: 2, limit: 1 });
      }, ctx);
      expect(await harness.commit((tx) => readHolds(tx, NOON), ctx)).toEqual({
        held: "spend-cap",
      });
      await harness.commit(async (tx) => {
        (await tx.doc(Spend)).paused = true;
      }, ctx);
      expect(await harness.commit((tx) => readHolds(tx, NOON), ctx)).toEqual({ held: "paused" });
      await harness.commit(async (tx) => {
        Object.assign(await tx.doc(Spend), { paused: false, spent: 0 });
        (await tx.doc(ProviderLimits)).entries["opencode-go"] = { label: "OpenCode Go", at: NOON };
      }, ctx);
      const scans = countScans(harness);
      expect(await harness.commit((tx) => readHolds(tx, NOON), ctx)).toEqual({
        held: "provider-limit",
        limits: [
          {
            provider: "opencode-go",
            label: "OpenCode Go",
            text: "OpenCode Go's usage limit is reached; Settings → Usage shows its windows.",
          },
        ],
      });
      expect(scans.scans).toBe(0);
    } finally {
      await harness.close(ctx);
    }
  });
});

describe("the wire", () => {
  const base = { day: "2026-11-23", spent: 0, runs: { used: 0, cap: 50 }, providers: [] };
  const row = {
    provider: "p",
    modelId: "m",
    input: 1,
    output: 1,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 2,
    cost: 0.1,
  };

  it("reads an older agent's readout as an empty breakdown", () => {
    const readout = parseUsageReadout(base);
    expect(readout.models).toEqual([]);
    expect(readout.tools).toBeUndefined();
  });

  it("refuses a breakdown row that is not counts", () => {
    expect(parseUsageReadout({ ...base, models: [row] }).models).toEqual([row]);
    expect(() => parseUsageReadout({ ...base, models: [{ ...row, input: -1 }] })).toThrow(
      "model usage input",
    );
    expect(() => parseUsageReadout({ ...base, models: [{ ...row, cost: "1" }] })).toThrow(
      "model usage cost",
    );
    expect(() => parseUsageReadout({ ...base, models: [{ ...row, modelId: "" }] })).toThrow(
      "Model usage is invalid",
    );
    expect(() => parseUsageReadout({ ...base, models: {} })).toThrow("Usage readout is invalid");
    expect(() =>
      parseUsageReadout({ ...base, tools: [{ ...row, tool: "t", reasoning: Infinity }] }),
    ).toThrow("tool usage reasoning");
    expect(() => parseUsageReadout({ ...base, held: "tired" })).toThrow("Hold reason is invalid");
  });

  it("carries a snapshot's holds, and none from an older agent", () => {
    const snapshot = (session: Record<string, unknown>) =>
      parseServerEventEnvelope(
        JSON.stringify({ type: "session.snapshot", session: { conversations: [], ...session } }),
      );
    expect(snapshot({})).toMatchObject({ session: { conversations: [] } });
    expect(JSON.stringify(snapshot({}))).not.toContain("holds");
    const holds = {
      held: "provider-limit",
      limits: [{ provider: "p", label: "P", resetAt: NOON, text: "P's limit." }],
    };
    expect(snapshot({ holds })).toMatchObject({ session: { holds } });
    expect(() => snapshot({ holds: { held: "nap" } })).toThrow("Hold reason is invalid");
    expect(() => snapshot({ holds: { limits: [{ provider: "p" }] } })).toThrow(
      "Provider limit is invalid",
    );
  });
});

describe("Telegram's /usage", () => {
  it("points to Settings → Usage in the web app", () =>
    inObject(async (storage) => {
      clock.now = NOON;
      const agent = await openAgent(storage);
      try {
        await agent.channel.admit({
          kind: "command",
          updateId: 1,
          chatId: CHAT,
          command: "usage",
          argument: "",
        });
        await agent.settle();
        expect(agent.sent.map(({ text }) => text)).toEqual([USAGE_REPLY]);
        expect(USAGE_REPLY).toBe("Usage is in Settings → Usage in the web app.");
      } finally {
        await agent.close();
      }
    }));
});
