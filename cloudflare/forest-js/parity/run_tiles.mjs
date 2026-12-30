// Map-layer parity: the JS port's projects.maps.create request body vs the one the unchanged Python backend sends
// (recorded by py_tiles.py), compared byte for byte (sha256 of the exact wire text).
// usage: node parity/run_tiles.mjs [parity/out/tiles-sv]
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { mapRequestWire, layerName } from "../src/forest/layers.js";

const here = dirname(fileURLToPath(import.meta.url));
const dir = process.argv[2] || join(here, "out", "tiles-sv");
const rec = JSON.parse(readFileSync(join(dir, "tiles.json"), "utf8"));
const sha = (s) => createHash("sha256").update(s, "ascii").digest("hex");

const rows = rec.layers.map((l) => {
  const wire = mapRequestWire(rec.geometry, l.kind, l.year, l.baseline);
  const keyOk = JSON.stringify([rec.analysis_id, layerName(l.kind, l.baseline), l.year]) === JSON.stringify(l.layer_key);
  return { kind: l.kind, year: l.year, baseline: l.baseline, bytes: wire.length, identical: sha(wire) === l.wire_sha256, keyOk };
});
for (const r of rows) console.log(`${r.identical && r.keyOk ? "≡" : "✗"} ${r.kind.padEnd(12)}${String(r.year).padEnd(6)}${String(r.baseline ?? "").padEnd(6)}${r.bytes} B`);
const pass = rows.every((r) => r.identical && r.keyOk);
writeFileSync(join(dir, "tiles_parity_report.json"), JSON.stringify({ pass, rows }, null, 1));
console.log(`\n${rows.filter((r) => r.identical && r.keyOk).length}/${rows.length} map requests byte-identical to Python`);
process.exit(pass ? 0 : 1);
