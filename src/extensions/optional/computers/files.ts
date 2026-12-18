/**
 * Reading the owner's computers (MIPI-153 Milestone 3b): what the read tools and Settings → Computers ask a PC, over
 * one pi-env session, with MiPi's rules applied before anything is read (AGENTS.md, "The owner's own computers").
 *
 * - Inside an allowed folder only: the path must be in one of the PC's roots by its parts, and again once the PC has
 *   resolved it (`realpath`: symbolic links and NTFS junctions), so a link can't lead out of the folder. Every part
 *   of the path, as asked and as resolved, is checked against the denylist (`paths.ts`).
 * - A file is opened with `noFollow` and read with `pread`, up to a cap; a file with a NUL byte is binary and refused.
 * - Folder names (`browseFolders`) may be listed anywhere on the PC, never contents: one level, folders only, links
 *   shown and denylisted and system names hidden. Explicit paths may not traverse links. The default starts in
 *   the resolved home folder reported by the PC.
 *
 * pi-ledger L25: protocol 1's `hello`, `realpath`, `opendir`, `readdir`, `open` and `pread` (pi-env 1.10.0,
 * `packages/env/docs/protocol.md`).
 */
import {
  deniedName,
  deniedParts,
  flavorOf,
  formatPath,
  parsePath,
  partsBelow,
  type PathFlavor,
  type PcPath,
  samePath,
} from "./paths.ts";
import type { FrameJson } from "./frames.ts";
import type { Reply } from "./session.ts";

/** What these reads need of a session: `PiEnvSession.request`. */
export interface Requester {
  request(op: string, fields: FrameJson, options?: { readonly timeoutMs?: number }): Promise<Reply>;
}

/** A read MiPi refuses by its own rules, before or after asking the PC: the message says why. */
export class ReadRefused extends Error {}

/** How long one file operation may take. */
export const FILE_OP_TIMEOUT_MS = 15_000;
/** Entries asked for per `readdir`. */
const READDIR_BATCH = 256;
/** Bound the scan even when most entries are hidden or the caller only wants folder names. */
const MAX_SCANNED_ENTRIES = 16_384;
/** The most entries a folder listing shows. */
export const MAX_LIST_ENTRIES = 500;
/** The most folder names `browseFolders` shows. */
export const MAX_FOLDER_NAMES = 300;
/** The most bytes one `readFile` reads. */
export const MAX_READ_BYTES = 64 * 1024;

const ask = (session: Requester, op: string, fields: FrameJson): Promise<Reply> =>
  session.request(op, fields, { timeoutMs: FILE_OP_TIMEOUT_MS });

/** The PC, as `hello` names it: its path flavor and home folder. */
export interface PcInfo {
  readonly flavor: PathFlavor;
  readonly home: string | undefined;
}

export async function hello(session: Requester): Promise<PcInfo> {
  const { json } = await ask(session, "hello", { protocol: 1 });
  return { flavor: flavorOf(json.os), home: typeof json.home === "string" ? json.home : undefined };
}

function parsed(flavor: PathFlavor, path: string): PcPath {
  const result = parsePath(flavor, path);
  if (result.kind === "problem")
    throw new ReadRefused(`The path ${JSON.stringify(path)} ${result.problem}.`);
  return result.path;
}

/** The PC's own resolution of `path` (links followed), parsed. */
async function resolved(session: Requester, flavor: PathFlavor, path: PcPath): Promise<PcPath> {
  const { json } = await ask(session, "realpath", { path: formatPath(path) });
  // The PC's answer: a trust boundary.
  if (typeof json.path !== "string") throw new ReadRefused("The computer didn't resolve the path.");
  // Windows' own resolution can answer in its long form (`\\?\C:\…`); a share (`\\?\UNC\…`) stays refused.
  const answer =
    flavor === "windows" && /^\\\\\?\\[A-Za-z]:\\/.test(json.path) ? json.path.slice(4) : json.path;
  const result = parsePath(flavor, answer);
  if (result.kind === "problem")
    throw new ReadRefused("The computer resolved it to an unsupported path.");
  return result.path;
}

const BROAD_ROOT =
  "An allowed folder cannot be a whole drive, the home folder or one of its parent folders.";

/**
 * `path` resolved on the PC, if it is inside one of `roots` both as asked and as resolved, and nothing on the way is
 * denied. Refuses otherwise.
 */
export async function resolveInside(
  session: Requester,
  { flavor, home }: PcInfo,
  roots: readonly string[],
  path: string,
): Promise<PcPath> {
  const asked = parsed(flavor, path);
  if (deniedParts(asked.parts)) {
    throw new ReadRefused("That path is one MiPi never reads (secrets and keys are off limits).");
  }
  for (const rootText of roots) {
    const root = parsePath(flavor, rootText);
    if (root.kind === "problem") continue;
    if (partsBelow(root.path, asked) === undefined) continue;
    const homePath = home === undefined ? undefined : parsePath(flavor, home);
    if (homePath?.kind !== "path") {
      throw new ReadRefused("The computer didn't name a usable home folder.");
    }
    if (partsBelow(root.path, homePath.path) !== undefined) throw new ReadRefused(BROAD_ROOT);

    const realRoot = await resolved(session, flavor, root.path);
    if (deniedParts(realRoot.parts)) {
      throw new ReadRefused("An allowed folder leads to a sensitive path MiPi never reads.");
    }
    if (realRoot.parts.length === 0 || partsBelow(realRoot, homePath.path) !== undefined) {
      throw new ReadRefused(BROAD_ROOT);
    }
    const realHome = await resolved(session, flavor, homePath.path);
    if (partsBelow(realRoot, realHome) !== undefined) throw new ReadRefused(BROAD_ROOT);

    const real = await resolved(session, flavor, asked);
    if (partsBelow(realRoot, real) === undefined) {
      throw new ReadRefused(
        `That path leads out of the allowed folder ${rootText} through a link, so MiPi doesn't read it.`,
      );
    }
    if (deniedParts(real.parts)) {
      throw new ReadRefused(
        "That path leads to one MiPi never reads (secrets and keys are off limits).",
      );
    }
    return real;
  }
  throw new ReadRefused(
    `${JSON.stringify(path)} isn't inside an allowed folder on this computer (${roots.join(", ")}).`,
  );
}

/**
 * A folder the owner is asked to allow, checked on the PC before the card (MIPI-164): the rules every read applies to a
 * root later, plus that it exists, is a folder, and isn't a link or reached through one. Returns it as the PC writes it.
 */
export async function checkNewRoot(
  session: Requester,
  { flavor, home }: PcInfo,
  path: string,
): Promise<string> {
  const asked = parsed(flavor, path);
  if (deniedParts(asked.parts)) {
    throw new ReadRefused("That folder is one MiPi never reads (secrets and keys are off limits).");
  }
  const homePath = home === undefined ? undefined : parsePath(flavor, home);
  if (homePath?.kind !== "path") {
    throw new ReadRefused("The computer didn't name a usable home folder.");
  }
  const tooBroad = (folder: PcPath, inside: PcPath) =>
    folder.parts.length === 0 || partsBelow(folder, inside) !== undefined;
  if (tooBroad(asked, homePath.path)) throw new ReadRefused(BROAD_ROOT);
  const real = await resolved(session, flavor, asked);
  if (!samePath(real, asked)) {
    throw new ReadRefused(
      "That folder is a link or goes through one. Use the folder's own path instead.",
    );
  }
  if (tooBroad(real, await resolved(session, flavor, homePath.path))) {
    throw new ReadRefused(BROAD_ROOT);
  }
  // Only a folder opens.
  const { json } = await ask(session, "opendir", { path: formatPath(real) });
  await ask(session, "close", { handle: json.handle }).catch(() => undefined);
  return formatPath(real);
}

/** One entry of a folder, as pi-env's `info` gives it. */
export interface Entry {
  readonly name: string;
  readonly kind: "file" | "directory" | "symlink" | "other";
  readonly size: number | undefined;
}

const kindOf = (value: unknown): Entry["kind"] =>
  value === "file" || value === "directory" || value === "symlink" ? value : "other";

/** A folder's entries, at most `max`, without denied names. */
async function entries(
  session: Requester,
  folder: PcPath,
  max: number,
  include: (kind: Entry["kind"]) => boolean = () => true,
): Promise<{ readonly entries: Entry[]; readonly truncated: boolean }> {
  const { json: opened } = await ask(session, "opendir", { path: formatPath(folder) });
  const handle = opened.handle;
  if (typeof handle !== "number") throw new ReadRefused("The computer didn't open the folder.");
  const found: Entry[] = [];
  let truncated = false;
  let scanned = 0;
  try {
    for (;;) {
      const limit = Math.min(READDIR_BATCH, MAX_SCANNED_ENTRIES - scanned);
      const { json } = await ask(session, "readdir", { handle, max: limit });
      const batch = Array.isArray(json.entries) ? (json.entries as unknown[]) : [];
      for (const raw of batch.slice(0, limit)) {
        // The PC's answer: a trust boundary.
        if (typeof raw !== "object" || raw === null) continue;
        const { name, info } = raw as { name?: unknown; info?: unknown };
        if (typeof name !== "string" || typeof info !== "object" || info === null) continue;
        if (deniedName(name, folder.parts.at(-1))) continue;
        const { kind: rawKind, size } = info as { kind?: unknown; size?: unknown };
        const kind = kindOf(rawKind);
        if (!include(kind)) continue;
        if (found.length >= max) {
          truncated = true;
          break;
        }
        found.push({ name, kind, size: typeof size === "number" ? size : undefined });
      }
      scanned += Math.min(batch.length, limit);
      if (batch.length > limit) truncated = true;
      if (truncated || json.done === true || batch.length === 0) break;
      if (scanned >= MAX_SCANNED_ENTRIES) {
        truncated = true;
        break;
      }
    }
  } finally {
    await ask(session, "close", { handle }).catch(() => undefined);
  }
  const byName = (a: Entry, b: Entry) =>
    a.name.localeCompare(b.name, "en", { sensitivity: "base" });
  return { entries: found.sort(byName), truncated };
}

/** A folder inside an allowed one: its entries, without denied names. */
export async function listFolder(
  session: Requester,
  pc: PcInfo,
  roots: readonly string[],
  path: string,
): Promise<{ readonly path: string; readonly entries: Entry[]; readonly truncated: boolean }> {
  const folder = await resolveInside(session, pc, roots, path);
  return { path: formatPath(folder), ...(await entries(session, folder, MAX_LIST_ENTRIES)) };
}

/** Part of a text file inside an allowed folder. */
export interface FileText {
  readonly path: string;
  readonly size: number;
  readonly offset: number;
  readonly bytesRead: number;
  readonly text: string;
  /** Bytes after what was read. */
  readonly more: boolean;
}

/** Reads up to `MAX_READ_BYTES` of a text file inside an allowed folder, from `offset`. */
export async function readFile(
  session: Requester,
  pc: PcInfo,
  roots: readonly string[],
  path: string,
  offset = 0,
): Promise<FileText> {
  if (!Number.isFinite(offset)) throw new ReadRefused("The file offset must be finite.");
  const file = await resolveInside(session, pc, roots, path);
  const { json: opened } = await ask(session, "open", { path: formatPath(file), noFollow: true });
  const handle = opened.handle;
  if (typeof handle !== "number") throw new ReadRefused("The computer didn't open the file.");
  try {
    const info = (typeof opened.info === "object" && opened.info !== null ? opened.info : {}) as {
      size?: unknown;
    };
    const { size } = info;
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) {
      throw new ReadRefused("The computer gave an invalid file size.");
    }
    const start = Math.min(Math.max(0, Math.floor(offset)), size);
    const length = Math.min(MAX_READ_BYTES, size - start);
    const { payload } =
      length > 0
        ? await ask(session, "pread", { handle, offset: start, length })
        : { payload: new Uint8Array() };
    if (payload.length > length)
      throw new ReadRefused("The computer returned too many file bytes.");
    if (payload.includes(0)) {
      throw new ReadRefused("That file is binary, not text, so MiPi doesn't read it.");
    }
    // A cut in the middle of a character leaves a replacement character, never an error.
    const text = new TextDecoder().decode(payload);
    return {
      path: formatPath(file),
      size,
      offset: start,
      bytesRead: payload.length,
      text,
      more: payload.length > 0 && start + payload.length < size,
    };
  } finally {
    await ask(session, "close", { handle }).catch(() => undefined);
  }
}

/** A folder's name, for picking folders: `link` when it is a link, shown but never entered. */
export interface FolderName {
  readonly name: string;
  readonly link?: true;
}

/**
 * The names of the folders in `path` (default: the PC's home folder), anywhere on the PC: names only, one level,
 * with denied names hidden. An explicit path must resolve to itself. The default uses the resolved home folder.
 */
export async function browseFolders(
  session: Requester,
  info: PcInfo,
  path: string | undefined,
): Promise<{ readonly path: string; readonly folders: FolderName[]; readonly truncated: boolean }> {
  const start = path ?? info.home;
  if (start === undefined)
    throw new ReadRefused("The computer named no home folder to start from.");
  const folder = parsed(info.flavor, start);
  if (deniedParts(folder.parts)) {
    throw new ReadRefused("That folder is one MiPi never lists (secrets and keys are off limits).");
  }
  const real = await resolved(session, info.flavor, folder);
  if (path !== undefined && !samePath(real, folder)) {
    throw new ReadRefused(
      `${JSON.stringify(start)} is a link or goes through one; MiPi doesn't follow links when listing folders.`,
    );
  }
  if (deniedParts(real.parts)) {
    throw new ReadRefused("That folder is one MiPi never lists (secrets and keys are off limits).");
  }
  const target = path === undefined ? real : folder;
  const { entries: found, truncated } = await entries(
    session,
    target,
    MAX_FOLDER_NAMES,
    (kind) => kind === "directory" || kind === "symlink",
  );
  // A link to a file is listed as a link too: MiPi never follows it to see which.
  const folders = found.map(({ kind, name }): FolderName =>
    kind === "symlink" ? { name, link: true } : { name },
  );
  return { path: formatPath(target), folders, truncated };
}
