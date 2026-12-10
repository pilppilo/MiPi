/**
 * Plugs' shapes on the wire (MIPI-139): what `/api/plugs` sends and takes, shared by the extension's routes and the
 * web door's Settings → Plugs page. No Pi imports, no door: the client may import it.
 */

export type PlugAuth =
  | { readonly kind: "none" }
  | {
      readonly kind: "secret";
      readonly secretId: string;
      /** Headers that aren't secret, sent with every request (a workspace slug). */
      readonly staticHeaders?: Record<string, string>;
    }
  | {
      /**
       * OAuth 2.1 (slice 2): the owner signs in from Settings in their own browser. `secretId` names the Vault item
       * holding the tokens, set only by the sign-in's return (never sent by a client); absent until the first sign-in.
       */
      readonly kind: "oauth";
      readonly secretId?: string;
      /** A client the owner registered with the service by hand, for a server without dynamic registration. */
      readonly manualClientId?: string;
    };

/** An OAuth plug's sign-in, as Settings shows it: never a token or a client secret. */
export type PlugOAuthStatus = {
  readonly status: "connected" | "needs-sign-in" | "needs-reconnect";
  readonly scopes?: readonly string[];
  /** Whether the client was registered dynamically, or typed in by the owner. */
  readonly dcr?: boolean;
};

/**
 * What a call to one tool does, as in Claude's MCP settings: run without asking, ask the owner each time, or never
 * run. Even an allowed call asks while the chat holds private data from another site (the egress lock, MIPI-119).
 */
export type ToolPermission = "allow" | "ask" | "block";
/** A plug's default, for every tool it has no setting for (one the service adds later too). */
export type PlugPermission = "ask" | "allow";

export type PlugConfig = {
  readonly id: string;
  readonly name: string;
  readonly url: string;
  readonly auth: PlugAuth;
  /** The bots that may use it: MiPi by default. A cobot uses its bot's. */
  readonly bots: number[];
  /** The default for its tools. */
  readonly permission: PlugPermission;
  /** Per tool, by name: overrides the default. */
  readonly toolPermissions: Record<string, ToolPermission>;
  readonly createdAt: number;
  readonly updatedAt: number;
};

/** What the owner sees of a plug: its settings and its tools' state, never a value. */
export type PlugView = PlugConfig & {
  readonly host: string;
  readonly toolCount: number;
  readonly fetchedAt?: number;
  readonly protocolVersion?: string;
  /** For a plug that signs in with OAuth: whether it is signed in. */
  readonly oauth?: PlugOAuthStatus;
};

/** `POST /api/plugs/:id/oauth/start`: where the browser goes to sign in. */
export type PlugOAuthStart = { readonly authorizeUrl: string };

/**
 * Why an OAuth sign-in's return failed, as `?oauth=error&reason=` carries it back to Settings: MiPi's own codes, never
 * the service's text.
 */
export const PLUG_OAUTH_ERRORS = {
  denied: "The service said no, or the sign-in was cancelled.",
  expired: "The sign-in took too long or was already used. Try again.",
  moved: "The plug changed or was removed while you signed in.",
  exchange: "The service didn't hand over a sign-in MiPi can use.",
  vault: "The Vault couldn't keep the sign-in (is it locked?).",
} as const;
export type PlugOAuthError = keyof typeof PLUG_OAUTH_ERRORS;

/** A header secret a plug can sign in with, as the picker shows it. */
export type PlugSecretChoice = {
  readonly id: string;
  readonly name: string;
  readonly header: string;
  readonly hosts: readonly string[];
  readonly bots: readonly number[];
};

/** `GET /api/plugs`. */
export type PlugsList = {
  readonly plugs: readonly PlugView[];
  readonly secrets: readonly PlugSecretChoice[];
};

/** `POST /api/plugs`, and `PATCH /api/plugs/:id` with any of these. */
export type PlugInput = {
  readonly name: string;
  readonly url: string;
  readonly auth: PlugAuth;
  readonly bots: readonly number[];
  readonly permission?: PlugPermission;
  readonly toolPermissions?: Record<string, ToolPermission>;
};

/** A tool as Settings lists it. */
export type PlugToolSummary = { readonly name: string; readonly description: string };

/** `POST /api/plugs/:id/refresh`: what changed, and the tools kept. */
export type PlugRefresh = {
  readonly added: readonly string[];
  readonly removed: readonly string[];
  readonly changed: readonly string[];
  readonly unchanged: number;
  /** Tools the server listed that MiPi couldn't keep (no usable name, too large a schema, or past the cap). */
  readonly dropped: number;
  /** The server had more pages of tools than MiPi reads in one refresh: the tools past them are left out. */
  readonly more: boolean;
  readonly tools: readonly PlugToolSummary[];
  readonly protocolVersion: string;
};
