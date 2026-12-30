// Scientific parity of the live run (scripts/live_sv.mjs) against the Python reference implementation.
//
//   node scripts/compare_live.mjs [--out out/live-sv] [--backend <TerraTrace backend dir>] [--python <python.exe>]
//
// The live run saved every real Earth Engine answer verbatim. They are replayed through the UNCHANGED Python
// provider.analyze() (forest-js parity/py_replay.py, recorded mode; no Earth Engine request is made), which yields:
//   * the exact request bytes Python would have sent given those answers  → compared with what the Worker sent;
//   * Python's result for those answers                                    → compared value for value with the Worker's.
// It also compares the live result with the 2026-12-29 recorded Python run (case 01) and with the backend's cached
// result, and checks every maps.create body the Worker sent against Python's getMapId bodies.
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { deepDiff, roundTrip } from "../../forest-js/parity/run_parity.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = join(here, "..");
const FJ = join(ROOT, "..", "forest-js");
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const OUT = join(ROOT, arg("--out", "out/live-sv"));
const BACKEND = arg("--backend", "C:/Users/HP/OneDrive/Documents/TERRATRACE 🌍/backend");
const PY = arg("--python", join(BACKEND, ".venv", "Scripts", "python.exe"));

const report = JSON.parse(readFileSync(join(OUT, "report.json"), "utf8"));
const worker = JSON.parse(readFileSync(join(OUT, "result.json"), "utf8"));
// only the analysed job's answers (the cancellation test's job sends one more request afterwards)
const nJob = report.jobMetrics.eeRequests;
const raws = readdirSync(join(OUT, "ee")).filter((f) => /^res_\d+\.raw\.json$/.test(f)).sort((a, b) => parseInt(a.slice(4)) - parseInt(b.slice(4))).slice(0, nJob);

// 1. Earth Engine answers → py_replay "recorded" inputs (converted by Python itself, so floats stay floats)
const pyDir = join(OUT, "py");
mkdirSync(join(pyDir, "recorded"), { recursive: true });
const convert = "import json,sys\nfor src,dst in zip(sys.argv[1::2],sys.argv[2::2]):\n    json.dump(json.load(open(src,encoding='utf-8'))['result'],open(dst,'w',encoding='utf-8'))";
execFileSync(PY, ["-I", "-c", convert, ...raws.flatMap((f, i) => [join(OUT, "ee", f), join(pyDir, "recorded", `python_res_${i}.json`)])]);
const caseFile = join(pyDir, "case.json");
writeFileSync(caseFile, JSON.stringify({
  name: "live-sv-worker", aoi_id: "silent-valley", baseline: 2018, comparison: 2025, mode: "recorded", today: report.today,
  responses_dir: "recorded", responses: raws.map((_, i) => `python_res_${i}.json`),
  note: `Real Earth Engine answers received by the Forest Change Worker live run of ${report.startedAt}.`,
}, null, 1));
const pyOut = join(pyDir, "out");
execFileSync(PY, ["-I", join(FJ, "parity", "py_replay.py"), "--backend", BACKEND, "--case", caseFile, "--out", pyOut, "--algorithms", join(FJ, "parity", ".cache", "ee_algorithms.json")], { stdio: ["ignore", "inherit", "inherit"] });
const pyCalls = JSON.parse(readFileSync(join(pyOut, "calls.json"), "utf8"));
const pyResult = JSON.parse(readFileSync(join(pyOut, "result.json"), "utf8"));

// 2. request bytes: what the Worker sent (successful attempts, in order) vs what Python sends for the same answers
const sent = report.calls.compute.filter((c) => !c.injected && c.status === 200).slice(0, nJob);
const requests = pyCalls.map((c, i) => ({ i, kind: c.kind, python: c.wire_sha256.slice(0, 16), worker: sent[i]?.wireSha256?.slice(0, 16), identical: sent[i]?.wireSha256 === c.wire_sha256, bytes: c.wire_bytes }));
// 3. results
const diffPy = deepDiff(roundTrip(worker), pyResult, "$", [], 50);
const ref = (p) => (existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : null);
const case01 = ref(join(FJ, "parity", "out", "01-sv-real-recorded", "result.json"));
const cached = ref(join(BACKEND, ".cache", "results", "silent-valley-2018-2025-tt-ee-2.4.json"));
const diffCase01 = case01 ? deepDiff(roundTrip(worker), case01, "$", [], 50) : ["missing"];
const diffCached = cached ? deepDiff(roundTrip(worker), cached, "$", [], 50) : ["missing"];
// 4. map bodies
const tiles = JSON.parse(readFileSync(join(FJ, "parity", "out", "tiles-sv", "tiles.json"), "utf8")).layers;
const maps = report.calls.maps.map((m) => { const l = tiles.find((t) => t.wire_sha256 === m.bodySha256); return { layer: l ? `${l.kind}:${l.year}${l.baseline ? `/${l.baseline}` : ""}` : null, identicalToPython: Boolean(l), status: m.status }; });

const out = {
  requests, allRequestsIdentical: requests.length === sent.length && requests.every((r) => r.identical),
  resultIdenticalToPythonReplay: diffPy.length === 0, diffPythonReplay: diffPy,
  resultStatus: worker.status, pythonStatus: pyResult.status,
  vsRecordedRun20261229: { identical: diffCase01.length === 0, diffs: diffCase01 },
  vsBackendCachedResult: { identical: diffCached.length === 0, diffs: diffCached },
  maps, allMapBodiesIdentical: maps.every((m) => m.identicalToPython),
};
writeFileSync(join(OUT, "parity_report.json"), JSON.stringify(out, null, 1));
console.log(`requests: ${requests.filter((r) => r.identical).length}/${requests.length} byte-identical (${requests.map((r) => `${r.kind}:${r.identical ? "≡" : "≠"}`).join(" ")})`);
console.log(`result vs Python replay of the same answers: ${diffPy.length ? `DIFFERENT\n  ${diffPy.join("\n  ")}` : "identical"}`);
console.log(`result vs recorded Python run 2026-12-29: ${diffCase01.length ? `${diffCase01.length} difference(s)\n  ${diffCase01.slice(0, 12).join("\n  ")}` : "identical"}`);
console.log(`result vs backend cached result: ${diffCached.length ? `${diffCached.length} difference(s)\n  ${diffCached.slice(0, 12).join("\n  ")}` : "identical"}`);
console.log(`map bodies: ${maps.filter((m) => m.identicalToPython).length}/${maps.length} identical to Python (${maps.map((m) => m.layer).join(", ")})`);
process.exitCode = out.allRequestsIdentical && out.resultIdenticalToPythonReplay && out.allMapBodiesIdentical ? 0 : 1;
