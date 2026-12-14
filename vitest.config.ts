import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { fileURLToPath } from "node:url";
import { configDefaults, defineConfig } from "vitest/config";

/** Web-door tests that click, type and read a live DOM (MIPI-138): they run in Node on happy-dom, not in workerd. */
const DOM_TESTS = "test/**/*.dom.test.tsx";

export default defineConfig({
  test: {
    projects: [
      {
        // Workerd cannot read Vitest 5's host-filesystem module cache.
        test: {
          name: "workers",
          fsModuleCache: false,
          exclude: [...configDefaults.exclude, DOM_TESTS],
        },
        plugins: [
          cloudflareTest({
            wrangler: { configPath: "./wrangler.jsonc" },
            miniflare: {
              bindings: {
                OPENCODE_API_KEY: "test-opencode-key",
                MIPI_SPIKE_TOKEN: "test-spike-token",
                ADMIN_TOKEN: "test-admin-token",
                // The vault's lane key in tests (COD-255): bytes 0 to 31. Fixtures with vault rows are captured with it.
                MIPI_VAULT_KEY: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=",
                // The computers' relay key in tests (MIPI-153): bytes 32 to 63.
                MIPI_PC_TOKEN_KEY: "ICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8=",
                // `node scripts/fixture-capture.ts` sets it: the capture test runs only then.
                MIPI_CAPTURE_FIXTURE: process.env.MIPI_CAPTURE_FIXTURE ?? "",
              },
              // The fixture databases (`test/fixtures/db/`), read by the replay test and written only while capturing.
              serviceBindings: {
                FIXTURES: {
                  disk: {
                    path: fileURLToPath(new URL("./test/fixtures/db/", import.meta.url)),
                    writable: process.env.MIPI_CAPTURE_FIXTURE === "1",
                  },
                },
              },
            },
          }),
        ],
      },
      {
        test: { name: "dom", environment: "happy-dom", include: [DOM_TESTS] },
      },
    ],
  },
});
