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
    };

/** Per plug: ask every call, allow the tools and argument values its rules name, or allow every tool. */
export type PlugPermission = "ask" | "allow-selected" | "allow-all";
/** For every plug: always ask, or use each plug's own permission. */
export type DefaultPermission = "ask" | "rules";

export type PlugAllowRule =
  | { readonly kind: "tool"; readonly tool: string }
  | {
      readonly kind: "arg";
      readonly tool: string;
      readonly argument: string;
      readonly values: string[];
    };

export type PlugConfig = {
  readonly id: string;
  readonly name: string;
  readonly url: string;
  readonly auth: PlugAuth;
  /** The bots that may use it: MiPi by default. A cobot uses its bot's. */
  readonly bots: number[];
  readonly permission: PlugPermission;
  readonly allowRules: PlugAllowRule[];
  readonly createdAt: number;
  readonly updatedAt: number;
};

/** What the owner sees of a plug: its settings and its tools' state, never a value. */
export type PlugView = PlugConfig & {
  readonly host: string;
  readonly toolCount: number;
  readonly fetchedAt?: number;
  readonly protocolVersion?: string;
};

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
  readonly defaultPermission: DefaultPermission;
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
  readonly tools: readonly PlugToolSummary[];
  readonly protocolVersion: string;
};
