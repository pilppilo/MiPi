/** The list of what waits for the owner's yes, in a live DOM (MIPI-201). */
import { afterEach, describe, expect, it, vi } from "vitest";
import { HeldList } from "../src/client/HeldList.tsx";
import { type AgentHeldAction, InvalidClientCommand, parseClientCommand } from "../src/protocol.ts";
import { cleanup, click, mount } from "./helpers/dom.tsx";

afterEach(cleanup);

const item = (number: number, more: Partial<AgentHeldAction> = {}): AgentHeldAction => ({
  id: String(number + 10),
  conversationId: 4,
  number,
  tool: "plug_call",
  summary: `Call post on Board ${number}`,
  reason: "post is set to Ask first.",
  arguments: `{"text":"whole text ${number}"}`,
  expiresAt: Date.now() + 60_000,
  ...more,
});

const button = (name: string): HTMLButtonElement => {
  const found = [...document.querySelectorAll("button")].find(
    (one) => (one.getAttribute("aria-label") ?? one.textContent?.trim()) === name,
  );
  if (found === undefined) throw new Error(`No button ${name}`);
  return found;
};

describe("the list of what waits for a yes", () => {
  it("shows every call in full, and answers all of them or one", async () => {
    const onAnswer = vi.fn(async () => ({ ok: true }) as const);
    mount(<HeldList items={[item(1), item(2)]} disabled={false} onAnswer={onAnswer} />);
    expect(document.querySelector("h3")?.textContent).toBe("Not done yet");
    expect(document.body.textContent).toContain("whole text 1");
    expect(document.body.textContent).toContain("post is set to Ask first.");
    click(button("Yes, do all 2"));
    expect(onAnswer).toHaveBeenLastCalledWith(["11", "12"], "approve");
    await vi.waitFor(() => expect(button("Yes to 2").disabled).toBe(false));
    click(button("Yes to 2"));
    expect(onAnswer).toHaveBeenLastCalledWith(["12"], "approve");
    await vi.waitFor(() => expect(button("No to 1").disabled).toBe(false));
    click(button("No to 1"));
    expect(onAnswer).toHaveBeenLastCalledWith(["11"], "deny");
  });

  it("offers one yes for one call, none for one that runs, and says why it was refused", async () => {
    const onAnswer = vi.fn(async () => ({ ok: false, message: "It no longer waits." }) as const);
    mount(<HeldList items={[item(1)]} disabled={false} onAnswer={onAnswer} />);
    click(button("Yes, do it"));
    await vi.waitFor(() => expect(document.body.textContent).toContain("It no longer waits."));
    cleanup();
    mount(<HeldList items={[item(1, { running: true })]} disabled={false} onAnswer={onAnswer} />);
    expect(document.querySelector("h3")?.textContent).toBe("Doing it now");
    expect(document.querySelectorAll("button")).toHaveLength(0);
  });
});

describe("the answer on the wire", () => {
  const parse = (fields: Record<string, unknown>) =>
    parseClientCommand(JSON.stringify({ type: "held.answer", requestId: "r", ...fields }));

  it("names what it answers, once each, and refuses anything else", () => {
    expect(parse({ ids: ["1", "1", "2"], decision: "approve" })).toEqual({
      type: "held.answer",
      requestId: "r",
      ids: ["1", "2"],
      decision: "approve",
    });
    for (const bad of [
      { ids: [], decision: "approve" },
      { ids: ["x"], decision: "approve" },
      { ids: "1", decision: "approve" },
      { ids: ["1"], decision: "maybe" },
    ]) {
      expect(() => parse(bad)).toThrow(InvalidClientCommand);
    }
  });
});
