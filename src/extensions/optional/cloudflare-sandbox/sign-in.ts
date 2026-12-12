/**
 * Signing in on the page open in the browser (MIPI-118 PR 3d): the Vault resolved a login and the owner approved it, and
 * this types it into the page's own sign-in form and submits it. Only through `DOM`, `Page`, `Input` and
 * `Accessibility`, as a person's keyboard would; never script in the page, never cookies.
 *
 * The page's own script keeps running while MiPi types (without `Runtime`, nothing can pause it), so each field is
 * checked once more just before its text goes in, as late as one round trip allows:
 *
 * - nothing navigated the main frame since MiPi began on the field (`Page.frameStartedLoading`, `Page.frameNavigated`);
 * - the page is still exactly the approved `https:` origin;
 * - the field is still an enabled, writable, visible `<input>`, and for a password still `type="password"`;
 * - and, last, it still has focus (`Accessibility.getPartialAXTree`): `Input.insertText` types into whatever has focus,
 *   not into a node, so a page that moved focus elsewhere after `DOM.focus` gets nothing.
 *
 * Fields are looked up in the main document only, by what they are (a password goes only into `type="password"`),
 * never by a ref the model chose. A login inside a shadow root or an iframe isn't found: the sign-in refuses, and the
 * owner signs in themselves (`browser_ask_owner`).
 *
 * Runs inside `MipiSandbox`. The password passes through and is kept nowhere: not in storage, a log, an error or a
 * return value. What is kept is which field held it (`SensitiveFill`), so later reads of the page hide it.
 */
import { CdpError, type CdpConnection } from "./cdp.ts";
import {
  clickNode,
  currentPage,
  documentMark,
  key,
  mainFrameId,
  type PageInfo,
  pressEnter,
} from "./page-actions.ts";

/** What the Vault sends to fill (`FillLoginRequest` over RPC). */
export interface FillLogin {
  /** The approved origin, exactly: `https://host[:port]`. */
  readonly origin: string;
  readonly username: string;
  readonly password: string;
  /** A saved form login's field names (`name` or `id`): hints, checked like any other field. */
  readonly fields?: { readonly username?: string; readonly password?: string };
}

/** The password field MiPi filled, and the document it was filled in: until that document goes, reads hide it. */
export interface SensitiveFill {
  readonly passwordNodeId: number;
  /** The username field MiPi filled on the same page, whose value reads may still show. */
  readonly usernameNodeId?: number;
  readonly url: string;
  readonly loaderId: string;
}

export type FillStage = "filled" | "username-only";

/** How long a two-step sign-in may take to show its password field after the username was sent. */
export const PASSWORD_STEP_WAIT_MS = 5_000;
const PASSWORD_STEP_POLL_MS = 250;
/** How long after Enter to wait for a page load to start: a sign-in that sends by script loads none. */
const SUBMIT_START_MS = 2_000;
/** The most inputs read on one page: a sign-in page has a handful. */
const MAX_INPUTS = 200;

/** A plain refusal: the model and the owner may read it, and it never names a value typed. */
const refuse = (reason: string): never => {
  throw new CdpError(reason);
};

const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};

const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** One `<input>` of the main document, as `DOM.describeNode` and `DOM.getBoxModel` report it. */
interface Field {
  readonly backendNodeId: number;
  readonly type: string;
  readonly name: string;
  readonly id: string;
  readonly autocomplete: string;
  readonly usable: boolean;
  /** The `<form>` it is in (its node id), or undefined outside any form. */
  readonly form: number | undefined;
}

/** `DOM.describeNode`'s flat `[name, value, …]` attribute list as a map, names lower-cased. */
function attributesOf(node: Record<string, unknown>): Map<string, string> {
  const list = Array.isArray(node["attributes"]) ? node["attributes"] : [];
  const map = new Map<string, string>();
  for (let i = 0; i + 1 < list.length; i += 2) {
    map.set(text(list[i]).toLowerCase(), text(list[i + 1]));
  }
  return map;
}

/** Whether the node has a box with some size: displayed, not collapsed. A node detached from the page has none. */
async function visible(
  cdp: CdpConnection,
  sessionId: string,
  target: { readonly nodeId: number } | { readonly backendNodeId: number },
): Promise<boolean> {
  try {
    const { model } = await cdp.send("DOM.getBoxModel", target, sessionId);
    const width = record(model)["width"];
    const height = record(model)["height"];
    return typeof width === "number" && typeof height === "number" && width > 0 && height > 0;
  } catch {
    return false;
  }
}

/** The node's own description, or undefined when it is gone. */
async function describe(
  cdp: CdpConnection,
  sessionId: string,
  target: { readonly nodeId: number } | { readonly backendNodeId: number },
): Promise<Record<string, unknown> | undefined> {
  try {
    return record((await cdp.send("DOM.describeNode", target, sessionId))["node"]);
  } catch {
    return undefined;
  }
}

/** An `<input>` text can be typed into: enabled, writable, not `type="hidden"`. Visibility is checked apart. */
function writable(node: Record<string, unknown>, attributes: Map<string, string>): boolean {
  return (
    text(node["nodeName"]).toUpperCase() === "INPUT" &&
    !attributes.has("disabled") &&
    !attributes.has("readonly") &&
    !attributes.has("hidden") &&
    (attributes.get("type") ?? "").toLowerCase() !== "hidden"
  );
}

/** Every `<input>` of the main document, in page order. Never inside an iframe or a shadow root. */
async function inputsOf(cdp: CdpConnection, sessionId: string): Promise<Field[]> {
  const { root } = await cdp.send("DOM.getDocument", { depth: 0 }, sessionId);
  const rootId = record(root)["nodeId"];
  if (typeof rootId !== "number") return [];
  const { nodeIds } = await cdp.send(
    "DOM.querySelectorAll",
    { nodeId: rootId, selector: "input" },
    sessionId,
  );
  const ids = (Array.isArray(nodeIds) ? nodeIds : [])
    .filter((id): id is number => typeof id === "number")
    .slice(0, MAX_INPUTS);
  // Which form each input is in: a login's username is looked for in its password's form, not a newsletter's.
  const formOf = new Map<number, number>();
  for (const formId of await query(cdp, sessionId, rootId, "form")) {
    for (const nodeId of await query(cdp, sessionId, formId, "input")) formOf.set(nodeId, formId);
  }
  const fields: Field[] = [];
  for (const nodeId of ids) {
    const node = await describe(cdp, sessionId, { nodeId });
    const backendNodeId = node?.["backendNodeId"];
    if (node === undefined || typeof backendNodeId !== "number") continue;
    const attributes = attributesOf(node);
    fields.push({
      backendNodeId,
      type: (attributes.get("type") ?? "text").toLowerCase(),
      name: attributes.get("name") ?? "",
      id: attributes.get("id") ?? "",
      autocomplete: (attributes.get("autocomplete") ?? "").toLowerCase(),
      usable: writable(node, attributes) && (await visible(cdp, sessionId, { nodeId })),
      form: formOf.get(nodeId),
    });
  }
  return fields;
}

/** Only the presence of a usable verification field leaves the browser. */
export async function asksForCode(cdp: CdpConnection, sessionId: string): Promise<boolean> {
  const hint =
    /(?:^|[^a-z])(?:otp|totp|mfa|2fa|code|verification)(?:[^a-z]|$)|(?:otp|totp|mfa|2fa|verification|auth|security|login|one.?time)code|(?:^|[_-])otpinput/i;
  // Joined names (otpCode, mfa_code, totpcode) count too. A landing page can carry an ordinary "…code" field
  // (zip_code, promoCode); those aren't a sign-in step.
  const notACode =
    /(?:zip|postal|post|promo|coupon|discount|voucher|gift|country|area|invite|invitation|referral)[_-]?code/i;
  const hints = (value: string) => hint.test(value) && !notACode.test(value);
  return (await inputsOf(cdp, sessionId)).some(
    (field) =>
      field.usable &&
      ["text", "tel", "number", "password", ""].includes(field.type) &&
      (field.autocomplete.split(/\s+/).includes("one-time-code") ||
        hints(field.name) ||
        hints(field.id)),
  );
}

const TEXT_TYPES: ReadonlySet<string> = new Set(["text", "email", "tel", ""]);
const USERNAME_HINT = /user|e-?mail|login|account|identifier|handle/i;

const named = (field: Field, hint: string | undefined): boolean =>
  hint !== undefined && hint !== "" && (field.name === hint || field.id === hint);

/**
 * The password field: the saved name or id only if it is a `type="password"` input, else the first usable one. A
 * password never goes into any other input, whatever a hint or the page says.
 */
export function pickPassword(fields: readonly Field[], hint?: string): Field | undefined {
  const passwords = fields.filter((field) => field.usable && field.type === "password");
  return passwords.find((field) => named(field, hint)) ?? passwords[0];
}

/** Which username field a sign-in uses: one, none, or several it can't tell apart (it then refuses). */
export type UsernamePick =
  | { readonly kind: "one"; readonly field: Field }
  | { readonly kind: "none" }
  | { readonly kind: "ambiguous" };

const tokens = (field: Field): readonly string[] => field.autocomplete.split(/\s+/);

/** Something on the field itself says it takes a login name: the saved name, `autocomplete`, its type or its name. */
const looksLikeUsername = (field: Field, hint: string | undefined): boolean =>
  named(field, hint) ||
  tokens(field).includes("username") ||
  tokens(field).includes("email") ||
  field.type === "email" ||
  USERNAME_HINT.test(field.name) ||
  USERNAME_HINT.test(field.id);

/**
 * The username field. With a password field: only text fields of the password's own form (or, with no form, fields
 * outside any form) before it, so a newsletter's email box elsewhere on the page is never filled; the saved name or id,
 * else one marked for a username or an email, else the last one before the password. With no password field yet (the
 * first step of a two-step sign-in): only a field that itself says it takes a login name, and only if one does, or
 * one in a form does where others don't; several it can't tell apart are ambiguous, and a plain text box is none.
 */
export function pickUsername(
  fields: readonly Field[],
  password: Field | undefined,
  hint?: string,
): UsernamePick {
  const one = (field: Field | undefined): UsernamePick =>
    field === undefined ? { kind: "none" } : { kind: "one", field };
  if (password !== undefined) {
    const candidates = fields
      .slice(0, fields.indexOf(password))
      .filter(
        (field) => field.usable && TEXT_TYPES.has(field.type) && field.form === password.form,
      );
    return one(
      candidates.find((field) => named(field, hint)) ??
        candidates.find((field) => tokens(field).includes("username") || field.type === "email") ??
        candidates.at(-1),
    );
  }
  const likely = fields.filter(
    (field) => field.usable && TEXT_TYPES.has(field.type) && looksLikeUsername(field, hint),
  );
  const hinted = likely.filter((field) => named(field, hint));
  if (hinted.length === 1) return one(hinted[0]);
  const username = likely.filter((field) => tokens(field).includes("username"));
  if (username.length === 1) return one(username[0]);
  if (likely.length === 1) return one(likely[0]);
  return likely.length === 0 ? { kind: "none" } : { kind: "ambiguous" };
}

/** Refuses unless the tab is on exactly `origin`, over `https:`. */
async function onOrigin(cdp: CdpConnection, sessionId: string, origin: string): Promise<PageInfo> {
  const page = await currentPage(cdp, sessionId);
  const url = URL.parse(page.url);
  if (url === null || url.protocol !== "https:" || url.origin !== origin) {
    refuse("The page left the site being signed in to; nothing was typed. Take a new snapshot.");
  }
  return page;
}

/**
 * Watches the main frame for a navigation while one field is filled: from before its focus until its text goes in.
 * Removed when the field is done (`stop`), so nothing is left listening on the connection.
 */
async function watchNavigation(
  cdp: CdpConnection,
  sessionId: string,
): Promise<{ readonly moved: () => boolean; readonly stop: () => void }> {
  const frameId = await mainFrameId(cdp, sessionId);
  let moved = false;
  const stops = [
    cdp.on("Page.frameStartedLoading", (params, from) => {
      if (from === sessionId && params["frameId"] === frameId) moved = true;
    }),
    cdp.on("Page.frameNavigated", (params, from) => {
      const frame = record(params["frame"]);
      if (from === sessionId && frame["parentId"] === undefined) moved = true;
    }),
  ];
  return {
    moved: () => moved,
    stop: () => {
      for (const stop of stops) stop();
    },
  };
}

/** Whether the node has focus now, as the accessibility tree reports it. */
async function focused(
  cdp: CdpConnection,
  sessionId: string,
  backendNodeId: number,
): Promise<boolean> {
  let nodes: unknown;
  try {
    ({ nodes } = await cdp.send(
      "Accessibility.getPartialAXTree",
      { backendNodeId, fetchRelatives: false },
      sessionId,
    ));
  } catch {
    // The node went meanwhile: not focused, and the browser's own words never reach the model.
    return false;
  }
  const node = (Array.isArray(nodes) ? nodes : [])
    .map(record)
    .find((item) => item["backendDOMNodeId"] === backendNodeId);
  const properties = Array.isArray(node?.["properties"]) ? node["properties"] : [];
  return properties
    .map(record)
    .some(
      (property) => property["name"] === "focused" && record(property["value"])["value"] === true,
    );
}

/**
 * Types `value` into one field: focus it, clear it, check everything again (see the module comment), then insert. A
 * failed check refuses with nothing typed. `kind` says what the field must still be at the end. `beforeInsert` runs
 * after the field is focused and cleared and before the last checks: a password's field is remembered there, so a
 * connection lost while the browser takes the text still leaves the page's reads hiding it, and nothing it awaits sits
 * between the checks and the insert.
 */
export async function fillCredentialField(
  cdp: CdpConnection,
  sessionId: string,
  backendNodeId: number,
  value: string,
  kind: "username" | "password",
  origin: string,
  beforeInsert?: () => Promise<void>,
): Promise<void> {
  const watch = await watchNavigation(cdp, sessionId);
  try {
    await cdp.send("Page.bringToFront", {}, sessionId);
    try {
      await cdp.send("DOM.focus", { backendNodeId }, sessionId);
    } catch {
      refuse("The sign-in field is no longer on the page; nothing was typed. Take a new snapshot.");
    }
    await key(cdp, sessionId, {
      key: "a",
      code: "KeyA",
      windowsVirtualKeyCode: 65,
      modifiers: 2,
      commands: ["selectAll"],
    });
    await key(cdp, sessionId, { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
    // A password's field is recorded first: it awaits the page and storage, and the page keeps running meanwhile, so
    // every check below comes after it.
    if (beforeInsert !== undefined) await beforeInsert();

    // The last checks, as close to the typing as the protocol allows, nothing awaited between them and the insert
    // but the checks themselves.
    if (watch.moved()) {
      refuse("The page changed while signing in; nothing was typed. Take a new snapshot.");
    }
    await onOrigin(cdp, sessionId, origin);
    const node = await describe(cdp, sessionId, { backendNodeId });
    const attributes = node === undefined ? new Map<string, string>() : attributesOf(node);
    const type = (attributes.get("type") ?? "text").toLowerCase();
    if (
      node === undefined ||
      !writable(node, attributes) ||
      !(await visible(cdp, sessionId, { backendNodeId })) ||
      (kind === "password" ? type !== "password" : !TEXT_TYPES.has(type))
    ) {
      refuse(
        `The ${kind} field changed or was hidden before MiPi could type into it; nothing was typed. Take a new snapshot.`,
      );
    }
    if (!(await focused(cdp, sessionId, backendNodeId))) {
      refuse(
        `The page moved the focus away from the ${kind} field; nothing was typed. Take a new snapshot, or use browser_ask_owner.`,
      );
    }
    if (watch.moved()) {
      refuse("The page changed while signing in; nothing was typed. Take a new snapshot.");
    }
    try {
      await cdp.send("Input.insertText", { text: value }, sessionId);
    } catch {
      // The browser's own message is dropped: whatever it says, it is about the text MiPi typed.
      refuse(`The browser didn't take the ${kind}; take a new snapshot.`);
    }
  } finally {
    watch.stop();
  }
}

/** The node ids `selector` matches under `nodeId`, in page order. */
async function query(
  cdp: CdpConnection,
  sessionId: string,
  nodeId: number,
  selector: string,
): Promise<number[]> {
  const { nodeIds } = await cdp.send("DOM.querySelectorAll", { nodeId, selector }, sessionId);
  return (Array.isArray(nodeIds) ? nodeIds : []).filter(
    (id): id is number => typeof id === "number",
  );
}

/** A form's inputs and buttons as the submit fallback reads them, in page order. */
interface FormControl {
  readonly backendNodeId: number;
  readonly nodeId: number;
  readonly button: boolean;
  /** `type="submit"`, or a `<button>` with no type (which submits). */
  readonly submits: boolean;
  /** `type="submit"` written out. */
  readonly explicit: boolean;
  readonly disabled: boolean;
}

/**
 * The submit button of the form the field `filled` is in, or undefined: an explicit `type="submit"` first, preferring
 * one after the field, then a `<button>` with no type after the field. Never a button of another form (a search box, a
 * "Sign in with…" form), and an untyped button only after the field (a "Show password" eye often sits before it).
 */
async function submitButton(
  cdp: CdpConnection,
  sessionId: string,
  filled: number,
): Promise<FormControl | undefined> {
  const { root } = await cdp.send("DOM.getDocument", { depth: 0 }, sessionId);
  const rootId = record(root)["nodeId"];
  if (typeof rootId !== "number") return undefined;
  for (const formId of await query(cdp, sessionId, rootId, "form")) {
    const controls: FormControl[] = [];
    for (const nodeId of await query(cdp, sessionId, formId, "input, button")) {
      const node = await describe(cdp, sessionId, { nodeId });
      const backendNodeId = node?.["backendNodeId"];
      if (node === undefined || typeof backendNodeId !== "number") continue;
      const attributes = attributesOf(node);
      const button = text(node["nodeName"]).toUpperCase() === "BUTTON";
      const type = attributes.get("type")?.toLowerCase();
      controls.push({
        backendNodeId,
        nodeId,
        button,
        explicit: type === "submit",
        submits: type === "submit" || (button && type === undefined),
        disabled: attributes.has("disabled"),
      });
    }
    const at = controls.findIndex(({ backendNodeId }) => backendNodeId === filled);
    if (at === -1) continue;
    const after = controls.slice(at + 1);
    for (const pick of [
      ...after.filter(({ explicit }) => explicit),
      ...controls.slice(0, at).filter(({ explicit }) => explicit),
      ...after.filter(({ explicit, button }) => !explicit && button),
    ]) {
      if (
        pick.submits &&
        !pick.disabled &&
        (await visible(cdp, sessionId, { nodeId: pick.nodeId }))
      ) {
        return pick;
      }
    }
    return undefined;
  }
  return undefined;
}

/**
 * Submits the form the filled field is in, once: its own submit button when it has one (`submitButton`), else Enter in
 * the field. Never both: a form that sends itself by script loads no page, so "nothing happened yet" can't be told
 * from "sent, the answer is slow", and a second send could count as a second failed sign-in. The page is checked to
 * be the approved site again before the click.
 */
async function submit(
  cdp: CdpConnection,
  sessionId: string,
  filled: number,
  origin: string,
): Promise<PageInfo> {
  const button = await submitButton(cdp, sessionId, filled);
  if (button === undefined) return (await pressEnter(cdp, sessionId, SUBMIT_START_MS)).page;
  await onOrigin(cdp, sessionId, origin);
  return clickNode(cdp, sessionId, button.backendNodeId);
}

/** What a fill did: where the tab is, and how far it got. */
export interface FillOutcome {
  readonly page: PageInfo;
  readonly stage: FillStage;
}

/**
 * Signs in on the page open now, which the caller already checked is the approved one. One step (both fields, or a
 * password alone, on the page) or two (the username, then the password once the site shows it, waiting up to
 * `PASSWORD_STEP_WAIT_MS` for a page that shows it without loading). Always submits. `remember` is called with the
 * password field once every check before typing it passed, just before the text goes in, so the reads after it hide
 * it even if this fails later.
 */
export async function fillLogin(
  cdp: CdpConnection,
  sessionId: string,
  request: FillLogin,
  remember: (fill: SensitiveFill) => Promise<void>,
  options: { readonly passwordWaitMs?: number; readonly pollMs?: number } = {},
): Promise<FillOutcome> {
  await onOrigin(cdp, sessionId, request.origin);
  let fields = await inputsOf(cdp, sessionId);
  let password = pickPassword(fields, request.fields?.password);
  const picked = pickUsername(fields, password, request.fields?.username);
  if (picked.kind === "ambiguous") {
    refuse(
      "More than one field on this page could take the username; nothing was typed. Use browser_ask_owner so the owner can sign in.",
    );
  }
  const username = picked.kind === "one" ? picked.field : undefined;
  if (password === undefined && username === undefined) {
    refuse(
      "No sign-in fields found on this page. Open the site's sign-in page, or use browser_ask_owner so the owner can sign in.",
    );
  }

  let usernameNodeId: number | undefined;
  if (username !== undefined) {
    await fillCredentialField(
      cdp,
      sessionId,
      username.backendNodeId,
      request.username,
      "username",
      request.origin,
    );
    usernameNodeId = username.backendNodeId;
  }

  if (password === undefined) {
    // Two steps: send the username, then wait for the site to ask for the password on the same origin.
    await submit(cdp, sessionId, usernameNodeId!, request.origin);
    usernameNodeId = undefined;
    const waitMs = options.passwordWaitMs ?? PASSWORD_STEP_WAIT_MS;
    const pollMs = options.pollMs ?? PASSWORD_STEP_POLL_MS;
    const deadline = Date.now() + waitMs;
    for (;;) {
      const page = await currentPage(cdp, sessionId);
      const url = URL.parse(page.url);
      if (url === null || url.protocol !== "https:" || url.origin !== request.origin) {
        // Another site (single sign-on, a passkey page): the password goes nowhere but the approved origin.
        return { page, stage: "username-only" };
      }
      fields = await inputsOf(cdp, sessionId);
      password = pickPassword(fields, request.fields?.password);
      if (password !== undefined) break;
      if (Date.now() >= deadline) return { page, stage: "username-only" };
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }

  const passwordNodeId = password.backendNodeId;
  const keep = usernameNodeId;
  await fillCredentialField(
    cdp,
    sessionId,
    passwordNodeId,
    request.password,
    "password",
    request.origin,
    async () => {
      const mark = await documentMark(cdp, sessionId);
      await remember({
        passwordNodeId,
        ...(keep === undefined ? {} : { usernameNodeId: keep }),
        url: mark.url,
        loaderId: mark.loaderId,
      });
    },
  );
  return {
    page: await submit(cdp, sessionId, passwordNodeId, request.origin),
    stage: "filled",
  };
}

/**
 * Whether a screenshot may be taken while a filled password field's document is still open: only while that field is
 * still on the page, shown, and still masked (`type="password"`). A "Show password" button that unmasked it, or
 * swapped it for another field (so it is gone), makes the screen show the password.
 */
export async function passwordStillMasked(
  cdp: CdpConnection,
  sessionId: string,
  fill: SensitiveFill,
): Promise<boolean> {
  await cdp.send("DOM.getDocument", { depth: 0 }, sessionId);
  const node = await describe(cdp, sessionId, { backendNodeId: fill.passwordNodeId });
  if (node === undefined) return false;
  if ((attributesOf(node).get("type") ?? "").toLowerCase() !== "password") return false;
  return visible(cdp, sessionId, { backendNodeId: fill.passwordNodeId });
}
