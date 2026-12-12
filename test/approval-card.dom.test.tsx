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
