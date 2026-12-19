import { describe, expect, it } from "vitest";
import {
  isSha512Base64,
  parseNpmIntegrity,
  piEnvPinProblems,
  readPiEnvPin,
  rewritePackageManifest,
  rewritePiEnvPin,
  rewriteWorkspaceConfig,
} from "../scripts/pi-upgrade.ts";

const current = "1.7.0";
const target = "1.8.0-rc.1";
const images = "@earendil-works/pi-images";
const durable = "@earendil-works/pi-durable";
const siblings = [
  "@earendil-works/chord",
  "@earendil-works/pi-ai",
  "@earendil-works/pi-codemode",
  durable,
  "@earendil-works/pi-schema",
  "@earendil-works/pi-telemetry",
];

const manifest = (version: string) =>
  JSON.stringify(
    {
      dependencies: {
        ...Object.fromEntries(siblings.map((name) => [name, version])),
        [images]: "0.2.0",
        react: "19.3.1",
      },
    },
    null,
    2,
  ) + "\n";

const workspace = (version: string, key = "minimumReleaseAgeExclude") =>
  [
    "allowBuilds:",
    '  "@earendil-works/pi-durable@1.7.0": true',
    key + ": # exact exceptions",
    '  # "@earendil-works/pi-ai@1.7.0"',
    '  - "@cloudflare/workers-types@5.20261031.1"',
    "  - '" + images + "@0.2.0' # independent pin",
    '  - "@earendil-works/future@0.4.0"',
    '  - "@earendil-works/chord@' + version + '"',
    "  - '@earendil-works/pi-ai@" + version + "'  # same line",
    "  - @earendil-works/pi-codemode@" + version,
    '  - "' + durable + "@" + version + '"',
    '  - "@earendil-works/pi-schema@' + version + '"',
    '  - "@earendil-works/pi-telemetry@' + version + '"',
    "overrides:",
    "  # GHSA-37g9-w4hg-h9qr (ws < 8.23.0); remove once miniflare and @cloudflare/vite-plugin pin ws >= 8.23.0.",
    '  "ws@<8.23.0": ">=8.23.1 <9"',
    "otherList:",
    '  - "@earendil-works/pi-schema@1.7.0"',
    "",
  ].join("\n");

describe("Pi Durable upgrade rewrites", () => {
  it("updates every lockstep dependency and reports the preserved independent pin", () => {
    expect(rewritePackageManifest(manifest(current), target)).toEqual({
      content: manifest(target),
      current,
      updated: siblings,
      preserved: [images + "@0.2.0"],
    });
  });

  it.each(["minimumReleaseAgeExclude", "'minimumReleaseAgeExclude'", '"minimumReleaseAgeExclude"'])(
    "updates only lockstep exceptions under %s and preserves formatting",
    (key) => {
      expect(rewriteWorkspaceConfig(workspace(current, key), target)).toEqual({
        content: workspace(target, key),
        updated: siblings,
        preserved: [images + "@0.2.0", "@earendil-works/future@0.4.0"],
      });
    },
  );

  it("keeps both files byte-for-byte identical during a same-version run", () => {
    expect(rewritePackageManifest(manifest(current), current).content).toBe(manifest(current));
    expect(rewriteWorkspaceConfig(workspace(current), current).content).toBe(workspace(current));
  });

  it.each(["^1.7.0", "latest", ""])("rejects the invalid target %j in both rewrites", (invalid) => {
    expect(() => rewritePackageManifest(manifest(current), invalid)).toThrow(/SemVer/);
    expect(() => rewriteWorkspaceConfig(workspace(current), invalid)).toThrow(/SemVer/);
  });

  it("rejects manifests with no Pi Durable dependency", () => {
    for (const raw of ["{}", '{"dependencies":{}}']) {
      expect(() => rewritePackageManifest(raw, target)).toThrow(
        "@earendil-works/pi-durable is not a dependency",
      );
    }
  });
});

const oldIntegrity =
  "fAcnNifV7dR/glxukumXCOtFKEjKH2+ToX66oCZwwZypAuZ9eekLTJnxw5wVOkTN3zk83s2uqRLSoVLJvPV59w==";
// Valid canonical 64-byte base64 (512 bits): all zero bytes.
const newIntegrity = "A".repeat(86) + "==";

const installSource = (version: string, integrity: string) =>
  [
    "/** pin */",
    `export const PI_ENV_VERSION = "${version}";`,
    "const PI_ENV_INTEGRITY =",
    `  "${integrity}";`,
    "export const ok = true;",
    "",
  ].join("\n");

describe("pi-env lockstep pin helpers", () => {
  it("parses npm sha512 integrity strings and rejects invalid digests", () => {
    expect(isSha512Base64(oldIntegrity)).toBe(true);
    expect(isSha512Base64(newIntegrity)).toBe(true);
    expect(parseNpmIntegrity(`sha512-${oldIntegrity}\n`)).toBe(oldIntegrity);
    // Non-canonical trailing bits (index 1 = 'B' has non-zero lower 4 bits).
    expect(isSha512Base64("A".repeat(85) + "B==")).toBe(false);
    expect(isSha512Base64("short==")).toBe(false);
    expect(() => parseNpmIntegrity(`sha256-${oldIntegrity}`)).toThrow(/sha512-/);
    expect(() => parseNpmIntegrity("sha512-not-valid")).toThrow(/canonical 64-byte/);
  });

  it("rewrites PI_ENV_VERSION and PI_ENV_INTEGRITY in place and preserves formatting", () => {
    const raw = installSource(current, oldIntegrity);
    expect(rewritePiEnvPin(raw, target, newIntegrity)).toEqual({
      content: installSource(target, newIntegrity),
      current,
    });
    expect(rewritePiEnvPin(raw, current, oldIntegrity).content).toBe(raw);
    expect(readPiEnvPin(raw)).toEqual({ version: current, integrity: oldIntegrity });
    expect(() => rewritePiEnvPin(raw, "latest", newIntegrity)).toThrow(/SemVer/);
    expect(() => rewritePiEnvPin(raw, target, "bad")).toThrow(/canonical 64-byte/);
    expect(() => rewritePiEnvPin("export const x = 1;", target, newIntegrity)).toThrow(
      /PI_ENV_VERSION/,
    );
    expect(() =>
      rewritePiEnvPin(
        `export const PI_ENV_VERSION = "1.7.0";\nexport const PI_ENV_VERSION = "1.7.0";\nconst PI_ENV_INTEGRITY = "${oldIntegrity}";`,
        target,
        newIntegrity,
      ),
    ).toThrow(/PI_ENV_VERSION/);
  });

  it("detects offline drift between package.json and install.ts", () => {
    expect(piEnvPinProblems(manifest(current), installSource(current, oldIntegrity))).toEqual([]);
    expect(piEnvPinProblems(manifest(target), installSource(current, oldIntegrity))).toEqual([
      `PI_ENV_VERSION "${current}" does not match ${durable} "${target}".`,
    ]);
    expect(piEnvPinProblems(manifest(current), installSource(current, "bad"))).toEqual([
      "PI_ENV_INTEGRITY is not a canonical 64-byte base64 SHA-512 digest.",
    ]);
    expect(piEnvPinProblems("{", installSource(current, oldIntegrity))[0]).toMatch(
      /could not be parsed/,
    );
  });
});
