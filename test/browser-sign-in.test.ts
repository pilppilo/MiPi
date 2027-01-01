/**
 * Browser sign-in (MIPI-118 PR 3d): the sandbox's credential fill (`sign-in.ts`) on a scripted DevTools page, the
 * snapshot redaction after it, and the Vault's own path (`Vault.signInInBrowser`) on a real Durable Object's SQLite
 * with a fake browser. The tool on the harness is in `browser-tools.test.ts`.
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import {
  CdpConnection,
  type CdpSocket,
} from "../src/extensions/optional/cloudflare-sandbox/cdp.ts";
import {
  formatTree,
  REDACTED,
} from "../src/extensions/optional/cloudflare-sandbox/page-actions.ts";
import {
  fillLogin,
  passwordStillMasked,
  type SensitiveFill,
} from "../src/extensions/optional/cloudflare-sandbox/sign-in.ts";
import {
  BrowserError,
  type BrowserFillLogin,
  type BrowserFillLoginResult,
} from "../src/agent/browser.ts";
import { type SecretCaller, Vault, VAULT_TABLES } from "../src/agent/vault.ts";
import { MipiSandbox } from "../src/extensions/optional/cloudflare-sandbox/sandbox-do.ts";
import { toBase64 } from "../src/lib/vault-key.ts";
import type { AskFacts } from "../src/agent/vault-policy.ts";

// ----- A scripted page -----

type Input = {
  readonly backendNodeId: number;
  type: string;
  /** The `<form>` it is in, if any, and its place in the page. */
  form?: number;
  order?: number;
  name?: string;
  id?: string;
  autocomplete?: string;
  hidden?: boolean;
  disabled?: boolean;
  removed?: boolean;
  value: string;
};

const PASSWORD = "correct-horse-battery-staple-42";
const USERNAME = "jerome@example.com";
const ORIGIN = "https://app.example.com";

/**
 * A page behind a fake DevTools socket: its inputs, its address, which node has focus, and hooks for what Enter, a
 * click or a key does. It answers only the methods a sign-in uses, records every call, and keeps what was typed.
 */
class FakePage implements CdpSocket {
  readonly sent: { method: string; params: Record<string, unknown> }[] = [];
  readonly #message: ((event: { readonly data: unknown }) => void)[] = [];
  url = `${ORIGIN}/login`;
  title = "Sign in";
  loaderId = "loader-1";
  inputs: Input[] = [];
  buttons: {
    backendNodeId: number;
    /** Its `type` attribute; absent for a `<button>` with none (which submits). */
    type?: string;
    form?: number;
    order?: number;
    onClick: () => void;
  }[] = [];
  /** The node the last box was read for: what a mouse click lands on. */
  #boxed: number | undefined;
  /** `Input.insertText` fails after the browser took the text (a connection lost at that moment). */
  failInsert = false;
  /** Runs just before the focus is read (a page script racing the check). */
  beforeFocusRead: () => void = () => {};
  focused: number | undefined;
  /** Runs after each key event (a page script reacting to typing). */
  onKey: (key: string) => void = () => {};
  onEnter: () => void = () => {};
  /** Where focus goes when MiPi focuses a node: a page that steals it answers another node. */
  focusTo: (id: number) => number = (id) => id;

  send(text: string): void {
    const message = JSON.parse(text) as {
      id: number;
      method: string;
      params: Record<string, unknown>;
      sessionId?: string;
    };
    this.sent.push({ method: message.method, params: message.params });
    let result: unknown;
    try {
      result = this.#answer(message.method, message.params);
    } catch (error) {
      queueMicrotask(() =>
        this.emit({ id: message.id, error: { message: (error as Error).message } }),
      );
      return;
    }
    queueMicrotask(() => this.emit({ id: message.id, result }));
  }

  #node(params: Record<string, unknown>): Input | { backendNodeId: number; button: true } {
    const nodeId =
      typeof params["backendNodeId"] === "number"
        ? params["backendNodeId"]
        : (params["nodeId"] as number);
    const input = this.inputs.find((item) => item.backendNodeId === nodeId);
    if (input !== undefined && input.removed !== true) return input;
    const button = this.buttons.find((item) => item.backendNodeId === nodeId);
    if (button !== undefined) return { backendNodeId: button.backendNodeId, button: true };
    throw new Error("No node with given id found");
  }

  #answer(method: string, params: Record<string, unknown>): unknown {
    switch (method) {
      case "Page.getFrameTree":
        return { frameTree: { frame: { id: "main", loaderId: this.loaderId, url: this.url } } };
      case "Page.getNavigationHistory":
        return { currentIndex: 0, entries: [{ url: this.url, title: this.title }] };
      case "Page.bringToFront":
      case "DOM.scrollIntoViewIfNeeded":
      case "Page.enable":
      case "Page.handleJavaScriptDialog":
        return {};
      case "Page.navigate": {
        const next = String(params["url"]);
        // A `#hash` on the same page: no loader, no events, the same document.
        if (next.split("#")[0] === this.url.split("#")[0]) {
          this.url = next;
          return { frameId: "main" };
        }
        queueMicrotask(() => this.navigate(next));
        return { frameId: "main", loaderId: "next" };
      }
      case "Target.getTargets":
        return { targetInfos: [{ type: "page", url: this.url, targetId: "t1" }] };
      case "Target.attachToTarget":
        return { sessionId: "s1" };
      case "Page.captureScreenshot":
        return { data: "/9j/4AAQSkZJRg==" };
      case "Accessibility.getFullAXTree":
        return {
          nodes: [
            {
              nodeId: "root",
              role: { value: "RootWebArea" },
              childIds: [...this.inputs, ...this.buttons].map(
                ({ backendNodeId }) => `n${backendNodeId}`,
              ),
            },
            ...this.buttons.map((item) => ({
              nodeId: `n${item.backendNodeId}`,
              parentId: "root",
              role: { value: "button" },
              name: { value: `Button ${item.backendNodeId}` },
              backendDOMNodeId: item.backendNodeId,
            })),
            ...this.inputs
              .filter((item) => item.removed !== true)
              .map((item) => ({
                nodeId: `n${item.backendNodeId}`,
                parentId: "root",
                role: { value: "textbox" },
                name: { value: item.name ?? "" },
                // Chromium masks a password field's value; a plain field shows it.
                value: {
                  value: item.type === "password" ? "•".repeat(item.value.length) : item.value,
                },
                backendDOMNodeId: item.backendNodeId,
                properties: [{ name: "editable", value: { value: "plaintext" } }],
              })),
          ],
        };
      case "DOM.getDocument":
        return { root: { nodeId: 1 } };
      case "DOM.querySelectorAll": {
        const inputs = this.inputs.filter((item) => item.removed !== true);
        if (params["selector"] === "input") {
          // The document's inputs, or one form's.
          const scope =
            params["nodeId"] === 1
              ? inputs
              : inputs.filter((item) => item.form === params["nodeId"]);
          return { nodeIds: scope.map((item) => item.backendNodeId) };
        }
        if (params["selector"] === "form") {
          const forms = [...inputs, ...this.buttons].flatMap(({ form }) =>
            form === undefined ? [] : [form],
          );
          return { nodeIds: [...new Set(forms)].sort((a, b) => a - b) };
        }
        // A form's controls, in page order.
        const form = params["nodeId"];
        return {
          nodeIds: [...inputs, ...this.buttons]
            .filter((item) => item.form === form)
            .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
            .map((item) => item.backendNodeId),
        };
      }
      case "DOM.describeNode": {
        const node = this.#node(params);
        if ("button" in node) {
          const button = this.buttons.find((item) => item.backendNodeId === node.backendNodeId)!;
          return {
            node: {
              nodeName: "BUTTON",
              backendNodeId: node.backendNodeId,
              attributes: button.type === undefined ? [] : ["type", button.type],
            },
          };
        }
        const attributes = ["type", node.type];
        if (node.name !== undefined) attributes.push("name", node.name);
        if (node.id !== undefined) attributes.push("id", node.id);
        if (node.autocomplete !== undefined) attributes.push("autocomplete", node.autocomplete);
        if (node.disabled === true) attributes.push("disabled", "");
        return { node: { nodeName: "INPUT", backendNodeId: node.backendNodeId, attributes } };
      }
      case "DOM.getBoxModel": {
        const node = this.#node(params);
        this.#boxed = node.backendNodeId;
        if (!("button" in node) && node.hidden === true) {
          throw new Error("Could not compute box model.");
        }
        return { model: { width: 200, height: 30, border: [0, 0, 200, 0, 200, 30, 0, 30] } };
      }
      case "DOM.focus":
        this.#node(params);
        this.focused = this.focusTo(params["backendNodeId"] as number);
        return {};
      case "Accessibility.getPartialAXTree": {
        this.beforeFocusRead();
        const id = params["backendNodeId"] as number;
        this.#node(params);
        return {
          nodes: [
            {
              nodeId: "ax",
              backendDOMNodeId: id,
              properties: [
                { name: "focused", value: { type: "boolean", value: this.focused === id } },
              ],
            },
          ],
        };
      }
      case "Input.dispatchKeyEvent": {
        if (params["type"] === "keyDown") {
          const key = String(params["key"]);
          if (key === "Backspace") {
            const field = this.inputs.find((item) => item.backendNodeId === this.focused);
            if (field !== undefined) field.value = "";
          }
          this.onKey(key);
          if (key === "Enter") queueMicrotask(() => this.onEnter());
        }
        return {};
      }
      case "Input.dispatchMouseEvent":
        if (params["type"] === "mouseReleased") {
          const button = this.buttons.find((item) => item.backendNodeId === this.#boxed);
          if (button !== undefined) queueMicrotask(() => button.onClick());
        }
        return {};
      case "Input.insertText": {
        const field = this.inputs.find((item) => item.backendNodeId === this.focused);
        if (field !== undefined) field.value += String(params["text"]);
        if (this.failInsert) throw new Error(`could not insert ${String(params["text"])}`);
        return {};
      }
      default:
        throw new Error(`unexpected ${method}`);
    }
  }

  /** The tab loads another page: the events Chromium sends, in order. */
  navigate(url: string): void {
    this.emit({ method: "Page.frameStartedLoading", params: { frameId: "main" }, sessionId: "s1" });
    this.url = url;
    this.loaderId = `loader-${url}`;
    this.inputs = [];
    this.buttons = [];
    this.emit({
      method: "Page.frameNavigated",
      params: { frame: { id: "main", url } },
      sessionId: "s1",
    });
    this.emit({ method: "Page.loadEventFired", params: {}, sessionId: "s1" });
  }

  typed(): string[] {
    return this.sent
      .filter(({ method }) => method === "Input.insertText")
      .map(({ params }) => String(params["text"]));
  }

  close(): void {}
  emit(message: unknown): void {
    for (const listener of this.#message) listener({ data: JSON.stringify(message) });
  }
  addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
  addEventListener(type: "close" | "error", listener: () => void): void;
  addEventListener(type: string, listener: (event: { readonly data: unknown }) => void): void {
    if (type === "message") this.#message.push(listener);
  }
}

const request = (overrides: Partial<Parameters<typeof fillLogin>[2]> = {}) => ({
  origin: ORIGIN,
  username: USERNAME,
  password: PASSWORD,
  ...overrides,
});

/** Runs a fill on `page`, keeping what it asked to remember. */
async function fill(
  page: FakePage,
  overrides: Partial<Parameters<typeof fillLogin>[2]> = {},
  options: Parameters<typeof fillLogin>[4] = {},
) {
  const remembered: SensitiveFill[] = [];
  const cdp = new CdpConnection(page);
  const outcome = await fillLogin(
    cdp,
    "s1",
    request(overrides),
    async (fill) => {
      remembered.push(fill);
    },
    options,
  );
  return { outcome, remembered, cdp };
}

/** Expects a fill to refuse, and that nothing reached any field and no refusal names the password. */
async function refuses(page: FakePage, reason: RegExp, overrides = {}) {
  const error = await fill(page, overrides).then(
    () => undefined,
    (thrown: unknown) => thrown as Error,
  );
  expect(error?.message).toMatch(reason);
  expect(error?.message).not.toContain(PASSWORD);
  return error;
}

/** How many times Enter was pressed on the page. */
const enters = (page: FakePage) =>
  page.sent.filter(
    ({ method, params }) =>
      method === "Input.dispatchKeyEvent" &&
      params["type"] === "keyDown" &&
      params["key"] === "Enter",
  ).length;

const oneStep = (page: FakePage) => {
  page.inputs = [
    { backendNodeId: 10, type: "email", name: "email", value: "" },
    { backendNodeId: 11, type: "password", name: "pass", value: "" },
  ];
  page.onEnter = () => page.navigate(`${ORIGIN}/home`);
};

describe("the sandbox's credential fill", () => {
  it("fills a one-step form, submits it, and remembers which field held the password", async () => {
    const page = new FakePage();
    oneStep(page);
    const { outcome, remembered } = await fill(page);
    expect(page.typed()).toEqual([USERNAME, PASSWORD]);
    expect(outcome).toEqual({ page: { url: `${ORIGIN}/home`, title: "Sign in" }, stage: "filled" });
    expect(remembered).toEqual([
      { passwordNodeId: 11, usernameNodeId: 10, url: `${ORIGIN}/login`, loaderId: "loader-1" },
    ]);
    // The focus is checked just before each insert, after the field was cleared.
    const methods = page.sent.map(({ method }) => method);
    const firstInsert = methods.indexOf("Input.insertText");
    expect(methods.slice(0, firstInsert).at(-1)).toBe("Accessibility.getPartialAXTree");
  });

  it("submits with the login form's own button, once, and presses no Enter then", async () => {
    const page = new FakePage();
    oneStep(page);
    page.onEnter = () => {};
    for (const [order, input] of page.inputs.entries()) Object.assign(input, { form: 501, order });
    const clicked: number[] = [];
    page.buttons = [
      // Another form earlier in the page: a search box's button.
      { backendNodeId: 19, type: "submit", form: 500, order: 0, onClick: () => clicked.push(19) },
      // The login form's "Show password" eye, untyped, before the submit button.
      { backendNodeId: 21, form: 501, order: 2, onClick: () => clicked.push(21) },
      {
        backendNodeId: 20,
        type: "submit",
        form: 501,
        order: 3,
        onClick: () => {
          clicked.push(20);
          page.navigate(`${ORIGIN}/home`);
        },
      },
    ];
    const { outcome } = await fill(page);
    expect(clicked).toEqual([20]);
    expect(outcome.stage).toBe("filled");
    expect(outcome.page.url).toBe(`${ORIGIN}/home`);
    // One way to send it: the button, never Enter as well (a script-sent form would be sent twice).
    expect(enters(page)).toBe(0);
  });

  it("clicks an untyped button only after the field, and none outside the login's form", async () => {
    const page = new FakePage();
    oneStep(page);
    page.onEnter = () => {};
    const clicked: number[] = [];
    // No form around the fields: Enter only, whatever buttons the page has.
    page.buttons = [{ backendNodeId: 19, type: "submit", onClick: () => clicked.push(19) }];
    expect((await fill(page)).outcome.stage).toBe("filled");
    expect(clicked).toEqual([]);
    expect(enters(page)).toBe(1);

    const second = new FakePage();
    oneStep(second);
    second.onEnter = () => {};
    for (const [order, input] of second.inputs.entries()) {
      Object.assign(input, { form: 501, order: order * 2 });
    }
    second.buttons = [
      // Before the password field (order 2): never clicked.
      { backendNodeId: 21, form: 501, order: 1, onClick: () => clicked.push(21) },
      { backendNodeId: 22, type: "button", form: 501, order: 3, onClick: () => clicked.push(22) },
      { backendNodeId: 23, form: 501, order: 4, onClick: () => clicked.push(23) },
    ];
    await fill(second);
    expect(clicked).toEqual([23]);
    expect(enters(second)).toBe(0);
  }, 15_000);

  it("presses Enter once and nothing else when the form has no submit button", async () => {
    const page = new FakePage();
    oneStep(page);
    // A script sends the form and the answer is slow: no page load, the fields still there.
    page.onEnter = () => {};
    for (const [order, input] of page.inputs.entries()) Object.assign(input, { form: 501, order });
    const clicked: number[] = [];
    page.buttons = [
      { backendNodeId: 22, type: "button", form: 501, order: 3, onClick: () => clicked.push(22) },
    ];
    expect((await fill(page)).outcome.stage).toBe("filled");
    expect(enters(page)).toBe(1);
    expect(clicked).toEqual([]);
  });

  it("checks the focus again after the password field was recorded, and types nothing if it moved", async () => {
    const page = new FakePage();
    oneStep(page);
    page.inputs.push({ backendNodeId: 13, type: "search", name: "q", value: "" });
    const kept: SensitiveFill[] = [];
    // The page moves the focus while MiPi records the field (it awaits the page and storage).
    const error = await fillLogin(new CdpConnection(page), "s1", request(), async (fill) => {
      kept.push(fill);
      page.focused = 13;
    }).catch((thrown: unknown) => thrown as Error);
    expect((error as Error).message).toMatch(/moved the focus away from the password field/);
    expect(page.typed()).toEqual([USERNAME]);
    expect(kept).toHaveLength(1);
  });

  it("looks for the username in the password's own form, never a newsletter's box", async () => {
    const page = new FakePage();
    page.inputs = [
      { backendNodeId: 8, type: "email", name: "newsletter", form: 500, order: 0, value: "" },
      { backendNodeId: 10, type: "text", name: "login_name", form: 501, order: 1, value: "" },
      { backendNodeId: 11, type: "password", name: "pw", form: 501, order: 2, value: "" },
    ];
    page.onEnter = () => page.navigate(`${ORIGIN}/home`);
    const inputs = page.inputs;
    await fill(page);
    expect(inputs.map(({ value }) => value)).toEqual(["", USERNAME, PASSWORD]);
  });

  it("takes a username alone only from a field that says it is one, and refuses when several do", async () => {
    // A plain text box (a search) is not a username, however alone it is.
    const plain = new FakePage();
    plain.inputs = [{ backendNodeId: 9, type: "text", name: "q", value: "" }];
    await refuses(plain, /No sign-in fields found on this page/);
    expect(plain.typed()).toEqual([]);

    // Two boxes that both look like an email: MiPi can't tell which signs in.
    const two = new FakePage();
    two.inputs = [
      { backendNodeId: 8, type: "email", name: "newsletter", form: 500, value: "" },
      { backendNodeId: 10, type: "email", name: "email", form: 501, value: "" },
    ];
    await refuses(two, /More than one field on this page could take the username/);
    expect(two.typed()).toEqual([]);

    // The one marked for a username wins over another email box.
    const marked = new FakePage();
    marked.inputs = [
      { backendNodeId: 8, type: "email", name: "newsletter", form: 500, value: "" },
      {
        backendNodeId: 10,
        type: "text",
        autocomplete: "username",
        name: "id",
        form: 501,
        value: "",
      },
    ];
    marked.onEnter = () => {};
    const inputs = marked.inputs;
    expect((await fill(marked, {}, { passwordWaitMs: 50, pollMs: 10 })).outcome.stage).toBe(
      "username-only",
    );
    expect(inputs.map(({ value }) => value)).toEqual(["", USERNAME]);
  });

  it("remembers the password field before its text goes in, even if the browser fails then", async () => {
    const page = new FakePage();
    oneStep(page);
    // Only the password's insert fails, after the browser took the text.
    page.onKey = (key) => {
      if (key === "Backspace" && page.focused === 11) page.failInsert = true;
    };
    const kept: SensitiveFill[] = [];
    const failed = await fillLogin(new CdpConnection(page), "s1", request(), async (fill) => {
      kept.push(fill);
    }).catch((thrown: unknown) => thrown as Error);
    expect((failed as Error).message).toMatch(/didn't take the password/);
    expect((failed as Error).message).not.toContain(PASSWORD);
    expect(kept).toEqual([
      { passwordNodeId: 11, usernameNodeId: 10, url: `${ORIGIN}/login`, loaderId: "loader-1" },
    ]);
  });

  it("refuses in plain words when the field goes just as its focus is read", async () => {
    const page = new FakePage();
    oneStep(page);
    page.beforeFocusRead = () => (page.inputs[0]!.removed = true);
    const error = await refuses(page, /moved the focus away from the username field/);
    expect(error?.message).not.toMatch(/No node/);
    expect(page.typed()).toEqual([]);
  });

  it("fills a two-step sign-in: the username, then the password once the site shows it", async () => {
    const page = new FakePage();
    page.inputs = [{ backendNodeId: 10, type: "email", name: "identifier", value: "" }];
    // Google and Microsoft show the password field without loading a page.
    page.onEnter = () => {
      if (page.inputs.length === 1) {
        setTimeout(() => {
          page.inputs[0]!.hidden = true;
          page.inputs.push({ backendNodeId: 12, type: "password", name: "Passwd", value: "" });
        }, 30);
      } else {
        page.navigate(`${ORIGIN}/home`);
      }
    };
    const { outcome, remembered } = await fill(page, {}, { passwordWaitMs: 2_000, pollMs: 10 });
    expect(page.typed()).toEqual([USERNAME, PASSWORD]);
    expect(outcome.stage).toBe("filled");
    // The username field went with the first step: the redaction after keeps no field readable.
    expect(remembered).toEqual([
      { passwordNodeId: 12, url: `${ORIGIN}/login`, loaderId: "loader-1" },
    ]);
  });

  it("stops after the username when the site asks for something else", async () => {
    const page = new FakePage();
    page.inputs = [{ backendNodeId: 10, type: "text", name: "username", value: "" }];
    page.onEnter = () => {};
    const { outcome, remembered } = await fill(page, {}, { passwordWaitMs: 50, pollMs: 10 });
    expect(page.typed()).toEqual([USERNAME]);
    expect(outcome.stage).toBe("username-only");
    expect(remembered).toEqual([]);
  });

  it("never types the password on another site after the username step", async () => {
    const page = new FakePage();
    page.inputs = [{ backendNodeId: 10, type: "email", name: "email", value: "" }];
    page.onEnter = () => {
      page.navigate("https://sso.example.net/authorize");
      page.inputs = [{ backendNodeId: 30, type: "password", name: "pw", value: "" }];
    };
    const { outcome } = await fill(page, {}, { passwordWaitMs: 500, pollMs: 10 });
    expect(page.typed()).toEqual([USERNAME]);
    expect(outcome).toMatchObject({ stage: "username-only" });
  });

  it("refuses when the page moved the focus away before the text went in", async () => {
    const page = new FakePage();
    oneStep(page);
    page.inputs.push({ backendNodeId: 13, type: "text", name: "search", value: "" });
    page.focusTo = () => 13;
    await refuses(page, /moved the focus away from the username field/);
    expect(page.typed()).toEqual([]);
  });

  it("refuses when the page starts loading another page during the fill, and stops listening", async () => {
    const page = new FakePage();
    oneStep(page);
    page.onKey = (key) => {
      if (key === "Backspace") page.navigate(`${ORIGIN}/elsewhere`);
    };
    const cdp = new CdpConnection(page);
    const error = await fillLogin(cdp, "s1", request(), async () => {}).catch(
      (thrown: unknown) => thrown as Error,
    );
    expect((error as Error).message).toMatch(/page changed while signing in/);
    expect(page.typed()).toEqual([]);
    // The navigation watch is gone: events after the fill reach no listener of its.
    let heard = 0;
    const stop = cdp.on("Page.frameStartedLoading", () => heard++);
    page.navigate(`${ORIGIN}/again`);
    stop();
    page.navigate(`${ORIGIN}/once-more`);
    expect(heard).toBe(1);
  });

  it("refuses when the password field stops being a password field before the text goes in", async () => {
    const page = new FakePage();
    page.inputs = [{ backendNodeId: 11, type: "password", name: "pass", value: "" }];
    page.onKey = (key) => {
      if (key === "Backspace") page.inputs[0]!.type = "text";
    };
    await refuses(page, /password field changed or was hidden/);
    expect(page.typed()).toEqual([]);
  });

  it("refuses when the field disappears or is hidden before the text goes in", async () => {
    for (const change of [
      (input: Input) => (input.removed = true),
      (input: Input) => (input.hidden = true),
      (input: Input) => (input.disabled = true),
    ]) {
      const page = new FakePage();
      page.inputs = [{ backendNodeId: 11, type: "password", name: "pass", value: "" }];
      page.onKey = (key) => {
        if (key === "Backspace") change(page.inputs[0]!);
      };
      await fill(page).catch(() => undefined);
      expect(page.typed()).toEqual([]);
    }
  });

  it("refuses another origin or plain http before touching a field", async () => {
    for (const url of ["https://evil.example.net/login", "http://app.example.com/login"]) {
      const page = new FakePage();
      oneStep(page);
      page.url = url;
      await refuses(page, /left the site being signed in to/);
      expect(page.sent.map(({ method }) => method)).not.toContain("DOM.focus");
    }
  });

  it("puts a password only into a password field, whatever the saved field name says", async () => {
    const page = new FakePage();
    page.inputs = [
      { backendNodeId: 10, type: "text", name: "pass", value: "" },
      { backendNodeId: 11, type: "password", name: "real", value: "" },
    ];
    page.onEnter = () => page.navigate(`${ORIGIN}/home`);
    const inputs = page.inputs;
    await fill(page, { fields: { username: "user", password: "pass" } });
    expect(inputs.find(({ backendNodeId }) => backendNodeId === 11)?.value).toBe(PASSWORD);
    expect(inputs.find(({ backendNodeId }) => backendNodeId === 10)?.value).toBe(USERNAME);
  });

  it("uses the saved field names to pick between fields", async () => {
    const page = new FakePage();
    page.inputs = [
      { backendNodeId: 9, type: "text", name: "search", value: "" },
      { backendNodeId: 10, type: "text", name: "login_id", value: "" },
      { backendNodeId: 11, type: "password", name: "pw", value: "" },
    ];
    page.onEnter = () => page.navigate(`${ORIGIN}/home`);
    const inputs = page.inputs;
    await fill(page, { fields: { username: "login_id", password: "pw" } });
    expect(inputs.map(({ value }) => value)).toEqual(["", USERNAME, PASSWORD]);
  });

  it("refuses plainly when the page has no sign-in fields (an iframe or a shadow root)", async () => {
    const page = new FakePage();
    page.inputs = [{ backendNodeId: 9, type: "search", value: "" }];
    await refuses(page, /No sign-in fields found on this page/);
  });

  it("tells a masked password from one a Show button exposed or swapped out", async () => {
    const page = new FakePage();
    page.inputs = [{ backendNodeId: 11, type: "password", value: "x" }];
    const cdp = new CdpConnection(page);
    const filled: SensitiveFill = { passwordNodeId: 11, url: page.url, loaderId: "loader-1" };
    expect(await passwordStillMasked(cdp, "s1", filled)).toBe(true);
    page.inputs[0]!.type = "text";
    expect(await passwordStillMasked(cdp, "s1", filled)).toBe(false);
    page.inputs[0]!.type = "password";
    page.inputs[0]!.removed = true;
    expect(await passwordStillMasked(cdp, "s1", filled)).toBe(false);
  });
});

describe("a snapshot after a sign-in", () => {
  const tree = [
    { nodeId: "1", role: { value: "RootWebArea" }, childIds: ["2", "3", "4"] },
    {
      nodeId: "2",
      parentId: "1",
      role: { value: "textbox" },
      name: { value: "Email" },
      value: { value: USERNAME },
      backendDOMNodeId: 10,
      properties: [{ name: "editable", value: { value: "plaintext" } }],
    },
    // A "Show password" button swapped the password field for a plain one MiPi never saw.
    {
      nodeId: "3",
      parentId: "1",
      role: { value: "textbox" },
      name: { value: "Password" },
      value: { value: PASSWORD },
      backendDOMNodeId: 99,
      properties: [{ name: "editable", value: { value: "plaintext" } }],
    },
    {
      nodeId: "4",
      parentId: "1",
      role: { value: "button" },
      name: { value: "Sign in" },
      backendDOMNodeId: 5,
    },
  ];

  it("hides every typed value but the username's", () => {
    const redacted = formatTree(tree, 10_000, { keep: 10 });
    expect(redacted.text).toContain(`value="${USERNAME}"`);
    expect(redacted.text).toContain(`value="${REDACTED}"`);
    expect(redacted.text).not.toContain(PASSWORD);
    expect(formatTree(tree, 10_000, {}).text).not.toContain(USERNAME);
  });

  it("hides the typed text Chromium puts under a field, and a content-editable region's text", () => {
    const withChildren = [
      { nodeId: "1", role: { value: "RootWebArea" }, childIds: ["2", "5"] },
      {
        nodeId: "2",
        parentId: "1",
        role: { value: "textbox" },
        name: { value: "Password" },
        value: { value: PASSWORD },
        backendDOMNodeId: 99,
        childIds: ["3"],
      },
      { nodeId: "3", parentId: "2", role: { value: "generic" }, childIds: ["4"] },
      { nodeId: "4", parentId: "3", role: { value: "StaticText" }, name: { value: PASSWORD } },
      {
        nodeId: "5",
        parentId: "1",
        role: { value: "generic" },
        backendDOMNodeId: 98,
        properties: [{ name: "editable", value: { value: "richtext" } }],
        childIds: ["6"],
      },
      { nodeId: "6", parentId: "5", role: { value: "StaticText" }, name: { value: "secret note" } },
    ];
    const redacted = formatTree(withChildren, 10_000, {}).text;
    expect(redacted).not.toContain(PASSWORD);
    expect(redacted).not.toContain("secret note");
    expect(redacted).toContain(REDACTED);
    // Without a sign-in, the text shows as before.
    expect(formatTree(withChildren, 10_000).text).toContain(PASSWORD);
  });

  it("shows values as before when nothing was filled", () => {
    expect(formatTree(tree, 10_000).text).toContain(PASSWORD);
  });
});

// ----- Through MipiSandbox -----

/** Storage as `MipiSandbox` uses it, kept across a "restart" (a new object over the same values). */
class FakeStorage {
  readonly values = new Map<string, unknown>();
  async get<T>(key: string): Promise<T | undefined> {
    return structuredClone(this.values.get(key)) as T | undefined;
  }
  async put(key: string, value: unknown): Promise<void> {
    this.values.set(key, structuredClone(value));
  }
  async delete(keys: string | string[]): Promise<void> {
    for (const key of Array.isArray(keys) ? keys : [keys]) this.values.delete(key);
  }
  async setAlarm(): Promise<void> {}
  async deleteAlarm(): Promise<void> {}
}

/** A running container whose DevTools endpoint is `page`, over a real WebSocket pair. */
class FakeContainer {
  foreground = "Sign in";
  failExec = false;
  hang = false;
  onCheck = () => {};
  exec(command: string[]) {
    if (this.failExec) throw new Error("private details");
    expect(command).toEqual(["/usr/local/bin/foreground.sh"]);
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const exitCode = new Response(readable).text().then((title) => {
      this.onCheck();
      if (this.hang) return new Promise<number>(() => {});
      return title === this.foreground ? 0 : 11;
    });
    return { stdin: writable, exitCode };
  }
  running = true;
  readonly images = { browser: "browser" };
  readonly page: FakePage;
  constructor(page: FakePage) {
    this.page = page;
  }
  async setInactivityTimeout(): Promise<void> {}
  async destroy(): Promise<void> {
    this.running = false;
  }
  getTcpPort(): { fetch: (url: string, init?: RequestInit) => Promise<Response> } {
    return {
      fetch: async (url) => {
        if (url.endsWith("/json/version")) {
          return Response.json({ webSocketDebuggerUrl: "ws://127.0.0.1/devtools/browser/x" });
        }
        const pair = new WebSocketPair();
        const server = pair[1];
        server.accept();
        let open = true;
        server.addEventListener("close", () => (open = false));
        server.addEventListener("message", (event) => this.page.send(String(event.data)));
        this.page.addEventListener("message", ({ data }) => {
          if (open) {
            try {
              server.send(String(data));
            } catch {
              open = false;
            }
          }
        });
        return new Response(null, { status: 101, webSocket: pair[0] });
      },
    };
  }
}

const SENSITIVE_KEY = "browser.sensitive";

function withSandbox(
  name: string,
  test: (
    make: () => MipiSandbox,
    page: FakePage,
    storage: FakeStorage,
    container: FakeContainer,
  ) => Promise<void>,
): Promise<void> {
  return runInDurableObject(env.AGENT.getByName(`sign-in-box-${name}`), async (_i, state) => {
    const page = new FakePage();
    const storage = new FakeStorage();
    await storage.put("browser.run", { runId: "r1", startedAt: Date.now(), idleUntil: Date.now() });
    const container = new FakeContainer(page);
    const make = () => {
      const box = new MipiSandbox(state, env);
      Object.defineProperty(box, "ctx", { value: { storage, container, waitUntil: () => {} } });
      return box;
    };
    await test(make, page, storage, container);
  });
}

describe("a sign-in through MipiSandbox", () => {
  const approved = {
    origin: ORIGIN,
    username: USERNAME,
    password: PASSWORD,
    expectedPathname: "/login",
    expectedRunId: "r1",
    expectedTabId: "t1",
  };

  it("normalizes window whitespace and refuses unusable titles before typing", () =>
    withSandbox("titles", async (make, page, _storage, container) => {
      const box = make();
      oneStep(page);
      for (const title of ["", "x".repeat(4097)]) {
        page.title = title;
        expect((await box.browserFillLogin(approved)).ok).toBe(false);
        expect(page.typed()).toEqual([]);
      }
      page.title = "  Sign\n   in  ";
      container.foreground = "Sign in";
      expect((await box.browserFillLogin(approved)).ok).toBe(true);
    }));

  it("keeps handoff available on exec failure and logs only a reason code", () =>
    withSandbox("exec-failure", async (make, page, _storage, container) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const box = make();
        oneStep(page);
        container.failExec = true;
        expect((await box.browserPage()).ok).toBe(true);
        expect((await box.browserFillLogin(approved)).ok).toBe(false);
        expect(page.typed()).toEqual([]);
        expect(warn.mock.calls).toEqual([
          ["sandbox.foreground", { operation: "page", code: 16 }],
          ["sandbox.foreground", { operation: "login", code: 16 }],
        ]);
      } finally {
        warn.mockRestore();
      }
    }));

  it("releases the browser queue when exitCode never settles", () =>
    withSandbox("exec-timeout", async (make, page, _storage, container) => {
      const box = make();
      oneStep(page);
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      const timer = vi
        .spyOn(AbortSignal, "timeout")
        .mockImplementation((ms) => timeout(ms === 5000 ? 50 : ms));
      try {
        container.hang = true;
        expect((await box.browserFillLogin(approved)).ok).toBe(false);
        expect(page.typed()).toEqual([]);
        container.hang = false;
        expect((await box.browserPage()).ok).toBe(true);
      } finally {
        timer.mockRestore();
      }
    }));

  it("refuses to type when another window stays in front", () =>
    withSandbox("wrong-window", async (make, page, _storage, container) => {
      oneStep(page);
      container.foreground = "Other page";
      expect(await make().browserFillLogin(approved)).toMatchObject({
        ok: false,
        reason: expect.stringMatching(/Workbench/),
      });
      expect(page.typed()).toEqual([]);
    }));

  it("rechecks the approved page after raising the window", () =>
    withSandbox("moved-window", async (make, page, _storage, container) => {
      oneStep(page);
      container.onCheck = () => page.navigate(ORIGIN + "/different");
      expect(await make().browserFillLogin(approved)).toMatchObject({
        ok: false,
        reason: expect.stringMatching(/page changed/),
      });
      expect(page.typed()).toEqual([]);
    }));

  it("recognizes only usable verification fields after submit", () =>
    withSandbox("code-fields", async (make, page) => {
      for (const [index, attributes] of [
        { autocomplete: "one-time-code" },
        { name: "otp" },
        { id: "verification_code" },
        { name: "otpCode" },
        { id: "totpCode" },
        { name: "mfaCode" },
        { name: "mfa" },
        { name: "code", hidden: true },
        { name: "totp", disabled: true },
        { name: "zipcode" },
        { name: "zip_code" },
        { id: "postal-code" },
        { name: "promo_code" },
        { name: "promoCode" },
        { name: "coupon-code" },
        { id: "country_code" },
      ].entries()) {
        oneStep(page);
        page.url = ORIGIN + "/login";
        page.onEnter = () => {
          page.navigate(ORIGIN + "/challenge");
          page.inputs = [{ backendNodeId: 30, type: "text", value: "", ...attributes }];
        };
        const result = await make().browserFillLogin(approved);
        expect(result.ok).toBe(true);
        if (result.ok) expect(result.value.next).toBe(index < 7 ? "code" : undefined);
      }
    }));
  it("reports the run and tab an approval binds to", () =>
    withSandbox("bound", async (make) => {
      expect(await make().browserPage()).toEqual({
        ok: true,
        value: { url: `${ORIGIN}/login`, title: "Sign in", runId: "r1", tabId: "t1" },
      });
    }));

  it("types nothing when the run, tab or page isn't the approved one", () =>
    withSandbox("expected", async (make, page) => {
      oneStep(page);
      for (const [change, reason] of [
        [{ expectedRunId: "r0" }, /restarted/],
        [{ expectedTabId: "t9" }, /another tab/],
        [{ expectedPathname: "/signin" }, /page changed/],
      ] as const) {
        const result = await make().browserFillLogin({ ...approved, ...change });
        expect(result).toMatchObject({ ok: false, reason: expect.stringMatching(reason) });
      }
      expect(page.typed()).toEqual([]);
    }));

  it("keeps which field held the password across a restart, hides typed values, and refuses a screenshot once it shows", () =>
    withSandbox("redaction", async (make, page, storage) => {
      // The site's submit stalls: the filled password field stays on the page.
      oneStep(page);
      page.onEnter = () => {};
      const filled = await make().browserFillLogin(approved);
      expect(filled).toEqual({
        ok: true,
        value: { url: `${ORIGIN}/login`, title: "Sign in", stage: "filled" },
      });
      expect(storage.values.get(SENSITIVE_KEY)).toEqual({
        passwordNodeId: 11,
        usernameNodeId: 10,
        url: `${ORIGIN}/login`,
        loaderId: "loader-1",
      });
      // Nothing kept holds the password.
      expect(JSON.stringify([...storage.values])).not.toContain(PASSWORD);

      // Another object over the same storage, as after a restart between calls.
      const restarted = make();
      expect((await restarted.browserScreenshot(250_000)).ok).toBe(true);
      // "Show password" swaps the field for a plain one MiPi never filled.
      page.inputs[1]!.removed = true;
      page.inputs.push({ backendNodeId: 15, type: "text", name: "pass", value: PASSWORD });
      const snapshot = await restarted.browserSnapshot(10_000);
      expect(snapshot.ok && snapshot.value.text).toContain(`value="${USERNAME}"`);
      expect(snapshot.ok && snapshot.value.text).toContain(REDACTED);
      expect(JSON.stringify(snapshot)).not.toContain(PASSWORD);
      expect(await restarted.browserScreenshot(250_000)).toMatchObject({
        ok: false,
        reason: expect.stringMatching(/may show the password MiPi just typed/),
      });

      // Another page: the tracking ends, and reads are as before.
      page.navigate(`${ORIGIN}/home`);
      expect((await restarted.browserScreenshot(250_000)).ok).toBe(true);
      expect(storage.values.has(SENSITIVE_KEY)).toBe(false);
    }));

  it("keeps hiding the password when a script only rewrites the address (same document)", () =>
    withSandbox("same-document", async (make, page, storage) => {
      oneStep(page);
      // The site's script takes the submit, rewrites the address and unmasks the field, all on the same page.
      page.onEnter = () => {
        page.url = `${ORIGIN}/login?err=1`;
        page.inputs[1]!.type = "text";
      };
      const box = make();
      expect((await box.browserFillLogin(approved)).ok).toBe(true);
      expect(storage.values.has(SENSITIVE_KEY)).toBe(true);
      expect(JSON.stringify(await box.browserSnapshot(10_000))).not.toContain(PASSWORD);
      expect((await box.browserScreenshot(250_000)).ok).toBe(false);

      // A `#hash` opened on the same page keeps the document, and the redaction with it.
      expect((await box.browserOpen(`${ORIGIN}/login?err=1#show`, "desktop")).ok).toBe(true);
      expect(storage.values.has(SENSITIVE_KEY)).toBe(true);
      expect((await box.browserScreenshot(250_000)).ok).toBe(false);

      // A click whose script only pushes a new address keeps it too.
      page.buttons = [{ backendNodeId: 30, onClick: () => (page.url = `${ORIGIN}/login/step`) }];
      const tree = await box.browserSnapshot(10_000);
      const ref = tree.ok ? /Button 30" \[(e\d+)\]/.exec(tree.value.text)?.[1] : undefined;
      expect(ref).toBeDefined();
      expect((await box.browserClick(ref!)).ok).toBe(true);
      expect(storage.values.has(SENSITIVE_KEY)).toBe(true);
      expect(JSON.stringify(await box.browserSnapshot(10_000))).not.toContain(PASSWORD);
    }));

  it("forgets the filled field when the page is left or the browser stops", () =>
    withSandbox("cleared", async (make, page, storage) => {
      oneStep(page);
      page.onEnter = () => {};
      const box = make();
      expect((await box.browserFillLogin(approved)).ok).toBe(true);
      expect(storage.values.has(SENSITIVE_KEY)).toBe(true);
      await box.browserBlank();
      expect(storage.values.has(SENSITIVE_KEY)).toBe(false);
      expect((await box.browserFillLogin(approved)).ok).toBe(false);
    }));
});

// ----- The Vault's path -----

const KEY = toBase64(new Uint8Array(32).fill(9));
const BOT = 4;
const HOST = "app.example.com";
const FORM_LOGIN = {
  username: USERNAME,
  page: `https://${HOST}/login`,
  action: `https://${HOST}/session`,
  usernameField: "email",
  passwordField: "pass",
};
const clean: AskFacts = {
  untrustedRun: false,
  nonOwnerInput: false,
  externalInput: false,
  externalSources: [],
  automated: false,
  privateOrigins: [],
};
const tainted: AskFacts = { ...clean, untrustedRun: true };
const callerWith = (facts: AskFacts): SecretCaller => ({
  conversationId: BOT,
  botId: BOT,
  tool: "browser_sign_in",
  facts,
  ownHosts: [],
});

/** A browser that records each fill and answers as told. */
function fakeDriver(
  answer: (request: BrowserFillLogin) => BrowserFillLoginResult = () => ({
    url: `https://${HOST}/home`,
    title: "Home",
    stage: "filled",
  }),
) {
  const fills: BrowserFillLogin[] = [];
  return {
    fills,
    driver: {
      fillLogin: async (request: BrowserFillLogin) => {
        fills.push(request);
        return answer(request);
      },
    },
  };
}

function withVault<T>(name: string, run: (vault: Vault) => Promise<T>): Promise<T> {
  return runInDurableObject(env.AGENT.getByName(`sign-in-${name}`), async (_instance, state) => {
    for (const table of VAULT_TABLES) state.storage.sql.exec(`DROP TABLE IF EXISTS ${table}`);
    const vault = new Vault(state.storage.sql, {
      fetch: async () => new Response("no request is sent for a browser sign-in", { status: 500 }),
    });
    await vault.open({ current: KEY, previous: undefined });
    return run(vault);
  });
}

async function saveLogin(
  vault: Vault,
  policy: Record<string, unknown> = {},
  value = PASSWORD,
  name = "App",
): Promise<string> {
  const saved = await vault.saveBotSecret({
    category: "site-login",
    name,
    value,
    policy: {
      botAccess: "first-use",
      bots: [BOT],
      hosts: [HOST],
      methods: ["GET"],
      login: FORM_LOGIN,
      ...policy,
    },
  });
  if (!saved.ok) throw new Error(saved.reason);
  return saved.id;
}

const signIn = (vault: Vault, id: string, facts = tainted, approved = false, path = "/login") =>
  vault.signInInBrowser(
    {
      secretId: id,
      url: `https://${HOST}${path}`,
      expected: { pathname: path, runId: "r1", tabId: "t1" },
    },
    callerWith(facts),
    fakeDriverFor.current,
    { approved },
  );
const fakeDriverFor: { current: ReturnType<typeof fakeDriver>["driver"] } = {
  current: fakeDriver().driver,
};

describe("the Vault's browser sign-in", () => {
  it("limits a login card to the owner's current task and site", () =>
    withVault("scope", async (vault) => {
      const id = await saveLogin(vault);
      const { driver, fills } = fakeDriver();
      const put = (host = HOST, coversSignIn = true) =>
        vault.putCardGrant({
          conversationId: BOT,
          botId: BOT,
          secretId: id,
          host,
          coversFirstRead: true,
          coversSignIn,
          run: { runFirst: 4, sinceEntry: 5 },
        });
      const attempt = (facts: AskFacts, sameRun = true) =>
        vault.signInInBrowser(
          { secretId: id, url: ORIGIN + "/login" },
          { ...callerWith(facts), card: { sameRun, cleanSinceCard: true } },
          driver,
        );
      put();
      for (const facts of [
        { ...tainted, nonOwnerInput: true },
        { ...tainted, automated: true },
        { ...tainted, privateOrigins: ["other.example.com"] },
      ])
        expect((await attempt(facts)).kind).toBe("ask");
      put("other.example.com");
      expect((await attempt(tainted)).kind).toBe("ask");
      put(HOST, false);
      expect((await attempt(tainted)).kind).toBe("ask");
      put();
      expect((await attempt(tainted, false)).kind).toBe("ask");
      expect(fills).toHaveLength(0);
      put();
      const concurrent = await Promise.all([attempt(tainted), attempt(tainted)]);
      expect(concurrent.filter((result) => result.kind === "signed-in")).toHaveLength(1);
      expect(fills).toHaveLength(1);
      expect((await attempt(tainted)).kind).toBe("ask");
    }));
  it("consumes the card even when the browser refuses the handoff", () =>
    withVault("failed-card", async (vault) => {
      const kept = await vault.putTemporaryLogin({
        conversationId: BOT,
        botId: BOT,
        host: HOST,
        name: "temporary",
        methods: ["GET"],
        username: USERNAME,
        password: PASSWORD,
        run: { runFirst: 7, sinceEntry: null },
        coversFirstRead: false,
        coversSignIn: true,
      });
      if (!kept.ok) throw new Error(kept.reason);
      const { driver, fills } = fakeDriver(() => {
        throw new Error("failed");
      });
      const attempt = () =>
        vault.signInInBrowser(
          { secretId: kept.id, url: ORIGIN + "/login" },
          { ...callerWith(tainted), card: { sameRun: true, cleanSinceCard: false } },
          driver,
        );
      expect((await attempt()).kind).toBe("failed");
      expect((await attempt()).kind).toBe("ask");
      expect(fills).toHaveLength(1);
    }));
  it("asks after MiPi read a page, types the login once approved, and never remembers the site", () =>
    withVault("tainted", async (vault) => {
      const id = await saveLogin(vault);
      const browser = fakeDriver();
      fakeDriverFor.current = browser.driver;
      expect(await signIn(vault, id)).toEqual({
        kind: "ask",
        secretName: "App",
        account: USERNAME,
        host: HOST,
        path: "/login",
        reason: "untrusted-run",
      });
      expect(browser.fills).toEqual([]);
      const result = await signIn(vault, id, tainted, true);
      expect(result).toEqual({
        kind: "signed-in",
        page: { url: `https://${HOST}/home`, title: "Home" },
        stage: "filled",
      });
      // A saved form login has no `mode`: its field names still go as hints (Spec v3.1).
      expect(browser.fills).toEqual([
        {
          origin: `https://${HOST}`,
          username: USERNAME,
          password: PASSWORD,
          expectedPathname: "/login",
          expectedRunId: "r1",
          expectedTabId: "t1",
          fields: { username: "email", password: "pass" },
        },
      ]);
      expect(vault.botSecret(id)?.policy.approvedHosts).toBeUndefined();
      const audit = vault.readAudit();
      expect(audit.at(-1)).toMatchObject({
        tool: "browser_sign_in",
        method: "BROWSER",
        host: HOST,
        path: "/login",
        decision: "approved",
      });
      expect(JSON.stringify(audit)).not.toContain(PASSWORD);
    }));

  it("on a page the owner opened (a clean chat), remembers the site after a full sign-in only", () =>
    withVault("clean", async (vault) => {
      const id = await saveLogin(vault);
      const partial = fakeDriver(() => ({
        url: `https://${HOST}/login`,
        title: "",
        stage: "username-only",
      }));
      fakeDriverFor.current = partial.driver;
      expect((await signIn(vault, id, clean)).kind).toBe("ask");
      expect((await signIn(vault, id, clean, true)).kind).toBe("signed-in");
      expect(vault.botSecret(id)?.policy.approvedHosts).toBeUndefined();
      fakeDriverFor.current = fakeDriver().driver;
      expect((await signIn(vault, id, clean, true)).kind).toBe("signed-in");
      expect(vault.botSecret(id)?.policy.approvedHosts).toEqual([HOST]);
      // Remembered: the next clean sign-in goes without asking, and a tainted one still asks.
      expect((await signIn(vault, id, clean)).kind).toBe("signed-in");
      expect((await signIn(vault, id, tainted)).kind).toBe("ask");
    }));

  it("goes unasked under auto access only in a clean chat", () =>
    withVault("auto", async (vault) => {
      const id = await saveLogin(vault, { botAccess: "auto" });
      fakeDriverFor.current = fakeDriver().driver;
      expect((await signIn(vault, id, clean)).kind).toBe("signed-in");
      expect((await signIn(vault, id, tainted)).kind).toBe("ask");
      expect(
        (await signIn(vault, id, { ...clean, privateOrigins: ["mail.example.com"] })).kind,
      ).toBe("ask");
    }));

  it("refuses before asking for a browser-only login, a header secret, another bot or another site", () =>
    withVault("refusals", async (vault) => {
      const browserOnly = await saveLogin(
        vault,
        { botAccess: "approve", login: { mode: "browser", username: USERNAME } },
        "",
      );
      const header = await vault.saveBotSecret({
        category: "token",
        name: "Token",
        value: "token-value-long-enough-123",
        policy: {
          botAccess: "approve",
          bots: [BOT],
          hosts: [HOST],
          methods: ["GET"],
          inject: { header: "Authorization", template: "Bearer {}" },
        },
      });
      if (!header.ok) throw new Error(header.reason);
      const other = await saveLogin(vault, { bots: [BOT + 1] }, PASSWORD, "App (other bot)");
      const login = await saveLogin(vault, { botAccess: "approve" }, PASSWORD, "App (mine)");
      const browser = fakeDriver();
      fakeDriverFor.current = browser.driver;
      expect(await signIn(vault, browserOnly)).toEqual({
        kind: "refused",
        reason: "App has no password stored; use browser_ask_owner so the owner can sign in",
      });
      expect(await signIn(vault, header.id)).toMatchObject({
        kind: "refused",
        reason: expect.stringMatching(/isn't a site login/),
      });
      expect(await signIn(vault, other)).toMatchObject({ kind: "refused" });
      const elsewhere = await vault.signInInBrowser(
        { secretId: login, url: "https://evil.example.net/login" },
        callerWith(clean),
        browser.driver,
        { approved: true },
      );
      expect(elsewhere.kind).toBe("refused");
      const plain = await vault.signInInBrowser(
        { secretId: login, url: `http://${HOST}/login` },
        callerWith(clean),
        browser.driver,
        { approved: true },
      );
      expect(plain.kind).toBe("refused");
      expect(browser.fills).toEqual([]);
      expect(vault.readAudit().every(({ decision }) => decision === "refused")).toBe(true);
    }));

  it("refuses an approved sign-in whose login was deleted or expired while the card waited", () =>
    withVault("revoked", async (vault) => {
      const browser = fakeDriver();
      fakeDriverFor.current = browser.driver;
      const deleted = await saveLogin(vault, { botAccess: "approve" });
      expect((await signIn(vault, deleted)).kind).toBe("ask");
      vault.removeBotSecret(deleted);
      expect((await signIn(vault, deleted, tainted, true)).kind).toBe("refused");
      const expiring = await saveLogin(vault, { botAccess: "approve", expiresAt: Date.now() + 1 });
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(await signIn(vault, expiring, tainted, true)).toEqual({
        kind: "refused",
        reason: "App has expired",
      });
      expect(browser.fills).toEqual([]);
    }));

  it("scrubs the password from what the browser says, and names other failures only", () =>
    withVault("scrub", async (vault) => {
      const id = await saveLogin(vault, { botAccess: "auto" });
      fakeDriverFor.current = fakeDriver(() => {
        throw new BrowserError(`The page answered ${PASSWORD} as an error`);
      }).driver;
      const said = await signIn(vault, id, clean);
      expect(said.kind).toBe("failed");
      expect(JSON.stringify(said)).not.toContain(PASSWORD);
      fakeDriverFor.current = fakeDriver(() => {
        throw new Error(`internal ${PASSWORD}`);
      }).driver;
      expect(await signIn(vault, id, clean)).toEqual({
        kind: "failed",
        reason: "the browser failed; try again",
      });
      fakeDriverFor.current = fakeDriver(() => ({
        url: `https://${HOST}/home?echo=${PASSWORD}`,
        title: `Welcome ${PASSWORD}`,
        stage: "filled",
      })).driver;
      expect(JSON.stringify(await signIn(vault, id, clean))).not.toContain(PASSWORD);
      expect(JSON.stringify(vault.readAudit())).not.toContain(PASSWORD);
    }));
});
