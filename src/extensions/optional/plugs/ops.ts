/**
 * What adding a plug, keeping its first tools and starting its sign-in do, whoever asks (MIPI-142): Settings → Plugs
 * over HTTP (`routes.ts`) and a bot from chat (`manage.ts`) run the same steps, so the two can't drift apart.
 *
 * Each step checks what it needs and returns a reason instead of throwing. None of them asks the owner: the routes are
 * the owner acting, and the chat tools have asked on their card before they get here.
 */
import type { Tx } from "../../../agent/pi/durable.ts";
import type { PlugTrust } from "../../../lib/plugs.ts";
import { AgentSettings } from "../../../agent/settings.ts";
import type { Vault } from "../../../agent/vault.ts";
import type { AgentVault } from "../../../agent/vault-connector.ts";
import { urlRefusal } from "../../../agent/vault-policy.ts";
import { MIPI_VERSION } from "../../../version.ts";
import { findAnswer, INITIALIZE_VERSION, publicPost, sessionKey } from "./mcp.ts";
import { acceptedPermissions, forgetReviews } from "./review.ts";
import {
  authorizeUrl,
  type Client,
  discover,
  type Discovered,
  documentClient,
  manualClient,
  newPkce,
  OAUTH_STATE_TTL_MS,
  type Pending,
  type PendingWake,
  register,
} from "./oauth.ts";
import { forgetSession, speaksNewest } from "./sdk/mcp-client.ts";
import {
  type CachedTool,
  keptTool,
  MAX_PLUGS,
  MAX_TOOLS,
  newPlugId,
  oauthSecretOf,
  plain,
  type PlugAuth,
  type PlugConfig,
  type PlugPermission,
  plugHost,
  PlugsDoc,
  PlugTools,
} from "./state.ts";

/** Where the owner's browser comes back to after signing in, below MiPi's own web address. */
export const PLUG_OAUTH_CALLBACK = "/api/plugs/oauth/callback";
/**
 * MiPi's OAuth client metadata document (MIPI-148): public, so an authorization server can fetch it. Its https address
 * is MiPi's client ID wherever a server takes one.
 */
export const PLUG_OAUTH_CLIENT_DOCUMENT = "/api/plugs/oauth-client.json";

/** The hostnames MiPi was reached on: a plug's address, and every address its service names, must be none of them. */
export const ownHostsIn = async (tx: Tx): Promise<string[]> => [
  ...((await tx.doc(AgentSettings)).ownHosts ?? []),
];

/** A plug as it is added, already checked (`checkName`, `checkUrl`, `checkAuth`, `checkBots`, `checkPermission`). */
export type NewPlug = {
  readonly name: string;
  readonly url: string;
  readonly auth: PlugAuth;
  readonly bots: readonly number[];
  readonly permission: PlugPermission;
  /** Only the owner's Settings sends one (MIPI-154); a bot's plug_add never does, so its plug starts outside. */
  readonly trust?: PlugTrust;
};

export type Added =
  | { readonly ok: true; readonly plug: PlugConfig }
  | { readonly ok: false; readonly reason: string };

/** Adds a plug in the caller's commit, with no tool settings of its own: every tool starts on the plug's default. */
export async function addPlugIn(tx: Tx, input: NewPlug, now: number): Promise<Added> {
  const doc = await tx.doc(PlugsDoc);
  if (doc.plugs.length >= MAX_PLUGS) return { ok: false, reason: `At most ${MAX_PLUGS} plugs` };
  const wanted = input.name.toLowerCase();
  if (doc.plugs.some(({ name }) => name.toLowerCase() === wanted)) {
    return { ok: false, reason: "Another plug has that name" };
  }
  const plug: PlugConfig = {
    id: newPlugId(),
    name: input.name,
    url: input.url,
    auth: plain(input.auth),
    bots: [...input.bots],
    permission: input.permission,
    toolPermissions: {},
    // Outside is the default and is left unsaved, as every plug from before MIPI-154 is.
    ...(input.trust === undefined || input.trust === "outside" ? {} : { trust: input.trust }),
    createdAt: now,
    updatedAt: now,
  };
  doc.plugs.push(plug);
  return { ok: true, plug: plain(plug) };
}

/** A server's tool list, cut to what MiPi keeps: usable names and schemas, no repeats, at most `MAX_TOOLS`. */
export function cutTools(listed: readonly unknown[]): {
  readonly kept: CachedTool[];
  readonly dropped: number;
} {
  const kept: CachedTool[] = [];
  let dropped = 0;
  for (const tool of listed) {
    const one = keptTool(tool);
    if (
      one === undefined ||
      kept.length >= MAX_TOOLS ||
      kept.some(({ name }) => name === one.name)
    ) {
      dropped += 1;
      continue;
    }
    kept.push(one);
  }
  return { kept, dropped };
}

export type FirstTools =
  | { readonly kind: "kept" }
  | { readonly kind: "missing" }
  /** The plug moved, or signed in or out, since `plug` was read: these tools came from a server it no longer is. */
  | { readonly kind: "moved" }
  /** It has tools already: a later list waits for the owner's review in Settings (MIPI-139, slice 3), never kept here. */
  | { readonly kind: "listed-before" };

/**
 * Keeps a plug's first tool list, in the caller's commit, while the plug is still `plug` (same address, same sign-in)
 * and has never listed its tools: the first list is kept as it comes, and every tool starts on the plug's default.
 */
export async function keepFirstTools(
  tx: Tx,
  plug: PlugConfig,
  kept: readonly CachedTool[],
  protocolVersion: string,
  now: number,
): Promise<FirstTools> {
  const plugs = await tx.doc(PlugsDoc);
  const index = plugs.plugs.findIndex(({ id }) => id === plug.id);
  const current = index < 0 ? undefined : plain(plugs.plugs[index]!);
  if (current === undefined) return { kind: "missing" };
  if (current.url !== plug.url || JSON.stringify(current.auth) !== JSON.stringify(plug.auth)) {
    return { kind: "moved" };
  }
  const doc = await tx.doc(PlugTools, plug.id, null);
  if (doc.fetchedAt !== undefined) return { kind: "listed-before" };
  doc.tools = plain(kept) as CachedTool[];
  doc.fetchedAt = now;
  doc.protocolVersion = protocolVersion;
  plugs.plugs[index] = {
    ...current,
    toolPermissions: acceptedPermissions(current, kept, [], false),
  };
  return { kind: "kept" };
}

/**
 * Notes in the caller's commit that a call to `plug` spoke `version`, so that the next new handshake opens with it
 * (MIPI-274): after a new sign-in, which forgets the version, or when the server moved on. Only when none is known or it is
 * newer: a server that failed to say what it speaks once must not count as an older one from then on. Not when the plug's
 * address or sign-in changed meanwhile.
 */
export async function noteVersion(tx: Tx, plug: PlugConfig, version: string): Promise<void> {
  const current = (await tx.doc(PlugsDoc)).plugs.find(({ id }) => id === plug.id);
  if (current === undefined || current.url !== plug.url) return;
  if (JSON.stringify(plain(current).auth) !== JSON.stringify(plug.auth)) return;
  const doc = await tx.doc(PlugTools, plug.id, null);
  if (newerVersion(version, doc.protocolVersion)) doc.protocolVersion = version;
}

/** Whether `version` says more than what is `known`. Versions are dates, so a newer one sorts last. */
export const newerVersion = (version: string, known: string | undefined): boolean =>
  version !== "" && (known === undefined || version > known);

export type SignInStart =
  | { readonly kind: "started"; readonly authorizeUrl: string }
  | {
      readonly kind: "refused";
      readonly reason: string;
      /** The status Settings answers with: 400 for the request, 409 for the plug's state, 502 for the service. */
      readonly status: 400 | 409 | 502;
      /**
       * The service has no one-click sign-in for MiPi: no dynamic client registration, or it refused MiPi's. Only a
       * client the owner registers by hand, or a Vault token, connects it; trying again changes nothing.
       */
      readonly noDcr?: true;
    };

/** What a sign-in needs before any plug is kept: the service's endpoints and the client MiPi signs in as. */
export type SignInClient = { readonly discovered: Discovered; readonly client: Client };

type Prepared =
  | { readonly kind: "ready"; readonly ready: SignInClient }
  | Extract<SignInStart, { kind: "refused" }>;

/** Where the owner's browser comes back to, below MiPi's own web address. */
export const redirectUriOf = (origin: string): string => `${origin}${PLUG_OAUTH_CALLBACK}`;

/**
 * MiPi's client metadata document's address, which is its client ID, or undefined when MiPi's own address isn't https
 * (local development): a server must fetch the document, so only an https one is offered.
 */
export function clientDocumentUrl(origin: string): string | undefined {
  const url = URL.parse(origin);
  return url === null || url.protocol !== "https:"
    ? undefined
    : `${url.origin}${PLUG_OAUTH_CLIENT_DOCUMENT}`;
}

/**
 * The plain words for a service with no one-click sign-in (MIPI-144), naming its host. Settings shows them as they are;
 * a chat tool adds what the bot does next.
 */
export const noDcrReason = (host: string): string =>
  `${host} doesn't support one-click OAuth sign-in from MiPi`;

/**
 * Finds a service's sign-in and the client MiPi signs in as, in the order MCP's authorization spec gives (MIPI-148):
 * the owner's own (`manualClientId`); MiPi's client metadata document, where the server takes one and MiPi's address is
 * https; or one MiPi registers now (RFC 7591). Keeps nothing, so a chat tool can run it before it adds a plug and add
 * nothing when it fails.
 */
export async function prepareSignIn(options: {
  /** The service's MCP address. */
  readonly url: string;
  readonly name: string;
  readonly origin: string;
  readonly ownHosts: readonly string[];
  readonly manualClientId?: string;
  readonly clientSecret?: string;
  /** The service's endpoints, when a probe already found them. */
  readonly discovered?: Discovered;
}): Promise<Prepared> {
  const { url, name, ownHosts, manualClientId, clientSecret } = options;
  if (clientSecret !== undefined && manualClientId === undefined) {
    return {
      kind: "refused",
      reason: "A client secret goes with a client ID: add the client ID first",
      status: 400,
    };
  }
  let discovered = options.discovered;
  if (discovered === undefined) {
    const found = await discover(url, ownHosts, (input, init) => fetch(input, init));
    if (found.kind === "refused") {
      return {
        kind: "refused",
        reason: `Signing in to ${name} failed: ${found.reason}`,
        status: 502,
      };
    }
    discovered = found.discovered;
  }
  const host = plugHost({ url });
  if (manualClientId !== undefined) {
    return {
      kind: "ready",
      ready: {
        discovered,
        client: manualClient(manualClientId, clientSecret, discovered.tokenAuthMethods),
      },
    };
  }
  const document = clientDocumentUrl(options.origin);
  if (discovered.clientIdMetadataDocumentSupported === true && document !== undefined) {
    // No registration round trip: the server fetches the document itself when the owner signs in.
    return { kind: "ready", ready: { discovered, client: documentClient(document) } };
  }
  if (discovered.registrationEndpoint === undefined) {
    return { kind: "refused", reason: noDcrReason(host), status: 409, noDcr: true };
  }
  const registered = await register(
    discovered.registrationEndpoint,
    redirectUriOf(options.origin),
    ownHosts,
    (input, init) => fetch(input, init),
    discovered.tokenAuthMethods,
    discovered.scope,
  );
  if (registered.kind === "refused") {
    // A registration that failed on the way (no answer, a 5xx) says nothing about the service: try again later.
    // Only a service that answered no, or with nothing usable, has no one-click sign-in.
    return registered.temporary === true
      ? {
          kind: "refused",
          reason: `Signing in to ${name} failed for now: ${registered.reason}. Try again later`,
          status: 502,
        }
      : {
          kind: "refused",
          reason: `${noDcrReason(host)}: ${registered.reason}`,
          status: 502,
          noDcr: true,
        };
  }
  return { kind: "ready", ready: { discovered, client: registered.client } };
}

/**
 * Starts a prepared sign-in for a kept OAuth plug: keeps what the return needs in the Vault for ten minutes, bound to
 * a fresh `state`, and answers with the address the owner's browser goes to.
 */
export async function beginSignIn(options: {
  readonly plug: PlugConfig;
  readonly origin: string;
  readonly vault: AgentVault;
  readonly ready: SignInClient;
  readonly wake?: PendingWake;
}): Promise<SignInStart> {
  const { plug, vault, wake } = options;
  const { discovered, client } = options.ready;
  const redirectUri = redirectUriOf(options.origin);
  const pkce = await newPkce();
  const pending: Pending = {
    plugId: plug.id,
    plugUrl: plug.url,
    redirectUri,
    verifier: pkce.verifier,
    resource: discovered.resource,
    authorizationEndpoint: discovered.authorizationEndpoint,
    tokenEndpoint: discovered.tokenEndpoint,
    ...(discovered.registrationEndpoint === undefined
      ? {}
      : { registrationEndpoint: discovered.registrationEndpoint }),
    clientId: client.clientId,
    ...(client.clientSecret === undefined ? {} : { clientSecret: client.clientSecret }),
    tokenAuth: client.tokenAuth,
    dcr: client.dcr,
    ...(discovered.issuer === undefined ? {} : { issuer: discovered.issuer }),
    ...(discovered.issuer !== undefined && discovered.issParameterSupported === true
      ? { requireIss: true as const }
      : {}),
    ...(wake === undefined ? {} : { wake }),
  };
  const kept = await vault.putOAuthPending(
    pkce.state,
    JSON.stringify(pending),
    OAUTH_STATE_TTL_MS,
    plugHost(plug),
  );
  if (!kept) {
    return { kind: "refused", reason: "The Vault is locked: it can't keep a sign-in", status: 409 };
  }
  return { kind: "started", authorizeUrl: authorizeUrl(discovered, client, redirectUri, pkce) };
}

/**
 * Starts signing in to an OAuth plug: finds its authorization server, registers MiPi with it (or takes the owner's own
 * client), and keeps what the return needs in the Vault for ten minutes, bound to a fresh `state`. Answers with the
 * address the owner's browser goes to. A client secret is taken only from the owner in Settings, never from chat.
 */
export async function startSignIn(options: {
  readonly plug: PlugConfig;
  /** MiPi's own web address: the return comes back below it. */
  readonly origin: string;
  readonly ownHosts: readonly string[];
  readonly vault: AgentVault;
  readonly clientSecret?: string;
  readonly wake?: PendingWake;
}): Promise<SignInStart> {
  const { plug, ownHosts, vault, clientSecret, wake } = options;
  if (plug.auth.kind !== "oauth") {
    return { kind: "refused", reason: `${plug.name} doesn't sign in with OAuth`, status: 409 };
  }
  const prepared = await prepareSignIn({
    url: plug.url,
    name: plug.name,
    origin: options.origin,
    ownHosts,
    ...(plug.auth.manualClientId === undefined ? {} : { manualClientId: plug.auth.manualClientId }),
    ...(clientSecret === undefined ? {} : { clientSecret }),
  });
  if (prepared.kind === "refused") {
    // Settings' own words: the owner is there, and Advanced is where a hand-registered client goes.
    return prepared.noDcr === true
      ? {
          ...prepared,
          reason: `${prepared.reason}. Register an OAuth app with the service and add its client ID under Advanced, or sign in with a Vault secret (an API key or personal access token) instead`,
        }
      : prepared;
  }
  return beginSignIn({
    plug,
    origin: options.origin,
    vault,
    ready: prepared.ready,
    ...(wake === undefined ? {} : { wake }),
  });
}

// ---- Finding out how a service signs in (MIPI-144) ----

/** What an unsigned `initialize` found out about a service. */
export type Probed =
  /** It answered as an MCP server without a sign-in. */
  | { readonly kind: "public" }
  /** It wants a sign-in and publishes OAuth 2.1 metadata for it. */
  | { readonly kind: "oauth"; readonly discovered: Discovered }
  /** It wants a sign-in, but not OAuth MiPi can use: an API key or token in a header. */
  | { readonly kind: "key"; readonly status: number }
  /** Not a service MiPi can add: why, in MiPi's own words. */
  | { readonly kind: "refused"; readonly reason: string };

/**
 * Sends one unsigned MCP `initialize` to a service and reads how it answered: a public server, one that signs in with
 * OAuth (its metadata found as `discover` finds it), one that takes a key, or one MiPi can't add. Never keeps anything,
 * and goes out only by `publicPost`'s rules: HTTPS, a public host, no redirect, one deadline, a capped answer.
 */
export async function probeAuth(url: string, ownHosts: readonly string[]): Promise<Probed> {
  const host = plugHost({ url });
  const id = 1;
  const reply = await publicPost(url, ownHosts)(
    JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "initialize",
      params: {
        protocolVersion: INITIALIZE_VERSION,
        capabilities: {},
        clientInfo: { name: "MiPi", version: MIPI_VERSION },
      },
    }),
    { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
  );
  switch (reply.kind) {
    case "response":
      break;
    case "refused":
    case "failed":
      return { kind: "refused", reason: `${host}: ${reply.reason}` };
    case "ask":
      return { kind: "refused", reason: `${host} couldn't be reached` };
    default: {
      const _: never = reply;
      return { kind: "refused", reason: "unknown answer" };
    }
  }
  if (reply.status === 401 || reply.status === 403) {
    const found = await discover(url, ownHosts, (input, init) => fetch(input, init));
    return found.kind === "found"
      ? { kind: "oauth", discovered: found.discovered }
      : { kind: "key", status: reply.status };
  }
  // A server of MCP 2026-07-28 alone has no `initialize`, and may turn it away in any of the ways below.
  const newer = () => speaksNewest(url, publicPost(url, ownHosts));
  if (reply.status === 404 || reply.status === 405) {
    if (await newer()) return { kind: "public" };
    return {
      kind: "refused",
      reason: `${host} answered ${reply.status} to MCP's POST: check the address, or it may use the older HTTP+SSE transport, which MiPi doesn't support`,
    };
  }
  if (reply.status !== 200) {
    if (reply.status < 500 && (await newer())) return { kind: "public" };
    return { kind: "refused", reason: `${host} answered ${reply.status}, not as an MCP server` };
  }
  const contentType = reply.headers.find(([name]) => name.toLowerCase() === "content-type")?.[1];
  const found = findAnswer(reply.body, contentType, id);
  switch (found.kind) {
    case "legacy":
      return {
        kind: "refused",
        reason: `${host} uses the older HTTP+SSE transport, which MiPi doesn't support`,
      };
    case "none":
      return {
        kind: "refused",
        reason: `${host} didn't answer as an MCP server${reply.cut ? " (its answer was too large)" : ""}`,
      };
    case "message":
      return found.message["result"] === undefined && !(await newer())
        ? { kind: "refused", reason: `${host} refused MCP's initialize` }
        : { kind: "public" };
    default: {
      const _: never = found;
      return { kind: "refused", reason: "unknown answer" };
    }
  }
}

/** A Vault header secret a plug could sign in with: its name and id, never its value. */
export type SecretMatch = { readonly id: string; readonly name: string; readonly header: string };

/**
 * The Vault header secrets that could sign in to a plug at `url` for every one of `bots`: unexpired, not a login or an
 * OAuth sign-in, allowed to `POST` there, and usable by each bot.
 */
export function secretsFor(
  vault: Vault,
  url: string,
  bots: readonly number[],
  ownHosts: readonly string[],
  now: number,
): readonly SecretMatch[] {
  if (vault.lock.state !== "open") return [];
  return vault
    .listBotSecrets()
    .filter(
      ({ policy }) =>
        policy.login === undefined &&
        policy.oauth === undefined &&
        policy.botAccess !== "none" &&
        bots.every((bot) => policy.bots.includes(bot)) &&
        (policy.expiresAt === undefined || policy.expiresAt > now) &&
        policy.methods.includes("POST") &&
        urlRefusal(url, policy, ownHosts).kind !== "refused",
    )
    .map(({ id, name, policy }) => ({ id, name, header: policy.inject.header }));
}

// ---- Removing and changing a plug, whoever asks ----

/** Removes a plug and its kept tools in the caller's commit. Undefined when there is no such plug. */
export async function removePlugIn(tx: Tx, id: string): Promise<PlugConfig | undefined> {
  const doc = await tx.doc(PlugsDoc);
  const found = doc.plugs.find((one) => one.id === id);
  if (found === undefined) return undefined;
  const plug = plain(found);
  doc.plugs = doc.plugs.filter((one) => one.id !== id);
  const tools = await tx.doc(PlugTools, id, null);
  tools.tools = [];
  delete tools.fetchedAt;
  delete tools.protocolVersion;
  return plug;
}

/**
 * What follows a removal once its commit settled: the plug's session and reviews go, and its OAuth sign-in, which was
 * the plug's alone. A header secret it used is the owner's own, and stays.
 */
export function afterRemove(plug: PlugConfig, vault: AgentVault | undefined): void {
  forgetSession(sessionKey(plug));
  forgetReviews(plug.id);
  const signedIn = oauthSecretOf(plug);
  if (signedIn !== undefined) vault?.removeOAuthCredential(signedIn);
}

/** A plug's fields as a change sets them, each already checked. */
export type PlugPatch = { -readonly [K in keyof PlugConfig]?: PlugConfig[K] };

export type Updated =
  | { readonly kind: "missing" }
  | { readonly kind: "taken" }
  | {
      readonly kind: "saved";
      readonly plug: PlugConfig;
      readonly before: PlugConfig;
      /** An OAuth sign-in the change ended (another address, or no longer OAuth). */
      readonly dropped?: string;
      /** A kept sign-in whose bots changed. */
      readonly keptSignIn?: { readonly secretId: string; readonly bots: readonly number[] };
      /** A kept sign-in whose plug was renamed. */
      readonly renamed?: { readonly secretId: string; readonly name: string };
    };

/**
 * Changes a plug in the caller's commit. An OAuth sign-in stays only while the plug keeps its address and OAuth; a new
 * address clears its tools and tool settings. Names stay unique, any case.
 */
export async function updatePlugIn(
  tx: Tx,
  id: string,
  patch: PlugPatch,
  now: number,
): Promise<Updated> {
  const doc = await tx.doc(PlugsDoc);
  const index = doc.plugs.findIndex((plug) => plug.id === id);
  if (index < 0) return { kind: "missing" };
  const current = plain(doc.plugs[index]!);
  if (
    patch.name !== undefined &&
    doc.plugs.some(
      (plug) => plug.id !== id && plug.name.toLowerCase() === patch.name!.toLowerCase(),
    )
  ) {
    return { kind: "taken" };
  }
  const moved = patch.url !== undefined && patch.url !== current.url;
  // An OAuth sign-in belongs to the plug's address and to OAuth: it stays only while both do. A client never names
  // one (`checkAuth`), so the stored link is carried over here.
  const signedIn = oauthSecretOf(current);
  let auth = patch.auth ?? current.auth;
  let dropped: string | undefined;
  if (signedIn !== undefined) {
    if (auth.kind === "oauth" && !moved) {
      auth = { ...auth, secretId: signedIn };
    } else {
      dropped = signedIn;
    }
  }
  // Another host is another service (MIPI-154): trusting the old one says nothing about it, unless the owner sets its
  // trust in the same change.
  const hostMoved = moved && plugHost({ url: patch.url! }) !== plugHost(current);
  const trust = patch.trust ?? (hostMoved ? "outside" : current.trust);
  const merged: { -readonly [K in keyof PlugConfig]: PlugConfig[K] } = {
    ...current,
    ...patch,
    auth,
    // Another server: a setting for one of the old server's tools says nothing about a tool of the same name there,
    // even one sent in the same change (it names tools the new server hasn't listed yet).
    ...(moved ? { toolPermissions: {} } : {}),
    updatedAt: now,
  };
  // Outside is the default and is left unsaved.
  delete merged.trust;
  const next: PlugConfig =
    trust === undefined || trust === "outside" ? merged : { ...merged, trust };
  const kept = oauthSecretOf(next);
  doc.plugs[index] = next;
  // Another server or sign-in: the old session means nothing to it.
  if (next.url !== current.url || JSON.stringify(next.auth) !== JSON.stringify(current.auth)) {
    forgetSession(sessionKey(current));
    forgetReviews(id);
    const tools = await tx.doc(PlugTools, id, null);
    delete tools.protocolVersion;
    // Another server: its tools are not this one's.
    if (next.url !== current.url) {
      tools.tools = [];
      delete tools.fetchedAt;
    }
  }
  return {
    kind: "saved",
    plug: plain(next),
    before: current,
    ...(dropped === undefined ? {} : { dropped }),
    ...(kept !== undefined && patch.bots !== undefined
      ? { keptSignIn: { secretId: kept, bots: [...next.bots] } }
      : {}),
    // The Vault names a sign-in after its plug: a renamed plug renames it.
    ...(kept !== undefined && next.name !== current.name
      ? { renamed: { secretId: kept, name: next.name } }
      : {}),
  };
}

/** What follows a change once its commit settled: the Vault follows the plug's sign-in, bots and name. */
export function afterUpdate(
  updated: Extract<Updated, { kind: "saved" }>,
  vault: AgentVault | undefined,
): void {
  if (updated.dropped !== undefined) vault?.removeOAuthCredential(updated.dropped);
  if (updated.keptSignIn !== undefined) {
    vault?.syncOAuthBots(updated.keptSignIn.secretId, updated.keptSignIn.bots);
  }
  if (updated.renamed !== undefined) {
    vault?.renameOAuthCredential(updated.renamed.secretId, updated.renamed.name);
  }
}
