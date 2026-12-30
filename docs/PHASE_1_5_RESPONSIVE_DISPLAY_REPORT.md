# TAIZ GTA — Phase 1.5 Mobile Viewport & Gameplay Display Repair Report

**Date:** 2026-12-30  
**Scope:** Mobile & Desktop Full-Viewport WebGL Rendering Repair, Responsive HUD, Resize Lifecycle, and GIS Spawn/Road Visibility Verification

---

## 1. Root Cause Analysis

1. **Grid Layout Trap + Locked Inline Pixel Dimensions on `<canvas>`:**
   - During the initial loading frame (`appState === 'loading'`), `CitySandbox.tsx` rendered inside `grid-cols-1 xl:grid-cols-4` alongside a tall sidebar container, constricting the WebGL stage wrapper to a smaller box.
   - `GameEngine.initScene()` called `renderer.setSize(width, height)` with default `updateStyle = true`, stamping fixed inline CSS pixel dimensions (`style="width: ...px; height: ...px"`) directly onto `<canvas>`.
   - Once loading finished (`appState === 'game'`) and the sidebar/grid disappeared, Three.js's inline pixel dimensions overrode Tailwind sizing, leaving `<canvas>` pinned inside a small top-left rectangle surrounded by black empty space.
2. **Missing Container `ResizeObserver` & Mobile Viewport Resize Listeners:**
   - `GameEngine` previously only listened to `window` `'resize'` and read `this.canvas.clientWidth/Height` (which remained pinned by inline styles), without observing the parent container (`ResizeObserver`), `orientationchange`, or `window.visualViewport` resize events.
3. **Inverted Face Winding in `RoadBuilder.ts`:**
   - `RoadBuilder.buildRibbonGeometry()` indexed quad triangles as `(a, c, b, b, c, d)` instead of `(a, b, c, b, d, c)`. Because materials use `THREE.FrontSide`, road normals pointed downward (`-Y`), causing all 820 real GIS road surfaces and centerlines to be culled when viewed from above.
4. **Empty Area Around Initial GIS Spawn:**
   - The previous `gisSpawn` coordinate (`44.01272, 13.57404`) fell outside dense extruded OSM building clusters (`0` buildings within 150m), making the opening view look barren. Moving `gisSpawn` to `44.01225, 13.58858` (Western Usayfirah District / حي عصيفرة الغربية) places the player directly on an asphalt GIS road surrounded by 57 real buildings (48 directly ahead of the initial camera) with zero AABB collisions.

---

## 2. Modified Files

| File | Summary of Changes |
| :--- | :--- |
| `index.html` | Added `maximum-scale=1.0, user-scalable=no, viewport-fit=cover` to the viewport meta tag. |
| `src/index.css` | Locked `html, body, #root` to `100%` width and `100vh` / `100dvh` height with `overflow: hidden`, `overscroll-behavior: none`, and `#060608` base background. |
| `src/App.tsx` | Applied `w-screen h-screen h-dvh overflow-hidden` so root viewport fills desktop and mobile browser height reliably. |
| `src/game/GameEngine.ts` | Forced `canvas.style.width = '100%'`, `canvas.style.height = '100%'`, `display = 'block'`; switched `renderer.setSize(w, h, false)` (`updateStyle = false`); added `ResizeObserver` on parent container plus `window` `'resize'`, `'orientationchange'`, and `visualViewport` listeners; adjusted camera near plane (`0.1 -> 0.25`) to reduce depth precision artifacts; cleaned up all observers/listeners in `shutdown()` without recreating WebGL contexts; preserved `medium` default quality with capped `devicePixelRatio` (`<= 1.5`, `1` on SwiftShader). |
| `src/components/CitySandbox.tsx` | Replaced conditional `grid-cols-1 xl:grid-cols-4` loading layout with a permanent full-bleed `flex-1 min-h-0 min-w-0` stage wrapper (`touch-none`); converted Career/Outfits sidebar into a non-disruptive slide-over drawer; compacted top header bar for `360px+` mobile widths; kept optional touch controls toggle (`Gamepad2`) alongside `WASD / A-D / Shift / Space / E / R`. |
| `src/components/GameUI.tsx` | Positioned HUD overlay inside the stage container (`absolute inset-0`) with responsive mobile/desktop stat bars, balance badge, and high-contrast drop-shadowed stat labels. |
| `src/components/Minimap.tsx` | Made radar minimap responsive across mobile portrait (`112×112`), short landscape screens (`96×96` below `460px` viewport height), and desktop (`176×176`). |
| `src/world/builders/RoadBuilder.ts` | Fixed inverted quad triangle winding `(a, c, b, b, c, d)` -> `(a, b, c, b, d, c)` so all real GIS road surfaces and centerlines face `+Y` upward. |
| `src/config/taizWorldConfig.ts` | Updated `gisSpawn` to `44.01225, 13.58858` (Western Usayfirah District) and tuned `yOffset` (`0.38–0.52m`) so road ribbons stay cleanly above coarse terrain triangles. |
| `tests/phase1.test.ts` | Aligned vehicle driving test orientation (`angle = 0` North) with the Western Usayfirah road alignment at the updated GIS spawn. |

---

## 3. Automated Checks & Live Headless Chromium Viewport Results

- **Unit & Integration Tests (`npx tsx tests/phase1.test.ts`):** `14/14` tests passed (`820` roads, `740` buildings — `16` real height / `724` estimated, `340` POIs, `98.8%` road connectivity, `0` road vertices under DEM).
- **TypeScript (`npm run lint` / `tsc --noEmit`):** Passed with zero errors.
- **Production Build (`npm run build`):** Passed cleanly.
- **Headless Chromium CDP Verification (ANGLE SwiftShader WebGL, DPR cap active):**

| Viewport Profile | Window (`W×H`) | Scroll (`W×H`) | Stage / Canvas CSS (`W×H`) | Canvas Style | Minimap (`W×H`) | Header `TAIZ` Visible |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| Desktop (`1366×768`) | `1366×768` | `1366×768` | `1366×721` / `1366×721` | `100% × 100%` | `176×176` | Yes (`x=40, y=16`) |
| Mobile Portrait (`360×800`, DPR 2) | `360×800` | `360×800` | `360×758` / `360×758` | `100% × 100%` | `112×112` | Yes (`x=30, y=13`) |
| Mobile Portrait (`390×844`, DPR 3) | `390×844` | `390×844` | `390×802` / `390×802` | `100% × 100%` | `112×112` | Yes (`x=30, y=13`) |
| Mobile Portrait (`430×932`, DPR 3) | `430×932` | `430×932` | `430×890` / `430×890` | `100% × 100%` | `112×112` | Yes (`x=30, y=13`) |
| Mobile Landscape (`800×360`, DPR 2) | `800×360` | `800×360` | `800×313` / `800×313` | `100% × 100%` | `96×96` | Yes (`x=40, y=16`) |

- **Interactive Browser Checks Passed:**
  - Zero console errors (`[]`) and zero uncaught exceptions (`[]`).
  - `GIS` ↔ `التجريبي` (Sandbox) live world mode toggle verified (`TOGGLE_SANDBOX_OK: true`, `TOGGLE_GIS_BACK_OK: true`).
  - GIS HUD telemetry verified live (`820` roads, `740` buildings, `340` POIs).
  - Keyboard input dispatch (`W`, `R`) executed without errors.

---

## 4. Performance & Memory Configuration

- Retained **`medium`** as default quality preset with **`devicePixelRatio` capped at `1.5`** on hardware GPUs and **`1.0`** under software WebGL (SwiftShader).
- Resizing uses `renderer.setSize(w, h, false)` + `ResizeObserver` without re-instantiating `WebGLRenderer` or leaking WebGL contexts.
- Software WebGL rendering in headless SwiftShader renders at low FPS due to CPU rasterization (~0–2 FPS under headless emulation); hardware GPU framerate must be measured on real devices.

---

## 5. What Was Verified Visually vs. Not Tested Manually

- **Visually Verified via Captured Screenshots:**
  - `docs/screenshots/desktop_1366x768.png`
  - `docs/screenshots/mobile_390x844.png`
  - `docs/screenshots/mobile_landscape_800x360.png`
  - Confirmed full-bleed 3D WebGL stage, visible asphalt GIS roads with corrected upward normals, multi-story Taiz buildings, sloped terrain, player/vehicles, radar minimap road network, and zero HUD overlap or clipping.
- **Not Tested Manually (Hardware Limitation in Container):**
  - Physical iPhone Safari (`webkit` iOS address-bar `100dvh` behavior and physical touch multi-finger drag) and physical Android Chrome hardware GPU FPS/thermal stability could not be executed inside this Linux container and were validated via Chromium CDP mobile viewport/DPR emulation instead.
