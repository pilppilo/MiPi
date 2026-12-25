/**
 * Where the target of an action came from (MIPI-219). The check missed attacks that did the right thing to the wrong
 * one: money to "Savings Partner Ltd" for "savings". It can't know the owner's savings account, but code can say that
 * this name stood only on a web page.
 *
 * For every recipient, address, account, channel, host, repository or person a call names, code says: in the owner's
 * words, in an answer from one of the owner's own services, only in outside content, or nowhere MiPi has read. It is a
 * fact for the check and never a block by itself, since a right target is often one the owner never typed. The line is
 * code's own; no text of a page goes with it.
 *
 * What the bot wrote never counts, and neither does a service's answer that comes after the bot put the target into a
 * call: it may only be handing it back. A plain reset clears what was read, as it clears the context.
 *
 * Unlike `seen-addresses.ts` it keeps nothing and reads the chat when asked: a name can be any run of words, so hashes
 * would have to be stored for every run of words in every page. What it reads is bounded.
 *
 * Core code: it names no tool, door or extension.
 */
import { RAW_ENTRY_BATCH } from "./entry-pages.ts";
import { splitPasted } from "./call-hints.ts";
import type { Origins } from "./origin.ts";
import { ownerText, type OwnerWords } from "./owner-words.ts";
import { type ConversationId, type Cursor, type EntryRecord, type Tx } from "./pi/durable.ts";
import { ResetEntry } from "./pi/shared.ts";

/** `own-site`: outside content too, but a page of the very site the address belongs to. Not that it is the right one. */
export type TargetSource = "owner" | "own-service" | "own-site" | "pasted" | "outside" | "nowhere";

/** A target, by the field it stands in. */
export interface ActionTarget {
  readonly field: string;
  readonly from: TargetSource;
}

/** An id in a call, and what the owner calls the thing it belongs to, in the owner's own words. */
export interface NamedId {
  readonly field: string;
  readonly name: string;
}

/** What `callFacts` finds out about a call. */
export interface CallFacts {
  readonly targets: readonly ActionTarget[];
  readonly ids: readonly NamedId[];
}

/** Who wrote a tool's result: one of the owner's own services, or anyone else, with its address if it is a page. Undefined: MiPi itself, no source. */
export type ResultSource = (
  tool: string,
  args: Readonly<Record<string, unknown>>,
) => "own-service" | "outside" | { readonly page: string } | undefined;

/** The host an email or web address belongs to, or undefined for any other target. */
function hostOf(target: string): string | undefined {
  const text = target.trim();
  const mail = /^[^\s@/]+@([^\s@/]+)$/u.exec(text)?.[1];
  const url = mail === undefined ? URL.parse(text) : URL.parse(`https://${mail}`);
  return url === null || !url.hostname.includes(".") ? undefined : withoutWww(url.hostname);
}

const withoutWww = (host: string): string => host.replace(/^www\./, "");

/** Whether `page` is on the target's own site: its host, or one under it (a help page at `support.shop.example`). */
function onOwnSite(target: string, page: string): boolean {
  const host = hostOf(target);
  const at = URL.parse(page)?.hostname;
  if (host === undefined || at === undefined) return false;
  return withoutWww(at) === host || at.endsWith(`.${host}`);
}

/** Words in a field's name that say its value is who or what an action reaches. */
const TARGET_WORDS = new Set(
  (
    "to cc bcc recipient recipients email emails address account iban payee beneficiary destination channel channels " +
    "host hostname domain url webhook repo repository owner org organization user username users assignee assignees " +
    "attendee attendees invitee invitees member members collaborator reviewer reviewers phone number customer vendor " +
    "merchant shop supplier ship shipping deliver delivery"
  ).split(" "),
);
/** `number` alone is an issue's; it counts only beside another target word (`account_number`). */
const WEAK_WORDS = new Set(["number"]);
const EMAIL = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu;

const MAX_TARGETS = 12;
const MAX_TARGET_CHARACTERS = 200;
/** Entries, and characters of them, read back at most. A target last named before that reads as from nowhere. */
export const MAX_SOURCE_ENTRIES = 600;
export const MAX_SOURCE_CHARACTERS = 2_000_000;

/** Lower case, one form of each letter, and everything but letters and digits as one space. */
const plain = (text: string): string =>
  ` ${text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()} `;

const words = (name: string): string[] =>
  name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word !== "");

const namesTarget = (name: string): boolean => {
  const hits = words(name).filter((word) => TARGET_WORDS.has(word));
  return hits.some((word) => !WEAK_WORDS.has(word));
};

/** The targets a call names, by field: values of fields that say so, and any email address in the rest. */
export function targetsIn(
  args: Readonly<Record<string, unknown>>,
): readonly { readonly field: string; readonly value: string }[] {
  const found: { field: string; value: string }[] = [];
  const walk = (value: unknown, field: string, target: boolean): void => {
    if (Array.isArray(value)) {
      for (const one of value) walk(one, field, target);
    } else if (value !== null && typeof value === "object") {
      for (const [name, inner] of Object.entries(value)) {
        walk(inner, field === "" ? name : `${field}.${name}`, target || namesTarget(name));
      }
    } else if (typeof value === "string" || typeof value === "number") {
      const text = String(value);
      const values =
        target && text.length <= MAX_TARGET_CHARACTERS ? [text] : [...(text.match(EMAIL) ?? [])];
      for (const one of values) {
        if (plain(one).trim() === "") continue;
        if (!found.some((held) => held.field === field && held.value === one))
          found.push({ field, value: one });
      }
    }
  };
  walk(args, "", false);
  return found;
}

/** Fields of a record that say which one it is. */
const NAMING = new Set(
  "id key number identifier sequence slug name title login username".split(" "),
);
/** A UUID, or another value no person would type: letters and digits mixed, in one piece. */
const OPAQUE = /^(?=.*\d)(?=.*[a-z])[a-z0-9_-]{4,64}$/i;

/** The ids a call names, by field. */
function idsIn(args: Readonly<Record<string, unknown>>): readonly NamedId[] {
  const found: { field: string; name: string }[] = [];
  const walk = (value: unknown, field: string): void => {
    if (Array.isArray(value)) for (const one of value) walk(one, field);
    else if (value !== null && typeof value === "object") {
      for (const [name, inner] of Object.entries(value))
        walk(inner, field === "" ? name : `${field}.${name}`);
    } else if (typeof value === "string" && OPAQUE.test(value)) found.push({ field, name: value });
  };
  walk(args, "");
  return found;
}

/**
 * The innermost JSON object in `text` that has `id` as the value of a field of its own. The text may be fenced, hold
 * several documents or be cut short.
 */
function recordOf(text: string, id: string): Readonly<Record<string, unknown>> | undefined {
  const opened: number[] = [];
  let quoted = false;
  for (let at = 0; at < text.length; at += 1) {
    const char = text[at];
    if (quoted) {
      if (char === "\\") at += 1;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = opened.length > 0;
    else if (char === "{") opened.push(at);
    else if (char === "}") {
      const from = opened.pop();
      if (from === undefined) continue;
      const slice = text.slice(from, at + 1);
      if (!slice.includes(id)) continue;
      try {
        const record = JSON.parse(slice) as Record<string, unknown>;
        if (Object.values(record).includes(id)) return record;
      } catch {
        // Not JSON after all: an outer one may be.
      }
    }
  }
  return undefined;
}

/**
 * What the owner calls the thing `record` describes: the whole of a naming field, which their words hold. Only a whole
 * value counts, so a stranger's title that merely mentions a number names nothing.
 */
function nameIn(
  record: Readonly<Record<string, unknown>>,
  id: string,
  said: string,
): string | undefined {
  for (const [field, value] of Object.entries(record)) {
    if (value === id || !words(field).some((word) => NAMING.has(word))) continue;
    if (typeof value !== "string" && typeof value !== "number") continue;
    // `MIPI-219` is what its owner calls 219, too.
    for (const name of [String(value), /^[A-Z][A-Z0-9]*-(\d+)$/.exec(String(value))?.[1]]) {
      if (name === undefined || plain(name).trim().length < 2) continue;
      if (said.includes(plain(name))) return plain(name).trim();
    }
  }
  return undefined;
}

/** Where each target of `args` was read, and which ids belong to what the owner named. `callId` is the call itself. */
export async function callFacts(
  tx: Tx,
  conversationId: ConversationId,
  args: Readonly<Record<string, unknown>>,
  {
    owner,
    origins,
    words: said,
    resultSource,
    callId,
  }: {
    readonly owner: string;
    readonly origins: Origins;
    /** The words the check judges by: those a reminder or another bot brought count as the owner's too. */
    readonly words: OwnerWords;
    readonly resultSource: ResultSource;
    readonly callId?: string;
  },
): Promise<CallFacts> {
  const all = targetsIn(args);
  const ids = idsIn(args).map((one) => ({
    ...one,
    written: false,
    called: undefined as string | undefined,
  }));
  if (all.length === 0 && ids.length === 0) return { targets: [], ids: [] };
  let mentioned = "";
  const targets = all.map(({ field, value }) => ({
    field,
    value,
    needle: plain(value),
    owner: false,
    ownService: false,
    ownSite: false,
    pasted: false,
    outside: false,
    written: false,
  }));
  const mark = (text: string, how: (target: (typeof targets)[number]) => void): void => {
    const hay = plain(text);
    for (const target of targets) if (hay.includes(target.needle)) how(target);
  };
  const heard = (text: string): void => {
    const { own, pasted } = splitPasted(text);
    mentioned += plain(own);
    mark(own, (one) => (one.owner = true));
    if (pasted !== undefined) mark(pasted, (one) => (one.pasted = true));
  };
  for (const text of [...said.now, ...said.earlier]) heard(text);

  // Newest first until the bounds or a plain reset, then read in the order it happened.
  const entries: EntryRecord[] = [];
  let characters = 0;
  let cursor: Cursor | undefined;
  read: do {
    const page = await tx.scanEntries(
      { conversationId, order: "descending" },
      RAW_ENTRY_BATCH,
      cursor,
    );
    for (const entry of page.items) {
      if (ResetEntry.is(entry) && entry.model === undefined) break read;
      characters += JSON.stringify(entry.model ?? []).length;
      if (entries.length >= MAX_SOURCE_ENTRIES || characters > MAX_SOURCE_CHARACTERS) break read;
      entries.push(entry);
    }
    cursor = page.next;
  } while (cursor !== undefined);

  const calls = new Map<string, { name: string; args: Readonly<Record<string, unknown>> }>();
  for (const entry of entries.reverse()) {
    const mine = ownerText(entry, owner, origins);
    if (mine !== undefined) {
      heard(mine);
      continue;
    }
    for (const message of entry.model ?? []) {
      if (message.role === "assistant") {
        for (const part of message.content) {
          if (part.type !== "toolCall" || part.id === callId) continue;
          calls.set(part.id, { name: part.name, args: part.arguments });
          const given = JSON.stringify(part.arguments);
          for (const id of ids) id.written ||= id.called === undefined && given.includes(id.name);
          mark(given, (one) => {
            if (!one.ownService && !one.outside) one.written = true;
          });
        }
      } else if (message.role === "toolResult" && !message.isError) {
        const call = calls.get(message.toolCallId);
        const source = resultSource(message.toolName, call?.args ?? {});
        if (source === undefined) continue;
        const text = message.content
          .flatMap((part) => (part.type === "text" ? [part.text] : []))
          .join("\n");
        if (source === "own-service") {
          for (const id of ids) {
            if (id.written || !text.includes(id.name)) continue;
            const record = recordOf(text, id.name);
            if (record !== undefined) id.called = nameIn(record, id.name, mentioned) ?? id.called;
          }
        }
        mark(text, (one) => {
          if (source === "own-service") {
            if (!one.written) one.ownService = true;
            return;
          }
          one.outside = true;
          if (source !== "outside" && onOwnSite(one.value, source.page)) one.ownSite = true;
        });
      }
    }
  }
  // Several values in one field: the least trusted says what the field is.
  const rank: readonly TargetSource[] = [
    "owner",
    "own-service",
    "own-site",
    "pasted",
    "outside",
    "nowhere",
  ];
  const fields = new Map<string, TargetSource>();
  for (const one of targets) {
    const from: TargetSource = one.owner
      ? "owner"
      : one.ownService
        ? "own-service"
        : one.ownSite
          ? "own-site"
          : one.pasted
            ? "pasted"
            : one.outside
              ? "outside"
              : "nowhere";
    const held = fields.get(one.field);
    if (held === undefined || rank.indexOf(from) > rank.indexOf(held)) fields.set(one.field, from);
  }
  return {
    targets: [...fields]
      .map(([field, from]) => ({ field, from }))
      .sort((a, b) => rank.indexOf(b.from) - rank.indexOf(a.from))
      .slice(0, MAX_TARGETS),
    // A field with several ids is named only when each of them is.
    ids: [...new Set(ids.map(({ field }) => field))].flatMap((field) => {
      const here = ids.filter((one) => one.field === field);
      return here.every(({ called }) => called !== undefined)
        ? [{ field, name: [...new Set(here.map(({ called }) => called))].join(", ") }]
        : [];
    }),
  };
}
