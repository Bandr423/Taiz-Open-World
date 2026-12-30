# TAIZ GTA — Phase 1 Test & Verification Report

**Suite:** `tests/phase1.test.ts` + TypeScript (`tsc --noEmit`) + Vite Production Build (`vite build`) + Live Dev Server Endpoint Checks

---

## 1. Automated Unit & Integration Test Results (`npx tsx tests/phase1.test.ts`)

| # | Test Case | Status | Verified Result |
|---|---|---|---|
| 1 | `CoordinateConverter` local tangent projection & inverse | PASS | Origin maps to `(0, 0)`; East `+X`, North `-Z`; round-trip error `< 1e-9°`; pilot box `1515.1 m × 1558.5 m` |
| 2 | `ElevationSampler` real `41×41` CSV DEM completeness | PASS | Loaded real CSV (`1,681` pts, `1037..2146 m`, origin `1986.44 m`); truncated CSV throws completeness error |
| 3 | `ElevationSampler` bilinear interpolation | PASS | Exact vertices match; interpolated origin `1986.44 m` bounded strictly by 4 surrounding grid cells `[1933, 2027]` and anchored at `localY = 0` |
| 4 | `ElevationSampler` out-of-DEM bounds protection | PASS | Coordinates outside DEM bounds return `{ inBounds: false, elevationM: null, localY: null, status: 'out_of_dem_bounds' }` |
| 5 | `GeoJSONLoader` validation & HTML guard | PASS | Rejects HTML fallback responses (`status: 'invalid'`), filters malformed features (`skipped=1`, `valid=1`) |
| 6 | `RoadProcessor` filtering, elevated Z merge & deduplication | PASS | Filters out-of-bounds roads, deduplicates overlapping IDs/geometries, matches `interpolated_geojson` Z with `dem` fallback |
| 7 | `BuildingProcessor` footprints & height transparency | PASS | Handles `Polygon` & `MultiPolygon`; `isEstimatedHeight: false` when tagged vs `true` when height/levels absent |
| 8 | `POIProcessor` real tag mapping & bounds filter | PASS | Maps OSM categories (`mosque`, etc.) inside pilot bounds and excludes outside features |
| 9 | `VehicleController` on real sloped DEM & rectangular bounds | PASS | Resolves pitch/roll/height over real interpolated CSV terrain and bounces velocity at pilot `worldBounds` edge |
| 10 | `TerrainBuilder`, empty `RoadBuilder` & `BuildingBuilder` | PASS | `41×41` terrain mesh (`3,200` tris); `0` road meshes when input empty (no fabricated roads); building AABBs + clean `.dispose()` |

**Overall Automated Suite:** `10 / 10 PASSED` (Note: Tests 5–8 use explicitly marked unit-test JSON fixtures solely to verify GeoJSON parser/processor logic while the three production GeoJSON source files remain absent).

---

## 2. TypeScript, Build & Server Verification

| Check | Command | Result |
|---|---|---|
| TypeScript static type check | `npm run lint` (`tsc --noEmit`) | **PASS** (0 errors) |
| Production bundle build | `npm run build` (`vite build`) | **PASS** |
| Dev server HTML & title | `curl -sS http://localhost:3000/` | **HTTP 200** (`TAIZ GTA — Open World Yemen`) |
| Primary CSV DEM serving | `curl -sS http://localhost:3000/assets/aistudio/taiz_elevation_grid_ec7e980a.csv` | **200 OK** (`row,col,latitude,longitude,elevation_m` stream verified) |

---

## 3. Environment Coverage Note
- Headless Chromium / Playwright binary is not pre-installed in this container environment (`which chromium` / `playwright` unavailable), so interactive WebGL frame rendering and keyboard input in a live GPU browser tab could not be automated directly inside the container and should be spot-checked in the preview iframe:
  1. Confirm default launch enters `GIS Pilot` (`High` quality preset) showing the real 3D sloped Taiz DEM terrain.
  2. Press `G` (or click **GIS HUD**) to inspect live WGS84 `(Lat, Lon)`, ASL elevation, draw calls, and missing GeoJSON notice.
  3. Toggle **Sandbox** vs **GIS Pilot** and test driving (`E` + `WASD`) across DEM slopes and optional GeoJSON file import.
