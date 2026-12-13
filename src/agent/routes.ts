/**
 * The extension routes connector (MIPI-140): how an extension mounts its own `/api/*` routes without core or the
 * Worker naming it. An extension declares `routes` (`MipiExtension.routes`); the composition checks every installed
 * extension's routes and mounts the active ones' here; the Worker forwards any `/api/*` path that isn't core's to the
 * Durable Object's one generic RPC (`handleExtensionRoute`), which dispatches through `ExtensionRoutes`.
 *
 * Security stays in core, whatever the extension does: the owner's sign-in (the Worker), the same-origin rule for
 * mutations and for reads, body and reply limits, and safe failures. Only a declared `callbackPath` may be reached
 * cross-site, and only by `GET`, for an OAuth-style redirect whose `state` the extension checks itself. Only a declared
 * `publicPaths` entry may be reached without the owner's sign-in (MIPI-148), and only by `GET` or `HEAD`: a document
 * another server fetches, such as an OAuth client's metadata.
 *
 * Core code: it names no door, no extension, and nothing in `src/worker/`.
 */
import type { Harness } from "./pi/durable.ts";
import type { ReadEnv } from "./pi/models.ts";
import type { AgentVault } from "./vault-connector.ts";
import type { Connectors } from "./connectors.ts";
import { type DiagSink, errorText } from "./diag.ts";
import { readCapped } from "../lib/read-capped.ts";

/** The largest request body an extension route may accept. The Worker reads at most this much before the agent. */
export const MAX_EXTENSION_BODY_BYTES = 256 * 1024;
/** A route's request body limit when it declares none. */
export const DEFAULT_EXTENSION_BODY_BYTES = 32 * 1024;
/** The largest reply body an extension route may send; a larger one is refused with a safe `502`. */
export const MAX_EXTENSION_REPLY_BYTES = 1024 * 1024;

/**
 * Core's own `/api` subtrees, never an extension's: each covers every path below it, so an unknown core path stays
 * core's `404` and never reaches an extension. `/api/push` is held for MIPI-134.
 */
export const CORE_API_PREFIXES = [
  "/api/admin",
  "/api/browser",
  "/api/conversations",
  "/api/health",
  "/api/push",
  "/api/relay",
  "/api/sessions",
  "/api/spike",
  "/api/telegram",
  "/api/unlock",
  "/api/vault",
] as const;

const PREFIX_PATTERN = /^\/api\/[a-z][a-z0-9-]*(\/[a-z0-9-]+)*$/;
/** A public path: as a prefix, and its last segment may end in one file extension (`oauth-client.json`). */
const PUBLIC_PATH_PATTERN = /^\/api\/[a-z][a-z0-9-]*(\/[a-z0-9-]+)*(\.[a-z0-9]+)?$/;
/** A public path's `Cache-Control`: printable ASCII, one line. */
const CACHE_CONTROL_PATTERN = /^[\x20-\x7e]{1,200}$/;
/** What a public path's successful reply is cached with when it declares nothing. */
export const DEFAULT_PUBLIC_CACHE_CONTROL = "no-store";

/** Whether `path` is `prefix` itself or below it. */
const under = (path: string, prefix: string): boolean =>
  path === prefix || path.startsWith(prefix + "/");

/** Whether a path belongs to one of core's `/api` subtrees (`CORE_API_PREFIXES`). */
export const isReservedApiPrefix = (path: string): boolean =>
  CORE_API_PREFIXES.some((prefix) => under(path, prefix));

/** What an extension route's handler sees of the request. */
export interface ExtensionRouteRequest {
  readonly method: string;
  /** The full URL, query included. */
  readonly url: string;
  /** The path below the route's prefix: `""` on the prefix itself, otherwise starting with `/`. */
  readonly subpath: string;
  readonly headers: Headers;
  /** The body for a mutation, already bounded by the route's limit; undefined for `GET` and `HEAD`. */
  readonly body: Uint8Array | undefined;
  /**
   * True when nobody signed in: a `GET` or `HEAD` of one of the route's `publicPaths`, which only those reach. The
   * handler answers it with nothing of the owner's.
   */
  readonly public: boolean;
}

/** What an extension route's handler gets from the agent. */
export interface ExtensionRouteContext {
  readonly harness: Harness;
  /** The agent's vault, when the composition made one. */
  readonly vault?: AgentVault;
  /** The agent's diagnostic log, tagged `source: "ext:<name>"`. */
  readonly diag: DiagSink;
  readonly readEnv: ReadEnv;
  /**
   * The agent's connectors (origin, delivery), when the composition made them: a route that admits an input to a
   * conversation (an OAuth return waking the chat that started it) delivers its answer through them.
   */
  readonly connectors?: Connectors;
  /**
   * Arms the agent's alarm, as the doors do before they admit an input: call it before a commit that admits one, so the
   * run is never left waiting for the next wake. A no-op where nothing runs the alarm (tests).
   */
  readonly armAlarm: () => Promise<void>;
}

/** A path at or below a route's prefix that anyone may `GET` or `HEAD`, without the owner's sign-in (MIPI-148). */
export interface ExtensionPublicPath {
  /** The exact path: as a prefix, and its last segment may end in one file extension, such as `.json`. */
  readonly path: string;
  /** The `Cache-Control` of a successful (`200`) reply. Default `no-store`; any other reply is never cached. */
  readonly cacheControl?: string;
}

export interface ExtensionRouteRegistration {
  /** A lowercase path under `/api/`, such as `/api/plugs`: no trailing slash, no empty or dot segments. */
  readonly prefix: string;
  /**
   * One exact path, at or below `prefix`, that a cross-site `GET` may reach: an OAuth-style redirect back from another
   * site. It is still behind the owner's sign-in; the extension checks its own `state`.
   */
  readonly callbackPath?: string;
  /**
   * Exact paths, at or below `prefix`, that anyone may `GET` or `HEAD` without the owner's sign-in: a document another
   * server fetches (an OAuth client's metadata). The Worker sends these to the agent before it checks a sign-in, so the
   * handler must answer them with nothing of the owner's. Every other method on them is refused.
   */
  readonly publicPaths?: readonly ExtensionPublicPath[];
  /** The largest request body this route accepts. Default `DEFAULT_EXTENSION_BODY_BYTES`, at most the maximum. */
  readonly maxBodyBytes?: number;
  handler(request: ExtensionRouteRequest, context: ExtensionRouteContext): Promise<Response>;
}

/** The request as the Worker sends it over RPC: plain data only. */
export interface ExtensionRouteInput {
  readonly method: string;
  readonly url: string;
  readonly headers: readonly (readonly [string, string])[];
  /** The bounded body for a mutation; null for `GET` and `HEAD`. */
  readonly body: Uint8Array | null;
  /** The Worker's `isSameOriginBrowserRequest`: both browser origin signals name this site. */
  readonly sameOriginBrowser: boolean;
  /** True when the Worker sent it without the owner's sign-in, as a public path's `GET` or `HEAD` (MIPI-148). */
  readonly public?: boolean;
}

/** The reply as it goes back over RPC, so the Worker builds a fresh `Response` and stamps its own headers on it. */
export interface ExtensionRouteReply {
  readonly status: number;
  readonly headers: readonly (readonly [string, string])[];
  readonly body: Uint8Array | null;
  /**
   * The `Cache-Control` the Worker stamps: a public path's declared one on a `200`. Absent means `no-store`. Core's
   * own, from the registration, never a header the handler set.
   */
  readonly cacheControl?: string;
}

/** An extension's route, as an extension registered it: `owner` is the extension's name. */
export interface OwnedRoute {
  readonly owner: string;
  readonly registration: ExtensionRouteRegistration;
}

interface MountedRoute {
  readonly owner: string;
  readonly prefix: string;
  readonly callbackPath: string | undefined;
  /** Each public path, with the `Cache-Control` of its `200`. */
  readonly publicPaths: ReadonlyMap<string, string>;
  readonly maxBodyBytes: number;
  readonly handler: ExtensionRouteRegistration["handler"];
}

/** What the Durable Object supplies when it dispatches: the open harness and its log. */
export interface ExtensionRouteRuntime {
  readonly harness: Harness;
  readonly diag: DiagSink;
  /** Arms the agent's alarm (`ExtensionRouteContext.armAlarm`). Default: nothing. */
  readonly armAlarm?: () => Promise<void>;
}

export interface ExtensionRoutes {
  /** The prefixes mounted, by extension, for the admin status and tests. */
  readonly mounted: readonly { readonly owner: string; readonly prefix: string }[];
  dispatch(
    input: ExtensionRouteInput,
    runtime: ExtensionRouteRuntime,
  ): Promise<ExtensionRouteReply>;
}

const encoder = new TextEncoder();

/** A JSON error reply. The text is core's own, never an extension's or an exception's. */
export const errorReply = (
  status: number,
  error: string,
  headers: readonly (readonly [string, string])[] = [],
): ExtensionRouteReply => ({
  status,
  headers: [["Content-Type", "application/json"], ...headers],
  body: encoder.encode(JSON.stringify({ error })),
});

const headersOf = (pairs: ExtensionRouteInput["headers"]): Headers => {
  const headers = new Headers();
  for (const [name, value] of pairs) headers.append(name, value);
  return headers;
};

const isMutation = (method: string): boolean => method !== "GET" && method !== "HEAD";

function mount(route: OwnedRoute): MountedRoute {
  const { owner, registration } = route;
  const { prefix, callbackPath, publicPaths = [], maxBodyBytes } = registration;
  const refuse = (problem: string): never => {
    throw new Error(`Extension "${owner}" ${problem}`);
  };
  if (!PREFIX_PATTERN.test(prefix)) {
    refuse(`declares an invalid route prefix "${prefix}": use a lowercase path under /api/`);
  }
  if (isReservedApiPrefix(prefix) || CORE_API_PREFIXES.some((core) => under(core, prefix))) {
    refuse(`declares route prefix "${prefix}", which overlaps core's /api routes`);
  }
  if (
    callbackPath !== undefined &&
    !(PREFIX_PATTERN.test(callbackPath) && under(callbackPath, prefix))
  ) {
    refuse(`declares callback path "${callbackPath}" outside its route prefix "${prefix}"`);
  }
  const publics = new Map<string, string>();
  for (const { path, cacheControl } of publicPaths) {
    if (!(PUBLIC_PATH_PATTERN.test(path) && under(path, prefix))) {
      refuse(`declares public path "${path}" outside its route prefix "${prefix}"`);
    }
    if (publics.has(path)) refuse(`declares public path "${path}" twice`);
    if (path === callbackPath) refuse(`declares "${path}" as both its callback and a public path`);
    if (cacheControl !== undefined && !CACHE_CONTROL_PATTERN.test(cacheControl)) {
      refuse(`declares an invalid Cache-Control for public path "${path}"`);
    }
    publics.set(path, cacheControl ?? DEFAULT_PUBLIC_CACHE_CONTROL);
  }
  if (maxBodyBytes !== undefined && !(Number.isSafeInteger(maxBodyBytes) && maxBodyBytes >= 1)) {
    refuse(`declares an invalid body limit for "${prefix}": ${String(maxBodyBytes)}`);
  }
  return {
    owner,
    prefix,
    callbackPath,
    publicPaths: publics,
    maxBodyBytes: Math.min(maxBodyBytes ?? DEFAULT_EXTENSION_BODY_BYTES, MAX_EXTENSION_BODY_BYTES),
    handler: registration.handler,
  };
}

/**
 * Every public path any of these routes declares, checked as `createExtensionRoutes` checks them: what the Worker sends
 * to the agent before a sign-in. A path an inactive extension declares stays here and gets the agent's `404`.
 */
export function publicRoutePaths(installed: readonly OwnedRoute[]): ReadonlySet<string> {
  return new Set(installed.flatMap((route) => [...mount(route).publicPaths.keys()]));
}

/** Which installed extensions run, and which replaced which (`ResolvedExtensions`). */
export interface RouteOwners {
  readonly active: ReadonlySet<string>;
  readonly replacements: readonly { readonly replaced: string; readonly by: string }[];
}

/**
 * Checks every installed extension's routes, a replaced one's too (as with untrusted tools), so a broken or clashing
 * prefix refuses to compose now instead of when its extension next becomes active. Mounts only the active ones'.
 * The one overlap allowed is between an extension and the one it replaced: never mounted together, a replacement may
 * keep its predecessor's prefix.
 */
export function createExtensionRoutes(
  installed: readonly OwnedRoute[],
  owners: RouteOwners,
  context: {
    readonly vault?: AgentVault;
    readonly readEnv: ReadEnv;
    readonly connectors?: Connectors;
  },
): ExtensionRoutes {
  const { active, replacements } = owners;
  const replaced = (a: string, b: string) =>
    replacements.some(
      ({ replaced: old, by }) => (old === a && by === b) || (old === b && by === a),
    );
  const checked = installed.map(mount);
  for (const [index, route] of checked.entries()) {
    for (const other of checked.slice(0, index)) {
      if (replaced(route.owner, other.owner)) continue;
      if (under(route.prefix, other.prefix) || under(other.prefix, route.prefix)) {
        throw new Error(
          `Route prefix "${route.prefix}" of extension "${route.owner}" overlaps "${other.prefix}" of "${other.owner}"`,
        );
      }
    }
  }
  const routes = checked.filter(({ owner }) => active.has(owner));

  return {
    mounted: routes.map(({ owner, prefix }) => ({ owner, prefix })),
    async dispatch(input, runtime) {
      const url = new URL(input.url);
      const path = url.pathname;
      const route = routes.find(({ prefix }) => under(path, prefix));
      if (route === undefined) return errorReply(404, "Not found");
      const anonymous = input.public === true;
      const publicCache = route.publicPaths.get(path);

      const source = `ext:${route.owner}`;
      const diag: DiagSink = { emit: (event) => runtime.diag.emit({ ...event, source }) };
      const fault = (kind: string, summary: string, detail: Record<string, unknown>) =>
        diag.emit({ level: "error", source, kind, outcome: "fault", summary, detail });
      // The path only: a callback's query holds an OAuth code and state.
      const refuse = (kind: string, status: number, reason: string): ExtensionRouteReply => {
        diag.emit({
          level: "warn",
          source,
          kind,
          outcome: "refused",
          summary: `${input.method} ${path} refused (${status}): ${reason}`,
          detail: { status, method: input.method, path },
        });
        return errorReply(status, reason);
      };

      // Nobody signed in: only a declared public path, and only to read it (the Worker checks this first, too).
      if (anonymous && (publicCache === undefined || isMutation(input.method))) {
        return refuse("route.public", 404, "Not found");
      }
      // Defence in depth: the Worker refuses these before it wakes the agent, and the agent refuses them again.
      if (isMutation(input.method)) {
        if (!input.sameOriginBrowser)
          return refuse("route.csrf", 403, "Cross-site request refused");
        if ((input.body?.byteLength ?? 0) > route.maxBodyBytes) {
          return refuse("route.too_large", 413, "Request body too large");
        }
      } else {
        const site = headersOf(input.headers).get("Sec-Fetch-Site");
        const callback = input.method === "GET" && path === route.callbackPath;
        // Another server, or a browser on another site, reads a public path: no same-origin rule.
        if (!callback && publicCache === undefined && site !== null && site !== "same-origin") {
          return refuse("route.csrf", 403, "Cross-site request refused");
        }
      }

      let response: Response;
      try {
        response = await route.handler(
          {
            method: input.method,
            url: input.url,
            subpath: path.slice(route.prefix.length),
            headers: headersOf(input.headers),
            body: isMutation(input.method) ? (input.body ?? new Uint8Array()) : undefined,
            public: anonymous,
          },
          {
            harness: runtime.harness,
            ...(context.vault === undefined ? {} : { vault: context.vault }),
            diag,
            readEnv: context.readEnv,
            ...(context.connectors === undefined ? {} : { connectors: context.connectors }),
            armAlarm: runtime.armAlarm ?? (async () => {}),
          },
        );
      } catch (error) {
        // The exception's text may hold anything the extension saw: it goes to the scrubbed log, never to the client.
        fault("route.fault", `Route ${input.method} ${path} failed: ${errorText(error)}`, {
          method: input.method,
          path,
        });
        return errorReply(503, "Unavailable");
      }

      const { bytes, cut } = await readCapped(response, MAX_EXTENSION_REPLY_BYTES);
      if (cut) {
        fault(
          "route.reply_too_large",
          `Route ${input.method} ${path} replied with too large a body`,
          {
            method: input.method,
            path,
            limit: MAX_EXTENSION_REPLY_BYTES,
          },
        );
        return errorReply(502, "Reply too large");
      }
      return {
        status: response.status,
        headers: [...response.headers],
        body: bytes.byteLength === 0 ? null : bytes,
        // Only a public path's successful read is cached, as it declared: never an error, never an owner's reply.
        ...(publicCache !== undefined && response.status === 200 && !isMutation(input.method)
          ? { cacheControl: publicCache }
          : {}),
      };
    },
  };
}
