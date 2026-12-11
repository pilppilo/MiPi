import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  applySetCookie,
  bare,
  type CdpCookie,
  changedSince,
  cookiesFor,
  domainMatches,
  guardrailRefusal,
  HOST_PATTERN,
  pathMatches,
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
