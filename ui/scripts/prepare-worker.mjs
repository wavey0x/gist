import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";

const assets = [
  "/offline-shell.html",
  "/offline-shell.css",
  "/offline-shell.js",
  "/gallery-viewer.mjs",
  "/standalone-navigation.mjs",
  "/pull-refresh.mjs",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/github-markdown.css",
  "/markdown-theme.css",
  "/app.css",
  "/syntax.css",
  "/gallery-model.mjs",
  "/code-lines.mjs",
  "/map-block.mjs",
  "/offline-table-migration.mjs",
  "/gallery-viewer.css",
  "/vendor/photoswipe/photoswipe.esm.js",
  "/vendor/photoswipe/photoswipe.css"
];

// Change the worker's bytes whenever any dependency changes. Integrity also
// prevents an install from mixing assets from two different deployments.
export async function buildWorker() {
  const source = await readFile(new URL("../service-worker.js", import.meta.url), "utf8");
  const manifest = JSON.stringify(Object.fromEntries(await Promise.all(assets.map(async path => {
    const bytes = await readFile(new URL("../public" + path, import.meta.url));
    return [path, "sha256-" + createHash("sha256").update(bytes).digest("base64")];
  }))));
  const hash = createHash("sha256").update(source).update(manifest).digest("hex").slice(0, 16);
  return `const SHELL_CACHE = "waveygist-shell-${hash}";\nconst SHELL_ASSETS = ${manifest};\n${source}`;
}

export async function prepareWorker() {
  await writeFile(new URL("../public/sw.js", import.meta.url), await buildWorker());
}
