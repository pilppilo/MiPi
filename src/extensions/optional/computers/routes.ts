/**
 * The relay's paths (MIPI-153), as `pi-env agent` calls them at its gateway's root: the token endpoint, the machine's
 * host socket and one channel socket per session, plus device authorization, revocation (`pi-env uninstall`) and the
 * installer scripts. Matched exactly, case-sensitively, on the raw path
 * (`new URL(request.url).pathname`, never decoded), so `%2F` inside an id stays encoded and matches nothing.
 *
 * pi-ledger L25: the paths of pi-env's relay protocol (`packages/env/docs/agent.md`, pi-env 1.11.0).
 */

/** A lowercase UUIDv4: the server id pi-env makes when it enrolls. Any other form is refused at the token endpoint. */
export const SERVER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/** A lowercase UUID: the channel id MiPi makes (`crypto.randomUUID`), which pi-env checks the same way. */
export const CONNECTION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const TOKEN_PATH = "/v1/oauth/token";
export const DEVICE_PATH = "/v1/oauth/device";
export const REVOKE_PATH = "/v1/oauth/revoke";

/** A path of the relay. */
export type RelayRoute =
  | { readonly kind: "token" }
  | { readonly kind: "device" }
  | { readonly kind: "revoke" }
  | { readonly kind: "install"; readonly os: "linux" | "windows" }
  | { readonly kind: "host"; readonly serverId: string }
  | { readonly kind: "channel"; readonly serverId: string; readonly connectionId: string };

/** The route a raw path names; undefined for every other path, which is a `404`. */
export function matchRoute(pathname: string): RelayRoute | undefined {
  if (pathname === TOKEN_PATH) return { kind: "token" };
  if (pathname === DEVICE_PATH) return { kind: "device" };
  if (pathname === REVOKE_PATH) return { kind: "revoke" };
  if (pathname === "/v1/pair/install.sh") return { kind: "install", os: "linux" };
  if (pathname === "/v1/pair/install.ps1") return { kind: "install", os: "windows" };
  const parts = pathname.split("/");
  if (parts[0] !== "" || parts[1] !== "v1" || parts[2] !== "servers") return undefined;
  const serverId = parts[3] ?? "";
  if (!SERVER_ID.test(serverId)) return undefined;
  if (parts.length === 5 && parts[4] === "connect") return { kind: "host", serverId };
  const connectionId = parts[5] ?? "";
  if (parts.length === 6 && parts[4] === "channels" && CONNECTION_ID.test(connectionId)) {
    return { kind: "channel", serverId, connectionId };
  }
  return undefined;
}
