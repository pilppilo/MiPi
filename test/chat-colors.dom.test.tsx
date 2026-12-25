import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { colorsOf, JADE } from "../src/client/bot-colors.ts";
import {
  botColorProps,
  ChatHueContext,
  chatHue,
  mipiHue,
  usePageColors,
} from "../src/client/chat-colors.ts";
import { defaultLook } from "../src/client/marks.tsx";
import { Sheet } from "../src/client/Sheet.tsx";
import type { BotLook, ConversationSummary } from "../src/protocol.ts";

const conversations: readonly ConversationSummary[] = [
  { id: 1, kind: "main", name: "MiPi" },
  { id: 2, kind: "bot", name: "Research" },
  { id: 3, kind: "cobot", name: "Prices", bot: 2 },
  { id: 4, kind: "chat", name: "Ideas" },
  { id: 5, owner: { conversationId: 3 } },
  { id: 6, kind: "cobot", name: "Notes", bot: 1 },
  { id: 7 },
];
const look = (hue: number, more: Partial<BotLook> = {}): BotLook => ({
  shape: "dome",
  hue,
  text: { kind: "initial" },
  ...more,
});
const hues = (marks: ReadonlyMap<number, BotLook>) =>
  conversations.map(({ id }) => chatHue(conversations, marks, id));

describe("which color a chat has (MIPI-226)", () => {
  it("gives a bot's chat, its cobot's and their helper's the bot's color, and every other MiPi's", () => {
    const own = defaultLook(conversations[1]!).hue;
    expect(hues(new Map())).toEqual([JADE, own, own, JADE, own, JADE, JADE]);
    expect(hues(new Map([[2, look(300)]]))).toEqual([JADE, 300, 300, JADE, 300, JADE, JADE]);
  });

  it("gives them MiPi's, whatever it is now, once the owner chose it", () => {
    const research = look(300, { chatColor: "mipi" });
    expect(hues(new Map([[2, research]]))).toEqual(Array(7).fill(JADE));
    const marks = new Map([
      [1, look(17)],
      [2, research],
    ]);
    expect(hues(marks)).toEqual(Array(7).fill(17));
    expect(mipiHue(conversations, marks)).toBe(17);
  });

  it("has MiPi's before the session is there, and for a parent that is gone or goes in a circle", () => {
    expect(chatHue([], new Map(), undefined)).toBe(JADE);
    expect(chatHue([{ id: 3, kind: "cobot", bot: 2 }], new Map(), 3)).toBe(JADE);
    const circle: ConversationSummary[] = [
      { id: 3, kind: "cobot", bot: 5 },
      { id: 5, owner: { conversationId: 3 } },
    ];
    expect(chatHue(circle, new Map(), 3)).toBe(JADE);
  });
});

describe("how the colors reach the page (MIPI-226)", () => {
  let unmount: (() => void) | undefined;
  const mount = (node: React.ReactNode) => {
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    act(() => root.render(node));
    unmount = () => {
      act(() => root.unmount());
      host.remove();
    };
    return (next: React.ReactNode) => act(() => root.render(next));
  };
  afterEach(() => {
    unmount?.();
    unmount = undefined;
    vi.restoreAllMocks();
  });
  const page = () => document.documentElement.style.getPropertyValue("--bot-action");

  it("starts jade in the styles, with the same values as the code, so nothing flashes", () => {
    const { bubble, action, ink, textOnLight } = colorsOf(JADE);
    const styles = readFileSync("src/client/styles.css", "utf8");
    expect(styles).toContain(
      `--bot-bubble: ${bubble};\n  --bot-action: ${action};\n  --bot-ink: ${ink};\n  --bot-text-on-light: ${textOnLight};`,
    );
  });

  it("follows MiPi's color on the page, and leaves none behind", () => {
    const Page = ({ hue }: { readonly hue: number }) => {
      usePageColors(hue);
      return null;
    };
    const render = mount(<Page hue={17} />);
    expect(page()).toBe(colorsOf(17).action);
    render(<Page hue={201} />);
    expect(page()).toBe(colorsOf(201).action);
    unmount!();
    unmount = undefined;
    expect(page()).toBe("");
  });

  it("carries a chat's color to a sheet drawn on the body; outside a chat the page's stays", () => {
    const sheet = (
      <Sheet title="Model" onClose={() => {}}>
        <p>Pick</p>
      </Sheet>
    );
    const layer = () => document.querySelector<HTMLElement>(".phone-sheet-layer")!;
    mount(
      <main {...botColorProps(345)}>
        <ChatHueContext value={345}>{sheet}</ChatHueContext>
      </main>,
    );
    expect(layer().closest("main")).toBeNull();
    expect(layer().hasAttribute("data-bot-colors")).toBe(true);
    expect(layer().style.getPropertyValue("--bot-bubble")).toBe(colorsOf(345).bubble);
    unmount!();
    mount(sheet);
    expect(layer().hasAttribute("data-bot-colors")).toBe(false);
  });
});
