// Cloudflare Access as an outer layer around MiPi's own sign-in (MDIST-8). It only ever takes away: the owner needs a
// valid Access login and a MiPi session, and an Access login alone opens nothing. The one thing it lets past sign-in is
// the deploy service token, on the backup and restore calls. Logins are verified by the application's own code.
import { verifyAccessJwt, ACCESS_JWT_HEADER } from "../../src/worker/access.ts";
import { constantTimeEqual } from "../../src/worker/auth.ts";

/** Access is on with all of these, and off with none. */
const REQUIRED = ["ACCESS_TEAM_DOMAIN", "ACCESS_AUD", "ACCESS_OWNER_EMAIL"];
const SERVICE = "ACCESS_SERVICE_CLIENT_ID";
const refused = (status, reason) => ({ kind: "refused", status, reason });

/**
 * Who Access says is asking. `unattended`: the call is one a script may make with no owner signed in. `off` and `owner`
 * still need a MiPi session; `service` doesn't; `refused` carries the status and the reason. The login is verified once,
 * since a signature check costs CPU time that the Free plan is short of.
 */
export async function outer(request, env, unattended = false) {
  const setting = (name) => (env[name] ?? "").trim();
  if ([...REQUIRED, SERVICE].every((name) => setting(name) === "")) return { kind: "off" };
  // The application takes Access for off unless the team and the audience are both set. Here that would drop the outer
  // layer without a word, so a half-set one refuses everything.
  const missing = REQUIRED.filter((name) => setting(name) === "");
  if (missing.length > 0) return refused(500, `Access needs ${missing.join(", ")}`);

  const token = request.headers.get(ACCESS_JWT_HEADER);
  if (!token) return refused(401, "Sign in through Cloudflare Access");
  const result = await verifyAccessJwt(token, {
    teamDomain: setting("ACCESS_TEAM_DOMAIN"),
    aud: setting("ACCESS_AUD"),
  });
  if (!result.ok) return refused(401, result.reason);
  const { identity } = result;
  switch (identity.type) {
    case "user":
      return identity.email === setting("ACCESS_OWNER_EMAIL")
        ? { kind: "owner" }
        : refused(403, "Access identity is not the owner");
    case "service":
      if (!unattended) return refused(403, "A service token can only back up and restore");
      if (setting(SERVICE) === "") return refused(403, `${SERVICE} is not set`);
      return (await constantTimeEqual(identity.clientId, setting(SERVICE)))
        ? { kind: "service" }
        : refused(403, "Unknown service token");
    default:
      return refused(403, "Unknown identity");
  }
}
