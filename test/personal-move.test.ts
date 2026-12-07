import { describe, expect, it } from "vitest";
import {
  personalDownload,
  planPersonalMoves,
  type ReadablePersonalItem,
} from "../src/client/personal-move.ts";
import { MAX_HINT, MAX_NAME, MAX_SECRET_LENGTH, type BotSecretInfo } from "../src/protocol.ts";

function login(
  fields: ReadablePersonalItem["data"]["fields"] = {},
  name = "",
  hint?: string,
): ReadablePersonalItem {
  return {
    id: "legacy",
    category: "login",
    data: {
      name,
      ...(hint === undefined ? {} : { hint }),
      fields: {
        website: "https://www.example.com/some/path",
        username: "owner",
        password: "p",
        ...fields,
      },
    },
  };
}

const plan = (item: ReadablePersonalItem) => planPersonalMoves([item], [], [1])[0];

describe("planning personal vault moves", () => {
  it.each([
    "",
    "bad host",
    "https://",
    "localhost",
    "server",
    "service.internal",
    "127.1",
    "10.0.0.1",
    "192.168.1.1",
    "8.8.8.8",
    "http://[::1]",
    "https://user:password@example.com",
  ])("keeps a login with an unusable website for download (%s)", (website) => {
    expect(plan(login({ website }))).toMatchObject({
      kind: "download",
      reason: expect.stringMatching(/public host/),
    });
  });

  it.each(["", "   ", "u".repeat(257), "a\nb", "a\u007fb"])(
    "validates the original username before moving",
    (username) => {
      expect(plan(login({ username }))).toMatchObject({
        kind: "download",
        reason: expect.stringMatching(/username/),
      });
    },
  );

  it.each(["", "a\nb", "a\rb", "a\0b", "p".repeat(MAX_SECRET_LENGTH + 1)])(
    "validates the original password before moving",
    (password) => {
      expect(plan(login({ password }))).toMatchObject({ kind: "download" });
    },
  );

  it("uses the Login defaults and offers it to MiPi with GET and Ask on first use", () => {
    expect(plan(login({}, " ", "Work"))).toMatchObject({
      kind: "move",
      needsDownload: false,
      login: {
        category: "site-login",
        name: "www.example.com",
        hint: "Work",
        value: "p",
        policy: {
          botAccess: "first-use",
          bots: [1],
          hosts: ["www.example.com"],
          methods: ["GET"],
          inject: { header: "Cookie", template: "[site login session]" },
          login: {
            username: "owner",
            usernameField: "username",
            passwordField: "password",
            page: "https://www.example.com/login",
            action: "https://www.example.com/login",
          },
        },
      },
    });
    expect(planPersonalMoves([login()], [], [])).toMatchObject([{ kind: "download" }]);
  });

  it.each(["https://forum.example.com:8443/login", "forum.example.com:8443"])(
    "keeps an explicit non-default HTTPS port (%s)",
    (website) => {
      expect(plan(login({ website }))).toMatchObject({
        kind: "move",
        login: {
          policy: {
            hosts: ["forum.example.com"],
            port: 8443,
            login: {
              page: "https://forum.example.com:8443/login",
              action: "https://forum.example.com:8443/login",
            },
          },
        },
      });
    },
  );

  it("makes names unique across site variants and the batch without clipping suffixes", () => {
    const base = "a".repeat(MAX_NAME);
    const existing: BotSecretInfo = {
      id: "existing",
      name: base.toUpperCase(),
      createdAt: 1,
      updatedAt: 1,
      category: "site-login",
      provider: "mipi",
      policy: {
        botAccess: "first-use",
        bots: [1],
        hosts: ["old.example.com"],
        methods: ["GET"],
        inject: { header: "Cookie", template: "[site login session]" },
        login: {
          username: "other",
          action: "https://old.example.com/login",
          usernameField: "username",
          passwordField: "password",
        },
      },
    };
    const batch = [
      login({ website: "example.com" }, base + "extra"),
      { ...login({ website: "www.example.com" }, base), id: "second" },
      { ...login({ website: "different.example.net" }, base + "extra"), id: "third" },
    ];
    const planned = planPersonalMoves(batch, [existing], [1]);
    expect(
      planned.map((entry) => (entry.kind === "move" ? entry.login.name : entry.reason)),
    ).toEqual([base.slice(0, -4) + " (2)", base.slice(0, -4) + " (3)", base]);
  });

  it("preserves overflow hints and non-login fields in the unencrypted export", () => {
    const short = "a".repeat(MAX_HINT);
    const long = short + "b";
    const saved = login({}, "Example", long);
    const note: ReadablePersonalItem = {
      id: "note",
      category: "note",
      data: { name: "Note", fields: { note: "original" } },
    };
    const plans = planPersonalMoves([saved, note], [], [1]);
    expect(plans[0]).toMatchObject({ kind: "move", needsDownload: true });
    if (plans[0]?.kind !== "move") throw new Error("Login should be movable");
    expect(plans[0].login).not.toHaveProperty("hint");
    expect(plans[1]).toMatchObject({ kind: "download" });
    expect(plan(login({}, "Example", short))).toMatchObject({ kind: "move", needsDownload: false });
    expect(JSON.parse(personalDownload([saved, note]))).toEqual([
      { category: "login", ...saved.data },
      { category: "note", ...note.data },
    ]);
  });
});
