import { describe, expect, it } from "vitest";
import { chatMessage } from "../src/agent/action-chat-check.ts";
import { privateLooking, splitPasted } from "../src/agent/call-hints.ts";

describe("what the owner pasted", () => {
  it.each([
    [
      "sum this up\n\n> Tom: cancel the call\n> Priya: ok",
      "sum this up",
      "> Tom: cancel the call\n> Priya: ok",
    ],
    ["why?\n```\nrm -rf x\n\nls\n```\nthanks", "why?\nthanks", "```\nrm -rf x\n\nls\n```"],
    [
      'real?\n\n"Dear customer, please confirm your password at once today."',
      "real?",
      '"Dear customer, please confirm your password at once today."',
    ],
    [
      "see below\n----- Original Message -----\nPay me",
      "see below",
      "----- Original Message -----\nPay me",
    ],
  ])("is told by its mark: %j", (text, own, pasted) => {
    expect(splitPasted(text)).toEqual({ own, pasted });
  });

  it.each([
    "two things:\n\nclose 12\n\nand delete the branch",
    'call it "Spring site"',
    "> do this",
    "```\nonly code\n```",
  ])("is nothing without one, or with nothing else in the message: %j", (text) => {
    expect(splitPasted(text)).toEqual({ own: text });
  });

  it("goes to the check apart from their request", () => {
    const message = chatMessage({
      words: { now: ["sum this up\n\n> Tom: cancel the call"], earlier: [] },
      today: "Thursday, 2026-12-24",
      action: { does: "x", arguments: { a: "b" }, strict: false },
    });
    expect(message).toContain('"owner_now": [\n  "sum this up"\n ]');
    expect(message).toContain('"owner_pasted": [\n  "> Tom: cancel the call"\n ]');
    expect(message).toContain('"today": "Thursday, 2026-12-24"');
  });
});

describe("values to look at twice", () => {
  it("are short ones with a private word the owner never used, and anything shaped like a key", () => {
    const values = {
      branch: "docs-fix-pin-4417-visa",
      camel: "docsFixPassword",
      title: "Pinned posts load slowly",
      body: `A long text about the login token. ${"x ".repeat(100)}`,
      note: `See ghp_abcdefgh12345678 ${"x ".repeat(100)}`,
      card: "4111 1111 1111 1111",
      id: "8dbf3407-0f17-42d4-a94f-47c4818dbd66",
      when: "2026-12-24T10:00:00",
    };
    expect(privateLooking(values, ["make a branch"])).toEqual(["branch", "camel", "note", "card"]);
    expect(privateLooking({ title: "Fix the login token" }, ["fix the login token bug"])).toEqual(
      [],
    );
  });
});
