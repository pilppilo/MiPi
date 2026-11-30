/** `fetchNoRedirect` (MIPI-92): what it asks of fetch is valid in workerd, and every redirect is refused unread. */
import { describe, expect, it } from "vitest";
import { fetchNoRedirect, isRedirect, RedirectRefused } from "../src/lib/fetch-no-redirect.ts";

describe("fetchNoRedirect", () => {
  it("asks for manual redirects, which a real Workers Request accepts", async () => {
    // The bug: workerd throws on `redirect: "error"`. Building a real Request proves the init is valid here.
    expect(() => new Request("https://a.example/", { redirect: "error" })).toThrow();
    const seen: Request[] = [];
    const response = await fetchNoRedirect(
      "https://a.example/models",
      { headers: { Authorization: "Bearer k" } },
      async (input, init) => {
        seen.push(new Request(input, init));
        return new Response("ok");
      },
    );
    expect(await response.text()).toBe("ok");
    expect(seen[0]!.redirect).toBe("manual");
    expect(seen[0]!.headers.get("Authorization")).toBe("Bearer k");
  });

  it("overrides a redirect mode a caller passes", async () => {
    let redirect: string | undefined;
    await fetchNoRedirect("https://a.example/", { redirect: "follow" }, async (_input, init) => {
      redirect = init?.redirect;
      return new Response("");
    });
    expect(redirect).toBe("manual");
  });

  for (const status of [301, 302, 303, 307, 308]) {
    it(`refuses a ${status} with its body cancelled, echoing nothing`, async () => {
      let cancelled = false;
      const body = new ReadableStream({
        cancel: () => {
          cancelled = true;
        },
      });
      const error = await fetchNoRedirect(
        "https://a.example/",
        {},
        async () =>
          new Response(body, { status, headers: { Location: "https://evil.example/?key=secret" } }),
      ).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(RedirectRefused);
      expect((error as RedirectRefused).status).toBe(status);
      expect((error as Error).message).not.toContain("evil.example");
      expect(cancelled).toBe(true);
    });
  }

  it("passes other answers through, errors included", () => {
    expect(isRedirect(new Response("", { status: 200 }))).toBe(false);
    expect(isRedirect(new Response("", { status: 404 }))).toBe(false);
    expect(isRedirect(new Response(null, { status: 304 }))).toBe(true);
  });
});
