/**
 * The chat's "needs you" card in a live DOM (MIPI-118): Done answers it from the chat, as the Browser's Done does, so
 * the owner who came back to the chat after the step isn't left with only Cancel.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApprovalCard } from "../src/client/ApprovalCard.tsx";
import type { ApprovalSummary } from "../src/protocol.ts";
import { cleanup, click, mount } from "./helpers/dom.tsx";

afterEach(cleanup);

const needsYou: ApprovalSummary = {
  id: "41",
  conversationId: 4,
  tool: "browser_ask_owner",
  summary: "Do a step in the browser: sign in to GitHub",
  reason: "MiPi can't do this step itself.",
  arguments: "{}",
  browserRequest: { kind: "takeover", site: "github.com", reason: "sign in to GitHub" },
};

const button = (text: string): HTMLButtonElement => {
  const found = [...document.querySelectorAll("button")].find(
    (one) => one.textContent?.trim() === text,
  );
  if (found === undefined) throw new Error(`No button ${text}`);
  return found;
};

describe("a card with options (MIPI-153)", () => {
  const card: ApprovalSummary = {
    id: "42",
    conversationId: 4,
    tool: "bash",
    summary: "Change files and run commands on Desk PC (0123abcd)",
    reason: "Folders: /home/me/src/app.",
    arguments: "{}",
    choice: {
      label: "For how long",
      options: [
        { id: "15m", label: "15 minutes" },
        { id: "1h", label: "1 hour" },
      ],
    },
  };

  it("starts on the first option, sends the one picked with a yes, and none with a no", () => {
    const onDecide = vi.fn(async () => ({ ok: true }) as const);
    mount(<ApprovalCard approval={card} disabled={false} onDecide={onDecide} />);
    expect(document.querySelector("h3")?.textContent).toBe("A bot wants to run commands");
    expect(document.querySelector('[role="radiogroup"]')?.getAttribute("aria-label")).toBe(
      "For how long",
    );
    expect(button("15 minutes").getAttribute("aria-checked")).toBe("true");
    click(button("1 hour"));
    expect(button("1 hour").getAttribute("aria-checked")).toBe("true");
    click(button("Approve"));
    expect(onDecide).toHaveBeenLastCalledWith("approve", "", "1h");

    cleanup();
    mount(<ApprovalCard approval={card} disabled={false} onDecide={onDecide} />);
    click(button("Approve"));
    expect(onDecide).toHaveBeenLastCalledWith("approve", "", "15m");

    cleanup();
    mount(<ApprovalCard approval={card} disabled={false} onDecide={onDecide} />);
    click(button("Deny"));
    expect(onDecide).toHaveBeenLastCalledWith("deny", "");
  });
});

describe("the needs-you card in the chat", () => {
  it("answers Done with approve and Cancel with deny", async () => {
    const onDecide = vi.fn(async () => ({ ok: true }) as const);
    mount(<ApprovalCard approval={needsYou} disabled={false} onDecide={onDecide} />);
    click(button("Done"));
    expect(onDecide).toHaveBeenLastCalledWith("approve", "");
    // One answer at a time: the card waits for the agent.
    expect(button("Finishing…").disabled).toBe(true);
    expect(button("Cancel").disabled).toBe(true);

    cleanup();
    mount(<ApprovalCard approval={needsYou} disabled={false} onDecide={onDecide} />);
    click(button("Cancel"));
    expect(onDecide).toHaveBeenLastCalledWith("deny", "");
  });

  it("shows why Done was refused, and lets the owner try again", async () => {
    const onDecide = vi.fn(async () => ({
      ok: false as const,
      message: "That approval was already answered or has ended.",
    }));
    mount(<ApprovalCard approval={needsYou} disabled={false} onDecide={onDecide} />);
    click(button("Done"));
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain("already answered or has ended"),
    );
    expect(button("Done").disabled).toBe(false);
  });
});
