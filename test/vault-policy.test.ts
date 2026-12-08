import { describe, expect, it } from "vitest";
import { checkLoginReadPaths, inReadPaths } from "../src/agent/vault-policy.ts";
import { MAX_LOGIN_REQUEST_PATHS } from "../src/protocol.ts";

describe("a login card's read paths (MIPI-119)", () => {
  it("keeps exact paths and segment prefixes, trims trailing slashes, and drops duplicates", () => {
    expect(checkLoginReadPaths(undefined)).toEqual({ ok: true, paths: undefined });
    expect(
      checkLoginReadPaths(["/inbox", "/inbox/", "/messages/*", "/a/b//", "/messages/*"]),
    ).toEqual({ ok: true, paths: ["/inbox", "/messages/*", "/a/b"] });
  });

  it.each([
    [[], "a list of 1 or more"],
    ["/inbox", "a list of 1 or more"],
    [[""], "each path must be text"],
    [[42], "each path must be text"],
    [["inbox"], "must start with /"],
    [["/"], "whole site"],
    [["/*"], "whole site"],
    [["//"], "whole site"],
    [["/inbox?folder=all"], "query or fragment"],
    [["/inbox#top"], "query or fragment"],
    [["/a/../b"], "dot segments"],
    [["/a/./b"], "dot segments"],
    [["/a%2Fb"], "encoded separators"],
    [["/a%5cb"], "encoded separators"],
    [["/%2e%2e/b"], "encoded separators"],
    [["/a\\b"], "backslashes"],
    [["/a b"], "spaces"],
    [["/a\tb"], "control characters"],
    [["/a*/b"], "* may only end a path"],
    [["/a/*/b"], "* may only end a path"],
    [["/a//b"], "empty path segments"],
    [["/" + "a".repeat(2048)], "2,048"],
    [Array.from({ length: MAX_LOGIN_REQUEST_PATHS + 1 }, (_, i) => `/p${i}`), "at most 8"],
  ])("refuses %j", (input, reason) => {
    const checked = checkLoginReadPaths(input);
    expect(checked.ok).toBe(false);
    if (!checked.ok) expect(checked.reason).toContain(reason);
  });

  it("matches an exact path only, and a prefix on whole segments", () => {
    const paths = ["/inbox", "/messages/*"];
    expect(inReadPaths("/inbox", paths)).toBe(true);
    expect(inReadPaths("/inbox/", paths)).toBe(false);
    expect(inReadPaths("/inbox/1", paths)).toBe(false);
    expect(inReadPaths("/messages", paths)).toBe(true);
    expect(inReadPaths("/messages/12/raw", paths)).toBe(true);
    expect(inReadPaths("/messages-export", paths)).toBe(false);
    expect(inReadPaths("/account/export", paths)).toBe(false);
  });
});
