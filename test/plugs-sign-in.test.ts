/**
 * Signing in to a plug, MiPi's own code (MIPI-281): which answers are looked past while finding the service's metadata and
 * which are refused, what MiPi tolerates that some servers leave out, scopes at registration, and the sign-in link.
 */
import { describe, expect, it, vi } from "vitest";
import {
  authorizeUrl,
  discover,
  newPkce,
  register,
} from "../src/extensions/optional/plugs/oauth.ts";
import { prepareSignIn } from "../src/extensions/optional/plugs/ops.ts";

const URL_ = "https://mcp.service.example/mcp";
const AS = "https://auth.service.example";
const BACK = "https://mipi.example/api/plugs/oauth/callback";

describe("signing in to a plug", () => {
  /** An authorization server's metadata, with fields changed or left out. */
  const signIn = (
    change: Record<string, unknown> = {},
    other?: (url: URL) => Response | undefined,
  ) =>
    discover(URL_, [], async (input) => {
      const url = new URL(input);
      const answered = other?.(url);
      if (answered !== undefined) return answered;
      if (url.pathname === "/mcp") return new Response("", { status: 401 });
      if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
        return Response.json({ resource: URL_, authorization_servers: [AS] });
      }
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        return Response.json({
          issuer: AS,
          authorization_endpoint: `${AS}/authorize`,
          token_endpoint: `${AS}/token`,
          code_challenge_methods_supported: ["S256"],
          response_types_supported: ["code"],
          ...change,
        });
      }
      return new Response("", { status: 404 });
    });

  it("still takes a server that leaves its issuer out or ends it with a slash, and keeps it as written", async () => {
    expect(await signIn({ issuer: undefined })).toMatchObject({ discovered: { issuer: AS } });
    expect(await signIn({ issuer: `${AS}/` })).toMatchObject({ discovered: { issuer: `${AS}/` } });
    expect(await signIn({ response_types_supported: undefined })).toMatchObject({ kind: "found" });
  });

  it("takes an issuer named with a slash that the server writes without one, also under a path", async () => {
    for (const path of ["", "/tenant"]) {
      const found = await discover(URL_, [], async (input) => {
        const url = new URL(input);
        if (url.pathname === "/mcp") return new Response("", { status: 401 });
        if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
          return Response.json({ resource: URL_, authorization_servers: [`${AS}${path}/`] });
        }
        return url.pathname === `/.well-known/oauth-authorization-server${path}`
          ? Response.json({
              issuer: `${AS}${path}`,
              authorization_endpoint: `${AS}/authorize`,
              token_endpoint: `${AS}/token`,
              code_challenge_methods_supported: ["S256"],
            })
          : new Response("", { status: 404 });
      });
      expect(found).toMatchObject({ kind: "found", discovered: { issuer: `${AS}${path}` } });
    }
  });

  it("reads the sign-in's address from a refusal, however long its page", async () => {
    const asked: string[] = [];
    await signIn({}, (url) => {
      asked.push(url.pathname);
      return url.pathname === "/mcp"
        ? new Response("x".repeat(70 * 1024), {
            status: 401,
            headers: { "WWW-Authenticate": `Bearer resource_metadata="${new URL("/meta", URL_)}"` },
          })
        : undefined;
    });
    expect(asked).toContain("/meta");
  });

  it("looks past a guessed address that redirects or answers with a page, to the site's own", async () => {
    const root = "https://mcp.service.example";
    for (const guess of [
      () => Response.redirect(`${root}/home`, 302),
      () => new Response("<html></html>", { headers: { "Content-Type": "text/html" } }),
    ]) {
      const found = await signIn({}, (url) =>
        url.pathname === "/.well-known/oauth-protected-resource/mcp"
          ? guess()
          : url.pathname === "/.well-known/oauth-protected-resource"
            ? Response.json({
                resource: root,
                authorization_servers: [AS],
                scopes_supported: ["x"],
              })
            : undefined,
      );
      expect(found).toMatchObject({ kind: "found", discovered: { resource: root, scope: "x" } });
    }
  });

  it("refuses another issuer, PKCE it doesn't list, broken metadata, and a redirect on the same site", async () => {
    expect(await signIn({ issuer: "https://evil.example" })).toMatchObject({
      reason: expect.stringContaining("another issuer"),
    });
    expect(await signIn({ code_challenge_methods_supported: undefined })).toMatchObject({
      reason: expect.stringContaining("S256"),
    });
    const at = (path: string, answer: () => Response) =>
      signIn({}, (url) => (url.pathname === path ? answer() : undefined));
    expect(
      await at("/.well-known/oauth-protected-resource/mcp", () => Response.json({ resource: 3 })),
    ).toMatchObject({ kind: "refused" });
    expect(
      await at("/.well-known/oauth-authorization-server", () =>
        Response.redirect(`${AS}/elsewhere`, 302),
      ),
    ).toMatchObject({ reason: expect.stringContaining("redirect") });
    expect(
      await at(
        "/.well-known/oauth-authorization-server",
        () => new Response("x".repeat(70 * 1024), { status: 200 }),
      ),
    ).toMatchObject({ kind: "refused" });
  });

  /** What an address can answer with instead of metadata. */
  const NO_METADATA: readonly (readonly [string, () => Response])[] = [
    ["404", () => new Response("", { status: 404 })],
    ["401", () => new Response("", { status: 401 })],
    ["500", () => new Response("", { status: 500 })],
    ["503", () => new Response("", { status: 503 })],
    [
      "a web page",
      () => new Response("<html></html>", { headers: { "Content-Type": "text/html" } }),
    ],
    ["an empty answer", () => new Response("")],
    ["more than MiPi reads", () => Response.json({ issuer: AS, padding: "x".repeat(70 * 1024) })],
  ];
  const REDIRECT = ["a redirect", () => Response.redirect(`${AS}/elsewhere`, 302)] as const;
  const OPENID = {
    issuer: AS,
    authorization_endpoint: `${AS}/openid/authorize`,
    token_endpoint: `${AS}/token`,
    code_challenge_methods_supported: ["S256"],
  };
  const FIRST = "/.well-known/oauth-authorization-server";

  it.each([...NO_METADATA, REDIRECT])(
    "goes on to OpenID metadata when the first address answers with %s (MIPI-281)",
    async (_name, answer) => {
      const asked: string[] = [];
      const found = await signIn({}, (url) => {
        asked.push(url.href);
        if (url.pathname === FIRST) return answer();
        return url.pathname === "/.well-known/openid-configuration"
          ? Response.json(OPENID)
          : undefined;
      });
      expect(found).toMatchObject({
        kind: "found",
        discovered: { authorizationEndpoint: `${AS}/openid/authorize` },
      });
      // Skipped, never followed.
      expect(asked).not.toContain(`${AS}/elsewhere`);
    },
  );

  it("never looks past metadata that names another issuer or doesn't offer S256, nor past no connection", async () => {
    const wrong: readonly (readonly [string, () => Response])[] = [
      ["another issuer", () => Response.json({ ...OPENID, issuer: "https://evil.example" })],
      ["S256", () => Response.json({ ...OPENID, code_challenge_methods_supported: ["plain"] })],
      [
        "couldn't be reached",
        () => {
          throw new TypeError("network");
        },
      ],
    ];
    for (const [reason, answer] of wrong) {
      const asked: string[] = [];
      const found = await signIn({}, (url) => {
        asked.push(url.pathname);
        if (url.pathname === FIRST) return answer();
        return url.pathname === "/.well-known/openid-configuration"
          ? Response.json(OPENID)
          : undefined;
      });
      expect(found).toMatchObject({ kind: "refused", reason: expect.stringContaining(reason) });
      expect(asked).not.toContain("/.well-known/openid-configuration");
    }
  });

  /** A sign-in whose challenge names `/meta`, which answers with `answer`; the well-known address has good metadata. */
  const pointing = (answer: () => Response) =>
    signIn({}, (url) => {
      if (url.pathname === "/meta") return answer();
      return url.pathname === "/mcp"
        ? new Response("", {
            status: 401,
            headers: { "WWW-Authenticate": `Bearer resource_metadata="${new URL("/meta", URL_)}"` },
          })
        : undefined;
    });

  it.each(NO_METADATA)(
    "goes on to the well-known address when the one the plug named answers with %s",
    async (_name, answer) => {
      expect(await pointing(answer)).toMatchObject({
        kind: "found",
        discovered: { resource: URL_ },
      });
    },
  );

  it("asks an address once when the plug names a well-known one, and still refuses its redirect", async () => {
    const path = "/.well-known/oauth-protected-resource/mcp";
    const naming = async (answer: () => Response) => {
      const asked: string[] = [];
      const found = await signIn({}, (url) => {
        asked.push(url.pathname);
        if (url.pathname === path) return answer();
        if (url.pathname === "/.well-known/oauth-protected-resource") {
          return Response.json({ resource: URL_, authorization_servers: [AS] });
        }
        return url.pathname === "/mcp"
          ? new Response("", {
              status: 401,
              headers: { "WWW-Authenticate": `Bearer resource_metadata="${new URL(path, URL_)}"` },
            })
          : undefined;
      });
      return { found, asked: asked.filter((one) => one === path).length };
    };
    expect(await naming(() => new Response("", { status: 404 }))).toMatchObject({
      found: { kind: "found" },
      asked: 1,
    });
    expect(await naming(REDIRECT[1])).toMatchObject({
      found: { kind: "refused", reason: expect.stringContaining("redirect") },
      asked: 1,
    });
  });

  it("refuses when the address the plug named redirects, can't be reached or is for another plug", async () => {
    expect(await pointing(REDIRECT[1])).toMatchObject({
      reason: expect.stringContaining("redirect"),
    });
    expect(
      await pointing(() => {
        throw new TypeError("network");
      }),
    ).toMatchObject({ reason: expect.stringContaining("couldn't be reached") });
    expect(
      await pointing(() =>
        Response.json({ resource: "https://evil.example/mcp", authorization_servers: [AS] }),
      ),
    ).toMatchObject({ reason: expect.stringContaining("another address") });
  });

  it("probes with a version that has an initialize", async () => {
    let probed: unknown;
    await discover(URL_, [], async (_input, init) => {
      if (init?.body !== undefined) probed = JSON.parse(String(init.body));
      return new Response("", { status: 404 });
    });
    // MCP 2026-07-28 has none.
    expect(probed).toMatchObject({
      method: "initialize",
      params: { protocolVersion: "2025-11-25" },
    });
  });

  /** Registers for `scope` with a server that answers with `answers`, in turn; what MiPi asked for each time. */
  const registering = async (answers: readonly (() => Response)[], scope?: string) => {
    const asked: Record<string, unknown>[] = [];
    const outcome = await register(
      `${AS}/register`,
      BACK,
      [],
      async (_input, init) => {
        asked.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return answers[asked.length - 1]!();
      },
      undefined,
      scope,
    );
    return { outcome, scopes: asked.map((one) => one["scope"]) };
  };
  it("refuses to register at an address that isn't one, instead of failing", async () => {
    expect(await register("not an address", BACK, [], async () => made())).toMatchObject({
      kind: "refused",
      reason: expect.stringContaining("isn't an address"),
    });
  });
  const made = () => Response.json({ client_id: "c-1" }, { status: 201 });
  const answered = (code: number) => () => Response.json({ error: "no" }, { status: code });

  it("registers for the scopes the sign-in asks for, and once more without them only when refused", async () => {
    expect(await registering([made], "read write")).toMatchObject({
      outcome: { kind: "registered", client: { clientId: "c-1", tokenAuth: "none", dcr: true } },
      scopes: ["read write"],
    });
    expect(await registering([answered(400), made], "read")).toMatchObject({
      outcome: { kind: "registered" },
      scopes: ["read", undefined],
    });
    const twice = await registering([answered(400), answered(403)], "read");
    expect(twice.scopes).toHaveLength(2);
    expect(twice.outcome).toEqual({
      kind: "refused",
      reason: "the service refused to register MiPi (403)",
    });
    // Nothing to leave out, or a passing failure: one try.
    expect((await registering([answered(400)])).scopes).toHaveLength(1);
    for (const code of [408, 429, 500, 503]) {
      const passing = await registering([answered(code)], "read");
      expect(passing.scopes).toHaveLength(1);
      expect(passing.outcome).toMatchObject({ temporary: true });
    }
    // The status decides, whatever the body: a proxy answers in HTML.
    const page = (code: number) => () => new Response("<html>no</html>", { status: code });
    expect((await registering([page(503)], "read")).outcome).toMatchObject({ temporary: true });
    const walled = await registering([page(403), page(403)], "read");
    expect(walled.outcome).toMatchObject({ reason: expect.stringContaining("403") });
    expect(walled.outcome).not.toHaveProperty("temporary");
    const down = await registering(
      [
        () => {
          throw new TypeError("network");
        },
      ],
      "read",
    );
    expect(down.scopes).toHaveLength(1);
    expect(down.outcome).toMatchObject({ temporary: true });
    const redirected = await registering([() => Response.redirect(`${AS}/r2`, 307)], "read");
    expect(redirected.scopes).toHaveLength(1);
    expect(redirected.outcome).toMatchObject({ temporary: true });
  });

  it("tells the owner why, through the sign-in MiPi prepares", async () => {
    vi.stubGlobal("fetch", async () =>
      Response.json(
        { client_id: "shared", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] },
        { status: 201 },
      ),
    );
    try {
      expect(
        await prepareSignIn({
          url: URL_,
          name: "Names",
          origin: "https://mipi.example",
          ownHosts: [],
          discovered: {
            resource: URL_,
            authorizationEndpoint: `${AS}/authorize`,
            tokenEndpoint: `${AS}/token`,
            registrationEndpoint: `${AS}/register`,
          },
        }),
      ).toMatchObject({
        kind: "refused",
        noDcr: true,
        reason: expect.stringMatching(/^mcp\.service\.example .*apps on its own list/),
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("refuses a client that a service hands out for its own list of apps, as Namecheap does", async () => {
    const shared = (redirect_uris: readonly string[]) => () =>
      Response.json({ client_id: "shared", redirect_uris }, { status: 201 });
    const listed = await registering([shared(["https://claude.ai/api/mcp/auth_callback"])], "read");
    expect(listed.outcome).toEqual({
      kind: "refused",
      reason: "the service only signs in to apps on its own list, and MiPi's address isn't on it",
    });
    expect((await registering([shared([BACK])], "read")).outcome).toMatchObject({
      kind: "registered",
    });
  });

  it("builds the link with S256 and the plug's resource, and asks for consent for a lasting sign-in", async () => {
    const link = async (scope?: string) => {
      const pkce = await newPkce();
      const url = authorizeUrl(
        {
          authorizationEndpoint: `${AS}/authorize?tenant=1`,
          resource: "https://mcp.service.example",
          ...(scope === undefined ? {} : { scope }),
        },
        { clientId: "c-1" },
        BACK,
        pkce,
      );
      expect(new URL(url).searchParams.get("state")).toBe(pkce.state);
      expect(new URL(url).searchParams.get("code_challenge")).toBe(pkce.challenge);
      expect(pkce.verifier.length).toBeGreaterThanOrEqual(43);
      return Object.fromEntries(new URL(url).searchParams);
    };
    expect(await link("openid offline_access read")).toMatchObject({
      tenant: "1",
      client_id: "c-1",
      redirect_uri: BACK,
      code_challenge_method: "S256",
      // As the service wrote it, with no slash added.
      resource: "https://mcp.service.example",
      scope: "openid offline_access read",
      prompt: "consent",
    });
    expect(await link("read")).not.toHaveProperty("prompt");
  });
});
