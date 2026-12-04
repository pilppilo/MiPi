import type { BotSecretInfo, SecretPolicy } from "../protocol.ts";

export const SECRET_AUTH_TYPES_LIST = ["bearer", "api-key", "custom", "site-login"] as const;
export type SecretAuthType = (typeof SECRET_AUTH_TYPES_LIST)[number];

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

export function inferSecretType(item: BotSecretInfo): SecretAuthType {
  if (item.policy.login !== undefined) return "site-login";
  const { header, template } = item.policy.inject;
  if (header.toLowerCase() === "authorization" && template === "Bearer {}") return "bearer";
  if (template === "{}" && HEADER_NAME.test(header)) return "api-key";
  return "custom";
}

export function hasAdvancedPolicy(item: BotSecretInfo): boolean {
  const { port, paths, expiresAt, methods, login } = item.policy;
  if (login !== undefined) {
    const host = item.policy.hosts[0] ?? "";
    const page = login.page ?? "";
    return (
      port !== undefined ||
      Boolean(paths?.length) ||
      expiresAt !== undefined ||
      item.hint !== undefined ||
      methods.length !== 1 ||
      methods[0] !== "GET" ||
      page !== defaultLoginPage(host, port) ||
      login.action !== page ||
      login.usernameField !== LOGIN_DEFAULTS.usernameField ||
      login.passwordField !== LOGIN_DEFAULTS.passwordField ||
      login.csrf !== undefined ||
      login.sessionCookie !== undefined ||
      login.fields !== undefined
    );
  }
  return (
    port !== undefined ||
    Boolean(paths?.length) ||
    expiresAt !== undefined ||
    item.hint !== undefined ||
    methods.length !== 1 ||
    methods[0] !== "GET" ||
    inferSecretType(item) === "custom"
  );
}
