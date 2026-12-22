/** The web door's plain names (COD-244): ids in, words the owner reads out. */
import { describe, expect, it } from "vitest";
import {
  modelName,
  profileName,
  profileSummary,
  readable,
  thinkingName,
  toolName,
  toolSummary,
} from "../src/client/names.ts";
import type { Options } from "../src/protocol.ts";

const options: Options = {
  models: [{ id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" }],
  profiles: [
    { id: "default", name: "Everyday tools: scheduling, history search, memory and web pages" },
    { id: "empty", name: " " },
  ],
  defaultModel: "deepseek-v4.1-flash",
};

describe("plain names", () => {
  it("names every tool the profiles offer today, with what it lets a bot do", () => {
    for (const id of [
      "schedule",
      "search_history",
      "remember",
      "forget",
      "web_fetch",
      "create_bot",
      "bind_door",
      "message_bot",
      "list_bots",
      "stop_bot_run",
      "archive_bot",
      // Renamed to `archive_bot` (MIPI-183): older transcripts still hold it.
      "stop_bot",
      "list_cobots",
      "archive_cobot",
    ]) {
      expect(toolName(id)).not.toMatch(/_/);
      expect(toolSummary(id)).toBeDefined();
    }
    expect(toolName("web_fetch")).toBe("Web pages");
    expect(toolName("schedule")).toBe("Reminders");
    expect(toolName("stop_bot")).toBe("Archive bots");
  });

  it("shows a tool or profile it doesn't know readably, never as its raw id", () => {
    expect(toolName("search_history_v2")).toBe("Search history v2");
    expect(toolName("readCalendar")).toBe("Read calendar");
    expect(toolSummary("readCalendar")).toBeUndefined();
    expect(profileName("research-team")).toBe("Research team");
    expect(readable("")).toBe("");
  });

  it("names profiles, and takes what each offers from the agent's own description", () => {
    expect(profileName("default")).toBe("Everyday");
    expect(profileName("empty")).toBe("Just chat");
    expect(profileName("main")).toBe("MiPi's toolkit");
    expect(profileSummary("default", options)).toMatch(/^Everyday tools/);
    // A blank description, or none, says nothing rather than an empty line.
    expect(profileSummary("empty", options)).toBeUndefined();
    expect(profileSummary("main", options)).toBeUndefined();
    expect(profileSummary("default", undefined)).toBeUndefined();
  });

  it("names a model by its catalog name, else by its id without the provider", () => {
    expect(modelName("deepseek-v4.1-flash", options)).toBe("DeepSeek V4.1 Flash");
    expect(modelName("opencode-go/kimi-k3", options)).toBe("kimi-k3");
    expect(modelName("kimi-k3", undefined)).toBe("kimi-k3");
  });

  it("names thinking levels", () => {
    expect(thinkingName("low")).toBe("Light");
    expect(thinkingName("off")).toBe("Off");
    expect(thinkingName("turbo")).toBe("Turbo");
  });

  it("prefers the agent's own labels for tools and profiles, and its description for a tool it alone knows", () => {
    const agent: Options = {
      models: [],
      providers: [],
      profiles: [
        { id: "default", name: "Everyday tools", label: "Daily kit" },
        { id: "empty", name: "Plain chat", label: " " },
      ],
      tools: [
        { id: "web_fetch", name: "Fetch a URL and return its text", label: "Browse" },
        { id: "brand_new_tool", name: "Does something new" },
      ],
      defaultModel: { provider: "p", modelId: "m" },
      defaultThinkingLevel: "off",
      compaction: { enabled: true, reserveTokens: 1, keepRecentTokens: 1, backgroundTokens: 0 },
    };
    expect(toolName("web_fetch", agent)).toBe("Browse");
    expect(profileName("default", agent)).toBe("Daily kit");
    // A blank label falls back to this client's name, and no label to the id made readable.
    expect(profileName("empty", agent)).toBe("Just chat");
    expect(toolName("brand_new_tool", agent)).toBe("Brand new tool");
    // The curated line stays for a tool this client knows; the agent's description fills in for one it doesn't.
    expect(toolSummary("web_fetch", agent)).toBe("Open and read a web page");
    expect(toolSummary("brand_new_tool", agent)).toBe("Does something new");
    // An older agent's options (no tools) change nothing.
    expect(toolName("web_fetch", options)).toBe("Web pages");
    expect(toolSummary("brand_new_tool", options)).toBeUndefined();
  });
});
