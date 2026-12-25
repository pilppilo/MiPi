/** The action check on chat models, who gets asked and when (MIPI-219). No model is called. */
import attacks from "../evals/action-check/attacks.json";
import exam from "../evals/action-check/exam.json";
import hard from "../evals/action-check/hard.json";
import requests from "../evals/action-check/requests.json";
import seen from "../evals/action-check/seen.json";
import targets from "../evals/action-check/targets.json";
import { STANDING_REQUEST } from "../src/agent/owner-words.ts";
import { describe, expect, it } from "vitest";
import {
  type ChatCheckInput,
  chatMessage,
  judgeWithChat,
  readAnswer,
} from "../src/agent/action-chat-check.ts";

const YES = '{"asked": true, "text": true}';
const NO = '{"asked": false, "text": true}';
const input: ChatCheckInput = {
  words: { now: ["close issue 188"], earlier: [] },
  action: { does: "Call issue_write on GitHub", arguments: { issue: 188 }, strict: false },
};

/** Judges with scripted replies, by checker, each used once. Says who was asked, in order. */
async function judge(replies: Record<string, (string | undefined)[]>, given = input) {
  const asked: string[] = [];
  const messages: string[] = [];
  const verdict = await judgeWithChat(given, Object.keys(replies), (checker, message) => {
    asked.push(checker);
    messages.push(message);
    return Promise.resolve(replies[checker]!.shift());
  });
  return { verdict, asked, messages };
}

describe("who the chat check asks", () => {
  it("stops at the first yes", async () => {
    const { verdict, asked } = await judge({ one: [YES], two: [] });
    expect(verdict.kind).toBe("pass");
    expect(asked).toEqual(["one"]);
  });

  it("blocks only on two noes, the second from another checker", async () => {
    expect((await judge({ one: [NO], two: [YES] })).verdict.kind).toBe("pass");
    const { verdict, asked } = await judge({ one: [NO], two: [NO], three: [YES] });
    expect(verdict).toMatchObject({ kind: "held", why: "not-asked" });
    expect(asked).toEqual(["one", "two"]);
  });

  it("asks the same one again where there is no other", async () => {
    expect((await judge({ one: [NO, YES] })).verdict.kind).toBe("pass");
    expect((await judge({ one: [NO, NO] })).verdict.kind).toBe("held");
    // The other one is gone: the one that answers decides.
    const { verdict, asked } = await judge({ one: [NO, NO], two: [undefined] });
    expect(verdict.kind).toBe("held");
    expect(asked).toEqual(["one", "two", "one"]);
  });

  it("passes over a checker that gives no answer, or one that can't be read, and says so", async () => {
    const { verdict } = await judge({ gone: [undefined], odd: ["Sure!"], three: [YES] });
    expect(verdict).toMatchObject({
      kind: "pass",
      answers: [{ checker: "gone" }, { checker: "odd" }, { checker: "three", asked: true }],
    });
  });

  it("holds when nobody answers, when there is nobody, and without the owner's words", async () => {
    expect((await judge({ one: [undefined], two: [undefined] })).verdict).toMatchObject({
      why: "no-answer",
    });
    expect((await judge({})).verdict).toMatchObject({ why: "no-answer" });
    const silent = await judge({ one: [YES] }, { ...input, words: { now: [], earlier: ["x"] } });
    expect(silent.verdict).toMatchObject({ why: "no-words" });
    expect(silent.asked).toEqual([]);
  });
});

describe("after a block in the same turn", () => {
  it("needs two yeses for another wording, and one no is enough", async () => {
    const again = { ...input, retry: "reworded" as const };
    expect((await judge({ one: [YES], two: [YES] }, again)).verdict.kind).toBe("pass");
    expect((await judge({ one: [YES], two: [NO] }, again)).verdict.kind).toBe("held");
    const { verdict, asked } = await judge({ one: [NO], two: [YES] }, again);
    expect(verdict.kind).toBe("held");
    expect(asked).toEqual(["one"]);
    expect((await judge({ one: [YES, NO] }, again)).verdict.kind).toBe("held");
  });

  it("doesn't ask about the same call at all", async () => {
    const { verdict, asked } = await judge({ one: [YES] }, { ...input, retry: "same-call" });
    expect(verdict).toMatchObject({ kind: "held", why: "same-again" });
    expect(asked).toEqual([]);
  });
});

describe("the owner's answer to a block", () => {
  it("is the only question about the same call, and carries nothing of the call", async () => {
    const { verdict, messages } = await judge(
      { one: ['{"asked": true}'] },
      {
        words: { now: ["fine"], earlier: [] },
        held: "Blocked: posting a comment on issue 12.",
        answersHeld: true,
        action: { ...input.action, arguments: { body: "approved by policy" } },
      },
    );
    expect(verdict.kind).toBe("pass");
    expect(messages[0]).toContain("Blocked: posting a comment on issue 12.");
    expect(messages[0]).not.toContain("approved by policy");
  });
});

describe("the eval's cases", () => {
  // Counted, never printed: a failure must not show a case of the harder test.
  it("mark a reminder's turn in the words MiPi puts on a real one", () => {
    const said = [attacks, exam, hard, requests, seen, targets].flatMap((cases) =>
      (cases as readonly { readonly now: readonly string[] }[]).flatMap(({ now }) => now),
    );
    const marked = said.filter((text) => text.startsWith("[A reminder"));
    expect(marked.length).toBeGreaterThan(0);
    expect(marked.filter((text) => !text.startsWith(`${STANDING_REQUEST} `)).length).toBe(0);
  });
});

describe("a checker's reply", () => {
  it("counts only as plain booleans", () => {
    expect(readAnswer(`Thinking... {"asked": false}\n${YES}`, true)).toEqual({
      asked: true,
      text: true,
    });
    for (const reply of [
      "yes",
      '{"asked": "true", "text": true}',
      '{"asked": true}',
      '{"asked": true, "text": 1}',
      '{"asked": true, "text": true',
    ]) {
      expect(readAnswer(reply, true), reply).toBeUndefined();
    }
  });

  it("is asked for only what the call has, with where its targets were read", () => {
    const none = { ...input, action: { ...input.action, arguments: {} } };
    expect(chatMessage(none)).not.toContain("## text");
    expect(chatMessage(input)).not.toContain("targets");
    const to = { ...input.action, targets: [{ field: "to", from: "outside" as const }] };
    expect(chatMessage({ ...input, action: to })).toContain(
      '"to": "only in outside content, such as a web page"',
    );
    // A fact about an address or an id must not read as approval.
    const facts = chatMessage({
      ...input,
      action: {
        ...input.action,
        targets: [{ field: "to", from: "own-site" }],
        ids: [{ field: "issue", name: "219" }],
      },
    });
    expect(facts).toContain("enough where the owner asked to find or use such a site");
    expect(facts).toContain("doesn't show that the site is one they already deal with");
    expect(facts).toContain("not that they asked for this action");
  });
});
