import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BROWSER_ENABLE_LOCK_REASON } from "../src/lib/browser.ts";
import { ApprovalCard } from "../src/client/ApprovalCard.tsx";

const approval = {
  id: "1",
  conversationId: 9,
  tool: "remember",
  summary: "Save the lesson: water the basil on Sundays",
  reason: "This turn read a web page.",
  arguments: '{"text":"water the basil"}',
};

/** MIPI-130: an approval card in chat and the Workbench. */
describe("the approval card", () => {
  it("says who wants what, quotes it, and asks with Deny and Approve", () => {
    const html = renderToStaticMarkup(
      <ApprovalCard
        approval={approval}
        disabled={false}
        where="for a side chat"
        botLabel={(id) => (id === 9 ? "Reader" : undefined)}
        onDecide={async () => ({ ok: true })}
      />,
    );
    expect(html).toContain("ui-dot--waiting");
    expect(html).toMatch(/<h3 id="[^"]+">Reader wants to remember<\/h3>/);
    expect(html).toContain(
      '<p class="approval-summary">Save the lesson: water the basil on Sundays</p>',
    );
    // Details names the tool and the chat, and opens the arguments.
    expect(html).toMatch(
      /aria-expanded="false"[^>]*>.*Details.*title="remember">Remember<\/span> · for a side chat/,
    );
    expect(html).toMatch(/<pre id="[^"]+" class="approval-arguments" hidden="">/);
    expect(html).toContain('placeholder="Add a note for Reader (optional)"');
    expect(html.indexOf(">Deny<")).toBeLessThan(html.indexOf(">Approve<"));
  });

  it("has no Details to open when there are no arguments", () => {
    const html = renderToStaticMarkup(
      <ApprovalCard
        approval={{ ...approval, arguments: "{}" }}
        disabled
        onDecide={async () => ({ ok: true })}
      />,
    );
    expect(html).toContain("A bot wants to remember");
    expect(html).not.toContain("aria-expanded");
    expect(html).toMatch(/disabled=""[^>]*><span class="ui-pill-text">Approve</);
  });

  it("shows a needs-you card with the site, Cancel, Done and Open Browser (MIPI-118)", () => {
    const html = renderToStaticMarkup(
      <ApprovalCard
        approval={{
          ...approval,
          tool: "browser_ask_owner",
          browserRequest: {
            kind: "takeover",
            site: "accounts.example.com",
            reason: "enter the code",
          },
        }}
        disabled={false}
        botLabel={() => "MiPi"}
        onDecide={async () => ({ ok: true })}
        onOpenBrowser={() => {}}
      />,
    );
    expect(html).toContain("MiPi needs you in the browser on accounts.example.com");
    expect(html).toContain("enter the code");
    expect(html).toContain(">Cancel<");
    // Done here too: back in the chat after the step, the owner finishes it without going back to the Browser.
    expect(html.indexOf(">Cancel<")).toBeLessThan(html.indexOf(">Done<"));
    expect(html.indexOf(">Done<")).toBeLessThan(html.indexOf(">Open Browser<"));
    expect(html).toContain("then tap Done, here or in the Browser");
    expect(html).not.toContain(">Approve<");
  });

  it("asks to turn the browser on with Keep off and Turn on (MIPI-118 PR 3c)", () => {
    const html = renderToStaticMarkup(
      <ApprovalCard
        approval={{
          ...approval,
          tool: "browser_open",
          summary: "Turn on the browser to open example.com/.",
          browserRequest: {
            kind: "enable",
            backendId: "sandbox",
            backendLabel: "Cloud browser",
            hoursPerMonth: 50,
          },
        }}
        disabled={false}
        botLabel={() => "MiPi"}
        onDecide={async () => ({ ok: true })}
      />,
    );
    expect(html).toContain("MiPi wants to turn on the browser");
    expect(html).toContain("Turn on the browser to open example.com/.");
    expect(html).toContain("50");
    expect(html.indexOf(">Keep off<")).toBeLessThan(html.indexOf(">Turn on<"));
    // No private data in the chat: no lock warning.
    expect(html).not.toContain("This chat holds data read with a vault secret");
  });

  it("shows the egress lock's warning whole on a turn-on card, from the request (review)", () => {
    const html = renderToStaticMarkup(
      <ApprovalCard
        approval={{
          ...approval,
          tool: "browser_open",
          summary: "Turn on the browser to open example.com/.",
          browserRequest: {
            kind: "enable",
            backendId: "sandbox",
            backendLabel: "Cloud browser",
            hoursPerMonth: 50,
            lockedFrom: "api.example.com and 2 more",
          },
        }}
        disabled={false}
        onDecide={async () => ({ ok: true })}
      />,
    );
    expect(html.replaceAll("&#x27;", "'")).toContain(
      `This chat holds private data from api.example.com and 2 more. ${BROWSER_ENABLE_LOCK_REASON}`,
    );
  });

  it("lets the owner read the whole step on a turn-on card: the query, all the typed text (review)", () => {
    const html = renderToStaticMarkup(
      <ApprovalCard
        approval={{
          ...approval,
          tool: "browser_open",
          summary: "Turn on the browser to open example.com/search (with a query).",
          arguments: '{\n  "url": "https://example.com/search?q=order-12345"\n}',
          browserRequest: {
            kind: "enable",
            backendId: "sandbox",
            backendLabel: "Cloud browser",
            hoursPerMonth: 50,
          },
        }}
        disabled={false}
        onDecide={async () => ({ ok: true })}
      />,
    );
    expect(html).toMatch(/aria-expanded="false"[^>]*>.*Details/);
    expect(html).toContain("q=order-12345");
    expect(html).toMatch(/<pre id="[^"]+" class="approval-arguments" hidden="">/);
  });
});
