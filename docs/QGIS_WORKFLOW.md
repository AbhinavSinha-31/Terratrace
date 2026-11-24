# Hand-labelling land cover in QGIS (benchmark mode)

TerraTrace's land-cover maps are trained on, and compared with, other global maps, so on their own they only report
*agreement with reference maps*. This workflow produces independent, hand-labelled points. When they are uploaded as
Earth Engine assets, the backend switches that area and year to **benchmark mode**: the forest is trained on your
training points and tested on your validation points, and the result reports **true accuracy** (overall accuracy,
kappa, producer's and user's accuracy per class).

Earth Engine project: **`terratrace-509821`**. Asset folder: `projects/terratrace-509821/assets/benchmark`.

## 0. The kit

`analysis/outputs/labelling/noida_ghaziabad_labelling_kit.gpkg` (made by `backend/scripts/export_labelling_kit.py`):

| Layer | What it is | What you do |
|---|---|---|
| `study_area` | Noida–Ghaziabad outline | Nothing |
| `training_2015`, `training_2025` | Empty point layers, field `class` (0–4) | Add training points |
| `validation_2015`, `validation_2025` | 50 random points per mapped class and year, field `class` empty | Label every point |
| `validation_key` | Which class TerraTrace mapped at each validation point | **Do not open while labelling** |
| `classes` | Class codes and what to label as each | Keep it open as a reference |

Classes (`class` field):

| Code | Class | Label as |
|---|---|---|
| 0 | Water | Open water most of the year: rivers, lakes, reservoirs, canals. Not seasonal ponds or wet fields. |
| 1 | Built-up | Buildings, roads, paved surfaces, industrial yards, dense settlements. |
| 2 | Tree cover | Tree canopy: woods, orchards, plantations, parks with closed canopy. |
| 3 | Cropland | Cultivated fields, including fields that are bare between seasons. |
| 4 | Open land (grass, shrub, bare) | Grass, shrub, bare soil, sand, construction sites, cleared plots that are not cropped. |

Label what the pixel was **in that year** (2015 or 2025), at Landsat's 30 m scale: the class that covers most of a
30 × 30 m square around the point.

## 1. Install

1. Install **QGIS 3.44 or newer** from <https://qgis.org> (the standalone installer is fine).
2. *Plugins → Manage and Install Plugins…* → search **Google Earth Engine** → *Install Plugin*.
3. Restart QGIS. On first use the plugin opens a browser window: sign in with the Google account that has access to
   project `terratrace-509821` and allow access.
4. Optional, for high-resolution imagery: *Plugins → Manage and Install Plugins…* → **QuickMapServices** → then
   *Web → QuickMapServices → Settings → More services → Get contributed pack*, and add *Google Satellite* or
   *Esri World Imagery*. These show current imagery; for 2015, compare with the Landsat composite below and, where
   available, Google Earth Pro's historical imagery.

## 2. Open the kit

*Layer → Add Layer → Add Vector Layer…* → choose the `.gpkg` → select all layers except `validation_key` → *Add*.
The `class` field shows a drop-down with the five classes (the GeoPackage stores them as a value list).

## 3. Load the Landsat composite

*Plugins → Python Console* → *Show Editor* → paste the script below → *Run Script*. It builds the same annual Landsat
8/9 composite the backend trains on (backend/config.toml `[lulc.landsat]`) and adds true-colour, false-colour and NDVI
layers for both years, plus WorldCover 2021 for reference (switched off).

```python
# TerraTrace — Landsat 8/9 annual composite for labelling (same masking and percentiles as backend/config.toml [lulc.landsat])
import ee
from ee_plugin import Map

ee.Initialize(project="terratrace-509821")

# Bounding box of Noida–Ghaziabad (the exact outline is the kit's study_area layer).
GEOM = ee.Geometry.Rectangle([77.15, 28.05, 77.80, 28.95])
BANDS = ["SR_B2", "SR_B3", "SR_B4", "SR_B5", "SR_B6", "SR_B7"]


def prepare(img):
    qa = img.select("QA_PIXEL")
    mask = img.select("QA_RADSAT").eq(0)
    for bit in (1, 2, 3, 4, 5):                      # dilated cloud, cirrus, cloud, shadow, snow
        mask = mask.And(qa.bitwiseAnd(1 << bit).eq(0))
    sr = img.select(BANDS).multiply(0.0000275).add(-0.2)
    return sr.addBands(sr.normalizedDifference(["SR_B5", "SR_B4"]).rename("NDVI")).updateMask(mask)


def composite(year):
    col = None
    for c in ("LANDSAT/LC08/C02/T1_L2", "LANDSAT/LC09/C02/T1_L2"):
        ic = (ee.ImageCollection(c).filterBounds(GEOM).filterDate(f"{year}-01-01", f"{year + 1}-01-01")
              .filter(ee.Filter.lt("CLOUD_COVER", 70)))
        col = ic if col is None else col.merge(ic)
    return col.map(prepare).median().clip(GEOM)


for year in (2015, 2025):
    img = composite(year)
    Map.addLayer(img, {"bands": ["SR_B4", "SR_B3", "SR_B2"], "min": 0.0, "max": 0.25}, f"Landsat {year} true colour")
    Map.addLayer(img, {"bands": ["SR_B5", "SR_B6", "SR_B4"], "min": 0.0, "max": 0.4}, f"Landsat {year} false colour", False)
    Map.addLayer(img.select("NDVI"), {"min": 0, "max": 0.8, "palette": ["#8c510a", "#f6e8c3", "#1b7837"]}, f"NDVI {year}", False)

Map.addLayer(ee.ImageCollection("ESA/WorldCover/v200").first(), {}, "ESA WorldCover 2021 (reference only)", False)
Map.centerObject(GEOM, 11)
```

False colour (NIR–SWIR–red) shows vegetation bright green, built-up purple-grey, water dark blue, bare soil pink-brown.

## 4. Label

**Validation points (do these first, and blind).** For each layer `validation_2015` / `validation_2025`:
1. Select the layer → *Toggle Editing* (pencil).
2. *Open Attribute Table* → *Switch to form view* (bottom right), or use the *Identify* tool on each point.
3. Zoom to the point (attribute table: right-click → *Zoom to feature*), look at it in the composite of **that year**
   and in high-resolution imagery, and set `class`. Use `note` for doubts ("mixed pixel", "cloud").
4. Label every point. Do not open `validation_key` and do not move points.
5. *Save Layer Edits* often.

**Training points.** For `training_2015` / `training_2025`: *Toggle Editing* → *Add Point Feature* → click a clear,
homogeneous spot → choose `class`. Aim for **at least 100 points per class per year**, spread across the whole area
(not clustered in one neighbourhood), and keep them away from the validation points.

Tips: label the centre of a homogeneous patch, not an edge; if you cannot decide, leave `class` empty and write a
note — an empty point is ignored, a wrong one is not.

## 5. Export each labelled layer as a zipped shapefile

For each of `training_2015`, `validation_2015`, `training_2025`, `validation_2025`:
1. Right-click the layer → *Export → Save Features As…*
2. Format **ESRI Shapefile**, CRS **EPSG:4326**, file name e.g. `noida_ghaziabad_training_2025.shp`,
   keep only the fields `class` (and `point_id` for validation).
3. Zip the `.shp`, `.shx`, `.dbf` and `.prj` files together (Windows: select them → right-click →
   *Send to → Compressed (zipped) folder*).

## 6. Upload as Earth Engine assets

1. Open <https://code.earthengine.google.com> with the same Google account; choose project `terratrace-509821`.
2. Once only: *Assets* tab → *NEW → Folder* → `benchmark`.
3. *Assets → NEW → Shape files* → select the zip → **Asset ID** exactly:

   | File | Asset ID |
   |---|---|
   | training 2015 | `projects/terratrace-509821/assets/benchmark/noida_ghaziabad_training_2015` |
   | validation 2015 | `projects/terratrace-509821/assets/benchmark/noida_ghaziabad_validation_2015` |
   | training 2025 | `projects/terratrace-509821/assets/benchmark/noida_ghaziabad_training_2025` |
   | validation 2025 | `projects/terratrace-509821/assets/benchmark/noida_ghaziabad_validation_2025` |

4. Wait for the upload tasks to finish (*Tasks* tab).

## 7. Run the benchmark

When both assets of a year exist, the next run of that year's map for Noida–Ghaziabad uses them (the area id is mapped
to `noida_ghaziabad` in `backend/config.toml [lulc.benchmark.areas]`). Start it from the app's Land tab, or:

```
curl -X POST "http://127.0.0.1:8001/api/lulc/aoi-c465325affc4?year=2025"
```

The result then shows **Accuracy on independent validation points**: overall accuracy, kappa, and producer's / user's
accuracy per class, next to the agreement with WorldCover. The benchmark result is stored separately from the
reference-label map.
