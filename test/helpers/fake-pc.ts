/** A fake PC for the computers' tests: an in-memory disk with links, answering pi-env's operations. */
import { LineScanner } from "@earendil-works/pi-durable/env";
import { expect } from "vitest";
import type { Requester } from "../../src/extensions/optional/computers/files.ts";
import type { FrameJson } from "../../src/extensions/optional/computers/frames.ts";
import { PI_ENV_VERSION } from "../../src/extensions/optional/computers/install.ts";
import { parsePath } from "../../src/extensions/optional/computers/paths.ts";
import { PiEnvError, type Reply } from "../../src/extensions/optional/computers/session.ts";

/** A fake PC's files: folders, text files and links (by target), answering pi-env's file operations. */
type Node =
  | { readonly kind: "directory" }
  | { readonly kind: "file"; readonly content: Uint8Array }
  | { readonly kind: "symlink"; readonly target: string };

export class FakePc implements Requester {
  readonly ops: { op: string; json: FrameJson }[] = [];
  readonly #nodes = new Map<string, Node>();
  readonly #handles = new Map<number, { path: string; index: number }>();
  /** What `exec` does: prints through `print`, then gives the exit code or throws. Stopped when `signal` aborts. */
  run: (
    json: FrameJson,
    print: (text: string | Uint8Array, skipped?: FrameJson, stream?: string) => void,
    signal: AbortSignal | undefined,
  ) => Promise<number> = async () => 0;
  openError: string | undefined;
  /** What a `write` fails with, once the PC was asked: a connection that dropped, or the PC's own refusal. */
  writeError: Error | undefined;
  reportedSize: number | undefined;
  #next = 1;
  readonly os: string;
  readonly home: string;

  constructor(os: "linux" | "windows", home: string) {
    this.os = os;
    this.home = home;
  }

  dir(path: string): this {
    this.#nodes.set(path, { kind: "directory" });
    return this;
  }

  file(path: string, content: string | Uint8Array): this {
    this.#nodes.set(path, {
      kind: "file",
      content: typeof content === "string" ? new TextEncoder().encode(content) : content,
    });
    return this;
  }

  link(path: string, target: string): this {
    this.#nodes.set(path, { kind: "symlink", target });
    return this;
  }

  get #sep(): string {
    return this.os === "windows" ? "\\" : "/";
  }

  /** Follows links part by part, as `realpath` does. */
  #resolve(path: string): string {
    const flavor = this.os === "windows" ? "windows" : "posix";
    const parsed = path.length > 0 ? parsePath(flavor, path) : undefined;
    if (parsed === undefined || parsed.kind === "problem") throw new PiEnvError("ENOENT", path);
    let current = parsed.path.root.replace(/[\\/]$/, "");
    for (const part of parsed.path.parts) {
      const wanted = `${current}${this.#sep}${part}`;
      // NTFS finds a name in any case and answers with the name as it is stored.
      const found = [...this.#nodes].find(([key]) =>
        this.os === "windows" ? key.toLowerCase() === wanted.toLowerCase() : key === wanted,
      );
      if (found === undefined) throw new PiEnvError("ENOENT", wanted);
      const [stored, node] = found;
      current = node.kind === "symlink" ? this.#resolve(node.target) : stored;
    }
    return current === "" ? "/" : current;
  }

  /** The node itself, its parents' links followed, as `lstat` sees it. */
  #lstat(path: string): { path: string; node: Node } {
    const cut = path.lastIndexOf(this.#sep);
    const parent = path.slice(0, cut);
    const at = `${parent.length <= 2 ? parent : this.#resolve(parent)}${path.slice(cut)}`;
    const node = this.#nodes.get(at);
    if (node === undefined) throw new PiEnvError("ENOENT", at);
    return { path: at, node };
  }

  text(path: string): string | undefined {
    const node = this.#nodes.get(path);
    return node?.kind === "file" ? new TextDecoder().decode(node.content) : undefined;
  }

  async request(
    op: string,
    json: FrameJson,
    options: Parameters<Requester["request"]>[2] = {},
  ): Promise<Reply> {
    if (options.signal?.aborted) throw new PiEnvError("aborted", op);
    this.ops.push({ op, json });
    const info = (node: Node): FrameJson => ({
      kind: node.kind,
      size: node.kind === "file" ? node.content.length : 0,
      mtimeSec: 1,
      mtimeNsec: 0,
    });
    const done = (result: FrameJson, payload = new Uint8Array()): Reply => ({
      json: result,
      payload,
    });
    switch (op) {
      case "hello":
        return done({ protocol: 1, version: PI_ENV_VERSION, os: this.os, home: this.home });
      case "realpath":
        return done({ path: this.#resolve(json.path as string) });
      case "opendir": {
        const node = this.#nodes.get(json.path as string);
        if (node?.kind !== "directory") throw new PiEnvError(node ? "ENOTDIR" : "ENOENT", "no");
        const handle = this.#next++;
        this.#handles.set(handle, { path: json.path as string, index: 0 });
        return done({ handle });
      }
      case "readdir": {
        const open = this.#handles.get(json.handle as number)!;
        const prefix = `${open.path}${this.#sep}`;
        const entries = [...this.#nodes]
          .filter(
            ([key]) => key.startsWith(prefix) && !key.slice(prefix.length).includes(this.#sep),
          )
          .map(([key, node]) => ({
            name: key.slice(prefix.length),
            info: {
              kind: node.kind,
              size: node.kind === "file" ? node.content.length : 0,
            },
          }));
        const end = open.index + (json.max as number);
        const batch = entries.slice(open.index, end);
        open.index = end;
        return done({ entries: batch, done: end >= entries.length });
      }
      case "open": {
        expect(json.noFollow).toBe(true);
        if (this.openError !== undefined) throw new PiEnvError(this.openError, "no");
        const node = this.#nodes.get(json.path as string);
        if (node?.kind !== "file") throw new PiEnvError(node ? "EISDIR" : "ENOENT", "no");
        const handle = this.#next++;
        this.#handles.set(handle, { path: json.path as string, index: 0 });
        return done({
          handle,
          info: { kind: "file", size: this.reportedSize ?? node.content.length },
        });
      }
      case "pread": {
        const open = this.#handles.get(json.handle as number)!;
        const node = this.#nodes.get(open.path) as { content: Uint8Array };
        const start = json.offset as number;
        return done({}, node.content.slice(start, start + (json.length as number)));
      }
      case "lstat":
        return done(info(this.#lstat(json.path as string).node));
      case "fstat":
        return done(info(this.#nodes.get(this.#handles.get(json.handle as number)!.path)!));
      case "scanLines": {
        const { content } = this.#nodes.get(this.#handles.get(json.handle as number)!.path) as {
          content: Uint8Array;
        };
        const scanner = new LineScanner(json.startLine as number, json.endLine as number);
        scanner.push(content);
        return done({ ...scanner.finish() });
      }
      case "write": {
        if (this.writeError !== undefined) throw this.writeError;
        // Follows links, as the real one does: MiPi must never send a path with one in it.
        const path = json.path as string;
        const existing = this.#nodes.get(path);
        for (
          let cut = path.indexOf(this.#sep, 3);
          cut !== -1;
          cut = path.indexOf(this.#sep, cut + 1)
        ) {
          if (!this.#nodes.has(path.slice(0, cut))) this.dir(path.slice(0, cut));
        }
        this.file(existing?.kind === "symlink" ? existing.target : path, options.payload!.slice());
        return done({});
      }
      case "exec":
        return done({
          exitCode: await this.run(
            json,
            (text, skipped, stream = "stdout") =>
              options.onEvent?.({
                json: { kind: "output", stream, ...(skipped && { skipped }) },
                payload: typeof text === "string" ? new TextEncoder().encode(text) : text,
              }),
            options.signal,
          ),
        });
      case "close":
        this.#handles.delete(json.handle as number);
        return done({});
      default:
        throw new PiEnvError("EINVAL", op);
    }
  }

  get openHandles(): number {
    return this.#handles.size;
  }
}

export function linuxPc(): FakePc {
  return new FakePc("linux", "/home/me")
    .dir("/home")
    .dir("/home/me")
    .dir("/home/me/src")
    .dir("/home/me/src/app")
    .file("/home/me/src/app/README.md", "# App\n")
    .file("/home/me/src/app/.env", "SECRET=1")
    .dir("/home/me/src/app/.ssh")
    .file("/home/me/src/app/logo.png", new Uint8Array([137, 80, 78, 71, 0, 1]))
    .link("/home/me/src/app/escape", "/home/me/private")
    .link("/home/me/src/app/inside", "/home/me/src/app/docs")
    .dir("/home/me/src/app/docs")
    .file("/home/me/src/app/docs/a.txt", "inside a link")
    .dir("/home/me/private")
    .file("/home/me/private/notes.txt", "private")
    .dir("/home/me/.ssh")
    .dir("/home/me/Music")
    .link("/home/me/projects", "/home/me/src");
}
