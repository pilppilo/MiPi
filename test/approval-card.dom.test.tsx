/**
 * The chat's "needs you" card in a live DOM (MIPI-118): Done answers it from the chat, as the Browser's Done does, so
 * the owner who came back to the chat after the step isn't left with only Cancel.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { ApprovalCard } from "../src/client/ApprovalCard.tsx";
import { computerReason } from "../src/client/computer-reason.ts";
import { vaultApi } from "../src/client/vault-api.ts";
import type { ApprovalSummary, MissingSecretRequest } from "../src/protocol.ts";
import { cleanup, click, mount, type } from "./helpers/dom.tsx";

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

const RISK =
  "This chat won't ask again there until the time is up. Commands run with your full permissions.";

describe("a card with options (MIPI-153)", () => {
  const card: ApprovalSummary = {
    id: "42",
    conversationId: 4,
    tool: "bash",
    summary: "Change files and run commands on Desk PC (0123abcd)",
    reasonCode: "no-grant",
    reason: `Folders: /home/me/src/app. ${RISK}`,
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
    expect(document.querySelector("h3")?.textContent).toBe("Let a bot use your computer?");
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

describe("a PC's card (MIPI-228)", () => {
  it("keeps the PC, its folders, the time and the full-permissions warning in view", () => {
    mount(
      <ApprovalCard
        approval={{
          id: "42",
          conversationId: 4,
          tool: "bash",
          summary: "Change files and run commands on Desk PC (0123abcd)",
          reasonCode: "no-grant",
          reason: `This chat read outside content. Folders: /home/me/a. b, /srv. ${RISK}`,
          arguments: "{}",
          choice: { label: "For how long", options: [{ id: "15m", label: "15 minutes" }] },
        }}
        disabled={false}
        botLabel={() => "Code"}
        onDecide={async () => ({ ok: true })}
      />,
    );
    expect(document.querySelector("h3")?.textContent).toBe("Let Code use your computer?");
    expect(document.body.textContent).toContain("on Desk PC (0123abcd)");
    expect(document.querySelector("code")?.textContent).toBe("/home/me/a. b, /srv");
    expect(document.querySelector(".approval-warning")?.textContent).toBe(
      `This chat read outside content. ${RISK}`,
    );
    expect(document.querySelector("[hidden]")).toBeNull();
  });

  it("keeps a reason it can't read whole", () => {
    expect(computerReason("Something new.")).toEqual({
      folders: undefined,
      risk: "Something new.",
    });
  });
});

describe("a missing key's card (MIPI-228)", () => {
  const card = (request: Partial<MissingSecretRequest> = {}): ApprovalSummary => ({
    id: "50",
    conversationId: 4,
    tool: "vault_request_secret",
    summary: "",
    reason: "",
    arguments: "{}",
    secretRequest: {
      kind: "secret",
      purpose: "Read the orders",
      botId: 4,
      host: "api.example.com",
      methods: ["GET"],
      readOnly: true,
      untrustedRun: false,
      notFromOwner: false,
      ...request,
    },
  });
  const show = (request?: Partial<MissingSecretRequest>) => {
    const answer = vi.spyOn(vaultApi, "answerSecretRequest").mockResolvedValue({} as never);
    mount(
      <ApprovalCard
        approval={card(request)}
        disabled={false}
        botLabel={() => "Code"}
        onDecide={async () => ({ ok: true })}
      />,
    );
    return answer;
  };
  const input = (name: string) =>
    document.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
  const row = (label: string) =>
    [...document.querySelectorAll<HTMLElement>(".approval-row")].find((one) =>
      one.textContent?.startsWith(label),
    )!;
  afterEach(() => vi.restoreAllMocks());

  it("shows a port and paths from the request beside the site, and sends them", async () => {
    const answer = show({ port: 8443, paths: ["/v1", "/v2"] });
    expect([...row("Only for").querySelectorAll("code")].map((one) => one.textContent)).toEqual([
      "api.example.com:8443/v1",
      "api.example.com:8443/v2",
    ]);
    type(input("value"), "a-long-enough-key");
    await act(async () => button("Save and continue").form!.requestSubmit());
    expect(answer).toHaveBeenCalledExactlyOnceWith("50", {
      action: "save_and_continue",
      secret: {
        category: "token",
        name: "api.example.com",
        value: "a-long-enough-key",
        policy: {
          bots: [4],
          hosts: ["api.example.com"],
          methods: ["GET"],
          botAccess: "first-use",
          inject: { header: "Authorization", template: "Bearer {}" },
          port: 8443,
          paths: ["/v1", "/v2"],
        },
      },
    });
  });

  it("locks only when Save locked is pressed: Enter, the form's first send button, continues", async () => {
    const answer = show();
    expect(document.querySelector('form [type="submit"]')?.textContent).toBe("Save and continue");
    // Pressed with no key: refused by the form, and not remembered for the next send.
    click(button("Save locked"));
    expect(answer).not.toHaveBeenCalled();
    type(input("value"), "a-long-enough-key");
    await act(async () => button("Save and continue").form!.requestSubmit());
    expect(answer.mock.calls[0]?.[1].action).toBe("save_and_continue");
    cleanup();
    answer.mockClear();
    show();
    type(input("value"), "a-long-enough-key");
    await act(async () => button("Save locked").click());
    expect(answer.mock.calls[0]?.[1].action).toBe("save_locked");
  });

  it("opens More for a field that is wrong there, but not while the key itself is missing", async () => {
    show();
    const name = input("name");
    type(name, "");
    const more = () => row("More").getAttribute("aria-expanded");
    act(() => void document.querySelector("form")!.reportValidity());
    expect(more()).toBe("false");
    type(input("value"), "a-long-enough-key");
    act(() => void document.querySelector("form")!.reportValidity());
    expect(more()).toBe("true");
  });

  it("warns about an address with international characters", () => {
    show({ host: "xn--bcher-kva.example" });
    expect(document.querySelector(".approval-warning")?.textContent).toContain(
      "international characters",
    );
    cleanup();
    show();
    expect(document.querySelector(".approval-warning")).toBeNull();
  });

  it("opens the part that holds what is wrong", async () => {
    const answer = show();
    type(input("value"), "a-long-enough-key");
    const more = () => row("More").getAttribute("aria-expanded");
    expect(more()).toBe("false");
    click(row("It can"));
    click(document.querySelector('.approval-check input[type="checkbox"]')!);
    click(row("More"));
    expect(row("It can").getAttribute("aria-expanded")).toBe("false");
    await act(async () => button("Save and continue").form!.requestSubmit());
    expect(row("It can").getAttribute("aria-expanded")).toBe("true");
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Select a method");
    expect(answer).not.toHaveBeenCalled();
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
