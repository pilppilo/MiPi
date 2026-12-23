/**
 * The relay's edge (MIPI-153): runs in the Worker before any sign-in, since Cloudflare Access bypasses the relay's
 * paths (`v1/oauth`, `v1/servers` and `v1/pair`, docs/cloudflare-access.md). It matches the relay and install
 * paths exactly and checks a socket's access token (signature, expiry, machine) and a revocation's form before it wakes the
 * agent, which checks it again with the grant and the master switch (the edge can't read the switch: it lives in the
 * agent). With no `MIPI_VAULT_KEY`, which its signing key is derived from, the relay doesn't exist: `404` everywhere.
 */
import type { EdgeVerdict } from "../../../agent/gateways.ts";
import type { ReadEnv } from "../../../agent/pi/models.ts";
import { matchRoute } from "./routes.ts";
import { bearer, REFRESH_TOKEN, tokenKey, verifyAccess } from "./tokens.ts";
import { CHANNEL_PROTOCOL, HOST_PROTOCOL, json as relayJson, upgradeRefusal } from "./relay.ts";
import { MAX_OAUTH_BODY_BYTES, oauthForm, requestedComputer, revokedToken } from "./device.ts";
import { installScript } from "./install.ts";

const answer = (body: unknown, status: number, headers?: HeadersInit): EdgeVerdict => ({
  kind: "answer",
  response: relayJson(body, status, headers),
});

/** Passes a form the edge has read on to the agent. */
const forwardForm = (request: Request, form: URLSearchParams): EdgeVerdict => ({
  kind: "forward",
  request: new Request(request.url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  }),
});

export async function relayEdge(request: Request, readEnv: ReadEnv): Promise<EdgeVerdict> {
  const route = matchRoute(new URL(request.url).pathname);
  if (route === undefined) return answer({ error: "Not found" }, 404);
  const key = await tokenKey(readEnv);
  if (key.kind !== "key") return answer({ error: "Not found" }, 404);
  switch (route.kind) {
    case "install":
      return request.method === "GET"
        ? { kind: "answer", response: installScript(route.os, new URL(request.url).origin) }
        : answer({ error: "Method not allowed" }, 405, { Allow: "GET" });
    case "device":
    case "revoke":
    case "token": {
      if (request.method !== "POST") {
        return answer({ error: "Method not allowed" }, 405, { Allow: "POST" });
      }
      const length = Number(request.headers.get("Content-Length") ?? "0");
      if (!Number.isFinite(length) || length > MAX_OAUTH_BODY_BYTES) {
        return answer({ error: "invalid_request" }, 413);
      }
      if (route.kind === "device") {
        const form = await oauthForm(request);
        if (form === undefined) return answer({ error: "invalid_request" }, 413);
        if (requestedComputer(form) === undefined) {
          return answer(
            { error: "invalid_request", error_description: "Invalid device request." },
            400,
          );
        }
        return forwardForm(request, form);
      }
      if (route.kind === "revoke") {
        const form = await oauthForm(request);
        if (form === undefined) return answer({ error: "invalid_request" }, 413);
        const token = revokedToken(form);
        if (token === undefined) {
          return answer(
            { error: "invalid_request", error_description: "Invalid revocation request." },
            400,
          );
        }
        // Never one of MiPi's, so there is nothing to revoke: no need to wake the agent to say so.
        return REFRESH_TOKEN.test(token) ? forwardForm(request, form) : answer({}, 200);
      }
      return { kind: "forward" };
    }
    case "host":
    case "channel": {
      const refusal = upgradeRefusal(
        request,
        route.kind === "host" ? HOST_PROTOCOL : CHANNEL_PROTOCOL,
      );
      if (refusal !== undefined) return { kind: "answer", response: refusal };
      const token = bearer(request);
      const claims = token === undefined ? undefined : await verifyAccess(key.key, token);
      if (claims === undefined || claims.serverId !== route.serverId) {
        return answer({ error: { code: "invalid_token" } }, 401);
      }
      return { kind: "forward" };
    }
    default: {
      const _: never = route;
      return answer({ error: "Not found" }, 404);
    }
  }
}
