/** pi-ledger L25: pi-env's RFC 8628 device request and token grant, and its RFC 7009 revocation. */
import { readCapped } from "../../../lib/read-capped.ts";
import { SERVER_ID } from "./routes.ts";

export const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
export const DEVICE_TTL_SECONDS = 300;
export const DEVICE_INTERVAL_SECONDS = 5;
export const MAX_OAUTH_BODY_BYTES = 4096;

export async function oauthForm(request: Request): Promise<URLSearchParams | undefined> {
  const { bytes, cut } = await readCapped(new Response(request.body), MAX_OAUTH_BODY_BYTES);
  return cut ? undefined : new URLSearchParams(new TextDecoder().decode(bytes));
}

export function requestedComputer(form: URLSearchParams): string | undefined {
  const client = form.getAll("client_id");
  const scope = form.getAll("scope");
  const server = form.getAll("server_id");
  const id = server[0];
  if (
    client.length !== 1 ||
    client[0] !== "pi-env" ||
    scope.length !== 1 ||
    scope[0] !== "host offline_access" ||
    server.length !== 1 ||
    id === undefined ||
    !SERVER_ID.test(id)
  )
    return undefined;
  return id;
}

/** The token a revocation names, or undefined when it isn't pi-env's request: answered `400`, never as revoked. */
export function revokedToken(form: URLSearchParams): string | undefined {
  const client = form.getAll("client_id");
  const token = form.getAll("token");
  if (client.length !== 1 || client[0] !== "pi-env" || token.length !== 1) return undefined;
  return token[0] === "" ? undefined : token[0];
}
