import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SettingsPanel, type SettingsSection } from "../src/client/SettingsPanel.tsx";
import {
  SettingsUsageSection,
  SettingsUsageView,
  type UsageProps,
} from "../src/client/SettingsUsageSection.tsx";
import { initialDiagState } from "../src/client/session/diag-buffer.ts";
import {
  formatCacheHit,
  formatCost,
  groupByProvider,
  holdNotices,
  providerLabel,
} from "../src/client/usage.ts";
import type { ModelOptions, ModelUsageRow, UsageReadout } from "../src/protocol.ts";

const hooks = vi.hoisted(() => ({
  effects: [] as { run: () => void | (() => void); deps: readonly unknown[] | undefined }[],
}));

// Effects are collected to run by hand, as `diagnostics-lifecycle.test.tsx` does. Rendering runs none anyway.
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useEffect: (run: () => void | (() => void), deps?: readonly unknown[]) => {
    hooks.effects.push({ run, deps });
  },
}));

const counters = {
  input: 100,
  output: 50,
  cacheRead: 300,
  cacheWrite: 100,
  totalTokens: 550,
  cost: 1.25,
};
const row = (
  provider: string,
  modelId: string,
  more: Partial<ModelUsageRow> = {},
): ModelUsageRow => ({ provider, modelId, ...counters, ...more });

const usage: UsageReadout = {
  day: "2026-12-08",
  timeZone: "Asia/Tokyo",
  spent: 0.5,
  runs: { used: 3, cap: 50 },
  providers: [],
  models: [],
};

const options = {
  models: [],
  providers: [{ id: "opencode-go", name: "OpenCode Go", authSource: "env" }],
  builtinProviders: [{ id: "openrouter", name: "OpenRouter", authSource: "none" }],
  disabledCustomProviders: [{ id: "gateway", name: "My Gateway", authSource: "none" }],
  profiles: [],
  tools: [{ id: "lookup", name: "Looks things up", label: "Lookup" }],
  defaultModel: { provider: "opencode-go", modelId: "kimi" },
  defaultThinkingLevel: "off",
  compaction: { enabled: true, reserveTokens: 1, keepRecentTokens: 1, backgroundTokens: 1 },
} as unknown as ModelOptions;

const props = (more: Partial<UsageProps & { disabled: boolean }> = {}) => ({
  usage,
  loading: false,
  error: undefined,
  options,
  onRefresh: () => {},
  onLeave: () => {},
  disabled: false,
  ...more,
});
const render = (more?: Parameters<typeof props>[0]): string =>
  renderToStaticMarkup(createElement(SettingsUsageView, props(more)));
const readout = (more: Partial<UsageReadout>): string => render({ usage: { ...usage, ...more } });

describe("usage figures", () => {
  it("names a provider as configured, then as its usage does, then by id", () => {
    const providers = [
      { provider: "old", label: "Old One", status: "unavailable", reason: "x" },
    ] as const;
    const names = ["opencode-go", "openrouter", "gateway", "old", "deleted", ""].map((id) =>
      providerLabel(id, options, providers),
    );
    expect(names).toEqual([
      "OpenCode Go",
      "OpenRouter",
      "My Gateway",
      "Old One",
      "deleted",
      "Unknown",
    ]);
    expect(providerLabel("opencode-go", undefined, [])).toBe("opencode-go");
  });

  it("groups models by provider with the provider's totals", () => {
    const groups = groupByProvider(
      [row("", "bare"), row("gateway", "a"), row("gateway", "b", { cost: 2, totalTokens: 50 })],
      options,
      [],
    );
    expect(
      groups.map(({ label, rows, totalTokens, cost }) => [label, rows.length, totalTokens, cost]),
    ).toEqual([
      ["Unknown", 1, 550, 1.25],
      ["My Gateway", 2, 600, 3.25],
    ]);
  });

  it("works out the cache hit rate over the whole prompt, one-hour writes counted once", () => {
    // 300 of 100 + 300 + 100; counting the 80 one-hour writes again would give 52%.
    expect(formatCacheHit(row("p", "m", { cacheWrite1h: 80 }))).toBe("60%");
    expect(formatCacheHit({ input: 10, cacheRead: 0, cacheWrite: 0 })).toBe("0%");
    expect(formatCacheHit({ input: 0, cacheRead: 0, cacheWrite: 0 })).toBe("—");
  });

  it("shows a tiny cost as under a cent, never as free", () => {
    expect([0, 0.0004, 0.01, 1234.5].map(formatCost)).toEqual([
      "$0.00",
      "<$0.01",
      "$0.01",
      "$1,234.50",
    ]);
  });

  it("says a provider limit once", () => {
    const limits = [{ provider: "go", label: "Go", text: "Go's limit is reached" }];
    const texts = (holds: Parameters<typeof holdNotices>[0]) =>
      holdNotices(holds).map(({ text }) => text);
    expect(texts({ held: "provider-limit", limits })).toEqual(["Go's limit is reached"]);
    expect(texts({ limits })).toEqual(["Go's limit is reached"]);
    expect(texts({ held: "provider-limit" })).toHaveLength(1);
    expect(texts(undefined)).toEqual([]);
  });
});

describe("Settings → Usage", () => {
  it("shows loading, offline and error states, keeping the last readout under an error", () => {
    expect(render({ usage: undefined, loading: true })).toContain("Loading usage…");
    expect(render({ usage: undefined, disabled: true })).toContain("once MiPi is connected");
    const failed = render({ usage: undefined, error: "Busy" });
    expect(failed).toMatch(/role="alert">.*Usage couldn&#x27;t be read: Busy<\/span>/);
    expect(failed).not.toContain("Loading usage…");
    const stale = render({ error: "Busy" });
    expect(stale).toContain("Busy");
    expect(stale).toContain("Today (2026-12-08, Asia/Tokyo)");
  });

  it("refreshes by hand, except while offline or already loading", () => {
    const button = (more?: Parameters<typeof props>[0]) =>
      render(more)
        .match(
          /<button type="button" class="ui-pill ui-pill--has-icon"( disabled="")?>.*?<span class="ui-pill-text">(.*?)<\/span><\/button>/,
        )
        ?.slice(1);
    expect(button()).toEqual([undefined, "Refresh"]);
    expect(button({ disabled: true })).toEqual([' disabled=""', "Refresh"]);
    expect(button({ loading: true })).toEqual([' disabled=""', "Refreshing…"]);

    const onRefresh = vi.fn();
    const clicks: (() => void)[] = [];
    JSON.stringify(SettingsUsageView(props({ onRefresh })), (key, value: unknown) => {
      if (key === "onClick") clicks.push(value as () => void);
      return key === "_owner" ? undefined : value;
    });
    expect(clicks).toHaveLength(1);
    clicks[0]!();
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it("shows each provider's windows, or why they can't be read", () => {
    const resetsAt = Date.UTC(2026, 11, 9, 12);
    const html = readout({
      providers: [
        {
          provider: "opencode-go",
          label: "OpenCode Go",
          status: "ok",
          windows: [
            { name: "rolling", percent: 12.4, limited: false, resetsAt },
            { name: "weekly", percent: 104, limited: true, resetsAt },
          ],
        },
        { provider: "x", label: "Other", status: "unavailable", reason: "it answered 500" },
      ],
    });
    expect(html).toContain("Live provider windows");
    expect(html).toMatch(/Rolling<\/span><span>12% used<\/span>/);
    expect(html).toMatch(/Weekly<\/span><span>104% used · limit reached<\/span>/);
    expect(html).toMatch(/aria-label="OpenCode Go weekly"[^>]*aria-valuenow="100"/);
    expect(html).toContain("inline-size:100%");
    expect(html).toContain(`Resets ${new Date(resetsAt).toLocaleString()}`);
    expect(html).toContain("Unavailable: it answered 500");
    expect(readout({})).toContain("No provider in use reports its allowance.");
  });

  it("sums up today: spend with or without a cap, rounds and what holds MiPi", () => {
    const free = readout({});
    expect(free).toContain("list-price estimate");
    expect(free).toContain("$0.50 · no daily cap");
    expect(free).toContain("3 of 50 rounds");
    expect(free).toContain("Bot work");
    expect(free).toContain("3 of 50 rounds of bot work used");
    expect(free).not.toContain("Reminders");
    expect(free).not.toMatch(/scheduled runs/i);
    expect(free).toContain("Nothing on hold");
    // The round cap is no `HoldReason`, so the page says it from the figures.
    const reached = readout({ runs: { used: 50, cap: 50 } });
    expect(reached).toContain("Daily round cap reached: bot work stops until tomorrow.");
    expect(reached).not.toContain("Nothing on hold");
    expect(readout({ runs: { used: 0, cap: 0 } })).toContain("the daily round cap is 0");
    const capped = readout({ cap: 0.5, held: "spend-cap" });
    expect(capped).toContain("$0.50 of $0.50 daily cap");
    expect(capped).toContain(
      "Daily spend cap reached: reminders and bot work stop until tomorrow.",
    );
    // The chat's line says where to raise it; this is that page.
    expect(capped).not.toContain("Settings → Usage");
    expect(readout({ held: "paused" })).toContain("MiPi is paused.");
  });

  it("breaks all-time usage down by provider and model, deleted providers and slashed ids included", () => {
    const html = readout({
      models: [
        row("", "bare"),
        row("deleted", "m"),
        row("gateway", "off-model"),
        row("openrouter", "anthropic/claude/sonnet", { input: 12_345 }),
      ],
    });
    expect(html).toContain("All-time · this lane");
    expect(html.match(/<th scope="rowgroup"[^>]*>(.*?)<\/th>/g)).toEqual([
      '<th scope="rowgroup" colSpan="4">Unknown</th>',
      '<th scope="rowgroup" colSpan="4" title="deleted">deleted</th>',
      '<th scope="rowgroup" colSpan="4" title="gateway">My Gateway</th>',
      '<th scope="rowgroup" colSpan="4" title="openrouter">OpenRouter</th>',
    ]);
    expect(html).toContain(">anthropic/claude/sonnet</th><td>12,345</td>");
    expect(html).toContain('class="usage-table-scroll"');
    expect(html).not.toContain("Reasoning");
    expect(readout({})).toContain("No model usage recorded yet.");
  });

  it("says a model has no price instead of $0.00, and that the spend cap misses it (MIPI-189)", () => {
    const none = { cost: 0, unpriced: true } as const;
    const mixed = readout({ models: [row("a", "none", none), row("a", "paid")] });
    expect(mixed.match(/No price<\/td>/g)).toHaveLength(1);
    // The provider's total still adds up what is priced.
    expect(mixed.match(/\$1\.25<\/td>/g)).toHaveLength(2);
    expect(mixed).toContain("The daily spend cap doesn&#x27;t count a model marked");
    // Every model of a provider unpriced: its total isn't $0.00 either.
    const all = readout({ models: [row("a", "none", none)] });
    expect(all.match(/No price<\/td>/g)).toHaveLength(2);
    expect(all).not.toContain("$0.00</td>");
    // Free is a price.
    const free = readout({ models: [row("a", "free", { cost: 0 })] });
    expect(free).toContain("$0.00</td>");
    expect(free).not.toContain("No price");
  });

  it("adds a Reasoning column once any model reports it", () => {
    const html = readout({ models: [row("a", "m", { reasoning: 7 }), row("a", "n")] });
    expect(html).toContain('<th scope="col">Reasoning</th>');
    expect(html).toContain('colSpan="5"');
    expect(html).toContain("<td>50</td><td>7</td>");
    expect(html).toContain("<td>50</td><td>—</td>");
  });

  it("shows tool usage only when some tool reported it, by plain name", () => {
    const html = readout({
      tools: [
        { tool: "lookup", ...counters },
        { tool: "web_fetch", ...counters },
      ],
    });
    expect(html).toContain("Tool usage");
    expect(html).toContain('title="lookup">Lookup</th>');
    expect(html).toContain('title="web_fetch">Web pages</th>');
    expect(readout({})).not.toContain("Tool usage");
    expect(readout({ tools: [] })).not.toContain("Tool usage");
  });
});

describe("when Settings → Usage reads", () => {
  beforeEach(() => {
    hooks.effects.length = 0;
  });

  it("reads on mount and when the connection comes back, not while offline", () => {
    const onRefresh = vi.fn();
    const mount = (disabled: boolean) => {
      SettingsUsageSection(props({ onRefresh, disabled }));
      return hooks.effects.at(-1)!;
    };
    // React runs the effect on mount, then only when `disabled` changes.
    const connected = mount(false);
    expect(connected.deps).toEqual([false]);
    connected.run();
    expect(onRefresh).toHaveBeenCalledTimes(1);
    const offline = mount(true);
    expect(offline.deps).toEqual([true]);
    offline.run();
    expect(onRefresh).toHaveBeenCalledTimes(1);
    const onLeave = vi.fn();
    SettingsUsageSection(props({ onRefresh, onLeave }));
    const cleanup = hooks.effects.at(-1)!.run();
    expect(onRefresh).toHaveBeenCalledTimes(2);
    // Another section, or Settings closing, unmounts it.
    expect(onLeave).not.toHaveBeenCalled();
    (cleanup as () => void)();
    expect(onLeave).toHaveBeenCalledTimes(1);
  });

  const panel = (initialSection: SettingsSection, withUsage = true): string =>
    renderToStaticMarkup(
      createElement(SettingsPanel, {
        conversations: [],
        disabled: false,
        onOpen: () => {},
        onRestore: () => {},
        onClose: () => {},
        vault: true,
        models: { options: undefined, actions: {} as never },
        diagnostics: {
          diag: initialDiagState,
          onSubscribe: () => {},
          onUnsubscribe: () => {},
          onAskMiPi: () => {},
        },
        ...(withUsage ? { usage: props() } : {}),
        initialSection,
      }),
    );

  it("mounts only while Usage is the section shown", () => {
    expect(panel("usage")).toContain('id="usage-heading"');
    for (const other of ["archived", "models", "vault", "diagnostics"] as const) {
      expect(panel(other)).not.toContain('id="usage-heading"');
    }
  });

  it("sits between Vault and Diagnostics, and is absent without the capability", () => {
    const tabs = (html: string) =>
      [
        ...html.matchAll(/class="settings-section-link"[^>]*>.*?<span>(.*?)<\/span><\/button>/g),
      ].map(([, label]) => label);
    expect(tabs(panel("archived"))).toEqual([
      "General",
      "Models &amp; Providers",
      "Vault",
      "Usage",
      "Diagnostics",
      "Archived",
    ]);
    const without = panel("usage", false);
    expect(without).not.toContain(">Usage<");
    expect(without).toMatch(/aria-current="page"><svg[^]*?<span>General</);
  });
});
