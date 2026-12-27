import { afterEach, expect, it } from "vitest";
import { TranscriptList } from "../src/client/Transcript.tsx";
import { cleanup, mount } from "./helpers/dom.tsx";

afterEach(cleanup);

it("shows a reminder's own message as one line that opens its full instructions (MIPI-241)", () => {
  mount(
    <TranscriptList
      entries={[
        {
          id: 1,
          conversationId: 1,
          kind: "pi.user",
          role: "scheduled",
          text: "Tidy the board.\n\nClose what is done.",
          timestamp: Date.now(),
          canFork: false,
        },
      ]}
      tools={[]}
      runActive={false}
      hideSystem
    />,
  );
  const line = document.querySelector<HTMLDetailsElement>("details.reminder-line")!;
  const summary = line.querySelector("summary")!;
  // A native summary: the browser gives it focus, and opens it on Enter and Space as on a click.
  summary.focus();
  expect(document.activeElement).toBe(summary);
  expect(line.open).toBe(false);
  expect(summary.textContent).toContain("Tidy the board. Close what is done.");
  expect(summary.querySelector("time")).not.toBeNull();
  summary.click();
  expect(line.open).toBe(true);
  expect([...line.querySelectorAll(".reminder-text p")].map((p) => p.textContent)).toEqual([
    "Tidy the board.",
    "Close what is done.",
  ]);
});
