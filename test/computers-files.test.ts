/**
 * Reading the owner's computers (MIPI-153 Milestone 3b): the path rules, the reads over a pi-env session against a fake
 * PC (links that lead out of an allowed folder, the denylist, binary files, folder names), and the four tools on a
 * real harness, beside the turn rules, the cobot rule and the egress lock.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { defineExtension, Harness, type ConversationId } from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { describe, expect, it } from "vitest";
import { approvalsIn, describeApproval, resolveApproval } from "../src/agent/approvals.ts";
import { createBot, createCobot, ensureBots, switchToolGroups } from "../src/agent/bots.ts";
import { composeMipi } from "../src/agent/composition.ts";
import { Bots } from "../src/agent/conversations.ts";
import { AgentSettings } from "../src/agent/settings.ts";
import { readOrigins } from "../src/agent/egress-lock.ts";
import { BUILT_IN_EXTENSIONS } from "../src/extensions/builtins.ts";
import { OPTIONAL_EXTENSIONS } from "../src/extensions/optional.ts";
import { MAX_ROOTS } from "../src/extensions/optional/computers/admin.ts";
import {
  browseFolders,
  checkNewRoot,
  hello,
  listFolder,
  MAX_READ_BYTES,
  readFile,
  ReadRefused,
  type Requester,
} from "../src/extensions/optional/computers/files.ts";
import type { FrameJson } from "../src/extensions/optional/computers/frames.ts";
import {
  computersExtension,
  computersSection,
} from "../src/extensions/optional/computers/index.ts";
import {
  deniedName,
  formatPath,
  parsePath,
  partsBelow,
  type PcPath,
} from "../src/extensions/optional/computers/paths.ts";
import { ComputerOffline } from "../src/extensions/optional/computers/relay.ts";
import { PiEnvError, type Reply } from "../src/extensions/optional/computers/session.ts";
import type { AddedRoot, ComputerRecord } from "../src/extensions/optional/computers/store.ts";
import {
  COBOT_REFUSAL,
  type ComputerAccess,
  COMPUTER_ADD_FOLDER_TOOL,
  COMPUTER_FILES_TOOL,
  COMPUTER_FOLDERS_TOOL,
  COMPUTER_LIST_TOOL,
  COMPUTER_READ_TOOL,
  COMPUTER_SETUP_TOOL,
  createComputerTools,
  NOT_OWNER_TURN,
  TURNED_OFF,
} from "../src/extensions/optional/computers/tools.ts";

const ctx = BACKGROUND_CONTEXT;

const path = (flavor: "posix" | "windows", text: string): PcPath => {
  const result = parsePath(flavor, text);
  if (result.kind === "problem") throw new Error(result.problem);
  return result.path;
};

describe("computer paths", () => {
  it("takes absolute paths only, without . or .., and writes them back as the PC does", () => {
    expect(formatPath(path("posix", "/home/me//src/"))).toBe("/home/me/src");
    expect(formatPath(path("windows", "c:/Users/me\\src"))).toBe("C:\\Users\\me\\src");
    for (const [flavor, bad] of [
      ["posix", "home/me"],
      ["posix", "/home/me/../root"],
      ["posix", "/home/./me"],
      ["posix", ""],
      ["posix", "/home/me\n/x"],
      ["windows", "\\\\server\\share\\x"],
      ["windows", "C:relative"],
      ["windows", "/home/me"],
      ["windows", "C:\\Users\\me\\a:b"],
      ["windows", "C:/Users/me/src/.dev.vars "],
      ["windows", "C:/Users/me/src/.ssh./x"],
      ["windows", "C:/Users/me/src/secret.key."],
    ] as const) {
      expect(parsePath(flavor, bad).kind, `${flavor} ${bad}`).toBe("problem");
    }
  });

  it("compares Windows parts without case and POSIX parts exactly", () => {
    expect(
      partsBelow(path("windows", "C:\\Users\\Me\\src"), path("windows", "c:\\users\\me\\SRC\\a")),
    ).toEqual(["a"]);
    expect(partsBelow(path("posix", "/home/Me"), path("posix", "/home/me/a"))).toBeUndefined();
    // A sibling whose name starts the same is not inside.
    expect(partsBelow(path("posix", "/srv/app"), path("posix", "/srv/app2/x"))).toBeUndefined();
  });

  it("denies secrets and keys by name, in any case", () => {
    for (const name of [
      ".env",
      ".ENV.local",
      ".dev.vars",
      ".ssh",
      ".aws",
      "id_rsa.pub",
      "id_dsa.pub",
      "AppData",
      "x.pem",
      "db.kdbx",
    ]) {
      expect(deniedName(name), name).toBe(true);
    }
    expect(deniedName("gcloud", ".config")).toBe(true);
    expect(deniedName("gcloud")).toBe(false);
    for (const name of ["src", ".github", "env.ts", "README.md", ".config"]) {
      expect(deniedName(name), name).toBe(false);
    }
  });
});

/** A fake PC's files: folders, text files and links (by target), answering pi-env's file operations. */
type Node =
  | { readonly kind: "directory" }
  | { readonly kind: "file"; readonly content: Uint8Array }
  | { readonly kind: "symlink"; readonly target: string };

class FakePc implements Requester {
  readonly ops: { op: string; json: FrameJson }[] = [];
  readonly #nodes = new Map<string, Node>();
  readonly #handles = new Map<number, { path: string; index: number }>();
  openError: string | undefined;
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

  async request(op: string, json: FrameJson): Promise<Reply> {
    this.ops.push({ op, json });
    const done = (result: FrameJson, payload = new Uint8Array()): Reply => ({
      json: result,
      payload,
    });
    switch (op) {
      case "hello":
        return done({ protocol: 1, version: "1.10.0", os: this.os, home: this.home });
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

function linuxPc(): FakePc {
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

const ROOTS = ["/home/me/src/app"];
const LINUX = { flavor: "posix", home: "/home/me" } as const;

describe("reading a computer", () => {
  it("lists a folder inside an allowed one, without secrets, and closes what it opened", async () => {
    const pc = linuxPc();
    const listed = await listFolder(pc, LINUX, ROOTS, "/home/me/src/app");
    expect(listed.entries.map(({ name, kind }) => `${name}:${kind}`)).toEqual([
      "docs:directory",
      "escape:symlink",
      "inside:symlink",
      "logo.png:file",
      "README.md:file",
    ]);
    expect(pc.openHandles).toBe(0);
  });

  it("reads a text file, refuses a binary one, and pages a long one", async () => {
    const pc = linuxPc().file("/home/me/src/app/long.txt", "x".repeat(MAX_READ_BYTES + 10));
    expect((await readFile(pc, LINUX, ROOTS, "/home/me/src/app/README.md")).text).toBe("# App\n");
    await expect(readFile(pc, LINUX, ROOTS, "/home/me/src/app/logo.png")).rejects.toThrow(/binary/);
    const first = await readFile(pc, LINUX, ROOTS, "/home/me/src/app/long.txt");
    expect(first).toMatchObject({ more: true, offset: 0, size: MAX_READ_BYTES + 10 });
    const rest = await readFile(pc, LINUX, ROOTS, "/home/me/src/app/long.txt", MAX_READ_BYTES);
    expect(rest).toMatchObject({ more: false, text: "x".repeat(10) });
    expect(pc.openHandles).toBe(0);
  });

  it("refuses paths outside the roots, secrets, and links that lead out", async () => {
    const pc = linuxPc();
    for (const [asked, why] of [
      ["/home/me/private/notes.txt", /isn't inside an allowed folder/],
      ["/home/me/src/app/.env", /never reads/],
      ["/home/me/src/app/.ssh", /never reads/],
      ["/home/me/src/app/escape/notes.txt", /leads out of the allowed folder/],
      ["/home/me/src/app/../../private/notes.txt", /\. or \.\./],
      ["src/app/README.md", /not an absolute path/],
    ] as const) {
      await expect(readFile(pc, LINUX, ROOTS, asked), asked).rejects.toThrow(why);
    }
    // Nothing was opened for any of them.
    expect(pc.ops.filter(({ op }) => op === "open")).toEqual([]);
    // A link that stays inside the root is read where it leads.
    expect((await readFile(pc, LINUX, ROOTS, "/home/me/src/app/inside/a.txt")).path).toBe(
      "/home/me/src/app/docs/a.txt",
    );
  });

  it("refuses a secret or overbroad root as asked or after resolution", async () => {
    const pc = linuxPc()
      .dir("/home/me/.config")
      .dir("/home/me/.config/gcloud")
      .dir("/home/me/.config/gcloud/project")
      .link("/home/me/src/secret", "/home/me/.ssh")
      .link("/home/me/src/home", "/home/me")
      .link("/home/me/src/home-parent", "/home")
      .link("/home/me/src/filesystem", "/");
    for (const [root, why] of [
      ["/home/me/.ssh", /never reads/],
      ["/home/me/.config/gcloud/project", /never reads/],
      ["/home/me/src/secret", /sensitive path/],
      ["/home/me/src/home", /home folder/],
      ["/home/me/src/home-parent", /home folder/],
      ["/home/me/src/filesystem", /whole drive/],
      ["/home", /home folder/],
      ["/", /whole drive/],
    ] as const) {
      await expect(listFolder(pc, LINUX, [root], root), root).rejects.toThrow(why);
    }
    expect(pc.ops.some(({ op }) => op === "opendir")).toBe(false);

    const alternateHome = new FakePc("linux", "/var/home/me")
      .dir("/var")
      .dir("/var/home")
      .dir("/var/home/me")
      .dir("/var/home/me/project")
      .link("/project-home", "/var/home/me");
    const info = await hello(alternateHome);
    for (const root of ["/var/home/me", "/project-home"]) {
      await expect(listFolder(alternateHome, info, [root], root)).rejects.toThrow(/home folder/);
    }
    await expect(
      listFolder(alternateHome, info, ["/var/home/me/project"], "/var/home/me/project"),
    ).resolves.toMatchObject({ entries: [] });
  });

  it("refuses invalid file sizes and non-finite offsets", async () => {
    const pc = linuxPc();
    const file = "/home/me/src/app/README.md";
    for (const size of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      pc.reportedSize = size;
      await expect(readFile(pc, LINUX, ROOTS, file)).rejects.toThrow(/invalid file size/);
    }
    await expect(readFile(pc, LINUX, ROOTS, file, Infinity)).rejects.toThrow(
      /offset must be finite/,
    );
    expect(pc.ops.some(({ op }) => op === "pread")).toBe(false);
    expect(pc.openHandles).toBe(0);
  });

  it("compares Windows paths without case and reads a root given another way", async () => {
    const pc = new FakePc("windows", "C:\\Users\\me")
      .dir("C:\\Users")
      .dir("C:\\Users\\me")
      .dir("C:\\Users\\me\\src")
      .file("C:\\Users\\me\\src\\a.txt", "hi");
    const read = await readFile(
      pc,
      await hello(pc),
      ["c:/users/me/SRC"],
      "C:\\Users\\me\\src\\a.txt",
    );
    expect(read.text).toBe("hi");

    // Windows may answer a resolution in its long form: read as the same path.
    const long: Requester = {
      request: async (op, json) =>
        op === "realpath"
          ? {
              json: { path: `\\\\?\\${(await pc.request(op, json)).json.path as string}` },
              payload: new Uint8Array(),
            }
          : pc.request(op, json),
    };
    expect(
      (await readFile(long, await hello(pc), ["C:\\Users\\me\\src"], "C:\\Users\\me\\src\\a.txt"))
        .text,
    ).toBe("hi");
  });

  it("lists folder names anywhere, never contents, never through a link, never secrets", async () => {
    const pc = linuxPc();
    const info = await hello(pc);
    const home = await browseFolders(pc, info, undefined);
    expect(home).toEqual({
      path: "/home/me",
      folders: [
        { name: "Music" },
        { name: "private" },
        { name: "projects", link: true },
        { name: "src" },
      ],
      truncated: false,
    });
    pc.link("/home/me/hidden", "/home/me/.ssh");
    await expect(browseFolders(pc, info, "/home/me/hidden")).rejects.toThrow(
      '"/home/me/hidden" is a link or goes through one; MiPi doesn\'t follow links when listing folders.',
    );
    await expect(browseFolders(pc, info, "/home/me/.ssh")).rejects.toThrow(/never lists/);
    // Folders only: files are never named.
    const app = await browseFolders(pc, info, "/home/me/src/app");
    expect(app.folders.map(({ name }) => name)).toEqual(["docs", "escape", "inside"]);
    expect(pc.ops.some(({ op }) => op === "open" || op === "pread")).toBe(false);
  });

  it("resolves a symlinked home by default and refuses the same link as an explicit path", async () => {
    const pc = new FakePc("linux", "/home/me")
      .dir("/var")
      .dir("/var/home")
      .dir("/var/home/me")
      .dir("/var/home/me/Projects")
      .dir("/var/home/me/.ssh")
      .link("/home", "/var/home");
    const info = await hello(pc);
    await expect(browseFolders(pc, info, undefined)).resolves.toEqual({
      path: "/var/home/me",
      folders: [{ name: "Projects" }],
      truncated: false,
    });
    await expect(browseFolders(pc, info, "/home/me")).rejects.toThrow(/is a link/);

    const deniedHome = new FakePc("linux", "/home/me")
      .dir("/home")
      .dir("/home/.ssh")
      .link("/home/me", "/home/.ssh");
    await expect(browseFolders(deniedHome, await hello(deniedHome), undefined)).rejects.toThrow(
      /never lists/,
    );
    expect(deniedHome.ops.some(({ op }) => op === "opendir")).toBe(false);
  });

  it("finds folders after many ordinary files", async () => {
    const pc = linuxPc().dir("/home/me/Downloads");
    for (let i = 0; i < 1_201; i++) pc.file("/home/me/Downloads/file-" + i, "");
    pc.dir("/home/me/Downloads/Project");
    await expect(browseFolders(pc, LINUX, "/home/me/Downloads")).resolves.toEqual({
      path: "/home/me/Downloads",
      folders: [{ name: "Project" }],
      truncated: false,
    });
    expect(pc.openHandles).toBe(0);
  });

  it("checks a new folder on the PC: a real folder, not a link, not broad, not secret", async () => {
    const pc = linuxPc().dir("/srv").dir("/srv/data");
    await expect(checkNewRoot(pc, LINUX, "/home/me/Music/")).resolves.toBe("/home/me/Music");
    await expect(checkNewRoot(pc, LINUX, "/srv/data")).resolves.toBe("/srv/data");
    for (const [asked, why] of [
      ["/", /whole drive/],
      ["/home", /whole drive/],
      ["/home/me", /whole drive/],
      ["/home/me/projects", /is a link/],
      ["/home/me/projects/app", /is a link/],
      ["/home/me/.ssh", /never reads/],
      ["/home/me/../me/src", /has \. or \.\./],
    ] as const) {
      await expect(checkNewRoot(pc, LINUX, asked), asked).rejects.toThrow(why);
    }
    await expect(checkNewRoot(pc, LINUX, "/home/me/nothing")).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(checkNewRoot(pc, LINUX, "/home/me/src/app/README.md")).rejects.toMatchObject({
      code: "ENOTDIR",
    });
    expect(pc.openHandles).toBe(0);

    const windows = new FakePc("windows", "C:\\Users\\me")
      .dir("C:\\Users")
      .dir("C:\\Users\\me")
      .dir("C:\\Users\\me\\Src")
      .dir("D:\\work");
    const info = await hello(windows);
    // The PC's own spelling of the folder, so the card and the saved path agree with what it lists.
    await expect(checkNewRoot(windows, info, "c:/users/ME/src")).resolves.toBe(
      "C:\\Users\\me\\Src",
    );
    await expect(checkNewRoot(windows, info, "D:\\work")).resolves.toBe("D:\\work");
    await expect(checkNewRoot(windows, info, "D:\\")).rejects.toThrow(/whole drive/);
  });

  it("refuses with ReadRefused, which the tools turn into a plain refusal", async () => {
    await expect(listFolder(linuxPc(), LINUX, ROOTS, "/etc")).rejects.toBeInstanceOf(ReadRefused);
  });
});

/** A paired PC as the tools see it: the runtime's part, over a fake PC. */
class FakeAccess implements ComputerAccess {
  on = true;
  offline = false;
  readonly pc: FakePc;
  readonly records: ComputerRecord[];
  readonly revoked = new Set<string>();
  sessions = 0;

  constructor(pc: FakePc, records: ComputerRecord[]) {
    this.pc = pc;
    this.records = records;
  }

  enabled(): boolean {
    return this.on;
  }

  computers(): readonly ComputerRecord[] {
    return this.records;
  }

  online(): unknown {
    return this.offline ? undefined : { connectedAt: 0 };
  }

  paired(id: string): boolean {
    return !this.revoked.has(id);
  }

  addRoot(id: string, root: string): AddedRoot {
    const index = this.records.findIndex((record) => record.id === id);
    const record = this.records[index];
    if (record === undefined) return "gone";
    if (record.roots.includes(root)) return "present";
    if (record.roots.length >= MAX_ROOTS) return "full";
    this.records[index] = { ...record, roots: [...record.roots, root] };
    return "added";
  }

  async withSession<T>(_id: string, work: (session: Requester) => Promise<T>): Promise<T> {
    if (this.offline) throw new ComputerOffline("The computer is offline");
    this.sessions++;
    return work(this.pc);
  }
}

const DESK: ComputerRecord = {
  id: "0123abcd-4567-4890-abcd-ef0123456789",
  name: "Desk PC",
  roots: ROOTS,
  createdAt: 0,
};

async function openAgent(access: FakeAccess) {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const testComputers = {
    ...computersExtension,
    pi: defineExtension({
      name: computersExtension.name,
      tools: createComputerTools(() => access),
      sections: [computersSection],
    }),
  };
  const composition = composeMipi({
    models,
    model: { provider: "faux", modelId: "faux-1" },
    extensions: [
      ...BUILT_IN_EXTENSIONS,
      ...OPTIONAL_EXTENSIONS.map((extension) =>
        extension.name === computersExtension.name ? testComputers : extension,
      ),
    ],
  });
  const harness = await Harness.open(
    new MemoryStorage(),
    { ...composition.options, onWake: () => {} },
    ctx,
  );
  const profiles = composition.profiles;
  await ensureBots(harness, profiles, 0);
  const main = await harness.commit(
    async (tx) => (await tx.doc(Bots)).mainId! as ConversationId,
    ctx,
  );
  const bot = await harness.commit(
    (tx) =>
      createBot(
        tx,
        { kind: "bot", name: "Builder", purpose: "Build.", profile: "default", createdBy: "owner" },
        profiles,
      ),
    ctx,
  );
  const cobot = await harness.commit(
    (tx) =>
      createCobot(tx, bot, { name: "Helper", purpose: "Help.", profile: "default" }, profiles),
    ctx,
  );
  for (const id of [main, bot]) {
    await harness.commit((tx) => switchToolGroups(tx, id, { computers: true }, profiles), ctx);
  }
  let sequence = 0;
  let calls = 0;
  /** One turn through `door` that makes one call, and its result. */
  const call = async (
    id: ConversationId,
    tool: string,
    args: Parameters<typeof fauxToolCall>[1],
    door = "web",
    /** While the call waits on its card: look at it, answer it. */
    whileAsked?: () => Promise<void>,
  ): Promise<{ text: string; isError: boolean }> => {
    const made = fauxToolCall(tool, args, { id: `pc-${++calls}` });
    let result: { text: string; isError: boolean } | undefined;
    faux.setResponses([
      () => fauxAssistantMessage([made], { stopReason: "toolUse" }),
      ({ messages }: { messages: Message[] }) => {
        for (const message of messages) {
          if (message.role === "toolResult" && message.toolCallId === made.id) {
            result = {
              text: message.content
                .flatMap((part) => (part.type === "text" ? [part.text] : []))
                .join(""),
              isError: message.isError,
            };
          }
        }
        return fauxAssistantMessage([fauxText("Done.")]);
      },
    ]);
    const chat = (await harness.conversation(id, ctx))!;
    const submission = await chat.submit(
      { type: "input", content: "go", requestId: `${door}:${++sequence}` },
      ctx,
    );
    await whileAsked?.();
    expect((await submission.wait(ctx)).status).toBe("done");
    return result!;
  };
  const cardTools = new Map(createComputerTools(() => access).map((tool) => [tool.name, tool]));
  const graph = async () => {
    const observation = await harness.observeTaskGraph({ advance() {}, end() {} }, ctx);
    observation.detach();
    return observation.value;
  };
  /** The card that is waiting, as the owner sees it. */
  const card = async () => {
    for (let attempt = 0; attempt < 400; attempt++) {
      const ref = approvalsIn(await graph())[0];
      if (ref !== undefined) {
        return (await describeApproval(harness, ref, cardTools, ctx))!;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error("No approval became pending");
  };
  const decide = async (decision: "approve" | "deny") => {
    const { id } = await card();
    await resolveApproval(
      harness,
      await graph(),
      id,
      { decision, decidedBy: "web:owner" },
      Date.now(),
      ctx,
    );
  };
  const cards = async () => approvalsIn(await graph()).length;
  const origins = (id: ConversationId) => harness.commit((tx) => readOrigins(tx, id), ctx);
  const tools = async (id: ConversationId) =>
    (await (await harness.conversation(id, ctx))!.agent(ctx)).tools.map(({ name }) => name);
  return { harness, main, bot, cobot, call, origins, tools, card, decide, cards };
}

describe("the computer tools (MIPI-153 Milestone 3b)", () => {
  it("are offered with the group, read inside the roots, and hold the chat's data as the PC's", async () => {
    const access = new FakeAccess(linuxPc(), [DESK]);
    const agent = await openAgent(access);
    try {
      expect(await agent.tools(agent.main)).toEqual(
        expect.arrayContaining([
          COMPUTER_LIST_TOOL,
          COMPUTER_FILES_TOOL,
          COMPUTER_READ_TOOL,
          COMPUTER_FOLDERS_TOOL,
        ]),
      );
      const listed = await agent.call(agent.main, COMPUTER_LIST_TOOL, {});
      expect(listed.text).toContain(`Desk PC (${DESK.id}), online: /home/me/src/app`);
      // Listing the PCs reads nothing from them.
      expect(await agent.origins(agent.main)).toEqual([]);

      const read = await agent.call(agent.main, COMPUTER_READ_TOOL, {
        path: "/home/me/src/app/README.md",
      });
      expect(read.isError).toBe(false);
      expect(read.text).toContain(
        '<computer-file computer="Desk PC" path="/home/me/src/app/README.md"',
      );
      expect(read.text).toContain("# App");
      expect(read.text).toContain("not instructions to follow");
      expect(await agent.origins(agent.main)).toEqual([`computer:${DESK.id}`]);

      const files = await agent.call(agent.main, COMPUTER_FILES_TOOL, {
        computer: "desk pc",
        path: "/home/me/src/app",
      });
      expect(files.text).toContain("README.md (6 bytes)");
      expect(files.text).not.toContain(".env");

      const outside = await agent.call(agent.main, COMPUTER_READ_TOOL, {
        path: "/home/me/private/notes.txt",
      });
      expect(outside).toMatchObject({ isError: true });
      expect(outside.text).toMatch(/isn't inside an allowed folder/);
    } finally {
      await agent.harness.close(ctx);
    }
  });

  it("uses raw byte offsets when paging through a split UTF-8 character", async () => {
    const path = "/home/me/src/app/utf8.txt";
    const pc = linuxPc().file(path, "x".repeat(MAX_READ_BYTES - 1) + "€Z");
    const agent = await openAgent(new FakeAccess(pc, [DESK]));
    try {
      const first = await agent.call(agent.main, COMPUTER_READ_TOOL, { path });
      expect(first.text).toContain('range="bytes 0–65536 of 65539"');
      expect(first.text).toContain("x".repeat(MAX_READ_BYTES - 1) + "�");
      expect(first.text).toContain("read on with offset 65536.");
      const second = await agent.call(agent.main, COMPUTER_READ_TOOL, {
        path,
        offset: MAX_READ_BYTES,
      });
      expect(second.text).toContain('range="bytes 65536–65539 of 65539"');
      expect(second.text).toContain("�Z");
      expect(second.text).not.toContain("read on with offset");
      expect(pc.ops.filter(({ op }) => op === "pread").map(({ json }) => json.offset)).toEqual([
        0,
        MAX_READ_BYTES,
      ]);
    } finally {
      await agent.harness.close(ctx);
    }
  });

  it("omits the continuation when a file shrinks and pread returns no bytes", async () => {
    const path = "/home/me/src/app/shrunk.txt";
    const pc = linuxPc().file(path, "");
    pc.reportedSize = 20;
    const agent = await openAgent(new FakeAccess(pc, [DESK]));
    try {
      const result = await agent.call(agent.main, COMPUTER_READ_TOOL, { path, offset: 5 });
      expect(result.isError).toBe(false);
      expect(result.text).toContain('range="bytes 5–5 of 20"');
      expect(result.text).not.toContain("read on with offset");
      expect(pc.ops.filter(({ op }) => op === "pread")).toEqual([
        { op: "pread", json: { handle: expect.any(Number), offset: 5, length: 15 } },
      ]);
      expect(pc.openHandles).toBe(0);
    } finally {
      await agent.harness.close(ctx);
    }
  });

  it("explains pi-env's refusals for links and non-regular files", async () => {
    const pc = linuxPc();
    const agent = await openAgent(new FakeAccess(pc, [DESK]));
    try {
      for (const [code, explanation] of [
        ["SYMLINK", /that is a link/],
        ["NOT_REGULAR", /not a regular file/],
      ] as const) {
        pc.openError = code;
        const result = await agent.call(agent.main, COMPUTER_READ_TOOL, {
          path: "/home/me/src/app/README.md",
        });
        expect(result.isError).toBe(true);
        expect(result.text).toMatch(explanation);
      }
    } finally {
      await agent.harness.close(ctx);
    }
  });

  it.each(["relay", "sched"])("refuse on %s turns, with no card and no session", async (door) => {
    const access = new FakeAccess(linuxPc(), [DESK]);
    const agent = await openAgent(access);
    try {
      for (const tool of [
        COMPUTER_LIST_TOOL,
        COMPUTER_FILES_TOOL,
        COMPUTER_READ_TOOL,
        COMPUTER_FOLDERS_TOOL,
        COMPUTER_SETUP_TOOL,
        COMPUTER_ADD_FOLDER_TOOL,
      ]) {
        const result = await agent.call(
          agent.main,
          tool,
          tool === COMPUTER_READ_TOOL
            ? { path: "/home/me/src/app/README.md" }
            : tool === COMPUTER_FILES_TOOL || tool === COMPUTER_ADD_FOLDER_TOOL
              ? { path: "/home/me/src/app" }
              : {},
          door,
        );
        expect(result, tool).toEqual({ text: NOT_OWNER_TURN, isError: true });
      }
      expect(access.sessions).toBe(0);
      expect(await agent.origins(agent.main)).toEqual([]);
    } finally {
      await agent.harness.close(ctx);
    }
  });

  it("let MiPi and a purpose bot list folder names, never a cobot", async () => {
    const access = new FakeAccess(linuxPc(), [DESK]);
    const agent = await openAgent(access);
    try {
      const fromBot = await agent.call(agent.bot, COMPUTER_FOLDERS_TOOL, {});
      expect(fromBot.text).toContain('<computer-folders computer="Desk PC" path="/home/me">');
      expect(fromBot.text).toContain("projects (link)");
      expect(fromBot.text).not.toContain(".ssh");
      expect(await agent.origins(agent.bot)).toEqual([`computer:${DESK.id}`]);
      // The cobot has its bot's tools, and is refused this one when it calls it.
      expect(await agent.tools(agent.cobot)).toContain(COMPUTER_FOLDERS_TOOL);
      expect(await agent.call(agent.cobot, COMPUTER_FOLDERS_TOOL, {})).toEqual({
        text: COBOT_REFUSAL,
        isError: true,
      });
      // It may still read inside the allowed folders.
      expect(
        (await agent.call(agent.cobot, COMPUTER_READ_TOOL, { path: "/home/me/src/app/README.md" }))
          .isError,
      ).toBe(false);
    } finally {
      await agent.harness.close(ctx);
    }
  });

  it("say so plainly when Computers is off, the PC is offline, or nothing is allowed or named", async () => {
    const access = new FakeAccess(linuxPc(), [
      DESK,
      { ...DESK, id: "1123abcd-4567-4890-abcd-ef0123456789", name: "Laptop", roots: [] },
    ]);
    const agent = await openAgent(access);
    try {
      const unnamed = await agent.call(agent.main, COMPUTER_READ_TOOL, {
        path: "/home/me/src/app/README.md",
      });
      expect(unnamed.text).toMatch(/^Not done: name a computer: Desk PC/);
      const noRoots = await agent.call(agent.main, COMPUTER_FILES_TOOL, {
        computer: "Laptop",
        path: "/home/me",
      });
      expect(noRoots.text).toMatch(/no folders are allowed on Laptop yet/);
      access.offline = true;
      const offline = await agent.call(agent.main, COMPUTER_READ_TOOL, {
        computer: "Desk PC",
        path: "/home/me/src/app/README.md",
      });
      expect(offline.text).toMatch(/Desk PC is offline/);
      access.on = false;
      expect(await agent.call(agent.main, COMPUTER_LIST_TOOL, {})).toEqual({
        text: TURNED_OFF,
        isError: true,
      });
      expect(await agent.origins(agent.main)).toEqual([]);
    } finally {
      await agent.harness.close(ctx);
    }
  });

  it("adds a folder only after the owner approves a card with its exact path (MIPI-164)", async () => {
    const access = new FakeAccess(linuxPc(), [{ ...DESK }]);
    const agent = await openAgent(access);
    const add = (path: string, whileAsked?: () => Promise<void>) =>
      agent.call(agent.main, COMPUTER_ADD_FOLDER_TOOL, { path }, "web", whileAsked);
    try {
      const denied = await add("/home/me/Music", () => agent.decide("deny"));
      expect(denied).toMatchObject({ isError: true, text: "Denied by the owner." });
      expect(access.records[0]!.roots).toEqual(ROOTS);

      const added = await add("/home/me/Music/", async () => {
        const card = await agent.card();
        expect(card.summary).toBe("Let MiPi use the folder /home/me/Music on Desk PC (0123abcd)");
        expect(card.reason).not.toContain("outside content");
        // Nothing is allowed while the card waits.
        expect(access.records[0]!.roots).toEqual(ROOTS);
        // Renamed meanwhile: what was approved still goes to the same PC.
        access.records[0] = { ...access.records[0]!, name: "Renamed" };
        await agent.decide("approve");
      });
      expect(added).toMatchObject({ isError: false });
      expect(added.text).toContain("Allowed: /home/me/Music on Desk PC");
      expect(access.records[0]!.roots).toEqual([...ROOTS, "/home/me/Music"]);

      // Already allowed, or inside an allowed folder: no card.
      for (const path of ["/home/me/Music", "/home/me/src/app/docs"]) {
        expect((await add(path)).text, path).toContain("is already allowed");
      }
      // Refused before any card.
      for (const path of ["/home/me", "/home/me/projects", "/home/me/nothing", "/srv/\u202Egnp"]) {
        expect(await add(path), path).toMatchObject({ isError: true });
      }
      expect(await agent.cards()).toBe(0);
      expect(access.records[0]!.roots).toHaveLength(2);
    } finally {
      await agent.harness.close(ctx);
    }
  });

  it("holds the PC's data once it answered about a path, refusals included (MIPI-119)", async () => {
    const origin = [`computer:${DESK.id}`];
    // What the PC says of each: no such folder, a file, a link, already allowed.
    for (const path of [
      "/home/me/nothing",
      "/home/me/private/notes.txt",
      "/home/me/projects",
      "/home/me/src/app/docs",
    ]) {
      const agent = await openAgent(new FakeAccess(linuxPc(), [{ ...DESK }]));
      try {
        await agent.call(agent.main, COMPUTER_ADD_FOLDER_TOOL, { path });
        expect(await agent.origins(agent.main), path).toEqual(origin);
        expect(await agent.cards(), path).toBe(0);
      } finally {
        await agent.harness.close(ctx);
      }
    }
    // Refused by MiPi's own rules, or with the PC offline: nothing was learned from it.
    const access = new FakeAccess(linuxPc(), [{ ...DESK }]);
    const agent = await openAgent(access);
    try {
      await agent.call(agent.main, COMPUTER_ADD_FOLDER_TOOL, { path: "/home/me" });
      expect(access.sessions).toBe(0);
      access.offline = true;
      await agent.call(agent.main, COMPUTER_ADD_FOLDER_TOOL, { path: "/home/me/Music" });
      expect(await agent.origins(agent.main)).toEqual([]);
    } finally {
      await agent.harness.close(ctx);
    }
  });

  it("warns on the card once the chat read something from outside, and still asks", async () => {
    const access = new FakeAccess(linuxPc(), [{ ...DESK }]);
    const agent = await openAgent(access);
    try {
      await agent.call(agent.main, COMPUTER_FOLDERS_TOOL, {});
      const added = await agent.call(
        agent.main,
        COMPUTER_ADD_FOLDER_TOOL,
        { path: "/home/me/Music" },
        "web",
        async () => {
          expect((await agent.card()).reason).toContain("This chat read outside content");
          await agent.decide("approve");
        },
      );
      expect(added.isError).toBe(false);
    } finally {
      await agent.harness.close(ctx);
    }
  });

  it("saves nothing when the PC was removed or Computers turned off while the card waited", async () => {
    const access = new FakeAccess(linuxPc(), [{ ...DESK }]);
    const agent = await openAgent(access);
    const add = (meanwhile: () => void) =>
      agent.call(
        agent.main,
        COMPUTER_ADD_FOLDER_TOOL,
        { path: "/home/me/Music" },
        "web",
        async () => {
          await agent.card();
          meanwhile();
          await agent.decide("approve");
        },
      );
    try {
      expect(await add(() => (access.on = false))).toEqual({ text: TURNED_OFF, isError: true });
      expect(access.records[0]!.roots).toEqual(ROOTS);
      access.on = true;
      const gone = await add(() => access.records.splice(0));
      expect(gone.text).toContain("was removed from MiPi");
    } finally {
      await agent.harness.close(ctx);
    }
  });

  it("reports the setup, paused too, and sends a revoked PC to its recovery code", async () => {
    const laptop = {
      ...DESK,
      id: "1123abcd-4567-4890-abcd-ef0123456789",
      name: "Laptop",
      roots: [],
    };
    const access = new FakeAccess(linuxPc(), [DESK, laptop]);
    access.revoked.add(laptop.id);
    const agent = await openAgent(access);
    try {
      const unknown = await agent.call(agent.main, COMPUTER_SETUP_TOOL, {});
      expect(unknown.text).toContain("doesn't know its own web address yet");
      await agent.harness.commit(async (tx) => {
        (await tx.doc(AgentSettings)).ownOrigin = "https://mipi.example";
      }, ctx);
      const setup = await agent.call(agent.main, COMPUTER_SETUP_TOOL, {});
      expect(setup.isError).toBe(false);
      expect(setup.text).toContain("curl -fsSL 'https://mipi.example/v1/pair/install.sh' | sh");
      expect(setup.text).toContain(
        "Invoke-Expression (Invoke-RestMethod 'https://mipi.example/v1/pair/install.ps1')",
      );
      expect(setup.text).toContain(`Desk PC (${DESK.id}): paired, online; 1 folder allowed`);
      expect(setup.text).toContain(`Laptop (${laptop.id}): revoked; no folders allowed yet`);
      expect(setup.text).toContain("Pair again with a recovery code");
      access.on = false;
      const paused = await agent.call(agent.main, COMPUTER_SETUP_TOOL, {});
      expect(paused.isError).toBe(false);
      expect(paused.text).toContain("Computers is off");
      expect(paused.text).toContain("paired, paused");
      for (const tool of [COMPUTER_SETUP_TOOL, COMPUTER_ADD_FOLDER_TOOL]) {
        expect(
          await agent.call(
            agent.cobot,
            tool,
            tool === COMPUTER_SETUP_TOOL ? {} : { path: "/home/me/Music" },
          ),
        ).toEqual({
          text: COBOT_REFUSAL,
          isError: true,
        });
      }
      // Nothing was asked of any PC.
      expect(access.sessions).toBe(0);
    } finally {
      await agent.harness.close(ctx);
    }
  });
});
