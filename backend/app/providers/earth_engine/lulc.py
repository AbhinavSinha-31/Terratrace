"""Any-city land use / land cover (LULC) in Earth Engine — every parameter from backend/config.toml [lulc].

  Features   Annual Landsat 8/9 Collection 2 Level-2 (Tier 1) composite of the year: QA_PIXEL cloud / shadow / cirrus /
             snow mask and QA_RADSAT, USGS scale factors, then per-pixel percentiles (p25/p50/p75) of SR_B2–B7 and of
             NDVI, NDBI and MNDWI.
  Labels     reference_year: a stratified, class-balanced sample where ESA WorldCover v200 (2021) maps a class and Dynamic
             World's own per-image label is that class in ≥ dw_min_agreement_frequency of the year's clear DW images;
             water only where JRC Global Surface Water occurrence > water_min_occurrence %.
             A class whose consensus labels are too few (services/lulc.py decides from stage 1) uses WorldCover-only labels.
             Other years: the same labels kept only at LOW-CHANGE pixels (change-vector magnitude of the median bands vs
             reference_year ≤ min(max_magnitude, the area's stable_percentile-th percentile)); then retrained on that
             year's composite.
  Model      ee.Classifier.smileRandomForest(trees, seed), trained per area and year. Class = majority vote; confidence =
             the winning class's share of votes (max of the MULTIPROBABILITY output).
  Statistics Area-weighted sums on the stats_scale_m grid. ONE grouped reduction per request stage (Earth Engine's
             restricted mode refuses many concurrent aggregations): class × WorldCover pairs carry the class areas, the
             confidence, the stable area and the agreement at once.

Raw sums only come back from Earth Engine (`precheck`, `measure`, `transitions`); services/lulc.py interprets them. The
map tiles are built from the SAME graph (same labels, sample seed and fallback classes → same forest).
"""

from __future__ import annotations

from typing import Any, Callable, Sequence

from ... import method_config as MC
from .provider import DW_LABELS, TILE_SCALE, EarthEngineError, EETimer, _ee, provider

INDICES = ("NDVI", "NDBI", "MNDWI")
LAYERS = ("lulc", "confidence")


def cfg() -> dict[str, Any]:
    return MC.lulc()


def n_classes() -> int:
    return len(MC.lulc_classes())


def no_reference() -> int:
    """Group code for 'no label / no WorldCover class' in the grouped reductions (= number of classes)."""
    return n_classes()


def feature_names() -> list[str]:
    L = cfg()["landsat"]
    return [f"{b}_p{p}" for b in (*L["bands"], *INDICES) for p in L["percentiles"]]


def stats_scale() -> int:
    return int(cfg().get("stats_scale_m") or cfg()["scale_m"])


# ----------------------------------------------------------------------------- features
def _prepare(ee, img):
    """One scene: QA mask, scale factors, indices (reflectance units)."""
    L = cfg()["landsat"]
    qa = img.select("QA_PIXEL")
    mask = img.select("QA_RADSAT").eq(0)
    for bit in L["qa_mask_bits"]:
        mask = mask.And(qa.bitwiseAnd(1 << int(bit)).eq(0))
    sr = img.select(L["bands"]).multiply(float(L["sr_scale"])).add(float(L["sr_offset"]))
    idx = ee.Image.cat([sr.normalizedDifference(["SR_B5", "SR_B4"]).rename("NDVI"),
                        sr.normalizedDifference(["SR_B6", "SR_B5"]).rename("NDBI"),
                        sr.normalizedDifference(["SR_B3", "SR_B6"]).rename("MNDWI")])
    return sr.addBands(idx).updateMask(mask).copyProperties(img, ["system:time_start", "SPACECRAFT_ID"])


def scenes(ee, geom, year: int):
    L = cfg()["landsat"]
    col = None
    for c in L["collections"]:
        ic = (ee.ImageCollection(c).filterBounds(geom).filterDate(f"{year}-01-01", f"{year + 1}-01-01")
              .filter(ee.Filter.lt("CLOUD_COVER", float(L["max_cloud_cover"]))))
        col = ic if col is None else col.merge(ic)
    return col.map(lambda i: _prepare(ee, i))


def composite(ee, geom, year: int):
    """(scenes, feature image): per-pixel percentiles of the year's clear observations. Band names are feature_names()."""
    L = cfg()["landsat"]
    col = scenes(ee, geom, year)
    pcts = [int(p) for p in L["percentiles"]]
    comp = col.reduce(ee.Reducer.percentile(pcts)).select(feature_names()).clip(geom)
    return col, comp


# ----------------------------------------------------------------------------- reference labels
def _remap(img, table: dict[str, list[int]]):
    m = MC.class_mapping(table)
    return img.remap(list(m), list(m.values()))     # codes not in the table become masked: never a label


def worldcover5(ee):
    """ESA WorldCover 2021 mapped to the 5 classes (the label source and the agreement reference)."""
    c = cfg()
    return _remap(ee.ImageCollection(c["agreement"]["reference"]).first().select("Map"), c["labels"]["worldcover_map"]).rename("wc")


def dw_agreement_frequency(ee, geom, wc):
    """Per pixel: the share of the reference year's clear Dynamic World images whose own label (mapped to the 5 classes)
    equals WorldCover's class. A Dynamic World class outside the 5 (flooded vegetation, snow) counts as disagreement;
    pixels Dynamic World masked (cloud, no data) in an image do not count at all. Returns (frequency, image count)."""
    c = cfg()
    lab = c["labels"]
    ry = int(c["reference_year"])
    dw = ee.ImageCollection(lab["dynamic_world"]).filterBounds(geom).filterDate(f"{ry}-01-01", f"{ry + 1}-01-01")
    dwmap = MC.class_mapping(lab["dynamic_world_map"])

    def match(i):
        label = i.select("label")
        return label.remap(list(dwmap), list(dwmap.values())).unmask(-1).eq(wc).updateMask(label.mask()).rename("match")
    return dw.map(match).mean().rename("frequency"), dw.size()


def reference_labels(ee, geom, fallback: Sequence[int] = ()):
    """Class image (0–4): WorldCover's class where Dynamic World agrees often enough; for `fallback` classes, WorldCover's
    class alone. Masked elsewhere. Returns (labels, Dynamic World image count)."""
    lab = cfg()["labels"]
    wc = worldcover5(ee)
    freq, n = dw_agreement_frequency(ee, geom, wc)
    keep = freq.gte(float(lab["dw_min_agreement_frequency"]))
    if fallback:
        keep = keep.unmask(0).Or(wc.remap(list(fallback), [1] * len(fallback)).unmask(0))
    # Water labels only on permanent water: JRC Global Surface Water occurrence above the threshold (seasonal ponds and
    # wet fields are dropped). Pixels without a JRC value are not water labels.
    water_code = next(c.code for c in MC.lulc_classes() if c.key == "water")
    occurrence = ee.Image(lab["gsw"]).select("occurrence").unmask(0)
    keep = keep.And(wc.neq(water_code).Or(occurrence.gt(float(lab["water_min_occurrence"]))))
    return wc.updateMask(keep).rename("class").toInt(), n


def change_magnitude(ee, comp_year, comp_ref):
    """Euclidean change-vector magnitude of the median (p50) reflectance bands between two composites."""
    p50 = [f"{b}_p50" for b in cfg()["landsat"]["bands"]]
    d = comp_year.select(p50).subtract(comp_ref.select(p50))
    return d.multiply(d).reduce(ee.Reducer.sum()).sqrt().rename("cva")


def stable_threshold(ee, geom, mag):
    """min(max_magnitude, the area's stable_percentile-th percentile of the magnitude) — an ee.Number."""
    t = cfg()["transfer"]
    p = int(t["stable_percentile"])
    pct = mag.reduceRegion(ee.Reducer.percentile([p]), geometry=geom, scale=stats_scale(), maxPixels=1e10,
                           tileScale=TILE_SCALE).get("cva")
    return ee.Number(ee.Algorithms.If(pct, ee.Number(pct).min(float(t["max_magnitude"])), float(t["max_magnitude"])))


# ----------------------------------------------------------------------------- the model for one area and year
class Model:
    """Composite, labels, sample, forest and maps of one area and year — built lazily as one Earth Engine graph."""

    def __init__(self, geometry: dict[str, Any], year: int, training: Any = None, fallback: Sequence[int] = ()):
        self.ee = ee = _ee()
        c = cfg()
        self.geom = ee.Geometry(geometry)
        self.year = int(year)
        self.ref_year = int(c["reference_year"])
        self.scale = int(c["scale_m"])
        self.col, self.features = composite(ee, self.geom, self.year)
        self.labels, self.dw_images = reference_labels(ee, self.geom, fallback)
        self.transfer = self.year != self.ref_year and training is None
        self.threshold = None
        self.stable = None
        if self.transfer:
            _ref_col, ref = composite(ee, self.geom, self.ref_year)
            mag = change_magnitude(ee, self.features, ref)
            self.threshold = stable_threshold(ee, self.geom, mag)
            self.stable = mag.lte(self.threshold)
            self.labels = self.labels.updateMask(self.stable)
        # Hand-labelled benchmark points (an ee.FeatureCollection with a 'class' property) replace the reference sample.
        self.benchmark = training is not None
        self.sample = self._sample(training)
        rf = c["classifier"]
        names = feature_names()

        def forest(mode: str):
            return (ee.Classifier.smileRandomForest(numberOfTrees=int(rf["trees"]), seed=int(rf["seed"]))
                    .setOutputMode(mode).train(self.sample, "class", names))
        self.cls = self.features.classify(forest("CLASSIFICATION")).rename("class").toInt()
        # Share of the trees' votes for the winning class, whatever order the forest keeps its classes in.
        self.confidence = (self.features.classify(forest("MULTIPROBABILITY"))
                           .arrayReduce(ee.Reducer.max(), [0]).arrayGet([0]).rename("confidence"))

    def _sample(self, training: Any):
        ee, c = self.ee, cfg()
        lab = c["labels"]
        if training is not None:
            prop = c["benchmark"]["class_property"]
            return self.features.sampleRegions(collection=training.select([prop]).map(lambda f: f.set("class", ee.Number(f.get(prop)).int())),
                                               properties=["class"], scale=self.scale, tileScale=TILE_SCALE)
        codes = [k.code for k in MC.lulc_classes()]
        return self.features.addBands(self.labels).stratifiedSample(
            numPoints=int(lab["points_per_class"]), classBand="class", region=self.geom, scale=self.scale, seed=int(lab["seed"]),
            classValues=codes, classPoints=[int(lab["points_per_class"])] * len(codes), dropNulls=True, tileScale=TILE_SCALE,
            geometries=False)


# ----------------------------------------------------------------------------- measurements (raw sums)
def _rr(geom) -> dict[str, Any]:
    return dict(geometry=geom, scale=stats_scale(), maxPixels=1e10, tileScale=TILE_SCALE)


def precheck(geometry: dict[str, Any], year: int) -> dict[str, Any]:
    """Stage 1 (cheap): the year's Landsat scenes, Dynamic World images, and the consensus-label area per class (ONE grouped
    reduction; group no_reference() = no label, so the groups sum to the area). One Earth Engine request."""
    provider.initialize()
    ee = _ee()
    geom = ee.Geometry(geometry)
    col = scenes(ee, geom, year)
    labels, dw_images = reference_labels(ee, geom)
    area = ee.Image.pixelArea().divide(1e6).rename("km2")
    req = ee.Dictionary({
        "scenes": col.size(), "spacecraft": col.aggregate_histogram("SPACECRAFT_ID"), "dw_images": dw_images,
        "label_km2": area.addBands(labels.unmask(no_reference())).reduceRegion(ee.Reducer.sum().group(1, "class"), **_rr(geom)),
    })
    with EETimer("lulc")("lulc_precheck [getInfo]"):
        return req.getInfo()


def measure(geometry: dict[str, Any], year: int, training: Any = None, validation: Any = None,
            fallback: Sequence[int] = ()) -> dict[str, Any]:
    """Stage 2: train the forest and measure the map in ONE grouped reduction over (map class × WorldCover class) pairs:
    [km², low-confidence km², confidence × km², stable km²]. Benchmark mode adds the error matrix of independent points."""
    provider.initialize()
    m = Model(geometry, year, training, fallback)
    ee = m.ee
    k1 = n_classes() + 1
    area = ee.Image.pixelArea().divide(1e6).rename("km2")
    low = float(cfg()["confidence"]["low"])
    stable = area.updateMask(m.stable).unmask(0) if m.transfer else ee.Image.constant(0).toFloat()
    pair = m.cls.multiply(k1).add(worldcover5(ee).unmask(no_reference())).rename("pair")
    pairs = ee.Image.cat([area, area.updateMask(m.confidence.lt(low)).unmask(0).rename("low_km2"),
                          m.confidence.multiply(area).rename("conf_x_km2"), stable.rename("stable_km2"), pair]
                         ).reduceRegion(ee.Reducer.sum().repeat(4).group(4, "pair"), **_rr(m.geom))
    req: dict[str, Any] = {"sample": m.sample.aggregate_histogram("class"), "pairs": pairs}
    if m.transfer:
        req["threshold"] = m.threshold
    if validation is not None:
        prop = cfg()["benchmark"]["class_property"]
        # The mapped class is renamed so it cannot overwrite the points' own "class" property.
        tested = m.cls.rename("predicted").sampleRegions(collection=validation, properties=[prop], scale=m.scale, tileScale=TILE_SCALE)
        req["validation"] = tested.errorMatrix(prop, "predicted", list(range(n_classes()))).array()
    with EETimer("lulc")("lulc_measure [getInfo]"):
        return ee.Dictionary(req).getInfo()


def transitions(geometry: dict[str, Any], from_year: int, to_year: int, fallback_from: Sequence[int] = (),
                fallback_to: Sequence[int] = ()) -> dict[str, Any]:
    """Area (km²) of every from-class → to-class pair between two years' maps (one grouped reduction)."""
    provider.initialize()
    a, b = Model(geometry, from_year, fallback=fallback_from), Model(geometry, to_year, fallback=fallback_to)
    ee = a.ee
    pair = a.cls.multiply(n_classes()).add(b.cls).rename("pair")
    req = ee.Image.pixelArea().divide(1e6).addBands(pair).reduceRegion(ee.Reducer.sum().group(1, "pair"), **_rr(a.geom))
    with EETimer("lulc")("lulc_transitions [getInfo]"):
        return req.getInfo()


def validation_points(geometry: dict[str, Any], year: int, per_class: int, seed: int, fallback: Sequence[int] = ()) -> list[dict[str, Any]]:
    """Stratified random points of the year's map (equal number per mapped class, the usual design for an accuracy
    assessment): [{lon, lat, map_class}]. One Earth Engine request."""
    provider.initialize()
    m = Model(geometry, year, fallback=fallback)
    codes = [k.code for k in MC.lulc_classes()]
    fc = m.cls.stratifiedSample(numPoints=per_class, classBand="class", region=m.geom, scale=m.scale, seed=seed,
                                classValues=codes, classPoints=[per_class] * len(codes), geometries=True, tileScale=TILE_SCALE)
    with EETimer("lulc")("lulc_validation_points [getInfo]"):
        feats = fc.getInfo()["features"]
    return [{"lon": f["geometry"]["coordinates"][0], "lat": f["geometry"]["coordinates"][1], "map_class": int(f["properties"]["class"])}
            for f in feats]


def asset_exists(asset_id: str) -> bool:
    provider.initialize()
    try:
        _ee().data.getAsset(asset_id)
        return True
    except Exception:  # noqa: BLE001 — missing asset or no permission: benchmark mode is off
        return False


# ----------------------------------------------------------------------------- map tiles
def layer_image(layer: str, geometry: dict[str, Any], year: int, to_year: int | None = None, training: Any = None,
                fallback: Sequence[int] = (), fallback_to: Sequence[int] = ()):
    classes = MC.lulc_classes()
    palette = [c.color.lstrip("#") for c in classes]
    if layer == "lulc":
        return Model(geometry, year, training, fallback).cls.visualize(min=0, max=len(classes) - 1, palette=palette)
    if layer == "confidence":
        pal = [p.lstrip("#") for p in cfg()["confidence"]["palette"]]
        return Model(geometry, year, training, fallback).confidence.visualize(min=1.0 / len(classes), max=1.0, palette=pal)
    if layer == "change" and to_year is not None:
        a, b = Model(geometry, year, fallback=fallback).cls, Model(geometry, to_year, fallback=fallback_to).cls
        return b.updateMask(a.neq(b)).visualize(min=0, max=len(classes) - 1, palette=palette)   # changed pixels, new class
    raise EarthEngineError("unknown_layer", f"Unknown land-cover layer {layer!r}.")


def mapid_key(aid: str, layer: str, year: int, to_year: int | None, version: str) -> tuple:
    return (aid, f"lulc:{layer}:{to_year}:{version}", year)


def tile_url(aid: str, layer: str, year: int, geometry: dict[str, Any], version: str, to_year: int | None = None,
             training_loader: Callable[[], Any] | None = None, fallback: Sequence[int] = (), fallback_to: Sequence[int] = ()) -> str:
    """Tile template (map ID cached; one build per layer at a time)."""
    key = mapid_key(aid, layer, year, to_year, version)
    cached = provider.cached_mapid(key)
    if cached:
        return cached
    with provider.mapid_lock(key):
        cached = provider.cached_mapid(key)
        if cached:
            return cached
        provider.initialize()
        training = training_loader() if training_loader else None
        img = layer_image(layer, geometry, year, to_year, training, fallback, fallback_to)
        url = _ee().data.getMapId({"image": img})["tile_fetcher"].url_format
        provider.store_mapid(key, url)
        return url
