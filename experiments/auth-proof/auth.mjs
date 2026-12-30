import { passkey } from "@better-auth/passkey";

export const origin = "https://owner.test";

// The harness supplies an out-of-band installer capability and a private
// reset delivery callback. Neither is exposed as a public auth route.
export function install({
  betterAuth,
  database,
  secret,
  installer,
  reserve,
  deliver,
  closeSockets,
  password,
}) {
  const options = {
    baseURL: origin,
    secret,
    database,
    plugins: [
      passkey({
        rpID: "owner.test",
        origin,
        authenticatorSelection: { userVerification: "required" },
      }),
    ],
    emailAndPassword: {
      enabled: true,
      password,
      disableSignUp: true,
      revokeSessionsOnPasswordReset: true,
      sendResetPassword: async ({ token }) => deliver(token),
    },
    session: { cookieCache: { enabled: false } },
  };
  const auth = betterAuth(options);
  const allowed = new Set([
    "GET /get-session",
    "POST /sign-in/email",
    "POST /sign-out",
    "POST /reset-password",
    "GET /passkey/generate-register-options",
    "GET /passkey/generate-authenticate-options",
    "POST /passkey/verify-registration",
    "POST /passkey/verify-authentication",
  ]);
  return {
    auth,
    async handle(request, accessVerified = true) {
      const url = new URL(request.url);
      const path = url.pathname.slice("/api/auth".length);
      if (
        !accessVerified ||
        url.origin !== origin ||
        !url.pathname.startsWith("/api/auth/") ||
        (request.method !== "GET" && request.headers.get("origin") !== origin) ||
        (request.headers.has("origin") && request.headers.get("origin") !== origin)
      )
        return new Response(null, { status: 403 });
      if (request.method === "POST" && path === "/sign-up/email") {
        if (request.headers.get("x-installer") !== installer)
          return new Response(null, { status: 403 });
        // Reserve before the first await. Interrupted claims fail closed.
        if (!reserve()) return new Response(null, { status: 409 });
        return betterAuth({
          ...options,
          emailAndPassword: { ...options.emailAndPassword, disableSignUp: false },
        }).handler(request);
      }
      if (!allowed.has(request.method + " " + path)) return new Response(null, { status: 404 });
      const session =
        path === "/sign-out" ? await auth.api.getSession({ headers: request.headers }) : null;
      const response = await auth.handler(request);
      if (response.ok && session) closeSockets(session.session.id);
      if (response.ok && path === "/reset-password") closeSockets();
      return response;
    },
  };
}
