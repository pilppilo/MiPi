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
 * run. An allowed call runs on the owner's own turns and reminders, whatever private data the chat holds (MIPI-233); on a
 * turn the relay or another bot started, the private-data lock can still hold or refuse it.
 */
export type ToolPermission = "allow" | "ask" | "block";
/** A plug's default, for every tool it has no setting for (one the service adds later too). */
export type PlugPermission = "ask" | "allow";

/**
 * Where a plug's answers stand against the private-data lock (MIPI-154). `outside`: a third party; what it says is
 * locked to it. `mine`: one of the owner's own services; what it says may go to the owner's other services set to
 * `mine`. `public`: public results only; what it says isn't private data at all. It decides turns the relay or another
 * bot started, and why an Ask first card asks; a tool the owner set to Allow runs on their own turns either way (MIPI-233).
 */
export type PlugTrust = "outside" | "mine" | "public";
export const PLUG_TRUSTS: readonly PlugTrust[] = ["outside", "mine", "public"];

/** A plug's trust: absent (every plug saved before MIPI-154) reads as outside. */
export const trustOf = (plug: { readonly trust?: PlugTrust | undefined }): PlugTrust =>
  // Stored data a newer build may have written: a value this build doesn't know reads as outside.
  plug.trust !== undefined && PLUG_TRUSTS.includes(plug.trust) ? plug.trust : "outside";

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
  /** Where its answers stand against the private-data lock (MIPI-154). Absent: outside. Only the owner sets it. */
  readonly trust?: PlugTrust;
  readonly createdAt: number;
  readonly updatedAt: number;
};

/** What the owner sees of a plug: its settings and its tools' state, never a value. */
export type PlugView = PlugConfig & {
  readonly host: string;
  readonly toolCount: number;
  /** Its kept tools by what they're set to now, counted by the server (MIPI-154). */
  readonly toolCounts: ToolCounts;
  readonly fetchedAt?: number;
  readonly protocolVersion?: string;
  /** For a plug that signs in with OAuth: whether it is signed in. */
  readonly oauth?: PlugOAuthStatus;
};

/** How many of a plug's kept tools are set to each choice, by their own setting or the plug's default. */
export type ToolCounts = { readonly allowed: number; readonly ask: number; readonly block: number };

/** A tool's setting: its own, or the plug's default. A server's hints never count. */
export const toolSettingOf = (
  plug: {
    readonly permission: PlugPermission;
    readonly toolPermissions: Record<string, ToolPermission>;
  },
  tool: string,
): ToolPermission =>
  Object.hasOwn(plug.toolPermissions, tool) ? plug.toolPermissions[tool]! : plug.permission;

/** The counts for a plug's tools, as `GET /api/plugs` sends them. */
export function countTools(
  plug: {
    readonly permission: PlugPermission;
    readonly toolPermissions: Record<string, ToolPermission>;
  },
  tools: readonly { readonly name: string }[],
): ToolCounts {
  let allowed = 0;
  let ask = 0;
  let block = 0;
  for (const { name } of tools) {
    const setting = toolSettingOf(plug, name);
    if (setting === "allow") allowed += 1;
    else if (setting === "ask") ask += 1;
    else block += 1;
  }
  return { allowed, ask, block };
}

/**
 * A plug's row in Settings: its permissions in a few words, never counting a blocked tool as allowed (MIPI-154). A
 * plug with no tools kept yet shows its default.
 */
export function permissionSummary(plug: {
  readonly permission: PlugPermission;
  readonly toolCounts: ToolCounts;
}): string {
  const { allowed, ask, block } = plug.toolCounts;
  if (allowed + ask + block === 0) return plug.permission === "allow" ? "Allowed" : "Ask first";
  if (allowed === 0 && ask === 0) return "Blocked";
  if (ask === 0) return "Allowed";
  if (allowed === 0) return "Ask first";
  return plug.permission === "allow"
    ? `Allowed · ${ask} ask first`
    : `Ask first · ${allowed} allowed`;
}

/** A plug's trust as a badge on its row: "Yours", "Public", or nothing for an outside service. */
export function trustBadge(trust: PlugTrust): string | undefined {
  switch (trust) {
    case "mine":
      return "Yours";
    case "public":
      return "Public";
    case "outside":
      return undefined;
    default: {
      const _: never = trust;
      return undefined;
    }
  }
}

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
  issuer: "The sign-in came back from a different server than the one it started at.",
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

/** A static header a directory entry needs besides its secret (Plane's workspace slug). */
export type PlugDirectoryHeader = {
  readonly name: string;
  /** What goes in it, as the owner reads it: never a value to send as is. */
  readonly placeholder: string;
  readonly hint?: string;
};

/**
 * A well-known MCP service in MiPi's built-in directory (MIPI-144): where it is and how it signs in from chat. The
 * directory itself lives in the plugs extension; this is only its shape on the wire.
 */
export type PlugDirectoryEntry = {
  /** A stable lowercase slug, such as `github`. */
  readonly id: string;
  readonly name: string;
  /** Lowercase search terms besides the name. */
  readonly aliases: readonly string[];
  /** Its official Streamable HTTP address. */
  readonly url: string;
  /** How it signs in cleanly from chat. */
  readonly auth: "none" | "oauth" | "secret";
  readonly requiredHeaders?: readonly PlugDirectoryHeader[];
  /** For a `secret` entry: which header the key goes in, and what key. */
  readonly secretHint?: string;
  readonly description: string;
  readonly docsUrl: string;
  /** The trust Settings suggests for it (MIPI-154): only a note, never set for the owner. */
  readonly suggestedTrust?: PlugTrust;
  /**
   * Its tools that write somewhere others can read (a public GitHub comment): Settings offers to set them to Ask first
   * when the owner trusts the plug or lets new tools run, and when a refresh brings one in.
   */
  readonly publicWriteTools?: readonly string[];
  /**
   * Its tools, or values of a tool's `action` or `method`, that only read although their names don't say so (MIPI-199).
   * MiPi's own list: a service's read-only label never counts.
   */
  readonly readTools?: readonly string[];
};

/** The directory entry a plug's address belongs to: the same host. */
export function directoryEntryFor(
  directory: readonly PlugDirectoryEntry[],
  url: string,
): PlugDirectoryEntry | undefined {
  const host = URL.parse(url)?.hostname.toLowerCase();
  return host === undefined
    ? undefined
    : directory.find((entry) => URL.parse(entry.url)?.hostname.toLowerCase() === host);
}

/** `GET /api/plugs`. */
export type PlugsList = {
  readonly plugs: readonly PlugView[];
  readonly secrets: readonly PlugSecretChoice[];
  /** The built-in directory, for Settings' quick add (MIPI-144). */
  readonly directory: readonly PlugDirectoryEntry[];
};

/** `POST /api/plugs`, and `PATCH /api/plugs/:id` with any of these. */
export type PlugInput = {
  readonly name: string;
  readonly url: string;
  readonly auth: PlugAuth;
  readonly bots: readonly number[];
  readonly permission?: PlugPermission;
  readonly toolPermissions?: Record<string, ToolPermission>;
  /** Only from Settings: no bot tool sets it (MIPI-154). */
  readonly trust?: PlugTrust;
};

/** A tool as Settings lists it. */
export type PlugToolSummary = { readonly name: string; readonly description: string };

/** A tool a refresh found changed (slice 3): what changed, and whether it runs without asking now. */
export type PlugToolChange = {
  readonly name: string;
  /** Its description before and after, when that changed (each cut to `MAX_SHOWN_DESCRIPTION`). */
  readonly description?: { readonly before: string; readonly after: string };
  /** Whether its input schema (the arguments it takes) changed. */
  readonly schemaChanged: boolean;
  /** It is set to Allow, by its own setting or the plug's default: it would run changed without a card. */
  readonly allowed: boolean;
};

/** The most of a description a refresh's review shows. */
export const MAX_SHOWN_DESCRIPTION = 500;

/** What a refresh found, against the tools kept before. */
type RefreshDiff = {
  /**
   * New tools, with their descriptions, whether the plug's default would allow them, and whether the directory names
   * them as writing somewhere public (MIPI-154).
   */
  readonly added: readonly (PlugToolSummary & {
    readonly allowed: boolean;
    readonly publicWrite?: true;
  })[];
  readonly removed: readonly string[];
  readonly changed: readonly PlugToolChange[];
  readonly unchanged: number;
  /** Tools the server listed that MiPi couldn't keep (no usable name, too large a schema, or past the cap). */
  readonly dropped: number;
  /** The server had more pages of tools than MiPi reads in one refresh: the tools past them are left out. */
  readonly more: boolean;
  readonly protocolVersion: string;
  /** The tools as they are kept after this answer: the new list, or for a review, the list it would keep. */
  readonly tools: readonly PlugToolSummary[];
};

/**
 * `POST /api/plugs/:id/refresh` and `…/refresh/accept`. A first refresh keeps what it finds (`saved`), as does an
 * accepted review. A later refresh that finds nothing new only notes when it looked (`unchanged`). One that finds tools
 * added, removed or changed keeps nothing yet (`review`): the owner accepts or discards it with its token.
 */
export type PlugRefresh =
  | ({ readonly kind: "saved" } & RefreshDiff)
  | ({ readonly kind: "unchanged" } & RefreshDiff)
  | ({
      readonly kind: "review";
      /** Single use, for this plug at this address and with these tools only. */
      readonly previewToken: string;
      readonly expiresAt: number;
    } & RefreshDiff);

/** What `…/refresh/accept` answers: the tools kept, and the tool settings as they stand after it. */
export type PlugRefreshAccepted = Extract<PlugRefresh, { kind: "saved" }> & {
  readonly toolPermissions: Record<string, ToolPermission>;
};

/** `POST /api/plugs/:id/refresh/accept`. */
export type PlugRefreshAccept = {
  readonly previewToken: string;
  /** Set each changed tool that was allowed back to Ask first. */
  readonly askChanged?: boolean;
  /** Set each new allowed tool that writes somewhere public to Ask first (MIPI-154). */
  readonly askPublicWrite?: boolean;
};
