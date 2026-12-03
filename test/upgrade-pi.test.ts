import { describe, expect, it } from "vitest";
import { rewritePackageManifest, rewriteWorkspaceConfig } from "../scripts/pi-upgrade.ts";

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
