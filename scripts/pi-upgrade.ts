import { isPiVersion, PI_DURABLE_PACKAGE, PI_ENV_PACKAGE } from "./pi-version.ts";

export const PI_ENV_INSTALL_PATH = "src/extensions/optional/computers/install.ts";

// Canonical base64 for 64 bytes (512 bits): 85×6 + 2 high bits, 4 zero pad bits, and `==`.
// Pure regex (no Buffer) so this module runs in workerd as well as Node.
const SHA512_BASE64 = /^[A-Za-z0-9+/]{85}[AQgw]==$/;
const PI_ENV_VERSION_DECL = /^(export const PI_ENV_VERSION =\s*)(["'])([^"']+)\2;/gm;
const PI_ENV_INTEGRITY_DECL = /^(const PI_ENV_INTEGRITY =\s*)(["'])([^"']+)\2;/gm;

export const isSha512Base64 = (value: string): boolean => SHA512_BASE64.test(value);

/** Extracts the bare canonical SHA-512 base64 digest from an npm `dist.integrity` string. */
export function parseNpmIntegrity(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("sha512-")) {
    throw new Error(`Expected a sha512- integrity string for ${PI_ENV_PACKAGE}.`);
  }
  const digest = trimmed.slice("sha512-".length);
  if (!isSha512Base64(digest)) {
    throw new Error(`Expected a canonical 64-byte base64 SHA-512 integrity for ${PI_ENV_PACKAGE}.`);
  }
  return digest;
}

function readSingleDecl(raw: string, pattern: RegExp, name: string): RegExpExecArray {
  const matches = [...raw.matchAll(pattern)];
  if (matches.length !== 1) {
    throw new Error(`Expected exactly one ${name} declaration in ${PI_ENV_INSTALL_PATH}.`);
  }
  return matches[0]!;
}

/** Reads the pinned `pi-env` version and base64 SHA-512 integrity from `install.ts`. */
export function readPiEnvPin(raw: string): {
  readonly version: string;
  readonly integrity: string;
} {
  const version = readSingleDecl(raw, PI_ENV_VERSION_DECL, "PI_ENV_VERSION")[3]!;
  const integrity = readSingleDecl(raw, PI_ENV_INTEGRITY_DECL, "PI_ENV_INTEGRITY")[3]!;
  return { version, integrity };
}

/** Rewrites `PI_ENV_VERSION` and `PI_ENV_INTEGRITY` in `install.ts`, preserving surrounding formatting. */
export function rewritePiEnvPin(raw: string, target: string, integrity: string) {
  if (!isPiVersion(target)) throw new Error("Expected a Pi Durable SemVer version.");
  if (!isSha512Base64(integrity)) {
    throw new Error("Expected a canonical 64-byte base64 SHA-512 integrity.");
  }
  const current = readPiEnvPin(raw).version;
  const content = raw
    .replace(PI_ENV_VERSION_DECL, (_match, prefix: string, quote: string) => {
      return `${prefix}${quote}${target}${quote};`;
    })
    .replace(PI_ENV_INTEGRITY_DECL, (_match, prefix: string, quote: string) => {
      return `${prefix}${quote}${integrity}${quote};`;
    });
  return { content, current };
}

/** Offline drift checks between `package.json`'s `@earendil-works/pi-durable` and `install.ts`'s `pi-env` pin. */
export function piEnvPinProblems(packageJsonRaw: string, installTsRaw: string): string[] {
  const problems: string[] = [];
  let manifest: { dependencies?: Record<string, string> } | null;
  try {
    manifest = JSON.parse(packageJsonRaw) as { dependencies?: Record<string, string> } | null;
  } catch (error) {
    return [
      `package.json could not be parsed: ${error instanceof Error ? error.message : String(error)}`,
    ];
  }
  const durableVersion = manifest?.dependencies?.[PI_DURABLE_PACKAGE];
  if (typeof durableVersion !== "string") {
    problems.push(`${PI_DURABLE_PACKAGE} is not a dependency in package.json.`);
  } else if (!isPiVersion(durableVersion)) {
    problems.push(
      `${PI_DURABLE_PACKAGE} version "${durableVersion}" is not an exact SemVer version.`,
    );
  }
  let pin: { readonly version: string; readonly integrity: string };
  try {
    pin = readPiEnvPin(installTsRaw);
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error));
    return problems;
  }
  if (!isPiVersion(pin.version)) {
    problems.push(`PI_ENV_VERSION "${pin.version}" is not an exact SemVer version.`);
  }
  if (
    typeof durableVersion === "string" &&
    isPiVersion(durableVersion) &&
    pin.version !== durableVersion
  ) {
    problems.push(
      `PI_ENV_VERSION "${pin.version}" does not match ${PI_DURABLE_PACKAGE} "${durableVersion}".`,
    );
  }
  if (!isSha512Base64(pin.integrity)) {
    problems.push("PI_ENV_INTEGRITY is not a canonical 64-byte base64 SHA-512 digest.");
  }
  return problems;
}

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
