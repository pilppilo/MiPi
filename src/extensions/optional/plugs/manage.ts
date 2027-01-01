/**
 * Plugs from chat (MIPI-142, MIPI-144): `plug_add` adds a remote MCP server as a plug and gets its tools,
 * `plug_connect` starts an OAuth plug's sign-in and hands the bot the link to send, and `plug_update` and `plug_remove`
 * fix or clear a plug the bot got wrong. Only MiPi and purpose bots have them (never a cobot or a side chat), and all
 * four always ask the owner first, on a card that shows exactly what changes: a new plug is a new place data can go.
 *
 * `plug_add` with `auth: "auto"` (the default when the bot names no secret or client) finds out how a service signs in
 * only after the owner approves: one unsigned MCP `initialize`, then the service is added as public, or signed in to
 * with OAuth, or refused with what the bot does next (a Vault token for a service that takes a key). A service that
 * doesn't let MiPi register itself for OAuth is refused before anything is kept, so no broken plug is left behind.
 *
 * What a bot may not do here, the owner still does in Settings → Plugs: allow or block tools (every new tool starts on
 * Ask first), and give a confidential OAuth client's secret. No secret value ever passes through chat: a plug that
 * signs in with a key names a Vault secret this bot can already use.
 *
 * Each tool checks everything before the card, so the owner never approves a call that can only fail, and again after
 * it, since Settings or another turn may have changed things while the card waited.
 */
import { awaitApproval, cardArguments } from "../../../agent/approvals.ts";
import { findLiveBot } from "../../../agent/bots.ts";
import { connectorsOf } from "../../../agent/connectors.ts";
import { ConversationMeta } from "../../../agent/conversations.ts";
import type { DeliveryDestination } from "../../../agent/delivery.ts";
import { describeOrigins, recordOrigin } from "../../../agent/egress-lock.ts";
import { plugOriginSource } from "./rules.ts";
import type { Context } from "../../../agent/pi/context.ts";
import type {
  ApprovalDescribeContext,
  CallArguments,
  ToolExecutionApi,
  ToolExecutionResult,
  ToolPark,
  ToolRegistration,
} from "../../../agent/pi/durable.ts";
import { map, obj, oneOf, opt, str, arr } from "../../../agent/pi/schema.ts";
import { AgentSettings } from "../../../agent/settings.ts";
import { askFacts, vaultOf } from "../../../agent/vault.ts";
import { type AskFacts, urlRefusal } from "../../../agent/vault-policy.ts";
import { attribute, clip, defang } from "../../../lib/fence.ts";
import { MAX_APPROVAL_ARGUMENTS_CHARACTERS } from "../../../protocol.ts";
import { defaultPlugName, directoryEntryFor } from "./directory.ts";
import { publicPost, sessionKey } from "./mcp.ts";
import { listTools } from "./sdk/mcp-client.ts";
import {
  addPlugIn,
  afterRemove,
  afterUpdate,
  beginSignIn,
  cutTools,
  keepFirstTools,
  ownHostsIn,
  type PlugPatch,
  prepareSignIn,
  probeAuth,
  removePlugIn,
  type SecretMatch,
  secretsFor,
  type SignInClient,
  startSignIn,
  updatePlugIn,
} from "./ops.ts";
import {
  checkAuth,
  checkName,
  checkUrl,
  MAX_PLUGS,
  plain,
  type PlugAuth,
  type PlugConfig,
  plugHost,
  PlugsDoc,
  PlugTools,
  staticHeadersOf,
} from "./state.ts";
import { toolText } from "./text.ts";
import { DATA_NOTE, fenceToolList, findPlug, turnWarnings, vaultPost } from "./tools.ts";

export const PLUG_ADD_TOOL = "plug_add";
export const PLUG_CONNECT_TOOL = "plug_connect";
export const PLUG_UPDATE_TOOL = "plug_update";
export const PLUG_REMOVE_TOOL = "plug_remove";

/** How long the owner has to open a sign-in link (`OAUTH_STATE_TTL_MS`), as the bot tells them. */
const SIGN_IN_MINUTES = 10;

// ---- Who is asking ----

/** What the tools read about the asking chat, in one commit. */
type Manager = {
  readonly botId: number;
  /** MiPi itself: it may grant a plug to other bots. A purpose bot adds plugs for itself only. */
  readonly main: boolean;
  readonly ownHosts: readonly string[];
  readonly ownOrigin: string | undefined;
  readonly facts: AskFacts;
  readonly plugs: readonly PlugConfig[];
};

async function managerOf(
  api: ToolExecutionApi,
  context: Context,
): Promise<
  | { readonly kind: "ok"; readonly manager: Manager }
  | { readonly kind: "refused"; readonly text: string }
> {
  return api.commit(async (tx) => {
    const meta = await tx.doc(ConversationMeta, api.conversationId);
    if (meta.kind !== "main" && meta.kind !== "bot") {
      return {
        kind: "refused" as const,
        text: "Only MiPi or a purpose bot can add, connect, change or remove plugs: ask in that bot's own chat.",
      };
    }
    const settings = await tx.doc(AgentSettings);
    return {
      kind: "ok" as const,
      manager: {
        botId: api.conversationId,
        main: meta.kind === "main",
        ownHosts: await ownHostsIn(tx),
        ownOrigin: settings.ownOrigin,
        facts: await askFacts(tx, api.registry, api.conversationId, api.callId),
        plugs: plain((await tx.doc(PlugsDoc)).plugs),
      },
    };
  }, context);
}

/**
 * The egress lock (MIPI-119) and the card's size, checked before asking. A turn the owner didn't start can't add a
 * place for the private data the chat holds; and the owner must see every word they approve.
 */
function cardProblem(manager: Manager, host: string, args: CallArguments): string | undefined {
  const { facts } = manager;
  if (facts.nonOwnerInput && facts.privateOrigins.some((held) => held !== host)) {
    return `this chat holds private data from ${describeOrigins(facts.privateOrigins)}, and this turn didn't come from the owner`;
  }
  if (cardArguments(args).length > MAX_APPROVAL_ARGUMENTS_CHARACTERS) {
    return `its arguments are too long to show the owner on an approval card (${MAX_APPROVAL_ARGUMENTS_CHARACTERS} characters)`;
  }
  return undefined;
}

/**
 * The owner's answer: undefined once approved, so the call goes on; otherwise what the tool returns now (the park
 * that asks, or the refusal).
 */
async function approval(
  api: ToolExecutionApi,
  context: Context,
): Promise<ToolExecutionResult | ToolPark | undefined> {
  const step = await awaitApproval(api, context);
  switch (step.kind) {
    case "approved":
      return undefined;
    case "refused":
      return step.result;
    case "park":
      return step.park;
    default: {
      const _: never = step;
      throw new Error("Unknown approval step");
    }
  }
}

/** Where a sign-in's outcome is told: the Telegram chat this turn came from, or the conversation itself. */
async function replyDestination(
  api: ToolExecutionApi,
  context: Context,
): Promise<DeliveryDestination> {
  const connectors = connectorsOf(api.registry);
  return api.commit(
    async (tx) =>
      plain(
        (await connectors.origins.replyTo(tx, api.conversationId)) ??
          connectors.delivery.transcriptOf(api.conversationId),
      ),
    context,
  );
}

/** Why a sign-in can't start from chat now. */
function signInProblem(manager: Manager, api: ToolExecutionApi): string | undefined {
  if (manager.ownOrigin === undefined) {
    return "MiPi doesn't know its own web address yet: the owner opens MiPi on the web once, or connects the plug in Settings → Plugs";
  }
  if (vaultOf(api.registry).lock.state !== "open") {
    return "the Vault is locked, so it can't keep a sign-in: the owner unlocks it in Settings → Vault";
  }
  return undefined;
}

/** The text a bot sends the owner to sign in. */
const signInText = (plug: PlugConfig, url: string, again: boolean): string =>
  `Send the owner this link to sign in to ${plug.name}${again ? " again" : ""}. It works for ${SIGN_IN_MINUTES} minutes, and only in a browser where they're signed in to MiPi:\n${url}\nOnce they sign in, this chat hears how it went: nothing else is needed now.`;

/**
 * The Vault secrets to name for a plug: those the asking bot can pass back to `plug_add` or `plug_update`, which sign
 * in as the asking bot too (`resolveSecret`), so it is always one of the bots the secret must serve.
 */
const suggestedSecrets = (
  api: ToolExecutionApi,
  manager: Manager,
  url: string,
  bots: readonly number[],
): readonly SecretMatch[] =>
  secretsFor(
    vaultOf(api.registry),
    url,
    [...new Set([manager.botId, ...bots])],
    manager.ownHosts,
    api.now(),
  );

/** Vault secrets named for the bot: names and ids, never a value. */
const secretList = (matches: readonly SecretMatch[]): string =>
  matches
    .map(({ id, name, header }) => `"${clip(name, 80)}" (id ${id}, sent in the ${header} header)`)
    .join(", ");

/** What the directory says a service's key looks like, when it knows the service. */
const keyHintFor = (url: string): string => {
  const entry = directoryEntryFor(url);
  const headers = (entry?.requiredHeaders ?? []).map(({ name }) => name);
  return [
    ...(entry?.secretHint === undefined ? [] : [` It expects ${entry.secretHint}.`]),
    ...(headers.length === 0
      ? []
      : [` It also needs the ${headers.join(" and ")} header${headers.length === 1 ? "" : "s"}.`]),
  ].join("");
};

/**
 * A service with no one-click OAuth sign-in (MIPI-144), in plain words: the two ways to connect it, and never to try
 * the same sign-in again. `next` says how the bot switches to a Vault token: a new `plug_add`, or `plug_update`.
 */
function noDcrText(
  host: string,
  url: string,
  matches: readonly SecretMatch[],
  lead: string,
  /** Why, in MiPi's own words, naming the host. */
  reason: string,
  next: string,
): string {
  const tokens =
    matches.length > 0
      ? `This bot can already use ${secretList(matches)}: ${next}, naming it.`
      : `Ask the owner for one with vault_request_secret (it must allow POST to ${host}), or they add it in Settings → Vault; then ${next}.`;
  return [
    `${lead}${reason}.`,
    "There are two ways to connect it:",
    `1. Fastest: an API key or personal access token for ${host}, kept in the Vault.${keyHintFor(url)} ${tokens}`,
    "2. The owner registers an OAuth app with the service, then adds its client ID (and client secret, if it has one) in Settings → Plugs → Advanced.",
    "Don't retry plug_connect or OAuth until the owner has done one of these.",
  ].join("\n");
}

/** A plug this chat may change or remove: MiPi any plug, a purpose bot only one that is its own alone. */
function ownedPlug(
  manager: Manager,
  ref: string,
  verb: "change" | "remove",
):
  | { readonly kind: "ok"; readonly plug: PlugConfig }
  | { readonly kind: "refused"; readonly text: string } {
  const visible = manager.main
    ? manager.plugs
    : manager.plugs.filter(({ bots }) => bots.includes(manager.botId));
  const plug = findPlug(visible, ref);
  if (plug === undefined) {
    return { kind: "refused", text: `No plug "${clip(ref, 80)}" for this bot: see plug_list.` };
  }
  if (!manager.main && !(plug.bots.length === 1 && plug.bots[0] === manager.botId)) {
    return {
      kind: "refused",
      text: `${plug.name} is shared with other bots, so this bot can't ${verb} it: ask MiPi, or the owner does it in Settings → Plugs.`,
    };
  }
  return { kind: "ok", plug };
}

// ---- A Vault secret named by the bot ----

/**
 * The Vault header secret a bot named for a plug at `url`, checked: one it can use, sending no header it also sets,
 * allowed to `POST` there, and usable by every bot the plug is for.
 */
function resolveSecret(
  api: ToolExecutionApi,
  manager: Manager,
  wanted: string,
  url: string,
  headers: Record<string, string> | undefined,
  bots: readonly number[],
):
  | {
      readonly ok: true;
      readonly auth: PlugAuth;
      readonly secret: { readonly id: string; readonly name: string; readonly header: string };
    }
  | { readonly ok: false; readonly reason: string } {
  const fail = (reason: string) => ({ ok: false as const, reason });
  const vault = vaultOf(api.registry);
  if (vault.lock.state !== "open") {
    return fail("the Vault is locked: the owner unlocks it in Settings → Vault");
  }
  const named = wanted.trim();
  const now = api.now();
  // Header secrets this bot can already use: never a site login, never an OAuth sign-in, never one it can't see.
  const usable = vault
    .listBotSecrets()
    .filter(
      ({ policy }) =>
        policy.login === undefined &&
        policy.oauth === undefined &&
        policy.botAccess !== "none" &&
        policy.bots.includes(manager.botId) &&
        (policy.expiresAt === undefined || policy.expiresAt > now),
    );
  const matches = usable.filter(
    ({ id, name: secretName }) =>
      id === named || secretName.trim().toLowerCase() === named.toLowerCase(),
  );
  if (matches.length === 0) {
    return fail(
      `no Vault secret "${clip(named, 80)}" this bot can use: check vault_list, or ask the owner for one with vault_request_secret`,
    );
  }
  if (matches.length > 1) {
    return fail(
      `more than one Vault secret is called "${clip(named, 80)}": name it by its id from vault_list`,
    );
  }
  const found = matches[0]!;
  const checked = checkAuth({
    kind: "secret",
    secretId: found.id,
    ...(headers === undefined ? {} : { staticHeaders: headers }),
  });
  if (!checked.ok) return fail(checked.reason);
  const header = found.policy.inject.header;
  const clash = Object.keys(staticHeadersOf({ auth: checked.value })).find(
    (one) => one.toLowerCase() === header.toLowerCase(),
  );
  if (clash !== undefined) {
    return fail(`the ${clash} header carries the Vault secret: leave it out of the other headers`);
  }
  // The plug only ever POSTs to its own address: a secret that can't go there would make a plug that never works.
  if (!found.policy.methods.includes("POST")) {
    return fail(
      `the Vault secret ${found.name} doesn't allow POST, which every MCP call is: the owner allows it in Settings → Vault`,
    );
  }
  const where = urlRefusal(url, found.policy, manager.ownHosts);
  if (where.kind === "refused") {
    return fail(
      `the Vault secret ${found.name} can't go to that address (${where.reason}): the owner changes its sites or paths in Settings → Vault`,
    );
  }
  const without = bots.filter((bot) => !found.policy.bots.includes(bot));
  if (without.length > 0) {
    return fail(
      `not every bot it's for may use the Vault secret ${found.name}: the owner grants it to them in Settings → Vault, or leave them out`,
    );
  }
  return { ok: true, auth: checked.value, secret: { id: found.id, name: found.name, header } };
}

// ---- Listing a new plug's first tools ----

/** The bot's answer once a plug's first tools are listed (or weren't). */
function listedText(
  lead: string,
  plug: PlugConfig,
  listed: Awaited<ReturnType<typeof listTools>>,
  kept: ReturnType<typeof cutTools> | undefined,
): string {
  switch (listed.kind) {
    case "tools": {
      const { kept: tools, dropped } = kept!;
      const notes = [
        ...(dropped > 0
          ? [
              `${dropped} tool${dropped === 1 ? " was" : "s were"} left out (no usable name or schema, or too many).`,
            ]
          : []),
        ...(listed.more ? ["The service had more tools than MiPi reads."] : []),
      ];
      return `${lead} Its tools, each set to Ask first until the owner allows it in Settings → Plugs (reading runs without asking):\n${fenceToolList(plug, tools)}\n${DATA_NOTE}${notes.length === 0 ? "" : ` ${notes.join(" ")}`}`;
    }
    case "ask":
      return `${lead} Listing its tools needs the owner's approval in the Vault: the owner chooses Get tools on it in Settings → Plugs.`;
    case "refused":
    case "failed":
      return `${lead} Listing its tools failed: ${listed.reason}. The owner can choose Get tools on it in Settings → Plugs.`;
    case "error":
      return `${lead} Listing its tools failed; the server answered:\n<plug name="${attribute(plug.name)}" error="true">\n${defang(clip(listed.message, 500))}\n</plug>\n${DATA_NOTE}`;
    default: {
      const _: never = listed;
      return lead;
    }
  }
}

/**
 * Lists a public or Vault-signed plug's tools and keeps them as its first list. `lead` opens the answer ("Added the
 * plug …"). A signed-in service's answer is private data from its host (MIPI-119), recorded before the model reads it.
 */
async function listFirstTools(
  api: ToolExecutionApi,
  context: Context,
  manager: Manager,
  plug: PlugConfig,
  tool: string,
  lead: string,
): Promise<ToolExecutionResult> {
  if (plug.auth.kind === "oauth") return toolText(lead);
  const post =
    plug.auth.kind === "none"
      ? publicPost(plug.url, manager.ownHosts)
      : vaultPost(api, plug.auth.secretId, plug.url, false, true, false, {
          conversationId: api.conversationId,
          botId: manager.botId,
          tool: `${tool}:${clip(plug.name, 24)}`,
          facts: manager.facts,
          ownHosts: manager.ownHosts,
        });
  const listed = await listTools(sessionKey(plug), plug.url, post, staticHeadersOf(plug));
  // Recorded with where it came from as the plug stands (MIPI-154): one set to public results only records nothing.
  const source = plugOriginSource(plug);
  if (
    plug.auth.kind === "secret" &&
    source !== undefined &&
    (listed.kind === "tools" || listed.kind === "error")
  ) {
    await api.commit((tx) => recordOrigin(tx, api.conversationId, plugHost(plug), source), context);
  }
  if (listed.kind !== "tools") return toolText(listedText(lead, plug, listed, undefined));
  const cut = cutTools(listed.tools);
  const kept = await api.commit(
    (tx) => keepFirstTools(tx, plug, cut.kept, listed.protocolVersion, api.now()),
    context,
  );
  if (kept.kind !== "kept") {
    return toolText(
      `${lead} It changed before its tools were kept: the owner chooses Get tools on it in Settings → Plugs.`,
    );
  }
  return toolText(listedText(lead, plug, listed, cut));
}

// ---- plug_add ----

type AddArgs = {
  readonly name?: string;
  readonly url: string;
  readonly auth?: "auto" | "none" | "secret" | "oauth";
  readonly secret?: string;
  readonly headers?: Record<string, string>;
  readonly manualClientId?: string;
  readonly bots?: readonly string[];
  readonly connect?: boolean;
};

/** How a plug signs in as the bot asked: one way, or found out once the owner approves. */
type AddKind = NonNullable<AddArgs["auth"]>;

/** The sign-in a call asks for: its `auth`, else a secret's or a client's, else found out (`auto`). */
const addKind = (args: Partial<AddArgs>): AddKind =>
  args.auth ??
  (args.secret !== undefined ? "secret" : args.manualClientId !== undefined ? "oauth" : "auto");

/** The name a call gives the plug, or the service's own (`defaultPlugName`). */
const addName = (args: Partial<AddArgs>): string | undefined =>
  typeof args.name === "string"
    ? args.name
    : typeof args.url === "string"
      ? defaultPlugName(args.url)
      : undefined;

/** A plug as `plug_add` was asked for it, checked, with the secret it names. */
type Planned = {
  readonly name: string;
  readonly url: string;
  /** Its sign-in, or `auto`: found out after the card. */
  readonly auth: PlugAuth | { readonly kind: "auto" };
  readonly bots: readonly number[];
  /** The Vault secret's name and header, for a plug that signs in with one. */
  readonly secret?: { readonly id: string; readonly name: string; readonly header: string };
  readonly connect: boolean;
};

/** Everything `plug_add` checks, before the card and again after it. */
async function planAdd(
  api: ToolExecutionApi,
  context: Context,
  manager: Manager,
  args: AddArgs,
): Promise<
  | { readonly kind: "ok"; readonly plan: Planned }
  | { readonly kind: "refused"; readonly text: string }
> {
  const refuse = (reason: string) => ({
    kind: "refused" as const,
    text: `Adding the plug refused: ${reason}.`,
  });
  const url = checkUrl(args.url, manager.ownHosts);
  if (!url.ok) return refuse(url.reason);
  const name = checkName(args.name ?? defaultPlugName(url.value));
  if (!name.ok) return refuse(name.reason);
  if (manager.plugs.length >= MAX_PLUGS) {
    return refuse(
      `there are already ${MAX_PLUGS} plugs, the most MiPi keeps: the owner removes one in Settings → Plugs first`,
    );
  }
  const taken = manager.plugs.find((plug) => plug.name.toLowerCase() === name.value.toLowerCase());
  if (taken !== undefined) {
    return refuse(
      `another plug is already called ${name.value}: see plug_list, fix it with plug_update or plug_remove, or choose another name`,
    );
  }
  const kind = addKind(args);
  if (
    kind === "auto" &&
    (args.secret !== undefined || args.headers !== undefined || args.manualClientId !== undefined)
  ) {
    return refuse(
      'auth "auto" finds out how the service signs in by itself: with a Vault secret or headers pass auth "secret", with a client ID pass auth "oauth"',
    );
  }
  if (
    kind !== "secret" &&
    kind !== "auto" &&
    (args.secret !== undefined || args.headers !== undefined)
  ) {
    return refuse('a Vault secret and other headers go only with auth "secret"');
  }
  if (kind !== "oauth" && kind !== "auto" && args.manualClientId !== undefined) {
    return refuse('a client ID goes only with auth "oauth"');
  }
  if (kind !== "oauth" && args.connect !== undefined) {
    return refuse('connect goes only with auth "oauth"');
  }
  if (args.bots !== undefined && !manager.main) {
    return refuse("a purpose bot adds plugs for itself only: leave out bots");
  }

  // Who may use it: a purpose bot itself; MiPi itself, or the live bots it names.
  // The asking bot's own id: for MiPi that is the root conversation, but nothing here assumes it.
  let bots: number[] = [manager.botId];
  if (args.bots !== undefined) {
    const named = await api.commit(async (tx) => {
      const ids: number[] = [];
      for (const botName of args.bots!) {
        const bot = await findLiveBot(tx, botName);
        if (bot === undefined) return { kind: "missing" as const, name: botName };
        ids.push(bot.id);
      }
      return { kind: "ok" as const, ids };
    }, context);
    if (named.kind === "missing") {
      return refuse(`there's no live bot called "${clip(named.name, 40)}": see list_bots`);
    }
    bots = [...new Set(named.ids)].sort((a, b) => a - b);
  }

  let auth: Planned["auth"];
  let secret: Planned["secret"];
  switch (kind) {
    case "auto":
      // Nothing to check before the card: the service may be public. The Vault and MiPi's address are checked once
      // the probe finds it signs in with OAuth.
      auth = { kind: "auto" };
      break;
    case "none":
      auth = { kind: "none" };
      break;
    case "secret": {
      if (args.secret === undefined || args.secret.trim() === "") {
        return refuse(
          "name the Vault secret it signs in with (from vault_list); if there is none, ask the owner for one with vault_request_secret",
        );
      }
      const resolved = resolveSecret(api, manager, args.secret, url.value, args.headers, bots);
      if (!resolved.ok) return refuse(resolved.reason);
      auth = resolved.auth;
      secret = resolved.secret;
      break;
    }
    case "oauth": {
      const checked = checkAuth({
        kind: "oauth",
        ...(args.manualClientId === undefined ? {} : { manualClientId: args.manualClientId }),
      });
      if (!checked.ok) return refuse(checked.reason);
      auth = checked.value;
      break;
    }
    default: {
      const _: never = kind;
      return refuse('a plug signs in with "auto", "none", "secret" or "oauth"');
    }
  }
  const connect = kind === "oauth" && args.connect !== false;
  if (connect) {
    const problem = signInProblem(manager, api);
    if (problem !== undefined)
      return refuse(`${problem}. Add it with connect false to sign in later`);
  }
  return {
    kind: "ok",
    plan: {
      name: name.value,
      url: url.value,
      auth,
      bots,
      ...(secret === undefined ? {} : { secret }),
      connect,
    },
  };
}

function describeAdd(args: CallArguments, context?: ApprovalDescribeContext) {
  const typed = args as Partial<AddArgs>;
  const { url, secret, connect } = typed;
  const named = addName(typed);
  const plug = named === undefined ? "a plug" : clip(named.replace(/\s+/g, " ").trim(), 80);
  const address = typeof url === "string" ? clip(url.trim(), 200) : "an address";
  const host =
    typeof url === "string" ? (URL.parse(url.trim())?.hostname ?? "an address") : "an address";
  // A secret named by its id reads as its name on the card, when the Vault knows it.
  const secretName =
    typeof secret === "string" ? (context?.secretName?.(secret.trim()) ?? secret) : undefined;
  const header = typeof secret === "string" ? context?.secretHeader?.(secret.trim()) : undefined;
  const kind = addKind(typed);
  const how =
    kind === "auto"
      ? "MiPi will connect to it and find out whether it's public, signs in with OAuth, or needs an API key. A public one is added and its tools listed; one that signs in with OAuth is added with its sign-in started, and you get a link; one that needs a key isn't added yet."
      : kind === "secret"
        ? `It signs in with the Vault secret ${secretName === undefined ? "named below" : `"${clip(secretName, 80)}"`}${header === undefined ? "" : `, sent in the ${header} header`}.`
        : kind === "oauth"
          ? connect === false
            ? "It signs in with OAuth later."
            : "It signs in with OAuth: approving also starts the sign-in, and you get a link."
          : "It signs in with nothing.";
  const bots = Array.isArray(typed.bots)
    ? typed.bots.filter((bot): bot is string => typeof bot === "string").map((bot) => clip(bot, 40))
    : [];
  const forWhom = bots.length === 0 ? "for this bot" : `for ${bots.join(", ")}`;
  const warnings = turnWarnings(context);
  return {
    summary: `Add the plug ${plug} (${clip(host, 80)})`,
    reason: `The bot wants to add ${plug} at ${address} as a plug ${forWhom} and list its tools. ${how} Every tool starts on Ask first: reading runs without asking, a change waits for you.${warnings.length === 0 ? "" : ` ${warnings.join(" ")}`}`,
  };
}

/** Takes back a plug just added whose sign-in couldn't start, so no broken plug is left behind. */
async function discardAdded(
  api: ToolExecutionApi,
  context: Context,
  plug: PlugConfig,
): Promise<void> {
  const removed = await api.commit((tx) => removePlugIn(tx, plug.id), context);
  if (removed !== undefined) afterRemove(removed, vaultOf(api.registry));
}

/**
 * Adds an OAuth plug whose sign-in is ready and starts it, in one go: the plug is kept only once MiPi has a client
 * for it, and taken back if its sign-in still can't start.
 */
async function addSignedIn(
  api: ToolExecutionApi,
  context: Context,
  manager: Manager,
  plan: Planned,
  auth: PlugAuth,
  ready: SignInClient,
): Promise<ToolExecutionResult> {
  const destination = await replyDestination(api, context);
  const added = await api.commit(
    (tx) =>
      addPlugIn(
        tx,
        { name: plan.name, url: plan.url, auth, bots: plan.bots, permission: "ask" },
        api.now(),
      ),
    context,
  );
  if (!added.ok) return toolText(`Adding the plug refused: ${added.reason}.`, true);
  const plug = added.plug;
  const started = await beginSignIn({
    plug,
    origin: manager.ownOrigin!,
    vault: vaultOf(api.registry),
    ready,
    wake: { conversationId: api.conversationId, destination },
  });
  if (started.kind === "refused") {
    await discardAdded(api, context, plug);
    return toolText(
      `Adding the plug refused: starting its sign-in failed (${started.reason}). Nothing was added.`,
      true,
    );
  }
  return toolText(
    `Added the plug ${plug.name} (${plugHost(plug)}). ${signInText(plug, started.authorizeUrl, false)}`,
  );
}

/** `plug_add` once approved, for a plug whose sign-in is found out now (`auto`). */
async function addAuto(
  api: ToolExecutionApi,
  context: Context,
  manager: Manager,
  plan: Planned,
): Promise<ToolExecutionResult> {
  const host = plugHost(plan);
  const probed = await probeAuth(plan.url, manager.ownHosts);
  switch (probed.kind) {
    case "public":
      return addListed(api, context, manager, plan, { kind: "none" });
    case "oauth": {
      const problem = signInProblem(manager, api);
      if (problem !== undefined) {
        return toolText(
          `Adding the plug refused: ${host} signs in with OAuth, but ${problem}. Nothing was added.`,
          true,
        );
      }
      const prepared = await prepareSignIn({
        url: plan.url,
        name: plan.name,
        origin: manager.ownOrigin!,
        ownHosts: manager.ownHosts,
        discovered: probed.discovered,
      });
      if (prepared.kind === "refused") {
        return toolText(
          prepared.noDcr === true
            ? noDcrText(
                host,
                plan.url,
                suggestedSecrets(api, manager, plan.url, plan.bots),
                "Nothing was added: ",
                prepared.reason,
                'add it again with plug_add, auth "secret" and that secret',
              )
            : `Adding the plug refused: ${prepared.reason}. Nothing was added.`,
          true,
        );
      }
      return addSignedIn(api, context, manager, plan, { kind: "oauth" }, prepared.ready);
    }
    case "key": {
      const matches = suggestedSecrets(api, manager, plan.url, plan.bots);
      const lead = `Nothing was added: ${host} asks for a sign-in (${probed.status}) and offers no OAuth sign-in MiPi can use, so it takes an API key or token in a header.${keyHintFor(plan.url)}`;
      return toolText(
        matches.length > 0
          ? `${lead} This bot can use ${secretList(matches)}: add it again with plug_add, auth "secret" and secret set to its name or id, plus any header it needs in headers.`
          : `${lead} There's no Vault secret for ${host} this bot can use: ask the owner for one with vault_request_secret (it must allow POST to ${host}), then add it with auth "secret".`,
        true,
      );
    }
    case "refused":
      return toolText(`Adding the plug refused: ${probed.reason}. Nothing was added.`, true);
    default: {
      const _: never = probed;
      return toolText("Adding the plug refused: unknown answer.", true);
    }
  }
}

/** Adds a public or Vault-signed plug, then lists and keeps its first tools. */
async function addListed(
  api: ToolExecutionApi,
  context: Context,
  manager: Manager,
  plan: Planned,
  auth: Extract<PlugAuth, { kind: "none" | "secret" }>,
): Promise<ToolExecutionResult> {
  const added = await api.commit(
    (tx) =>
      addPlugIn(
        tx,
        { name: plan.name, url: plan.url, auth, bots: plan.bots, permission: "ask" },
        api.now(),
      ),
    context,
  );
  if (!added.ok) return toolText(`Adding the plug refused: ${added.reason}.`, true);
  const plug = added.plug;
  return listFirstTools(
    api,
    context,
    manager,
    plug,
    PLUG_ADD_TOOL,
    `Added the plug ${plug.name} (${plugHost(plug)}).`,
  );
}

export const plugAddTool: ToolRegistration = {
  name: PLUG_ADD_TOOL,
  description:
    'Add a remote MCP server (an HTTPS address) as a plug, then list its tools. The owner approves on a card first. Name it after the service (GitHub, Cloudflare), never a nickname; left out, MiPi names it. auth: "auto" (the default) connects after approval and finds out how the service signs in: a public one is added, one with OAuth is added and its sign-in started (you get a link to send the owner), and one that needs an API key is not added but you are told which Vault secret to use. "none" for a public server; "secret" with secret naming a Vault header secret this bot can use (from vault_list; never ask for a key in chat: use vault_request_secret if there is none) plus any other headers the service needs, such as a workspace slug; "oauth" for OAuth, which also starts the sign-in (connect false to sign in later with plug_connect). Every new tool starts on Ask first: reading runs, a change waits for the owner.',
  parameters: obj({
    name: opt(
      str({
        minLength: 1,
        maxLength: 80,
        description:
          "The service's own name, such as GitHub. Default: the directory's, or the address's",
      }),
    ),
    url: str({
      minLength: 1,
      maxLength: 2048,
      description: "The server's MCP address, starting with https://",
    }),
    auth: opt(
      oneOf(["auto", "none", "secret", "oauth"], {
        description:
          'How MiPi signs in. Default "auto", or "secret" with a secret, or "oauth" with a client ID',
      }),
    ),
    secret: opt(
      str({
        minLength: 1,
        maxLength: 128,
        description: 'With auth "secret": the Vault secret\'s name or id, from vault_list',
      }),
    ),
    headers: opt(
      map(str({ maxLength: 512 }), {
        description: 'With auth "secret": other headers that aren\'t secret, by name',
      }),
    ),
    manualClientId: opt(
      str({
        minLength: 1,
        maxLength: 512,
        description:
          'With auth "oauth": a client ID the owner registered with the service, only when it doesn\'t let MiPi register itself',
      }),
    ),
    bots: opt(
      arr(str({ minLength: 1, maxLength: 40 }), {
        minItems: 1,
        maxItems: 16,
        description: "MiPi only: the live bots that may use it, by name. Default: MiPi",
      }),
    ),
    connect: opt(
      oneOf([true, false], {
        description: 'With auth "oauth": start the sign-in now. Default true',
      }),
    ),
  }),
  replay: "unsafe",
  writesOutside: true,
  approval: { kind: "self", describe: describeAdd },
  execute: async (rawArgs, api, context) => {
    const args = rawArgs as AddArgs;
    // Back from the card: the owner's answer comes first. A "no" or a card left to expire says so, whatever changed
    // while it waited; only an approval checks everything again.
    if (api.wake !== undefined) {
      const answered = await approval(api, context);
      if (answered !== undefined) return answered;
    }
    const asked = await managerOf(api, context);
    if (asked.kind === "refused") return toolText(asked.text, true);
    const { manager } = asked;
    const planned = await planAdd(api, context, manager, args);
    if (planned.kind === "refused") return toolText(planned.text, true);
    const { plan } = planned;

    // Nothing reaches the service before the owner approves: not even the probe.
    if (api.wake === undefined) {
      const problem = cardProblem(manager, plugHost(plan), rawArgs as CallArguments);
      if (problem !== undefined) return toolText(`Adding the plug refused: ${problem}.`, true);
      const parked = await approval(api, context);
      if (parked !== undefined) return parked;
    }

    const { auth } = plan;
    switch (auth.kind) {
      case "auto":
        return addAuto(api, context, manager, plan);
      case "oauth": {
        if (!plan.connect) {
          const added = await api.commit(
            (tx) =>
              addPlugIn(
                tx,
                { name: plan.name, url: plan.url, auth, bots: plan.bots, permission: "ask" },
                api.now(),
              ),
            context,
          );
          if (!added.ok) return toolText(`Adding the plug refused: ${added.reason}.`, true);
          return toolText(
            `Added the plug ${added.plug.name} (${plugHost(added.plug)}). Sign in with plug_connect when the owner is ready.`,
          );
        }
        // MiPi's client first: a service that won't register MiPi gets no plug at all.
        const prepared = await prepareSignIn({
          url: plan.url,
          name: plan.name,
          origin: manager.ownOrigin!,
          ownHosts: manager.ownHosts,
          ...(auth.manualClientId === undefined ? {} : { manualClientId: auth.manualClientId }),
        });
        if (prepared.kind === "refused") {
          return toolText(
            prepared.noDcr === true
              ? noDcrText(
                  plugHost(plan),
                  plan.url,
                  suggestedSecrets(api, manager, plan.url, plan.bots),
                  "Nothing was added: ",
                  prepared.reason,
                  'add it again with plug_add, auth "secret" and that secret',
                )
              : `Adding the plug refused: ${prepared.reason}. Nothing was added.`,
            true,
          );
        }
        return addSignedIn(api, context, manager, plan, auth, prepared.ready);
      }
      case "none":
      case "secret":
        return addListed(api, context, manager, plan, auth);
      default: {
        const _: never = auth;
        return toolText("Adding the plug refused: unknown sign-in.", true);
      }
    }
  },
};

// ---- plug_connect ----

type ConnectArgs = { readonly plug: string };

function describeConnect(args: CallArguments, context?: ApprovalDescribeContext) {
  const { plug } = args as Partial<ConnectArgs>;
  const name = typeof plug === "string" ? clip(plug, 80) : "a plug";
  const warnings = turnWarnings(context);
  return {
    summary: `Sign in to ${name}`,
    reason: `The bot wants to start signing in to the plug ${name} with OAuth. Approving gives it a link to send you; nothing is signed in until you open it.${warnings.length === 0 ? "" : ` ${warnings.join(" ")}`}`,
  };
}

export const plugConnectTool: ToolRegistration = {
  name: PLUG_CONNECT_TOOL,
  description:
    "Start signing in to an OAuth plug (a new one, or one whose sign-in ended), after the owner approves on a card. Gives you a link to send the owner; once they sign in, this chat hears how it went and which tools it has. If the service doesn't support one-click sign-in, don't try again: switch the plug to a Vault token with plug_update instead.",
  parameters: obj({
    plug: str({
      minLength: 1,
      maxLength: 128,
      description: "The plug's name or id, from plug_list",
    }),
  }),
  replay: "unsafe",
  writesOutside: true,
  approval: { kind: "self", describe: describeConnect },
  execute: async (rawArgs, api, context) => {
    const { plug: ref } = rawArgs as ConnectArgs;
    // Back from the card: the owner's answer comes first, as in plug_add.
    if (api.wake !== undefined) {
      const answered = await approval(api, context);
      if (answered !== undefined) return answered;
    }
    const asked = await managerOf(api, context);
    if (asked.kind === "refused") return toolText(asked.text, true);
    const { manager } = asked;
    const plug = findPlug(
      manager.plugs.filter(({ bots }) => bots.includes(manager.botId)),
      ref,
    );
    if (plug === undefined) {
      return toolText(`No plug "${clip(ref, 80)}" for this bot: see plug_list.`, true);
    }
    if (plug.auth.kind !== "oauth") {
      return toolText(
        `${plug.name} doesn't sign in with OAuth: ${plug.auth.kind === "secret" ? "it uses a Vault secret" : "it needs no sign-in"}.`,
        true,
      );
    }
    const problem = signInProblem(manager, api);
    if (problem !== undefined) return toolText(`Signing in refused: ${problem}.`, true);

    if (api.wake === undefined) {
      const refused = cardProblem(manager, plugHost(plug), rawArgs as CallArguments);
      if (refused !== undefined) return toolText(`Signing in refused: ${refused}.`, true);
      const parked = await approval(api, context);
      if (parked !== undefined) return parked;
    }

    const again = plug.auth.secretId !== undefined;
    const fetched =
      (await api.commit(
        async (tx) => (await tx.doc(PlugTools, plug.id, null)).fetchedAt,
        context,
      )) !== undefined;
    const started = await startSignIn({
      plug,
      origin: manager.ownOrigin!,
      ownHosts: manager.ownHosts,
      vault: vaultOf(api.registry),
      wake: {
        conversationId: api.conversationId,
        destination: await replyDestination(api, context),
      },
    });
    if (started.kind === "refused") {
      if (started.noDcr === true) {
        return toolText(
          noDcrText(
            plugHost(plug),
            plug.url,
            suggestedSecrets(api, manager, plug.url, plug.bots),
            `Signing in to ${plug.name} failed: `,
            started.reason,
            `switch the plug with plug_update, auth "secret" and that secret`,
          ),
          true,
        );
      }
      return toolText(`Signing in to ${plug.name} failed: ${started.reason}.`, true);
    }
    return toolText(
      `${signInText(plug, started.authorizeUrl, again)}${fetched ? " It keeps the tools it has." : ""}`,
    );
  },
};

// ---- plug_update ----

type UpdateArgs = {
  readonly plug: string;
  readonly name?: string;
  readonly auth?: "none" | "secret" | "oauth";
  readonly secret?: string;
  readonly headers?: Record<string, string>;
  readonly manualClientId?: string;
};

/** A change `plug_update` was asked for, checked. */
type PlannedUpdate = {
  readonly plug: PlugConfig;
  readonly patch: PlugPatch;
  /** The sign-in changed: a new way, another secret or headers, or another client. */
  readonly authChanged: boolean;
};

/** An OAuth sign-in as a change compares it: the Vault link is the plug's, never changed by a bot. */
const comparableAuth = (auth: PlugAuth): string =>
  JSON.stringify(auth.kind === "oauth" ? { ...auth, secretId: undefined } : auth);

/** Everything `plug_update` checks, before the card and again after it. */
function planUpdate(
  api: ToolExecutionApi,
  manager: Manager,
  args: UpdateArgs,
):
  | { readonly kind: "ok"; readonly plan: PlannedUpdate }
  | { readonly kind: "refused"; readonly text: string } {
  const refuse = (reason: string) => ({
    kind: "refused" as const,
    text: `Changing the plug refused: ${reason}.`,
  });
  const owned = ownedPlug(manager, args.plug, "change");
  if (owned.kind === "refused") return owned;
  const { plug } = owned;
  if (
    args.name === undefined &&
    args.auth === undefined &&
    args.secret === undefined &&
    args.headers === undefined &&
    args.manualClientId === undefined
  ) {
    return refuse("say what to change: name, auth, secret, headers or manualClientId");
  }
  const patch: PlugPatch = {};
  if (args.name !== undefined) {
    const name = checkName(args.name);
    if (!name.ok) return refuse(name.reason);
    if (
      manager.plugs.some(
        (other) => other.id !== plug.id && other.name.toLowerCase() === name.value.toLowerCase(),
      )
    ) {
      return refuse(`another plug is already called ${name.value}`);
    }
    if (name.value !== plug.name) patch.name = name.value;
  }
  const kind = args.auth ?? plug.auth.kind;
  if (kind !== "secret" && (args.secret !== undefined || args.headers !== undefined)) {
    return refuse('a Vault secret and other headers go only with auth "secret"');
  }
  if (kind !== "oauth" && args.manualClientId !== undefined) {
    return refuse('a client ID goes only with auth "oauth"');
  }
  const asksAuth =
    args.auth !== undefined ||
    args.secret !== undefined ||
    args.headers !== undefined ||
    args.manualClientId !== undefined;
  let authChanged = false;
  if (asksAuth) {
    let auth: PlugAuth;
    switch (kind) {
      case "none":
        auth = { kind: "none" };
        break;
      case "secret": {
        const current = plug.auth.kind === "secret" ? plug.auth : undefined;
        const wanted = args.secret ?? current?.secretId;
        if (wanted === undefined || wanted.trim() === "") {
          return refuse(
            "name the Vault secret it signs in with (from vault_list); if there is none, ask the owner for one with vault_request_secret",
          );
        }
        const resolved = resolveSecret(
          api,
          manager,
          wanted,
          plug.url,
          args.headers ?? current?.staticHeaders,
          plug.bots,
        );
        if (!resolved.ok) return refuse(resolved.reason);
        auth = resolved.auth;
        break;
      }
      case "oauth": {
        const current = plug.auth.kind === "oauth" ? plug.auth : undefined;
        const clientId = args.manualClientId ?? current?.manualClientId;
        const checked = checkAuth({
          kind: "oauth",
          ...(clientId === undefined ? {} : { manualClientId: clientId }),
        });
        if (!checked.ok) return refuse(checked.reason);
        auth = checked.value;
        break;
      }
      default: {
        const _: never = kind;
        return refuse('a plug signs in with "none", "secret" or "oauth"');
      }
    }
    authChanged = comparableAuth(auth) !== comparableAuth(plug.auth);
    if (authChanged) patch.auth = auth;
  }
  if (patch.name === undefined && !authChanged) {
    return refuse(`${plug.name} is already set that way: nothing to change`);
  }
  return { kind: "ok", plan: { plug, patch, authChanged } };
}

function describeUpdate(args: CallArguments, context?: ApprovalDescribeContext) {
  const { plug, name, auth, secret, headers, manualClientId } = args as Partial<UpdateArgs>;
  const which = typeof plug === "string" ? clip(plug, 80) : "a plug";
  const secretName =
    typeof secret === "string" ? (context?.secretName?.(secret.trim()) ?? secret) : undefined;
  const header = typeof secret === "string" ? context?.secretHeader?.(secret.trim()) : undefined;
  const changes = [
    ...(typeof name === "string" ? [`rename it to ${clip(name, 80)}`] : []),
    ...(auth === "none" ? ["make it sign in with nothing"] : []),
    ...(auth === "oauth"
      ? ["make it sign in with OAuth (signing in comes later, with plug_connect)"]
      : []),
    ...(secretName !== undefined
      ? [
          `make it sign in with the Vault secret "${clip(secretName, 80)}"${header === undefined ? "" : `, sent in the ${header} header`}`,
        ]
      : auth === "secret"
        ? ["make it sign in with its Vault secret"]
        : []),
    ...(headers !== undefined && typeof headers === "object"
      ? [`set its other headers to ${clip(Object.keys(headers).join(", ") || "none", 200)}`]
      : []),
    ...(typeof manualClientId === "string"
      ? [`use the client ID ${clip(manualClientId, 80)}`]
      : []),
  ];
  const warnings = turnWarnings(context);
  return {
    summary: `Change the plug ${which}`,
    reason: `The bot wants to change the plug ${which}: ${changes.length === 0 ? "nothing named" : changes.join("; ")}. Switching away from OAuth removes its sign-in. Tool settings stay as they are.${warnings.length === 0 ? "" : ` ${warnings.join(" ")}`}`,
  };
}

export const plugUpdateTool: ToolRegistration = {
  name: PLUG_UPDATE_TOOL,
  description:
    'Fix a plug instead of adding a duplicate: rename it, or change how it signs in (auth "none", "secret" with a Vault secret this bot can use and any other headers, or "oauth" with an optional client ID the owner registered). The owner approves on a card first. A purpose bot changes only plugs that are its own alone. Tool settings stay with the owner in Settings → Plugs.',
  parameters: obj({
    plug: str({
      minLength: 1,
      maxLength: 128,
      description: "The plug's name or id, from plug_list",
    }),
    name: opt(str({ minLength: 1, maxLength: 80, description: "Its new name: the service's own" })),
    auth: opt(oneOf(["none", "secret", "oauth"], { description: "How MiPi signs in now" })),
    secret: opt(
      str({
        minLength: 1,
        maxLength: 128,
        description: 'With auth "secret": the Vault secret\'s name or id, from vault_list',
      }),
    ),
    headers: opt(
      map(str({ maxLength: 512 }), {
        description: 'With auth "secret": other headers that aren\'t secret, by name',
      }),
    ),
    manualClientId: opt(
      str({
        minLength: 1,
        maxLength: 512,
        description: 'With auth "oauth": a client ID the owner registered with the service',
      }),
    ),
  }),
  replay: "unsafe",
  writesOutside: true,
  approval: { kind: "self", describe: describeUpdate },
  execute: async (rawArgs, api, context) => {
    const args = rawArgs as UpdateArgs;
    if (api.wake !== undefined) {
      const answered = await approval(api, context);
      if (answered !== undefined) return answered;
    }
    const asked = await managerOf(api, context);
    if (asked.kind === "refused") return toolText(asked.text, true);
    const { manager } = asked;
    const planned = planUpdate(api, manager, args);
    if (planned.kind === "refused") return toolText(planned.text, true);
    const { plan } = planned;

    if (api.wake === undefined) {
      const problem = cardProblem(manager, plugHost(plan.plug), rawArgs as CallArguments);
      if (problem !== undefined) return toolText(`Changing the plug refused: ${problem}.`, true);
      const parked = await approval(api, context);
      if (parked !== undefined) return parked;
    }

    const updated = await api.commit(
      (tx) => updatePlugIn(tx, plan.plug.id, plan.patch, api.now()),
      context,
    );
    switch (updated.kind) {
      case "missing":
        return toolText(
          `Changing the plug refused: ${plan.plug.name} was removed meanwhile.`,
          true,
        );
      case "taken":
        return toolText("Changing the plug refused: another plug has that name now.", true);
      case "saved":
        break;
      default: {
        const _: never = updated;
        return toolText("Changing the plug refused: unknown result.", true);
      }
    }
    afterUpdate(updated, vaultOf(api.registry));
    const plug = updated.plug;
    const lead = `Changed the plug ${plug.name} (${plugHost(plug)}).`;
    if (!plan.authChanged) return toolText(lead);
    if (plug.auth.kind === "oauth") {
      return toolText(`${lead} It signs in with OAuth now: start the sign-in with plug_connect.`);
    }
    const fetched = await api.commit(
      async (tx) => (await tx.doc(PlugTools, plug.id, null)).fetchedAt,
      context,
    );
    // A plug with tools already keeps them: a new list waits for the owner's review in Settings (slice 3).
    if (fetched !== undefined) {
      return toolText(
        `${lead} It keeps the tools it had; the owner chooses Refresh tools in Settings → Plugs to review any change.`,
      );
    }
    return listFirstTools(api, context, manager, plug, PLUG_UPDATE_TOOL, lead);
  },
};

// ---- plug_remove ----

type RemoveArgs = { readonly plug: string };

function describeRemove(args: CallArguments, context?: ApprovalDescribeContext) {
  const { plug } = args as Partial<RemoveArgs>;
  const name = typeof plug === "string" ? clip(plug, 80) : "a plug";
  const warnings = turnWarnings(context);
  return {
    summary: `Remove the plug ${name}`,
    reason: `The bot wants to remove the plug ${name}. Its tools, their settings and any OAuth sign-in it holds go with it; a Vault secret it used stays in the Vault.${warnings.length === 0 ? "" : ` ${warnings.join(" ")}`}`,
  };
}

export const plugRemoveTool: ToolRegistration = {
  name: PLUG_REMOVE_TOOL,
  description:
    "Remove a plug that is broken, misnamed or a duplicate, after the owner approves on a card. Its tools and any OAuth sign-in go with it; a Vault secret it used stays. A purpose bot removes only plugs that are its own alone.",
  parameters: obj({
    plug: str({
      minLength: 1,
      maxLength: 128,
      description: "The plug's name or id, from plug_list",
    }),
  }),
  replay: "unsafe",
  writesOutside: true,
  approval: { kind: "self", describe: describeRemove },
  execute: async (rawArgs, api, context) => {
    const { plug: ref } = rawArgs as RemoveArgs;
    if (api.wake !== undefined) {
      const answered = await approval(api, context);
      if (answered !== undefined) return answered;
    }
    const asked = await managerOf(api, context);
    if (asked.kind === "refused") return toolText(asked.text, true);
    const { manager } = asked;
    const owned = ownedPlug(manager, ref, "remove");
    if (owned.kind === "refused") return toolText(owned.text, true);
    const { plug } = owned;

    if (api.wake === undefined) {
      const problem = cardProblem(manager, plugHost(plug), rawArgs as CallArguments);
      if (problem !== undefined) return toolText(`Removing the plug refused: ${problem}.`, true);
      const parked = await approval(api, context);
      if (parked !== undefined) return parked;
    }

    const removed = await api.commit((tx) => removePlugIn(tx, plug.id), context);
    if (removed === undefined) {
      return toolText(`${plug.name} was already removed.`, true);
    }
    afterRemove(removed, vaultOf(api.registry));
    return toolText(
      `Removed the plug ${removed.name} (${plugHost(removed)}), with its tools${removed.auth.kind === "oauth" && removed.auth.secretId !== undefined ? " and its sign-in" : ""}.`,
    );
  },
};
