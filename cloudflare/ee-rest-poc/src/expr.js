// Minimal builder for Earth Engine REST "Expression" graphs (the format ee.serializer.encode(..., for_cloud_api=True)
// produces). Function names and argument names are the Earth Engine API's own (e.g. "Image.reduceRegion").
const isNode = (v) => v && typeof v === "object" && !Array.isArray(v) &&
  ("functionInvocationValue" in v || "constantValue" in v || "arrayValue" in v || "dictionaryValue" in v || "valueReference" in v);

export function node(v) {
  if (isNode(v)) return v;
  if (Array.isArray(v) && v.some(isNode)) return { arrayValue: { values: v.map(node) } };
  return { constantValue: v };
}
export const call = (functionName, args = {}) => ({
  functionInvocationValue: { functionName, arguments: Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined).map(([k, v]) => [k, node(v)])) },
});
export const expression = (root) => ({ result: "0", values: { "0": node(root) } });

// A few constructors used by the POC.
export const imageLoad = (id) => call("Image.load", { id });
export const polygon = (ring, geodesic = false) => call("GeometryConstructors.Polygon", { coordinates: [ring], geodesic }); // plain numbers → one constantValue
