import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { Composer } from "../src/client/Composer.tsx";
import { Transcript } from "../src/client/Transcript.tsx";
import * as photos from "../src/client/photo.ts";
import type { PiSession } from "../src/client/usePiSession.ts";
import { conversationSnapshot } from "../src/client/session/session-state.ts";
import { ToolResultEntry, type TranscriptView } from "../src/protocol.ts";
import { cleanup, click, mount, press } from "./helpers/dom.tsx";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const part = { mimeType: "image/png", data: "YQ==" };
const file = new File(["a"], "sample.png", { type: "image/png" });
function composer(setPictures: ReturnType<typeof vi.fn>, id = 1, vision = true, count = 0) {
  const session = {
    activeConversationId: id,
    status: "connected",
    capabilities: new Set(["chat.images"]),
    sending: [],
    drafts: new Map(),
    pictures: new Map([[id, Array(count).fill(part)]]),
    setPictures,
    options: {
      defaultModel: { provider: "test", modelId: "model" },
      models: [{ id: "model", provider: "test", input: vision ? ["text", "image"] : ["text"] }],
    },
  } as unknown as PiSession;
  return (
    <Composer session={session} name="Chat" readOnly={false} showSystem={false} promptRef={null} />
  );
}
function attach(method: string) {
  const event = new Event(method, { bubbles: true, cancelable: true });
  if (method === "change") {
    const input = document.querySelector("input[type=file]")!;
    Object.defineProperty(input, "files", { value: [file] });
    input.dispatchEvent(event);
  } else {
    Object.defineProperty(event, method === "paste" ? "clipboardData" : "dataTransfer", {
      value: { files: [file] },
    });
    document.querySelector("form")!.dispatchEvent(event);
  }
}
it.each(["change", "paste", "drop"])("accepts a file through %s", async (method) => {
  vi.spyOn(photos, "photo").mockResolvedValue(part);
  const set = vi.fn();
  mount(composer(set));
  await act(async () => attach(method));
  expect(set).toHaveBeenCalledWith(1, [part]);
});
it("explains text-only models and refuses a fifth attachment before encoding", async () => {
  const spy = vi.spyOn(photos, "photo");
  const set = vi.fn();
  const ui = mount(composer(set, 1, false));
  expect(ui.host.textContent).toContain("Switch to a vision model");
  expect(ui.host.querySelector("button")?.disabled).toBe(true);
  ui.rerender(composer(set, 1, true, 4));
  await act(async () => attach("paste"));
  expect(ui.host.textContent).toContain("up to four");
  expect(spy).not.toHaveBeenCalled();
});
it.each([true, false])("discards late encoding after navigation (success %s)", async (ok) => {
  let settle!: () => void;
  vi.spyOn(photos, "photo").mockImplementation(
    () =>
      new Promise((resolve, reject) => {
        settle = () => (ok ? resolve(part) : reject(new Error("old photo")));
      }),
  );
  const set = vi.fn();
  const ui = mount(composer(set));
  act(() => attach("drop"));
  ui.rerender(composer(set, 2));
  await act(async () => settle());
  expect(set).not.toHaveBeenCalled();
  expect(ui.host.textContent).not.toContain("old photo");
});
it("opens the full image and keeps Escape away from the window Stop listener", () => {
  const session = {
    activeConversationId: 1,
    sending: [],
    activeConversation: {
      id: 1,
      entries: [
        {
          id: 1,
          conversationId: 1,
          kind: "pi.user",
          role: "user",
          text: "[Image]",
          caption: "",
          images: ["/picture"],
          canFork: false,
        },
      ],
      earlier: false,
      gaps: [],
      live: null,
      tools: [],
      compactions: [],
      queued: [],
      typing: [],
    },
  } as unknown as PiSession;
  const ui = mount(<Transcript session={session} showSystem={false} readOnly={false} />);
  const open = ui.host.querySelector('[aria-label="Open image 1"]')!;
  const dialog = ui.host.querySelector("dialog")!;
  const globalKey = vi.fn();
  window.addEventListener("keydown", globalKey);
  try {
    click(open);
    expect(dialog.open).toBe(true);
    click(dialog.querySelector("img")!);
    expect(dialog.open).toBe(true);
    press("Escape", dialog.querySelector("button"));
    expect(dialog.open).toBe(false);
    expect(globalKey).not.toHaveBeenCalled();
    click(open);
    click(dialog.querySelector("button")!);
    expect(dialog.open).toBe(false);
    click(open);
    click(dialog);
    expect(dialog.open).toBe(false);
  } finally {
    window.removeEventListener("keydown", globalKey);
  }
});
it.each([false, true])(
  "shows a tool result image in the transcript, system detail %s",
  (showSystem) => {
    const src = "/api/conversations/1/entries/2/images/0/1";
    // Projected entries as the server stores them, run through the same snapshot the session client builds.
    const view = {
      items: [
        {
          kind: "entry",
          entry: {
            id: 1,
            conversationId: 1,
            kind: "pi.assistant",
            model: [
              {
                role: "assistant",
                content: [{ type: "toolCall", id: "a", name: "external_tool", arguments: {} }],
                stopReason: "toolUse",
                timestamp: 1,
              },
            ],
          },
        },
        {
          kind: "entry",
          entry: {
            id: 2,
            conversationId: 1,
            kind: ToolResultEntry.kind,
            data: { diagnostics: [] },
            model: [
              {
                role: "toolResult",
                toolCallId: "a",
                toolName: "external_tool",
                isError: false,
                content: [
                  { type: "text", text: "One image" },
                  // The server blanks image bytes before sending (display()); the URL is all the client gets.
                  { type: "image", mimeType: "image/png", data: "" },
                ],
                timestamp: 2,
              },
            ],
          },
        },
      ],
      docs: {},
    } as unknown as TranscriptView;
    const snapshot = conversationSnapshot(1, view);
    const result = snapshot.entries[1]!;
    expect(result).toMatchObject({ role: "tool", text: "One image\n[Image]", images: [src] });
    expect(result.caption).toBeUndefined();
    const session = {
      activeConversationId: 1,
      sending: [],
      activeConversation: snapshot,
    } as unknown as PiSession;
    const ui = mount(<Transcript session={session} showSystem={showSystem} readOnly={false} />);
    const open = ui.host.querySelectorAll('[aria-label="Open image 1"]');
    expect(open).toHaveLength(1);
    const thumbnail = open[0]!.querySelector("img")!;
    expect(thumbnail.getAttribute("src")).toBe(src);
    expect(thumbnail.loading).toBe("lazy");
    click(open[0]!);
    const dialog = ui.host.querySelector("dialog")!;
    expect(dialog.open).toBe(true);
    expect(dialog.querySelector("img")?.getAttribute("src")).toBe(src);
  },
);

it.each([255, 0])(
  "resizes a 48 MP phone header with WebKit fallback and alpha %i",
  async (alpha) => {
    const data = Uint8Array.from(
      atob(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      ),
      (c) => c.charCodeAt(0),
    );
    const v = new DataView(data.buffer);
    v.setUint32(16, 8064);
    v.setUint32(20, 6048);
    const input = new File([data], "phone.png");
    const bitmap = { width: 6048, height: 8064, close: vi.fn() };
    const create = vi.fn().mockRejectedValueOnce(new TypeError()).mockResolvedValue(bitmap);
    vi.stubGlobal("createImageBitmap", create);
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage,
      getImageData: () => ({ data: [1, 2, 3, alpha] }),
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((cb) => cb(new Blob(["a"])));
    expect(await photos.photo(input)).toEqual({
      mimeType: alpha ? "image/jpeg" : "image/png",
      data: "YQ==",
    });
    expect(create).toHaveBeenNthCalledWith(2, input);
    expect(drawImage).toHaveBeenCalledWith(bitmap, 0, 0, 1176, 1568);
    expect(bitmap.close).toHaveBeenCalled();
  },
);
