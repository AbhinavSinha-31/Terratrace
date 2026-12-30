// Writes src/warmup_input.json: the input and Earth Engine outcomes of synthetic parity case 02 (a JIT warm-up driver
// for src/warmup.js — the analysis it drives is thrown away; it is never stored, returned or shown).
// usage: node scripts/make_warmup.mjs   (after parity/py_replay.py has produced parity/out/02-syn-all-pass-events)
import { readFileSync, writeFileSync } from "node:fs";
const dir = new URL("../parity/out/02-syn-all-pass-events/", import.meta.url);
const input = JSON.parse(readFileSync(new URL("input.json", dir), "utf8"));
const outcomes = JSON.parse(readFileSync(new URL("calls.json", dir), "utf8")).map((c) => c.outcome);
writeFileSync(new URL("../src/warmup_input.json", import.meta.url), JSON.stringify({ input, outcomes }));
console.log(`warm-up driver: ${outcomes.length} outcomes`);
