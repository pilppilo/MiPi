/** A code block's Copy in a live DOM (MIPI-216): what it copies, what it says, and for how long. */
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Markdown } from "../src/client/Markdown.tsx";
import { cleanup, mount } from "./helpers/dom.tsx";

const status = (at: number) => document.querySelectorAll('[role="status"]')[at]?.textContent;
const label = (at: number) =>
  document.querySelectorAll('[aria-label="Copy code"]')[at]?.textContent;
const pressCopy = (at: number) =>
  act(async () => {
    document.querySelectorAll<HTMLButtonElement>('[aria-label="Copy code"]')[at]!.click();
  });
const wait = (ms: number) => act(async () => vi.advanceTimersByTime(ms));

const useClipboard = (writeText: (text: string) => Promise<void>) =>
  vi.spyOn(navigator, "clipboard", "get").mockReturnValue({ writeText } as unknown as Clipboard);

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("a code block's Copy", () => {
  it("copies only its own block, and says so for a moment from the last press", async () => {
    const writeText = vi.fn(async () => {});
    useClipboard(writeText);
    mount(<Markdown text={"```sh\none\n```\n\ntext\n\n```\ntwo\nlines\n```"} />);
    await pressCopy(1);
    expect(writeText.mock.calls).toEqual([["two\nlines"]]);
    expect([status(0), status(1)]).toEqual(["", "Copied"]);
    expect([label(0), label(1)]).toEqual(["Copy", "Copied"]);
    await wait(1000);
    await pressCopy(1);
    await wait(1000);
    expect(status(1)).toBe("Copied");
    await wait(500);
    expect(status(1)).toBe("");
    expect(label(1)).toBe("Copy");
  });

  it("says when the browser refuses", async () => {
    useClipboard(async () => {
      throw new Error("refused");
    });
    mount(<Markdown text={"```\none\n```"} />);
    await pressCopy(0);
    expect(status(0)).toBe("Couldn't copy");
  });

  it("leaves no timer behind when it goes away", async () => {
    useClipboard(async () => {});
    mount(<Markdown text={"```\none\n```"} />);
    await pressCopy(0);
    expect(vi.getTimerCount()).toBe(1);
    cleanup();
    expect(vi.getTimerCount()).toBe(0);
  });
});
