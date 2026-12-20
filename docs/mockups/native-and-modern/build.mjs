// Builds the mockup from MiPi's real client, with the files in src/ taking the place of their namesakes.
//   node docs/mockups/native-and-modern/build.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../../..").replaceAll("\\", "/");
const { build } = await import(pathToFileURL(`${repo}/node_modules/vite/dist/node/index.js`).href);
const client = `${repo}/src/client/`;
const ours = new Set(fs.readdirSync(path.join(here, "src")));

await build({
  root: repo,
  configFile: false,
  publicDir: false,
  logLevel: "error",
  plugins: [
    {
      name: "mockup",
      enforce: "pre",
      resolveId(source, importer) {
        // Only a file beside its importer in src/client/: "./session/style.ts" is the app's own.
        const name = source.slice(2);
        if (source !== `./${name}` || !ours.has(name) || importer === undefined) return;
        if (`${path.posix.dirname(importer.replaceAll("\\", "/"))}/` === client)
          return client + name;
      },
      load(id) {
        const file = id.replaceAll("\\", "/");
        if (!file.startsWith(client)) return;
        const name = file.slice(client.length);
        const code = ours.has(name)
          ? fs.readFileSync(path.join(here, "src", name), "utf8")
          : /^[\w/-]+\.tsx?$/.test(name)
            ? fs.readFileSync(id, "utf8")
            : undefined;
        // The app's links are kept in memory: see app.html.
        return code?.replaceAll("window.location", "window.__place");
      },
    },
  ],
  build: {
    outDir: path.join(here, "dist"),
    emptyOutDir: true,
    cssCodeSplit: false,
    // The minifier drops the unprefixed backdrop-filter, and with it the glass.
    cssMinify: false,
    rollupOptions: {
      input: `${client}main.tsx`,
      output: {
        // A plain script, so the page also opens by double-click.
        format: "iife",
        entryFileNames: "app.js",
        assetFileNames: (asset) =>
          asset.names?.some((name) => name.endsWith(".css")) ? "app.css" : "fonts/[name][extname]",
      },
    },
  },
  base: "./",
});
for (const page of ["index.html", "app.html", "boot.js", "frame.js"])
  fs.copyFileSync(path.join(here, page), path.join(here, "dist", page));
console.log("Built", fs.readdirSync(path.join(here, "dist")).join(", "));
