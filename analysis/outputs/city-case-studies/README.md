# City land-cover case studies — archival outputs

This folder is the **kept record** of each featured city's land-cover case study, exactly as
`backend/scripts/export_city_case_studies.py` wrote it from that city's stored maps (method `lulc-2-0cb98b44`,
exported 2026-11-28). The files are kept unchanged so the results can be reproduced and audited. Do not edit them
by hand. A new export replaces them.

| Folder | Area | Published on the site? | Status |
|---|---|---|---|
| `noida/` | Noida (Gautam Buddh Nagar), `noida-urban` | yes | published case study |
| `delhi/` | National Capital Territory of Delhi, `delhi-urban` | **no, withheld** | under review |
| `ghaziabad/` | Ghaziabad, `ghaziabad-urban` | **no, withheld** | under review |

Publication is decided only by `shared/published.json`. A withheld area is hidden from the site: no card, no
search result, 404 from the API, "Analysis under review" on its routes. Its files are also left out of every
production build (`frontend/vite.config.ts`).

## Withheld results are not validated

The Delhi and Ghaziabad files are **not independently validated** and are **not published findings**. Do not cite or
reuse them as results. In particular:

- **No accuracy assessment.** The only quality figure, "agreement" (71–81 %), compares each map with ESA WorldCover
  2021. The training labels also come from WorldCover 2021, so agreement is not independent of the method and is not
  accuracy. No ground-truth or hand-labelled validation points have been collected for these areas.
- **Implausible results found in review.** The scientific audit (`docs/audits/lulc-ncr-audit.md`) found results that
  are not credible. Ghaziabad shows a built-up *decrease* (−6.0 km²) alongside a +46.1 km² cropland increase, and
  the series are not monotonic. The likely cause is the method confusing cropland, bare ground and built-up land. The
  audit is why both areas are withheld.
- **Draft text.** `delhi/case-study.json` is marked `"draft": true`; its explanatory text was never reviewed.

They stay here only as the reproducibility record of what the method produced. They will be published again only
after a validated review (`shared/published.json` set to `true`, with a new export).

## Provenance and redistribution

Each file contains derived statistics only: class areas, change tables, agreement figures, a boundary name and text.
It contains no source imagery and no boundary geometry. The inputs and their terms:

| Input | Used for | Terms |
|---|---|---|
| USGS Landsat 8 Collection 2 (via Google Earth Engine) | the classified imagery | public domain, no restrictions on use or redistribution; credit the USGS as the source |
| ESA WorldCover 10 m v200 (2021) | training labels, agreement | CC BY 4.0 — "© ESA WorldCover project / contains modified Copernicus Sentinel data (2021) processed by ESA WorldCover consortium" |
| Google Dynamic World V1 | label consensus | CC BY 4.0 — "produced for the Dynamic World Project by Google in partnership with National Geographic Society and the World Resources Institute"; contains modified Copernicus Sentinel data |
| JRC Global Surface Water | water labels | Copernicus programme, free of charge without restriction of use; acknowledgement required ("Source: EC JRC/Google") |
| FAO GAUL 2025 (levels 1–2) | study boundaries and areas | CC BY 4.0; FAO states GAUL is not an authoritative representation of administrative boundaries |
| EOxCloudless / Sentinel-2 cloudless 2025 (EOX) | `thumbnail_url` only — a link to one map tile; no image is stored in the file | CC BY-NC-SA 4.0 (2018–2025 layers): non-commercial use, with "EOxCloudless by EOX IT Services GmbH (Contains modified Copernicus Sentinel data 2025)"; commercial use needs an EOX licence |

Redistributing these derived files is compatible with all of these terms, provided the attributions above go with
them. The one non-commercial term is the EOX tile that `thumbnail_url` points at: the tile is linked, not copied, and
it may be shown only for non-commercial use. That compatibility is a reading of the publishers' stated terms, not
legal advice.
