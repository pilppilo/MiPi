/**
 * Extension routes (MIPI-140): the connector's compose-time checks and dispatch rules (`src/agent/routes.ts`), the
 * Worker's side (`src/worker/extension-routes.ts`), and the whole path through the Worker with Access on.
 */
import { env } from "cloudflare:workers";
import { defineExtension, type Harness, type ToolRegistration } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { composeMipi } from "../src/agent/composition.ts";
import type { DiagInput } from "../src/agent/diag.ts";
import type { MipiExtension } from "../src/agent/extensions.ts";
import {
  createExtensionRoutes,
  DEFAULT_EXTENSION_BODY_BYTES,
  type ExtensionRouteContext,
  type ExtensionRouteInput,
  type ExtensionRouteRegistration,
  type ExtensionRouteRequest,
  isReservedApiPrefix,
  MAX_EXTENSION_BODY_BYTES,
  MAX_EXTENSION_REPLY_BYTES,
  type OwnedRoute,
  publicRoutePaths,
} from "../src/agent/routes.ts";
import { clearAccessKeys } from "../src/worker/access.ts";
import {
  handleExtensionRoute,
  isExtensionPath,
  isPublicExtensionRead,
} from "../src/worker/extension-routes.ts";
import { PUBLIC_EXTENSION_PATHS } from "../src/agent/composition.ts";
import worker from "../src/worker/index.ts";
import {
  AUD,
  OWNER_EMAIL,
  SERVICE_ID,
  type Signer,
  signer,
  serviceClaims,
  TEAM,
  userClaims,
} from "./helpers/access.ts";

const BASE = "https://mipi.example";
const decoder = new TextDecoder();

/** A handler that records what it saw and answers with JSON of it. */
const recorder = () => {
  const seen: { request: ExtensionRouteRequest; context: ExtensionRouteContext }[] = [];
  const handler: ExtensionRouteRegistration["handler"] = async (request, context) => {
    seen.push({ request, context });
    return Response.json(
      {
        method: request.method,
        subpath: request.subpath,
        query: new URL(request.url).search,
        body: request.body === undefined ? null : decoder.decode(request.body),
      },
      { headers: { "Set-Cookie": "ext=1; Path=/", "X-Ext": "yes", "Cache-Control": "max-age=60" } },
    );
  };
  return { seen, handler };
};

const route = (
  owner: string,
  prefix: string,
  more: Partial<ExtensionRouteRegistration> = {},
): OwnedRoute => ({
  owner,
  registration: { prefix, handler: async () => new Response("ok"), ...more },
});

const input = (
  path: string,
  more: Partial<ExtensionRouteInput> & { readonly site?: string } = {},
): ExtensionRouteInput => {
  const { site, ...rest } = more;
  return {
    method: "GET",
    url: `${BASE}${path}`,
    headers: site === undefined ? [] : [["Sec-Fetch-Site", site]],
    body: null,
    sameOriginBrowser: true,
    ...rest,
  };
};

const recordingDiag = () => {
  const events: DiagInput[] = [];
  return { events, diag: { emit: (event: DiagInput) => void events.push(event) } };
};

const runtime = (diag = recordingDiag().diag) => ({ harness: {} as Harness, diag });
const context = { readEnv: () => undefined };
const owners = (...active: string[]) => ({ active: new Set(active), replacements: [] });
const replyJson = (reply: { body: Uint8Array | null }) =>
  JSON.parse(decoder.decode(reply.body ?? new Uint8Array())) as Record<string, unknown>;

describe("composing extension routes", () => {
  it("reserves core's subtrees, not just their roots", () => {
    expect(isReservedApiPrefix("/api/spike")).toBe(true);
    expect(isReservedApiPrefix("/api/spike/xyz")).toBe(true);
    expect(isReservedApiPrefix("/api/vaults")).toBe(false);
    expect(isExtensionPath("/api/plugs/x")).toBe(true);
    expect(isExtensionPath("/api/vault/items")).toBe(false);
    expect(isExtensionPath("/plugs")).toBe(false);
  });

  it("refuses malformed prefixes, core's prefixes, overlaps and bad callback paths or limits", () => {
    const compose = (...routes: OwnedRoute[]) =>
      createExtensionRoutes(routes, owners(...routes.map(({ owner }) => owner)), context);
    for (const prefix of [
      "/api",
      "/api/",
      "/api/plugs/",
      "/api/Plugs",
      "/api/plugs//x",
      "/api/plugs/../vault",
      "/api/1plugs",
      "/plugs",
    ]) {
      expect(() => compose(route("a", prefix)), prefix).toThrow(/invalid route prefix/);
    }
    for (const prefix of ["/api/vault", "/api/spike/extra", "/api/push"]) {
      expect(() => compose(route("a", prefix)), prefix).toThrow(/overlaps core/);
    }
    expect(() => compose(route("a", "/api/plugs"), route("b", "/api/plugs"))).toThrow(
      /overlaps "\/api\/plugs" of "a"/,
    );
    expect(() => compose(route("a", "/api/plugs"), route("b", "/api/plugs/sub"))).toThrow(
      /overlaps/,
    );
    expect(() => compose(route("a", "/api/plugs"), route("b", "/api/plugsx"))).not.toThrow();
    expect(() =>
      compose(route("a", "/api/plugs", { callbackPath: "/api/other/callback" })),
    ).toThrow(/outside its route prefix/);
    for (const maxBodyBytes of [0, -1, 1.5, Number.NaN]) {
      expect(
        () => compose(route("a", "/api/plugs", { maxBodyBytes })),
        String(maxBodyBytes),
      ).toThrow(/invalid body limit/);
    }
  });

  const keeper = (name: string, more: Partial<MipiExtension> = {}): MipiExtension => ({
    name,
    tier: "optional",
    pi: defineExtension({ name, tools: [tool("shared")] }),
    ...more,
  });
  const tool = (name: string): ToolRegistration => ({
    name,
    description: `${name} (test)`,
    parameters: obj({ text: str() }),
    replay: "safe",
    execute: async () => ({ output: [{ type: "text", text: name }] }),
  });

  it("mounts only active extensions' routes, so a replaced extension's path is not found", async () => {
    const { handler } = recorder();
    const composition = composeMipi({
      extensions: [
        keeper("keeper", { routes: [{ prefix: "/api/kept", handler }] }),
        keeper("old", { replaceable: true, routes: [{ prefix: "/api/old", handler }] }),
      ],
    });
    expect(composition.extensions.replacements.map(({ replaced }) => replaced)).toEqual(["old"]);
    expect(composition.routes.mounted).toEqual([{ owner: "keeper", prefix: "/api/kept" }]);
    expect((await composition.routes.dispatch(input("/api/old/x"), runtime())).status).toBe(404);
    expect((await composition.routes.dispatch(input("/api/kept/x"), runtime())).status).toBe(200);
  });

  it("lets a replacement keep the prefix of the extension it replaced", async () => {
    const composition = composeMipi({
      extensions: [
        keeper("keeper", { routes: [{ prefix: "/api/plugs", handler: recorder().handler }] }),
        keeper("old", {
          replaceable: true,
          routes: [{ prefix: "/api/plugs", handler: recorder().handler }],
        }),
      ],
    });
    expect(composition.routes.mounted).toEqual([{ owner: "keeper", prefix: "/api/plugs" }]);
    expect((await composition.routes.dispatch(input("/api/plugs/x"), runtime())).status).toBe(200);
  });

  it("still checks a replaced extension's routes, so a clash with any other refuses to compose", () => {
    expect(() =>
      composeMipi({
        extensions: [
          keeper("keeper"),
          keeper("old", {
            replaceable: true,
            routes: [{ prefix: "/api/plugs/old", handler: recorder().handler }],
          }),
          {
            name: "other",
            tier: "optional",
            routes: [{ prefix: "/api/plugs", handler: recorder().handler }],
          },
        ],
      }),
    ).toThrow(/overlaps/);
    expect(() =>
      composeMipi({
        extensions: [
          keeper("keeper"),
          keeper("old", {
            replaceable: true,
            routes: [{ prefix: "/api/admin", handler: recorder().handler }],
          }),
        ],
      }),
    ).toThrow(/overlaps core/);
  });
});

describe("dispatching extension routes", () => {
  it("hands the handler its subpath, query, body and a tagged log", async () => {
    const { seen, handler } = recorder();
    const { events, diag } = recordingDiag();
    const routes = createExtensionRoutes(
      [route("plugs", "/api/plugs", { handler })],
      owners("plugs"),
      {
        readEnv: (name) => (name === "X" ? "x" : undefined),
      },
    );

    const exact = await routes.dispatch(input("/api/plugs?a=1"), runtime(diag));
    expect(replyJson(exact)).toEqual({ method: "GET", subpath: "", query: "?a=1", body: null });

    const posted = await routes.dispatch(
      input("/api/plugs/servers/1", {
        method: "POST",
        body: new TextEncoder().encode('{"on":true}'),
      }),
      runtime(diag),
    );
    expect(posted.status).toBe(200);
    expect(replyJson(posted)).toEqual({
      method: "POST",
      subpath: "/servers/1",
      query: "",
      body: '{"on":true}',
    });

    const { context: given } = seen[1]!;
    expect(given.readEnv("X")).toBe("x");
    expect(given.vault).toBeUndefined();
    given.diag.emit({ level: "info", source: "spoofed", kind: "k", outcome: "ok", summary: "s" });
    expect(events.at(-1)?.source).toBe("ext:plugs");
  });

  it("refuses cross-site mutations and reads, except a GET to the declared callback", async () => {
    const { seen, handler } = recorder();
    const routes = createExtensionRoutes(
      [route("plugs", "/api/plugs", { handler, callbackPath: "/api/plugs/oauth/callback" })],
      owners("plugs"),
      context,
    );
    const status = async (value: ExtensionRouteInput) =>
      (await routes.dispatch(value, runtime())).status;

    expect(await status(input("/api/plugs/x", { method: "POST", sameOriginBrowser: false }))).toBe(
      403,
    );
    expect(await status(input("/api/plugs/x", { site: "cross-site" }))).toBe(403);
    expect(await status(input("/api/plugs/x", { site: "same-site" }))).toBe(403);
    expect(
      await status(input("/api/plugs/oauth/callback", { method: "HEAD", site: "cross-site" })),
    ).toBe(403);
    expect(seen).toHaveLength(0);

    expect(await status(input("/api/plugs/x", { site: "same-origin" }))).toBe(200);
    expect(await status(input("/api/plugs/x"))).toBe(200);
    expect(await status(input("/api/plugs/oauth/callback?state=s", { site: "cross-site" }))).toBe(
      200,
    );
  });

  it("logs refusals inside the agent under the extension, with the path and never the query", async () => {
    const { events, diag } = recordingDiag();
    const routes = createExtensionRoutes(
      [route("plugs", "/api/plugs", { maxBodyBytes: 4 })],
      owners("plugs"),
      context,
    );
    await routes.dispatch(input("/api/plugs/x?code=secret", { site: "cross-site" }), runtime(diag));
    await routes.dispatch(
      input("/api/plugs/x", { method: "POST", sameOriginBrowser: false }),
      runtime(diag),
    );
    await routes.dispatch(
      input("/api/plugs/x", { method: "POST", body: new Uint8Array(5) }),
      runtime(diag),
    );
    expect(events.map(({ source, kind, outcome }) => [source, kind, outcome])).toEqual([
      ["ext:plugs", "route.csrf", "refused"],
      ["ext:plugs", "route.csrf", "refused"],
      ["ext:plugs", "route.too_large", "refused"],
    ]);
    expect(events[0]!.detail).toEqual({ status: 403, method: "GET", path: "/api/plugs/x" });
    expect(JSON.stringify(events)).not.toContain("secret");
  });

  it("holds each route to its own body limit", async () => {
    const routes = createExtensionRoutes(
      [
        route("small", "/api/small", { maxBodyBytes: 4 }),
        route("big", "/api/big", { maxBodyBytes: 10 ** 9 }),
        route("plain", "/api/plain"),
      ],
      owners("small", "big", "plain"),
      context,
    );
    const post = (path: string, size: number) =>
      routes.dispatch(input(path, { method: "POST", body: new Uint8Array(size) }), runtime());
    expect((await post("/api/small", 4)).status).toBe(200);
    expect((await post("/api/small", 5)).status).toBe(413);
    expect((await post("/api/plain", DEFAULT_EXTENSION_BODY_BYTES)).status).toBe(200);
    expect((await post("/api/plain", DEFAULT_EXTENSION_BODY_BYTES + 1)).status).toBe(413);
    // A limit above the maximum is clamped to it.
    expect((await post("/api/big", MAX_EXTENSION_BODY_BYTES + 1)).status).toBe(413);
  });

  it("answers a handler's throw with a safe 503 and logs it under the extension", async () => {
    const { events, diag } = recordingDiag();
    const routes = createExtensionRoutes(
      [
        route("plugs", "/api/plugs", {
          handler: async () => {
            throw new Error("internal detail sk-secret-123");
          },
        }),
      ],
      owners("plugs"),
      context,
    );
    const reply = await routes.dispatch(input("/api/plugs"), runtime(diag));
    expect(reply.status).toBe(503);
    expect(decoder.decode(reply.body!)).not.toContain("internal");
    expect(events).toContainEqual(
      expect.objectContaining({ level: "error", source: "ext:plugs", kind: "route.fault" }),
    );
  });

  it("refuses a reply larger than the cap with a safe 502", async () => {
    const { events, diag } = recordingDiag();
    const routes = createExtensionRoutes(
      [
        route("big", "/api/big", {
          handler: async () => new Response(new Uint8Array(MAX_EXTENSION_REPLY_BYTES + 1)),
        }),
        route("fits", "/api/fits", {
          handler: async () => new Response(new Uint8Array(MAX_EXTENSION_REPLY_BYTES)),
        }),
      ],
      owners("big", "fits"),
      context,
    );
    const big = await routes.dispatch(input("/api/big"), runtime(diag));
    expect(big.status).toBe(502);
    expect(replyJson(big)).toEqual({ error: "Reply too large" });
    expect(events).toContainEqual(
      expect.objectContaining({ source: "ext:big", kind: "route.reply_too_large" }),
    );
    const fits = await routes.dispatch(input("/api/fits"), runtime());
    expect(fits.status).toBe(200);
    expect(fits.body?.byteLength).toBe(MAX_EXTENSION_REPLY_BYTES);
  });
});

describe("the Worker's extension route", () => {
  const owned = (handler = recorder().handler) => {
    const routes = createExtensionRoutes(
      [route("plugs", "/api/plugs", { handler, callbackPath: "/api/plugs/oauth/callback" })],
      owners("plugs"),
      context,
    );
    const calls: ExtensionRouteInput[] = [];
    const agent = {
      handleExtensionRoute: async (value: ExtensionRouteInput) => {
        calls.push(value);
        return routes.dispatch(value, runtime());
      },
    };
    return { calls, agent: () => agent };
  };
  const sameOrigin = { Origin: BASE, "Sec-Fetch-Site": "same-origin" };

  it("forwards the request without the owner's credentials, and stamps and strips reply headers", async () => {
    const { seen, handler } = recorder();
    const { agent } = owned(handler);
    const response = await handleExtensionRoute(
      new Request(`${BASE}/api/plugs/servers?x=1`, {
        method: "POST",
        body: "hello",
        headers: {
          ...sameOrigin,
          Cookie: "CF_Authorization=jwt",
          "Cf-Access-Jwt-Assertion": "jwt",
          Authorization: "Bearer t",
          "X-Client": "web",
        },
      }),
      agent,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      method: "POST",
      subpath: "/servers",
      query: "?x=1",
      body: "hello",
    });
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Vary")).toBe("Origin, Sec-Fetch-Site");
    expect(response.headers.get("Set-Cookie")).toBeNull();
    expect(response.headers.get("X-Ext")).toBe("yes");
    const headers = seen[0]!.request.headers;
    expect(headers.get("X-Client")).toBe("web");
    for (const name of ["Cookie", "Cf-Access-Jwt-Assertion", "Authorization"]) {
      expect(headers.get(name), name).toBeNull();
    }
  });

  it("refuses a cross-origin mutation and an oversized body without waking the agent", async () => {
    const { calls, agent } = owned();
    const crossSite = await handleExtensionRoute(
      new Request(`${BASE}/api/plugs`, {
        method: "POST",
        body: "x",
        headers: { Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" },
      }),
      agent,
    );
    expect(crossSite.status).toBe(403);
    expect(crossSite.headers.get("Cache-Control")).toBe("no-store");
    const noOrigin = await handleExtensionRoute(
      new Request(`${BASE}/api/plugs`, { method: "DELETE" }),
      agent,
    );
    expect(noOrigin.status).toBe(403);
    const large = await handleExtensionRoute(
      new Request(`${BASE}/api/plugs`, {
        method: "PUT",
        body: new Uint8Array(MAX_EXTENSION_BODY_BYTES + 1),
        headers: sameOrigin,
      }),
      agent,
    );
    expect(large.status).toBe(413);
    expect(large.headers.get("Vary")).toBe("Origin, Sec-Fetch-Site");
    expect(calls).toHaveLength(0);
  });

  it("answers an unreachable agent with a safe 503", async () => {
    const response = await handleExtensionRoute(new Request(`${BASE}/api/plugs`), () => ({
      handleExtensionRoute: async () => {
        throw new Error("Durable Object reset: internal");
      },
    }));
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain("internal");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });

  it("sends no body for HEAD", async () => {
    const { agent } = owned();
    const response = await handleExtensionRoute(
      new Request(`${BASE}/api/plugs`, { method: "HEAD" }),
      agent,
    );
    expect(response.status).toBe(200);
    expect(response.body).toBeNull();
  });
});

describe("extension routes through the Worker, with Access on", () => {
  const owner = "ext-routes-owner";
  const accessEnv = {
    ...env,
    MIPI_OWNER: owner,
    ACCESS_TEAM_DOMAIN: TEAM,
    ACCESS_AUD: AUD,
    ACCESS_OWNER_EMAIL: OWNER_EMAIL,
    ACCESS_SERVICE_CLIENT_ID: SERVICE_ID,
  } as unknown as Env;
  const base = "https://mipi.example.workers.dev";
  let key: Signer;

  beforeAll(async () => {
    key = await signer("ext-key");
  });
  afterEach(() => {
    clearAccessKeys();
    vi.unstubAllGlobals();
  });

  const call = async (path: string, init: RequestInit & { jwt?: string } = {}) => {
    vi.stubGlobal("fetch", async () => Response.json({ keys: [key.jwk] }));
    const headers = new Headers(init.headers);
    if (init.jwt !== undefined) headers.set("Cf-Access-Jwt-Assertion", init.jwt);
    return worker.fetch(new Request(`${base}${path}`, { ...init, headers }), accessEnv);
  };

  it("refuses an unauthenticated request and a service token, with the extension headers", async () => {
    const anonymous = await call("/api/plugs/servers");
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get("Cache-Control")).toBe("no-store");
    await anonymous.body?.cancel();

    const service = await call("/api/plugs/servers", { jwt: await key.sign(serviceClaims()) });
    expect(service.status).toBe(403);
    expect(service.headers.get("Vary")).toBe("Origin, Sec-Fetch-Site");
    await service.body?.cancel();
  });

  it("keeps unknown paths under core's subtrees as core's 404, never reaching the agent", async () => {
    const jwt = await key.sign(userClaims());
    for (const path of ["/api/spike/xyz", "/api/sessions/a/b", "/api/health/deep"]) {
      const response = await call(path, { jwt });
      expect(response.status, path).toBe(404);
      // Core's own 404 carries no extension headers: the request never left the Worker's routing.
      expect(response.headers.get("Cache-Control"), path).toBeNull();
      await response.body?.cancel();
    }
    // `/api/push` is core's own (MIPI-134): an unknown path under it is the push routes' 404, never an extension's.
    const push = await call("/api/push/unknown", { jwt });
    expect(push.status).toBe(404);
    expect(push.headers.get("Cache-Control")).toBe("no-store");
    await push.body?.cancel();
  });

  it("lets the owner's cross-site callback GET through to the agent, and refuses a cross-site POST", async () => {
    const jwt = await key.sign(userClaims());
    // Plugs answers it (MIPI-139 slice 2): a state it never issued goes back to Settings, so the Worker let it through
    // and kept the redirect.
    const callback = await call("/api/plugs/oauth/callback?state=s", {
      jwt,
      headers: { "Sec-Fetch-Site": "cross-site" },
    });
    expect(callback.status).toBe(302);
    expect(callback.headers.get("Location")).toBe("/?settings=plugs&oauth=error&reason=expired");
    expect(callback.headers.get("Cache-Control")).toBe("no-store");
    await callback.body?.cancel();

    const post = await call("/api/plugs/servers", {
      jwt,
      method: "POST",
      body: "{}",
      headers: { Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" },
    });
    expect(post.status).toBe(403);
    await post.body?.cancel();
  });
});

describe("public extension paths (MIPI-148)", () => {
  const doc = "/api/plugs/oauth-client.json";
  const publicRoute = (handler = recorder().handler) =>
    route("plugs", "/api/plugs", {
      handler,
      callbackPath: "/api/plugs/oauth/callback",
      publicPaths: [{ path: doc, cacheControl: "public, max-age=3600" }],
    });

  it("refuses public paths outside the prefix, malformed, repeated, the callback, or with a bad Cache-Control", () => {
    const compose = (more: Partial<ExtensionRouteRegistration>) =>
      createExtensionRoutes([route("a", "/api/plugs", more)], owners("a"), context);
    for (const path of [
      "/api/other/x.json",
      "/api/plugs/../vault",
      "/api/plugs/X.json",
      "/api/plugs/a.b.c",
      "/api/plugs/",
      "/api/pluginx",
    ]) {
      expect(() => compose({ publicPaths: [{ path }] }), path).toThrow(/public path/);
    }
    expect(() => compose({ publicPaths: [{ path: doc }, { path: doc }] })).toThrow(/twice/);
    expect(() =>
      compose({ callbackPath: "/api/plugs/cb", publicPaths: [{ path: "/api/plugs/cb" }] }),
    ).toThrow(/both its callback and a public path/);
    expect(() => compose({ publicPaths: [{ path: doc, cacheControl: "a\nb" }] })).toThrow(
      /Cache-Control/,
    );
    expect(publicRoutePaths([publicRoute()])).toEqual(new Set([doc]));
    // The real composition's: only plugs' document, and nothing an extension didn't declare.
    expect(PUBLIC_EXTENSION_PATHS).toEqual(new Set([doc]));
  });

  it("serves only a declared path to nobody, only to read, with its Cache-Control on a 200", async () => {
    const { seen, handler } = recorder();
    const routes = createExtensionRoutes([publicRoute(handler)], owners("plugs"), context);
    const read = await routes.dispatch(
      input(doc, { public: true, site: "cross-site", sameOriginBrowser: false }),
      runtime(),
    );
    expect(read.status).toBe(200);
    expect(read.cacheControl).toBe("public, max-age=3600");
    expect(seen[0]!.request.public).toBe(true);

    const head = await routes.dispatch(input(doc, { method: "HEAD", public: true }), runtime());
    expect(head.status).toBe(200);
    expect(seen[1]!.request.public).toBe(true);

    // Nobody signed in: no other path, and no mutation of this one, reaches the handler.
    for (const refused of [
      input("/api/plugs", { public: true }),
      input("/api/plugs/oauth/callback?state=s", { public: true }),
      input(doc, { method: "POST", public: true, body: new Uint8Array() }),
    ]) {
      const reply = await routes.dispatch(refused, runtime());
      expect(reply.status, refused.url).toBe(404);
      expect(reply.cacheControl).toBeUndefined();
    }
    expect(seen).toHaveLength(2);

    // The owner reads it too, cross-site or not, and never sees the public flag.
    const signed = await routes.dispatch(input(doc, { site: "cross-site" }), runtime());
    expect(signed.status).toBe(200);
    expect(seen[2]!.request.public).toBe(false);
  });

  it("never caches a public path's error, and 404s it while its extension is inactive", async () => {
    const missing = createExtensionRoutes(
      [publicRoute(async () => Response.json({ error: "Not found" }, { status: 404 }))],
      owners("plugs"),
      context,
    );
    const reply = await missing.dispatch(input(doc, { public: true }), runtime());
    expect(reply.status).toBe(404);
    expect(reply.cacheControl).toBeUndefined();

    const inactive = createExtensionRoutes([publicRoute()], owners(), context);
    expect((await inactive.dispatch(input(doc, { public: true }), runtime())).status).toBe(404);
  });

  it("goes through the Worker unsigned only as a read, with the declared Cache-Control and no cookie", async () => {
    const routes = createExtensionRoutes([publicRoute()], owners("plugs"), context);
    const calls: ExtensionRouteInput[] = [];
    const agent = () => ({
      handleExtensionRoute: async (value: ExtensionRouteInput) => {
        calls.push(value);
        return routes.dispatch(value, runtime());
      },
    });
    const get = new Request(`${BASE}${doc}`);
    expect(isPublicExtensionRead(get, PUBLIC_EXTENSION_PATHS)).toBe(true);
    expect(
      isPublicExtensionRead(
        new Request(`${BASE}${doc}`, { method: "POST" }),
        PUBLIC_EXTENSION_PATHS,
      ),
    ).toBe(false);
    expect(isPublicExtensionRead(new Request(`${BASE}/api/plugs`), PUBLIC_EXTENSION_PATHS)).toBe(
      false,
    );
    const response = await handleExtensionRoute(get, agent, { public: true });
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=3600");
    expect(response.headers.get("Set-Cookie")).toBeNull();
    expect(calls[0]!.public).toBe(true);
  });
});

describe("MiPi's OAuth client document through the Worker, with Access on (MIPI-148)", () => {
  const accessEnv = {
    ...env,
    MIPI_OWNER: "client-document-owner",
    ACCESS_TEAM_DOMAIN: TEAM,
    ACCESS_AUD: AUD,
    ACCESS_OWNER_EMAIL: OWNER_EMAIL,
    ACCESS_SERVICE_CLIENT_ID: SERVICE_ID,
  } as unknown as Env;
  const doc = "/api/plugs/oauth-client.json";

  it("serves it to anyone over https, and nothing else unsigned", async () => {
    const base = "https://mipi.example.workers.dev";
    const response = await worker.fetch(new Request(`${base}${doc}`), accessEnv);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toContain("application/json");
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=3600");
    expect(await response.json()).toEqual({
      client_id: `${base}${doc}`,
      client_name: "MiPi",
      client_uri: base,
      redirect_uris: [`${base}/api/plugs/oauth/callback`],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    });

    // Any other method on it, and every other plugs path, still needs the owner.
    const post = await worker.fetch(
      new Request(`${base}${doc}`, { method: "POST", body: "{}" }),
      accessEnv,
    );
    expect(post.status).toBe(401);
    await post.body?.cancel();
    const list = await worker.fetch(new Request(`${base}/api/plugs`), accessEnv);
    expect(list.status).toBe(401);
    await list.body?.cancel();
  });

  it("is not found over http, where no server could fetch it", async () => {
    const response = await worker.fetch(new Request(`http://localhost:8787${doc}`), accessEnv);
    expect(response.status).toBe(404);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    await response.body?.cancel();
  });
});
