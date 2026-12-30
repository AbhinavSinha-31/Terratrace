// Serializer parity on focused graphs: nested closures (_MAPPING_VAR_n_0 naming), constants, composites, change rule.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./helpers.mjs";
import { canon } from "../parity/run_parity.mjs";
import { encodeExpression, F } from "../src/ee/serializer.js";
import { pyDumps } from "../src/ee/pyjson.js";
import { Dictionary, ImageCollection } from "../src/ee/graph.js";
import { eeGeometry, sourceSizes, composite, changeMask } from "../src/forest/graphs.js";

const want = fixture("py_serializer.json");
const geom = () => eeGeometry({ type: "Polygon", coordinates: [[[76.0, 11.0], [76.5, 11.0], [76.5, 11.5], [76.0, 11.0]]] });

const graphs = {
  nested_map: () => ImageCollection.load("A/B").map((img) => ImageCollection.load("C/D").map((j) => j.select("x")).median().addBands(img)),
  double_nested: () => ImageCollection.load("A/B").map((i) => ImageCollection.load("C")
    .map((j) => ImageCollection.load("D").map((k) => k.add(1)).mean().add(j)).mean().add(i)),
  sizes: () => sourceSizes(geom(), [1984, 2005, 2016, 2025]),
  landsat_comp: () => composite(geom(), 2000),
  s2_comp: () => composite(geom(), 2019),
  change: () => { const g = geom(); return changeMask(composite(g, 2018), composite(g, 2024)); },
  dict_mixed: () => new Dictionary({ b: 1, a: "x", c: [1, F(2.5), "s"], d: { z: true, y: null } }),
};

for (const [name, build] of Object.entries(graphs)) {
  test(`expression '${name}': canonically identical and wire bytes identical to Python json.dumps`, () => {
    const e = encodeExpression(build());
    assert.equal(canon(JSON.parse(JSON.stringify(e))), canon(want[name].expression));
    assert.equal(pyDumps(e), want[name].wire);
  });
}

test("every fixture graph is covered", () => {
  assert.deepEqual(Object.keys(graphs).sort(), Object.keys(want).sort());
});

test("int and float constants keep Python's spelling on the wire (10000 vs 10000.0)", () => {
  const e = encodeExpression(new Dictionary({ i: [10000, F(10000)] }));
  assert.equal(pyDumps(e), '{"result": "0", "values": {"0": {"constantValue": {"i": [10000, 10000.0]}}}}');
});

test("coordinates are Python floats on the wire: [76.0, 11.0], never [76, 11] (mutation M8)", () => {
  const ring = [[76.0, 11.0], [76.5, 11.0], [76.5, 11.5], [76.0, 11.0]];
  assert.ok(want.sizes.wire.includes("[76.0, 11.0]"));
  assert.ok(pyDumps(encodeExpression(eeGeometry({ type: "Polygon", coordinates: [ring] }))).includes("[76.0, 11.0]"));
});
