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
import { AgentSettings } from "../../../agent/settings.ts";
import type { PlugView } from "../../../lib/plugs.ts";
import { forgetSession, listTools, type McpPost, publicPost, sessionKey } from "./mcp.ts";
import {
  type CachedTool,
  checkAuth,
  checkBots,
  checkName,
  checkPermission,
  checkToolPermissions,
  checkUrl,
  keptTool,
  MAX_PLUGS,
  MAX_TOOLS,
  newPlugId,
  plain,
  type PlugConfig,
  PLUG_ID,
  plugHost,
  PlugsDoc,
  PlugTools,
} from "./state.ts";

export const PLUGS_PREFIX = "/api/plugs";
const ITEM = /^\/(plg_[0-9a-f]{16})$/;
const REFRESH = /^\/(plg_[0-9a-f]{16})\/refresh$/;
const TOOLS = /^\/(plg_[0-9a-f]{16})\/tools$/;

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
        ...(tools.fetchedAt === undefined ? {} : { fetchedAt: tools.fetchedAt }),
        ...(tools.protocolVersion === undefined ? {} : { protocolVersion: tools.protocolVersion }),
      });
    }
    return plain({ plugs });
  }, BACKGROUND_CONTEXT);
  // The header secrets a plug can sign in with, for the picker: names and hosts, never a value.
  return json({ ...state, secrets: context.vault?.headerSecrets() ?? [] });
}

/** A Vault secret a plug names must be a header secret that exists now. */
const secretMissing = (context: ExtensionRouteContext, auth: PlugConfig["auth"]): boolean =>
  auth.kind === "secret" &&
  !(context.vault?.headerSecrets() ?? []).some(({ id }) => id === auth.secretId);

async function create(
  request: ExtensionRouteRequest,
  context: ExtensionRouteContext,
): Promise<Response> {
  const input = bodyOf(request);
  if (input === undefined) return error("Send the plug as JSON", 400);
  const name = checkName(input["name"]);
  if (!name.ok) return error(name.reason, 400);
  const url = checkUrl(input["url"], await ownHostsOf(context));
  if (!url.ok) return error(url.reason, 400);
  const auth = checkAuth(input["auth"] ?? { kind: "none" });
  if (!auth.ok) return error(auth.reason, 400);
  if (secretMissing(context, auth.value))
    return error("That Vault secret isn't a header secret in the Vault", 400);
  const bots = checkBots(input["bots"]);
  if (!bots.ok) return error(bots.reason, 400);
  const permission = checkPermission(input["permission"]);
  if (!permission.ok) return error(permission.reason, 400);
  const now = Date.now();
  const created = await context.harness.commit(async (tx) => {
    const doc = await tx.doc(PlugsDoc);
    if (doc.plugs.length >= MAX_PLUGS)
      return { ok: false as const, reason: `At most ${MAX_PLUGS} plugs` };
    if (doc.plugs.some((plug) => plug.name.toLowerCase() === name.value.toLowerCase())) {
      return { ok: false as const, reason: "Another plug has that name" };
    }
    const plug: PlugConfig = {
      id: newPlugId(),
      name: name.value,
      url: url.value,
      auth: auth.value,
      bots: [...bots.value],
      permission: permission.value,
      toolPermissions: {},
      createdAt: now,
      updatedAt: now,
    };
    doc.plugs.push(plug);
    return { ok: true as const, plug: plain(plug) };
  }, BACKGROUND_CONTEXT);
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
  const known = new Set(["name", "url", "auth", "bots", "permission", "toolPermissions"]);
  const unknownField = Object.keys(input).find((key) => !known.has(key));
  if (unknownField !== undefined) return error(`"${unknownField}" can't be changed`, 400);
  const patch: { -readonly [K in keyof PlugConfig]?: PlugConfig[K] } = {};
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
    if (secretMissing(context, checked.value)) {
      return error("That Vault secret isn't a header secret in the Vault", 400);
    }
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
  const result = await context.harness.commit(async (tx) => {
    const doc = await tx.doc(PlugsDoc);
    const index = doc.plugs.findIndex((plug) => plug.id === id);
    if (index < 0) return { kind: "missing" as const };
    const current = plain(doc.plugs[index]!);
    if (
      patch.name !== undefined &&
      doc.plugs.some(
        (plug) => plug.id !== id && plug.name.toLowerCase() === patch.name!.toLowerCase(),
      )
    ) {
      return { kind: "taken" as const };
    }
    const moved = patch.url !== undefined && patch.url !== current.url;
    const next: PlugConfig = {
      ...current,
      ...patch,
      // Another server: a setting for one of the old server's tools says nothing about a tool of the same name there.
      ...(moved && patch.toolPermissions === undefined ? { toolPermissions: {} } : {}),
      updatedAt: Date.now(),
    };
    doc.plugs[index] = next;
    // Another server or sign-in: the old session means nothing to it.
    if (next.url !== current.url || JSON.stringify(next.auth) !== JSON.stringify(current.auth)) {
      forgetSession(sessionKey(current));
    }
    // Another server: its tools are not this one's.
    if (next.url !== current.url) {
      const tools = await tx.doc(PlugTools, id, null);
      tools.tools = [];
      delete tools.fetchedAt;
      delete tools.protocolVersion;
    }
    return { kind: "saved" as const, plug: plain(next) };
  }, BACKGROUND_CONTEXT);
  switch (result.kind) {
    case "missing":
      return error("No such plug", 404);
    case "taken":
      return error("Another plug has that name", 409);
    case "saved":
      return json(result.plug);
    default: {
      const _: never = result;
      return error("Unknown result", 500);
    }
  }
}

async function remove(id: string, context: ExtensionRouteContext): Promise<Response> {
  const removed = await context.harness.commit(async (tx) => {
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
  }, BACKGROUND_CONTEXT);
  if (removed === undefined) return error("No such plug", 404);
  forgetSession(sessionKey(removed));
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

/** Lists a plug's tools now, as the owner, and keeps them (the owner reviews changes before keeping in slice 3). */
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
    case "secret": {
      const vault = context.vault;
      if (vault === undefined) return error("This agent has no Vault", 503);
      const secretId = plug.auth.secretId;
      post = async (body, headers) => {
        const result = await vault.fetchAsOwner(
          { secretId, method: "POST", url: plug.url, headers, body },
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
  const listed = await listTools(
    sessionKey(plug),
    post,
    plug.auth.kind === "secret" ? (plug.auth.staticHeaders ?? {}) : {},
  );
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
  const kept: CachedTool[] = [];
  let dropped = 0;
  for (const tool of listed.tools) {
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
  const diff = await context.harness.commit(async (tx) => {
    const doc = await tx.doc(PlugTools, id, null);
    const before = new Map(doc.tools.map((tool) => [tool.name, tool]));
    const after = new Map(kept.map((tool) => [tool.name, tool]));
    const changes = {
      added: kept.filter(({ name }) => !before.has(name)).map(({ name }) => name),
      removed: [...before.keys()].filter((name) => !after.has(name)),
      changed: kept
        .filter((tool) => {
          const old = before.get(tool.name);
          return (
            old !== undefined &&
            (old.description !== tool.description || old.inputSchema !== tool.inputSchema)
          );
        })
        .map(({ name }) => name),
    };
    doc.tools = kept;
    doc.fetchedAt = Date.now();
    doc.protocolVersion = listed.protocolVersion;
    // A tool that's gone loses its setting: should the service bring one back by that name, it starts on the default.
    const plugs = await tx.doc(PlugsDoc);
    const index = plugs.plugs.findIndex((one) => one.id === id);
    const current = index < 0 ? undefined : plain(plugs.plugs[index]!);
    if (
      current !== undefined &&
      changes.removed.some((name) => Object.hasOwn(current.toolPermissions, name))
    ) {
      plugs.plugs[index] = {
        ...current,
        toolPermissions: Object.fromEntries(
          Object.entries(current.toolPermissions).filter(([name]) => after.has(name)),
        ),
      };
    }
    return changes;
  }, BACKGROUND_CONTEXT);
  return json({
    ...diff,
    unchanged: kept.length - diff.added.length - diff.changed.length,
    dropped,
    tools: kept.map(({ name, description }) => ({ name, description })),
    protocolVersion: listed.protocolVersion,
  });
}

export const plugsRoutes: ExtensionRouteRegistration = {
  prefix: PLUGS_PREFIX,
  // The OAuth return (slice 2) is the only path another site may send the owner to.
  callbackPath: `${PLUGS_PREFIX}/oauth/callback`,
  handler: async (request, context) => {
    const { method, subpath } = request;
    if (subpath === "" || subpath === "/") {
      if (method === "GET") return list(context);
      if (method === "POST") return create(request, context);
      return notAllowed("GET, POST");
    }
    const item = ITEM.exec(subpath)?.[1];
    if (item !== undefined && PLUG_ID.test(item)) {
      if (method === "PATCH") return update(item, request, context);
      if (method === "DELETE") return remove(item, context);
      return notAllowed("PATCH, DELETE");
    }
    const refreshed = REFRESH.exec(subpath)?.[1];
    if (refreshed !== undefined)
      return method === "POST" ? refresh(refreshed, context) : notAllowed("POST");
    const listed = TOOLS.exec(subpath)?.[1];
    if (listed !== undefined) return method === "GET" ? tools(listed, context) : notAllowed("GET");
    return error("Not found", 404);
  },
};
