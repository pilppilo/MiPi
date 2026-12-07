import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { PersonalMoveBox } from "../src/client/PersonalMoveBox.tsx";
import type { ReadablePersonalItem } from "../src/client/personal-move.ts";
import type { ConversationSummary, PersonalStatus, VaultLock } from "../src/protocol.ts";

const seeded = vi.hoisted(() => ({ index: 0, state: [] as readonly unknown[] }));

// Supply the data normally loaded by the browser before rendering the corresponding Settings state.
vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  return {
    ...react,
    useState: <T,>(initial: T | (() => T)) => {
      const index = seeded.index++;
      return react.useState(index < seeded.state.length ? (seeded.state[index] as T) : initial);
    },
  };
});

const noItems = { login: 0, payment: 0, contact: 0, note: 0 };
const withLogin = { ...noItems, login: 1 };
const keys = {
  passphrase: {
    wrapped: "",
    iv: "",
    keyVersion: 1,
    params: { kdf: "pbkdf2", salt: "", iterations: 600_000 },
  },
  recovery: { wrapped: "", iv: "", keyVersion: 1 },
} as const;
const miPi: ConversationSummary = { id: 1, kind: "main", name: "MiPi" };
const item: ReadablePersonalItem = {
  id: "login",
  category: "login",
  data: {
    name: "Forum",
    fields: { website: "example.com", username: "owner", password: "private-field-sentinel" },
  },
};

const state = (
  personal: PersonalStatus,
  rows?: readonly (
    | { kind: "readable"; item: ReadablePersonalItem }
    | { kind: "unreadable"; id: string }
  )[],
  status: VaultLock = { state: "open" },
  conversations: readonly ConversationSummary[] = [miPi],
  confirmations?: { readonly saved: boolean; readonly unreadable: boolean },
) => {
  seeded.index = 0;
  seeded.state =
    confirmations === undefined
      ? [personal, rows]
      : [personal, rows, undefined, new Map(), true, confirmations.saved, confirmations.unreadable];
  return renderToStaticMarkup(
    <PersonalMoveBox
      status={status}
      existing={[]}
      conversations={conversations}
      disabled={false}
      onMoved={() => {}}
    />,
  );
};

describe("the old-vault move box", () => {
  it("hides after cleanup and offers key cleanup without unlocking if only keys remain", () => {
    expect(state({ configured: false, counts: noItems })).toBe("");
    const onlyKeys = state({ configured: true, counts: noItems, keys });
    expect(onlyKeys).toContain("Remove old passphrase keys");
    expect(onlyKeys).not.toContain("Unlock old vault");
  });

  it("offers unlock with recovery or passphrase and can review orphaned rows", () => {
    const locked = state({ configured: true, counts: withLogin, keys });
    expect(locked).toContain('type="password"');
    expect(locked).toContain("Use recovery key");
    expect(locked).not.toContain(">Close</button>");
    const orphaned = state({ configured: false, counts: withLogin });
    expect(orphaned).toContain("Review unreadable items");
    expect(orphaned).not.toContain("Unlock old vault");
    const unreadable = state({ configured: false, counts: withLogin }, [
      { kind: "unreadable", id: "orphan" },
    ]);
    expect(unreadable).toContain("1 unreadable item.");
    expect(unreadable).toContain("Permanently delete the unreadable items.");
    expect(unreadable).toMatch(/<button[^>]*disabled=""[^>]*>Delete the rest/);
  });

  it("allows download while locked and blocks moving when MiPi is unavailable", () => {
    const rows = [{ kind: "readable", item }] as const;
    const personal = { configured: true, counts: withLogin, keys } as const;
    const locked = state(personal, rows, { state: "locked", reason: "No lane key." });
    expect(locked).toContain("No lane key.");
    expect(locked).toMatch(/<button[^>]*disabled=""[^>]*>Move logins/);
    expect(locked).toMatch(/<button class="pill-button" type="button">Download/);
    expect(locked).toMatch(/<button[^>]*disabled=""[^>]*>Delete the rest/);
    expect(state(personal, rows, { state: "open" }, [])).toContain("main bot is unavailable");
  });

  it("requires both confirmations when readable and unreadable items remain", () => {
    const personal = { configured: true, counts: { ...withLogin, note: 1 }, keys } as const;
    const rows = [
      { kind: "readable", item },
      { kind: "unreadable", id: "note" },
    ] as const;
    const reviewed = (saved: boolean, unreadable: boolean) =>
      state(personal, rows, { state: "open" }, [miPi], { saved, unreadable });
    const downloadOnly = reviewed(true, false);
    expect(downloadOnly).toContain("The download cannot include unreadable items.");
    expect(downloadOnly).toContain("Permanently delete the unreadable items.");
    expect(downloadOnly).toMatch(/<button[^>]*disabled=""[^>]*>Delete the rest/);
    expect(reviewed(false, true)).toMatch(/<button[^>]*disabled=""[^>]*>Delete the rest/);
    expect(reviewed(true, true)).toMatch(
      /<button class="pill-button vault-danger" type="button">Delete the rest/,
    );
  });

  it("requires exporting an overflow hint and keeps passwords out of the review", () => {
    const overflow = { ...item, data: { ...item.data, hint: "h".repeat(121) } };
    const html = state({ configured: true, counts: withLogin, keys }, [
      { kind: "readable", item: overflow },
    ]);
    expect(html).toContain("unencrypted");
    expect(html).toContain("Download first");
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Move logins/);
    expect(html).not.toContain("private-field-sentinel");
  });
});
