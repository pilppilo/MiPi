import type { BotSecretInfo, SecretPolicy } from "../protocol.ts";

export const SECRET_AUTH_TYPES_LIST = ["bearer", "api-key", "custom"] as const;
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
} as const;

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
  const { header, template } = item.policy.inject;
  if (header.toLowerCase() === "authorization" && template === "Bearer {}") return "bearer";
  if (template === "{}" && HEADER_NAME.test(header)) return "api-key";
  return "custom";
}

export function hasAdvancedPolicy(item: BotSecretInfo): boolean {
  const { port, paths, expiresAt, methods } = item.policy;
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
