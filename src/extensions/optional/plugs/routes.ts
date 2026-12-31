/**
 * Settings → Plugs over HTTP (MIPI-139), mounted through core's extension routes (MIPI-140) under `/api/plugs`. The
 * owner adds, edits and removes plugs, sets who may use them, and refreshes each one's tools. Nothing here returns a
 * secret: a signed-in plug names its Vault secret by id, and a refresh reaches the server through `fetchAsOwner`.
 *
 * Core already checked the sign-in, the same-origin rule and the body size; this file checks the request's shape.
 */
import { BACKGROUND_CONTEXT } from "../../../agent/pi/context.ts";
import type {
  ExtensionRouteContext,
  ExtensionRouteRegistration,
  ExtensionRouteRequest,
} from "../../../agent/routes.ts";
import { oauthTokenRequest } from "../../../agent/oauth-token.ts";
import { FETCH_TIMEOUT_MS } from "../../../agent/outbound.ts";
import { AgentSettings } from "../../../agent/settings.ts";
import {
  countTools,
  directoryEntryFor,
  PLUG_TRUSTS,
  type PlugOAuthError,
  type PlugOAuthStart,
  type PlugOAuthStatus,
  type PlugRefresh,
  type PlugRefreshAccepted,
  type PlugsList,
  type PlugTrust,
  type PlugView,
} from "../../../lib/plugs.ts";
import { plugOriginSource } from "./rules.ts";
import { PLUG_DIRECTORY } from "./directory.ts";
import {
  addPlugIn,
  afterRemove,
  afterUpdate,
  clientDocumentUrl,
  cutTools,
  ownHostsIn,
  PLUG_OAUTH_CALLBACK,
  PLUG_OAUTH_CLIENT_DOCUMENT,
  type PlugPatch,
  redirectUriOf,
  removePlugIn,
  startSignIn,
  updatePlugIn,
} from "./ops.ts";
import { DATA_NOTE, fenceToolList } from "./tools.ts";
import { attemptOf, PLUG_ORIGIN_PREFIX, type WakeMessage, wakeChat } from "./wake.ts";
import { type McpPost, publicPost, sessionKey } from "./mcp.ts";
import { forgetSession, listTools } from "./sdk/mcp-client.ts";
import {
  acceptedPermissions,
  diffTools,
  forgetReviews,
  hasChanges,
  putReview,
  REVIEW_TOKEN,
  REVIEW_TTL_MS,
  takeReview,
} from "./review.ts";
import { clientMetadataDocument, readPending } from "./oauth.ts";
import {
  type CachedTool,
  checkAuth,
  checkBots,
  checkName,
  checkPermission,
  checkToolPermissions,
  checkUrl,
  plain,
  type PlugConfig,
  PLUG_ID,
  plugHost,
  plugSecretId,
  PlugsDoc,
  PlugTools,
  staticHeadersOf,
} from "./state.ts";

export const PLUGS_PREFIX = "/api/plugs";
const ITEM = /^\/(plg_[0-9a-f]{16})$/;
const REFRESH = /^\/(plg_[0-9a-f]{16})\/refresh$/;
const TOOLS = /^\/(plg_[0-9a-f]{16})\/tools$/;
const REFRESH_ACCEPT = /^\/(plg_[0-9a-f]{16})\/refresh\/accept$/;
const REFRESH_DISCARD = /^\/(plg_[0-9a-f]{16})\/refresh\/discard$/;

const json = (body: unknown, status = 200): Response => Response.json(body, { status });
const error = (message: string, status: number): Response => json({ error: message }, status);
const notAllowed = (allow: string): Response =>
  new Response(JSON.stringify({ error: "Method not allowed" }), {
    status: 405,
    headers: { Allow: allow, "Content-Type": "application/json" },
  });

function bodyOf(request: ExtensionRouteRequest): Record<string, unknown> | undefined {
  if (request.body === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(request.body));
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

const ownHostsOf = async (context: ExtensionRouteContext): Promise<readonly string[]> =>
  context.harness.commit(
    async (tx) => [...((await tx.doc(AgentSettings)).ownHosts ?? [])],
    BACKGROUND_CONTEXT,
  );

/** An OAuth plug's sign-in as Settings shows it, from the Vault's metadata: never a token. */
function oauthStatus(
  context: ExtensionRouteContext,
  plug: PlugConfig,
): PlugOAuthStatus | undefined {
  if (plug.auth.kind !== "oauth") return undefined;
  const info =
    plug.auth.secretId === undefined
      ? undefined
      : context.vault?.oauthCredentialInfo(plug.auth.secretId);
  if (info === undefined) return { status: "needs-sign-in" };
  return {
    status: info.status,
    dcr: info.dcr,
    ...(info.scopes === undefined ? {} : { scopes: info.scopes }),
  };
}

/** The tools the directory names as writing somewhere public for a plug at this address (MIPI-154): none if unlisted. */
const publicWriteToolsOf = (plug: Pick<PlugConfig, "url">): readonly string[] =>
  directoryEntryFor(PLUG_DIRECTORY, plug.url)?.publicWriteTools ?? [];

async function list(context: ExtensionRouteContext): Promise<Response> {
  const state = await context.harness.commit(async (tx) => {
    const doc = await tx.doc(PlugsDoc);
    const plugs: PlugView[] = [];
    for (const plug of doc.plugs) {
      const tools = await tx.doc(PlugTools, plug.id, null);
      plugs.push({
        ...plug,
        host: plugHost(plug),
        toolCount: tools.tools.length,
        // Counted here, from the tools kept and the settings as they stand (MIPI-154): the row never guesses.
        toolCounts: countTools(plug, tools.tools),
        ...(tools.fetchedAt === undefined ? {} : { fetchedAt: tools.fetchedAt }),
        ...(tools.protocolVersion === undefined ? {} : { protocolVersion: tools.protocolVersion }),
      });
    }
    return plain({ plugs });
  }, BACKGROUND_CONTEXT);
  const plugs: PlugView[] = state.plugs.map((plug) => {
    const oauth = oauthStatus(context, plug);
    return oauth === undefined ? plug : { ...plug, oauth };
  });
  // The header secrets a plug can sign in with, for the picker: names and hosts, never a value. The directory is the
  // extension's own static list, for quick add (MIPI-144).
  return json({
    plugs,
    secrets: context.vault?.headerSecrets() ?? [],
    directory: PLUG_DIRECTORY,
  } satisfies PlugsList);
}

/**
 * Why a plug's sign-in can't be kept: the Vault secret it names must be a header secret that exists now, and no
 * static header may be the one the secret goes in (the Vault would refuse every call).
 */
function authProblem(context: ExtensionRouteContext, auth: PlugConfig["auth"]): string | undefined {
  if (auth.kind !== "secret") return undefined;
  const secret = (context.vault?.headerSecrets() ?? []).find(({ id }) => id === auth.secretId);
  if (secret === undefined) return "That Vault secret isn't a header secret in the Vault";
  const clash = Object.keys(auth.staticHeaders ?? {}).find(
    (name) => name.toLowerCase() === secret.header.toLowerCase(),
  );
  return clash === undefined
    ? undefined
    : `The ${clash} header carries the Vault secret: remove it from the other headers`;
}

const CREATE_FIELDS = new Set(["name", "url", "auth", "bots", "permission", "trust"]);

/**
 * A plug's trust as the owner sends it (MIPI-154). Only these routes take it: the owner's own Settings, never a bot's
 * tool.
 */
function checkTrust(
  value: unknown,
): { ok: true; value: PlugTrust } | { ok: false; reason: string } {
  return typeof value === "string" && (PLUG_TRUSTS as readonly string[]).includes(value)
    ? { ok: true, value: value as PlugTrust }
    : { ok: false, reason: "trust is outside, mine or public" };
}

async function create(
  request: ExtensionRouteRequest,
  context: ExtensionRouteContext,
): Promise<Response> {
  const input = bodyOf(request);
  if (input === undefined) return error("Send the plug as JSON", 400);
  const unknownField = Object.keys(input).find((key) => !CREATE_FIELDS.has(key));
  if (unknownField !== undefined) return error(`"${unknownField}" isn't a plug field`, 400);
  const name = checkName(input["name"]);
  if (!name.ok) return error(name.reason, 400);
  const url = checkUrl(input["url"], await ownHostsOf(context));
  if (!url.ok) return error(url.reason, 400);
  const auth = checkAuth(input["auth"] ?? { kind: "none" });
  if (!auth.ok) return error(auth.reason, 400);
  const authRefused = authProblem(context, auth.value);
  if (authRefused !== undefined) return error(authRefused, 400);
  const bots = checkBots(input["bots"]);
  if (!bots.ok) return error(bots.reason, 400);
  const permission = checkPermission(input["permission"]);
  if (!permission.ok) return error(permission.reason, 400);
  const trust = input["trust"] === undefined ? undefined : checkTrust(input["trust"]);
  if (trust !== undefined && !trust.ok) return error(trust.reason, 400);
  const created = await context.harness.commit(
    (tx) =>
      addPlugIn(
        tx,
        {
          name: name.value,
          url: url.value,
          auth: auth.value,
          bots: bots.value,
          permission: permission.value,
          ...(trust === undefined ? {} : { trust: trust.value }),
        },
        Date.now(),
      ),
    BACKGROUND_CONTEXT,
  );
  return created.ok ? json(created.plug, 201) : error(created.reason, 409);
}

async function update(
  id: string,
  request: ExtensionRouteRequest,
  context: ExtensionRouteContext,
): Promise<Response> {
  const input = bodyOf(request);
  if (input === undefined || Object.keys(input).length === 0)
    return error("Send the changes as JSON", 400);
  const known = new Set(["name", "url", "auth", "bots", "permission", "toolPermissions", "trust"]);
  const unknownField = Object.keys(input).find((key) => !known.has(key));
  if (unknownField !== undefined) return error(`"${unknownField}" can't be changed`, 400);
  const patch: PlugPatch = {};
  if ("name" in input) {
    const checked = checkName(input["name"]);
    if (!checked.ok) return error(checked.reason, 400);
    patch.name = checked.value;
  }
  if ("url" in input) {
    const checked = checkUrl(input["url"], await ownHostsOf(context));
    if (!checked.ok) return error(checked.reason, 400);
    patch.url = checked.value;
  }
  if ("auth" in input) {
    const checked = checkAuth(input["auth"]);
    if (!checked.ok) return error(checked.reason, 400);
    const refused = authProblem(context, checked.value);
    if (refused !== undefined) return error(refused, 400);
    patch.auth = checked.value;
  }
  if ("bots" in input) {
    const checked = checkBots(input["bots"]);
    if (!checked.ok) return error(checked.reason, 400);
    patch.bots = checked.value;
  }
  if ("permission" in input) {
    const checked = checkPermission(input["permission"]);
    if (!checked.ok) return error(checked.reason, 400);
    patch.permission = checked.value;
  }
  if ("toolPermissions" in input) {
    const checked = checkToolPermissions(input["toolPermissions"]);
    if (!checked.ok) return error(checked.reason, 400);
    patch.toolPermissions = checked.value;
  }
  if ("trust" in input) {
    const checked = checkTrust(input["trust"]);
    if (!checked.ok) return error(checked.reason, 400);
    patch.trust = checked.value;
  }
  const result = await context.harness.commit(
    (tx) => updatePlugIn(tx, id, patch, Date.now()),
    BACKGROUND_CONTEXT,
  );
  switch (result.kind) {
    case "missing":
      return error("No such plug", 404);
    case "taken":
      return error("Another plug has that name", 409);
    case "saved":
      // The Vault follows the plug: an ended sign-in goes, and a kept one serves the plug's bots and no others.
      afterUpdate(result, context.vault);
      return json(result.plug);
    default: {
      const _: never = result;
      return error("Unknown result", 500);
    }
  }
}

async function remove(id: string, context: ExtensionRouteContext): Promise<Response> {
  const removed = await context.harness.commit((tx) => removePlugIn(tx, id), BACKGROUND_CONTEXT);
  if (removed === undefined) return error("No such plug", 404);
  afterRemove(removed, context.vault);
  return new Response(null, { status: 204 });
}

async function tools(id: string, context: ExtensionRouteContext): Promise<Response> {
  const found = await context.harness.commit(async (tx) => {
    const doc = await tx.doc(PlugsDoc);
    if (!doc.plugs.some((plug) => plug.id === id)) return undefined;
    return plain((await tx.doc(PlugTools, id, null)).tools);
  }, BACKGROUND_CONTEXT);
  if (found === undefined) return error("No such plug", 404);
  return json({ tools: found.map(({ name, description }) => ({ name, description })) });
}

/**
 * Lists a plug's tools now, as the owner. The first list is kept as it comes. A later one that changes nothing only
 * notes when MiPi looked; one that adds, removes or changes a tool keeps nothing until the owner accepts its review
 * (`review.ts`), since an allowed tool would otherwise run, changed, without a card.
 */
async function refresh(id: string, context: ExtensionRouteContext): Promise<Response> {
  const { plug, ownHosts } = await context.harness.commit(async (tx) => {
    const doc = await tx.doc(PlugsDoc);
    const found = doc.plugs.find((one) => one.id === id);
    return {
      plug: found === undefined ? undefined : plain(found),
      ownHosts: [...((await tx.doc(AgentSettings)).ownHosts ?? [])],
    };
  }, BACKGROUND_CONTEXT);
  if (plug === undefined) return error("No such plug", 404);

  let post: McpPost;
  switch (plug.auth.kind) {
    case "none":
      post = publicPost(plug.url, ownHosts);
      break;
    case "secret":
    case "oauth": {
      const vault = context.vault;
      if (vault === undefined) return error("This agent has no Vault", 503);
      const secretId = plugSecretId(plug);
      if (secretId === undefined) return error(`Sign in to ${plug.name} first`, 409);
      const oauth = plug.auth.kind === "oauth";
      post = async (body, headers) => {
        const result = await vault.fetchAsOwner(
          { secretId, method: "POST", url: plug.url, headers, body, ...(oauth ? { oauth } : {}) },
          { action: "plug-refresh", ownHosts },
        );
        return result.kind === "response"
          ? {
              kind: "response",
              status: result.status,
              headers: result.headers,
              body: result.body,
              cut: result.cut,
            }
          : result;
      };
      break;
    }
    default: {
      const _: never = plug.auth;
      return error("Unknown sign-in", 500);
    }
  }
  // From the start, with no hint of what it spoke last: a kept handshake would hide that the server speaks a newer
  // protocol by now (MIPI-274).
  forgetSession(sessionKey(plug));
  const listed = await listTools(sessionKey(plug), plug.url, post, staticHeadersOf(plug));
  switch (listed.kind) {
    case "tools":
      break;
    case "ask":
      return error("The Vault asked for an approval Settings can't give", 502);
    case "refused":
    case "failed":
      return error(`Refreshing ${plug.name} failed: ${listed.reason}`, 502);
    case "error":
      return error(`${plug.name} answered with an error: ${listed.message}`, 502);
    default: {
      const _: never = listed;
      return error("Unknown result", 500);
    }
  }
  const { kept, dropped } = cutTools(listed.tools);
  const found = await context.harness.commit(async (tx) => {
    // The plug may have been removed or moved while its server answered: then these tools aren't its tools.
    const plugs = await tx.doc(PlugsDoc);
    const index = plugs.plugs.findIndex((one) => one.id === id);
    const current = index < 0 ? undefined : plain(plugs.plugs[index]!);
    if (current === undefined) return { kind: "missing" as const };
    if (current.url !== plug.url) return { kind: "moved" as const };
    // Signed in again meanwhile, or signed out: these tools came with a sign-in it no longer has.
    if (JSON.stringify(current.auth) !== JSON.stringify(plug.auth))
      return { kind: "moved" as const };
    const doc = await tx.doc(PlugTools, id, null);
    const before = plain(doc.tools);
    const diff = diffTools(current, before, kept, publicWriteToolsOf(current));
    // The first list is kept as it comes: there is nothing yet to compare, and every tool starts on the default.
    // A later one that changes nothing only notes when MiPi looked.
    const first = doc.fetchedAt === undefined;
    // What it speaks isn't up for review: the next handshake opens with it, whatever the owner says to the tools.
    doc.protocolVersion = listed.protocolVersion;
    if (first || !hasChanges(diff)) {
      if (first) doc.tools = kept;
      doc.fetchedAt = Date.now();
      if (first) {
        plugs.plugs[index] = {
          ...current,
          toolPermissions: acceptedPermissions(current, kept, [], false),
        };
      }
      return { kind: first ? ("saved" as const) : ("unchanged" as const), diff };
    }
    // Anything added, removed or changed waits for the owner: none of the tools is kept yet.
    return { kind: "review" as const, diff, base: JSON.stringify(before), current };
  }, BACKGROUND_CONTEXT);
  const common = {
    dropped,
    more: listed.more,
    protocolVersion: listed.protocolVersion,
    tools: kept.map(({ name, description }) => ({ name, description })),
  };
  switch (found.kind) {
    case "missing":
      return error("No such plug", 404);
    case "moved":
      return error(
        `${plug.name}'s address or sign-in changed while refreshing: refresh it again`,
        409,
      );
    case "saved":
    case "unchanged": {
      const answer: PlugRefresh = { kind: found.kind, ...found.diff, ...common };
      return json(answer);
    }
    case "review": {
      const expiresAt = Date.now() + REVIEW_TTL_MS;
      const previewToken = putReview({
        plugId: id,
        url: found.current.url,
        auth: JSON.stringify(found.current.auth),
        base: found.base,
        tools: kept,
        protocolVersion: listed.protocolVersion,
        dropped,
        more: listed.more,
        expiresAt,
      });
      const answer: PlugRefresh = {
        kind: "review",
        previewToken,
        expiresAt,
        ...found.diff,
        ...common,
      };
      return json(answer);
    }
    default: {
      const _: never = found;
      return error("Unknown result", 500);
    }
  }
}

/** The review a request names, checked as a client sent it: a token of the right form, and nothing else unknown. */
function reviewInput(
  request: ExtensionRouteRequest,
  fields: readonly string[],
): { readonly previewToken: string; readonly input: Record<string, unknown> } | string {
  const input = bodyOf(request);
  if (input === undefined) return "Send the review as JSON";
  const unknownField = Object.keys(input).find((key) => !fields.includes(key));
  if (unknownField !== undefined) return `"${unknownField}" isn't a review field`;
  const previewToken = input["previewToken"];
  if (typeof previewToken !== "string" || !REVIEW_TOKEN.test(previewToken)) {
    return "Name the review to answer";
  }
  return { previewToken, input };
}

/**
 * `POST /api/plugs/:id/refresh/accept`: keeps the tools a review showed. Only once, only within its ten minutes, only
 * for the plug it was made for, still at the same address with the same sign-in, and only while the tools kept are
 * still the ones it was compared with: otherwise nothing changes and the owner refreshes again. A removed tool's
 * setting goes; with `askChanged`, a changed tool that was allowed goes back to Ask first.
 */
async function acceptReview(
  id: string,
  request: ExtensionRouteRequest,
  context: ExtensionRouteContext,
): Promise<Response> {
  const checked = reviewInput(request, ["previewToken", "askChanged", "askPublicWrite"]);
  if (typeof checked === "string") return error(checked, 400);
  const askChanged = checked.input["askChanged"];
  if (askChanged !== undefined && typeof askChanged !== "boolean") {
    return error("askChanged is true or false", 400);
  }
  const askPublicWrite = checked.input["askPublicWrite"];
  if (askPublicWrite !== undefined && typeof askPublicWrite !== "boolean") {
    return error("askPublicWrite is true or false", 400);
  }
  const review = takeReview(checked.previewToken, Date.now());
  if (review === undefined) {
    return error("This review has expired or was already answered: refresh again", 410);
  }
  if (review.plugId !== id) return error("That review is for another plug", 409);
  const result = await context.harness.commit(async (tx) => {
    const plugs = await tx.doc(PlugsDoc);
    const index = plugs.plugs.findIndex((one) => one.id === id);
    const current = index < 0 ? undefined : plain(plugs.plugs[index]!);
    if (current === undefined) return { kind: "missing" as const };
    if (current.url !== review.url || JSON.stringify(current.auth) !== review.auth) {
      return { kind: "moved" as const };
    }
    const doc = await tx.doc(PlugTools, id, null);
    const before = plain(doc.tools);
    if (JSON.stringify(before) !== review.base) return { kind: "stale" as const };
    const diff = diffTools(current, before, review.tools, publicWriteToolsOf(current));
    doc.tools = plain(review.tools) as CachedTool[];
    doc.fetchedAt = Date.now();
    // Not its protocol version: the refresh saved that, and a call may have found a newer one since (MIPI-274).
    const protocolVersion = doc.protocolVersion ?? review.protocolVersion;
    const toolPermissions = acceptedPermissions(
      current,
      review.tools,
      diff.changed,
      askChanged === true,
      askPublicWrite === true ? diff.added : [],
    );
    plugs.plugs[index] = { ...current, toolPermissions, updatedAt: Date.now() };
    return {
      kind: "kept" as const,
      diff,
      toolPermissions: plain(toolPermissions),
      protocolVersion,
    };
  }, BACKGROUND_CONTEXT);
  switch (result.kind) {
    case "missing":
      return error("No such plug", 404);
    case "moved":
      return error("The plug's address or sign-in changed since this review: refresh again", 409);
    case "stale":
      return error("The plug's tools changed since this review: refresh again", 409);
    case "kept": {
      const answer: PlugRefreshAccepted = {
        kind: "saved",
        ...result.diff,
        toolPermissions: result.toolPermissions,
        dropped: review.dropped,
        more: review.more,
        protocolVersion: result.protocolVersion,
        tools: review.tools.map(({ name, description }) => ({ name, description })),
      };
      return json(answer);
    }
    default: {
      const _: never = result;
      return error("Unknown result", 500);
    }
  }
}

/** `POST /api/plugs/:id/refresh/discard`: forgets a review; the tools kept stay as they were. */
function discardReview(id: string, request: ExtensionRouteRequest): Response {
  const checked = reviewInput(request, ["previewToken"]);
  if (typeof checked === "string") return error(checked, 400);
  const review = takeReview(checked.previewToken, Date.now());
  // Taken either way: a token sent with the wrong plug is used up, never left to be tried again.
  if (review !== undefined && review.plugId !== id) {
    return error("That review is for another plug", 409);
  }
  return new Response(null, { status: 204 });
}

// ---- OAuth 2.1 (slice 2) ----

const CALLBACK_SUBPATH = "/oauth/callback";
const CLIENT_DOCUMENT_SUBPATH = PLUG_OAUTH_CLIENT_DOCUMENT.slice(PLUGS_PREFIX.length);
export { PLUG_OAUTH_CALLBACK };

/**
 * `POST /api/plugs/:id/oauth/start`: finds the plug's authorization server, registers MiPi with it (or takes the
 * owner's own client), and keeps what the return needs in the Vault for ten minutes, bound to a fresh `state`. Answers
 * with the address the owner's browser goes to. A client secret the owner types is taken here only, and kept only in
 * the Vault: never in the plug's settings.
 */
async function oauthStart(
  id: string,
  request: ExtensionRouteRequest,
  context: ExtensionRouteContext,
): Promise<Response> {
  const input = request.body === undefined || request.body.byteLength === 0 ? {} : bodyOf(request);
  if (input === undefined) return error("Send the sign-in as JSON", 400);
  const extra = Object.keys(input).find((key) => key !== "clientSecret");
  if (extra !== undefined) return error(`"${extra}" isn't a sign-in field`, 400);
  const secret = input["clientSecret"];
  if (
    secret !== undefined &&
    (typeof secret !== "string" ||
      secret.length === 0 ||
      secret.length > 8192 ||
      /[\r\n\0]/.test(secret))
  ) {
    return error("A client secret is one line of at most 8,192 characters", 400);
  }
  const vault = context.vault;
  if (vault === undefined) return error("This agent has no Vault", 503);
  const { plug, ownHosts } = await context.harness.commit(async (tx) => {
    const doc = await tx.doc(PlugsDoc);
    const found = doc.plugs.find((one) => one.id === id);
    return { plug: found === undefined ? undefined : plain(found), ownHosts: await ownHostsIn(tx) };
  }, BACKGROUND_CONTEXT);
  if (plug === undefined) return error("No such plug", 404);
  const started = await startSignIn({
    plug,
    origin: new URL(request.url).origin,
    ownHosts,
    vault,
    ...(secret === undefined ? {} : { clientSecret: secret as string }),
  });
  if (started.kind === "refused") return error(started.reason, started.status);
  const answer: PlugOAuthStart = { authorizeUrl: started.authorizeUrl };
  return json(answer);
}

/** Back to Settings → Plugs, on the plug, with how the sign-in went: MiPi's own words only. */
function backToSettings(plugId: string | undefined, outcome: "ok" | PlugOAuthError): Response {
  const query = new URLSearchParams({ settings: "plugs" });
  if (plugId !== undefined && PLUG_ID.test(plugId)) query.set("plug", plugId);
  if (outcome === "ok") query.set("oauth", "ok");
  else {
    query.set("oauth", "error");
    query.set("reason", outcome);
  }
  return new Response(null, {
    status: 302,
    headers: { Location: `/?${query.toString()}`, "Cache-Control": "no-store" },
  });
}

/**
 * `GET /api/plugs/oauth/callback`: the owner's browser back from signing in. The `state` is taken from the Vault once
 * (a replay, a stale one or a forged one finds nothing), the plug must still be the one it was for, and the code is
 * exchanged with the PKCE verifier and `resource`. The tokens go into the Vault, the plug names the new sign-in, the
 * one it replaces goes, and its tools are listed when the service answers. Then back to Settings.
 */
async function oauthCallback(
  request: ExtensionRouteRequest,
  context: ExtensionRouteContext,
): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const state = params.get("state");
  const vault = context.vault;
  if (state === null || vault === undefined) return backToSettings(undefined, "expired");
  const text = await vault.consumeOAuthPending(state);
  const pending = text === undefined ? undefined : readPending(text);
  if (pending === undefined) return backToSettings(undefined, "expired");
  /** Back to Settings, after telling the chat that started the sign-in (if a bot did) why it didn't finish. */
  const failed = async (outcome: Exclude<PlugOAuthError, "expired">): Promise<Response> => {
    if (pending.wake !== undefined) {
      await wakeChat(
        context,
        pending.wake,
        await failureMessage(context, pending.plugId, outcome, await attemptOf(state)),
      );
    }
    return backToSettings(pending.plugId, outcome);
  };
  // RFC 9207 (MIPI-148): the return must come from the server the sign-in started at, checked before anything else
  // it says is used. Required when the server said it sends `iss`; checked whenever one comes.
  const iss = params.get("iss");
  if (
    pending.issuer !== undefined &&
    ((pending.requireIss === true && iss === null) || (iss !== null && iss !== pending.issuer))
  ) {
    context.diag.emit({
      level: "warn",
      source: "plugs",
      kind: "plugs.oauth_issuer_mismatch",
      outcome: "refused",
      summary:
        iss === null
          ? "A plug's sign-in came back without the issuer its server said it sends"
          : "A plug's sign-in came back naming another issuer than its server",
      detail: { plugId: pending.plugId },
    });
    return failed("issuer");
  }
  const code = params.get("code");
  if (params.get("error") !== null || code === null || code === "" || code.length > 4096) {
    return failed("denied");
  }
  const { plug, ownHosts } = await context.harness.commit(async (tx) => {
    const doc = await tx.doc(PlugsDoc);
    const found = doc.plugs.find((one) => one.id === pending.plugId);
    return {
      plug: found === undefined ? undefined : plain(found),
      ownHosts: [...((await tx.doc(AgentSettings)).ownHosts ?? [])],
    };
  }, BACKGROUND_CONTEXT);
  if (plug === undefined || plug.url !== pending.plugUrl || plug.auth.kind !== "oauth") {
    return failed("moved");
  }
  const exchanged = await oauthTokenRequest(
    pending,
    new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: pending.redirectUri,
      code_verifier: pending.verifier,
      resource: pending.resource,
    }),
    pending.clientSecret,
    ownHosts,
    (outgoing) => fetch(outgoing),
    FETCH_TIMEOUT_MS,
    Date.now(),
  );
  if (exchanged.kind === "refused") {
    context.diag.emit({
      level: "warn",
      source: "plugs",
      kind: "plugs.oauth_exchange_failed",
      outcome: "refused",
      summary: `Signing in to a plug failed: ${exchanged.reason}`,
      detail: { plugId: plug.id },
    });
    return failed("exchange");
  }
  const saved = await vault.saveOAuthCredential({
    name: plug.name,
    oauth: {
      resource: pending.resource,
      authorizationEndpoint: pending.authorizationEndpoint,
      tokenEndpoint: pending.tokenEndpoint,
      ...(pending.registrationEndpoint === undefined
        ? {}
        : { registrationEndpoint: pending.registrationEndpoint }),
      clientId: pending.clientId,
      hasClientSecret: pending.clientSecret !== undefined,
      tokenAuth: pending.tokenAuth,
      ...(exchanged.scopes === undefined ? {} : { scopes: exchanged.scopes }),
      dcr: pending.dcr,
    },
    bots: plug.bots,
    tokens: {
      accessToken: exchanged.accessToken,
      ...(exchanged.refreshToken === undefined ? {} : { refreshToken: exchanged.refreshToken }),
      ...(exchanged.expiresAt === undefined ? {} : { expiresAt: exchanged.expiresAt }),
      ...(pending.clientSecret === undefined ? {} : { clientSecret: pending.clientSecret }),
    },
  });
  if (!saved.ok) return failed("vault");
  // The plug may have changed while the service answered: then this sign-in is for no plug, and goes.
  const linked = await context.harness.commit(async (tx) => {
    const doc = await tx.doc(PlugsDoc);
    const index = doc.plugs.findIndex((one) => one.id === plug.id);
    const current = index < 0 ? undefined : plain(doc.plugs[index]!);
    if (current === undefined || current.url !== pending.plugUrl || current.auth.kind !== "oauth") {
      return { kind: "moved" as const };
    }
    const replaced = current.auth.secretId;
    doc.plugs[index] = {
      ...current,
      auth: { ...current.auth, secretId: saved.id },
      updatedAt: Date.now(),
    };
    const tools = await tx.doc(PlugTools, plug.id, null);
    // Another sign-in may reach another server: ask what it speaks.
    delete tools.protocolVersion;
    const fetched = tools.fetchedAt !== undefined;
    return { kind: "linked" as const, replaced, bots: [...current.bots], fetched };
  }, BACKGROUND_CONTEXT);
  if (linked.kind === "moved") {
    vault.removeOAuthCredential(saved.id);
    return failed("moved");
  }
  if (linked.replaced !== undefined && linked.replaced !== saved.id) {
    vault.removeOAuthCredential(linked.replaced);
  }
  // Bots changed while the owner signed in: the sign-in follows the plug.
  vault.syncOAuthBots(saved.id, linked.bots);
  forgetSession(sessionKey(plug));
  // A review made under the old sign-in can't be accepted now (its sign-in changed): it goes.
  forgetReviews(plug.id);
  const requestId = `${PLUG_ORIGIN_PREFIX}:oauth:${plug.id}:${saved.id}`;
  const label = `The sign-in to ${plug.name}`;
  // A reconnect keeps the tools it had: the owner refreshes and reviews changes as always (slice 3).
  if (linked.fetched) {
    if (pending.wake !== undefined) {
      const words = `Signing in to the plug ${plug.name} again finished. It keeps the tools it had: if its service changed them, the owner reviews that with Refresh tools in Settings → Plugs.`;
      await wakeChat(context, pending.wake, {
        requestId,
        label,
        plain: words,
        text: `${words} Tell the owner it's connected again.`,
      });
    }
    return backToSettings(plug.id, "ok");
  }
  // A first connect lists them, best effort: the sign-in stands even if the service won't list its tools yet.
  let firstList: FirstList = { kind: "failed" };
  try {
    const listed = await refresh(plug.id, context);
    if (listed.ok) {
      firstList = firstListOf((await listed.json().catch(() => ({}))) as RefreshAnswer);
    } else {
      // The route's own words: MiPi's reason, never a token (the Vault scrubbed the answer).
      const said = (await listed.json().catch(() => ({}))) as { error?: unknown };
      context.diag.emit({
        level: "warn",
        source: "plugs",
        kind: "plugs.oauth_refresh_failed",
        outcome: "refused",
        summary: `Listing a plug's tools after signing in failed (${listed.status}): ${typeof said.error === "string" ? said.error.slice(0, 300) : "no reason"}`,
        detail: { plugId: plug.id, status: listed.status },
      });
    }
  } catch (thrown) {
    context.diag.emit({
      level: "warn",
      source: "plugs",
      kind: "plugs.oauth_refresh_failed",
      outcome: "fault",
      summary: "Listing a plug's tools after signing in failed",
      detail: { plugId: plug.id, error: thrown instanceof Error ? thrown.name : "error" },
    });
  }
  if (pending.wake !== undefined) {
    await wakeChat(context, pending.wake, firstConnectMessage(plug, firstList, requestId, label));
  }
  return backToSettings(plug.id, "ok");
}

/**
 * A first connect's tool list, as the refresh answered it. Only a list that was kept counts: one held for the owner's
 * review (another refresh kept tools meanwhile) isn't live, so the chat hears it as a reconnect would.
 */
type FirstList =
  | {
      readonly kind: "kept";
      readonly tools: readonly { readonly name: string; readonly description: string }[];
      readonly dropped: number;
      readonly more: boolean;
    }
  | { readonly kind: "review" }
  | { readonly kind: "failed" };

/** The refresh route's answer, read back by the callback: its own JSON, so only the fields it needs. */
type RefreshAnswer = {
  readonly kind?: PlugRefresh["kind"];
  readonly tools?: readonly { readonly name: string; readonly description: string }[];
  readonly dropped?: number;
  readonly more?: boolean;
};

function firstListOf(answer: RefreshAnswer): FirstList {
  switch (answer.kind) {
    case "saved":
    case "unchanged":
      return {
        kind: "kept",
        tools: (answer.tools ?? []).map(({ name, description }) => ({ name, description })),
        dropped: answer.dropped ?? 0,
        more: answer.more === true,
      };
    case "review":
      return { kind: "review" };
    case undefined:
      return { kind: "failed" };
    default: {
      const _: never = answer.kind;
      return { kind: "failed" };
    }
  }
}

/** What the chat hears after a first connect: the tools kept, fenced; a review waiting; or that listing failed. */
function firstConnectMessage(
  plug: PlugConfig,
  listed: FirstList,
  requestId: string,
  label: string,
): WakeMessage {
  const words = `Signing in to the plug ${plug.name} finished.`;
  switch (listed.kind) {
    case "kept": {
      const { tools, dropped, more } = listed;
      // Where the chat records this list as coming from (MIPI-154): nothing for a plug set to public results only.
      const source = plugOriginSource(plug);
      const notes = [
        ...(dropped > 0
          ? [
              `${dropped} tool${dropped === 1 ? " was" : "s were"} left out (no usable name or schema, or too many).`,
            ]
          : []),
        ...(more ? ["The service had more tools than MiPi reads."] : []),
      ];
      const noted = notes.length === 0 ? "" : ` ${notes.join(" ")}`;
      return {
        requestId,
        label,
        plain: `${words} It offers ${tools.length} tool${tools.length === 1 ? "" : "s"}, each set to Ask first: reading runs, changes wait for you.${noted}`,
        text: `${words} Its tools, each set to Ask first until the owner allows it in Settings → Plugs (reading runs without asking):\n${fenceToolList(plug, tools)}\n${DATA_NOTE}${noted} Tell the owner it's connected and what it offers.`,
        fromHost: plugHost(plug),
        ...(source === undefined ? {} : { fromSource: source }),
      };
    }
    case "review": {
      const said = `${words} Its tool list changed since it was last kept: the owner reviews it with Refresh tools in Settings → Plugs.`;
      return { requestId, label, plain: said, text: `${said} Tell the owner.` };
    }
    case "failed": {
      const said = `${words} Listing its tools failed: the owner can choose Get tools on it in Settings → Plugs.`;
      return { requestId, label, plain: said, text: `${said} Tell the owner.` };
    }
    default: {
      const _: never = listed;
      return { requestId, label, plain: words, text: words };
    }
  }
}

/** What the chat hears when a sign-in it started didn't finish: MiPi's own words, never the service's. */
async function failureMessage(
  context: ExtensionRouteContext,
  plugId: string,
  outcome: Exclude<PlugOAuthError, "expired">,
  attempt: string,
): Promise<WakeMessage> {
  const name = await context.harness.commit(
    async (tx) => (await tx.doc(PlugsDoc)).plugs.find(({ id }) => id === plugId)?.name,
    BACKGROUND_CONTEXT,
  );
  const plug = name === undefined ? "the plug" : `the plug ${name}`;
  let words: string;
  switch (outcome) {
    case "denied":
      words = `Signing in to ${plug} didn't finish: it was cancelled, or the service turned it down.`;
      break;
    case "exchange":
      words = `Signing in to ${plug} didn't finish: its service didn't accept the sign-in.`;
      break;
    case "vault":
      words = `Signing in to ${plug} didn't finish: the Vault couldn't keep it (it may be locked).`;
      break;
    case "moved":
      words = `Signing in to ${plug} didn't finish: the plug changed or was removed meanwhile.`;
      break;
    case "issuer":
      words = `Signing in to ${plug} didn't finish: the sign-in came back from a different server than the one it started at, so MiPi didn't use it.`;
      break;
    default: {
      const _: never = outcome;
      words = `Signing in to ${plug} didn't finish.`;
    }
  }
  return {
    requestId: `${PLUG_ORIGIN_PREFIX}:oauth:${plugId}:${attempt}`,
    label: name === undefined ? "The plug sign-in" : `The sign-in to ${name}`,
    plain: words,
    text: `${words} Tell the owner, and offer to try again with plug_connect.`,
  };
}

/** `POST /api/plugs/:id/oauth/disconnect`: the plug's sign-in leaves the Vault; the plug stays, signed out. */
async function oauthDisconnect(id: string, context: ExtensionRouteContext): Promise<Response> {
  const result = await context.harness.commit(async (tx) => {
    const doc = await tx.doc(PlugsDoc);
    const index = doc.plugs.findIndex((one) => one.id === id);
    if (index < 0) return { kind: "missing" as const };
    const current = plain(doc.plugs[index]!);
    if (current.auth.kind !== "oauth") return { kind: "not-oauth" as const, name: current.name };
    const { secretId: dropped, ...auth } = current.auth;
    const next: PlugConfig = { ...current, auth, updatedAt: Date.now() };
    doc.plugs[index] = next;
    delete (await tx.doc(PlugTools, id, null)).protocolVersion;
    return { kind: "signed-out" as const, dropped, plug: plain(next), before: current };
  }, BACKGROUND_CONTEXT);
  switch (result.kind) {
    case "missing":
      return error("No such plug", 404);
    case "not-oauth":
      return error(`${result.name} doesn't sign in with OAuth`, 409);
    case "signed-out":
      if (result.dropped !== undefined) context.vault?.removeOAuthCredential(result.dropped);
      forgetSession(sessionKey(result.before));
      forgetReviews(id);
      return json(result.plug);
    default: {
      const _: never = result;
      return error("Unknown result", 500);
    }
  }
}

/**
 * `GET /api/plugs/oauth-client.json`: MiPi's OAuth client metadata document (MIPI-148), public so an authorization
 * server can fetch it. Its address and MiPi's come from the request's own URL, never a header; only an https one is
 * served (`404` in local development, where no server could fetch it anyway).
 */
function clientDocument(request: ExtensionRouteRequest): Response {
  const origin = new URL(request.url).origin;
  const documentUrl = clientDocumentUrl(origin);
  if (documentUrl === undefined) return error("Not found", 404);
  return json(clientMetadataDocument(documentUrl, origin, redirectUriOf(origin)));
}

const OAUTH_START = /^\/(plg_[0-9a-f]{16})\/oauth\/start$/;
const OAUTH_DISCONNECT = /^\/(plg_[0-9a-f]{16})\/oauth\/disconnect$/;

export const plugsRoutes: ExtensionRouteRegistration = {
  prefix: PLUGS_PREFIX,
  // The OAuth return is the only path another site may send the owner to.
  callbackPath: PLUG_OAUTH_CALLBACK,
  // MiPi's client metadata document, the one path anyone may read: it holds nothing of the owner's.
  publicPaths: [{ path: PLUG_OAUTH_CLIENT_DOCUMENT, cacheControl: "public, max-age=3600" }],
  handler: async (request, context) => {
    const { method, subpath } = request;
    if (subpath === CLIENT_DOCUMENT_SUBPATH) {
      return method === "GET" || method === "HEAD" ? clientDocument(request) : notAllowed("GET");
    }
    // Core sends nothing else unsigned here; refused all the same, so no other path ever answers anyone.
    if (request.public) return error("Not found", 404);
    if (subpath === "" || subpath === "/") {
      if (method === "GET") return list(context);
      if (method === "POST") return create(request, context);
      return notAllowed("GET, POST");
    }
    if (subpath === CALLBACK_SUBPATH) {
      return method === "GET" ? oauthCallback(request, context) : notAllowed("GET");
    }
    const starting = OAUTH_START.exec(subpath)?.[1];
    if (starting !== undefined) {
      return method === "POST" ? oauthStart(starting, request, context) : notAllowed("POST");
    }
    const disconnecting = OAUTH_DISCONNECT.exec(subpath)?.[1];
    if (disconnecting !== undefined) {
      return method === "POST" ? oauthDisconnect(disconnecting, context) : notAllowed("POST");
    }
    const item = ITEM.exec(subpath)?.[1];
    if (item !== undefined && PLUG_ID.test(item)) {
      if (method === "PATCH") return update(item, request, context);
      if (method === "DELETE") return remove(item, context);
      return notAllowed("PATCH, DELETE");
    }
    const accepting = REFRESH_ACCEPT.exec(subpath)?.[1];
    if (accepting !== undefined) {
      return method === "POST" ? acceptReview(accepting, request, context) : notAllowed("POST");
    }
    const discarding = REFRESH_DISCARD.exec(subpath)?.[1];
    if (discarding !== undefined) {
      return method === "POST" ? discardReview(discarding, request) : notAllowed("POST");
    }
    const refreshed = REFRESH.exec(subpath)?.[1];
    if (refreshed !== undefined)
      return method === "POST" ? refresh(refreshed, context) : notAllowed("POST");
    const listed = TOOLS.exec(subpath)?.[1];
    if (listed !== undefined) return method === "GET" ? tools(listed, context) : notAllowed("GET");
    return error("Not found", 404);
  },
};
