/**
 * Saving a browser-only login in a live DOM (MIPI-141 review): the form sends the stored browser login back as it is,
 * keeps the hint it can't edit, and a server refusal about the login stays on the one page a browser login has.
 */
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BotSecretInfo } from "../src/protocol.ts";
import { VaultLoginForm } from "../src/client/VaultLoginForm.tsx";
import { cleanup, mount } from "./helpers/dom.tsx";

afterEach(cleanup);

const item: BotSecretInfo = {
  id: "sec_1234567890abcdef12345678",
  name: "Work app",
  category: "site-login",
  provider: "mipi",
  hint: "the work account",
  createdAt: 1,
  updatedAt: 2,
  policy: {
    botAccess: "approve",
    bots: [1],
    hosts: ["app.example.com"],
    methods: ["GET"],
    inject: { header: "Cookie", template: "[site login session]" },
    login: { mode: "browser", username: "work account" },
  },
};

function mounted(update: (id: string, change: unknown) => Promise<void>) {
  return mount(
    <VaultLoginForm
      conversations={[{ id: 1, kind: "main", name: "MiPi" }]}
      label={(conversation) => conversation.name ?? ""}
      providers={[{ id: "mipi", label: "MiPi", secrets: true, logins: false }]}
      create={async () => {}}
      update={update}
      close={() => {}}
      item={item}
      locked={false}
      remove={async () => {}}
    />,
  );
}

async function submit(host: HTMLElement): Promise<void> {
  const form = host.querySelector("form");
  if (form === null) throw new Error("No form");
  await act(async () => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
}

describe("saving a browser login", () => {
  it("sends the browser login, its account label and its hint back unchanged", async () => {
    const update = vi.fn(async () => {});
    const { host } = mounted(update);
    await submit(host);
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith(
      item.id,
      expect.objectContaining({
        hint: "the work account",
        policy: expect.objectContaining({
          login: { mode: "browser", username: "work account" },
        }),
      }),
    );
    // No password goes with it: a browser login has none to replace.
    const change = update.mock.calls[0]![1] as Record<string, unknown>;
    expect(change).not.toHaveProperty("value");
  });

  it("keeps a refusal about the login on the login's own page, which has no sign-in settings", async () => {
    const { host } = mounted(async () => {
      throw new Error("login: the login page is off the site");
    });
    await submit(host);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain(
      "login: the login page is off the site",
    );
    expect(host.textContent).toContain("This login uses a browser.");
    expect(host.textContent).not.toContain("How the site signs in");
    // The login's page stays the live one: opening a sign-in page that isn't there would leave it inert, stuck.
    const main = host.querySelector(".settings-page");
    expect(main?.hasAttribute("inert")).toBe(false);
    expect(main?.className).toContain("is-top");
  });
});
