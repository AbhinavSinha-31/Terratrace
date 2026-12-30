// Bundle src/index.js (+ ../forest-js, ../ee-rest-poc) into dist/worker.js with esbuild.
// esbuild is resolved from ./node_modules, else from TT_TOOLS_DIR (a node_modules directory holding esbuild/miniflare).
import { createRequire } from "node:module";
import { mkdirSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
const here = dirname(fileURLToPath(import.meta.url));
// --staging   : include the staging-only test hooks (__TT_TEST_HOOKS__ = true); every other build compiles them out
// --no-warmup : no start-up warm-up        --outfile <path> : write elsewhere (tests)
export function tool(name) {
  for (const base of [join(here, "..", "node_modules") + "/", process.env.TT_TOOLS_DIR && process.env.TT_TOOLS_DIR + "/"].filter(Boolean)) {
    try { return createRequire(base)(name); } catch { /* next */ }
  }
  throw new Error(`${name} not found: npm install, or set TT_TOOLS_DIR to a node_modules directory that has it`);
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const esbuild = tool("esbuild");
  mkdirSync(join(here, "..", "dist"), { recursive: true });
  const oi = process.argv.indexOf("--outfile");
  const out = oi > 0 ? process.argv[oi + 1] : join(here, "..", "dist", "worker.js");
  const staging = process.argv.includes("--staging");
  await esbuild.build({
    entryPoints: [join(here, "..", "src", "index.js")], outfile: out, bundle: true, format: "esm", platform: "neutral",
    target: "es2022", external: ["cloudflare:workers"], minify: process.argv.includes("--minify"), legalComments: "none", logLevel: "warning",
    minifySyntax: true,   // folds the build constants so disabled code is removed (names and layout kept)
    define: { __TT_WARMUP__: process.argv.includes("--no-warmup") ? "false" : "true", __TT_TEST_HOOKS__: staging ? "true" : "false" },
  });
  console.log(`${oi > 0 ? out : "dist/worker.js"} ${(statSync(out).size / 1024).toFixed(1)} KB${staging ? " (staging: test hooks included)" : ""}${process.argv.includes("--no-warmup") ? " (no start-up warm-up)" : ""}`);
}
