/**
 * Paths on the owner's computers (MIPI-153 Milestone 3b), in plain code: MiPi runs in workerd, the PC is Linux or
 * Windows, and the two never share a path library. A path is absolute, POSIX (`/home/me/src`) or Windows
 * (`C:\Users\me\src`, either slash), never relative, never a share (`\\server\…`), and never with `.` or `..` in it:
 * MiPi compares paths by their parts, so a `..` could walk out of a folder that the parts say it is in.
 *
 * Windows compares parts without case, as NTFS does by default; POSIX compares them exactly.
 */

export type PathFlavor = "posix" | "windows";

/** An absolute path, split: its root (`/`, `C:\`) and its parts. */
export interface PcPath {
  readonly flavor: PathFlavor;
  /** `/` on POSIX, the drive with a backslash (`C:\`, upper case) on Windows. */
  readonly root: string;
  readonly parts: readonly string[];
}

/** The PC's path flavor, from `hello`'s `os` (Rust's `std::env::consts::OS`). */
export const flavorOf = (os: unknown): PathFlavor => (os === "windows" ? "windows" : "posix");

const MAX_PATH_CHARACTERS = 1024;

/** A path the PC can be asked about, or why not. */
export function parsePath(
  flavor: PathFlavor,
  path: string,
):
  | { readonly kind: "path"; readonly path: PcPath }
  | { readonly kind: "problem"; readonly problem: string } {
  if (path.length === 0 || path.length > MAX_PATH_CHARACTERS)
    return { kind: "problem", problem: "is empty or too long" };
  // oxlint-disable-next-line no-control-regex -- refusing control characters is the point.
  if (/[\u0000-\u001f\u007f]/.test(path))
    return { kind: "problem", problem: "has control characters" };
  let root: string;
  let rest: string;
  if (flavor === "windows") {
    const drive = /^([A-Za-z]):[\\/]/.exec(path);
    if (drive === null)
      return { kind: "problem", problem: "is not an absolute Windows path (like C:\\Users\\me)" };
    root = `${drive[1]!.toUpperCase()}:\\`;
    rest = path.slice(3);
  } else {
    if (!path.startsWith("/"))
      return { kind: "problem", problem: "is not an absolute path (like /home/me)" };
    root = "/";
    rest = path.slice(1);
  }
  const parts = rest.split(flavor === "windows" ? /[\\/]+/ : /\/+/).filter((part) => part !== "");
  if (parts.some((part) => part === "." || part === ".."))
    return { kind: "problem", problem: "has . or .. in it" };
  // A Windows name can't hold these; asking for one is never a real folder.
  if (flavor === "windows" && parts.some((part) => /[<>:"|?*]/.test(part)))
    return { kind: "problem", problem: "has a character Windows doesn't allow in a name" };
  if (flavor === "windows" && parts.some((part) => /[. ]$/.test(part)))
    return { kind: "problem", problem: "has a Windows name ending in a dot or space" };
  return { kind: "path", path: { flavor, root, parts } };
}

/**
 * `path` as a tool gives it, made absolute in plain text: relative to `base`, with `.` and `..` worked out by name, as
 * Node's `path.resolve` does. The result can be outside `base`, so the caller checks it is inside an allowed folder;
 * having no `..` left is what makes that check by parts sound.
 */
export function resolvePath(base: PcPath, path: string): ReturnType<typeof parsePath> {
  const { flavor } = base;
  const windows = flavor === "windows";
  if (path === "") return { kind: "problem", problem: "is empty or too long" };
  if (/^~(?:$|[\\/])/.test(path))
    return { kind: "problem", problem: "starts with ~; use a path inside the allowed folder" };
  const absolute = windows ? /^[A-Za-z]:[\\/]/.test(path) : path.startsWith("/");
  // `\\server\x`, `/c/Users`, `C:x`: none of them is relative to the folder, whatever they look like.
  if (windows && !absolute && /^(?:[\\/]|[A-Za-z]:)/.test(path))
    return { kind: "problem", problem: "is not an absolute Windows path (like C:\\Users\\me)" };
  const rootLength = windows ? 3 : 1;
  const root = absolute ? path.slice(0, rootLength) : base.root;
  const parts = absolute ? [] : [...base.parts];
  for (const part of path.slice(absolute ? rootLength : 0).split(windows ? /[\\/]/ : "/")) {
    if (part === "..") parts.pop();
    else if (part !== "" && part !== ".") parts.push(part);
  }
  return parsePath(flavor, `${root}${parts.join(windows ? "\\" : "/")}`);
}

/** The path as the PC writes it. */
export function formatPath(path: PcPath): string {
  return path.flavor === "windows"
    ? `${path.root}${path.parts.join("\\")}`
    : `/${path.parts.join("/")}`;
}

/** A part as compared: without case on Windows. */
const key = (flavor: PathFlavor, part: string): string =>
  flavor === "windows" ? part.toLowerCase() : part;

/** Whether two paths are the same path. */
export function samePath(a: PcPath, b: PcPath): boolean {
  return (
    a.flavor === b.flavor &&
    a.root === b.root &&
    a.parts.length === b.parts.length &&
    a.parts.every((part, index) => key(a.flavor, part) === key(b.flavor, b.parts[index]!))
  );
}

/** The parts of `path` below `folder`, or undefined when `path` is not `folder` or inside it. */
export function partsBelow(folder: PcPath, path: PcPath): readonly string[] | undefined {
  if (folder.flavor !== path.flavor || folder.root !== path.root) return undefined;
  if (path.parts.length < folder.parts.length) return undefined;
  for (const [index, part] of folder.parts.entries()) {
    if (key(path.flavor, part) !== key(path.flavor, path.parts[index]!)) return undefined;
  }
  return path.parts.slice(folder.parts.length);
}

/**
 * Names MiPi never reads, lists or offers, in any folder (AGENTS.md: the sensitive-path denylist): secrets, keys and
 * the places that keep them. Compared without case, on every system.
 */
const DENIED_NAMES = new Set([
  ".env",
  ".dev.vars",
  ".ssh",
  ".aws",
  ".gnupg",
  ".azure",
  ".kube",
  ".docker",
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".git-credentials",
  ".password-store",
  ".vault-token",
  "credentials.json",
  "id_rsa",
  "id_ecdsa",
  "id_ed25519",
  "id_dsa",
  // Windows: per-user app data (browser profiles, tokens) and the system's own.
  "appdata",
  "$recycle.bin",
  "system volume information",
]);

/** Folders whose named child is a secret store: `.config/gcloud` and the like. */
const DENIED_CHILDREN: Readonly<Record<string, ReadonlySet<string>>> = {
  ".config": new Set(["gcloud", "gh", "grokcode", "op", "rclone"]),
};

/** File endings of keys and password databases. */
const DENIED_ENDINGS = [".pem", ".key", ".p12", ".pfx", ".kdbx", ".keychain", ".keystore"];

/** Whether a name, in the folder called `parent`, is one MiPi never touches. */
export function deniedName(name: string, parent?: string): boolean {
  const lower = name.toLowerCase();
  if (DENIED_NAMES.has(lower)) return true;
  // `.env.local`, `.env.production`: every variant of `.env`.
  if (lower.startsWith(".env.") || lower.startsWith(".dev.vars.")) return true;
  if (["id_rsa", "id_ed25519", "id_ecdsa", "id_dsa"].some((prefix) => lower.startsWith(prefix)))
    return true;
  if (DENIED_ENDINGS.some((ending) => lower.endsWith(ending))) return true;
  return parent !== undefined && DENIED_CHILDREN[parent.toLowerCase()]?.has(lower) === true;
}

/** Whether any component of an absolute path is denied. */
export function deniedParts(parts: readonly string[]): boolean {
  return parts.some((part, index) => deniedName(part, parts[index - 1]));
}
