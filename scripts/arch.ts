/**
 * The architecture map (MIPI-103): a model of MiPi read from its source, and one HTML page drawn from it. Pure: it takes
 * the files' text and returns data or HTML, so tests run it on made-up files. `scripts/arch-map.ts` reads the repo and
 * writes the page.
 *
 * Nothing here is a list to keep up by hand. Areas come from folder names, edges from import statements, tools from
 * the profile table and the `name` they are registered under, routes and Durable Object calls from the Worker's own
 * code, ledger entries from `docs/pi-durable-ledger.md`. The prose (`docs/architecture.md`) is the one part written by
 * hand. The output depends only on the input, so running it twice gives the same page.
 */
import { dirname, join, normalize } from "node:path";
import {
  boundaryProblems,
  importSpecifiers,
  redirectErrorProblems,
  sessionCoreProblems,
  type BoundaryProblem,
  type SourceFile,
} from "./boundaries.ts";
import { findMarkers, parseLedger, type LedgerEntry, type LedgerMarker } from "./ledger.ts";

export const AREA_KINDS = [
  "worker",
  "root",
  "door",
  "list",
  "extension",
  "core",
  "wire",
  "client",
  "pi",
  "lib",
  "package",
] as const;
export type AreaKind = (typeof AREA_KINDS)[number];

export interface Area {
  readonly id: string;
  readonly label: string;
  readonly kind: AreaKind;
}

/** Packages drawn on the map: Pi Durable and its siblings, the one dependency expected to break. */
const PI_PACKAGE: Area = { id: "pkg:pi", label: "@earendil-works/*", kind: "package" };

/** The area a source file belongs to, read from its path. Undefined for files outside `src/`. */
export function areaOf(path: string): Area | undefined {
  if (!path.startsWith("src/")) return undefined;
  const rest = path.slice("src/".length);
  const parts = rest.split("/");
  const [top, second] = parts;
  switch (top) {
    case "worker":
      return { id: "worker", label: "Worker", kind: "worker" };
    case "agent":
      if (second === "pi") return { id: "pi", label: "Pi seam (agent/pi)", kind: "pi" };
      if (rest === "agent/agent-do.ts" || rest === "agent/composition.ts")
        return { id: "root", label: "Composition root", kind: "root" };
      return { id: "core", label: "Core (agent)", kind: "core" };
    case "doors":
      if (parts.length === 2) return { id: "doors-list", label: "Door list", kind: "list" };
      return { id: `door:${second}`, label: `${second} door`, kind: "door" };
    case "extensions": {
      if (parts.length === 2) return { id: "ext-lists", label: "Extension lists", kind: "list" };
      const name = parts[2] ?? "";
      const optional = second === "optional";
      return {
        id: `ext:${name}`,
        label: optional ? `${name} (optional)` : name,
        kind: "extension",
      };
    }
    case "lib":
      return { id: "lib", label: "lib", kind: "lib" };
    case "client":
      return second === "session"
        ? { id: "client-session", label: "Client session core", kind: "client" }
        : { id: "client", label: "Web client", kind: "client" };
    case "protocol.ts":
      return { id: "protocol", label: "Wire contract (protocol.ts)", kind: "wire" };
    default:
      return parts.length === 1
        ? { id: "src-root", label: "src/ root files", kind: "lib" }
        : { id: `src:${top}`, label: `src/${top}`, kind: "lib" };
  }
}

/** The repo path an import resolves to, or the package name for a bare specifier. */
export function resolveImport(
  from: string,
  specifier: string,
  exists: (path: string) => boolean,
):
  | { readonly kind: "file"; readonly path: string }
  | { readonly kind: "package"; readonly name: string } {
  if (!specifier.startsWith(".")) {
    const parts = specifier.split("/");
    const name = specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;
    return { kind: "package", name };
  }
  const target = normalize(join(dirname(from), specifier))
    .split("\\")
    .join("/");
  for (const candidate of [
    target,
    `${target}.ts`,
    `${target}.tsx`,
    `${target}/index.ts`,
    target.replace(/\.js$/, ".ts"),
  ]) {
    if (exists(candidate)) return { kind: "file", path: candidate };
  }
  return { kind: "file", path: target };
}

/** The leading doc comment of a file (`/** … *\/` before any code), as plain paragraphs. */
export function docComment(text: string): string {
  const match = /^\s*(?:\/\/[^\n]*\n\s*)*\/\*\*([\s\S]*?)\*\//.exec(text);
  if (match === null) return "";
  return match[1]!
    .split("\n")
    .map((line) => line.replace(/^\s*\* ?/, "").trimEnd())
    .join("\n")
    .trim();
}

/** The first paragraph of a doc comment, on one line. */
export const firstParagraph = (doc: string): string =>
  (doc.split(/\n\s*\n/)[0] ?? "").replace(/\s*\n\s*/g, " ").trim();

const lineOf = (text: string, index: number): number => text.slice(0, index).split("\n").length;

/** The string-literal members of a union's `type` field: `export type Name = | { type: "a" } | …`. */
export function unionTypes(text: string, typeName: string): string[] {
  const start = text.indexOf(`export type ${typeName} =`);
  if (start < 0) return [];
  const end = text.indexOf("\nexport ", start + 1);
  const body = text.slice(start, end < 0 ? undefined : end);
  const found = new Set<string>();
  for (const match of body.matchAll(/\btype:\s*"([^"]+)"/g)) found.add(match[1]!);
  return [...found];
}

export interface Place {
  readonly file: string;
  readonly line: number;
}

/** Where `case "value"` appears, in files that pass `filter`. */
function casesOf(
  files: readonly SourceFile[],
  value: string,
  filter: (path: string) => boolean,
): Place[] {
  const places: Place[] = [];
  const needle = `case "${value}"`;
  for (const file of files) {
    if (!filter(file.path)) continue;
    let index = file.text.indexOf(needle);
    while (index >= 0) {
      places.push({ file: file.path, line: lineOf(file.text, index) });
      index = file.text.indexOf(needle, index + needle.length);
    }
  }
  return places;
}

export interface FileInfo {
  readonly path: string;
  readonly area: Area;
  readonly lines: number;
  readonly doc: string;
  readonly imports: readonly string[];
  readonly importedBy: readonly string[];
  readonly packages: readonly string[];
  readonly markers: readonly LedgerMarker[];
  readonly tools: readonly string[];
}

export interface AreaEdge {
  readonly from: string;
  readonly to: string;
  readonly count: number;
  /** An import the tier rules forbid, with the reason. */
  readonly problem?: string;
}

export interface Tool {
  readonly name: string;
  readonly profiles: readonly string[];
  readonly definedIn: readonly Place[];
}

export interface Profile {
  readonly name: string;
  readonly label?: string;
  readonly description: string;
  readonly tools: readonly string[];
  readonly botTools: readonly string[];
}

export interface Listed {
  readonly name: string;
  readonly folder: string;
  readonly area: string;
  readonly doc: string;
  readonly tools: readonly string[];
}

export interface WorkerFile {
  readonly path: string;
  readonly doc: string;
  readonly paths: readonly string[];
  readonly calls: readonly string[];
}

export interface AgentMethod {
  readonly name: string;
  readonly line: number;
  readonly calledFrom: readonly string[];
}

export interface WireMessage {
  readonly type: string;
  readonly handledIn: readonly Place[];
}

export interface Check {
  readonly name: string;
  readonly problems: readonly BoundaryProblem[];
}

export interface ArchModel {
  readonly version: string;
  readonly piVersion: string;
  readonly areas: readonly Area[];
  readonly edges: readonly AreaEdge[];
  readonly files: readonly FileInfo[];
  readonly doors: readonly Listed[];
  readonly extensions: readonly (Listed & { readonly tier: "built-in" | "optional" })[];
  readonly profiles: readonly Profile[];
  readonly tools: readonly Tool[];
  readonly workerFiles: readonly WorkerFile[];
  readonly agentMethods: readonly AgentMethod[];
  readonly commands: readonly WireMessage[];
  readonly events: readonly WireMessage[];
  readonly ledger: readonly (LedgerEntry & { readonly places: readonly LedgerMarker[] })[];
  readonly checks: readonly Check[];
}

export interface ArchInput {
  /** Every file under `src/`, `scripts/` and `test/`, paths from the repo root with `/`. */
  readonly files: readonly SourceFile[];
  readonly ledgerMarkdown: string;
  readonly profiles: Readonly<
    Record<
      string,
      {
        readonly label?: string;
        readonly description: string;
        readonly tools: readonly string[];
        readonly botTools?: readonly string[];
      }
    >
  >;
  readonly version: string;
  readonly piVersion: string;
}

/** Why an edge between two areas breaks the tier rules (`.oxlintrc.json`, `scripts/check-boundaries.ts`), if it does. */
export function edgeProblem(from: Area, to: Area): string | undefined {
  if (to.kind === "package" && from.kind !== "pi")
    return "only src/agent/pi/ imports @earendil-works/*";
  switch (from.kind) {
    case "core":
      if (["door", "extension", "list", "client", "worker", "root"].includes(to.kind))
        return "core imports no door, extension, client or Worker";
      return undefined;
    case "door":
      if (
        ["extension", "root", "client", "worker", "list"].includes(to.kind) ||
        (to.kind === "door" && to.id !== from.id)
      )
        return "a door imports only core";
      return undefined;
    case "extension":
      if (
        ["door", "root", "client", "worker", "list"].includes(to.kind) ||
        (to.kind === "extension" && to.id !== from.id)
      )
        return "an extension imports only core";
      return undefined;
    case "client":
      if (["core", "pi", "root", "door", "extension", "worker", "list"].includes(to.kind))
        return "the web client imports only the wire contract and lib";
      if (from.id === "client-session" && to.id === "client")
        return "the session core never imports the rest of the client";
      return undefined;
    case "worker":
    case "root":
    case "list":
    case "wire":
    case "pi":
    case "lib":
    case "package":
      return undefined;
    default: {
      const _: never = from.kind;
      return _;
    }
  }
}

const TOOL_NAME = /(?:\bname:\s*|_TOOL_NAME\s*=\s*)"([a-z][a-z0-9_]*)"/g;

const byPath = <T extends { readonly path: string }>(a: T, b: T): number =>
  a.path < b.path ? -1 : a.path > b.path ? 1 : 0;

/** Imports named in a list file (`builtins.ts`, `optional.ts`, `doors/index.ts`), in the order the list holds them. */
function listedFolders(
  file: SourceFile | undefined,
  exportName: string,
): { name: string; folder: string }[] {
  if (file === undefined) return [];
  const folderOf = new Map<string, string>();
  for (const match of file.text.matchAll(
    /import\s*\{\s*(\w+)\s*\}\s*from\s*"\.\/([^"]+)\/index\.ts"/g,
  ))
    folderOf.set(match[1]!, match[2]!);
  const list = new RegExp(`${exportName}[^=]*=\\s*\\[([^\\]]*)\\]`).exec(file.text)?.[1] ?? "";
  return list
    .split(",")
    .map((item) => item.trim())
    .filter((item) => folderOf.has(item))
    .map((item) => ({ name: item, folder: `${dirname(file.path)}/${folderOf.get(item)!}` }));
}

export function buildModel(input: ArchInput): ArchModel {
  const all = [...input.files].sort(byPath);
  const byFilePath = new Map(all.map((file) => [file.path, file]));
  const exists = (path: string): boolean => byFilePath.has(path);
  const src = all.filter((file) => file.path.startsWith("src/") && /\.(ts|tsx)$/.test(file.path));

  const markers = all
    .filter(
      (file) =>
        !file.path.startsWith("scripts/ledger") &&
        !file.path.startsWith("scripts/arch") &&
        file.path !== "test/ledger.test.ts" &&
        file.path !== "test/arch-map.test.ts",
    )
    .flatMap((file) => findMarkers(file.path, file.text));

  const profileTools = new Map<string, string[]>();
  for (const [name, profile] of Object.entries(input.profiles)) {
    for (const tool of [...profile.tools, ...(profile.botTools ?? [])]) {
      const list = profileTools.get(tool) ?? [];
      if (!list.includes(name)) list.push(name);
      profileTools.set(tool, list);
    }
  }

  const toolsByFile = new Map<string, string[]>();
  const toolPlaces = new Map<string, Place[]>();
  for (const file of src) {
    if (file.path === "src/extensions/profiles.ts" || file.path.startsWith("src/client/")) continue;
    for (const match of file.text.matchAll(TOOL_NAME)) {
      const name = match[1]!;
      if (!profileTools.has(name)) continue;
      const places = toolPlaces.get(name) ?? [];
      places.push({ file: file.path, line: lineOf(file.text, match.index) });
      toolPlaces.set(name, places);
      const list = toolsByFile.get(file.path) ?? [];
      if (!list.includes(name)) list.push(name);
      toolsByFile.set(file.path, list);
    }
  }

  const resolved = new Map<string, { files: string[]; packages: string[] }>();
  for (const file of src) {
    const files = new Set<string>();
    const packages = new Set<string>();
    for (const specifier of importSpecifiers(file.text)) {
      const target = resolveImport(file.path, specifier, exists);
      if (target.kind === "file") files.add(target.path);
      else packages.add(target.name);
    }
    resolved.set(file.path, { files: [...files].sort(), packages: [...packages].sort() });
  }

  const importedBy = new Map<string, string[]>();
  for (const [from, { files }] of resolved) {
    for (const to of files) importedBy.set(to, [...(importedBy.get(to) ?? []), from]);
  }

  const areas = new Map<string, Area>();
  const edgeCounts = new Map<string, number>();
  const files: FileInfo[] = src.map((file) => {
    const area = areaOf(file.path)!;
    areas.set(area.id, area);
    const { files: imports, packages } = resolved.get(file.path)!;
    for (const to of imports) {
      const target = areaOf(to);
      if (target === undefined || target.id === area.id) continue;
      areas.set(target.id, target);
      const key = `${area.id}\u0000${target.id}`;
      edgeCounts.set(key, (edgeCounts.get(key) ?? 0) + 1);
    }
    if (packages.some((name) => name.startsWith("@earendil-works/"))) {
      areas.set(PI_PACKAGE.id, PI_PACKAGE);
      const key = `${area.id}\u0000${PI_PACKAGE.id}`;
      edgeCounts.set(key, (edgeCounts.get(key) ?? 0) + 1);
    }
    return {
      path: file.path,
      area,
      lines: file.text.split("\n").length,
      doc: docComment(file.text),
      imports,
      importedBy: [...(importedBy.get(file.path) ?? [])].sort(),
      packages,
      markers: markers.filter((marker) => marker.file === file.path),
      tools: toolsByFile.get(file.path) ?? [],
    };
  });

  const edges: AreaEdge[] = [...edgeCounts]
    .map(([key, count]) => {
      const [from, to] = key.split("\u0000") as [string, string];
      const problem = edgeProblem(areas.get(from)!, areas.get(to)!);
      return problem === undefined ? { from, to, count } : { from, to, count, problem };
    })
    .sort((a, b) => (a.from + a.to < b.from + b.to ? -1 : 1));

  const toolsIn = (folder: string): string[] =>
    [...toolsByFile]
      .filter(([path]) => path.startsWith(`${folder}/`))
      .flatMap(([, names]) => names)
      .filter((name, index, list) => list.indexOf(name) === index)
      .sort();
  const listed = (folder: string, name: string): Listed => {
    const index = byFilePath.get(`${folder}/index.ts`);
    return {
      name,
      folder,
      area: areaOf(`${folder}/index.ts`)!.id,
      doc: index === undefined ? "" : docComment(index.text),
      tools: toolsIn(folder),
    };
  };
  const doors = listedFolders(byFilePath.get("src/doors/index.ts"), "DOORS").map(({ folder }) =>
    listed(folder, folder.split("/").pop()!),
  );
  const extensions = [
    ...listedFolders(byFilePath.get("src/extensions/builtins.ts"), "BUILT_IN_EXTENSIONS").map(
      ({ folder }) => ({
        ...listed(folder, folder.split("/").pop()!),
        tier: "built-in" as const,
      }),
    ),
    ...listedFolders(byFilePath.get("src/extensions/optional.ts"), "OPTIONAL_EXTENSIONS").map(
      ({ folder }) => ({
        ...listed(folder, folder.split("/").pop()!),
        tier: "optional" as const,
      }),
    ),
  ];

  const profiles: Profile[] = Object.entries(input.profiles).map(([name, profile]) => ({
    name,
    ...(profile.label === undefined ? {} : { label: profile.label }),
    description: profile.description,
    tools: profile.tools,
    botTools: profile.botTools ?? [],
  }));
  const tools: Tool[] = [...profileTools]
    .map(([name, names]) => ({ name, profiles: names, definedIn: toolPlaces.get(name) ?? [] }))
    .sort((a, b) => (a.name < b.name ? -1 : 1));

  const agentDo = byFilePath.get("src/agent/agent-do.ts");
  const methodNames: { name: string; line: number }[] = [];
  if (agentDo !== undefined) {
    for (const match of agentDo.text.matchAll(
      /^ {2}(?:override )?(?:async )?([a-zA-Z]\w*)\s*\(/gm,
    )) {
      const name = match[1]!;
      if (["constructor", "if", "for", "while", "switch", "return"].includes(name)) continue;
      if (!methodNames.some((method) => method.name === name))
        methodNames.push({ name, line: lineOf(agentDo.text, match.index) });
    }
  }
  const workerSrc = src.filter((file) => file.path.startsWith("src/worker/"));
  const agentMethods: AgentMethod[] = methodNames.map(({ name, line }) => ({
    name,
    line,
    calledFrom: workerSrc
      .filter((file) => new RegExp(`\\.${name}\\(`).test(file.text))
      .map((file) => file.path),
  }));
  const workerFiles: WorkerFile[] = workerSrc.map((file) => {
    const paths = new Set<string>();
    for (const match of file.text.matchAll(/["'`](\/api(?:\/[^"'`\s]*)?)["'`]/g))
      paths.add(match[1]!);
    for (const match of file.text.matchAll(/case\s+"((?:GET|POST|PUT|PATCH|DELETE) \/api[^"]*)"/g))
      paths.add(match[1]!);
    return {
      path: file.path,
      doc: docComment(file.text),
      paths: [...paths].sort(),
      calls: agentMethods
        .filter((method) => method.calledFrom.includes(file.path))
        .map((method) => method.name),
    };
  });

  const protocol = byFilePath.get("src/protocol.ts")?.text ?? "";
  const notClient = (path: string): boolean =>
    path.startsWith("src/") && !path.startsWith("src/client/") && path !== "src/protocol.ts";
  const inClient = (path: string): boolean => path.startsWith("src/client/");
  const commands = unionTypes(protocol, "ClientCommand").map((type) => ({
    type,
    handledIn: casesOf(src, type, notClient),
  }));
  const events = unionTypes(protocol, "ServerEvent").map((type) => ({
    type,
    handledIn: casesOf(src, type, inClient),
  }));

  const ledger = parseLedger(input.ledgerMarkdown).map((entry) => ({
    ...entry,
    places: markers.filter((marker) => marker.id === entry.id),
  }));

  const checks: Check[] = [
    {
      name: "No extension imports another (scripts/check-boundaries.ts)",
      problems: boundaryProblems(src),
    },
    { name: "The session core imports no host", problems: sessionCoreProblems(src) },
    {
      name: 'No Worker code asks fetch for redirect "error"',
      problems: redirectErrorProblems(src),
    },
    {
      name: "Area imports follow the tier rules (.oxlintrc.json)",
      problems: files.flatMap((file) => [
        ...file.imports.flatMap((to) => {
          const target = areaOf(to);
          const reason = target === undefined ? undefined : edgeProblem(file.area, target);
          return reason === undefined ? [] : [{ file: file.path, specifier: to, reason }];
        }),
        ...file.packages
          .filter((name) => name.startsWith("@earendil-works/"))
          .flatMap((name) => {
            const reason = edgeProblem(file.area, PI_PACKAGE);
            return reason === undefined ? [] : [{ file: file.path, specifier: name, reason }];
          }),
      ]),
    },
  ];

  return {
    version: input.version,
    piVersion: input.piVersion,
    areas: [...areas.values()].sort(
      (a, b) =>
        AREA_KINDS.indexOf(a.kind) - AREA_KINDS.indexOf(b.kind) ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    ),
    edges,
    files,
    doors,
    extensions,
    profiles,
    tools,
    workerFiles,
    agentMethods,
    commands,
    events,
    ledger,
    checks,
  };
}

// ── Layout ───────────────────────────────────────────────────────────────────────────────────────────────────────

export interface Placed {
  readonly area: Area;
  readonly rank: number;
  readonly x: number;
  readonly y: number;
}

/**
 * Areas in layers: each sits one row below the lowest area that imports it, so arrows mostly run downwards. A cycle
 * (two areas importing each other) is broken against the tier order (`AREA_KINDS`): the edge that runs from a lower
 * tier back up to a higher one is the one drawn going up, so core stays above the Pi seam it is imported by.
 */
export function layout(model: Pick<ArchModel, "areas" | "edges">): {
  placed: Placed[];
  width: number;
  height: number;
} {
  const ids = model.areas.map((area) => area.id);
  const tier = new Map(model.areas.map((area) => [area.id, AREA_KINDS.indexOf(area.kind)]));
  const out = new Map(ids.map((id) => [id, [] as string[]]));
  const reaches = (from: string, to: string): boolean => {
    const seen = new Set<string>();
    const stack = [from];
    while (stack.length > 0) {
      const id = stack.pop()!;
      if (id === to) return true;
      if (seen.has(id)) continue;
      seen.add(id);
      stack.push(...(out.get(id) ?? []));
    }
    return false;
  };
  // Edges that run down the tiers go in first, so a cycle is broken at the edge that runs up.
  const ordered = [...model.edges].sort(
    (a, b) => tier.get(b.to)! - tier.get(b.from)! - (tier.get(a.to)! - tier.get(a.from)!),
  );
  const forward: [string, string][] = [];
  for (const edge of ordered) {
    if (reaches(edge.to, edge.from)) continue;
    out.get(edge.from)!.push(edge.to);
    forward.push([edge.from, edge.to]);
  }
  const rank = new Map(ids.map((id) => [id, 0]));
  for (let round = 0; round < ids.length; round++) {
    let changed = false;
    for (const [from, to] of forward) {
      if (rank.get(to)! < rank.get(from)! + 1) {
        rank.set(to, rank.get(from)! + 1);
        changed = true;
      }
    }
    if (!changed) break;
  }
  const rows = new Map<number, Area[]>();
  for (const area of model.areas)
    rows.set(rank.get(area.id)!, [...(rows.get(rank.get(area.id)!) ?? []), area]);
  const widest = Math.min(ROW_MAX, Math.max(1, ...[...rows.values()].map((row) => row.length)));
  const width = Math.max(720, widest * NODE_GAP_X);
  const placed: Placed[] = [];
  // A rank wider than ROW_MAX wraps onto more lines, each offset by half a step so arrows pass between the boxes.
  let y = 40;
  for (const [r, row] of [...rows].sort((a, b) => a[0] - b[0])) {
    for (let start = 0; start < row.length; start += ROW_MAX) {
      const line = row.slice(start, start + ROW_MAX);
      const step = width / Math.max(line.length, start === 0 ? 1 : line.length + 0.5);
      const shift = start === 0 ? 0 : step / 2;
      line.forEach((area, index) => {
        placed.push({ area, rank: r, x: shift + step * (index + 0.5), y });
      });
      y += start + ROW_MAX < row.length ? NODE_GAP_Y * 0.7 : NODE_GAP_Y;
    }
  }
  const height = y - NODE_GAP_Y + 60;
  return { placed, width, height };
}

const ROW_MAX = 6;
const NODE_GAP_X = 170;
const NODE_GAP_Y = 110;
const NODE_W = 150;
const NODE_H = 44;

// ── Rendering ────────────────────────────────────────────────────────────────────────────────────────────────────

export const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

function httpsUrl(value: string): URL | undefined {
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url : undefined;
  } catch {
    return undefined;
  }
}

function htmlLink(url: string, labelHtml: string): string {
  return url === "" ? labelHtml : `<a href="${escapeHtml(url)}">${labelHtml}</a>`;
}

function pathSegment(segment: string): string {
  return encodeURIComponent(segment).replace(/'/g, "%27");
}

export interface RenderOptions {
  /** `https://github.com/<owner>/<repo>`, or undefined for no outside links. */
  readonly repoUrl?: string;
  /** The branch links point at. */
  readonly branch: string;
  /** `docs/architecture.md`. */
  readonly architectureMarkdown: string;
}

/** Inline Markdown: code, bold, links. A code span naming a known file links to that file on the map. */
function inline(text: string, known: ReadonlySet<string>, link: (path: string) => string): string {
  const parts = text.split(/(`[^`]+`)/);
  return parts
    .map((part) => {
      if (part.startsWith("`") && part.endsWith("`") && part.length > 1) {
        const code = part.slice(1, -1);
        const path = code.replace(/:\d+$/, "");
        return known.has(path)
          ? `<a class="file" data-file="${escapeHtml(path)}" href="#files"><code>${escapeHtml(code)}</code></a>`
          : `<code>${escapeHtml(code)}</code>`;
      }
      const bold = (value: string): string =>
        escapeHtml(value).replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
      let html = "";
      let end = 0;
      for (const match of part.matchAll(/\[([^\]]+)\]\(([^)\s]+)\)/g)) {
        const href = match[2]!;
        html += bold(part.slice(end, match.index));
        html += htmlLink(httpsUrl(href)?.href ?? link(href), bold(match[1]!));
        end = match.index + match[0].length;
      }
      return html + bold(part.slice(end));
    })
    .join("");
}

/** Block Markdown, enough for the docs this repo writes: headings, paragraphs, lists, tables, fenced code. */
export function markdown(
  source: string,
  known: ReadonlySet<string>,
  link: (path: string) => string,
): string {
  const out: string[] = [];
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  let index = 0;
  const isBlockStart = (line: string): boolean =>
    /^(#{1,6} |```|\s*[-*] |\s*\d+\. |\|)/.test(line) || line.trim() === "";
  while (index < lines.length) {
    const line = lines[index]!;
    if (line.trim() === "") {
      index++;
      continue;
    }
    const heading = /^(#{1,6}) (.*)$/.exec(line);
    if (heading !== null) {
      const level = Math.min(6, heading[1]!.length + 1);
      out.push(`<h${level}>${inline(heading[2]!, known, link)}</h${level}>`);
      index++;
      continue;
    }
    if (line.startsWith("```")) {
      const code: string[] = [];
      index++;
      while (index < lines.length && !lines[index]!.startsWith("```")) code.push(lines[index++]!);
      index++;
      out.push(`<pre><code>${escapeHtml(code.join("\n"))}</code></pre>`);
      continue;
    }
    if (line.startsWith("|")) {
      const rows: string[][] = [];
      while (index < lines.length && lines[index]!.startsWith("|")) {
        const cells = lines[index]!.trim()
          .replace(/^\||\|$/g, "")
          .split("|")
          .map((cell) => cell.trim());
        if (!cells.every((cell) => /^:?-+:?$/.test(cell))) rows.push(cells);
        index++;
      }
      const [head, ...body] = rows;
      out.push(
        `<div class="scroll"><table class="stack"><thead><tr>${(head ?? []).map((cell) => `<th>${inline(cell, known, link)}</th>`).join("")}</tr></thead><tbody>${body
          .map(
            (row) =>
              `<tr>${row.map((cell) => `<td>${inline(cell, known, link)}</td>`).join("")}</tr>`,
          )
          .join("")}</tbody></table></div>`,
      );
      continue;
    }
    const listItem = /^\s*([-*]|\d+\.) (.*)$/.exec(line);
    if (listItem !== null) {
      const ordered = /\d/.test(listItem[1]!);
      const items: string[] = [];
      while (index < lines.length) {
        const item = /^\s*([-*]|\d+\.) (.*)$/.exec(lines[index]!);
        if (item !== null) {
          items.push(item[2]!);
        } else if (/^\s+\S/.test(lines[index]!) && items.length > 0) {
          items[items.length - 1] += ` ${lines[index]!.trim()}`;
        } else break;
        index++;
      }
      const tag = ordered ? "ol" : "ul";
      out.push(
        `<${tag}>${items.map((item) => `<li>${inline(item, known, link)}</li>`).join("")}</${tag}>`,
      );
      continue;
    }
    const paragraph: string[] = [];
    while (index < lines.length && !(paragraph.length > 0 && isBlockStart(lines[index]!))) {
      paragraph.push(lines[index++]!.trim());
    }
    const text = paragraph.join(" ");
    out.push(
      text.startsWith("> ")
        ? `<blockquote>${inline(text.slice(2), known, link)}</blockquote>`
        : `<p>${inline(text, known, link)}</p>`,
    );
  }
  return out.join("\n");
}

const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? "" : "s"}`;

function mapSvg(model: ArchModel): string {
  const { placed, width, height } = layout(model);
  const at = new Map(placed.map((place) => [place.area.id, place]));
  const fileCount = new Map<string, number>();
  for (const file of model.files)
    fileCount.set(file.area.id, (fileCount.get(file.area.id) ?? 0) + 1);
  const edges = model.edges
    .map((edge) => {
      const a = at.get(edge.from)!;
      const b = at.get(edge.to)!;
      const down = b.y > a.y;
      const x1 = a.x;
      const y1 = down ? a.y + NODE_H / 2 : a.y - NODE_H / 2;
      const x2 = b.x;
      const y2 = down ? b.y - NODE_H / 2 - 4 : b.y + NODE_H / 2 + 4;
      const bend = down ? Math.max(30, (y2 - y1) / 2) : -40;
      const stroke = Math.min(5, 1 + Math.log2(edge.count));
      const cls = edge.problem !== undefined ? "edge bad" : down ? "edge" : "edge up";
      const title = `${a.area.label} → ${b.area.label}: ${plural(edge.count, "import")}${edge.problem === undefined ? "" : ` (breaks a rule: ${edge.problem})`}`;
      return `<path class="${cls}" data-from="${escapeHtml(edge.from)}" data-to="${escapeHtml(edge.to)}" d="M${x1.toFixed(1)} ${y1.toFixed(1)} C${x1.toFixed(1)} ${(y1 + bend).toFixed(1)} ${x2.toFixed(1)} ${(y2 - bend).toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}" stroke-width="${stroke.toFixed(2)}" marker-end="url(#arrow)"><title>${escapeHtml(title)}</title></path>`;
    })
    .join("");
  const nodes = placed
    .map(({ area, x, y }) => {
      const count = fileCount.get(area.id) ?? 0;
      const sub = area.kind === "package" ? "npm" : plural(count, "file");
      return `<g class="node k-${area.kind}" data-area="${escapeHtml(area.id)}" tabindex="0" role="button" aria-label="${escapeHtml(`${area.label}, ${sub}`)}"><rect x="${(x - NODE_W / 2).toFixed(1)}" y="${(y - NODE_H / 2).toFixed(1)}" width="${NODE_W}" height="${NODE_H}" rx="6"/><text x="${x.toFixed(1)}" y="${(y - 3).toFixed(1)}" class="nl">${escapeHtml(area.label.length > 24 ? `${area.label.slice(0, 23)}…` : area.label)}</text><text x="${x.toFixed(1)}" y="${(y + 13).toFixed(1)}" class="ns">${escapeHtml(sub)}</text></g>`;
    })
    .join("");
  return `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="Module map: areas of the source and the imports between them"><defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="context-stroke"/></marker></defs>${edges}${nodes}</svg>`;
}

/** The whole page. */
export function renderPage(model: ArchModel, options: RenderOptions): string {
  const known = new Set(model.files.map((file) => file.path));
  const repo = options.repoUrl === undefined ? undefined : httpsUrl(options.repoUrl);
  // A branch like `topic/links` keeps its slashes: GitHub resolves `blob/topic/links/<path>`, not `%2F`.
  const branch = options.branch.split("/");
  const unsafe = (segment: string) => segment === "" || segment === "." || segment === "..";
  const blob = (path: string, line?: number): string => {
    const segments = path.split("/");
    if (repo === undefined || branch.some(unsafe) || segments.some(unsafe)) return "";
    const base = repo.origin + repo.pathname.replace(/\/+$/, "");
    return `${base}/blob/${branch.map(pathSegment).join("/")}/${segments.map(pathSegment).join("/")}${line === undefined ? "" : `#L${line}`}`;
  };
  const docLink = (href: string): string => {
    if (!href.endsWith(".md") || /^[a-z][a-z\d+.-]*:/i.test(href) || href.includes("\\")) return "";
    // A link from docs/ can go up once to the checkout root. blob() rejects any further dot segments.
    const relative = href.startsWith("./") ? href.slice(2) : href;
    return blob(relative.startsWith("../") ? relative.slice(3) : `docs/${relative}`);
  };
  const fileRef = (path: string, line?: number): string => {
    const code = `<code>${escapeHtml(path)}${line === undefined ? "" : `:${line}`}</code>`;
    return known.has(path)
      ? `<a class="file" data-file="${escapeHtml(path)}" href="#files">${code}</a>`
      : htmlLink(blob(path, line), code);
  };
  const placeList = (places: readonly Place[]): string =>
    places.length === 0
      ? '<span class="warn">none found</span>'
      : places.map((place) => fileRef(place.file, place.line)).join(" ");
  const chips = (names: readonly string[]): string =>
    names.length === 0
      ? '<span class="muted">none</span>'
      : names.map((name) => `<span class="chip">${escapeHtml(name)}</span>`).join(" ");

  const problems = model.checks.flatMap((check) => check.problems);
  const badEdges = model.edges.filter((edge) => edge.problem !== undefined);
  const openLedger = model.ledger.filter((entry) => entry.open);
  const missingTools = model.tools.filter((tool) => tool.definedIn.length === 0);
  const totalLines = model.files.reduce((sum, file) => sum + file.lines, 0);

  const figures = [
    [String(model.files.length), "source files"],
    [totalLines.toLocaleString("en-US"), "lines"],
    [String(model.doors.length), "doors"],
    [String(model.extensions.length), "extensions"],
    [String(model.tools.length), "tools in profiles"],
    [String(openLedger.length), "open ledger entries"],
  ]
    .map(([value, label]) => `<div class="fig-n"><b>${value}</b><span>${label}</span></div>`)
    .join("");

  const health =
    problems.length === 0 && missingTools.length === 0
      ? `<p class="ok">Boundaries hold: ${model.checks.length} checks pass, every profile tool is registered.</p>`
      : `<div class="bad-box"><p><strong>Needs a look.</strong></p><ul>${problems
          .map(
            (problem) =>
              `<li>${fileRef(problem.file)} imports <code>${escapeHtml(problem.specifier)}</code>: ${escapeHtml(problem.reason)}</li>`,
          )
          .join(
            "",
          )}${missingTools.map((tool) => `<li>Tool <code>${escapeHtml(tool.name)}</code> is in a profile but no file registers it</li>`).join("")}</ul></div>`;

  const legend = AREA_KINDS.filter((kind) => model.areas.some((area) => area.kind === kind))
    .map((kind) => `<span class="lg k-${kind}"><i></i>${LEGEND[kind]}</span>`)
    .join("");

  const areaRows = model.areas
    .map((area) => {
      const out = model.edges.filter((edge) => edge.from === area.id);
      const into = model.edges.filter((edge) => edge.to === area.id);
      const name = (id: string): string => model.areas.find((a) => a.id === id)?.label ?? id;
      return `<tr><td><button class="area-link k-${area.kind}" data-area="${escapeHtml(area.id)}">${escapeHtml(area.label)}</button></td><td>${out.map((edge) => `${escapeHtml(name(edge.to))} <span class="muted">${edge.count}</span>`).join(", ") || '<span class="muted">nothing</span>'}</td><td>${into.map((edge) => `${escapeHtml(name(edge.from))} <span class="muted">${edge.count}</span>`).join(", ") || '<span class="muted">nothing</span>'}</td></tr>`;
    })
    .join("");

  const listedCard = (item: Listed & { readonly tier?: string }): string =>
    `<article class="card"><h4>${escapeHtml(item.name)}${item.tier === undefined ? "" : ` <span class="chip">${escapeHtml(item.tier)}</span>`}</h4><p>${escapeHtml(firstParagraph(item.doc)) || '<span class="muted">No doc comment on index.ts.</span>'}</p><p class="meta">${fileRef(`${item.folder}/index.ts`)} · ${plural(model.files.filter((file) => file.area.id === item.area).length, "file")}</p>${item.tools.length === 0 ? "" : `<p class="meta">Tools: ${chips(item.tools)}</p>`}</article>`;

  const profileNames = model.profiles.map((profile) => profile.name);
  const toolTable = `<div class="scroll"><table class="stack"><thead><tr><th>Tool</th>${profileNames.map((name) => `<th class="c">${escapeHtml(name)}</th>`).join("")}<th>Registered in</th></tr></thead><tbody>${model.tools
    .map((tool) => {
      const cells = model.profiles
        .map((profile) => {
          const own = profile.tools.includes(tool.name);
          const bot = profile.botTools.includes(tool.name);
          return `<td class="c">${own ? "●" : bot ? '<span title="bot conversations only">◐</span>' : '<span class="muted">·</span>'}</td>`;
        })
        .join("");
      return `<tr><td><code>${escapeHtml(tool.name)}</code></td>${cells}<td>${placeList(tool.definedIn)}</td></tr>`;
    })
    .join(
      "",
    )}</tbody></table></div><p class="meta">● offered · ◐ offered to a purpose bot only · from <code>src/extensions/profiles.ts</code>. ${model.profiles
    .map((profile) => `<b>${escapeHtml(profile.name)}</b>: ${escapeHtml(profile.description)}`)
    .join(". ")}.</p>`;

  const workerTable = `<div class="scroll"><table class="stack"><thead><tr><th>File</th><th>Paths it names</th><th>Durable Object calls</th></tr></thead><tbody>${model.workerFiles
    .map(
      (file) =>
        `<tr><td>${fileRef(file.path)}<div class="muted small">${escapeHtml(firstParagraph(file.doc))}</div></td><td>${file.paths.map((path) => `<code>${escapeHtml(path)}</code>`).join(" ") || '<span class="muted">none</span>'}</td><td>${file.calls.map((call) => `<code>${escapeHtml(call)}</code>`).join(" ") || '<span class="muted">none</span>'}</td></tr>`,
    )
    .join("")}</tbody></table></div>`;

  const methodTable = `<div class="scroll"><table class="stack"><thead><tr><th>Method</th><th>Called from the Worker</th></tr></thead><tbody>${model.agentMethods
    .map(
      (method) =>
        `<tr><td>${fileRef("src/agent/agent-do.ts", method.line).replace(/<code>[^<]*<\/code>/, `<code>${escapeHtml(method.name)}</code>`)}</td><td>${method.calledFrom.map((path) => fileRef(path)).join(" ") || '<span class="muted">not from src/worker/ (Cloudflare calls it, or the agent itself)</span>'}</td></tr>`,
    )
    .join("")}</tbody></table></div>`;

  const wireTable = (messages: readonly WireMessage[], where: string): string =>
    `<div class="scroll"><table class="stack"><thead><tr><th>Type</th><th>${where}</th></tr></thead><tbody>${messages
      .map(
        (message) =>
          `<tr><td><code>${escapeHtml(message.type)}</code></td><td>${placeList(message.handledIn)}</td></tr>`,
      )
      .join("")}</tbody></table></div>`;

  const ledgerList = model.ledger
    .map((entry) => {
      const body = entry.text.split("\n").slice(1).join("\n");
      return `<details class="ledger ${entry.open ? "open" : "closed"}"${entry.open ? "" : ' data-closed=""'}><summary><b>${escapeHtml(entry.id)}</b> ${escapeHtml(entry.title)} <span class="chip">${escapeHtml(entry.kind)}</span>${entry.open ? "" : ' <span class="chip">closed</span>'} <span class="muted">${plural(entry.places.length, "place")}</span></summary><div class="ledger-body">${markdown(body, known, docLink)}<p class="meta">Code: ${entry.places.length === 0 ? '<span class="muted">none</span>' : entry.places.map((place) => fileRef(place.file, place.line)).join(" ")}</p>${entry.links.length === 0 ? "" : `<p class="meta">Upstream: ${entry.links.map((link) => htmlLink(httpsUrl(link)?.href ?? "", escapeHtml(link))).join(" ")}</p>`}</div></details>`;
    })
    .join("");

  const areaOptions = model.areas
    .filter((area) => area.kind !== "package")
    .map((area) => `<option value="${escapeHtml(area.id)}">${escapeHtml(area.label)}</option>`)
    .join("");
  const fileList = model.files
    .map((file) => {
      const ledgerIds = [...new Set(file.markers.map((marker) => marker.id))];
      const githubLink = blob(file.path);
      return `<details class="f" data-path="${escapeHtml(file.path)}" data-area="${escapeHtml(file.area.id)}" data-text="${escapeHtml(`${file.path} ${file.doc} ${file.tools.join(" ")} ${ledgerIds.join(" ")}`.toLowerCase())}"><summary><span class="dot k-${file.area.kind}"></span><code>${escapeHtml(file.path)}</code> <span class="muted">${file.lines}</span>${ledgerIds.map((id) => ` <span class="chip">${escapeHtml(id)}</span>`).join("")}</summary><div class="f-body">${
        file.doc === ""
          ? '<p class="muted">No leading doc comment.</p>'
          : `<p>${escapeHtml(file.doc)
              .replace(/\n\s*\n/g, "</p><p>")
              .replace(/\n/g, " ")}</p>`
      }<dl><dt>Area</dt><dd>${escapeHtml(file.area.label)}</dd><dt>Imports</dt><dd>${file.imports.map((path) => fileRef(path)).join(" ") || '<span class="muted">nothing in the repo</span>'}</dd><dt>Imported by</dt><dd>${file.importedBy.map((path) => fileRef(path)).join(" ") || '<span class="muted">nothing (an entry point, or unused)</span>'}</dd>${file.packages.length === 0 ? "" : `<dt>Packages</dt><dd>${chips(file.packages)}</dd>`}${file.tools.length === 0 ? "" : `<dt>Tools</dt><dd>${chips(file.tools)}</dd>`}${file.markers.length === 0 ? "" : `<dt>Ledger</dt><dd>${file.markers.map((marker) => `<button class="ledger-link" data-ledger="${escapeHtml(marker.id)}">${escapeHtml(marker.id)}</button> line ${marker.line}`).join(", ")}</dd>`}</dl>${githubLink === "" ? "" : `<p>${htmlLink(githubLink, "Open on GitHub")}</p>`}</div></details>`;
    })
    .join("");

  const prose = markdown(options.architectureMarkdown.replace(/^# .*\n/, ""), known, docLink);

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>MiPi Architecture Map</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Overpass:wght@400;600;800&family=Overpass+Mono:wght@400;600&display=swap">
<style>
/* VOICE work: a technical reference the owner debugs from
   IDEA a survey map of the codebase: the module map is the terrain, the other views are its legend and gazetteer
   PICTURE the layered module map, areas as land parcels, imports as routes, rule breaks in magenta
   COLOUR land ground, sea panel, contour brown for core, route magenta for doors and faults, ink
   TYPE Overpass 800 + Overpass, Overpass Mono for paths
   LAYOUT title and figures across the top, the map full width beneath; tabs for flows, inventory, wire, files, ledger */
:root{color-scheme:light dark;--bg:light-dark(#fbfbf2,#0d1c24);--ink:light-dark(#13242e,#e4eef0);--sea:light-dark(#bfe3ee,#123344);--panel:light-dark(#ffffff,#11262f);--rule:light-dark(#d9dccb,#24404c);--muted:light-dark(#5a6b73,#8fa6ae);--core:light-dark(#a8551b,#e08a4c);--door:light-dark(#d6127e,#ff5cad);--ext:light-dark(#1f6f8b,#5cc3e0);--pi:light-dark(#13242e,#e4eef0);--ok:light-dark(#1f6f8b,#5cc3e0)}
:root[data-theme=light]{color-scheme:light}
:root[data-theme=dark]{color-scheme:dark}
*{box-sizing:border-box;min-width:0}
html{scroll-padding-top:64px}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.55 Overpass,system-ui,sans-serif;overflow-x:clip}
code{font:14px/1.4 "Overpass Mono",ui-monospace,monospace;overflow-wrap:anywhere}
a{color:var(--ext)}
header{padding:28px max(5vw,16px) 8px;display:grid;grid-template-columns:minmax(0,1fr) auto;gap:16px 32px;align-items:end}
h1{font-size:clamp(32px,5vw,48px);line-height:1.05;letter-spacing:-.02em;margin:0;font-weight:800;text-wrap:balance}
header p{margin:6px 0 0;color:var(--muted)}
.figs{display:grid;grid-template-columns:repeat(3,minmax(0,auto));gap:4px 22px}
.fig-n b{display:block;font-size:24px;font-weight:800;line-height:1.1}
.fig-n span{font-size:13px;color:var(--muted)}
nav{position:sticky;top:0;z-index:2;background:var(--bg);border-bottom:1px solid var(--rule);display:flex;flex-wrap:wrap;gap:2px 4px;padding:6px max(5vw,16px)}
nav a{padding:10px 12px;border-radius:6px;text-decoration:none;color:var(--ink);font-weight:600;min-height:44px;display:inline-flex;align-items:center}
nav a[aria-current=page]{background:var(--sea)}
main{padding:20px max(5vw,16px) 64px;max-width:1240px;margin:0 auto}
section[data-view]{display:none}
section[data-view].on{display:block}
h2{font-size:28px;line-height:1.1;margin:8px 0 12px;letter-spacing:-.01em}
h3{font-size:20px;margin:28px 0 8px}
h4{margin:0 0 6px;font-size:17px}
.map-wrap{background:var(--sea);border-radius:10px;padding:12px;overflow-x:auto}
.map-wrap svg{display:block;width:100%;min-width:760px;height:auto}
.edge{fill:none;stroke:var(--muted);opacity:.55}
.edge.up{stroke-dasharray:5 4}
.edge.bad{stroke:var(--door);opacity:1}
.edge.hi{opacity:1;stroke:var(--ink)}
.edge.dim{opacity:.08}
.node{cursor:pointer}
.node rect{fill:var(--panel);stroke:var(--muted);stroke-width:1.5}
.node:hover rect,.node:focus rect{stroke-width:3}
.node:focus{outline:none}
.node.k-core rect{stroke:var(--core);stroke-width:2.5}
.node.k-root rect{stroke:var(--door);stroke-width:2.5}
.node.k-door rect{stroke:var(--door)}
.node.k-extension rect{stroke:var(--ext)}
.node.k-pi rect,.node.k-package rect{stroke:var(--pi);stroke-width:2.5}
.node.k-package rect{stroke-dasharray:4 3}
.nl{font:600 13px Overpass,sans-serif;fill:var(--ink);text-anchor:middle}
.ns{font:12px Overpass,sans-serif;fill:var(--muted);text-anchor:middle}
.legend{display:flex;flex-wrap:wrap;gap:6px 16px;margin:10px 0;font-size:14px}
.lg i{display:inline-block;width:14px;height:10px;border:2px solid var(--muted);border-radius:3px;margin-right:6px;vertical-align:-1px}
.k-core i,.dot.k-core{border-color:var(--core);background:var(--core)}
.k-root i,.k-door i,.dot.k-root,.dot.k-door{border-color:var(--door);background:var(--door)}
.k-extension i,.dot.k-extension{border-color:var(--ext);background:var(--ext)}
.k-pi i,.k-package i,.dot.k-pi{border-color:var(--pi);background:var(--pi)}
.dot{display:inline-block;width:9px;height:9px;border-radius:50%;background:var(--muted);margin-right:8px;border:1px solid var(--muted)}
.ok{color:var(--ok);font-weight:600}
.bad-box{border:2px solid var(--door);border-radius:8px;padding:4px 16px;margin:12px 0}
.warn{color:var(--door);font-weight:600}
.muted{color:var(--muted)}
.small{font-size:13px}
.meta{font-size:14px;color:var(--muted);margin:6px 0 0}
.chip{display:inline-block;font-size:13px;padding:0 7px;border-radius:10px;background:var(--sea);color:var(--ink);white-space:nowrap}
.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,300px),1fr));gap:12px}
.card{background:var(--panel);border:1px solid var(--rule);border-radius:8px;padding:14px 16px}
.card p{margin:0}
table{border-collapse:collapse;width:100%;font-size:15px}
th,td{text-align:left;vertical-align:top;padding:7px 10px;border-bottom:1px solid var(--rule)}
th{font-weight:600;font-size:14px}
.c{text-align:center}
.scroll{overflow-x:auto}
pre{overflow-x:auto;background:var(--panel);padding:12px;border-radius:6px}
.prose{max-width:860px}
.prose table{font-size:14px}
blockquote{margin:0;padding:4px 14px;border-left:3px solid var(--rule)}
button{font:inherit;color:inherit}
.area-link,.ledger-link{background:none;border:0;padding:4px 0;cursor:pointer;text-decoration:underline;text-underline-offset:3px;min-height:32px}
.tools{display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin:8px 0 14px}
.tools input,.tools select{font:16px Overpass,sans-serif;padding:9px 12px;border:1px solid var(--rule);border-radius:6px;background:var(--panel);color:var(--ink);min-height:44px}
.tools input{flex:1 1 260px}
details.f,details.ledger{border-bottom:1px solid var(--rule)}
details.f summary,details.ledger summary{cursor:pointer;padding:9px 4px;list-style-position:outside}
.f-body,.ledger-body{padding:0 4px 14px 22px}
dl{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:4px 14px;margin:8px 0}
dt{font-weight:600;font-size:14px}
dd{margin:0;display:flex;flex-wrap:wrap;gap:4px 10px}
a.file{text-decoration:none}
a.file code{text-decoration:underline;text-underline-offset:3px}
.two{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:24px}
@media(max-width:900px){.two{grid-template-columns:minmax(0,1fr)}header{grid-template-columns:minmax(0,1fr)}}
@media(max-width:600px){table{font-size:13px}.stack thead{display:none}.stack tr{display:grid;padding-block:8px;border-bottom:1px solid var(--rule)}.stack td{display:flow-root;border:0;padding:3px 0;padding-inline-start:7em;text-align:start}.stack td::before{content:attr(data-l);float:inline-start;width:6.5em;margin-inline-start:-7em;color:var(--muted);font-size:12px}.stack td:empty{display:none}dl{grid-template-columns:minmax(0,1fr)}}
@media(prefers-reduced-motion:no-preference){.edge{transition:opacity .15s}}
</style>
<script>new MutationObserver(()=>{for(const c of document.querySelectorAll('.stack td:not([data-l])')){let i=0,p=c;while(p=p.previousElementSibling)i+=p.colSpan;c.dataset.l=c.closest('table').rows[0].cells[i]?.textContent||''}}).observe(document,{childList:true,subtree:true})</script>
</head>
<body>
<header>
<div><h1>MiPi architecture map</h1><p>Generated from the source of MiPi ${escapeHtml(model.version)} on Pi Durable ${escapeHtml(model.piVersion)} by <code>pnpm arch:map</code>.</p></div>
<div class="figs">${figures}</div>
</header>
<nav aria-label="Views">
<a href="#map">Map</a><a href="#flows">Flows</a><a href="#inventory">Inventory</a><a href="#wire">Routes and protocol</a><a href="#files">Files</a><a href="#ledger">Ledger</a>
</nav>
<main>
<section data-view="map">
<h2>Modules and the imports between them</h2>
${health}
<div class="legend">${legend}<span class="lg"><i style="border-style:dashed"></i>import that points back up</span></div>
<div class="map-wrap">${mapSvg(model)}</div>
<p class="meta">Each box is an area of <code>src/</code>; an arrow runs from the importer to what it imports, thicker for more imports. Hover a box to trace its imports, click it to list its files.${badEdges.length === 0 ? "" : ` <span class="warn">${plural(badEdges.length, "magenta arrow")} break the tier rules.</span>`}</p>
<h3>Areas</h3>
<div class="scroll"><table class="stack"><thead><tr><th>Area</th><th>Imports</th><th>Imported by</th></tr></thead><tbody>${areaRows}</tbody></table></div>
</section>
<section data-view="flows"><div class="prose">${prose}</div></section>
<section data-view="inventory">
<h2>Doors, extensions and tools</h2>
<h3>Doors</h3><p class="meta">From <code>src/doors/index.ts</code>, in list order: the first door that knows where the owner is wins.</p>
<div class="cards">${model.doors.map((door) => listedCard(door)).join("")}</div>
<h3>Extensions</h3><p class="meta">From <code>src/extensions/builtins.ts</code> and <code>optional.ts</code>, in list order.</p>
<div class="cards">${model.extensions.map((extension) => listedCard(extension)).join("")}</div>
<h3>Tools by profile</h3>
${toolTable}
</section>
<section data-view="wire">
<h2>Routes, Durable Object calls and the wire protocol</h2>
<h3>Worker files</h3>
${workerTable}
<h3>Durable Object methods</h3>
<p class="meta">Methods of <code>MipiAgent</code> (<code>src/agent/agent-do.ts</code>) and which Worker files call them.</p>
${methodTable}
<div class="two"><div><h3>Client commands</h3><p class="meta"><code>ClientCommand</code> in <code>src/protocol.ts</code>, and where the agent handles each.</p>${wireTable(model.commands, "Handled in")}</div>
<div><h3>Server events</h3><p class="meta"><code>ServerEvent</code> in <code>src/protocol.ts</code>, and where the web client handles each.</p>${wireTable(model.events, "Handled in")}</div></div>
</section>
<section data-view="files">
<h2>Files</h2>
<div class="tools"><label class="small" for="q">Search</label><input id="q" type="search" placeholder="Path, doc text, tool or ledger id"><label class="small" for="area">Area</label><select id="area"><option value="">All areas</option>${areaOptions}</select><span id="count" class="muted small"></span></div>
<div id="file-list">${fileList}</div>
</section>
<section data-view="ledger">
<h2>Pi Durable ledger</h2>
<p class="meta">From <code>docs/pi-durable-ledger.md</code>, with each entry's <code>pi-ledger</code> comments in the code. ${openLedger.length} open, ${model.ledger.length - openLedger.length} closed.</p>
<div class="tools"><label><input id="show-closed" type="checkbox"> Show closed entries</label></div>
${ledgerList}
</section>
</main>
<script>
{
const views=[...document.querySelectorAll('section[data-view]')];
const links=[...document.querySelectorAll('nav a')];
const show=()=>{const name=(location.hash||'#map').slice(1);const view=views.some(v=>v.dataset.view===name)?name:'map';for(const v of views)v.classList.toggle('on',v.dataset.view===view);for(const a of links){if(a.getAttribute('href')==='#'+view)a.setAttribute('aria-current','page');else a.removeAttribute('aria-current')}};
window.addEventListener('hashchange',show);show();
const q=document.getElementById('q');const area=document.getElementById('area');const count=document.getElementById('count');
const files=[...document.querySelectorAll('details.f')];
const filter=()=>{const words=q.value.toLowerCase().split(/\\s+/).filter(Boolean);let n=0;for(const f of files){const hit=(!area.value||f.dataset.area===area.value)&&words.every(w=>f.dataset.text.includes(w));f.hidden=!hit;if(hit)n++}count.textContent=n+' of '+files.length+' files'};
q.addEventListener('input',filter);area.addEventListener('change',filter);filter();
const openFile=path=>{q.value='';area.value='';filter();for(const f of files)f.open=false;const f=files.find(x=>x.dataset.path===path);location.hash='files';if(f){f.open=true;requestAnimationFrame(()=>f.scrollIntoView({block:'start'}))}};
const openArea=id=>{q.value='';area.value=id;filter();location.hash='files';window.scrollTo(0,0)};
document.addEventListener('click',e=>{const t=e.target.closest('[data-file],[data-area],[data-ledger]');if(!t)return;if(t.dataset.file){e.preventDefault();openFile(t.dataset.file)}else if(t.dataset.ledger){location.hash='ledger';const d=[...document.querySelectorAll('details.ledger')].find(x=>x.querySelector('summary b').textContent===t.dataset.ledger);if(d){d.hidden=false;d.open=true;requestAnimationFrame(()=>d.scrollIntoView({block:'start'}))}}else if(t.dataset.area&&t.dataset.area!=='pkg:pi'){openArea(t.dataset.area)}});
document.addEventListener('keydown',e=>{const t=e.target.closest&&e.target.closest('.node');if(t&&(e.key==='Enter'||e.key===' ')){e.preventDefault();if(t.dataset.area!=='pkg:pi')openArea(t.dataset.area)}});
const edges=[...document.querySelectorAll('.edge')];
const trace=id=>{for(const p of edges){const on=p.dataset.from===id||p.dataset.to===id;p.classList.toggle('hi',on&&!p.classList.contains('bad'));p.classList.toggle('dim',!on)}};
const clear=()=>{for(const p of edges)p.classList.remove('hi','dim')};
for(const n of document.querySelectorAll('.node')){n.addEventListener('mouseenter',()=>trace(n.dataset.area));n.addEventListener('focus',()=>trace(n.dataset.area));n.addEventListener('mouseleave',clear);n.addEventListener('blur',clear)}
const closed=document.getElementById('show-closed');const ledger=[...document.querySelectorAll('details.ledger[data-closed]')];
const toggleClosed=()=>{for(const d of ledger)d.hidden=!closed.checked};closed.addEventListener('change',toggleClosed);toggleClosed();
}
</script>
</body>
</html>
`;
}

const LEGEND: Readonly<Record<AreaKind, string>> = {
  worker: "Worker",
  root: "Composition root",
  door: "Door",
  list: "List",
  extension: "Extension",
  core: "Core",
  wire: "Wire contract",
  client: "Web client",
  pi: "Pi seam",
  lib: "Helpers",
  package: "Pi Durable package",
};
