// Cloudflare Access as an outer layer around MiPi's own sign-in (MDIST-8). It only ever takes away: the owner needs a
// valid Access login and a MiPi session, and an Access login alone opens nothing. The one thing it lets past sign-in is
// the deploy service token, on the backup and restore calls. Tokens are checked by the application's own code.
import { authenticate } from "../../src/worker/auth.ts";

/** Access is on with all of these, and off with none. */
const REQUIRED = ["ACCESS_TEAM_DOMAIN", "ACCESS_AUD", "ACCESS_OWNER_EMAIL"];
const SERVICE = "ACCESS_SERVICE_CLIENT_ID";

/**
 * Who Access says is asking. `unattended`: the call is one a script may make with no owner signed in. `off` and `owner`
 * still need a MiPi session; `service` doesn't; `refused` carries the status and the reason.
 */
export async function outer(request, env, unattended = false) {
  const isSet = (name) => (env[name] ?? "").trim() !== "";
  if (![...REQUIRED, SERVICE].some(isSet)) return { kind: "off" };
  // The application takes Access for off unless the team and the audience are both set. Here that would drop the outer
  // layer without a word, so a half-set one refuses everything.
  const missing = REQUIRED.filter((name) => !isSet(name));
  if (missing.length > 0)
    return { kind: "refused", status: 500, reason: `Access needs ${missing.join(", ")}` };
  const user = await authenticate(request, env, "web");
  if (user.kind === "owner") return { kind: "owner" };
  if (unattended && (await authenticate(request, env, "admin")).kind === "admin")
    return { kind: "service" };
  return user;
}
