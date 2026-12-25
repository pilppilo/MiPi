/**
 * The addresses a conversation has seen (MIPI-202): what the address rule in `permission.ts` goes by. While a chat holds
 * private data, a web address may be opened only if MiPi has already seen it, so a bot that a page steers can't put
 * that data into an address of its own making.
 *
 * Seen is what someone other than the bot gave: an address in the owner's own message or a reminder's instruction, or
 * in the result of a tool whose extension says it brings addresses in (`MipiExtension.addressTools`). The front page of
 * a site seen that way counts too. The bot's own text never counts, nor another bot's message: work handed over takes
 * along only those of its addresses that the sender had seen (`seenToCarry`).
 *
 * A service can hand back what the bot told it (`https://evil.example/?d=…` saved in an issue, then read again). So for
 * a tool that `answered`, a page the bot itself wrote into a call before it was seen doesn't count.
 *
 * Kept as short hashes, the newest `MAX_SEEN`, read in the same step-by-step way as the untrusted mark: each look reads
 * only the entries since the last. A plain reset clears them, as it clears the context they were in.
 *
 * Known limits. A page can offer many links, and which one is opened can leak a little. A service the bot may change
 * without asking (Allow) could be used to put an address together in several edits and read it back.
 *
 * Core code: it names no tool, door or extension.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import {
  addressesIn,
  addressesWritten,
  addressKeys,
  type NamedAddresses,
} from "../lib/web-address.ts";
import { parseScheduledInstruction, parseStamp, userInputText } from "../protocol.ts";
import { RAW_ENTRY_BATCH } from "./entry-pages.ts";
import {
  type ConversationId,
  type Cursor,
  defineDoc,
  type EntryId,
  type EntryRecord,
  type Extension,
  type RegistrySnapshot,
  type Tx,
  UserEntry,
} from "./pi/durable.ts";
import { ResetEntry } from "./pi/shared.ts";
import { CORE_EXTENSION_NAME } from "./untrusted.ts";

/**
 * How a tool's result brings addresses in. `found`: the tool itself reports only addresses it found (a search result, a
 * page). `answered`: a service wrote the result, and may repeat what the call gave it.
 */
export type AddressToolKind = "found" | "answered";

/** Where a composition's addresses come from. */
export type AddressSources = {
  readonly tools: ReadonlyMap<string, AddressToolKind>;
  /** The owner's name as their messages are stamped (`ownerName`): only an exact match is the owner's message. */
  readonly owner: string;
};

export const NO_ADDRESS_SOURCES: AddressSources = { tools: new Map(), owner: "" };

const bound = new WeakMap<Extension, AddressSources>();

/** Records the composition's address sources on its core extension (`composeAgent`), as `bindUntrustedTools` does. */
export function bindAddressSources(core: Extension, sources: AddressSources): void {
  bound.set(core, sources);
}

/** The address sources of the agent a registry belongs to; none if it bound none, so nothing counts as seen. */
export function addressSourcesOf(registry: Pick<RegistrySnapshot, "extension">): AddressSources {
  const core = registry.extension(CORE_EXTENSION_NAME);
  return (core === undefined ? undefined : bound.get(core)) ?? NO_ADDRESS_SOURCES;
}

/** The most hashes kept, newest last. An address takes up to three: itself, without its fragment, its front page. */
export const MAX_SEEN = 4_000;
/** The most pages the bot wrote that are remembered. Past it no service's answer counts, until a plain reset. */
export const MAX_WRITTEN = 2_000;
/** The most hashes kept from other bots' messages. */
const MAX_CARRIED = 500;

type SeenAddressesState = {
  scannedTo?: number;
  /** Hashes of `addressKeys`, newest last. */
  seen: string[];
  /** Hashes of the pages (host and path) the bot wrote into a call before they were seen. */
  written?: string[];
  writtenFull?: true;
  /** What came with other bots' messages: a hash, and the newest entry then, so only a later reset clears it. */
  carried?: [hash: string, at: number][];
};

export const SeenAddresses = defineDoc<SeenAddressesState>({
  kind: "app.seen-addresses",
  version: 1,
  scope: "conversation",
  history: "latest",
  // A fork reads its own visible history on its first look, as with `UntrustedMark`. What another bot's message brought
  // along isn't in it, so there the fork is told to search for the address again.
  fork: "initial",
  initial: () => ({ seen: [] }),
  checkpointWhen: () => true,
});

/** 64 bits, which is plenty: a match would have to be found by the bot, for data only the bot has. */
const hashOf = (key: string): string =>
  btoa(
    String.fromCharCode(...sha256(new TextEncoder().encode(key.normalize("NFC"))).subarray(0, 8)),
  ).slice(0, 11);

const hashesOf = (url: URL): string[] => {
  const { exact, page, home } = addressKeys(url);
  return [...new Set([exact, page, home])].map(hashOf);
};

/** The newest `max` of a set in insertion order. */
const newest = (hashes: ReadonlySet<string>, max: number): string[] => [...hashes].slice(-max);

/** What the owner wrote in an entry: their message, or the instruction of a reminder. Neither for any other sender. */
function ownersText(entry: EntryRecord, owner: string): string | undefined {
  if (!UserEntry.is(entry)) return undefined;
  const message = entry.model?.[0];
  if (message?.role !== "user") return undefined;
  const { text, stamp } = parseStamp(userInputText(message.content));
  // A reminder's instruction is the owner's own, or was approved word for word where the chat held private data.
  if (stamp === undefined) return parseScheduledInstruction(text);
  return stamp.speaker === owner ? text : undefined;
}

type Known = {
  readonly has: (hash: string) => boolean;
};

/** Reads the entries written since the last look. Writes only when something moved. */
async function current(
  tx: Tx,
  conversationId: ConversationId,
  sources: AddressSources,
): Promise<Known> {
  const doc = await tx.doc(SeenAddresses, conversationId);
  const seen = new Set(doc.seen);
  const written = new Set(doc.written ?? []);
  let writtenFull = doc.writtenFull === true;
  let carried = (doc.carried ?? []).map(([hash, at]): [string, number] => [hash, at]);
  let brought = new Set(carried.map(([hash]) => hash));
  let scannedTo = doc.scannedTo;
  const add = (url: URL): void => {
    for (const hash of hashesOf(url)) {
      // Seen again: it moves to the newest.
      seen.delete(hash);
      seen.add(hash);
    }
  };
  const query =
    scannedTo === undefined
      ? { conversationId, order: "ascending" as const }
      : { conversationId, minEntryId: (scannedTo + 1) as EntryId, order: "ascending" as const };
  let cursor: Cursor | undefined;
  do {
    const page = await tx.scanEntries(query, RAW_ENTRY_BATCH, cursor);
    for (const entry of page.items) {
      const id = Number(entry.id);
      scannedTo = id;
      // A plain reset starts a fresh context; a handoff carries text the model wrote, so it keeps them.
      if (ResetEntry.is(entry) && entry.model === undefined) {
        seen.clear();
        written.clear();
        writtenFull = false;
        carried = carried.filter(([, at]) => at >= id);
        brought = new Set(carried.map(([hash]) => hash));
        continue;
      }
      const owners = ownersText(entry, sources.owner);
      if (owners !== undefined) {
        for (const { url } of addressesIn(owners, { bareHosts: true })) add(url);
        continue;
      }
      for (const message of entry.model ?? []) {
        if (message.role === "assistant") {
          for (const part of message.content) {
            // What a `found` tool is given never comes back as its result.
            if (part.type !== "toolCall" || sources.tools.get(part.name) === "found") continue;
            const known = (key: string) => seen.has(hashOf(key)) || brought.has(hashOf(key));
            for (const url of addressesWritten(part.arguments)) {
              const { exact, path, home, site } = addressKeys(url);
              if (known(exact)) continue;
              // The host itself is the bot's own too: a service may answer with just a link's site, or its icon.
              if (site !== undefined && !known(home)) written.add(hashOf(site));
              written.add(hashOf(path));
            }
          }
          writtenFull ||= written.size > MAX_WRITTEN;
        } else if (message.role === "toolResult" && !message.isError) {
          // An error can repeat the call's arguments, so it never counts.
          const kind = sources.tools.get(message.toolName);
          if (kind === undefined || (kind === "answered" && writtenFull)) continue;
          const text = message.content
            .flatMap((part) => (part.type === "text" ? [part.text] : []))
            .join("\n");
          for (const { url } of addressesIn(text)) {
            if (kind === "answered") {
              const { path, site } = addressKeys(url);
              if (written.has(hashOf(path))) continue;
              if (site !== undefined && written.has(hashOf(site))) continue;
            }
            add(url);
          }
        }
      }
      if (seen.size > 2 * MAX_SEEN) {
        const kept = newest(seen, MAX_SEEN);
        seen.clear();
        for (const hash of kept) seen.add(hash);
      }
    }
    cursor = page.next;
  } while (cursor !== undefined);
  const kept = newest(seen, MAX_SEEN);
  if (scannedTo !== doc.scannedTo && scannedTo !== undefined) {
    doc.scannedTo = scannedTo;
    if (JSON.stringify(kept) !== JSON.stringify(doc.seen)) doc.seen = kept;
    const pages = writtenFull ? [] : [...written];
    if (JSON.stringify(pages) !== JSON.stringify(doc.written ?? [])) doc.written = pages;
    if (writtenFull) doc.writtenFull = true;
    else delete doc.writtenFull;
    if (carried.length !== (doc.carried ?? []).length) doc.carried = carried;
  }
  const known = new Set([...kept, ...carried.map(([hash]) => hash)]);
  return { has: (hash) => known.has(hash) };
}

/** Whether every address a call names is one this conversation has seen. */
export async function allSeen(
  tx: Tx,
  conversationId: ConversationId,
  sources: AddressSources,
  named: NamedAddresses,
): Promise<boolean> {
  if (named.unclear) return false;
  if (named.urls.length === 0) return true;
  const known = await current(tx, conversationId, sources);
  return named.urls.every((url) => known.has(hashOf(addressKeys(url).exact)));
}

/** What a message to another bot takes along: the addresses in its text that this conversation has seen, as hashes. */
export async function seenToCarry(
  tx: Tx,
  conversationId: ConversationId,
  sources: AddressSources,
  text: string,
): Promise<{ readonly seenAddresses?: readonly string[] }> {
  const urls = addressesIn(text, { bareHosts: true }).map(({ url }) => url);
  if (urls.length === 0) return {};
  const known = await current(tx, conversationId, sources);
  const hashes = new Set(
    urls
      .filter((url) => known.has(hashOf(addressKeys(url).exact)))
      .flatMap((url) => hashesOf(url).filter(known.has)),
  );
  return hashes.size === 0 ? {} : { seenAddresses: [...hashes] };
}

/** The addresses in a text MiPi put together from tools' answers (`held-actions.ts`), as hashes for `mergeSeen`. */
export const seenIn = (text: string): string[] => [
  ...new Set(addressesIn(text).flatMap(({ url }) => hashesOf(url))),
];

/**
 * Takes in what a bot's message brought along, in the commit that admits it and before its first table write. Read back
 * from storage, so checked.
 */
export async function mergeSeen(
  tx: Tx,
  conversationId: ConversationId,
  hashes: readonly unknown[] | undefined,
): Promise<void> {
  const given = Array.isArray(hashes)
    ? hashes.filter((hash): hash is string => typeof hash === "string")
    : [];
  if (given.length === 0) return;
  const last = await tx.scanEntries({ conversationId, order: "descending" }, 1, undefined);
  const at = Number(last.items[0]?.id ?? 0);
  const doc = await tx.doc(SeenAddresses, conversationId);
  const held = (doc.carried ?? []).filter(([hash]) => !given.includes(hash));
  doc.carried = [
    ...held.map(([hash, then]): [string, number] => [hash, then]),
    ...given.map((hash): [string, number] => [hash, at]),
  ].slice(-MAX_CARRIED);
}
