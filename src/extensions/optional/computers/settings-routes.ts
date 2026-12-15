/**
 * Settings → Computers over HTTP (MIPI-153 Milestone 3), mounted through core's extension routes (MIPI-140) under
 * `/api/computers`, behind the owner's normal sign-in: never the `/v1` paths Access bypasses for the PCs. The owner
 * turns computers on or pauses them, pairs a PC, sets its roots, checks, revokes and removes it: the same calls as the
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
import { ComputersRuntime } from "./relay.ts";

/** The extension's name, which is also its gateway's owner (`Connectors.gateway`). */
export const COMPUTERS_OWNER = "computers";
export const COMPUTERS_ROUTE_PREFIX = "/api/computers";

const json = (body: unknown, status = 200): Response => Response.json(body, { status });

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
    const { status, body: reply } = await runtime.admin({
      method: request.method,
      subpath: request.subpath,
      body,
      origin: new URL(request.url).origin,
    });
    return json(reply, status);
  },
};
