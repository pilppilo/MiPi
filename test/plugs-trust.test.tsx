/**
 * Plug trust (MIPI-154), the pure parts: the policy every plug call and list shares (`plugDecision`), how provenance
 * decides what may move (`entryGoes`, `crossHost`), the Vault's structured ask reasons, the card's reason precedence,
 * the server's tool counts and row labels, the publishing-tool resets, and Settings' confirm helpers. The same policy
 * run end to end through `plug_list` and `plug_call` is in `plugs.test.ts`.
 */
import { describe, expect, it } from "vitest";
import type { PrivateOriginEntry } from "../src/agent/egress-lock.ts";
import { type AskFacts, askReason, crossHost, entryGoes } from "../src/agent/vault-policy.ts";
import {
  needsTrustConfirm,
  plugRowValue,
  publicWriteAllowed,
  trustNote,
} from "../src/client/SettingsPlugsSection.tsx";
import { PLUG_DIRECTORY } from "../src/extensions/optional/plugs/directory.ts";
import { acceptedPermissions, diffTools } from "../src/extensions/optional/plugs/review.ts";
import {
  callTargetOf,
  firstReason,
  OWNER_SERVICE_GROUP,
  type PlugAskReason,
  plugDecision,
  plugOriginSource,
  turnOf,
  vaultReason,
} from "../src/extensions/optional/plugs/rules.ts";
import {
  countTools,
  directoryEntryFor,
  permissionSummary,
  type PlugConfig,
  type PlugView,
  trustBadge,
  trustOf,
} from "../src/lib/plugs.ts";

const plug = (id: string, host: string, overrides: Partial<PlugConfig> = {}): PlugConfig => ({
  id,
  name: id,
  url: `https://${host}/mcp`,
  auth: { kind: "secret", secretId: "sec_x" },
  bots: [1],
  permission: "allow",
  toolPermissions: {},
  createdAt: 0,
  updatedAt: 0,
  ...overrides,
});

const A = plug("plg_a", "a.example.com", { trust: "mine" });
const B = plug("plg_b", "b.example.com", { trust: "mine" });
const OUT = plug("plg_o", "o.example.com");

const facts = (
  entries: readonly PrivateOriginEntry[],
  turn: "owner" | "owner-automated" | "external" = "owner",
  untrustedRun = false,
): Pick<
  AskFacts,
  "untrustedRun" | "externalInput" | "nonOwnerInput" | "privateOrigins" | "privateOriginEntries"
> => ({
  untrustedRun,
  externalInput: turn === "external",
  nonOwnerInput: turn !== "owner",
  privateOrigins: [...new Set(entries.map(({ host }) => host))],
  privateOriginEntries: entries,
});

const fromMine = (source: PlugConfig): PrivateOriginEntry => ({
  host: new URL(source.url).hostname,
  sourceId: source.id,
  shareGroup: OWNER_SERVICE_GROUP,
});

describe("what a plug records, and what it may take (MIPI-154)", () => {
  it("records a mine plug in the group, an outside one locked, and a public or keyless one not at all", () => {
    expect(plugOriginSource(A)).toEqual({ sourceId: "plg_a", shareGroup: OWNER_SERVICE_GROUP });
    expect(plugOriginSource(OUT)).toEqual({ sourceId: "plg_o" });
    expect(plugOriginSource({ ...A, trust: "public" })).toBeUndefined();
    expect(plugOriginSource({ ...A, auth: { kind: "none" } })).toBeUndefined();
  });

  it("lets a mine plug take data only from sources still mine on the host they were recorded on", () => {
    const target = callTargetOf(B, [A, B, OUT]);
    expect(entryGoes(fromMine(A), "b.example.com", target)).toBe(true);
    // Recorded while A was outside: never in the group, whatever A is now.
    expect(entryGoes({ host: "a.example.com", sourceId: "plg_a" }, "b.example.com", target)).toBe(
      false,
    );
    // A Vault item on A's own host is never A's: locked to its host, even for A.
    expect(entryGoes({ host: "a.example.com" }, "a.example.com", callTargetOf(A, [A]))).toBe(false);
    // A downgraded, moved or removed source re-locks at once.
    for (const now of [
      [{ ...A, trust: "outside" as const }, B],
      [{ ...A, url: "https://elsewhere.example/mcp" }, B],
      [B],
    ]) {
      expect(entryGoes(fromMine(A), "b.example.com", callTargetOf(B, now))).toBe(false);
    }
    // An outside plug takes only its own data back.
    expect(
      entryGoes(
        { host: "o.example.com", sourceId: "plg_o" },
        "o.example.com",
        callTargetOf(OUT, []),
      ),
    ).toBe(true);
    expect(entryGoes(fromMine(A), "o.example.com", callTargetOf(OUT, [A, OUT]))).toBe(false);
  });

  it("keeps the old host rule for a call that names no source, and reads facts without entries as locked", () => {
    const held: Pick<AskFacts, "privateOrigins"> = { privateOrigins: ["a.example.com"] };
    expect(crossHost(held, "a.example.com")).toBe(false);
    expect(crossHost(held, "b.example.com")).toBe(true);
    expect(crossHost(held, "b.example.com", callTargetOf(B, [A, B]))).toBe(true);
  });
});

describe("the plug policy matrix (MIPI-154)", () => {
  const decide = (
    entries: readonly PrivateOriginEntry[],
    to: PlugConfig,
    turn: "owner" | "owner-automated" | "external",
    plugs: readonly PlugConfig[] = [A, B, OUT],
    tool = "work",
  ) => plugDecision({ plug: to, tool, plugs, facts: facts(entries, turn) });
  /** The same plug with its tools on Ask first, where the lock still gives the reason (MIPI-233). */
  const asking = (one: PlugConfig): PlugConfig => ({ ...one, permission: "ask" });

  it("lets data move between the owner's services, warns on an Ask first card before it goes out, and refuses an external turn", () => {
    expect(decide([], B, "external")).toEqual({ kind: "allow" });
    expect(decide([fromMine(A)], B, "owner")).toEqual({ kind: "allow" });
    expect(decide([fromMine(A)], B, "owner-automated")).toEqual({ kind: "allow" });
    expect(decide([fromMine(A)], B, "external")).toEqual({
      kind: "ask",
      reason: "external-turn",
      hosts: ["a.example.com"],
    });
    expect(decide([fromMine(A)], asking(OUT), "owner")).toEqual({
      kind: "ask",
      reason: "data-going-outside",
      hosts: ["a.example.com"],
    });
    expect(
      decide([fromMine(A)], asking({ ...OUT, trust: "public" }), "owner-automated"),
    ).toMatchObject({
      reason: "data-going-outside",
    });
    expect(decide([fromMine(A)], OUT, "external")).toEqual({
      kind: "refuse",
      hosts: ["a.example.com"],
    });
  });

  it("runs an allowed tool on the owner's turns and reminders, whatever the chat holds (MIPI-233)", () => {
    const held: readonly PrivateOriginEntry[] = [
      { host: "computer:6ea90136" },
      { host: "vault.example.com" },
      { host: "o.example.com", sourceId: "plg_o" },
      fromMine(A),
    ];
    const keyless = plug("plg_k", "k.example.com", { auth: { kind: "none" } });
    for (const to of [B, OUT, { ...OUT, trust: "public" as const }, keyless]) {
      for (const turn of ["owner", "owner-automated"] as const) {
        expect(decide(held, to, turn), `${to.id} ${turn}`).toEqual({ kind: "allow" });
        expect(decide(held, asking(to), turn), `${to.id} ${turn}`).toMatchObject({ kind: "ask" });
        // The setting is the tool's own: Allow on another tool, or as the default, doesn't cover this one.
        const own = { ...to, toolPermissions: { work: "ask" as const } };
        expect(decide(held, own, turn), `${to.id} ${turn}`).toMatchObject({ kind: "ask" });
      }
      // The relay's and another bot's turns are as they were.
      expect(decide(held, to, "external"), to.id).toMatchObject({ kind: "refuse" });
    }
  });

  it("holds an allowed change on a bot's or the relay's turn once the chat read outside content (MIPI-201)", () => {
    const seen = (
      to: PlugConfig,
      turn: "owner" | "owner-automated" | "external",
      entries: readonly PrivateOriginEntry[] = [],
    ) => plugDecision({ plug: to, tool: "work", plugs: [A, B], facts: facts(entries, turn, true) });
    expect(seen(B, "external")).toEqual({
      kind: "ask",
      reason: "external-turn-outside-content",
      hosts: [],
    });
    // The owner's own turns and reminders run it, so "read this issue, then update it" doesn't wait.
    expect(seen(B, "owner")).toEqual({ kind: "allow" });
    expect(seen(B, "owner-automated")).toEqual({ kind: "allow" });
    // What asked, was refused or was blocked before still is, for the same reason.
    expect(seen({ ...B, permission: "ask" }, "external")).toMatchObject({
      reason: "tool-ask-first",
    });
    expect(seen({ ...B, permission: "block" }, "external")).toEqual({ kind: "block" });
    expect(seen(B, "external", [fromMine(A)])).toMatchObject({ reason: "external-turn" });
    expect(seen(B, "external", [{ host: "x.example" }])).toMatchObject({ kind: "refuse" });
  });

  it("says on an Ask first card when Vault, outside or legacy data would go to one of the owner's services", () => {
    for (const entry of [
      { host: "a.example.com" },
      { host: "o.example.com", sourceId: "plg_o" },
      { host: "a.example.com", sourceId: "plg_a" },
    ]) {
      expect(decide([entry], asking(B), "owner")).toMatchObject({
        kind: "ask",
        reason: "non-plug-source",
      });
      expect(decide([entry], asking(B), "owner-automated")).toMatchObject({
        reason: "non-plug-source",
      });
      expect(decide([entry], B, "external")).toMatchObject({ kind: "refuse" });
    }
    // A Vault item on A's own host doesn't go to A either; A's own answers do.
    expect(decide([{ host: "a.example.com" }], asking(A), "owner")).toMatchObject({
      reason: "non-plug-source",
    });
    expect(decide([{ host: "a.example.com", sourceId: "plg_a" }], A, "owner")).toEqual({
      kind: "allow",
    });
  });

  it("is not retroactive: trusting a plug later frees nothing, and untrusting it re-locks at once", () => {
    const recordedOutside = { host: "a.example.com", sourceId: "plg_a" };
    expect(decide([recordedOutside], asking(B), "owner")).toMatchObject({
      reason: "non-plug-source",
    });
    const untrusted = [{ ...A, trust: "outside" as const }, B];
    expect(decide([fromMine(A)], asking(B), "owner", untrusted)).toMatchObject({
      reason: "non-plug-source",
    });
    expect(decide([fromMine(A)], asking(B), "owner", [B])).toMatchObject({
      reason: "non-plug-source",
    });
  });

  it("calls the same outside plug back with only its own data, never on an external turn", () => {
    const own = { host: "o.example.com", sourceId: "plg_o" };
    expect(decide([own], OUT, "owner")).toEqual({ kind: "allow" });
    expect(decide([own], OUT, "owner-automated")).toEqual({ kind: "allow" });
    expect(decide([own], OUT, "external")).toMatchObject({ kind: "refuse" });
    // A Vault read on the same host isn't the plug's own data.
    expect(decide([own, { host: "o.example.com" }], asking(OUT), "owner")).toMatchObject({
      reason: "data-going-outside",
    });
  });

  it("puts Ask first after a security reason, and blocks before anything", () => {
    const ask = { ...B, toolPermissions: { work: "ask" as const } };
    expect(decide([], ask, "owner")).toMatchObject({ kind: "ask", reason: "tool-ask-first" });
    expect(decide([], ask, "external")).toMatchObject({ kind: "ask", reason: "tool-ask-first" });
    expect(decide([fromMine(A)], ask, "external", [A, ask])).toMatchObject({
      reason: "external-turn",
    });
    expect(decide([{ host: "a.example.com" }], ask, "owner")).toMatchObject({
      reason: "non-plug-source",
    });
    // The Vault's Always ask outranks Ask first and stands in for Allow; a security reason still outranks it.
    const always = (
      entries: readonly PrivateOriginEntry[],
      to: PlugConfig,
      turn: "owner" | "external",
    ) =>
      plugDecision({
        plug: to,
        tool: "work",
        plugs: [A, to],
        facts: facts(entries, turn),
        vaultAlwaysAsk: true,
      });
    expect(always([], B, "owner")).toMatchObject({ reason: "vault-always-ask" });
    expect(always([], ask, "owner")).toMatchObject({ reason: "vault-always-ask" });
    expect(always([{ host: "a.example.com" }], ask, "owner")).toMatchObject({
      reason: "non-plug-source",
    });
    // Allow skips the lock, never the secret's own setting (MIPI-233).
    expect(always([{ host: "a.example.com" }], B, "owner")).toMatchObject({
      reason: "vault-always-ask",
    });
    expect(always([{ host: "a.example.com" }], B, "external")).toMatchObject({ kind: "refuse" });
    const blocked = { ...B, toolPermissions: { work: "block" as const } };
    for (const turn of ["owner", "owner-automated", "external"] as const) {
      expect(decide([{ host: "x.example" }], blocked, turn)).toEqual({ kind: "block" });
    }
  });

  it("reads the turn from the facts, external first", () => {
    expect(turnOf({ externalInput: true, nonOwnerInput: true })).toBe("external");
    expect(turnOf({ externalInput: false, nonOwnerInput: true })).toBe("owner-automated");
    expect(turnOf({ externalInput: false, nonOwnerInput: false })).toBe("owner");
  });
});

describe("why a card asks (MIPI-154)", () => {
  it("keeps the more urgent reason, a security one above the Vault's and the tool's own", () => {
    const order: PlugAskReason[] = [
      "external-turn-outside-content",
      "data-going-outside",
      "non-plug-source",
      "vault-always-ask",
      "tool-ask-first",
    ];
    for (const [index, reason] of order.entries()) {
      for (const later of order.slice(index + 1)) {
        expect(firstReason(reason, later)).toBe(reason);
        expect(firstReason(later, reason)).toBe(reason);
      }
    }
  });

  it("maps the Vault's own reason, never stamping Always ask for another", () => {
    expect(vaultReason("always-ask")).toBe("vault-always-ask");
    expect(vaultReason("first-use")).toBe("vault-first-use");
    expect(vaultReason("shared-name")).toBe("vault-shared-name");
    expect(vaultReason("cross-host")).toBe("vault-cross-host");
    expect(vaultReason("not-allowlisted")).toBe("tool-ask-first");
  });

  it("gives the Vault's reason for a change and a read", () => {
    const clean: AskFacts = {
      untrustedRun: false,
      nonOwnerInput: false,
      externalInput: false,
      externalSources: [],
      automated: false,
      privateOrigins: [],
    };
    const host = "api.example.com";
    expect(askReason("approve", "change", clean, false, host, true)).toBe("always-ask");
    expect(askReason("auto", "change", clean, false, host, false)).toBe("not-allowlisted");
    expect(askReason("auto", "change", clean, false, host, true)).toBeUndefined();
    const held = { ...clean, privateOrigins: ["mail.example"] };
    // The owner's Allow stands over held data on their own turns and reminders, not on the relay's or a bot's (MIPI-233).
    expect(askReason("auto", "change", held, false, host, true)).toBeUndefined();
    const reminder = { ...held, nonOwnerInput: true, automated: true };
    expect(askReason("auto", "change", reminder, false, host, true)).toBeUndefined();
    const external = { ...held, nonOwnerInput: true, externalInput: true };
    expect(askReason("auto", "change", external, false, host, true)).toBe("cross-host");
    expect(askReason("approve", "change", held, false, host, true)).toBe("always-ask");
    expect(askReason("auto", "change", held, false, host, false)).toBe("not-allowlisted");
    // A read with the secret still asks: only a change the owner allowed skips the lock.
    expect(askReason("auto", "read", held, true, host, true)).toBe("cross-host");
    expect(askReason("first-use", "read", clean, false, host)).toBe("first-use");
    expect(askReason("first-use", "read", clean, true, host)).toBeUndefined();
    expect(askReason("auto", "read", { ...clean, untrustedRun: true }, false, host)).toBe(
      "untrusted-run",
    );
    expect(askReason("auto", "read", { ...clean, nonOwnerInput: true }, false, host)).toBe(
      "non-owner-input",
    );
    expect(askReason("auto", "read", { ...clean, automated: true }, false, host)).toBe("automated");
    // Shareable data the caller lets in doesn't make a change cross hosts.
    const mine: AskFacts = {
      ...clean,
      externalInput: true,
      privateOrigins: ["a.example.com"],
      privateOriginEntries: [fromMine(A)],
    };
    expect(
      askReason("auto", "change", mine, false, "b.example.com", true, callTargetOf(B, [A, B])),
    ).toBeUndefined();
  });
});

describe("honest labels and counts (MIPI-154)", () => {
  const view = (over: Partial<PlugView>): PlugView => ({
    ...plug("plg_v", "v.example.com"),
    host: "v.example.com",
    toolCount: 0,
    toolCounts: { allowed: 0, ask: 0, block: 0 },
    ...over,
  });

  it("counts every tool by its own setting or the default, never a blocked one as allowed", () => {
    const tools = [{ name: "a" }, { name: "b" }, { name: "c" }, { name: "d" }];
    expect(
      countTools({ permission: "allow", toolPermissions: { b: "ask", c: "block" } }, tools),
    ).toEqual({ allowed: 2, ask: 1, block: 1 });
    expect(countTools({ permission: "ask", toolPermissions: { a: "allow" } }, tools)).toEqual({
      allowed: 1,
      ask: 3,
      block: 0,
    });
  });

  it("sums a row up in a few words", () => {
    const summary = (permission: "ask" | "allow", allowed: number, ask: number, block = 0) =>
      permissionSummary({ permission, toolCounts: { allowed, ask, block } });
    expect(summary("allow", 0, 0)).toBe("Allowed");
    expect(summary("ask", 0, 0)).toBe("Ask first");
    expect(summary("allow", 3, 0, 2)).toBe("Allowed");
    expect(summary("allow", 3, 2)).toBe("Allowed · 2 ask first");
    expect(summary("ask", 1, 4)).toBe("Ask first · 1 allowed");
    expect(summary("allow", 0, 3, 1)).toBe("Ask first");
    expect(summary("allow", 0, 0, 3)).toBe("Blocked");
  });

  it("badges a row with its trust, after a sign-in that needs the owner", () => {
    expect(trustBadge("mine")).toBe("Yours");
    expect(trustBadge("public")).toBe("Public");
    expect(trustBadge("outside")).toBeUndefined();
    expect(
      plugRowValue(
        view({ trust: "mine", toolCount: 3, toolCounts: { allowed: 2, ask: 1, block: 0 } }),
      ),
    ).toBe("Yours · Allowed · 1 ask first");
    expect(plugRowValue(view({ trust: "public" }))).toBe("Public · Allowed");
    expect(plugRowValue(view({ permission: "ask" }))).toBe("Ask first");
    expect(
      plugRowValue(
        view({ trust: "mine", auth: { kind: "oauth" }, oauth: { status: "needs-sign-in" } }),
      ),
    ).toBe("Sign in");
  });

  it("reads a missing or unknown trust as outside", () => {
    expect(trustOf({})).toBe("outside");
    expect(trustOf({ trust: "partner" as never })).toBe("outside");
  });
});

describe("publishing tools and confirming trust (MIPI-154)", () => {
  const github = PLUG_DIRECTORY.find(({ id }) => id === "github")!;

  it("suggests a trust for the owner's usual services and names GitHub's publishing tools", () => {
    expect(directoryEntryFor(PLUG_DIRECTORY, "https://api.githubcopilot.com/mcp/x")).toBe(github);
    expect(github.suggestedTrust).toBe("mine");
    expect(github.publicWriteTools).toContain("add_issue_comment");
    expect(directoryEntryFor(PLUG_DIRECTORY, "https://mcp.exa.ai/mcp?login")?.suggestedTrust).toBe(
      "public",
    );
    expect(directoryEntryFor(PLUG_DIRECTORY, "https://unknown.example/mcp")).toBeUndefined();
    expect(trustNote(PLUG_DIRECTORY, github.url, "outside")).toContain("MiPi suggests My service");
    expect(trustNote(PLUG_DIRECTORY, github.url, "mine")).not.toContain("suggests");
    // It never promises a card an allowed tool doesn't show (MIPI-233).
    expect(trustNote(PLUG_DIRECTORY, github.url, "outside")).toContain(
      "A tool you set to Allow runs on your own turns and reminders whatever you choose here",
    );
  });

  it("flags a new publishing tool in a refresh and sets it to Ask first when the owner asks", () => {
    const tool = (name: string) => ({ name, description: name, inputSchema: "{}" });
    const settings = { permission: "allow" as const, toolPermissions: {} };
    const diff = diffTools(
      settings,
      [tool("get_issue")],
      [tool("get_issue"), tool("add_issue_comment"), tool("list_issues")],
      github.publicWriteTools,
    );
    expect(diff.added).toEqual([
      {
        name: "add_issue_comment",
        description: "add_issue_comment",
        allowed: true,
        publicWrite: true,
      },
      { name: "list_issues", description: "list_issues", allowed: true },
    ]);
    const kept = [tool("get_issue"), tool("add_issue_comment"), tool("list_issues")];
    expect(acceptedPermissions(settings, kept, [], false, diff.added)).toEqual({
      add_issue_comment: "ask",
    });
    expect(acceptedPermissions(settings, kept, [], false)).toEqual({});
    // A tool already on Ask first by default isn't flagged as allowed, so nothing to reset.
    const asking = diffTools(
      { permission: "ask", toolPermissions: {} },
      [],
      kept,
      github.publicWriteTools,
    );
    expect(
      acceptedPermissions(
        { permission: "ask", toolPermissions: {} },
        kept,
        [],
        false,
        asking.added,
      ),
    ).toEqual({});
  });

  it("confirms trusting a plug, or letting a trusted plug's new tools run, and offers its allowed publishing tools", () => {
    expect(needsTrustConfirm(undefined, { trust: "mine", permission: "ask" })).toBe(true);
    expect(needsTrustConfirm(undefined, { trust: "outside", permission: "allow" })).toBe(false);
    const trusted = { trust: "mine" as const, permission: "ask" as const };
    expect(needsTrustConfirm(trusted, { trust: "mine", permission: "ask" })).toBe(false);
    expect(needsTrustConfirm(trusted, { trust: "mine", permission: "allow" })).toBe(true);
    expect(needsTrustConfirm({ permission: "ask" }, { trust: "mine", permission: "ask" })).toBe(
      true,
    );
    expect(
      needsTrustConfirm(
        { trust: "mine", permission: "allow" },
        { trust: "public", permission: "allow" },
      ),
    ).toBe(false);
    const listed = [
      { name: "add_issue_comment", description: "" },
      { name: "create_issue", description: "" },
      { name: "get_issue", description: "" },
    ];
    expect(
      publicWriteAllowed(PLUG_DIRECTORY, github.url, listed, {
        permission: "allow",
        toolPermissions: { create_issue: "ask" },
      }),
    ).toEqual(["add_issue_comment"]);
    expect(
      publicWriteAllowed(PLUG_DIRECTORY, "https://unknown.example/mcp", listed, {
        permission: "allow",
        toolPermissions: {},
      }),
    ).toEqual([]);
  });
});
