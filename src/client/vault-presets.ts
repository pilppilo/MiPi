import type { SecretPolicy } from "../protocol.ts";

export const SECRET_AUTH_TYPES = {
  bearer: {
    label: "Bearer token",
    category: "token",
    inject: { header: "Authorization", template: "Bearer {}" },
  },
  "api-key": {
    label: "API key header",
    category: "api-key",
    inject: { header: "X-API-Key", template: "{}" },
  },
  custom: { label: "Custom header", category: "custom" },
  // MIPI-106: the value is the password; MiPi signs in with the form and sends the session's cookies.
  "site-login": {
    label: "Site login",
    category: "site-login",
    // As core stores it (`LOGIN_INJECT`): no `{}`, so a build from before site logins refuses the policy.
    inject: { header: "Cookie", template: "[site login session]" },
  },
} as const;

/** A site login's form fields when the owner leaves them blank. */
export const LOGIN_DEFAULTS = { usernameField: "username", passwordField: "password" } as const;

/** The login page MiPi loads first when none is given: `/login` on the site, at its port when not 443. */
export const defaultLoginPage = (host: string, port?: number | string): string =>
  `https://${host}${port === undefined || port === "" || Number(port) === 443 ? "" : `:${port}`}/login`;

/**
 * A site login's addresses from the form. With a form address and no CSRF token to read, a blank login page means
 * none: the form is POSTed directly. Otherwise a blank login page is the default one, and a blank form address is the
 * login page.
 */
/**
 * The login page and form address to keep when a login's site or port changes (MIPI-116 review): one still at the old
 * site's default is cleared, so `siteLoginAddresses` derives the new site's. One the owner set by hand is kept, and
 * the server refuses it if it isn't on the new site.
 */
export function movedLoginAddresses(input: {
  readonly page: string;
  readonly action: string;
  readonly from: { readonly host: string; readonly port: string } | undefined;
  readonly host: string;
  readonly port: string;
}): { readonly page: string; readonly action: string } {
  const { from } = input;
  if (from === undefined || (from.host === input.host && from.port === input.port)) {
    return { page: input.page, action: input.action };
  }
  const stale = defaultLoginPage(from.host, from.port);
  return {
    page: input.page.trim() === stale ? "" : input.page,
    action: input.action.trim() === stale ? "" : input.action,
  };
}

export function siteLoginAddresses(input: {
  readonly page: string;
  readonly action: string;
  readonly csrf: boolean;
  readonly host: string;
  readonly port: string;
}): { readonly page?: string; readonly action: string } {
  const action = input.action.trim();
  const given = input.page.trim();
  const page =
    given !== ""
      ? given
      : action === "" || input.csrf
        ? defaultLoginPage(input.host, input.port)
        : undefined;
  return { ...(page === undefined ? {} : { page }), action: action || page! };
}

type SecretPreset =
  | { readonly id: "generic"; readonly label: string }
  | {
      readonly id: "github" | "linear" | "cloudflare";
      readonly label: string;
      readonly type: "bearer" | "api-key";
      readonly host: string;
      readonly inject: SecretPolicy["inject"];
    };

export const SECRET_PRESETS: readonly SecretPreset[] = [
  { id: "generic", label: "Generic" },
  {
    id: "github",
    label: "GitHub",
    type: "bearer",
    host: "api.github.com",
    inject: SECRET_AUTH_TYPES.bearer.inject,
  },
  {
    id: "linear",
    label: "Linear",
    type: "api-key",
    host: "api.linear.app",
    inject: { header: "Authorization", template: "{}" },
  },
  {
    id: "cloudflare",
    label: "Cloudflare",
    type: "bearer",
    host: "api.cloudflare.com",
    inject: SECRET_AUTH_TYPES.bearer.inject,
  },
];

export const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
