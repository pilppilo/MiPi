/**
 * Side chats on the wire (MIPI-136): the web opens one under no bot with `chat.create`. Only bots make cobots, so a
 * page from before, still sending `cobot.create`, is told to reload rather than refused as an unknown command.
 */
import { describe, expect, it } from "vitest";
import { InvalidClientCommand, parseClientCommand } from "../src/protocol.ts";

describe("side chats on the wire (MIPI-136)", () => {
  it("reads chat.create with a name and no bot", () => {
    expect(
      parseClientCommand(JSON.stringify({ type: "chat.create", requestId: "r1", name: " Notes " })),
    ).toEqual({ type: "chat.create", requestId: "r1", name: "Notes" });
    expect(() =>
      parseClientCommand(JSON.stringify({ type: "chat.create", requestId: "r2", name: "" })),
    ).toThrow(InvalidClientCommand);
  });

  it("tells a page from before side chats to reload instead of making a cobot", () => {
    const stale = JSON.stringify({ type: "cobot.create", requestId: "r3", bot: 4, name: "Notes" });
    expect(() => parseClientCommand(stale)).toThrow(InvalidClientCommand);
    expect(() => parseClientCommand(stale)).toThrow(
      "This page is out of date: side chats no longer belong to a bot. Reload the page to start one.",
    );
  });
});
