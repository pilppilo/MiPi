import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { ChatSession } from "../src/client/ChatSession.tsx";
import type { PiSession } from "../src/client/usePiSession.ts";

/** COD-273: a bot's own model by provider, its effort clamped to the model, and its context options. */

// Every panel that starts closed starts open here, so the details and Settings render server-side.
vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  return {
    ...react,
    useState: <T,>(initial: T | (() => T)) =>
      react.useState(initial === false ? (true as T) : initial),
  };
});

const capabilities = vi.hoisted(() => ({ current: new Set<string>(["models.configure"]) }));

vi.mock("../src/client/usePiSession.ts", () => ({
  usePiSession: (): Partial<PiSession> => ({
    status: "connected",
    marks: new Map(),
    drafts: new Map(),
    sending: [],
    capabilities: capabilities.current,
    conversations: [
      { id: 4, kind: "main", name: "MiPi" },
      { id: 6, kind: "bot", name: "Planner", purpose: "Plan my week.", profile: "default" },
    ],
    activeConversationId: 6,
    activeConversation: {
      id: 6,
      entries: [],
      earlier: false,
      gaps: [],
      live: null,
      tools: [],
      compactions: [],
      queued: [],
      typing: [],
      agent: {
        model: { provider: "gateway", modelId: "big/model" },
        thinkingLevel: "xhigh",
        compaction: { reserveTokens: 30_000 },
      } as never,
    },
    options: {
      models: [
        {
          provider: "opencode-go",
          id: "deepseek",
          name: "DeepSeek",
          api: "openai-completions",
          contextWindow: 128_000,
          maxTokens: 8_000,
          reasoning: true,
          supportedThinkingLevels: ["off", "low", "high", "xhigh"],
          input: ["text"],
          source: "builtin",
        },
        {
          provider: "gateway",
          id: "big/model",
          name: "Big Model",
          api: "openai-completions",
          contextWindow: 200_000,
          maxTokens: 16_000,
          reasoning: true,
          supportedThinkingLevels: ["off", "medium"],
          input: ["text"],
          source: "custom",
        },
      ],
      providers: [
        { id: "opencode-go", name: "OpenCode Go", authSource: "env" },
        { id: "gateway", name: "Gateway", authSource: "vault" },
      ],
      profiles: [{ id: "default", name: "Everyday tools" }],
      tools: [],
      defaultModel: { provider: "opencode-go", modelId: "deepseek" },
      defaultThinkingLevel: "low",
      compaction: {
        enabled: true,
        reserveTokens: 16_000,
        keepRecentTokens: 20_000,
        backgroundTokens: 8_000,
      },
    },
    diag: undefined as never,
    approvals: [],
  }),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  capabilities.current = new Set(["models.configure"]);
});

const details = (): string => {
  vi.stubGlobal("window", { location: { search: "" } });
  const html = renderToStaticMarkup(createElement(ChatSession, { sessionId: "test" }));
  return html.match(/<section class="runtime-information"[^>]*>(.*?)<\/section>/)?.[1] ?? "";
};

it("picks the bot's model by provider and offers only the efforts that model takes", () => {
  const html = details();
  expect(html).toMatch(
    /<select id="model-picker">.*<optgroup label="OpenCode Go">.*<optgroup label="Gateway">/,
  );
  expect(html).toContain(
    '<option value="[&quot;gateway&quot;,&quot;big/model&quot;]" selected="">Big Model</option>',
  );
  // The bot asked for Extra high; Big Model takes Off and Medium, so Medium shows.
  expect(html.match(/<select id="effort-picker">(.*?)<\/select>/)?.[1]).toBe(
    '<option value="off">Off</option><option value="medium" selected="">Medium</option>',
  );
  // The effort has its own row, so no line repeats it.
  expect(html).not.toContain("detail-stats");
});

it("starts the bot's context options from the agent's defaults with its own values over them", () => {
  const html = details();
  expect(html).toContain("Context options");
  expect(html).toMatch(
    /<input id="bot-compaction-reserveTokens" inputMode="numeric" value="30000"\/>/,
  );
  expect(html).toMatch(
    /<input id="bot-compaction-keepRecentTokens" inputMode="numeric" value="20000"\/>/,
  );
  expect(html).toContain("The model&#x27;s context window: 200,000 tokens.");
  expect(html).toContain("Use the agent&#x27;s model and effort");
});

it("keeps the plain model picker on an agent without models.configure", () => {
  capabilities.current = new Set();
  const html = details();
  expect(html).not.toContain("effort-picker");
  expect(html).not.toContain("Context options");
  expect(html).toContain('<p class="detail-stats">Thinking: Deepest</p>');
  // The picker still groups by provider: that comes from the options, not the capability.
  expect(html).toContain('<optgroup label="Gateway">');
});
