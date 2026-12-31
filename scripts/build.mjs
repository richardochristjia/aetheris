import { copyFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { build } from "esbuild";

const offline = process.argv.includes("--fixture");
const dist = offline ? "dist/offline" : "dist";
await rm(dist, { recursive: true, force: true });
// Tests must not reach the real menu bar, Dock, editor, clipboard or Trash.
const standIn = {
  name: "desktop-stand-ins",
  setup(bundle) {
    bundle.onResolve({ filter: /^\.\/(attention|desktop)$/ }, ({ path }) => ({
      path: join(import.meta.dirname, `../.harness/${path.slice(2)}.ts`),
    }));
  },
};
await Promise.all([
  build({
    entryPoints: {
      index: "src/main/index.ts",
      worker: offline ? ".harness/worker.ts" : "src/main/live.ts",
    },
    outdir: `${dist}/main`,
    bundle: true,
    platform: "node",
    packages: "external",
    format: "esm",
    target: "node22",
    plugins: offline ? [standIn] : [],
  }),
  build({
    entryPoints: ["src/preload/index.ts"],
    outfile: `${dist}/preload/index.cjs`,
    bundle: true,
    external: ["electron"],
    platform: "node",
    format: "cjs",
  }),
  build({
    entryPoints: ["src/renderer/index.tsx"],
    outfile: `${dist}/renderer/index.js`,
    bundle: true,
    platform: "browser",
    define: { "process.env.NODE_ENV": '"production"' },
    minify: true,
    loader: { ".woff2": "file" },
  }),
]);
await copyFile("src/renderer/index.html", `${dist}/renderer/index.html`);
