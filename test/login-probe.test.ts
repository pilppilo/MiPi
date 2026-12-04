import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { probeEdxLogin, type ProbeFetch } from "../src/worker/login-probe.ts";
import worker from "../src/worker/index.ts";

const TOKEN = "csrf-secret-value-1234567890";

/** A fake edX: the CSRF step, then the login answered by `login`. Records what was sent. */
function edx(login: (request: Request, body: string) => Response) {
  const sent: { url: string; headers: Headers; body: string }[] = [];
  const fetcher: ProbeFetch = async (request) => {
    const body =
      request.method === "POST" ? new TextDecoder().decode(await request.arrayBuffer()) : "";
    sent.push({ url: request.url, headers: request.headers, body });
    if (request.url.endsWith("/csrf/api/v1/token")) {
      const headers = new Headers({ "Content-Type": "application/json" });
      headers.append("Set-Cookie", `csrftoken=${TOKEN}; Path=/; Secure`);
      return new Response(JSON.stringify({ csrfToken: TOKEN }), { headers });
    }
    return login(request, body);
  };
  return { fetcher, sent };
}

describe("edX login probe (MIPI-106)", () => {
  it("sends the CSRF token back and reads a wrong-password answer as reachable", async () => {
    const { fetcher, sent } = edx(() => {
      const headers = new Headers({ "Content-Type": "application/json" });
      headers.append("Set-Cookie", "edx-session=should-not-show; Path=/");
      return new Response(
        JSON.stringify({
          success: false,
          value: "Email or password is incorrect.",
          error_code: "incorrect-email-or-password",
        }),
        { status: 400, headers },
      );
    });
    const report = await probeEdxLogin(fetcher);

    expect(report.verdict).toMatch(/^Reachable: .*incorrect-email-or-password.*status 400/);
    const login = sent[1]!;
    expect(login.url).toBe("https://courses.edx.org/api/user/v2/account/login_session/");
    expect(login.headers.get("X-CSRFToken")).toBe(TOKEN);
    expect(login.headers.get("Cookie")).toBe(`csrftoken=${TOKEN}`);
    const form = new URLSearchParams(login.body);
    expect(form.get("email_or_username")).toMatch(/^mipi-probe-[0-9a-f]{12}@example\.invalid$/);
    const password = form.get("password")!;

    expect(report.steps.map(({ cookieNames }) => cookieNames)).toEqual([
      ["csrftoken"],
      ["edx-session"],
    ]);
    const shown = JSON.stringify(report);
    for (const value of [TOKEN, password, "should-not-show"]) expect(shown).not.toContain(value);
  });

  it("reads a Cloudflare challenge as blocked", async () => {
    const { fetcher } = edx(
      () =>
        new Response("<html><title>Just a moment...</title>challenge-platform</html>", {
          status: 403,
          headers: { "Content-Type": "text/html", "cf-mitigated": "challenge" },
        }),
    );
    const report = await probeEdxLogin(fetcher);
    expect(report.verdict).toMatch(/^Blocked: "login"/);
    expect(report.steps[1]).toMatchObject({
      status: 403,
      cfMitigated: "challenge",
      htmlTitle: "Just a moment...",
    });
  });

  it("stops before the login when no CSRF token comes back", async () => {
    const report = await probeEdxLogin(async () => new Response("nope", { status: 503 }));
    expect(report.steps).toHaveLength(1);
    expect(report.verdict).toMatch(/^Inconclusive: no CSRF token/);
  });

  it("reports a network error without throwing", async () => {
    const report = await probeEdxLogin(async () => {
      throw new Error("connection reset");
    });
    expect(report.steps[0]).toMatchObject({ status: null, error: "connection reset" });
  });

  it("is an admin route", async () => {
    const response = await worker.fetch(
      new Request("https://example.com/api/admin/probe/edx-login", { method: "POST" }),
      env as Env,
    );
    expect(response.status).toBe(401);
  });
});
