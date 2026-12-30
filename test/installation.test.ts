import { describe, expect, it } from "vitest";
import { agentObjectId, ownerName } from "../src/lib/identity.ts";
import { afterNextMidnight, capDay } from "../src/lib/cap-day.ts";
import {
  parseClientCommand,
  parseServerEventEnvelope,
  parseUsageReadout,
} from "../src/protocol.ts";
import { stampInput } from "../src/agent/stamp.ts";
import { type AgentDefaults, ownerNames, renameOwner } from "../src/agent/settings.ts";
import { RELAY_SPEAKER } from "../src/doors/relay/relay.ts";
import { modelOptionsFixture } from "./helpers/model-options.ts";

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
    // Another sender's stamp: the owner may not take it, or that sender's messages would count as theirs.
    for (const name of [RELAY_SPEAKER, "system", "plug sign-in", "bot:PiDu"])
      expect(() => update(name, "UTC")).toThrow(/another sender/);
    for (const zone of ["", "Invalid/Place", "+05:30"]) expect(() => update("Sam", zone)).toThrow();
    // Stored in the usual letter case, but never swapped for the engine's older alias (Asia/Calcutta, Europe/Kiev).
    for (const [typed, stored] of [
      ["asia/tokyo", "Asia/Tokyo"],
      ["utc", "UTC"],
      ["Asia/Kolkata", "Asia/Kolkata"],
      ["Europe/Kyiv", "Europe/Kyiv"],
    ] as const)
      expect(update("Sam", typed)).toMatchObject({ ownerProfile: { timeZone: stored } });
  });
  it("reads an agent's profile whose zone this browser doesn't know yet", () => {
    const event = (ownerProfile: unknown) =>
      parseServerEventEnvelope(
        JSON.stringify({
          type: "options.updated",
          options: { ...modelOptionsFixture, ownerProfile },
        }),
      );
    const ownerProfile = { ownerName: "Sam", timeZone: "Mars/Olympus" };
    expect(event(ownerProfile)).toMatchObject({ options: { ownerProfile } });
    expect(() => event({ ownerName: "Sam", timeZone: " " })).toThrow("owner profile");
  });
  it("remembers every earlier name once, starting with the legacy binding's", () => {
    const settings: AgentDefaults = {};
    expect(ownerNames(settings, "jerome")).toEqual(["jerome"]);
    renameOwner(settings, "jerome", "jerome");
    expect(settings).toEqual({ ownerName: "jerome" });
    renameOwner(settings, "jerome", "Sam");
    renameOwner(settings, "Sam", "jerome");
    renameOwner(settings, "jerome", "Sam");
    expect(settings.pastOwnerNames).toEqual(["jerome", "Sam"]);
    expect(new Set(ownerNames(settings, undefined))).toEqual(new Set(["Sam", "jerome"]));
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
