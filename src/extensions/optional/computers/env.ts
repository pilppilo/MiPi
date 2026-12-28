/**
 * The environment Pi Durable's coding tools run in on the owner's computer (MIPI-153 Milestone 4): one allowed folder of
 * one PC, over one pi-env session. MiPi's rules are enforced in here, whatever the tool asks, because `pi-env` enforces
 * none (AGENTS.md, "The owner's own computers"):
 *
 * - Every path is inside the allowed folder, as asked and as the PC resolves it, with nothing denied on the way. Pi's
 *   tools join paths with `..`, so those are worked out by name first and the result checked.
 * - `read` gets text only. An image or a file with a NUL byte is refused as it is read, and the last part of a path is
 *   always opened with `noFollow`, though Pi's tool doesn't ask for it.
 * - Changing a file goes through no link at all, not even one that stays inside, and only a file that is valid UTF-8 can
 *   be edited: Pi's `edit` writes the whole file back, which would damage any other.
 * - A command always has a time limit, never spills its output to a file outside the folder, and sends only the end of a
 *   long output.
 *
 * What the five tools don't use answers `not_supported`, so a Pi upgrade that starts using more fails closed.
 *
 * pi-ledger L25: protocol 1's `lstat`, `open`, `pread`, `fstat`, `scanLines`, `write`, `close` and `exec` with `window`
 * (pi-env 1.12.0, `packages/env/docs/protocol.md`), and the `exitCode` and `exitedAfterMs` of a command's `timeout`. Not
 * its staged writes (`stagedWrite`): a write here is one frame, so a lost connection already leaves nothing half sent.
 */
import type { Context } from "../../../agent/pi/context.ts";
import {
  type BinaryReader,
  type ExecutionEnv,
  ExecutionError,
  FileError,
  type FileErrorCode,
  type FileInfo,
  type LineScan,
  type Result,
  type ShellExecOptions,
  type ShellExecResult,
  type ShellOutputSkip,
} from "../../../agent/pi/tools.ts";
import { failureReason } from "./failures.ts";
import {
  FILE_OP_TIMEOUT_MS,
  hello,
  type PathInfo,
  pathInfo,
  type PcInfo,
  partsInside,
  ReadRefused,
  type Requester,
  resolveBelow,
  type ResolvedRoot,
  resolvePlain,
  resolveRoot,
} from "./files.ts";
import type { FrameJson } from "./frames.ts";
import { formatPath, type PcPath, resolvePath } from "./paths.ts";
import { PiEnvError } from "./session.ts";

/** The largest file `edit` reads or a write sends: one frame, so a lost connection never leaves half a file. */
export const MAX_WHOLE_FILE_BYTES = 4 * 1024 * 1024;
/** The most one `pread` asks for. */
const PREAD_BYTES = 256 * 1024;
/** How long a command may run when the model doesn't say, and at most. */
export const DEFAULT_COMMAND_SECONDS = 120;
export const MAX_COMMAND_SECONDS = 600;
/** How long past its own limit a command's answer is waited for. */
const COMMAND_GRACE_MS = 5_000;
/**
 * The end of a command's output the PC keeps for MiPi: it skips what came before, so a command that prints without end
 * can't flood the agent. Larger than what the tool keeps (`pi-tools.ts`), with room for text held back there.
 */
export const COMMAND_WINDOW = {
  maxBytes: 64 * 1024,
  maxLines: 4_000,
  minIntervalMs: 250,
  bytesPerSecond: 256 * 1024,
} as const;

/** A command's time limit: what was asked for, never more than MiPi's own, and the default for what is no time at all. */
export const commandSeconds = (asked: number | undefined): number =>
  asked !== undefined && asked > 0 ? Math.min(asked, MAX_COMMAND_SECONDS) : DEFAULT_COMMAND_SECONDS;

const FILE_CODES: Readonly<Record<string, FileErrorCode>> = {
  aborted: "aborted",
  ENOENT: "not_found",
  EACCES: "permission_denied",
  EPERM: "permission_denied",
  ENOTDIR: "not_directory",
  EISDIR: "is_directory",
  ERR_FS_EISDIR: "is_directory",
  EINVAL: "invalid",
  ELOOP: "invalid",
  SYMLINK: "invalid",
  NOT_REGULAR: "invalid",
};

const startsWith = (bytes: Uint8Array, text: string, at = 0): boolean =>
  bytes.length >= at + text.length &&
  [...text].every((char, index) => bytes[at + index] === char.charCodeAt(0));

/** The images Pi's `read` would send as they are (`detectSupportedImageMimeType`). */
const isImage = (start: Uint8Array): boolean =>
  startsWith(start, "\x89PNG") ||
  startsWith(start, "\xff\xd8\xff") ||
  startsWith(start, "GIF8") ||
  (startsWith(start, "RIFF") && startsWith(start, "WEBP", 8));

function refuseBinary(bytes: Uint8Array, offset: number): void {
  if (offset === 0 && isImage(bytes)) {
    throw new ReadRefused("That file is an image, not text, so MiPi doesn't read it.");
  }
  if (bytes.includes(0)) {
    throw new ReadRefused("That file is binary, not text, so MiPi doesn't read it.");
  }
}

/** The session's requests, stopped with `signal` unless they bring their own. A write isn't: the PC would finish it. */
const stoppable = (session: Requester, signal: AbortSignal | undefined): Requester => ({
  request: (op, fields, options) =>
    session.request(op, fields, {
      ...options,
      signal: op === "write" || op === "close" ? undefined : (options?.signal ?? signal),
    }),
});

/** `work`, or a refusal as soon as `signal` aborts: a PC that is slow to answer doesn't hold up a Stop. */
async function untilStopped<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return work;
  let onAbort = () => {};
  const stopped = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new PiEnvError("aborted", "Stopped"));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([work, stopped]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

interface Opened {
  readonly session: Requester;
  readonly pc: PcInfo;
  readonly root: ResolvedRoot;
}

export interface PiEnvExecutionEnvOptions {
  readonly computer: { readonly id: string; readonly name: string };
  /** The allowed folder the call works in, as the owner allowed it. */
  readonly root: string;
  /** The call's session; asked for at its first operation, and once. */
  readonly connect: () => Promise<Requester>;
}

export class PiEnvExecutionEnv implements ExecutionEnv {
  readonly id: string;
  cwd: string;
  readonly #options: PiEnvExecutionEnvOptions;
  #opened: Promise<Opened> | undefined;
  #acted = false;

  /** Whether a write or a command was sent: if its answer never came, it may have happened. */
  get acted(): boolean {
    return this.#acted;
  }

  constructor(options: PiEnvExecutionEnvOptions) {
    // One PC is one file namespace: two calls that change one file wait for each other (Pi's mutation queue).
    this.id = `computer:${options.computer.id}`;
    this.cwd = options.root;
    this.#options = options;
  }

  async #open(): Promise<Opened> {
    const session = await this.#options.connect();
    const pc = await hello(session);
    try {
      return { session, pc, root: await resolveRoot(session, pc, this.#options.root) };
    } catch (error) {
      if (error instanceof PiEnvError && error.code === "ENOENT") {
        throw new ReadRefused(
          `The allowed folder ${this.#options.root} isn't on ${this.#options.computer.name} any more.`,
        );
      }
      throw error;
    }
  }

  /** Opens the session if this is the first operation, and gives it with requests that stop with the call. */
  async #connected({ abortSignal }: Context): Promise<Opened> {
    if (abortSignal?.aborted) throw new PiEnvError("aborted", "Stopped");
    if (this.#opened === undefined) {
      this.#opened = this.#open();
      // A stopped call leaves before the PC answers; what then fails is nobody's to hear.
      void this.#opened.catch(() => undefined);
    }
    const opened = await untilStopped(this.#opened, abortSignal);
    return { ...opened, session: stoppable(opened.session, abortSignal) };
  }

  #fail(error: unknown, path?: string): FileError {
    if (error instanceof FileError) return error;
    const reason = failureReason(error, this.#options.computer.name);
    // Not the PC's, the relay's or a rule's: a bug, which must not read as a refusal.
    if (reason === undefined) throw error;
    const code =
      error instanceof ReadRefused
        ? "permission_denied"
        : error instanceof PiEnvError
          ? (FILE_CODES[error.code] ?? "unknown")
          : "unknown";
    return new FileError(code, reason, path, error as Error);
  }

  /** One operation on `path`, worked out by name and checked to be inside the folder before the PC is asked about it. */
  async #at<T>(
    path: string,
    context: Context,
    work: (path: PcPath, opened: Opened) => Promise<T>,
  ): Promise<Result<T, FileError>> {
    try {
      const opened = await this.#connected(context);
      return { ok: true, value: await work(this.#inside(opened, path), opened) };
    } catch (error) {
      return { ok: false, error: this.#fail(error, path) };
    }
  }

  #inside({ root }: Opened, path: string, base: PcPath = root.asked): PcPath {
    const result = resolvePath(base, path);
    if (result.kind === "problem") {
      throw new ReadRefused(`The path ${JSON.stringify(path)} ${result.problem}.`);
    }
    partsInside(root, result.path);
    return result.path;
  }

  absolutePath(path: string, context: Context): Promise<Result<string, FileError>> {
    return this.#at(path, context, async (at) => formatPath(at));
  }

  async joinPath(parts: string[], context: Context): Promise<Result<string, FileError>> {
    const [first = ".", ...rest] = parts;
    try {
      const opened = await this.#connected(context);
      let at = this.#inside(opened, first);
      for (const part of rest) at = this.#inside(opened, part, at);
      return { ok: true, value: formatPath(at) };
    } catch (error) {
      return { ok: false, error: this.#fail(error, parts.join("/")) };
    }
  }

  canonicalPath(path: string, context: Context): Promise<Result<string, FileError>> {
    return this.#at(path, context, async (at, { session, root }) =>
      formatPath(await resolveBelow(session, root, at)),
    );
  }

  async exists(path: string, context: Context): Promise<Result<boolean, FileError>> {
    const found = await this.canonicalPath(path, context);
    if (found.ok) return { ok: true, value: true };
    return found.error.code === "not_found" ? { ok: true, value: false } : found;
  }

  /** The path's own metadata. A link, or a path through one, is refused: Pi's `edit` would follow it. */
  fileInfo(path: string, context: Context): Promise<Result<FileInfo, FileError>> {
    return this.#at(path, context, async (at, { session, root }) => {
      const found = await resolvePlain(session, root, at);
      if (found.info === undefined) throw new PiEnvError("ENOENT", path);
      return describe(found.path, found.info);
    });
  }

  openBinaryReader(
    path: string,
    _options: { noFollow?: boolean } | undefined,
    context: Context,
  ): Promise<Result<BinaryReader, FileError>> {
    return this.#at(path, context, async (at, { session, root }) => {
      const real = await resolveBelow(session, root, at);
      const { handle } = await openFile(session, real);
      return this.#reader(real, handle);
    });
  }

  #reader(path: PcPath, handle: number): BinaryReader {
    const name = formatPath(path);
    const on = async <T>(
      context: Context,
      work: (session: Requester) => Promise<T>,
    ): Promise<Result<T, FileError>> => {
      try {
        return { ok: true, value: await work((await this.#connected(context)).session) };
      } catch (error) {
        return { ok: false, error: this.#fail(error, name) };
      }
    };
    return {
      info: (context) =>
        on(context, async (session) =>
          describe(path, pathInfo((await ask(session, "fstat", { handle })).json)),
        ),
      read: (offset, length, context) =>
        on(context, async (session) => {
          const bytes = await readBytes(session, handle, offset, length);
          refuseBinary(bytes, offset);
          return bytes;
        }),
      scanLines: ({ startLine, endLine }, context) =>
        on(context, async (session) => {
          const { json } = await ask(session, "scanLines", {
            handle,
            startLine,
            ...(endLine === undefined ? {} : { endLine }),
          });
          return lineScan(json);
        }),
      close: async () => {
        const opened = await this.#opened;
        await (opened && ask(opened.session, "close", { handle }).catch(() => undefined));
      },
    };
  }

  /** A whole text file, to be changed and written back. */
  readTextFile(path: string, context: Context): Promise<Result<string, FileError>> {
    return this.#at(path, context, async (at, { session, root }) => {
      const found = await resolvePlain(session, root, at);
      const { handle, info } = await openFile(session, found.path);
      try {
        if (info.size > MAX_WHOLE_FILE_BYTES) throw tooLarge();
        const bytes = await readBytes(session, handle, 0, info.size);
        refuseBinary(bytes, 0);
        try {
          // The byte-order mark stays in the text: Pi's `edit` puts it back.
          return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
        } catch {
          throw new ReadRefused(
            "That file isn't UTF-8 text, so writing it back would damage it. MiPi doesn't edit it.",
          );
        }
      } finally {
        await ask(session, "close", { handle }).catch(() => undefined);
      }
    });
  }

  writeFile(
    path: string,
    content: string | Uint8Array,
    context: Context,
  ): Promise<Result<void, FileError>> {
    return this.#at(path, context, async (at, { session, root }) => {
      const payload = typeof content === "string" ? new TextEncoder().encode(content) : content;
      if (payload.length > MAX_WHOLE_FILE_BYTES) throw tooLarge();
      const found = await resolvePlain(session, root, at);
      if (found.info?.kind === "directory") throw new PiEnvError("EISDIR", path);
      if (found.info !== undefined && found.info.kind !== "file") {
        throw new PiEnvError("NOT_REGULAR", path);
      }
      if (context.abortSignal?.aborted) throw new PiEnvError("aborted", "Stopped");
      this.#acted = true;
      await session.request(
        "write",
        { path: formatPath(found.path), append: false, parents: true },
        { payload, timeoutMs: FILE_OP_TIMEOUT_MS },
      );
    });
  }

  async exec(
    command: string | readonly string[],
    options: ShellExecOptions | undefined,
    context: Context,
  ): Promise<Result<ShellExecResult, ExecutionError>> {
    const seconds = commandSeconds(options?.timeout);
    const { name } = this.#options.computer;
    // Stops the command when the call is stopped, or when taking its output fails.
    const stop = new AbortController();
    const onAbort = () => stop.abort();
    const { abortSignal } = context;
    let broken: Error | undefined;
    let decoders = outputDecoders();
    const emit = (text: string, stream: "stdout" | "stderr", skipped?: ShellOutputSkip) => {
      if (broken !== undefined) return;
      try {
        options?.onOutput?.(text, context, {
          stream,
          ...(skipped === undefined ? {} : { skipped }),
        });
      } catch (error) {
        // Never thrown into the socket's handler, where it would take the agent's other work down.
        broken = error instanceof Error ? error : new Error(String(error));
        stop.abort();
      }
    };
    try {
      const opened = await this.#connected(context);
      const cwd = await resolveBelow(
        opened.session,
        opened.root,
        this.#inside(opened, options?.cwd ?? this.cwd),
      );
      if (abortSignal?.aborted) throw new PiEnvError("aborted", "Stopped");
      abortSignal?.addEventListener("abort", onAbort, { once: true });
      this.#acted = true;
      const { json } = await opened.session.request(
        "exec",
        {
          ...(typeof command === "string" ? { command } : { argv: [...command] }),
          cwd: formatPath(cwd),
          env: options?.env ?? {},
          inheritEnv: options?.inheritEnv ?? true,
          timeoutMs: seconds * 1000,
          window: COMMAND_WINDOW,
        },
        {
          timeoutMs: seconds * 1000 + COMMAND_GRACE_MS,
          signal: stop.signal,
          onEvent: ({ json: event, payload }) => {
            if (event.kind !== "output") return;
            const stream = event.stream === "stderr" ? "stderr" : "stdout";
            const skipped = outputSkip(event.skipped);
            // What was left out may have held the rest of a character.
            if (skipped !== undefined) decoders = outputDecoders();
            emit(decoders[stream].decode(payload, { stream: true }), stream, skipped);
          },
        },
      );
      for (const stream of ["stdout", "stderr"] as const) {
        const rest = decoders[stream].decode();
        if (rest !== "") emit(rest, stream);
      }
      if (broken !== undefined) throw broken;
      if (typeof json.exitCode !== "number") {
        throw new ReadRefused("The computer didn't say how the command ended.");
      }
      return { ok: true, value: { exitCode: json.exitCode } };
    } catch (error) {
      if (broken !== undefined) {
        return { ok: false, error: new ExecutionError("callback_error", broken.message, broken) };
      }
      const reason = failureReason(error, name);
      if (reason === undefined) throw error;
      const code = error instanceof PiEnvError ? error.code : "unknown";
      switch (code) {
        case "timeout": {
          const failure = new ExecutionError(code, reason, error as Error);
          // Pi's tool then says that the command itself had ended, and with which code.
          const exited = error instanceof PiEnvError ? error.exited : undefined;
          if (exited !== undefined) failure.exited = { ...exited };
          return { ok: false, error: failure };
        }
        case "aborted":
        case "shell_unavailable":
        case "spawn_error":
          return { ok: false, error: new ExecutionError(code, reason, error as Error) };
        default:
          return { ok: false, error: new ExecutionError("unknown", reason, error as Error) };
      }
    } finally {
      abortSignal?.removeEventListener("abort", onAbort);
    }
  }

  /** Nothing to do: the call's session ends with the call, and the PC then kills what it started. */
  async cleanup(): Promise<void> {}

  async #unsupported(): Promise<Result<never, FileError>> {
    return {
      ok: false,
      error: new FileError("not_supported", "MiPi doesn't do that on the owner's computer."),
    };
  }

  openTextLineReader = this.#unsupported;
  readTextLines = this.#unsupported;
  readBinaryFile = this.#unsupported;
  appendFile = this.#unsupported;
  truncateFile = this.#unsupported;
  flushFile = this.#unsupported;
  flushDir = this.#unsupported;
  renameFile = this.#unsupported;
  listDir = this.#unsupported;
  openDirReader = this.#unsupported;
  watch = this.#unsupported;
  createDir = this.#unsupported;
  remove = this.#unsupported;
  createTempDir = this.#unsupported;
  createTempFile = this.#unsupported;
}

const ask = (session: Requester, op: string, fields: FrameJson) =>
  session.request(op, fields, { timeoutMs: FILE_OP_TIMEOUT_MS });

const tooLarge = (): ReadRefused =>
  new ReadRefused(
    `That is larger than the ${MAX_WHOLE_FILE_BYTES / 1024 / 1024} MB MiPi changes in one go.`,
  );

function describe(path: PcPath, info: PathInfo): FileInfo {
  if (info.kind === "other") throw new PiEnvError("NOT_REGULAR", formatPath(path));
  return {
    name: path.parts.at(-1) ?? path.root,
    path: formatPath(path),
    kind: info.kind,
    size: info.size,
    mtimeMs: info.mtimeMs,
  };
}

async function openFile(
  session: Requester,
  path: PcPath,
): Promise<{ readonly handle: number; readonly info: PathInfo }> {
  const { json } = await ask(session, "open", { path: formatPath(path), noFollow: true });
  // The PC's answer: a trust boundary.
  if (typeof json.handle !== "number") throw new ReadRefused("The computer didn't open the file.");
  const info = typeof json.info === "object" && json.info !== null ? (json.info as FrameJson) : {};
  return { handle: json.handle, info: pathInfo(info) };
}

/** Up to `length` bytes at `offset`; fewer only at the end of the file. */
async function readBytes(
  session: Requester,
  handle: number,
  offset: number,
  length: number,
): Promise<Uint8Array> {
  if (length > MAX_WHOLE_FILE_BYTES) throw tooLarge();
  const bytes = new Uint8Array(length);
  let read = 0;
  while (read < length) {
    const wanted = Math.min(PREAD_BYTES, length - read);
    const { payload } = await ask(session, "pread", {
      handle,
      offset: offset + read,
      length: wanted,
    });
    if (payload.length > wanted) {
      throw new ReadRefused("The computer returned too many file bytes.");
    }
    if (payload.length === 0) break;
    bytes.set(payload, read);
    read += payload.length;
  }
  return bytes.subarray(0, read);
}

const count = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) >= 0;

function lineScan(json: FrameJson): LineScan {
  const { newlines, start, end, firstLineEnd, lastLineStart, selectedBytes, firstLineBytes } = json;
  if (
    !count(newlines) ||
    !count(start) ||
    !count(end) ||
    !count(firstLineEnd) ||
    !count(lastLineStart) ||
    !count(selectedBytes) ||
    !count(firstLineBytes)
  ) {
    throw new ReadRefused("The computer gave an invalid line count.");
  }
  return { newlines, start, end, firstLineEnd, lastLineStart, selectedBytes, firstLineBytes };
}

/**
 * One decoder per stream, so a character split between two chunks survives. `pi-env` 1.12.0 sends whole characters, but
 * its protocol only says the text is UTF-8.
 */
const outputDecoders = () => ({
  stdout: new TextDecoder("utf-8", { fatal: false, ignoreBOM: true }),
  stderr: new TextDecoder("utf-8", { fatal: false, ignoreBOM: true }),
});

function outputSkip(value: unknown): ShellOutputSkip | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { bytes, newlines, endsWithNewline } = value as FrameJson;
  if (!count(bytes) || !count(newlines)) return undefined;
  return { bytes, newlines, endsWithNewline: endsWithNewline === true };
}
