import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  applySetCookie,
  bare,
  type CdpCookie,
  changedSince,
  cookiesFor,
  defaultPath,
  domainMatches,
  guardrailRefusal,
  HOST_PATTERN,
  locationOf,
  pathMatches,
  pickPage,
  sameSite,
  verdictOf,
} from "../src/worker/browser-spike.ts";
import { withSpikeToken } from "./spike.ts";

const cookie = (fields: Partial<CdpCookie> & Pick<CdpCookie, "name" | "domain">): CdpCookie => ({
  value: "v",
  path: "/",
  expires: -1,
  secure: true,
  ...fields,
});

describe("MIPI-118 spike: cookie matching (RFC 6265)", () => {
  it("keeps host-only cookies to their host and domain cookies to the domain and its subdomains", () => {
    expect(domainMatches({ domain: "www.example.com" }, "www.example.com")).toBe(true);
    expect(domainMatches({ domain: "www.example.com" }, "api.www.example.com")).toBe(false);
    expect(domainMatches({ domain: ".example.com" }, "example.com")).toBe(true);
    expect(domainMatches({ domain: ".example.com" }, "www.example.com")).toBe(true);
    expect(domainMatches({ domain: ".example.com" }, "badexample.com")).toBe(false);
    expect(domainMatches({ domain: ".accounts.google.com" }, "www.example.com")).toBe(false);
  });

  it("matches paths on segment boundaries", () => {
    expect(pathMatches("/", "/anything")).toBe(true);
    expect(pathMatches("/app", "/app")).toBe(true);
    expect(pathMatches("/app", "/app/settings")).toBe(true);
    expect(pathMatches("/app", "/apples")).toBe(false);
    expect(pathMatches("/app/", "/app/x")).toBe(true);
  });

  it("picks the cookies for one URL: domain, path, Secure and expiry", () => {
    const now = 1_000;
    const jar = [
      cookie({ name: "root", domain: ".example.com" }),
      cookie({ name: "api", domain: "www.example.com", path: "/api" }),
      cookie({ name: "old", domain: ".example.com", expires: 999 }),
      cookie({ name: "other", domain: "cdn.example.net" }),
    ];
    const names = (url: string) => cookiesFor(jar, new URL(url), now).map((c) => c.name);
    expect(names("https://www.example.com/api/me")).toEqual(["api", "root"]);
    expect(names("https://www.example.com/settings")).toEqual(["root"]);
    expect(names("http://www.example.com/settings")).toEqual([]);
  });

  it("applies Set-Cookie: replaces, adds with its domain and path, and removes on expiry", () => {
    const jar = [cookie({ name: "sid", domain: "www.example.com", value: "a" })];
    const url = new URL("https://www.example.com/login");
    applySetCookie(jar, ["sid=b; Path=/; Secure"], url, 1_000);
    applySetCookie(jar, ["pref=x; Domain=example.com; Path=/app"], url, 1_000);
    expect(jar.map((c) => [c.name, c.value, c.domain, c.path])).toEqual([
      ["sid", "b", "www.example.com", "/"],
      ["pref", "x", ".example.com", "/app"],
    ]);
    applySetCookie(jar, ["sid=gone; Max-Age=0"], url, 1_000);
    expect(jar.map((c) => c.name)).toEqual(["pref"]);
  });

  it("lowercases Domain, and ignores a Set-Cookie whose Domain doesn't cover the host", () => {
    const jar = [cookie({ name: "pref", domain: ".example.com", value: "a" })];
    const url = new URL("https://www.example.com/");
    applySetCookie(jar, ["pref=b; Domain=Example.COM"], url, 1_000);
    expect(jar.map((c) => [c.name, c.value, c.domain])).toEqual([["pref", "b", ".example.com"]]);
    applySetCookie(
      jar,
      ["sid=x; Domain=google.com", "sid2=y; Domain=api.www.example.com"],
      url,
      1_000,
    );
    expect(jar.map((c) => c.name)).toEqual(["pref"]);
  });

  it("reports cookies changed since the baseline, by digest", () => {
    const base = [{ name: "csrf", domain: "a.com", path: "/", digest: "1" }];
    expect(
      changedSince(base, [
        { name: "csrf", domain: "a.com", path: "/", digest: "1" },
        { name: "sid", domain: "a.com", path: "/", digest: "2" },
      ]).map((c) => c.name),
    ).toEqual(["sid"]);
    expect(
      changedSince(base, [{ name: "csrf", domain: "a.com", path: "/", digest: "9" }]).length,
    ).toBe(1);
  });

  it("drops query and fragment from addresses it reports, and checks guardrail hosts", () => {
    expect(bare("https://a.com/cb?code=secret#x")).toBe("https://a.com/cb");
    expect(HOST_PATTERN.test("*.reddit.com")).toBe(true);
    expect(HOST_PATTERN.test("accounts.google.com")).toBe(true);
    expect(HOST_PATTERN.test("https://a.com")).toBe(false);
    expect(HOST_PATTERN.test("*reddit.com")).toBe(false);
  });

  it("refuses guardrail hosts a fetch couldn't reach: IP literals, internal names, MiPi itself", () => {
    const own = "mipi-staging.example.workers.dev";
    expect(guardrailRefusal("*.reddit.com", own)).toBeUndefined();
    expect(guardrailRefusal("accounts.google.com", own)).toBeUndefined();
    for (const host of ["127.0.0.1", "169.254.169.254", "10.0.0.1", "printer.local", own]) {
      expect(guardrailRefusal(host, own), host).toBeDefined();
    }
    expect(guardrailRefusal("https://a.com", own)).toBe("not a host or *.host");
  });
});

describe("MIPI-118 spike: routes", () => {
  it("is behind the owner's sign-in", async () => {
    const response = await exports.default.fetch("https://example.com/api/spike/browser");
    expect(response.status).toBe(401);
    await response.body?.cancel();
  });

  it("does not exist outside staging", async () => {
    // The test Worker is the production lane: no Browser Run binding, `MIPI_ENV` production.
    for (const path of ["/api/spike/browser", "/api/spike/browser/limits"]) {
      const response = await exports.default.fetch(withSpikeToken(`https://example.com${path}`));
      expect(response.status, path).toBe(404);
      await response.body?.cancel();
    }
  });
});

describe("MIPI-118 spike: review 2 fixes", () => {
  const signedIn = { personNeeded: false, passwordForm: false, expectFound: null };

  it("reports a Cloudflare 403 challenge as challenged, not signed out", () => {
    expect(
      verdictOf({
        stopped: null,
        toLogin: false,
        status: 403,
        page: { ...signedIn, personNeeded: true },
      }),
    ).toBe("challenged (CAPTCHA, bot check or 2FA)");
    expect(verdictOf({ stopped: null, toLogin: false, status: 403, page: signedIn })).toBe(
      "signed out",
    );
    expect(
      verdictOf({
        stopped: null,
        toLogin: false,
        status: 200,
        page: { ...signedIn, expectFound: true },
      }),
    ).toBe("signed in");
    expect(
      verdictOf({
        stopped: "redirects to another host (a.com)",
        toLogin: false,
        status: 302,
        page: null,
      }),
    ).toBe("stopped: redirects to another host (a.com)");
    // A redirect to the login page is still signed out, even where MiPi stopped.
    expect(
      verdictOf({
        stopped: "redirects to another host (a.com)",
        toLogin: true,
        status: 302,
        page: null,
      }),
    ).toBe("signed out");
  });

  it("expires cookies with a very negative Max-Age or a pre-1970 Expires", () => {
    const url = new URL("https://www.example.com/");
    const jar = [cookie({ name: "a", domain: "www.example.com" })];
    applySetCookie(jar, ["a=x; Max-Age=-99999999999"], url, 1_000);
    expect(jar).toEqual([]);
    const jar2 = [cookie({ name: "b", domain: "www.example.com" })];
    applySetCookie(jar2, ["b=x; Expires=Wed, 31 Dec 1969 23:59:59 GMT"], url, 1_000);
    expect(jar2).toEqual([]);
  });

  it("lets Max-Age win over Expires and keeps '=' inside attribute values", () => {
    const url = new URL("https://www.example.com/");
    const jar: CdpCookie[] = [];
    applySetCookie(jar, ["s=1; Expires=Wed, 31 Dec 1969 23:59:59 GMT; Max-Age=60"], url, 1_000);
    expect(jar.map((c) => [c.name, c.expires])).toEqual([["s", 1_060]]);
    applySetCookie(jar, ["t=2; Path=/a=b"], url, 1_000);
    expect(jar.find((c) => c.name === "t")?.path).toBe("/a=b");
  });

  it("defaults a cookie's path to the request path's directory", () => {
    expect(defaultPath("/")).toBe("/");
    expect(defaultPath("/login")).toBe("/");
    expect(defaultPath("/app/login")).toBe("/app");
    const jar: CdpCookie[] = [];
    applySetCookie(jar, ["s=1"], new URL("https://www.example.com/app/login"), 1_000);
    expect(jar[0]?.path).toBe("/app");
  });

  it("follows apex ↔ www but not a jump to a separate sign-in host", () => {
    expect(sameSite("www.reddit.com", "reddit.com")).toBe(true);
    expect(sameSite("reddit.com", "www.reddit.com")).toBe(true);
    expect(sameSite("accounts.google.com", "reddit.com")).toBe(false);
    expect(sameSite("auth.kaneo.app", "cloud.kaneo.app")).toBe(false);
    // A subdomain sign-in host is not the site, even under the apex the owner started on.
    expect(sameSite("accounts.exa.ai", "exa.ai")).toBe(false);
    expect(sameSite("clerk.openrouter.ai", "openrouter.ai")).toBe(false);
    expect(sameSite("api.www.reddit.com", "reddit.com")).toBe(false);
  });

  it("refuses a wildcard that covers MiPi's own host", () => {
    const own = "mipi-staging.someone.workers.dev";
    expect(guardrailRefusal("*.someone.workers.dev", own)).toBe("it covers MiPi's own host");
    expect(guardrailRefusal("*.other.workers.dev", own)).toBeUndefined();
  });
});

describe("MIPI-118 spike: review 3 fixes", () => {
  it("treats an unfollowed 3xx as an error, not signed in", () => {
    expect(verdictOf({ stopped: null, toLogin: false, status: 302, page: null })).toBe("error");
    expect(
      verdictOf({
        stopped: null,
        toLogin: false,
        status: 304,
        page: { personNeeded: false, passwordForm: false, expectFound: null },
      }),
    ).toBe("error");
  });

  it("resolves a relative Location against the request, without query or fragment", () => {
    const base = "https://live.browser.run/ui/view?jwt=secret";
    const at = (location: string | null) =>
      locationOf(
        new Response(null, {
          status: 302,
          headers: location === null ? {} : { Location: location },
        }),
        base,
      );
    expect(at("/ui/login?next=x#y")).toBe("https://live.browser.run/ui/login");
    expect(at("https://other.example/a?b=c")).toBe("https://other.example/a");
    expect(at(null)).toBeNull();
  });
});

describe("MIPI-118 spike: live targets (review 4)", () => {
  const pages = [
    { id: "A", at: "https://www.reddit.com/login", context: "ctx" },
    { id: "B", at: "https://accounts.google.com/signin" },
  ];

  it("keeps the tab asked for while Chrome still lists it", () => {
    expect(pickPage(pages, "B")).toEqual({ page: pages[1], replaced: false });
  });

  it("falls back to the first live page for an id Chrome no longer has, and says so", () => {
    expect(pickPage(pages, "gone")).toEqual({ page: pages[0], replaced: true });
    expect(pickPage(pages, undefined)).toEqual({ page: pages[0], replaced: false });
    expect(pickPage([], "gone")).toEqual({ page: undefined, replaced: true });
  });
});
