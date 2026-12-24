/**
 * Settings → Computers over HTTP (MIPI-153 Milestone 3), mounted through core's extension routes (MIPI-140) under
 * `/api/computers`, behind the owner's normal sign-in: never the `/v1` paths Access bypasses for the PCs. The owner
 * turns computers on or pauses them, pairs a PC, sets its roots, checks, revokes and removes it, and reads what
 * happened there (`GET /audit`): the same calls as the
 * headless admin API (`admin.ts`), so the two never drift. Which bots may use a PC is core's per-bot toggle
 * (`conversation.configure`'s `toolGroups`), never set here.
 *
 * Core already checked the sign-in, the same-origin rule and the body size; `admin.ts` checks the request's shape.
 */
import type {
  ExtensionRouteContext,
  ExtensionRouteRegistration,
  ExtensionRouteRequest,
} from "../../../agent/routes.ts";
import { cleanName, ComputersRuntime } from "./relay.ts";
import { hashSecret, normalizeCode, relayKeyProblem } from "./tokens.ts";

/** The extension's name, which is also its gateway's owner (`Connectors.gateway`). */
export const COMPUTERS_OWNER = "computers";
export const COMPUTERS_ROUTE_PREFIX = "/api/computers";

const json = (body: unknown, status = 200): Response =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

export const computersRoutes: ExtensionRouteRegistration = {
  prefix: COMPUTERS_ROUTE_PREFIX,
  // A pair, a roots list or a switch: a few short fields.
  maxBodyBytes: 32 * 1024,
  async handler(request: ExtensionRouteRequest, context: ExtensionRouteContext) {
    const runtime = context.connectors?.gateway(COMPUTERS_OWNER);
    if (!(runtime instanceof ComputersRuntime)) {
      return json({ error: "Computers aren't running on this MiPi right now" }, 503);
    }
    let body: unknown;
    if (request.body !== undefined && request.body.length > 0) {
      try {
        body = JSON.parse(new TextDecoder().decode(request.body));
      } catch {
        return json({ error: "The body must be JSON" }, 400);
      }
    }
    if (
      request.method === "POST" &&
      (request.subpath === "/device/preview" || request.subpath === "/device/approve")
    ) {
      return deviceDecision(runtime, body, request.subpath === "/device/approve");
    }
    const { origin, search } = new URL(request.url);
    const { status, body: reply } = await runtime.admin({
      method: request.method,
      subpath: request.subpath,
      query: search,
      body,
      origin,
    });
    return json(reply, status);
  },
};

/** Device joins are approved only through the owner-signed-in Settings route. */
async function deviceDecision(runtime: ComputersRuntime, body: unknown, approve: boolean) {
  const fields = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  const code = typeof fields.code === "string" ? normalizeCode(fields.code) : "";
  if (!/^[0-9A-HJKMNP-TV-Z]{8}$/.test(code)) {
    return json({ error: "Enter the short code shown on the computer." }, 400);
  }
  const problem = relayKeyProblem(await runtime.key());
  if (problem !== undefined) return json({ error: problem }, 409);
  const hash = await hashSecret(code);
  if (!runtime.enabled()) {
    return json({ error: "Turn Computers on before pairing." }, 409);
  }
  const id = runtime.store.pendingDevice(hash, Date.now());
  if (id === undefined)
    return json({ error: "This code has expired or was already approved." }, 404);
  const existing = runtime.store.computer(id);
  const kind = existing === undefined ? "new" : "repair";
  if (!approve) {
    return json({ id, kind, ...(existing === undefined ? {} : { name: existing.name }) });
  }
  if (fields.id !== id || fields.kind !== kind) {
    return json({ error: "This pairing request changed. Review the code again." }, 409);
  }
  const name = kind === "new" ? cleanName(fields.name) : undefined;
  if (kind === "new" && fields.name !== undefined && name === undefined) {
    return json({ error: "Enter a computer name or leave it blank." }, 400);
  }
  runtime.store.approveDevice(hash, name ?? null);
  return json({ approved: true });
}
