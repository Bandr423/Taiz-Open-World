# TAIZ GEO DATA INTEGRATION AUDIT REPORT

**Project:** TAIZ GTA — Open World Yemen (Phase 1)  
**Audit Date:** 2026-12-29  
**Audit Scope:** Verification of the 5 requested geographic datasets against the Taiz pilot region (`Origin: 44.011° E, 13.553° N`, `BBox: West 44.004, East 44.018, South 13.550, North 13.564`).

---

## 1. Inventory & File Presence Check

| Requested Source File | Status in Repository | Location Found / Expected | Format & Notes |
| :--- | :--- | :--- | :--- |
| `taiz_elevation_grid.csv` | **PRESENT** | `public/assets/aistudio/taiz_elevation_grid_ec7e980a.csv` | 1,682 lines (header + 1,681 grid samples) |
| `taiz_elevation_grid.json` | **PRESENT** | `public/assets/aistudio/taiz_elevation_grid_0dea9afd.json` | 1,681 JSON records (duplicate of CSV grid) |
| `taiz_roads.geojson` | **MISSING** | Expected in `data/source/taiz_roads.geojson` | Not found anywhere in repository |
| `planet_44.011_13.553_4a27cdf1.osm.geojson` | **MISSING** | Expected in `data/source/planet_44.011_13.553_4a27cdf1.osm.geojson` | Not found anywhere in repository |
| `taiz_roads_elevated.geojson` | **MISSING** | Expected in `data/source/taiz_roads_elevated.geojson` | Not found anywhere in repository |

> **Strict Integrity Note:** Original files in `public/assets/aistudio/` were inspected read-only and remain completely unmodified. No mock roads, buildings, landmarks, or elevation values were invented for missing files.

---

## 2. Elevation Data Audit (CSV vs. JSON)

### 2.1 Schema & Grid Completeness
- **CSV Columns:** `row, col, latitude, longitude, elevation_m`
- **JSON Fields:** `row, col, latitude, longitude, elevation_m`
- **Grid Dimensions:** `41 rows × 41 cols = 1,681` total elevation points (`row` 0..40, `col` 0..40). Completeness check passed (`100%`).
- **Spatial Coverage:**
  - Latitude: `13.5500° N` (`row 0`) to `13.6500° N` (`row 40`), uniform step `Δlat = 0.0025°` (`~278.3 m`).
  - Longitude: `43.9500° E` (`col 0`) to `44.0500° E` (`col 40`), uniform step `Δlon = 0.0025°` (`~270.6 m` at `13.553° N`).
- **Elevation Range (Full Grid):** `1,037 m` to `2,146 m` above sea level.

### 2.2 Overlap with Pilot Region (`44.004..44.018`, `13.550..13.564`)
- **Coverage Status:** **100% Inside DEM Bounds.**
  - Pilot West `44.004` is well inside `[43.95, 44.05]`.
  - Pilot East `44.018` is well inside `[43.95, 44.05]`.
  - Pilot South `13.550` sits directly on the southern DEM boundary (`row 0`, `lat = 13.550`). Any road/building extending south of `13.550` will trigger an explicit out-of-DEM status rather than fabricated elevation.
  - Pilot North `13.564` is well inside `[13.55, 13.65]`.
- **Pilot Direct Grid Samples:** `36` direct DEM grid vertices fall inside `[44.004..44.018] × [13.550..13.564]`, spanning elevations from **`1,482 m`** (northern valley floor) to **`2,139 m`** (southern Jabal Sabir slope).
- **Metric Dimensions of Pilot BBox (around `44.011° E, 13.553° N`):**
  - East-West Span (`0.014°`): `~1,515.1 m` (`x ∈ [-757.5 m, +757.5 m]`)
  - North-South Span (`0.014°`): `~1,558.5 m` (`z ∈ [-1,224.5 m, +334.0 m]`)

### 2.3 Primary Source Selection
- **Selected Production DEM Source:** `taiz_elevation_grid_ec7e980a.csv` (`CSV` primary per project specification).
- **Redundancy Prevention:** `taiz_elevation_grid_0dea9afd.json` contains the identical 41×41 grid and is **excluded** from runtime production loading so only one authoritative elevation source is loaded into memory.

---

## 3. Road & OSM GeoJSON Comparison & Readiness

Because `taiz_roads.geojson`, `planet_44.011_13.553_4a27cdf1.osm.geojson`, and `taiz_roads_elevated.geojson` are not present in the repository yet, empirical feature counts cannot be computed prior to upload. The GIS layer is engineered to enforce the following audited ingestion rules as soon as files are placed in `data/source/` or imported via the GIS loader UI:

1. **Deduplication & Priority:**
   - `taiz_roads.geojson` and `planet_44.011_13.553_4a27cdf1.osm.geojson` are parsed via `GeoJSONLoader` and normalized by OSM `id` / `@id` and normalized centerline geometry hash in `RoadProcessor` to prevent duplicate road meshes.
   - OSM tags preserved: `highway`, `name`, `name:ar`, `oneway`, `surface`, `lanes`.
2. **Elevated Road Z Integration (`taiz_roads_elevated.geojson`):**
   - Treated explicitly as **interpolated elevation data (`elevationSource: 'interpolated_geojson'`)**, never claimed as survey-grade engineering height.
   - Matched to road centerlines; vertices without elevated Z fall back cleanly to bilinear CSV DEM sampling (`elevationSource: 'dem'`).
3. **Buildings & POIs (`planet_44.011_13.553_4a27cdf1.osm.geojson`):**
   - `Polygon` and `MultiPolygon` features with `building` tags are extracted in `BuildingProcessor`. Where explicit `height` or `building:levels` tags are absent, estimated heights are explicitly flagged with `isEstimatedHeight: true`.
   - Named amenities, shops, mosques, hospitals, schools, and fuel stations are extracted by `POIProcessor` and mapped to the HUD minimap and world markers.

---

## 4. Coordinate Conversion & Local Axis Decisions

- **Geographic Origin:** `Longitude = 44.011°`, `Latitude = 13.553°`.
- **Local Tangent Approximation:**
  - `x = (longitude - 44.011) * 111320 * Math.cos(13.553 * Math.PI / 180)`
  - `z = -(latitude - 13.553) * 111320` (Three.js `-Z` = North, `+Z` = South, `+X` = East)
- **Vertical Origin Reference (`Y = 0`):**
  - Anchored to the bilinearly interpolated CSV DEM elevation at `(44.011, 13.553)` (`localY = elevation_m - originElevationMeters`), avoiding floating-point precision jitter at ~1,500–2,100 m altitude.

---

## 5. Required User Action for Full GeoJSON Rendering

To render real Taiz streets, building footprints, and POIs inside the GIS Pilot World, place the three GeoJSON files at:
- `data/source/taiz_roads.geojson`
- `data/source/planet_44.011_13.553_4a27cdf1.osm.geojson`
- `data/source/taiz_roads_elevated.geojson`

Alternatively, use the **Load GeoJSON** action inside the GIS Debug HUD to select those files directly in the browser without modifying source files.
