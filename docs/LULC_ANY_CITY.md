# Any-city land use / land cover (LULC)

Branch `feature/lulc-any-city`. A land-cover map for any searched city or drawn area, computed in Google Earth Engine on
request, with every parameter in `backend/config.toml [lulc]`.

## What it produces

For an area and each of the years **2014, 2016, 2018, 2020, 2022 and 2025** (Landsat 8 only, so every year is made the same way):

| Output | How |
|---|---|
| Land-cover map (5 classes) | Map tiles (`getMapId`) of the trained Random Forest's class |
| Confidence map | Share of the forest's trees voting for the mapped class (0.2–1) |
| Change map | Pixels whose class differs between two mapped years, coloured by the new class |
| Class areas | km² and share of the classified area, per class |
| Change table | km² for every from-class → to-class pair, net change per class, the largest flows |
| Agreement with reference maps | Area-weighted agreement with ESA WorldCover 2021: overall and per class |
| Accuracy (benchmark mode only) | Overall accuracy, kappa, producer's / user's accuracy on independent hand-labelled points |

Classes (raster value = code): 0 Water, 1 Built-up, 2 Tree cover, 3 Cropland, 4 Open land (grass, shrub, bare).

## Method

1. **Area.** The searched place's OpenStreetMap outline (Nominatim `polygon_geojson`, simplified to ~100 m), or a drawn
   polygon. Limit 1–3,000 km² per run (`max_aoi_km2`); a larger area is refused with a message naming its size.
2. **Features.** All Landsat 8 Collection 2 Level-2 Tier 1 scenes of the year (scene cloud cover < 70 %; Landsat 9 is
   left out on purpose — it exists only from late 2021 and would give later years more observations than earlier ones),
   QA_PIXEL dilated-cloud / cirrus / cloud / shadow / snow and QA_RADSAT masked, USGS scale factors applied. Per pixel:
   the 25th, 50th and 75th percentiles of SR_B2–SR_B7, NDVI, NDBI and MNDWI (27 features). A year with fewer than 5
   scenes over the area is not mapped.
3. **Reference labels (2021).** Pixels where ESA WorldCover v200 (2021) and Dynamic World (2021: Dynamic World's
   own per-image label is that class in at least 60 % of the year's clear images) map the same class. Water is labelled
   only where JRC Global Surface Water occurrence exceeds 50 % (drops seasonal ponds and wet fields). A stratified,
   class-balanced sample of up to 300 points per class (seed 42). A class whose consensus labels cannot supply 200
   samples is trained on WorldCover-only labels instead, and the result says so.
4. **Every map year: label transfer.** None of the map years is 2021, so for each year the 2021 labels are kept only at
   low-change pixels: the change-vector magnitude of
   the median reflectance bands between the year and 2021 must be at most 0.08 and at most the area's own 60th
   percentile. A new forest is trained on that year's composite.
5. **Classifier.** `ee.Classifier.smileRandomForest(200, seed 42)`, trained per area and year.
6. **Agreement.** The map against WorldCover 2021 (same 5 classes) over every pixel both map, area-weighted on a 90 m
   grid, overall and per class. Reported as *agreement with reference maps*, never as accuracy: the labels came from the
   same maps, and WorldCover is a 2021 map, so for other years real change also lowers the figure.

   **How high can agreement be?** WorldCover is itself only about 75 % accurate (ESA's own validation of the 2021 map),
   and it describes 2021. A map that were exactly right on the ground would therefore still disagree with WorldCover on
   roughly a quarter of the area. Agreement of about 70 % is close to that ceiling — and it is still not accuracy, which
   needs independent ground-truth points (benchmark mode below).

## Real-city check (2025 maps)

Agreement is reported as it is; it is not a pass / fail test. Run on 2026-11-24 (method `lulc-1-ce685005`), one at a time:

| City | Area | Agreement with WorldCover | Run time | Opening the stored map |
|---|---|---|---|---|
| Noida–Ghaziabad | 2,335 km² | 74.8 % | 60 s | 31 ms |
| Gurugram | 384 km² | 69.1 % (water: WorldCover-only labels) | 29 s | 23 ms |
| Nairobi | 700 km² | 66.6 % | 18 s | 8 ms |

Per class, agreement is lowest for tree cover and open land (small, scattered patches) and, in Nairobi, for cropland:
much of what this map calls cropland there, WorldCover calls grass or shrub.

## Jobs, progress and cache

`POST /api/lulc/{aid}?year=Y` starts a background job on its own single worker (Earth Engine runs one job at a time;
in restricted mode the job runs with the longer quick-scan deadline). Two stages with real progress: (1) Landsat scenes
and reference labels, (2) training and measuring. A finished map is stored in `cache_dir/lulc/` keyed by area, year and
method version (a hash of `[lulc]`), and opens instantly for everyone afterwards. Failures are reported with a public
reason and not stored. Starting a map is rate-limited with the quick scan's group.

## API

| Route | |
|---|---|
| `GET /api/lulc-config` | Classes, colours, year range, area limits, agreement wording |
| `GET /api/lulc/{aid}?year=Y` | Stored map, PROCESSING with progress, a recent failure, or NOT_RUN (never computes) |
| `POST /api/lulc/{aid}?year=Y` | Start (or join) the job |
| `GET /api/lulc/{aid}/series` | Class areas, Landsat scene count and agreement of every year's stored map (read-only) |
| `GET`/`POST /api/lulc/{aid}/change?from=A&to=B` | Change table between two stored years |
| `GET /api/tiles/{aid}/lulc/{lulc\|confidence}/{year}/{z}/{x}/{y}` | Tiles of a stored map |
| `GET /api/tiles/{aid}/lulcchange/{from}/{to}/{z}/{x}/{y}` | Change tiles between two stored maps |

## Benchmark mode

When Earth Engine assets `{asset_root}/{area}_training_{year}` and `{area}_validation_{year}` both exist (hand-labelled
points with an integer `class` property, 0–4), the forest is trained on the training points and tested on the
validation points, and the result reports true accuracy. The labelling workflow is in `docs/QGIS_WORKFLOW.md`.

## Limits

- Agreement is not accuracy. Without benchmark points, nothing here is checked against ground truth.
- The consensus rule is strict: in a dense urban area some classes may get no labels at all, and the forest cannot map a
  class it never saw. Such classes are flagged.
- 30 m pixels; mixed pixels at class edges take one class.
- WorldCover and Dynamic World have their own errors; where both are wrong in the same way, the labels are wrong too.
