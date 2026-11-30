import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  builtinProviderChoices,
  commonEndpoint,
  createGoModels,
  DEFAULT_MODEL_ID,
  goModels,
  MODEL_PROVIDER,
} from "../src/agent/pi/models.ts";

const fromBindings = (name: string): string | undefined => {
  const value: unknown = (env as unknown as Record<string, unknown>)[name];
  return typeof value === "string" ? value : undefined;
};

describe("OpenCode Go key resolution in the Worker", () => {
  it("resolves OPENCODE_API_KEY from the Worker's bindings", async () => {
    const models = createGoModels(fromBindings);
    const model = goModels().find(({ id }) => id === DEFAULT_MODEL_ID)!;

    const auth = await models.getAuth(model);

    // vitest.config.ts binds this test key, the way `wrangler secret put` binds the real one.
    expect(auth?.auth).toMatchObject({ apiKey: "test-opencode-key" });
    expect(auth?.source).toBe("OPENCODE_API_KEY");
  });

  it("is unconfigured when the key is missing or blank", async () => {
    for (const readEnv of [() => undefined, () => "   "]) {
      const auth = await createGoModels(readEnv).getAuth(MODEL_PROVIDER);
      expect(auth).toBeUndefined();
    }
  });
});

describe("built-in provider endpoints (MIPI-91)", () => {
  it("names one endpoint per provider: its own, else what its models share", () => {
    const endpoint = (id: string) =>
      builtinProviderChoices().find((choice) => choice.id === id)?.baseUrl;
    // OpenCode Go has no base URL of its own and one per API: not the first model's /anthropic.
    expect(endpoint(MODEL_PROVIDER)).toBe("https://opencode.ai/inference/go");
    expect(endpoint("anthropic")).toBe("https://api.anthropic.com");
    expect(endpoint("openrouter")).toBe("https://openrouter.ai/api/v1");
  });

  it("shares a path only within one origin", () => {
    expect(commonEndpoint([])).toBeUndefined();
    expect(commonEndpoint(["https://a.example/v1", "https://a.example/v1"])).toBe(
      "https://a.example/v1",
    );
    expect(commonEndpoint(["https://a.example/x/one", "https://a.example/x/two/v1"])).toBe(
      "https://a.example/x",
    );
    expect(commonEndpoint(["https://a.example/one", "https://a.example/two"])).toBe(
      "https://a.example",
    );
    expect(commonEndpoint(["https://a.example/v1", "https://b.example/v1"])).toBeUndefined();
  });
});
