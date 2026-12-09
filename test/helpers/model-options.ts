/** Two providers' models, as Settings → Models & Providers and the bot panel get them (COD-273): shared by tests. */
import type { ModelOptions } from "../../src/protocol.ts";

export const modelOptionsFixture: ModelOptions = {
  models: [
    {
      provider: "opencode-go",
      id: "deepseek",
      name: "DeepSeek",
      api: "openai-completions",
      contextWindow: 128_000,
      maxTokens: 8_000,
      reasoning: true,
      supportedThinkingLevels: ["off", "low", "high"],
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
      reasoning: false,
      supportedThinkingLevels: ["off"],
      input: ["text", "image"],
      source: "custom",
    },
  ],
  providers: [
    { id: "opencode-go", name: "OpenCode Go", authSource: "env" },
    { id: "gateway", name: "Gateway", authSource: "vault" },
  ],
  profiles: [],
  tools: [],
  defaultModel: { provider: "opencode-go", modelId: "deepseek" },
  defaultThinkingLevel: "xhigh",
  compaction: {
    enabled: true,
    reserveTokens: 16_384,
    keepRecentTokens: 20_000,
    backgroundTokens: 8_000,
  },
  builtinProviders: [{ id: "opencode-go", name: "OpenCode Go", authSource: "env" }],
  providerConfig: {
    providers: [
      {
        kind: "custom",
        id: "gateway",
        name: "Gateway",
        baseUrl: "https://gateway.example/v1",
        api: "openai-completions",
        enabled: true,
      },
    ],
    models: [
      {
        kind: "custom",
        provider: "gateway",
        id: "big/model",
        name: "Big Model",
        contextWindow: 200_000,
        maxTokens: 16_000,
        reasoning: false,
        input: ["text", "image"],
      },
    ],
  },
};
