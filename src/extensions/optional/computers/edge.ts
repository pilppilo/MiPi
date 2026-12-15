/**
 * The relay's edge (MIPI-153): runs in the Worker before any sign-in, since Cloudflare Access bypasses the relay's
 * paths (`v1/oauth/token` and `v1/servers`, docs/cloudflare-access.md). It matches the three paths exactly, refuses
 * everything else with `404`, and checks a socket's access token (signature, expiry, machine) before it wakes the
 * agent, which checks it again with the grant and the master switch (the edge can't read the switch: it lives in the
 * agent). With no `MIPI_VAULT_KEY`, which its signing key is derived from, the relay doesn't exist: `404` everywhere.
 */
import type { EdgeVerdict } from "../../../agent/gateways.ts";
import type { ReadEnv } from "../../../agent/pi/models.ts";
import { matchRoute } from "./routes.ts";
import { bearer, tokenKey, verifyAccess } from "./tokens.ts";
import { CHANNEL_PROTOCOL, HOST_PROTOCOL, upgradeRefusal } from "./relay.ts";

/** A token request is a short form; a longer declared body is refused before the agent wakes. */
const MAX_TOKEN_BODY_BYTES = 4096;

const answer = (body: unknown, status: number, headers?: HeadersInit): EdgeVerdict => ({
  kind: "answer",
  response: Response.json(body, { status, headers }),
});

export async function relayEdge(request: Request, readEnv: ReadEnv): Promise<EdgeVerdict> {
  const route = matchRoute(new URL(request.url).pathname);
  if (route === undefined) return answer({ error: "Not found" }, 404);
  const key = await tokenKey(readEnv);
  if (key.kind !== "key") return answer({ error: "Not found" }, 404);
  switch (route.kind) {
    case "token": {
      if (request.method !== "POST") {
        return answer({ error: "Method not allowed" }, 405, { Allow: "POST" });
      }
      const length = Number(request.headers.get("Content-Length") ?? "0");
      if (!Number.isFinite(length) || length > MAX_TOKEN_BODY_BYTES) {
        return answer({ error: "invalid_request" }, 413);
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
