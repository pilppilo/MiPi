import { ApprovalSummaryDoc, awaitApproval, EXPIRED_TEXT } from "../../../agent/approvals.ts";
import type { Context } from "../../../agent/pi/context.ts";
import type {
  ApprovalDescribeContext,
  CallArguments,
  ToolExecutionApi,
  ToolExecutionResult,
  ToolRegistration,
} from "../../../agent/pi/durable.ts";
import { arr, int, map, obj, oneOf, opt, str } from "../../../agent/pi/schema.ts";
import { HTTP_METHODS, type HttpMethod, MAX_LOGIN_REQUEST_PATHS } from "../../../lib/vault.ts";
import { describeOrigins, mergeOrigins } from "../../../agent/egress-lock.ts";
import { refusedUrl } from "../../../agent/outbound.ts";
import {
  checkLoginReadPaths,
  checkPolicy,
  inReadPaths,
  loginSiteCheck,
  READ_METHODS,
} from "../../../agent/vault-policy.ts";
import { AgentSettings, normalHost } from "../../../agent/settings.ts";
import {
  askFacts,
  cardFacts,
  type CardGrant,
  MAX_REQUEST_BODY,
  resolveBotId,
  type SecretCall,
  vaultOf,
} from "../../../agent/vault.ts";
import { fencedResponse } from "./fenced.ts";

const CHANGE_METHODS = ["POST", "PUT", "PATCH", "DELETE"] as const;

const requestParameters = {
  secretId: str({ description: "The secret ID from vault_list" }),
  url: str({ description: "The full HTTPS address on a host this secret allows" }),
  headers: opt(
    map(str(), { description: "Additional request headers. MiPi attaches the secret." }),
  ),
};

/**
 * What the model does when one site has several accounts (MIPI-111). Static, so the tool list stays cache-stable. The
 * ask is plain text, so it works the same through every door.
 */
export const ACCOUNT_CHOICE =
  "If more than one site login could be for the site you need (count variants of one site together, such as reddit.com, www.reddit.com and old.reddit.com) and the owner didn't name the account, ask the owner which account to use, listing each login's name, before calling secret_get or secret_request. Never pick one silently.";

function toolText(text: string, isError = false): ToolExecutionResult {
  return { output: [{ type: "text", text }], ...(isError ? { isError } : {}) };
}

export const vaultListTool: ToolRegistration = {
  name: "vault_list",
  description:
    "List the vault secrets available to this bot, including their IDs, names and allowed hosts. A secret in category site-login is a website login: MiPi signs in to that site for you. Its name tells accounts on one site apart; the username and password never leave the vault. " +
    ACCOUNT_CHOICE,
  parameters: obj({}),
  replay: "safe",
  execute: async (_args, api, context) => {
    const vault = vaultOf(api.registry);
    const botId = await api.commit((tx) => resolveBotId(tx, api.conversationId), context);
    const now = api.now();
    const secrets = vault.listBotSecrets().flatMap(({ id, name, category, policy }) =>
      botId !== undefined &&
      policy.bots.includes(botId) &&
      policy.botAccess !== "none" &&
      // A connected OAuth sign-in is its connector's own (MIPI-139): secret_get and secret_request refuse it.
      policy.oauth === undefined &&
      (policy.expiresAt === undefined || policy.expiresAt > now)
        ? [
            {
              id,
              name,
              category,
              // No listed hosts (MIPI-116): any site, the owner asked before the first use on each.
              hosts:
                policy.hosts.length === 0 ? "any (the owner approves each new site)" : policy.hosts,
              // Display metadata only: never the username (often an email address, MIPI-116), the password, a provider
              // reference or the form settings. A new login can't take a name another login for its site has, but one
              // saved before MIPI-116 may share it: it is marked here and always asks (MIPI-116 review).
              ...(policy.login !== undefined && vault.loginNameShared(id)
                ? {
                    note: "Another login for this site has the same name, so you can't tell them apart. Ask the owner which account, and to rename one in Settings → Vault. Each use asks the owner, and the card shows the account.",
                  }
                : {}),
            },
          ]
        : [],
    );
    const text = JSON.stringify(secrets);
    const lock = vault.lock;
    return toolText(
      lock.state === "locked" ? `The vault is locked: ${lock.reason}\n${text}` : text,
    );
  },
};

function describeRequest(args: CallArguments, context?: ApprovalDescribeContext) {
  const id = args["secretId"];
  const name = (typeof id === "string" ? context?.secretName?.(id) : undefined) ?? "secret";
  // A site login names its account, so the owner can tell two accounts on one site apart (MIPI-111).
  const account = typeof id === "string" ? context?.secretAccount?.(id) : undefined;
  // Where a secret's value goes, so the owner sees what the site receives (MIPI-116).
  const header = typeof id === "string" ? context?.secretHeader?.(id) : undefined;
  const method = typeof args["method"] === "string" ? args["method"] : "GET";
  const url = typeof args["url"] === "string" ? URL.parse(args["url"]) : null;
  // Under "Ask on first use", approving a read lets later reads on the host go unasked (MIPI-116): say so.
  // Only when approving would add the host: not one already approved (asked again for a tainted turn).
  // A login sharing its name with another for its site asks every time until renamed, so it promises nothing either.
  const shared = typeof id === "string" && context?.secretNameShared?.(id) === true;
  // A chat holding private data from another host (MIPI-119): the read asks whatever the access, and approving it
  // remembers nothing, so the card names the hosts instead of promising later reads.
  const elsewhere =
    url === null
      ? []
      : (context?.privateOrigins ?? []).filter((host) => host !== normalHost(url.hostname));
  const locked =
    elsewhere.length === 0
      ? ""
      : ` This chat holds private data from ${describeOrigins(elsewhere)}, so a request to another site always asks, and approving it remembers nothing.`;
  const remembers =
    elsewhere.length === 0 &&
    typeof id === "string" &&
    !shared &&
    context?.secretAccess?.(id) === "first-use" &&
    (method === "GET" || method === "HEAD") &&
    url !== null &&
    context.secretHostApproved?.(id, url.hostname) !== true;
  const sent =
    (header === undefined ? "" : ` It is sent in the ${header} header.`) +
    (shared
      ? ` Another login for this site has the same name, so this asks every time: check the account above, and rename one in Settings → Vault.`
      : "");
  // A secret with no listed hosts can go to any public host once approved (MIPI-116). A host the owner never approved
  // for it opens the reason, named alone, so a look-alike (api.github.com.evil.example) doesn't pass as routine.
  // Approved sites are only kept under "Ask on first use": under "Ask every time" no host is ever remembered, so the
  // card can't call one new and says only that the secret lists no sites (MIPI-116 review).
  const hostless = typeof id === "string" && url !== null && context?.secretHostless?.(id) === true;
  const newSite = !hostless
    ? ""
    : context.secretAccess?.(id) !== "first-use"
      ? `${name} lists no sites, so it goes wherever you approve: check the address (${url.host}) before you approve. `
      : context.secretHostApproved?.(id, url.hostname) !== true
        ? `New site for ${name}: ${url.host}. ${name} lists no sites, and you haven't approved this one for it. Check the address before you approve. `
        : "";
  return {
    summary: `Use ${name}${account === undefined ? "" : ` (${account})`} for ${method} ${url === null ? "the requested address" : url.host + url.pathname}`,
    reason: remembers
      ? `${newSite}This request needs your approval to use a vault secret.${sent} If you started this request and nothing untrusted was read, approving also lets ${name} read from ${url.host} later without asking.`
      : `${newSite}This request needs your approval to use a vault secret.${sent}${locked}`,
  };
}

const missingSecretParameters = obj({
  purpose: str({ minLength: 1, maxLength: 500 }),
  host: str({ minLength: 1, maxLength: 253 }),
  methods: arr(oneOf(HTTP_METHODS), { minItems: 1, maxItems: HTTP_METHODS.length }),
  name: opt(str({ minLength: 1, maxLength: 80 })),
  path: opt(str({ maxLength: 2048 })),
  port: opt(int({ minimum: 1, maximum: 65535 })),
  header: opt(str({ maxLength: 256 })),
  template: opt(str({ maxLength: 512 })),
});

type MissingSecretArguments = {
  readonly purpose: string;
  readonly host: string;
  readonly methods: readonly HttpMethod[];
  readonly name?: string;
  readonly path?: string;
  readonly port?: number;
  readonly header?: string;
  readonly template?: string;
};

function missingSecretPolicy(args: MissingSecretArguments, botId: number) {
  return checkPolicy({
    botAccess: "first-use",
    bots: [botId],
    hosts: [args.host],
    port: args.port,
    methods: args.methods,
    paths: args.path === undefined ? undefined : [args.path],
    inject: {
      header: args.header ?? "Authorization",
      template: args.template ?? (args.header === undefined ? "Bearer {}" : "{}"),
    },
  });
}

function describeMissingSecret(args: CallArguments, context?: ApprovalDescribeContext) {
  const request = args as MissingSecretArguments;
  const ask = {
    summary: "Add a Vault secret",
    reason: "Enter the secret in this card and review the policy before saving.",
  };
  const botId = context?.botId;
  if (botId === undefined) return ask;
  const checked = missingSecretPolicy(request, botId);
  if (!checked.ok) return ask;
  const { hosts, port, methods, paths, inject } = checked.policy;
  return {
    ...ask,
    secretRequest: {
      kind: "secret" as const,
      purpose: request.purpose,
      botId,
      host: hosts[0]!,
      methods,
      readOnly: methods.every((method) => READ_METHODS.includes(method)),
      ...(port === undefined ? {} : { port }),
      ...(paths === undefined ? {} : { paths }),
      ...(request.name === undefined ? {} : { name: request.name }),
      ...(request.header === undefined && request.template === undefined ? {} : { inject }),
      // Unknown facts warn: a card that can't tell must not look safer than it is.
      untrustedRun: context?.turn?.untrustedRun ?? true,
      notFromOwner: context?.turn?.notFromOwner ?? true,
    },
  };
}

export const vaultRequestSecretTool: ToolRegistration = {
  name: "vault_request_secret",
  description:
    "Ask the owner to supply a missing API key or token in a secure card. Give its purpose, host and methods. Never ask for the value in chat. For a website the owner signs in to with a username and password, don't use this tool and don't ask for cookies: use vault_request_login.",
  parameters: missingSecretParameters,
  replay: "safe",
  approval: { kind: "self", describe: describeMissingSecret, hideArguments: true },
  execute: async (args, api, context) => {
    const vault = vaultOf(api.registry);
    if (api.wake === undefined) {
      if (vault.lock.state === "locked") {
        return toolText(`The vault is locked: ${vault.lock.reason}`, true);
      }
      const { botId, ownHosts } = await api.commit(
        async (tx) => ({
          botId: await resolveBotId(tx, api.conversationId),
          ownHosts: [...((await tx.doc(AgentSettings)).ownHosts ?? [])],
        }),
        context,
      );
      if (botId === undefined)
        return toolText("Only a bot or its cobot can request a secret.", true);
      const request = args as MissingSecretArguments;
      if (request.purpose.trim() === "") return toolText("Give a purpose for the secret.", true);
      const checked = missingSecretPolicy(request, botId);
      if (!checked.ok) return toolText(`Vault secret request refused: ${checked.reason}`, true);
      const refused = refusedUrl(new URL(`https://${checked.policy.hosts[0]!}/`), ownHosts);
      if (refused !== undefined) return toolText(`Vault secret request refused: ${refused}`, true);
    }
    const step = await awaitApproval(api, context);
    switch (step.kind) {
      case "park":
        return step.park;
      case "refused":
        return step.result;
      case "approved": {
        const item = step.secretId === undefined ? undefined : vault.botSecret(step.secretId);
        if (item === undefined) return toolText("No usable Vault secret was saved.", true);
        const {
          id,
          name,
          category,
          policy: { hosts, methods, botAccess },
        } = item;
        return toolText(JSON.stringify({ id, name, category, hosts, methods, botAccess }));
      }
      default: {
        const _: never = step;
        throw new Error("Unknown approval step");
      }
    }
  },
};

const loginRequestParameters = obj({
  purpose: str({ minLength: 1, maxLength: 500 }),
  site: str({ minLength: 1, maxLength: 253 }),
  name: opt(str({ minLength: 1, maxLength: 80 })),
  methods: opt(arr(oneOf(HTTP_METHODS), { minItems: 1, maxItems: HTTP_METHODS.length })),
  paths: opt(
    arr(str({ minLength: 1, maxLength: 2048 }), {
      minItems: 1,
      maxItems: MAX_LOGIN_REQUEST_PATHS,
      description:
        "The pages you will read on the site, declared before signing in: exact paths such as /inbox, or /messages/* for a path and everything under it. Not the whole site, no query strings.",
    }),
  ),
});

type LoginRequestArguments = {
  readonly purpose: string;
  readonly site: string;
  readonly name?: string;
  readonly methods?: readonly HttpMethod[];
  readonly paths?: readonly string[];
};

/** A login card's methods: what the bot asked for, GET by default, as Add login does. In `HTTP_METHODS` order. */
const loginMethods = (asked: readonly HttpMethod[] | undefined): HttpMethod[] =>
  HTTP_METHODS.filter((method) => (asked ?? ["GET"]).includes(method));

function describeLoginRequest(args: CallArguments, context?: ApprovalDescribeContext) {
  const request = args as LoginRequestArguments;
  const ask = {
    summary: "Add a site login",
    reason: "Enter the username and password in this card. Never send a password in chat.",
  };
  const botId = context?.botId;
  // The tool checked the site before it asked (with MiPi's own hosts too); a site that fails here shows no form.
  const site = typeof request.site === "string" ? loginSiteCheck(request.site, []) : undefined;
  // The tool checked the paths before it asked too: a call whose paths fail here shows no form.
  const paths = checkLoginReadPaths(request.paths);
  if (botId === undefined || site === undefined || !site.ok || !paths.ok) return ask;
  return {
    summary: `Sign in to ${site.host}`,
    reason: ask.reason,
    secretRequest: {
      kind: "login" as const,
      purpose: request.purpose,
      botId,
      site: site.host,
      methods: loginMethods(request.methods),
      ...(request.name === undefined ? {} : { name: request.name }),
      ...(paths.paths === undefined ? {} : { readPaths: paths.paths }),
      // Unknown facts warn: a card that can't tell must not look safer than it is.
      untrustedRun: context?.turn?.untrustedRun ?? true,
      notFromOwner: context?.turn?.notFromOwner ?? true,
    },
  };
}

/**
 * Asks the owner for a website login the Vault doesn't have, in a secure card on the web (MIPI-117). The card is the
 * owner's first-use approval of the site for this task; the password goes from the card straight to the Vault, never
 * through the model, the socket or the approval's signal.
 */
export const vaultRequestLoginTool: ToolRegistration = {
  name: "vault_request_login",
  description:
    "Ask the owner, in a secure card on the web, for a username and password for a website MiPi should sign in to. First call vault_list: if a site login for that site is there, use it instead, and if several are, ask the owner which one by name. Give the site as one host name (such as forum.example.com) and say what you need it for. Never ask for a password or a cookie in chat. The owner may save the login in the Vault or allow it for this task only; either way you get its ID. For browser_sign_in, leave out paths. Read paths apply only to plain requests with secret_get and secret_request. For those requests, declare in paths the pages you will read (exact paths such as /inbox, or /messages/* for a section), so the owner approves them on the card: reads there then go without asking for this task, until you read outside content (a web page) or anything outside them. Without paths, the owner's sign-in approves only your first read. It approves none if the card warned the owner (outside content read first, or a turn the owner didn't start). Every other read and every change asks the owner, and the owner may untick changes you asked for. If the site needs a real browser to sign in, MiPi says so: then, if the browser tools are on, open the site's sign-in page with browser_open and call browser_sign_in with the login's ID; otherwise report it. Never type a password yourself.",
  parameters: loginRequestParameters,
  replay: "safe",
  approval: { kind: "self", describe: describeLoginRequest, hideArguments: true },
  execute: async (args, api, context) => {
    const vault = vaultOf(api.registry);
    if (api.wake === undefined) {
      // Fails closed: a locked vault can't keep a login, saved or not, so the owner isn't asked for one.
      if (vault.lock.state === "locked") {
        return toolText(`The vault is locked: ${vault.lock.reason}`, true);
      }
      const { botId, ownHosts } = await api.commit(
        async (tx) => ({
          botId: await resolveBotId(tx, api.conversationId),
          ownHosts: [...((await tx.doc(AgentSettings)).ownHosts ?? [])],
        }),
        context,
      );
      if (botId === undefined)
        return toolText("Only a bot or its cobot can request a login.", true);
      const request = args as LoginRequestArguments;
      if (request.purpose.trim() === "") return toolText("Say what the login is for.", true);
      const site = loginSiteCheck(request.site, ownHosts);
      if (!site.ok) return toolText(`Login request refused: ${site.reason}`, true);
      const paths = checkLoginReadPaths(request.paths);
      if (!paths.ok) return toolText(`Login request refused: ${paths.reason}`, true);
    }
    const step = await awaitApproval(api, context);
    switch (step.kind) {
      case "park":
        return step.park;
      case "refused":
        return step.result;
      case "approved": {
        const login = step.secretId === undefined ? undefined : vault.cardLogin(step.secretId);
        if (login === undefined) return toolText("No usable login was entered.", true);
        return toolText(
          JSON.stringify({
            ...login,
            note: login.saved
              ? "Saved in the Vault. Use this ID with browser_sign_in in the browser, or secret_get or secret_request for plain requests."
              : "For this task only: use this ID with browser_sign_in in the browser, or secret_get or secret_request for plain requests. It ends with this task.",
          }),
        );
      }
      default: {
        const _: never = step;
        throw new Error("Unknown approval step");
      }
    }
  },
};

type RequestArguments = Omit<SecretCall, "intent" | "method"> & { readonly method?: string };

/**
 * The calls that don't count against a login card with read paths (MIPI-119): reads with its own secret, on its site,
 * inside its paths. What they return is what the owner approved reading; anything else read since makes the next read
 * ask. A card without paths leaves nothing out.
 */
function grantReads(
  secretId: string,
  grant: CardGrant,
): ((call: { readonly name: string; readonly arguments: unknown }) => boolean) | undefined {
  const { readPaths } = grant;
  if (readPaths === undefined) return undefined;
  return ({ name, arguments: args }) => {
    if (name !== secretGetTool.name || typeof args !== "object" || args === null) return false;
    const { secretId: id, url, method } = args as Record<string, unknown>;
    if (id !== secretId || typeof url !== "string") return false;
    if (method !== undefined && method !== "GET" && method !== "HEAD") return false;
    const parsed = URL.parse(url);
    return (
      parsed !== null &&
      normalHost(parsed.hostname) === grant.host &&
      inReadPaths(parsed.pathname, readPaths)
    );
  };
}

async function useSecret(call: SecretCall, tool: string, api: ToolExecutionApi, context: Context) {
  const vault = vaultOf(api.registry);
  const audit = { conversationId: api.conversationId, tool };
  let approved = false;
  if (api.wake !== undefined) {
    const step = await awaitApproval(api, context);
    switch (step.kind) {
      case "approved":
        approved = true;
        break;
      case "refused":
        await vault.recordDenied(
          call,
          audit,
          step.reason === "denied" ? "Denied by the owner." : EXPIRED_TEXT,
        );
        return step.result;
      case "park":
        return step.park;
      default: {
        const _: never = step;
        throw new Error("Unknown approval step");
      }
    }
  }
  // A login card on this secret (MIPI-117): read with the turn, in the same commit.
  const grant = vault.cardGrant(call.secretId, api.conversationId);
  const caller = await api.commit(
    async (tx) => ({
      ...audit,
      botId: await resolveBotId(tx, api.conversationId),
      facts: await askFacts(tx, api.registry, api.conversationId, api.callId),
      ownHosts: [...((await tx.doc(AgentSettings)).ownHosts ?? [])],
      ...(grant === undefined
        ? {}
        : {
            card: await cardFacts(
              tx,
              api.registry,
              api.conversationId,
              grant,
              api.callId,
              grantReads(call.secretId, grant),
            ),
          }),
    }),
    context,
  );
  const result = await vault.fetchWithSecret(call, caller, { approved });
  switch (result.kind) {
    case "refused":
      return toolText(`Vault request refused: ${result.reason}`, true);
    case "failed":
      return toolText(`Vault request failed: ${result.reason}`, true);
    case "ask": {
      const { reason } = result;
      await api.commit(async (tx) => {
        (await tx.doc(ApprovalSummaryDoc, api.taskId)).reasonCode = `vault-${reason}`;
      }, context);
      const step = await awaitApproval(api, context);
      if (step.kind === "park") return step.park;
      throw new Error("The owner's approval could not be requested.");
    }
    case "response": {
      // The egress lock (MIPI-119): this chat now holds private data from where the request went and where it ended,
      // recorded before the model sees the response. A refused, denied or failed call records nothing.
      const hosts = [call.url, result.url].flatMap((address) => {
        const host = URL.parse(address)?.hostname;
        return host === undefined || host === "" ? [] : [host];
      });
      await api.commit((tx) => mergeOrigins(tx, api.conversationId, hosts), context);
      return fencedResponse(result);
    }
    default: {
      const _: never = result;
      throw new Error("Unknown vault request result");
    }
  }
}

export const secretGetTool: ToolRegistration = {
  name: "secret_get",
  description:
    "Use a vault secret to send a GET or HEAD request to an allowed site. MiPi attaches the secret (for a site login, it signs in with the stored username and password through the site's login form and sends the session) and returns the response. The owner may need to approve. If the vault refuses, report its reason as given. " +
    ACCOUNT_CHOICE,
  parameters: obj({ ...requestParameters, method: opt(oneOf(["GET", "HEAD"])) }),
  replay: "safe",
  approval: { kind: "self", describe: describeRequest, hideArguments: true },
  execute: (args, api, context) => {
    const request = args as RequestArguments;
    return useSecret(
      { ...request, intent: "read", method: request.method ?? "GET" },
      "secret_get",
      api,
      context,
    );
  },
};

export const secretRequestTool: ToolRegistration = {
  name: "secret_request",
  description:
    "Use a vault secret to send a POST, PUT, PATCH or DELETE request to an allowed site. MiPi attaches the secret (for a site login, it signs in with the stored username and password and sends the session). The owner must approve each request. To reach a website as the owner, use a site login, never a cookie the owner copies. " +
    ACCOUNT_CHOICE,
  parameters: obj({
    ...requestParameters,
    method: oneOf(CHANGE_METHODS),
    body: opt(str({ maxLength: MAX_REQUEST_BODY })),
  }),
  replay: "unsafe",
  writesOutside: true,
  approval: { kind: "self", describe: describeRequest, hideArguments: true },
  execute: (args, api, context) =>
    useSecret(
      { ...(args as Omit<SecretCall, "intent">), intent: "change" },
      "secret_request",
      api,
      context,
    ),
};
