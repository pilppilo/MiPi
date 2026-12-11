/** Settings → Plugs (MIPI-139): how the page reads and writes a plug's headers, and what a plug's row says. */
import { describe, expect, it } from "vitest";
import {
  headersText,
  nextToolPermissions,
  parseHeaders,
  permissionState,
  plugDetail,
  toolSetting,
} from "../src/client/SettingsPlugsSection.tsx";
import type { PlugView } from "../src/lib/plugs.ts";

describe("Settings → Plugs", () => {
  it("reads one Name: value header per line, and refuses a line without a colon", () => {
    expect(parseHeaders("X-Workspace-Slug: acme\n\n  X-Other:  two words  ")).toEqual({
      ok: true,
      headers: { "X-Workspace-Slug": "acme", "X-Other": "two words" },
    });
    expect(parseHeaders("just text")).toEqual({ ok: false, line: "just text", problem: "format" });
    expect(parseHeaders(": value")).toEqual({ ok: false, line: ": value", problem: "format" });
    // A quick-add header left unfilled (MIPI-144) is refused, never saved empty.
    expect(parseHeaders("X-Workspace-slug: ")).toEqual({
      ok: false,
      line: "X-Workspace-slug:",
      problem: "empty",
    });
    expect(headersText({ "X-A": "1", "X-B": "2" })).toBe("X-A: 1\nX-B: 2");
    expect(parseHeaders(headersText({ "X-A": "a: b" }))).toEqual({
      ok: true,
      headers: { "X-A": "a: b" },
    });
  });

  it("says where a plug is and how many tools it has, or that it was never refreshed", () => {
    const plug = {
      id: "plg_0000000000000000",
      name: "Plane",
      url: "https://mcp.plane.so/mcp",
      auth: { kind: "none" },
      bots: [1],
      permission: "ask",
      toolPermissions: {},
      createdAt: 0,
      updatedAt: 0,
      host: "mcp.plane.so",
      toolCount: 0,
    } satisfies PlugView;
    expect(plugDetail(plug)).toBe("mcp.plane.so · not refreshed yet");
    expect(plugDetail({ ...plug, fetchedAt: 1, toolCount: 1 })).toBe("mcp.plane.so · 1 tool");
    expect(plugDetail({ ...plug, fetchedAt: 1, toolCount: 12 })).toBe("mcp.plane.so · 12 tools");
  });

  it("says Allowed on a plug's row only when none of its tools asks", () => {
    const plug = {
      permission: "allow" as const,
      toolPermissions: {} as Record<string, "allow" | "ask" | "block">,
      toolCount: 3,
      fetchedAt: 1,
    };
    expect(permissionState(plug)).toBe("Allowed");
    // A blocked tool never runs, so it never asks either.
    expect(permissionState({ ...plug, toolPermissions: { ping: "block" } })).toBe("Allowed");
    expect(permissionState({ ...plug, toolPermissions: { ping: "ask", list: "ask" } })).toBe(
      "Allowed · 2 ask first",
    );
    const asking = { ...plug, permission: "ask" as const };
    expect(permissionState(asking)).toBe("Ask first");
    expect(permissionState({ ...asking, toolPermissions: { ping: "allow" } })).toBe(
      "Ask first · 1 allowed",
    );
    expect(
      permissionState({
        ...asking,
        toolPermissions: { ping: "allow", list: "allow", get: "allow" },
      }),
    ).toBe("Allowed");
  });

  it("shows a tool's own setting, or the plug's default", () => {
    const plug = { permission: "ask" as const, toolPermissions: { ping: "block" as const } };
    expect(toolSetting(plug, "ping")).toBe("block");
    expect(toolSetting(plug, "workitem")).toBe("ask");
    expect(toolSetting({ ...plug, permission: "allow" }, "workitem")).toBe("allow");
  });

  it("never saves back a setting for a tool a refresh dropped", () => {
    expect(
      nextToolPermissions(
        { gone: "block", ping: "ask" },
        ["ping", "workitem"],
        "workitem",
        "allow",
      ),
    ).toEqual({ ping: "ask", workitem: "allow" });
  });
});
