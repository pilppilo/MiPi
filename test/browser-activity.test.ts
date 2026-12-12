/** Chat's "Using the browser" line (MIPI-118 PR 3c): when it shows, and the site it names. */
import { describe, expect, it } from "vitest";
import { browserActivity } from "../src/client/session/browser-activity.ts";
import { conversationHref, spaceSearch, workbenchViewFromSearch } from "../src/client/spaces.ts";

describe("the browser line", () => {
  it("shows only while the run used a browser tool, naming the last site a call reported", () => {
    expect(browserActivity([{ callId: "a", name: "web_fetch", status: "done" }])).toBeUndefined();
    expect(browserActivity([{ callId: "a", name: "browser_open", status: "running" }])).toEqual({});
    expect(
      browserActivity([
        {
          callId: "a",
          name: "browser_open",
          status: "done",
          details: { url: "https://one.example/a" },
        },
        {
          callId: "b",
          name: "browser_click",
          status: "done",
          details: { url: "https://two.example/b?q=1" },
        },
        { callId: "c", name: "browser_snapshot", status: "running" },
      ]),
    ).toEqual({ site: "two.example" });
    // A blank page or something that isn't a web address names no site.
    expect(
      browserActivity([
        { callId: "a", name: "browser_open", status: "done", details: { url: "about:blank" } },
      ]),
    ).toEqual({});
  });

  it("doesn't show for a browser call that was refused, denied or still waits on a card (review)", () => {
    // Keep off on the turn-on card, or the month's hours used: done, with nothing in the browser.
    expect(
      browserActivity([
        { callId: "a", name: "browser_open", status: "done", output: "Denied by the owner." },
      ]),
    ).toBeUndefined();
    // Parked on the turn-on card: the card shows; the browser isn't on yet.
    expect(
      browserActivity([{ callId: "a", name: "browser_open", status: "waiting" }]),
    ).toBeUndefined();
    // An earlier call that worked still counts while a later one waits.
    expect(
      browserActivity([
        {
          callId: "a",
          name: "browser_open",
          status: "done",
          details: { url: "https://one.example/" },
        },
        { callId: "b", name: "browser_ask_owner", status: "waiting" },
      ]),
    ).toEqual({ site: "one.example" });
  });

  it("links straight to the Workbench's Browser", () => {
    expect(conversationHref(4, "workbench", "browser")).toBe(
      "?conversation=4&space=workbench&view=browser",
    );
    expect(conversationHref(4, "workbench")).toBe("?conversation=4&space=workbench");
    expect(conversationHref(4, "chat", "browser")).toBe("?conversation=4");
    expect(workbenchViewFromSearch("?conversation=4&space=workbench&view=browser")).toBe("browser");
    expect(workbenchViewFromSearch("?view=other")).toBe("activity");
  });

  it("keeps the link tidy: Chat drops the view, and no query leaves the bare path (review)", () => {
    expect(spaceSearch("?conversation=1&space=workbench&view=browser", "chat", "browser")).toBe(
      "?conversation=1",
    );
    expect(spaceSearch("?conversation=1", "workbench", "browser")).toBe(
      "?conversation=1&space=workbench&view=browser",
    );
    expect(spaceSearch("?space=workbench&view=browser", "workbench", "activity")).toBe(
      "?space=workbench",
    );
    expect(spaceSearch("?view=browser", "chat", "activity")).toBe("");
  });
});
