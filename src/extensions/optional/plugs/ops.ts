/**
 * What adding a plug, keeping its first tools and starting its sign-in do, whoever asks (MIPI-142): Settings → Plugs
 * over HTTP (`routes.ts`) and a bot from chat (`manage.ts`) run the same steps, so the two can't drift apart.
 *
 * Each step checks what it needs and returns a reason instead of throwing. None of them asks the owner: the routes are
 * the owner acting, and the chat tools have asked on their card before they get here.
 */
import type { Tx } from "../../../agent/pi/durable.ts";
import { AgentSettings } from "../../../agent/settings.ts";
import type { AgentVault } from "../../../agent/vault-connector.ts";
import { acceptedPermissions } from "./review.ts";
import {
  authorizeUrl,
  type Client,
  discover,
  manualClient,
  newPkce,
  OAUTH_STATE_TTL_MS,
  type Pending,
  type PendingWake,
  register,
} from "./oauth.ts";
import {
  type CachedTool,
  keptTool,
  MAX_PLUGS,
  MAX_TOOLS,
  newPlugId,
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

export type SignInStart =
  | { readonly kind: "started"; readonly authorizeUrl: string }
  | {
      readonly kind: "refused";
      readonly reason: string;
      /** The status Settings answers with: 400 for the request, 409 for the plug's state, 502 for the service. */
      readonly status: 400 | 409 | 502;
    };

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
  if (clientSecret !== undefined && plug.auth.manualClientId === undefined) {
    return {
      kind: "refused",
      reason: "A client secret goes with a client ID: add the client ID first",
      status: 400,
    };
  }
  const redirectUri = `${options.origin}${PLUG_OAUTH_CALLBACK}`;
  const found = await discover(plug.url, ownHosts, (input, init) => fetch(input, init));
  if (found.kind === "refused") {
    return {
      kind: "refused",
      reason: `Signing in to ${plug.name} failed: ${found.reason}`,
      status: 502,
    };
  }
  const { discovered } = found;
  let client: Client;
  if (plug.auth.manualClientId !== undefined) {
    client = manualClient(plug.auth.manualClientId, clientSecret, discovered.tokenAuthMethods);
  } else if (discovered.registrationEndpoint !== undefined) {
    const registered = await register(
      discovered.registrationEndpoint,
      redirectUri,
      ownHosts,
      (input, init) => fetch(input, init),
      discovered.tokenAuthMethods,
    );
    if (registered.kind === "refused") {
      return {
        kind: "refused",
        reason: `Signing in to ${plug.name} failed: ${registered.reason}`,
        status: 502,
      };
    }
    client = registered.client;
  } else {
    return {
      kind: "refused",
      reason: `${plug.name}'s service doesn't let MiPi register itself: register a client with the service, then add its client ID under Advanced`,
      status: 409,
    };
  }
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
