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
