# Land-cover audit: Delhi, Noida, Ghaziabad (method `lulc-2-0cb98b44`)

Audit date 2026-12-27, on branch `feature/lulc-any-city` (last commit `1416871`, with the uncommitted city split).

**This is a diagnosis only.** The classifier, training data, thresholds and configuration are unchanged, and no stored
result was regenerated or overwritten. Sources:

- The stored results in `backend/.cache/lulc/` (18 maps and 3 change tables, computed 2026-11-28).
- The method code: `backend/app/providers/earth_engine/lulc.py`, `backend/app/services/lulc.py` and
  `backend/config.toml [lulc]`.
- One read-only Earth Engine comparison, run serially in restricted mode. It rebuilt each stored map in memory and
  compared it with Dynamic World and ESA WorldCover 2020. It wrote nothing to the cache.
  - Its first step was a check: every rebuilt map reproduced the stored class areas to the stored rounding (all 18).
    The comparison is therefore against the same maps the site showed.

Delhi and Ghaziabad are hidden from the site while this audit stands (`shared/published.json`). Noida uses the same
method, so every finding below applies to it too.

**Status labels**

- **confirmed**: shown directly by the stored numbers, the code or the comparison.
- **likely**: the evidence points one way, but no independent ground truth was used.
- **unverified**: a plausible cause or figure that the evidence here cannot settle.

None of these maps has been checked against independent reference points, so no accuracy figure exists for them.
"Agreement" below is always agreement with another map.

## 1. Findings

| # | Finding | Status | Evidence |
|---|---|---|---|
| 1 | Built-up growth is barely detected. Dynamic World's built-up area grows +114 km² in Noida and +45 km² in Ghaziabad between 2018 and 2025; these maps show +16 km² and −13 km². | **likely** | §4. Dynamic World tends to give more built-up than other maps, so its *level* is not ground truth. Its *trend* from one consistent product is the comparison used here. Delhi agrees in trend: +29 km² (Dynamic World) vs +28 km² (this map). |
| 2 | Built-up land turns into cropland, open land and trees at a scale that is not physical. Of the land mapped built-up in 2014, 23 % (Noida 71.3 km², Ghaziabad 52.7 km²) and 16 % (Delhi 103.6 km²) is something else in 2025. Built-up→cropland alone is 19.8, 28.8 and 30.4 km². | **confirmed** (as an inconsistency of the maps); cause **likely** = classification instability (findings 3, 5, 6) | Transition tables, §3. Some demolition and greening is real, but not a sixth to a quarter of all built-up land in 11 years. |
| 3 | The "Open land (grass, shrub, bare)" class is not what the reference maps call open land. Its training labels cover only 12.7 km² (Noida), 3.7 km² (Ghaziabad) and 8.9 km² (Delhi), yet the maps give it 72–243 km². Dynamic World calls only 8–22 % of this map's open land open (2018–2025). Most of the rest it calls cropland or built-up. | **confirmed** | Stored `labels.consensus_km2`; comparison tables in §3 (column "Map open that ref calls cropland / built-up"). |
| 4 | Most cropland "change" is cropland and open land swapping. 2014→2025 open→cropland is 77.0 (Noida), 51.2 (Ghaziabad) and 65.2 km² (Delhi). Cropland→open is 73.6, 25.5 and 27.3 km². Ghaziabad's +46 km² of cropland is one step, 2016→2018 (cropland +53.7, open −36.2), and stays flat afterwards. | **confirmed** (the arithmetic) | Class areas by year and transitions, §3. |
| 5 | Each year is a full calendar-year composite (1 Jan–31 Dec; per-pixel 25th/50th/75th percentiles). The number of monsoon scenes (June–September) varies from 4 to 19 between years. | **confirmed** (code and scene dates) | `scenes()` uses `filterDate(f"{year}-01-01", f"{year+1}-01-01")`; scene counts per season in §3. |
| 5a | …and that seasonal mix causes the open↔cropland swings. | **unverified** | The counts do not line up. Noida has 14 monsoon scenes in 2016 and 4 in 2025, yet both years show low cropland. Dynamic World 2016 also shows much more open land than its later years (Noida 319 vs 46 km² in 2018), so part of the 2016 signal is in the imagery or the land itself, not only in this method. |
| 6 | No map is trained on its own year's labels. The labels are WorldCover 2021 + Dynamic World 2021, and 2021 is not a map year, so all six years use label transfer. The "stable pixel" threshold was the area's 60th percentile in all 18 runs (0.025–0.054, always below the 0.08 cap). So about 60 % of each area counts as "stable" by construction, however much really changed (stored stable shares 56.5–62.3 %). | **confirmed** | `training.transfer` in every stored year; `stable_threshold()`. |
| 6a | Label transfer carries 2021 classes back to years when the land was different. The 2014 Noida map has 69.7 km² of "built-up" that WorldCover 2021 calls cropland or open land. That is the reverse of urbanisation, and it inflates early built-up, which shrinks the measured growth (finding 1). | **likely** | Stored 2014 agreement matrix (rows = map, columns = WorldCover 2021): built-up row 39.4 km² cropland + 30.4 km² open. |
| 7 | Each year's Random Forest is trained independently, with no temporal rule (for example, that built-up rarely reverts). Gross change is about 5× net change: Noida 384 km² changed for 75 km² of net movement, Ghaziabad 258 for 48, Delhi 388 for 71. | **confirmed** (the numbers and the design); that most of the gross change is noise is **likely** | Change tables `changed_km2` vs the net change per class. |
| 8 | Ghaziabad's water class trained on WorldCover-only labels (fallback) with 34–122 points, below the 200-point minimum. | **confirmed** | Stored flags. Effect on the totals is small (water 2–4 km²). |
| 9 | Agreement (71–81 %) is not independent of the method: the training labels *are* WorldCover 2021 (where Dynamic World agrees), and agreement is measured against WorldCover 2021 for every year. | **confirmed** | `reference_labels()`, `agreement_from_pairs()`. The site already says "agreement, not accuracy". The circularity is the reason it cannot stand in for accuracy. |
| 10 | The km² tables are not sums of the 30 m map that is drawn. Statistics run at `stats_scale_m` = 90 m: the forest is evaluated on the 90 m grid of the reduction. Area per pixel = `ee.Image.pixelArea()` (true ground area per pixel, independent of projection). | **confirmed** (code) | `_rr()` passes `scale` but no `crs`. |
| 10a | The 90 m grid is Earth Engine's default WGS84 (EPSG:4326) grid. | **likely** | Inferred from Earth Engine's documented default (the first band, `pixelArea`, has the default WGS84 projection); not logged by the runs. |
| 11 | Three area figures for one polygon: the card (`validate_aoi`, spherical, 10 m-simplified polygon), Earth Engine's ellipsoidal area, and the classified area (sum of 90 m pixels). Delhi: 1,491.0 / 1,487.7 / 1,485.6 km². | **confirmed**, small (≤ 0.4 %) | `featured_investigations.json`, boundary script output, stored `classified_km2`. |
| 12 | The GAUL 2025 boundary of Gautam Buddh Nagar is about 10 % larger than the census-based district area, and Ghaziabad's official area could not be pinned down. | Delhi **confirmed** close; Noida **likely** gap; Ghaziabad **unverified** | §5. |

**What follows.** Findings 1–4, 6 and 7 together explain the implausible Ghaziabad result (built-up −6 km², cropland
+46 km²) and the weak built-up growth in all three cities. Nothing here points to a data or coding error that a small
fix would remove. The problems are in the design: one year's labels carried back across 11 years, independent
per-year forests, and an open-land class with almost no training area. This audit does not test any fix (it was
diagnosis only).

## 2. Method as run (all cities, all years)

| Item | Value | Source |
|---|---|---|
| Sensor | Landsat 8 OLI only, Collection 2 Level-2 Tier 1 (`LANDSAT/LC08/C02/T1_L2`); every stored scene is `LANDSAT_8` | `config.toml [lulc.landsat]`; stored `inputs.spacecraft` |
| Scene filter | scene `CLOUD_COVER` < 70 %; footprint intersects the area | `scenes()` |
| Cloud masking | per pixel: `QA_PIXEL` bits 1 (dilated cloud), 2 (cirrus), 3 (cloud), 4 (shadow), 5 (snow), and any saturated band (`QA_RADSAT` ≠ 0) | `_prepare()` |
| Composite | calendar year, per-pixel 25th/50th/75th percentiles of SR B2–B7, NDVI, NDBI, MNDWI (27 features) | `composite()` |
| Training labels | ESA WorldCover v200 (2021) class where Dynamic World's own label is the same class in ≥ 60 % of its 2021 images; water only where JRC GSW occurrence > 50 %; 300 points per class (fewer if not available), seed 42 | `reference_labels()`, `_sample()` |
| Label year vs map years | labels 2021; maps 2014, 2016, 2018, 2020, 2022, 2025 (all label transfer, finding 6) | `config.toml` |
| Classifier | `smileRandomForest`, retrained per area and year | `Model` |
| km² | sum of `ee.Image.pixelArea()` / 10⁶ over the map's classes, `reduceRegion(scale=90)` without `crs` (finding 10) | `_rr()`, `measure()`, `transitions()` |

## 3. Per city and year

Generated from the stored results and the read-only comparison (scene dates are Landsat metadata). In the transition
tables, built-up→cropland and open→cropland are in bold.

Notes on the comparison rows:

- "Dynamic World <year> annual mode" is the most frequent Dynamic World label of each pixel in that calendar year,
  mapped to the 5 classes with the method's own table.
- Dynamic World starts in mid-2015, so 2014 has no Dynamic World row.
- The 2016 rows rest on Sentinel-2A only (24–99 images), so they are the least reliable.
- WorldCover v100 (2020) and v200 (2021) come from different algorithm versions. ESA says their difference is not
  change, so neither is used as a trend.


#### Noida (Gautam Buddh Nagar) (`noida-urban`)

| Year | Sensor (scenes) | Composite dates | Scenes Dec–Feb / Mar–May / Jun–Sep / Oct–Nov | Training labels | Transfer threshold / stable share | Fallback classes | km² grid |
|---|---|---|---|---|---|---|---|
| 2014 | L8 34 | 08 Jan – 26 Dec 2014 (calendar year) | 10 / 8 / 8 / 8 | WorldCover v200 2021 ∩ Dynamic World 2021 (≥ 60 % of 44 images); label transfer to 2014 | 0.0527 / 58.1 % | none | 90 m, `ee.Image.pixelArea()` |
| 2016 | L8 38 | 30 Jan – 31 Dec 2016 (calendar year) | 7 / 10 / 14 / 7 | WorldCover v200 2021 ∩ Dynamic World 2021 (≥ 60 % of 44 images); label transfer to 2016 | 0.0527 / 57.7 % | none | 90 m, `ee.Image.pixelArea()` |
| 2018 | L8 33 | 19 Jan – 21 Dec 2018 (calendar year) | 10 / 10 / 6 / 7 | WorldCover v200 2021 ∩ Dynamic World 2021 (≥ 60 % of 44 images); label transfer to 2018 | 0.0488 / 57.8 % | none | 90 m, `ee.Image.pixelArea()` |
| 2020 | L8 37 | 09 Jan – 26 Dec 2020 (calendar year) | 11 / 9 / 11 / 6 | WorldCover v200 2021 ∩ Dynamic World 2021 (≥ 60 % of 44 images); label transfer to 2020 | 0.0439 / 59.3 % | none | 90 m, `ee.Image.pixelArea()` |
| 2022 | L8 40 | 14 Jan – 16 Dec 2022 (calendar year) | 7 / 12 / 13 / 8 | WorldCover v200 2021 ∩ Dynamic World 2021 (≥ 60 % of 44 images); label transfer to 2022 | 0.042 / 60.6 % | none | 90 m, `ee.Image.pixelArea()` |
| 2025 | L8 33 | 22 Jan – 24 Dec 2025 (calendar year) | 10 / 11 / 4 / 8 | WorldCover v200 2021 ∩ Dynamic World 2021 (≥ 60 % of 44 images); label transfer to 2025 | 0.0527 / 57.4 % | none | 90 m, `ee.Image.pixelArea()` |

Class areas (km²) by year; classified area 1,415.0 km².

| Class | 2014 | 2016 | 2018 | 2020 | 2022 | 2025 |
|---|---:|---:|---:|---:|---:|---:|
| Water | 6.2 | 5.5 | 5.0 | 6.6 | 7.5 | 7.6 |
| Built-up | 306.9 | 348.4 | 335.9 | 334.0 | 343.8 | 351.8 |
| Trees | 51.8 | 63.4 | 64.8 | 57.0 | 61.3 | 80.1 |
| Cropland | 812.8 | 754.7 | 843.4 | 840.4 | 841.0 | 784.3 |
| Open (grass/shrub/bare) | 237.3 | 242.9 | 165.9 | 177.0 | 161.4 | 191.1 |

2014 → 2025 transitions (km²; rows = 2014 class, columns = 2025 class; diagonal = unchanged). Changed: 384.3 km² (27.2 %) of 1,415.0 km².

| 2014 \ 2025 | Water | Built-up | Trees | Cropland | Open (grass/shrub/bare) | 2014 total |
|---|---:|---:|---:|---:|---:|---:|
| **Water** | 4.4 | 0.5 | 0.8 | 0.3 | 0.3 | 6.2 |
| **Built-up** | 1.0 | 235.5 | 20.3 | **19.8** | 30.2 | 306.9 |
| **Trees** | 0.9 | 8.7 | 29.3 | 10.7 | 2.2 | 51.8 |
| **Cropland** | 0.7 | 42.3 | 19.5 | 676.7 | 73.6 | 812.8 |
| **Open (grass/shrub/bare)** | 0.7 | 64.7 | 10.1 | **77.0** | 84.8 | 237.3 |
| 2025 total | 7.6 | 351.8 | 80.1 | 784.3 | 191.1 | 1,415.0 |

Comparison with reference maps (agreement = share of the area where both maps give the same class; built-up and open-land totals in km², this map vs the reference).

| Year | Reference | Agreement | Built-up: map / ref | Cropland: map / ref | Open: map / ref | Map open that ref calls cropland / built-up |
|---|---|---:|---:|---:|---:|---:|
| 2014 | ESA WorldCover v200 (2021) — stored | 74.4 % | 306.9 / 272.8 | 812.8 / 890.7 | 237.3 / 176.6 | 103.0 / 41.5 |
| 2016 | ESA WorldCover v200 (2021) — stored | 72.6 % | 348.4 / 272.8 | 754.7 / 890.7 | 242.9 / 176.6 | 113.0 / 38.1 |
| 2016 | Dynamic World 2016 annual mode (24 images) | 68.3 % | 348.3 / 322.0 | 754.6 / 727.0 | 242.9 / 319.3 | 78.0 / 40.0 |
| 2018 | ESA WorldCover v200 (2021) — stored | 78.3 % | 335.9 / 272.8 | 843.4 / 890.7 | 165.9 / 176.6 | 46.4 / 34.3 |
| 2018 | Dynamic World 2018 annual mode (53 images) | 78.5 % | 335.8 / 383.8 | 843.3 / 937.3 | 165.9 / 45.8 | 77.3 / 58.0 |
| 2020 | ESA WorldCover v200 (2021) — stored | 80.5 % | 334.0 / 272.8 | 840.4 / 890.7 | 177.0 / 176.6 | 46.2 / 30.5 |
| 2020 | ESA WorldCover v100 (2020) | 80.4 % | 334.0 / 257.3 | 840.4 / 939.7 | 177.0 / 179.5 | 55.8 / 28.2 |
| 2020 | Dynamic World 2020 annual mode (54 images) | 78.1 % | 333.9 / 415.9 | 840.4 / 912.9 | 177.0 / 35.4 | 84.8 / 67.9 |
| 2022 | ESA WorldCover v200 (2021) — stored | 79.9 % | 343.8 / 272.8 | 841.0 / 890.7 | 161.4 / 176.6 | 39.7 / 30.1 |
| 2022 | Dynamic World 2022 annual mode (68 images) | 77.9 % | 343.7 / 428.3 | 840.9 / 914.6 | 161.4 / 20.7 | 75.9 / 72.1 |
| 2025 | ESA WorldCover v200 (2021) — stored | 76.0 % | 351.8 / 272.8 | 784.3 / 890.7 | 191.1 / 176.6 | 73.5 / 28.5 |
| 2025 | Dynamic World 2025 annual mode (52 images) | 75.2 % | 351.6 / 497.8 | 784.2 / 813.2 | 191.1 / 26.4 | 65.7 / 101.4 |

#### Ghaziabad (`ghaziabad-urban`)

| Year | Sensor (scenes) | Composite dates | Scenes Dec–Feb / Mar–May / Jun–Sep / Oct–Nov | Training labels | Transfer threshold / stable share | Fallback classes | km² grid |
|---|---|---|---|---|---|---|---|
| 2014 | L8 35 | 08 Jan – 26 Dec 2014 (calendar year) | 8 / 9 / 12 / 6 | WorldCover v200 2021 ∩ Dynamic World 2021 (≥ 60 % of 92 images); label transfer to 2014 | 0.0498 / 61.2 % | Water | 90 m, `ee.Image.pixelArea()` |
| 2016 | L8 39 | 05 Jan – 31 Dec 2016 (calendar year) | 9 / 11 / 12 / 7 | WorldCover v200 2021 ∩ Dynamic World 2021 (≥ 60 % of 92 images); label transfer to 2016 | 0.0537 / 60.3 % | Water | 90 m, `ee.Image.pixelArea()` |
| 2018 | L8 34 | 10 Jan – 28 Dec 2018 (calendar year) | 9 / 10 / 8 / 7 | WorldCover v200 2021 ∩ Dynamic World 2021 (≥ 60 % of 92 images); label transfer to 2018 | 0.042 / 61.5 % | Water | 90 m, `ee.Image.pixelArea()` |
| 2020 | L8 39 | 25 Jan – 26 Dec 2020 (calendar year) | 9 / 11 / 14 / 5 | WorldCover v200 2021 ∩ Dynamic World 2021 (≥ 60 % of 92 images); label transfer to 2020 | 0.0381 / 58.2 % | Water | 90 m, `ee.Image.pixelArea()` |
| 2022 | L8 38 | 30 Jan – 16 Dec 2022 (calendar year) | 6 / 12 / 12 / 8 | WorldCover v200 2021 ∩ Dynamic World 2021 (≥ 60 % of 92 images); label transfer to 2022 | 0.0342 / 59.9 % | Water | 90 m, `ee.Image.pixelArea()` |
| 2025 | L8 34 | 13 Jan – 24 Dec 2025 (calendar year) | 9 / 11 / 6 / 8 | WorldCover v200 2021 ∩ Dynamic World 2021 (≥ 60 % of 92 images); label transfer to 2025 | 0.04 / 59.9 % | Water | 90 m, `ee.Image.pixelArea()` |

Class areas (km²) by year; classified area 911.6 km².

| Class | 2014 | 2016 | 2018 | 2020 | 2022 | 2025 |
|---|---:|---:|---:|---:|---:|---:|
| Water | 2.5 | 2.5 | 2.5 | 2.2 | 4.1 | 4.0 |
| Built-up | 226.3 | 242.5 | 232.9 | 231.6 | 232.1 | 220.3 |
| Trees | 84.8 | 70.3 | 62.4 | 76.6 | 78.1 | 72.7 |
| Cropland | 479.3 | 480.2 | 533.9 | 525.3 | 525.5 | 525.4 |
| Open (grass/shrub/bare) | 118.9 | 116.1 | 79.9 | 75.9 | 71.9 | 89.4 |

2014 → 2025 transitions (km²; rows = 2014 class, columns = 2025 class; diagonal = unchanged). Changed: 257.6 km² (28.2 %) of 911.6 km².

| 2014 \ 2025 | Water | Built-up | Trees | Cropland | Open (grass/shrub/bare) | 2014 total |
|---|---:|---:|---:|---:|---:|---:|
| **Water** | 1.6 | 0.4 | 0.2 | 0.2 | 0.1 | 2.5 |
| **Built-up** | 0.6 | 173.6 | 4.9 | **28.8** | 18.5 | 226.3 |
| **Trees** | 0.8 | 4.1 | 34.1 | 44.6 | 1.2 | 84.8 |
| **Cropland** | 0.6 | 20.5 | 32.1 | 400.6 | 25.5 | 479.3 |
| **Open (grass/shrub/bare)** | 0.4 | 21.7 | 1.4 | **51.2** | 44.1 | 118.9 |
| 2025 total | 4.0 | 220.3 | 72.7 | 525.4 | 89.4 | 911.6 |

Comparison with reference maps (agreement = share of the area where both maps give the same class; built-up and open-land totals in km², this map vs the reference).

| Year | Reference | Agreement | Built-up: map / ref | Cropland: map / ref | Open: map / ref | Map open that ref calls cropland / built-up |
|---|---|---:|---:|---:|---:|---:|
| 2014 | ESA WorldCover v200 (2021) — stored | 73.1 % | 226.3 / 207.6 | 479.3 / 562.4 | 118.9 / 74.3 | 56.2 / 21.4 |
| 2016 | ESA WorldCover v200 (2021) — stored | 73.4 % | 242.5 / 207.6 | 480.2 / 562.4 | 116.1 / 74.3 | 55.2 / 20.7 |
| 2016 | Dynamic World 2016 annual mode (50 images) | 67.4 % | 242.5 / 244.5 | 480.2 / 409.9 | 116.1 / 84.4 | 44.7 / 21.5 |
| 2018 | ESA WorldCover v200 (2021) — stored | 77.9 % | 232.9 / 207.6 | 533.9 / 562.4 | 79.9 / 74.3 | 25.6 / 18.3 |
| 2018 | Dynamic World 2018 annual mode (106 images) | 75.4 % | 232.9 / 266.4 | 533.9 / 519.7 | 79.9 / 22.9 | 40.3 / 23.7 |
| 2020 | ESA WorldCover v200 (2021) — stored | 78.8 % | 231.6 / 207.6 | 525.3 / 562.4 | 75.9 / 74.3 | 20.8 / 17.5 |
| 2020 | ESA WorldCover v100 (2020) | 79.6 % | 231.6 / 190.5 | 525.3 / 612.0 | 75.9 / 71.4 | 25.3 / 15.4 |
| 2020 | Dynamic World 2020 annual mode (107 images) | 72.2 % | 231.6 / 280.8 | 525.3 / 474.0 | 75.9 / 15.2 | 37.4 / 28.5 |
| 2022 | ESA WorldCover v200 (2021) — stored | 78.5 % | 232.1 / 207.6 | 525.5 / 562.4 | 71.9 / 74.3 | 18.8 / 17.3 |
| 2022 | Dynamic World 2022 annual mode (134 images) | 77.0 % | 232.1 / 286.3 | 525.5 / 566.1 | 71.9 / 14.0 | 36.0 / 28.0 |
| 2025 | ESA WorldCover v200 (2021) — stored | 76.2 % | 220.3 / 207.6 | 525.4 / 562.4 | 89.4 / 74.3 | 33.3 / 23.2 |
| 2025 | Dynamic World 2025 annual mode (102 images) | 67.6 % | 220.2 / 311.3 | 525.4 / 425.9 | 89.3 / 13.7 | 35.7 / 43.2 |

#### Delhi (NCT) (`delhi-urban`)

| Year | Sensor (scenes) | Composite dates | Scenes Dec–Feb / Mar–May / Jun–Sep / Oct–Nov | Training labels | Transfer threshold / stable share | Fallback classes | km² grid |
|---|---|---|---|---|---|---|---|
| 2014 | L8 52 | 08 Jan – 26 Dec 2014 (calendar year) | 13 / 13 / 16 / 10 | WorldCover v200 2021 ∩ Dynamic World 2021 (≥ 60 % of 185 images); label transfer to 2014 | 0.041 / 60.8 % | none | 90 m, `ee.Image.pixelArea()` |
| 2016 | L8 57 | 05 Jan – 31 Dec 2016 (calendar year) | 12 / 16 / 18 / 11 | WorldCover v200 2021 ∩ Dynamic World 2021 (≥ 60 % of 185 images); label transfer to 2016 | 0.037 / 61.4 % | none | 90 m, `ee.Image.pixelArea()` |
| 2018 | L8 51 | 10 Jan – 28 Dec 2018 (calendar year) | 14 / 15 / 11 / 11 | WorldCover v200 2021 ∩ Dynamic World 2021 (≥ 60 % of 185 images); label transfer to 2018 | 0.0322 / 61.4 % | none | 90 m, `ee.Image.pixelArea()` |
| 2020 | L8 57 | 09 Jan – 26 Dec 2020 (calendar year) | 15 / 15 / 19 / 8 | WorldCover v200 2021 ∩ Dynamic World 2021 (≥ 60 % of 185 images); label transfer to 2020 | 0.0253 / 62.3 % | none | 90 m, `ee.Image.pixelArea()` |
| 2022 | L8 58 | 14 Jan – 16 Dec 2022 (calendar year) | 10 / 18 / 18 / 12 | WorldCover v200 2021 ∩ Dynamic World 2021 (≥ 60 % of 185 images); label transfer to 2022 | 0.0292 / 56.5 % | none | 90 m, `ee.Image.pixelArea()` |
| 2025 | L8 52 | 13 Jan – 24 Dec 2025 (calendar year) | 14 / 17 / 9 / 12 | WorldCover v200 2021 ∩ Dynamic World 2021 (≥ 60 % of 185 images); label transfer to 2025 | 0.0439 / 59.3 % | none | 90 m, `ee.Image.pixelArea()` |

Class areas (km²) by year; classified area 1,485.6 km².

| Class | 2014 | 2016 | 2018 | 2020 | 2022 | 2025 |
|---|---:|---:|---:|---:|---:|---:|
| Water | 10.9 | 10.4 | 10.6 | 14.2 | 14.2 | 17.0 |
| Built-up | 665.3 | 638.2 | 648.5 | 631.9 | 632.2 | 676.2 |
| Trees | 189.1 | 187.7 | 180.6 | 205.6 | 219.3 | 217.3 |
| Cropland | 390.0 | 444.5 | 444.0 | 480.3 | 471.2 | 416.2 |
| Open (grass/shrub/bare) | 230.4 | 204.8 | 201.9 | 153.5 | 148.7 | 158.9 |

2014 → 2025 transitions (km²; rows = 2014 class, columns = 2025 class; diagonal = unchanged). Changed: 388.2 km² (26.1 %) of 1,485.6 km².

| 2014 \ 2025 | Water | Built-up | Trees | Cropland | Open (grass/shrub/bare) | 2014 total |
|---|---:|---:|---:|---:|---:|---:|
| **Water** | 8.4 | 1.2 | 0.3 | 0.5 | 0.5 | 10.9 |
| **Built-up** | 2.3 | 561.6 | 29.0 | **30.4** | 41.9 | 665.3 |
| **Trees** | 2.4 | 27.6 | 138.5 | 13.1 | 7.5 | 189.1 |
| **Cropland** | 1.9 | 38.5 | 15.3 | 307.0 | 27.3 | 390.0 |
| **Open (grass/shrub/bare)** | 1.9 | 47.3 | 34.1 | **65.2** | 81.8 | 230.4 |
| 2025 total | 17.0 | 676.2 | 217.3 | 416.2 | 158.9 | 1,485.6 |

Comparison with reference maps (agreement = share of the area where both maps give the same class; built-up and open-land totals in km², this map vs the reference).

| Year | Reference | Agreement | Built-up: map / ref | Cropland: map / ref | Open: map / ref | Map open that ref calls cropland / built-up |
|---|---|---:|---:|---:|---:|---:|
| 2014 | ESA WorldCover v200 (2021) — stored | 71.3 % | 665.3 / 637.8 | 390.0 / 461.5 | 230.4 / 99.2 | 86.6 / 69.7 |
| 2016 | ESA WorldCover v200 (2021) — stored | 72.7 % | 638.2 / 637.8 | 444.5 / 461.5 | 204.8 / 99.2 | 54.3 / 79.9 |
| 2016 | Dynamic World 2016 annual mode (99 images) | 66.9 % | 638.2 / 738.5 | 444.4 / 358.5 | 204.8 / 222.0 | 42.7 / 73.2 |
| 2018 | ESA WorldCover v200 (2021) — stored | 73.4 % | 648.5 / 637.8 | 443.9 / 461.5 | 201.9 / 99.2 | 48.8 / 78.0 |
| 2018 | Dynamic World 2018 annual mode (214 images) | 73.4 % | 648.5 / 798.2 | 443.9 / 450.7 | 201.9 / 74.8 | 46.4 / 82.9 |
| 2020 | ESA WorldCover v200 (2021) — stored | 76.3 % | 631.9 / 637.8 | 480.3 / 461.5 | 153.5 / 99.2 | 28.5 / 68.6 |
| 2020 | ESA WorldCover v100 (2020) | 75.8 % | 631.9 / 626.3 | 480.3 / 501.6 | 153.5 / 133.6 | 27.9 / 67.7 |
| 2020 | Dynamic World 2020 annual mode (209 images) | 74.4 % | 631.9 / 817.5 | 480.2 / 432.9 | 153.5 / 63.5 | 28.2 / 79.9 |
| 2022 | ESA WorldCover v200 (2021) — stored | 74.2 % | 632.2 / 637.8 | 471.2 / 461.5 | 148.7 / 99.2 | 32.8 / 68.1 |
| 2022 | Dynamic World 2022 annual mode (278 images) | 72.9 % | 631.9 / 821.4 | 470.9 / 430.1 | 148.7 / 60.5 | 33.0 / 80.5 |
| 2025 | ESA WorldCover v200 (2021) — stored | 72.4 % | 676.2 / 637.8 | 416.2 / 461.5 | 158.9 / 99.2 | 40.7 / 68.1 |
| 2025 | Dynamic World 2025 annual mode (211 images) | 74.6 % | 676.0 / 826.7 | 415.7 / 383.9 | 158.9 / 50.7 | 28.4 / 87.0 |

## 4. Built-up trend against Dynamic World

Totals over the same pixels (km²). Dynamic World uses annual mode labels. Map = this method's stored map.

| City | 2016 DW / map | 2018 DW / map | 2020 DW / map | 2022 DW / map | 2025 DW / map | 2018→2025: DW / map |
|---|---:|---:|---:|---:|---:|---:|
| Noida | 322.0 / 348.3 | 383.8 / 335.8 | 415.9 / 333.9 | 428.3 / 343.7 | 497.8 / 351.6 | +114.0 / +15.8 |
| Ghaziabad | 244.5 / 242.5 | 266.4 / 232.9 | 280.8 / 231.6 | 286.3 / 232.1 | 311.3 / 220.2 | +44.9 / −12.7 |
| Delhi | 738.5 / 638.2 | 798.2 / 648.5 | 817.5 / 631.9 | 821.4 / 631.9 | 826.7 / 676.0 | +28.5 / +27.5 |

The 2016 column is left out of the trend because Dynamic World 2016 rests on few images. Dynamic World's built-up area
is higher than this map's in every city and year from 2018. Which level is right cannot be decided without independent
points (§6).

## 5. Boundaries: GAUL 2025 vs official areas

| Area | GAUL 2025 (Earth Engine, ellipsoidal) | Site card (spherical, simplified 10 m) | Classified (90 m pixels) | Official / published area | Gap (GAUL − official) | Status |
|---|---:|---:|---:|---|---:|---|
| Delhi (NCT; GAUL level 1) | 1,487.7 | 1,491.0 | 1,485.6 | 1,483 km², Economic Survey of Delhi (2014-15 to 2021-22), Govt. of NCT of Delhi | +4.7 km² (+0.3 %) | **confirmed** |
| Gautam Buddh Nagar (Noida; level 2) | 1,417.1 | 1,420.2 | 1,415.0 | 1,282 km² (Census 2011 figure as repeated by secondary sites; tehsils Dadri 578.97 + Gautam Buddha Nagar 333.07 + Jewar 369.96 = 1,282.0). Wikipedia gives 1,442 km², source unclear. geoBoundaries ADM2: about 1,189 km². | +135 km² (+10.5 %) vs 1,282 | **likely** gap; the census handbook itself was not read |
| Ghaziabad (level 2) | 912.9 | 915.0 | 911.6 | Sources disagree after Hapur district was split off (Sept 2011): 1,179 km² (IndiaStat, census-based), 1,273 km² (Wikipedia), 910 km² (UP Statistical Diary 2020, as cited by German Wikipedia; not seen directly), 777.9 km² (district website, "2011 census"; may be rural area only). geoBoundaries ADM2: about 961 km². | −266 to +3 km², depending on source | **unverified** |

GAUL 2025 is a harmonised global layer and does not follow state survey boundaries. For Noida, both a smaller census
figure and a much smaller geoBoundaries polygon suggest the GAUL polygon takes in land outside today's district. Each
city's km² are reported for the GAUL polygon. They should not be read as "the district's" totals until the boundary
is checked against an official district map.

## 6. What this audit did not do, and what would settle the open points

- **No accuracy assessment.** The QGIS labelling kit already exists (`backend/scripts/export_labelling_kit.py`,
  `[lulc.benchmark]`). Its benchmark areas list only the retired combined area (`aoi-c465325affc4`). Hand-labelled,
  stratified points for one or two years per city would turn findings 1, 2 and 6a from "likely" into measured
  accuracy.
- **No fix was tried.** Candidate changes for a future method version (not tested):
  - seasonal composites (for example, post-monsoon October–November and pre-monsoon March–May) instead of
    calendar-year percentiles;
  - a reference year that is also a map year;
  - training labels per year where the reference products exist (Dynamic World from 2016);
  - a rule that built-up does not revert;
  - merging "open" into cropland where its training area is tiny.
- **Official boundaries were not obtained.** The Census 2011 District Census Handbooks (Part A maps) and the
  Survey of India district boundaries would settle §5.

## 7. Reproducing the evidence

- Stored results: `backend/.cache/lulc/<area>-<year>-lulc-2-0cb98b44.json` and
  `<area>-2014-2025-change-lulc-2-0cb98b44.json` (local cache, not in git).
  - Year results: agreement matrices with rows = map and columns = WorldCover 2021.
  - Change table: `matrix_km2` with rows = 2014 class and columns = 2025 class, class order water, built-up, trees,
    cropland, open.
- The comparison rebuilds each map with the `Model` class in `backend/app/providers/earth_engine/lulc.py`, passing the
  stored fallback classes (`lulc.fallback_for`).
  - It cross-tabulates each map against `GOOGLE/DYNAMICWORLD/V1` (annual mode of `label`) or `ESA/WorldCover/v100`.
  - Both maps are remapped with `config.toml [lulc.labels.*_map]` and summed with `ee.Image.pixelArea()` on the same
    90 m reduction as the stored results.
  - One request at a time. Elapsed 3–65 s per request.
