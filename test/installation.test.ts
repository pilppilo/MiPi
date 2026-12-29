import { describe, expect, it } from "vitest";
import { agentObjectId, ownerName } from "../src/lib/identity.ts";
import { afterNextMidnight, capDay } from "../src/lib/cap-day.ts";
import { parseClientCommand, parseUsageReadout } from "../src/protocol.ts";
import { stampInput } from "../src/agent/stamp.ts";

describe("installation and owner profile", () => {
  it("preserves existing storage keys, separately from display names", () => {
    expect(agentObjectId({})).toBe("default");
    expect(agentObjectId({ MIPI_OWNER: "jerome" })).toBe("jerome");
    expect(agentObjectId({ MIPI_AGENT_ID: "jerome", MIPI_OWNER: "New name" })).toBe("jerome");
    expect(stampInput(ownerName(undefined), "Hi", undefined, 0)).toBe(
      "[Owner · Thu, Jan 1, 1970, 00:00 UTC]\nHi",
    );
  });
  it("normalizes names and rejects invalid settings", () => {
    const update = (ownerName: string, timeZone: string) =>
      parseClientCommand(
        JSON.stringify({
          type: "settings.update",
          requestId: "owner",
          ownerProfile: { ownerName, timeZone },
        }),
      );
    expect(update(" [Sam]   Li ", "Asia/Tokyo")).toMatchObject({
      ownerProfile: { ownerName: "Sam Li", timeZone: "Asia/Tokyo" },
    });
    for (const name of ["[]", " ", "a".repeat(41)]) expect(() => update(name, "UTC")).toThrow();
    for (const zone of ["", "Invalid/Place", "+05:30"]) expect(() => update("Sam", zone)).toThrow();
  });
  it("keeps older usage readouts valid and rejects empty zones", () => {
    const base = { day: "2026-03-29", spent: 0, runs: { cap: 1, used: 0 }, providers: [] };
    expect(parseUsageReadout(base)).toEqual({ ...base, models: [] });
    expect(() => parseUsageReadout({ ...base, timeZone: " " })).toThrow();
  });
  it.each([
    ["2026-03-29T00:00:00Z", 23],
    ["2026-10-24T23:00:00Z", 25],
  ] as const)("counts London calendar days across DST from %s", (start, hours) => {
    const now = Date.parse(start);
    const next = afterNextMidnight(now, "Europe/London");
    expect(next).toBe(now + hours * 3600000 + 1000);
    expect(capDay(next - 1001, "Europe/London")).toBe(capDay(now, "Europe/London"));
    expect(capDay(next, "Europe/London")).not.toBe(capDay(now, "Europe/London"));
    expect(capDay(now, "Asia/Tokyo")).toBe(new Date(now + 9 * 3600000).toISOString().slice(0, 10));
  });
});
