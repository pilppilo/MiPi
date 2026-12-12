/**
 * What MiPi does to a page through the DevTools protocol (MIPI-118): attach to the tab, open an address, read the
 * accessibility tree as text, click, type and take a screenshot. Only the domains `cdp.ts` allows are used; clicks and
 * keys go through `Input`, as a person's would, never through script in the page.
 *
 * Runs inside `MipiSandbox`: no Pi Durable import, no secret.
 */
import { CdpError, type CdpConnection } from "./cdp.ts";

/** Where the tab is. */
export interface PageInfo {
  readonly url: string;
  readonly title: string;
}

/** The accessibility tree as text, and the DOM node each ref points at. */
export interface FormattedTree {
  readonly text: string;
  /** `e12` → the node's `backendDOMNodeId`. */
  readonly refs: Readonly<Record<string, number>>;
  readonly cut: boolean;
}

/** Roles a click or typing acts on: each gets a ref. */
const ACTIONABLE_ROLES: ReadonlySet<string> = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "checkbox",
  "radio",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "tab",
  "option",
  "switch",
  "slider",
  "spinbutton",
  "listbox",
  "treeitem",
]);

/** Roles that are only structure: not printed, their children are. */
const SILENT_ROLES: ReadonlySet<string> = new Set([
  "none",
  "generic",
  "InlineTextBox",
  "LineBreak",
  "RootWebArea",
  "WebArea",
]);

/** States worth naming after a node. */
const STATES = ["checked", "selected", "expanded", "disabled", "required", "pressed"] as const;

const MAX_NAME = 200;
const MAX_DEPTH = 24;

type AxValue = { readonly value?: unknown };
type AxNode = {
  readonly nodeId: string;
  readonly ignored: boolean;
  readonly role: string;
  readonly name: string;
  readonly value: string;
  readonly states: readonly string[];
  readonly focusable: boolean;
  /** Text can be typed into it (`editable`): a text field, a search box, a content-editable region. */
  readonly editable: boolean;
  readonly childIds: readonly string[];
  readonly parentId: string | undefined;
  readonly backendDOMNodeId: number | undefined;
};

const text = (value: unknown): string =>
  typeof value === "string" ? value : typeof value === "number" ? String(value) : "";

const axText = (field: unknown): string =>
  typeof field === "object" && field !== null ? text((field as AxValue).value) : "";

const oneLine = (value: string): string => {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length > MAX_NAME ? `${flat.slice(0, MAX_NAME - 1)}…` : flat;
};

/** The browser's nodes, read at the trust boundary: anything malformed is dropped. */
function readNodes(raw: unknown): AxNode[] {
  if (!Array.isArray(raw)) return [];
  const nodes: AxNode[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const node = item as Record<string, unknown>;
    if (typeof node["nodeId"] !== "string") continue;
    const states: string[] = [];
    let focusable = false;
    let editable = false;
    if (Array.isArray(node["properties"])) {
      for (const property of node["properties"]) {
        if (typeof property !== "object" || property === null) continue;
        const name = (property as Record<string, unknown>)["name"];
        const value = ((property as Record<string, unknown>)["value"] as AxValue | undefined)
          ?.value;
        if (name === "focusable" && value === true) focusable = true;
        if (name === "editable" && typeof value === "string" && value !== "") editable = true;
        if (typeof name === "string" && (STATES as readonly string[]).includes(name)) {
          if (value === true || value === "true" || value === "mixed") states.push(name);
        }
      }
    }
    nodes.push({
      nodeId: node["nodeId"],
      ignored: node["ignored"] === true,
      role: axText(node["role"]),
      name: axText(node["name"]),
      value: axText(node["value"]),
      states,
      focusable,
      editable,
      childIds: Array.isArray(node["childIds"])
        ? node["childIds"].filter((id): id is string => typeof id === "string")
        : [],
      parentId: typeof node["parentId"] === "string" ? node["parentId"] : undefined,
      backendDOMNodeId:
        typeof node["backendDOMNodeId"] === "number" ? node["backendDOMNodeId"] : undefined,
    });
  }
  return nodes;
}

/** Roles that hold typed text, besides any node marked `editable`. */
const TEXT_ROLES: ReadonlySet<string> = new Set(["textbox", "searchbox", "combobox", "spinbutton"]);

/** The redaction after a sign-in (`sign-in.ts`): every typed value is hidden but the username's. */
export interface TreeRedaction {
  /** The username field MiPi filled, whose value stays readable; absent when none was filled. */
  readonly keep?: number;
}

/** The value printed for a redacted field. */
export const REDACTED = "[redacted]";

/**
 * `Accessibility.getFullAXTree`'s nodes as indented text, one node per line, at most `maxChars` characters. Each node a
 * click or typing can act on ends with a ref (`[e12]`), numbered in page order. With `redact` (MiPi just typed a
 * password on this page), every field text can be typed into is sealed, value and children, but the username's: a
 * "Show password" button may have swapped the password field for a plain text field MiPi never saw.
 */
export function formatTree(raw: unknown, maxChars: number, redact?: TreeRedaction): FormattedTree {
  const nodes = readNodes(raw);
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  const root = nodes.find((node) => node.parentId === undefined || !byId.has(node.parentId));
  const lines: string[] = [];
  const refs: Record<string, number> = {};
  let length = 0;
  let cut = false;
  let next = 1;
  const seen = new Set<string>();

  const visit = (node: AxNode, depth: number, parentName: string): void => {
    if (cut || seen.has(node.nodeId)) return;
    seen.add(node.nodeId);
    let childDepth = depth;
    let name = parentName;
    // After a sign-in (`redact`), a field text can be typed into is sealed: its value is hidden, and so are its
    // children, where Chromium also puts the typed text (a `StaticText` under the field, or a content-editable
    // region's text). Only the username MiPi filled stays readable.
    const sealed =
      redact !== undefined &&
      (node.editable || TEXT_ROLES.has(node.role)) &&
      node.backendDOMNodeId !== redact.keep;
    const printable =
      !node.ignored &&
      !SILENT_ROLES.has(node.role) &&
      node.role !== "" &&
      !(node.role === "StaticText" && (node.name.trim() === "" || node.name.trim() === parentName));
    if (printable) {
      const actionable =
        node.backendDOMNodeId !== undefined &&
        !node.states.includes("disabled") &&
        (ACTIONABLE_ROLES.has(node.role) || node.focusable);
      const label = oneLine(node.name);
      const value = sealed && node.value !== "" ? REDACTED : oneLine(node.value);
      let line =
        "  ".repeat(Math.min(depth, MAX_DEPTH)) +
        (node.role === "StaticText" ? "text" : node.role) +
        (label === "" ? "" : ` "${label}"`) +
        (value === "" || value === label ? "" : ` value="${value}"`) +
        (node.states.length === 0 ? "" : ` (${node.states.join(", ")})`);
      const ref = actionable ? `e${next}` : undefined;
      if (ref !== undefined) line += ` [${ref}]`;
      if (length + line.length + 1 > maxChars) {
        cut = true;
        return;
      }
      // Recorded only for a line the model sees: a ref past the cut would point at something it never read.
      if (ref !== undefined) {
        refs[ref] = node.backendDOMNodeId!;
        next++;
      }
      lines.push(line);
      length += line.length + 1;
      childDepth = depth + 1;
      name = node.name.trim();
    }
    if (sealed) return;
    for (const id of node.childIds) {
      const child = byId.get(id);
      if (child !== undefined) visit(child, childDepth, name);
    }
  };
  if (root !== undefined) visit(root, 0, "");
  return { text: lines.join("\n"), refs, cut };
}

const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};

/** The ids of the browser's open tabs, in the browser's order. */
export async function pageTargets(cdp: CdpConnection): Promise<string[]> {
  const { targetInfos } = await cdp.send("Target.getTargets");
  return (Array.isArray(targetInfos) ? targetInfos : [])
    .map(record)
    .filter((info) => info["type"] === "page" && !text(info["url"]).startsWith("devtools:"))
    .map((info) => text(info["targetId"]))
    .filter((id) => id !== "");
}

/** The tab MiPi works in, attached. */
export interface AttachedPage {
  readonly targetId: string;
  readonly sessionId: string;
}

/** How long a browser with no tab gets to open its own before MiPi opens one (`attachToPage`). */
export const FIRST_TAB_MS = 10_000;
const FIRST_TAB_POLL_MS = 100;

/**
 * Attaches to `preferred` when that tab is still open, else to the browser's first tab, and brings it to the front so
 * the owner's view shows the tab MiPi works in.
 *
 * Chromium's DevTools port answers before its first window opens (right after a start, or after start.sh brings a
 * closed Chromium back). A tab opened then lands in a window of its own, and Chromium's own window then covers it: the
 * owner watched a blank page while MiPi signed in behind it (MIPI-118). So a browser with no tab gets `firstTabMs` to
 * open one, and MiPi opens a tab only if none came.
 */
export async function attachToPage(
  cdp: CdpConnection,
  preferred?: string,
  firstTabMs: number = FIRST_TAB_MS,
): Promise<AttachedPage> {
  let targets = await pageTargets(cdp);
  for (const deadline = Date.now() + firstTabMs; targets.length === 0 && Date.now() < deadline;) {
    await new Promise((resolve) => setTimeout(resolve, FIRST_TAB_POLL_MS));
    targets = await pageTargets(cdp);
  }
  let targetId =
    preferred !== undefined && targets.includes(preferred) ? preferred : (targets[0] ?? "");
  if (targetId === "") {
    targetId = text((await cdp.send("Target.createTarget", { url: "about:blank" }))["targetId"]);
  }
  const sessionId = text(
    (await cdp.send("Target.attachToTarget", { targetId, flatten: true }))["sessionId"],
  );
  if (sessionId === "") throw new CdpError("The browser didn't give a session for its tab.");
  // Page events (load) only; no Runtime, no Network.
  await cdp.send("Page.enable", {}, sessionId);
  await cdp.send("Page.bringToFront", {}, sessionId);
  return { targetId, sessionId };
}

/**
 * Answers every JavaScript dialog a page opens while this connection is open, on any of its tabs, so `alert`,
 * `confirm`, `prompt` or "leave this page?" never holds a call until it times out. Leaving a page is allowed, since the
 * caller asked to go; a question is answered no, since only the owner may confirm what a page asks. Chromium reports a
 * dialog already open when `Page.enable` runs, so one left from before is answered too. Set it before attaching.
 */
export function dismissDialogs(cdp: CdpConnection): void {
  cdp.on("Page.javascriptDialogOpening", (params, sessionId) => {
    if (sessionId === undefined) return;
    void cdp
      .send("Page.handleJavaScriptDialog", { accept: params["type"] === "beforeunload" }, sessionId)
      .catch(() => {
        // The dialog closed meanwhile, or the connection did: nothing is waiting on it.
      });
  });
}

/** The tab's current address and title. */
export async function currentPage(cdp: CdpConnection, sessionId: string): Promise<PageInfo> {
  const history = await cdp.send("Page.getNavigationHistory", {}, sessionId);
  const entries = Array.isArray(history["entries"]) ? history["entries"].map(record) : [];
  const index = typeof history["currentIndex"] === "number" ? history["currentIndex"] : -1;
  const entry = entries[index] ?? {};
  // The history keeps the address that was asked for even when Chromium showed its error page instead; only the main
  // frame says so (`unreachableUrl`, or its own `chrome-error:` address). Report the error page, so the caller can
  // tell a failed load from a page.
  const { frameTree } = await cdp.send("Page.getFrameTree", {}, sessionId);
  const frame = record(record(frameTree)["frame"]);
  if (text(frame["unreachableUrl"]) !== "" || text(frame["url"]).startsWith("chrome-error:")) {
    return { url: CHROME_ERROR_URL, title: "" };
  }
  return { url: text(entry["url"]), title: text(entry["title"]) };
}

/** Where Chromium shows a page that failed to load. */
export const CHROME_ERROR_URL = "chrome-error://chromewebdata/";

/** How long a page may take to load after it was asked for. */
export const LOAD_TIMEOUT_MS = 15_000;
/** How long after a click or a key to wait for a navigation to start. */
const NAVIGATION_START_MS = 1_000;

/** Opens `url` in the tab and waits for it to load (or the deadline: a slow page is read as far as it got). */
export async function navigate(
  cdp: CdpConnection,
  sessionId: string,
  url: string,
): Promise<PageInfo> {
  const loaded = untilLoaded(cdp, sessionId, await mainFrameId(cdp, sessionId), LOAD_TIMEOUT_MS);
  const result = await cdp.send("Page.navigate", { url }, sessionId);
  const errorText = text(result["errorText"]);
  if (errorText !== "") {
    throw new CdpError(
      errorText === "net::ERR_BLOCKED_BY_ADMINISTRATOR"
        ? "The browser blocks that address."
        : `The page didn't open (${errorText}).`,
    );
  }
  // A same-document navigation (a #hash, about:blank again) has no loader and fires no load event.
  if (text(result["loaderId"]) !== "") await loaded;
  return currentPage(cdp, sessionId);
}

/**
 * Resolves when the main frame `frameId` has loaded or stopped loading, or after `timeoutMs`. A navigation that aborts,
 * is blocked, answers 204 or starts a download never fires load, but it does stop loading; an iframe doesn't count.
 */
function untilLoaded(
  cdp: CdpConnection,
  sessionId: string,
  frameId: string,
  timeoutMs: number,
): Promise<unknown> {
  return Promise.race([
    cdp.waitFor("Page.loadEventFired", sessionId, timeoutMs),
    cdp.waitFor(
      "Page.frameStoppedLoading",
      sessionId,
      timeoutMs,
      (params) => params["frameId"] === frameId,
    ),
  ]);
}

/** The tab's main frame: the one whose navigation an action waits for. */
export async function mainFrameId(cdp: CdpConnection, sessionId: string): Promise<string> {
  const { frameTree } = await cdp.send("Page.getFrameTree", {}, sessionId);
  return text(record(record(frameTree)["frame"])["id"]);
}

/** Runs `act`, then waits for the navigation it started in the main frame, if any (an ad's iframe doesn't count). */
async function settle(
  cdp: CdpConnection,
  sessionId: string,
  act: () => Promise<void>,
): Promise<PageInfo> {
  const frameId = await mainFrameId(cdp, sessionId);
  const started = cdp.waitFor(
    "Page.frameStartedLoading",
    sessionId,
    NAVIGATION_START_MS,
    (params) => params["frameId"] === frameId,
  );
  const finished = untilLoaded(cdp, sessionId, frameId, LOAD_TIMEOUT_MS);
  await act();
  if ((await started) !== undefined) await finished;
  return currentPage(cdp, sessionId);
}

/**
 * Waits up to `timeoutMs` for a tab MiPi just attached to finish loading: its load event, or its main frame stopping.
 * A tab that already loaded fires neither, so this is the most it costs.
 */
export async function waitUntilLoaded(
  cdp: CdpConnection,
  sessionId: string,
  timeoutMs: number,
): Promise<void> {
  await untilLoaded(cdp, sessionId, await mainFrameId(cdp, sessionId), timeoutMs);
}

/** Makes the tab's DOM available to node calls by `backendNodeId`. */
async function loadDocument(cdp: CdpConnection, sessionId: string): Promise<void> {
  await cdp.send("DOM.getDocument", { depth: 0 }, sessionId);
}

/** The browser's wording for a node call that failed, as plain words for the model. */
const gone = (error: unknown): never => {
  if (error instanceof CdpError && /box model/i.test(error.message)) {
    throw new CdpError(
      "That element has no size on the page (hidden or collapsed); take a new snapshot.",
    );
  }
  if (error instanceof CdpError && /node|found|document/i.test(error.message)) {
    throw new CdpError("That element is no longer on the page; take a new snapshot.");
  }
  throw error;
};

/** The middle of a node's border box, scrolled into view. */
async function centerOf(
  cdp: CdpConnection,
  sessionId: string,
  backendNodeId: number,
): Promise<{ readonly x: number; readonly y: number }> {
  await cdp.send("DOM.scrollIntoViewIfNeeded", { backendNodeId }, sessionId).catch(gone);
  const { model } = await cdp.send("DOM.getBoxModel", { backendNodeId }, sessionId).catch(gone);
  const border = record(model)["border"];
  const quad = Array.isArray(border)
    ? border.filter((n): n is number => typeof n === "number")
    : [];
  if (quad.length !== 8) throw new CdpError("That element has no size on the page to click.");
  return {
    x: (quad[0]! + quad[2]! + quad[4]! + quad[6]!) / 4,
    y: (quad[1]! + quad[3]! + quad[5]! + quad[7]!) / 4,
  };
}

async function mouseClick(
  cdp: CdpConnection,
  sessionId: string,
  point: { readonly x: number; readonly y: number },
): Promise<void> {
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...point }, sessionId);
  for (const type of ["mousePressed", "mouseReleased"] as const) {
    await cdp.send(
      "Input.dispatchMouseEvent",
      { type, ...point, button: "left", buttons: 1, clickCount: 1 },
      sessionId,
    );
  }
}

export async function key(
  cdp: CdpConnection,
  sessionId: string,
  down: Record<string, unknown>,
): Promise<void> {
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", ...down }, sessionId);
  const { text: _text, commands: _commands, ...up } = down;
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...up }, sessionId);
}

/** Clicks the middle of the node, as a mouse would. */
export async function clickNode(
  cdp: CdpConnection,
  sessionId: string,
  backendNodeId: number,
): Promise<PageInfo> {
  await loadDocument(cdp, sessionId);
  const point = await centerOf(cdp, sessionId, backendNodeId);
  return settle(cdp, sessionId, () => mouseClick(cdp, sessionId, point));
}

/** Focuses the node, replaces its text with `value` and presses Enter when `submit`. */
export async function typeInto(
  cdp: CdpConnection,
  sessionId: string,
  backendNodeId: number,
  value: string,
  submit: boolean,
): Promise<PageInfo> {
  await loadDocument(cdp, sessionId);
  await cdp.send("DOM.focus", { backendNodeId }, sessionId).catch(gone);
  await key(cdp, sessionId, {
    key: "a",
    code: "KeyA",
    windowsVirtualKeyCode: 65,
    modifiers: 2,
    commands: ["selectAll"],
  });
  await key(cdp, sessionId, { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
  if (value !== "") await cdp.send("Input.insertText", { text: value }, sessionId);
  if (!submit) return currentPage(cdp, sessionId);
  return settle(cdp, sessionId, () =>
    key(cdp, sessionId, { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" }),
  );
}

/** JPEG qualities tried, best first, until the screenshot fits. */
const QUALITIES = [80, 60, 40, 25] as const;

/** The visible part of the page as a base64 JPEG of at most `maxBytes` bytes. */
export async function screenshot(
  cdp: CdpConnection,
  sessionId: string,
  maxBytes: number,
): Promise<string> {
  for (const quality of QUALITIES) {
    const data = text(
      (await cdp.send("Page.captureScreenshot", { format: "jpeg", quality }, sessionId))["data"],
    );
    if (data === "") throw new CdpError("The browser returned an empty screenshot.");
    if (Math.floor((data.length * 3) / 4) <= maxBytes) return data;
  }
  throw new CdpError("The screenshot is too large even at low quality; use a snapshot instead.");
}

/** The tree, read through `Accessibility` only. */
export async function readTree(
  cdp: CdpConnection,
  sessionId: string,
  maxChars: number,
  redact?: TreeRedaction,
): Promise<FormattedTree> {
  const { nodes } = await cdp.send("Accessibility.getFullAXTree", {}, sessionId);
  return formatTree(nodes, maxChars, redact);
}

/**
 * Presses Enter in the focused field and waits for the navigation it started, if any. Says whether one started, so a
 * sign-in can try the form's button when Enter did nothing.
 */
export async function pressEnter(
  cdp: CdpConnection,
  sessionId: string,
  startMs: number = NAVIGATION_START_MS,
): Promise<{ readonly page: PageInfo; readonly navigated: boolean }> {
  const frameId = await mainFrameId(cdp, sessionId);
  const started = cdp.waitFor(
    "Page.frameStartedLoading",
    sessionId,
    startMs,
    (params) => params["frameId"] === frameId,
  );
  const finished = untilLoaded(cdp, sessionId, frameId, LOAD_TIMEOUT_MS);
  await key(cdp, sessionId, { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
  const navigated = (await started) !== undefined;
  if (navigated) await finished;
  return { page: await currentPage(cdp, sessionId), navigated };
}

/**
 * Which document the tab shows: its address and the main frame's loader. A reload or a new page gets a new loader; a
 * script that only rewrites the address (`pushState`) keeps it.
 */
export async function documentMark(
  cdp: CdpConnection,
  sessionId: string,
): Promise<{ readonly url: string; readonly loaderId: string }> {
  const { frameTree } = await cdp.send("Page.getFrameTree", {}, sessionId);
  const frame = record(record(frameTree)["frame"]);
  return { url: (await currentPage(cdp, sessionId)).url, loaderId: text(frame["loaderId"]) };
}

/** What a click or a key did to MiPi's tab, for the sandbox to record. */
export interface ActOutcome {
  readonly page: PageInfo & { readonly newTab?: boolean };
  /** The refs of the latest snapshot no longer point into this page (it moved, or another tab took over). */
  readonly refsStale: boolean;
  /** The tab MiPi works in now, when the action opened a new one. */
  readonly tab?: AttachedPage;
}

/**
 * Runs a click or a key on `page`. When the tab moved to another address, the refs are stale: they belong to the page
 * before, and a node id can be reused by the next one. When it opened a tab (a `target="_blank"` link), that tab
 * becomes the one MiPi works in and the one before is closed, so tabs don't pile up in the container.
 */
export async function actAndFollow(
  cdp: CdpConnection,
  page: AttachedPage,
  act: () => Promise<PageInfo>,
  newTabLoadMs: number,
): Promise<ActOutcome> {
  const before = new Set(await pageTargets(cdp));
  const startUrl = (await currentPage(cdp, page.sessionId)).url;
  const result = await act();
  const newest = (await pageTargets(cdp)).filter((id) => !before.has(id)).at(-1);
  if (newest === undefined || newest === page.targetId) {
    return { page: result, refsStale: result.url !== startUrl };
  }
  const tab = await attachToPage(cdp, newest);
  await cdp.send("Target.closeTarget", { targetId: page.targetId }).catch(() => undefined);
  await waitUntilLoaded(cdp, tab.sessionId, newTabLoadMs);
  return {
    page: { ...(await currentPage(cdp, tab.sessionId)), newTab: true },
    refsStale: true,
    tab,
  };
}
