/**
 * Plugs from chat (MIPI-142): `plug_add` adds a remote MCP server as a plug and gets its tools, and `plug_connect`
 * starts an OAuth plug's sign-in and hands the bot the link to send. Only MiPi and purpose bots have them (never a
 * cobot or a side chat), and both always ask the owner first, on a card that shows exactly what is added or signed in:
 * a new plug is a new place data can go.
 *
 * What a bot may not do here, the owner still does in Settings → Plugs: allow or block tools (every new tool starts on
 * Ask first), and give a confidential OAuth client's secret. No secret value ever passes through chat: a plug that
 * signs in with a key names a Vault secret this bot can already use.
 *
 * Both check everything before the card, so the owner never approves a call that can only fail, and again after it,
 * since Settings or another turn may have changed things while the card waited.
 */
import { awaitApproval, cardArguments } from "../../../agent/approvals.ts";
import { findLiveBot } from "../../../agent/bots.ts";
import { connectorsOf } from "../../../agent/connectors.ts";
import { ConversationMeta } from "../../../agent/conversations.ts";
import type { DeliveryDestination } from "../../../agent/delivery.ts";
import { describeOrigins, recordOrigin } from "../../../agent/egress-lock.ts";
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
import { listTools, publicPost, sessionKey } from "./mcp.ts";
import { addPlugIn, cutTools, keepFirstTools, ownHostsIn, startSignIn } from "./ops.ts";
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
import { DATA_NOTE, fenceToolList, findPlug, toolText, turnWarnings, vaultPost } from "./tools.ts";

export const PLUG_ADD_TOOL = "plug_add";
export const PLUG_CONNECT_TOOL = "plug_connect";

/** How long the owner has to open a sign-in link (`OAUTH_STATE_TTL_MS`), as the bot tells them. */
const SIGN_IN_MINUTES = 10;

// ---- Who is asking ----

/** What both tools read about the asking chat, in one commit. */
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
        text: "Only MiPi or a purpose bot can add or connect plugs: ask in that bot's own chat.",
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

/** Why a sign-in can't start from chat now, checked before the card. */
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

// ---- plug_add ----

type AddArgs = {
  readonly name: string;
  readonly url: string;
  readonly auth?: "none" | "secret" | "oauth";
  readonly secret?: string;
  readonly headers?: Record<string, string>;
  readonly manualClientId?: string;
  readonly bots?: readonly string[];
  readonly connect?: boolean;
};

/** A plug's sign-in as `plug_add` was asked for it, checked, with the secret it names. */
type Planned = {
  readonly name: string;
  readonly url: string;
  readonly auth: PlugAuth;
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
  const name = checkName(args.name);
  if (!name.ok) return refuse(name.reason);
  const url = checkUrl(args.url, manager.ownHosts);
  if (!url.ok) return refuse(url.reason);
  if (manager.plugs.length >= MAX_PLUGS) {
    return refuse(
      `there are already ${MAX_PLUGS} plugs, the most MiPi keeps: the owner removes one in Settings → Plugs first`,
    );
  }
  if (manager.plugs.some((plug) => plug.name.toLowerCase() === name.value.toLowerCase())) {
    return refuse(
      `another plug is already called ${name.value}: see plug_list, or choose another name`,
    );
  }
  const kind = args.auth ?? "none";
  if (kind !== "secret" && (args.secret !== undefined || args.headers !== undefined)) {
    return refuse('a Vault secret and other headers go only with auth "secret"');
  }
  if (kind !== "oauth" && (args.manualClientId !== undefined || args.connect !== undefined)) {
    return refuse('a client ID and connect go only with auth "oauth"');
  }
  if (args.bots !== undefined && !manager.main) {
    return refuse("a purpose bot adds plugs for itself only: leave out bots");
  }

  let auth: PlugAuth;
  let secret: Planned["secret"];
  /** The bots the named Vault secret serves: every bot the plug is for must be one of them. */
  let secretBots: readonly number[] | undefined;
  switch (kind) {
    case "none":
      auth = { kind: "none" };
      break;
    case "secret": {
      if (args.secret === undefined || args.secret.trim() === "") {
        return refuse(
          "name the Vault secret it signs in with (from vault_list); if there is none, ask the owner for one with vault_request_secret",
        );
      }
      const vault = vaultOf(api.registry);
      if (vault.lock.state !== "open") {
        return refuse("the Vault is locked: the owner unlocks it in Settings → Vault");
      }
      const wanted = args.secret.trim();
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
          id === wanted || secretName.trim().toLowerCase() === wanted.toLowerCase(),
      );
      if (matches.length === 0) {
        return refuse(
          `no Vault secret "${clip(wanted, 80)}" this bot can use: check vault_list, or ask the owner for one with vault_request_secret`,
        );
      }
      if (matches.length > 1) {
        return refuse(
          `more than one Vault secret is called "${clip(wanted, 80)}": name it by its id from vault_list`,
        );
      }
      const found = matches[0]!;
      const checked = checkAuth({
        kind: "secret",
        secretId: found.id,
        ...(args.headers === undefined ? {} : { staticHeaders: args.headers }),
      });
      if (!checked.ok) return refuse(checked.reason);
      const header = found.policy.inject.header;
      const clash = Object.keys(staticHeadersOf({ auth: checked.value })).find(
        (one) => one.toLowerCase() === header.toLowerCase(),
      );
      if (clash !== undefined) {
        return refuse(
          `the ${clash} header carries the Vault secret: leave it out of the other headers`,
        );
      }
      // The plug only ever POSTs to its own address: a secret that can't go there would make a plug that never works.
      if (!found.policy.methods.includes("POST")) {
        return refuse(
          `the Vault secret ${found.name} doesn't allow POST, which every MCP call is: the owner allows it in Settings → Vault`,
        );
      }
      const where = urlRefusal(url.value, found.policy, manager.ownHosts);
      if (where.kind === "refused") {
        return refuse(
          `the Vault secret ${found.name} can't go to that address (${where.reason}): the owner changes its sites or paths in Settings → Vault`,
        );
      }
      auth = checked.value;
      secret = { id: found.id, name: found.name, header };
      secretBots = found.policy.bots;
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
      return refuse("a plug signs in with nothing, a Vault secret, or OAuth");
    }
  }
  const connect = kind === "oauth" && args.connect !== false;
  if (connect) {
    const problem = signInProblem(manager, api);
    if (problem !== undefined)
      return refuse(`${problem}. Add it with connect false to sign in later`);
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
  if (secretBots !== undefined) {
    const without = bots.filter((bot) => !secretBots!.includes(bot));
    if (without.length > 0) {
      return refuse(
        `not every bot it's for may use the Vault secret ${secret!.name}: the owner grants it to them in Settings → Vault, or leave them out`,
      );
    }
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
  const { name, url, auth, secret, connect } = args as Partial<AddArgs>;
  const plug = typeof name === "string" ? clip(name, 80) : "a plug";
  const host = typeof url === "string" ? (URL.parse(url)?.hostname ?? "an address") : "an address";
  // A secret named by its id reads as its name on the card, when the Vault knows it.
  const secretName =
    typeof secret === "string" ? (context?.secretName?.(secret.trim()) ?? secret) : undefined;
  const header = typeof secret === "string" ? context?.secretHeader?.(secret.trim()) : undefined;
  const how =
    auth === "secret"
      ? `It signs in with the Vault secret ${secretName === undefined ? "named below" : `"${clip(secretName, 80)}"`}${header === undefined ? "" : `, sent in the ${header} header`}.`
      : auth === "oauth"
        ? connect === false
          ? "It signs in with OAuth later."
          : "It signs in with OAuth: approving also starts the sign-in, and you get a link."
        : "It signs in with nothing.";
  const warnings = turnWarnings(context);
  return {
    summary: `Add the plug ${plug} (${clip(host, 80)})`,
    reason: `The bot wants to add ${plug} at ${clip(host, 80)} as a plug and list its tools. ${how} Every tool starts on Ask first.${warnings.length === 0 ? "" : ` ${warnings.join(" ")}`}`,
  };
}

/** The bot's answer once the plug's first tools are listed (or weren't). */
function listedText(
  plug: PlugConfig,
  listed: Awaited<ReturnType<typeof listTools>>,
  kept: ReturnType<typeof cutTools> | undefined,
): string {
  const added = `Added the plug ${plug.name} (${plugHost(plug)}).`;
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
      return `${added} Its tools, each set to Ask first until the owner allows it in Settings → Plugs:\n${fenceToolList(plug, tools)}\n${DATA_NOTE}${notes.length === 0 ? "" : ` ${notes.join(" ")}`}`;
    }
    case "ask":
      return `${added} Listing its tools needs the owner's approval in the Vault: the owner chooses Get tools on it in Settings → Plugs.`;
    case "refused":
    case "failed":
      return `${added} Listing its tools failed: ${listed.reason}. The owner can choose Get tools on it in Settings → Plugs.`;
    case "error":
      return `${added} Listing its tools failed; the server answered:\n<plug name="${attribute(plug.name)}" error="true">\n${defang(clip(listed.message, 500))}\n</plug>\n${DATA_NOTE}`;
    default: {
      const _: never = listed;
      return added;
    }
  }
}

export const plugAddTool: ToolRegistration = {
  name: PLUG_ADD_TOOL,
  description:
    'Add a remote MCP server (an HTTPS address) as a plug, then list its tools. The owner approves on a card first. auth: "none" for a public server; "secret" with secret naming a Vault header secret this bot can use (from vault_list; never ask for a key in chat: use vault_request_secret if there is none) plus any other headers the service needs, such as a workspace slug; "oauth" for a server that signs in with OAuth, which also starts the sign-in and gives you a link to send the owner (connect false to sign in later with plug_connect). Every new tool starts on Ask first.',
  parameters: obj({
    name: str({
      minLength: 1,
      maxLength: 80,
      description: "A short name for the plug, such as Plane",
    }),
    url: str({
      minLength: 1,
      maxLength: 2048,
      description: "The server's MCP address, starting with https://",
    }),
    auth: opt(
      oneOf(["none", "secret", "oauth"], { description: "How MiPi signs in. Default none" }),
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

    if (api.wake === undefined) {
      const problem = cardProblem(manager, plugHost(plan), rawArgs as CallArguments);
      if (problem !== undefined) return toolText(`Adding the plug refused: ${problem}.`, true);
      const parked = await approval(api, context);
      if (parked !== undefined) return parked;
    }

    const destination = plan.connect ? await replyDestination(api, context) : undefined;
    const added = await api.commit(
      (tx) =>
        addPlugIn(
          tx,
          { name: plan.name, url: plan.url, auth: plan.auth, bots: plan.bots, permission: "ask" },
          api.now(),
        ),
      context,
    );
    if (!added.ok) return toolText(`Adding the plug refused: ${added.reason}.`, true);
    const plug = added.plug;

    switch (plug.auth.kind) {
      case "oauth": {
        if (!plan.connect) {
          return toolText(
            `Added the plug ${plug.name} (${plugHost(plug)}). Sign in with plug_connect when the owner is ready.`,
          );
        }
        const started = await startSignIn({
          plug,
          origin: manager.ownOrigin!,
          ownHosts: manager.ownHosts,
          vault: vaultOf(api.registry),
          wake: { conversationId: api.conversationId, destination: destination! },
        });
        if (started.kind === "refused") {
          return toolText(
            `Added the plug ${plug.name}, but starting its sign-in failed: ${started.reason}. Try again with plug_connect, or the owner connects it in Settings → Plugs.`,
            true,
          );
        }
        return toolText(
          `Added the plug ${plug.name} (${plugHost(plug)}). ${signInText(plug, started.authorizeUrl, false)}`,
        );
      }
      case "none":
      case "secret": {
        const post =
          plug.auth.kind === "none"
            ? publicPost(plug.url, manager.ownHosts)
            : vaultPost(api, plug.auth.secretId, plug.url, false, true, false, {
                conversationId: api.conversationId,
                botId: manager.botId,
                tool: `${PLUG_ADD_TOOL}:${clip(plug.name, 24)}`,
                facts: manager.facts,
                ownHosts: manager.ownHosts,
              });
        const listed = await listTools(sessionKey(plug), post, staticHeadersOf(plug));
        // A signed-in service's answer is private data from its host (MIPI-119): recorded before the model reads it.
        if (plug.auth.kind === "secret" && (listed.kind === "tools" || listed.kind === "error")) {
          await api.commit((tx) => recordOrigin(tx, api.conversationId, plugHost(plug)), context);
        }
        if (listed.kind !== "tools") return toolText(listedText(plug, listed, undefined));
        const cut = cutTools(listed.tools);
        const kept = await api.commit(
          (tx) => keepFirstTools(tx, plug, cut.kept, listed.protocolVersion, api.now()),
          context,
        );
        if (kept.kind !== "kept") {
          return toolText(
            `Added the plug ${plug.name}, but it changed before its tools were kept: the owner chooses Get tools on it in Settings → Plugs.`,
          );
        }
        return toolText(listedText(plug, listed, cut));
      }
      default: {
        const _: never = plug.auth;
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
    "Start signing in to an OAuth plug (a new one, or one whose sign-in ended), after the owner approves on a card. Gives you a link to send the owner; once they sign in, this chat hears how it went and which tools it has.",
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
      return toolText(`Signing in to ${plug.name} failed: ${started.reason}.`, true);
    }
    return toolText(
      `${signInText(plug, started.authorizeUrl, again)}${fetched ? " It keeps the tools it has." : ""}`,
    );
  },
};
