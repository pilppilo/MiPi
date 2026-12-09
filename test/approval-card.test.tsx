import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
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
});
