import { isPiVersion, PI_DURABLE_PACKAGE } from "./pi-version.ts";

export const PI_LOCKSTEP_PACKAGES: ReadonlySet<string> = new Set([
  "@earendil-works/chord",
  "@earendil-works/pi-ai",
  "@earendil-works/pi-codemode",
  PI_DURABLE_PACKAGE,
  "@earendil-works/pi-schema",
  "@earendil-works/pi-telemetry",
]);

export function rewritePackageManifest(raw: string, target: string) {
  if (!isPiVersion(target)) throw new Error("Expected a Pi Durable SemVer version.");

  const manifest = JSON.parse(raw) as { dependencies?: Record<string, string> } | null;
  const dependencies = manifest?.dependencies;
  const current = dependencies?.[PI_DURABLE_PACKAGE];
  if (dependencies === undefined || typeof current !== "string") {
    throw new Error("@earendil-works/pi-durable is not a dependency");
  }

  const updated: string[] = [];
  const preserved: string[] = [];
  for (const [name, version] of Object.entries(dependencies)) {
    if (PI_LOCKSTEP_PACKAGES.has(name)) {
      dependencies[name] = target;
      updated.push(name);
    } else if (name.startsWith("@earendil-works/")) {
      preserved.push(name + "@" + version);
    }
  }
  return { content: JSON.stringify(manifest, null, 2) + "\n", current, updated, preserved };
}

// Match single-line YAML list items while retaining their whitespace, quotes and comments.
const RELEASE_AGE_ENTRY =
  /^([ \t]*-[ \t]+)(["']?)(@earendil-works\/[\w-]+)@([^"'#\s]+)\2([ \t]*(?:#.*)?\r?)$/;

export function rewriteWorkspaceConfig(raw: string, target: string) {
  if (!isPiVersion(target)) throw new Error("Expected a Pi Durable SemVer version.");

  const updated: string[] = [];
  const preserved: string[] = [];
  let inReleaseAgeExclude = false;
  const lines = raw.split("\n").map((line) => {
    if (/^(["']?)minimumReleaseAgeExclude\1[ \t]*:[ \t]*(?:#.*)?\r?$/.test(line)) {
      inReleaseAgeExclude = true;
      return line;
    }
    if (/^[^ \t\r#-]/.test(line)) inReleaseAgeExclude = false;
    if (!inReleaseAgeExclude) return line;

    const match = RELEASE_AGE_ENTRY.exec(line);
    if (match === null) return line;
    const [, indent, quote, name, version, suffix] = match;
    if (!PI_LOCKSTEP_PACKAGES.has(name)) {
      preserved.push(name + "@" + version);
      return line;
    }
    updated.push(name);
    return indent + quote + name + "@" + target + quote + suffix;
  });

  return { content: lines.join("\n"), updated, preserved };
}
