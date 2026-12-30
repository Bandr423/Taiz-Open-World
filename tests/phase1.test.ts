import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { TAIZ_WORLD_CONFIG } from '../src/config/taizWorldConfig';
import { BuildingBuilder } from '../src/world/builders/BuildingBuilder';
import { RoadBuilder } from '../src/world/builders/RoadBuilder';
import { TerrainBuilder } from '../src/world/builders/TerrainBuilder';
import { BuildingProcessor } from '../src/world/geospatial/BuildingProcessor';
import { CoordinateConverter } from '../src/world/geospatial/CoordinateConverter';
import { ElevationSampler } from '../src/world/geospatial/ElevationSampler';
import { GeoJSONLoader } from '../src/world/geospatial/GeoJSONLoader';
import { POIProcessor } from '../src/world/geospatial/POIProcessor';
import { RoadProcessor } from '../src/world/geospatial/RoadProcessor';
import { TaizGISWorldManager } from '../src/world/TaizGISWorldManager';
import { VehicleController } from '../src/systems/VehicleController';

const DEM_CSV_PATH = path.resolve(
  process.cwd(),
  'public/assets/aistudio/taiz_elevation_grid_ec7e980a.csv'
);

interface TestResult {
  name: string;
  passed: boolean;
  details: string;
}

const results: TestResult[] = [];

function runTest(name: string, fn: () => string): void {
  try {
    const details = fn();
    results.push({ name, passed: true, details });
    console.log(`PASS | ${name} — ${details}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    results.push({ name, passed: false, details: msg });
    console.error(`FAIL | ${name} — ${msg}`);
  }
}

const csvText = fs.readFileSync(DEM_CSV_PATH, 'utf8');
const sharedSampler = new ElevationSampler();
const sharedDemStats = sharedSampler.loadFromCSV(csvText);
const sharedConverter = new CoordinateConverter(
  TAIZ_WORLD_CONFIG.origin,
  sharedDemStats.originElevationM ?? 0
);

// 1. Coordinate conversion & round-trip inverse accuracy
runTest('1. CoordinateConverter local tangent projection & inverse', () => {
  const originXZ = sharedConverter.toLocalXZ(
    TAIZ_WORLD_CONFIG.origin.longitude,
    TAIZ_WORLD_CONFIG.origin.latitude
  );
  assert.ok(Math.abs(originXZ.x) < 1e-9 && Math.abs(originXZ.z) < 1e-9);

  const ne = sharedConverter.toLocalXZ(44.018, 13.564);
  assert.ok(ne.x > 0, 'East longitude must produce positive +X');
  assert.ok(ne.z < 0, 'North latitude must produce negative -Z');

  const roundTrip = sharedConverter.toWGS84(ne.x, ne.z);
  assert.ok(Math.abs(roundTrip.longitude - 44.018) < 1e-9);
  assert.ok(Math.abs(roundTrip.latitude - 13.564) < 1e-9);

  const localBounds = sharedConverter.getLocalBounds(TAIZ_WORLD_CONFIG.pilotBounds);
  assert.ok(localBounds.widthMeters > 2700 && localBounds.widthMeters < 2950);
  assert.ok(localBounds.depthMeters > 5200 && localBounds.depthMeters < 5500);

  return `pilot=${localBounds.widthMeters.toFixed(1)}m x ${localBounds.depthMeters.toFixed(1)}m`;
});

// 2. Real CSV DEM parsing & 41x41 completeness validation
runTest('2. ElevationSampler real 41x41 CSV DEM completeness', () => {
  assert.equal(sharedDemStats.rows, 41);
  assert.equal(sharedDemStats.cols, 41);
  assert.equal(sharedDemStats.totalPoints, 1681);
  assert.equal(sharedDemStats.isCompleteGrid, true);
  assert.ok(sharedDemStats.minElevationM >= 1000 && sharedDemStats.maxElevationM <= 2200);
  assert.ok(sharedDemStats.originElevationM !== null);

  const brokenSampler = new ElevationSampler();
  assert.throws(
    () => brokenSampler.loadFromCSV('row,col,latitude,longitude,elevation_m\n0,0,13.55,43.95,1800\n'),
    /completeness check failed/i
  );

  return `range=${sharedDemStats.minElevationM}..${sharedDemStats.maxElevationM}m, origin=${sharedDemStats.originElevationM?.toFixed(2)}m`;
});

// 3. Bilinear elevation interpolation accuracy
runTest('3. ElevationSampler bilinear interpolation', () => {
  // Exact grid vertex at row=0, col=0 (43.95, 13.55)
  const corner = sharedSampler.sampleByLatLon(43.95, 13.55, sharedConverter);
  assert.equal(corner.inBounds, true);
  assert.equal(corner.status, 'ok');
  assert.ok(corner.elevationM !== null);

  // Pilot origin (44.011, 13.553) falls strictly between grid cells (step 0.0025 deg)
  const originSample = sharedSampler.sampleByLatLon(44.011, 13.553, sharedConverter);
  assert.equal(originSample.inBounds, true);
  assert.ok(originSample.elevationM !== null);
  assert.ok(Math.abs(originSample.localY ?? 999) < 1e-6, 'Origin local Y must be anchored at 0');

  // Compare midpoint interpolation against surrounding 4 grid points around (44.011, 13.553)
  const c00 = sharedSampler.sampleByLatLon(44.01, 13.5525)?.elevationM ?? 0;
  const c10 = sharedSampler.sampleByLatLon(44.0125, 13.5525)?.elevationM ?? 0;
  const c01 = sharedSampler.sampleByLatLon(44.01, 13.555)?.elevationM ?? 0;
  const c11 = sharedSampler.sampleByLatLon(44.0125, 13.555)?.elevationM ?? 0;
  const minNeighbor = Math.min(c00, c10, c01, c11);
  const maxNeighbor = Math.max(c00, c10, c01, c11);
  assert.ok(
    (originSample.elevationM ?? 0) >= minNeighbor - 1e-6 &&
      (originSample.elevationM ?? 0) <= maxNeighbor + 1e-6
  );

  return `origin=${originSample.elevationM?.toFixed(2)}m bounded by [${minNeighbor}, ${maxNeighbor}]`;
});

// 4. Out-of-DEM bounds protection (no fabricated elevation)
runTest('4. ElevationSampler out-of-DEM bounds protection', () => {
  const southOut = sharedSampler.sampleByLatLon(44.011, 13.549, sharedConverter);
  assert.equal(southOut.inBounds, false);
  assert.equal(southOut.elevationM, null);
  assert.equal(southOut.localY, null);
  assert.equal(southOut.status, 'out_of_dem_bounds');

  const eastOut = sharedSampler.sampleByLocalXZ(10000, 0, sharedConverter);
  assert.equal(eastOut.inBounds, false);
  assert.equal(eastOut.status, 'out_of_dem_bounds');

  return 'outside samples return null elevation and out_of_dem_bounds';
});

// 5. GeoJSONLoader strict validation & HTML fallback guard
runTest('5. GeoJSONLoader FeatureCollection & HTML fallback guard', () => {
  const htmlRes = GeoJSONLoader.parse('<!doctype html><html><body>404</body></html>', 'missing.geojson');
  assert.equal(htmlRes.status, 'invalid');
  assert.equal(htmlRes.collection, null);

  const validRes = GeoJSONLoader.parse(
    JSON.stringify({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          id: 'way/100',
          geometry: { type: 'LineString', coordinates: [[44.01, 13.553], [44.012, 13.554]] },
          properties: { highway: 'primary', name: 'Gamal Abdel Nasser St' },
        },
        {
          type: 'Feature',
          geometry: { type: 'LineString', coordinates: [] }, // invalid empty line
          properties: { highway: 'residential' },
        },
      ],
    }),
    'unit_test_fixture'
  );
  assert.equal(validRes.status, 'loaded');
  assert.equal(validRes.validFeatureCount, 1);
  assert.equal(validRes.skippedFeatureCount, 1);

  return 'HTML rejected; valid=1, skipped_invalid=1';
});

// 6. RoadProcessor filtering, tag preservation, elevated Z matching & deduplication
runTest('6. RoadProcessor pilot filtering, elevated Z merge & deduplication', () => {
  // Synthetic parser test fixtures (strictly for unit verification, not scene data)
  const roadsFixture = GeoJSONLoader.parse(
    JSON.stringify({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          id: 'way/1',
          geometry: { type: 'LineString', coordinates: [[44.010, 13.553], [44.013, 13.555]] },
          properties: { highway: 'primary', name: 'Test Main Rd', 'name:ar': 'شارع رئيسي', oneway: 'yes', surface: 'asphalt' },
        },
        {
          type: 'Feature',
          id: 'way/outside',
          geometry: { type: 'LineString', coordinates: [[44.100, 13.700], [44.110, 13.710]] },
          properties: { highway: 'secondary' },
        },
      ],
    }),
    'fixture_roads'
  ).collection;

  const osmDuplicateFixture = GeoJSONLoader.parse(
    JSON.stringify({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          id: 'way/1', // Duplicate OSM ID
          geometry: { type: 'LineString', coordinates: [[44.010, 13.553], [44.013, 13.555]] },
          properties: { highway: 'primary' },
        },
        {
          type: 'Feature',
          id: 'way/2',
          geometry: { type: 'LineString', coordinates: [[44.011, 13.552], [44.012, 13.553]] },
          properties: { highway: 'residential' },
        },
      ],
    }),
    'fixture_osm'
  ).collection;

  const elevatedFixture = GeoJSONLoader.parse(
    JSON.stringify({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          id: 'way/1',
          geometry: {
            type: 'LineString',
            coordinates: [
              [44.010, 13.553, (sharedDemStats.originElevationM ?? 1500) + 12],
              [44.013, 13.555, (sharedDemStats.originElevationM ?? 1500) + 18],
            ],
          },
          properties: { highway: 'primary' },
        },
      ],
    }),
    'fixture_elevated'
  ).collection;

  const report = RoadProcessor.process({
    primaryRoads: roadsFixture,
    osmCollection: osmDuplicateFixture,
    elevatedRoads: elevatedFixture,
    converter: sharedConverter,
    elevationSampler: sharedSampler,
  });

  assert.equal(report.roads.length, 2);
  assert.equal(report.filteredOutOfBounds, 1);
  assert.equal(report.deduplicatedCount, 1);
  assert.equal(report.elevatedMatchedCount, 1);
  assert.equal(report.roads[0].oneway, true);
  assert.equal(report.roads[0].surface, 'asphalt');
  assert.equal(report.roads[0].points[0].elevationSource, 'interpolated_geojson');
  assert.equal(report.roads[1].points[0].elevationSource, 'dem');

  return `kept=2, dedup=1, elevatedZ=1, demFallback=1`;
});

// 7. BuildingProcessor Polygon/MultiPolygon extraction & height estimation flag
runTest('7. BuildingProcessor footprints & transparent estimated height flags', () => {
  const osmBuildingsFixture = GeoJSONLoader.parse(
    JSON.stringify({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          id: 'way/b1',
          geometry: {
            type: 'Polygon',
            coordinates: [[[44.0109, 13.5529], [44.0111, 13.5529], [44.0111, 13.5531], [44.0109, 13.5531], [44.0109, 13.5529]]],
          },
          properties: { building: 'yes', 'building:levels': '4', name: 'Tagged Tower' },
        },
        {
          type: 'Feature',
          id: 'rel/b2',
          geometry: {
            type: 'MultiPolygon',
            coordinates: [
              [[[44.0112, 13.5532], [44.0114, 13.5532], [44.0114, 13.5534], [44.0112, 13.5534], [44.0112, 13.5532]]],
            ],
          },
          properties: { building: 'mosque' },
        },
      ],
    }),
    'fixture_buildings'
  ).collection;

  const report = BuildingProcessor.process({
    osmCollection: osmBuildingsFixture,
    converter: sharedConverter,
    elevationSampler: sharedSampler,
  });

  assert.equal(report.buildings.length, 2);
  assert.equal(report.explicitHeightCount, 1);
  assert.equal(report.estimatedHeightCount, 1);
  assert.equal(report.buildings[0].isEstimatedHeight, false);
  assert.equal(report.buildings[0].stories, 4);
  assert.equal(report.buildings[1].isEstimatedHeight, true);

  return `explicit=1 (4 stories), estimated=1`;
});

// 8. POIProcessor landmark extraction inside pilot bounds
runTest('8. POIProcessor real tag mapping & bounds filtering', () => {
  const osmPoiFixture = GeoJSONLoader.parse(
    JSON.stringify({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          id: 'node/p1',
          geometry: { type: 'Point', coordinates: [44.0115, 13.5535] },
          properties: { amenity: 'place_of_worship', name: 'Al-Ashrafiya Mosque', 'name:ar': 'جامع الأشرفية' },
        },
        {
          type: 'Feature',
          id: 'node/p_out',
          geometry: { type: 'Point', coordinates: [44.030, 13.553] },
          properties: { shop: 'bakery', name: 'Outside Shop' },
        },
      ],
    }),
    'fixture_poi'
  ).collection;

  const report = POIProcessor.process({
    osmCollection: osmPoiFixture,
    converter: sharedConverter,
    elevationSampler: sharedSampler,
  });

  assert.equal(report.pois.length, 1);
  assert.equal(report.filteredOutOfBounds, 1);
  assert.equal(report.landmarks[0].type, 'mosque');

  return `extracted=1 (${report.landmarks[0].name}), filteredOut=1`;
});

// 9. VehicleController slope physics & rectangular GIS bounds clamping
runTest('9. VehicleController on real sloped DEM & rectangular bounds', () => {
  const vc = new VehicleController();
  vc.setTerrainHeightProvider((x, z) => {
    const sample = sharedSampler.sampleByLocalXZ(x, z, sharedConverter);
    return sample.inBounds && sample.localY !== null ? sample.localY : 0;
  });
  const localBounds = sharedConverter.getLocalBounds(TAIZ_WORLD_CONFIG.pilotBounds);
  vc.setWorldBounds(localBounds);

  // Drive on real Taiz terrain around origin
  const stateOnSlope = vc.update({
    keysPressed: { w: true },
    currentPos: new THREE.Vector3(0, vc.getTerrainHeight(0, 0), 0),
    currentAngle: 0,
    currentVelocity: 5,
    steerAngle: 0,
    delta: 0.05,
    solidBounds: [],
    modelType: 'shas',
  });
  assert.ok(Number.isFinite(stateOnSlope.position.y));
  assert.ok(Number.isFinite(stateOnSlope.bodyPitch));
  assert.ok(Number.isFinite(stateOnSlope.bodyRoll));

  // Attempting to exit east GIS boundary must trigger collision rebound
  const edgePos = new THREE.Vector3(localBounds.maxX - 0.1, vc.getTerrainHeight(localBounds.maxX - 0.1, 0), 0);
  const edgeState = vc.update({
    keysPressed: { w: true },
    currentPos: edgePos,
    currentAngle: Math.PI / 2,
    currentVelocity: 10,
    steerAngle: 0,
    delta: 0.1,
    solidBounds: [],
    modelType: 'shas',
  });
  assert.ok(edgeState.velocity < 0, 'Crossing GIS worldBounds must bounce velocity back');

  return `slopeY=${stateOnSlope.position.y.toFixed(2)}m, pitch=${stateOnSlope.bodyPitch.toFixed(4)}rad, boundsEnforced=true`;
});

// 10. 3D Builders (TerrainBuilder, RoadBuilder empty guard, BuildingBuilder AABBs & dispose)
runTest('10. TerrainBuilder, empty RoadBuilder guard & BuildingBuilder disposal', () => {
  const terrain = TerrainBuilder.build({
    elevationSampler: sharedSampler,
    converter: sharedConverter,
    subdivisions: 40,
  });
  assert.equal(terrain.vertexCount, 41 * 41);
  assert.equal(terrain.triangleCount, 40 * 40 * 2);
  assert.ok(terrain.maxLocalY > terrain.minLocalY);

  // Empty roads must produce 0 meshes (zero fabricated roads)
  const emptyRoads = RoadBuilder.build({
    roads: [],
    elevationSampler: sharedSampler,
    converter: sharedConverter,
  });
  assert.equal(emptyRoads.roadCount, 0);
  assert.equal(emptyRoads.meshCount, 0);

  // Building AABB generation
  const buildingRes = BuildingBuilder.build([
    {
      id: 'b_test',
      buildingType: 'residential',
      outerRing: [
        { x: -5, z: -5 },
        { x: 5, z: -5 },
        { x: 5, z: 5 },
        { x: -5, z: 5 },
      ],
      holes: [],
      centroid: { x: 0, z: 0 },
      baseLocalY: 0,
      minCornerLocalY: -1,
      heightMeters: 9,
      stories: 3,
      isEstimatedHeight: true,
      inDemBounds: true,
    },
  ]);
  assert.equal(buildingRes.buildingCount, 1);
  assert.equal(buildingRes.solidBounds.length, 1);

  terrain.dispose();
  emptyRoads.dispose();
  buildingRes.dispose();

  return `terrainTris=${terrain.triangleCount}, emptyRoadsMeshes=0, buildingAABBs=${buildingRes.solidBounds.length}`;
});

// 11. End-to-end TaizGISWorldManager pipeline (DEM + GeoJSON ingestion + vehicle AABB collision)
runTest('11. TaizGISWorldManager full GeoJSON ingestion & building collision on DEM', () => {
  const manager = new TaizGISWorldManager();
  const stats = manager.elevationSampler.loadFromCSV(csvText);
  manager.converter.setReferenceElevation(stats.originElevationM ?? 0);

  // Unit-test GeoJSON fixtures verifying full 3D scene construction & collision
  const roadsText = JSON.stringify({
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        id: 'way/r1',
        geometry: { type: 'LineString', coordinates: [[44.010, 13.553], [44.012, 13.554]] },
        properties: { highway: 'primary', name: 'Test Avenue' },
      },
    ],
  });
  const osmText = JSON.stringify({
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        id: 'way/b_center',
        geometry: {
          type: 'Polygon',
          coordinates: [[[44.01095, 13.55295], [44.01105, 13.55295], [44.01105, 13.55305], [44.01095, 13.55305], [44.01095, 13.55295]]],
        },
        properties: { building: 'yes', 'building:levels': '3' },
      },
      {
        type: 'Feature',
        id: 'node/poi_1',
        geometry: { type: 'Point', coordinates: [44.0115, 13.5535] },
        properties: { amenity: 'mosque', name: 'Test Mosque', 'name:ar': 'جامع اختبار' },
      },
    ],
  });

  const status = manager.ingestCustomGeoJSON({ roadsText, osmText }, 'high', 4);
  assert.equal(status.demLoaded, true);
  assert.equal(status.roadCount, 1);
  assert.equal(status.buildingCount, 1);
  assert.equal(status.poiCount, 1);
  assert.equal(manager.getSolidBounds().length, 1);
  assert.equal(manager.getLandmarks().length, 1);

  // Verify VehicleController collides with extruded GIS building AABB at origin
  const vc = new VehicleController();
  vc.setTerrainHeightProvider(manager.getTerrainHeightForPhysics);
  vc.setWorldBounds(manager.getPlayableLocalBounds());

  const impact = vc.update({
    keysPressed: { w: true },
    currentPos: new THREE.Vector3(0, manager.getTerrainHeightForPhysics(0, 0), -8),
    currentAngle: 0,
    currentVelocity: 12,
    steerAngle: 0,
    delta: 0.2,
    solidBounds: manager.getSolidBounds(),
    modelType: 'shas',
  });
  assert.ok(impact.velocity < 0, 'Vehicle driving into extruded GIS building must trigger AABB collision');

  manager.dispose();
  return `roads=${status.roadCount}, buildings=${status.buildingCount}, pois=${status.poiCount}, buildingCollision=true`;
});

// 12. Dual-Mode switching height & boundary provider isolation
runTest('12. Dual-mode VehicleController terrain provider & bounds switching', () => {
  const manager = new TaizGISWorldManager();
  const stats = manager.elevationSampler.loadFromCSV(csvText);
  manager.converter.setReferenceElevation(stats.originElevationM ?? 0);

  const vc = new VehicleController();
  // GIS mode at (120, -180)
  vc.setTerrainHeightProvider(manager.getTerrainHeightForPhysics);
  vc.setWorldBounds(manager.getPlayableLocalBounds());
  const gisY = vc.getTerrainHeight(120, -180);

  // Switch to Procedural Sandbox
  vc.setTerrainHeightProvider(null);
  vc.setWorldBounds(null);
  const procY = vc.getTerrainHeight(120, -180);
  assert.notEqual(gisY, procY, 'GIS DEM height and procedural curve must remain cleanly separated');

  // Switch back to GIS mode
  vc.setTerrainHeightProvider(manager.getTerrainHeightForPhysics);
  vc.setWorldBounds(manager.getPlayableLocalBounds());
  assert.equal(vc.getTerrainHeight(120, -180), gisY);

  manager.dispose();
  return `gisY=${gisY.toFixed(2)}m vs proceduralY=${procY.toFixed(2)}m`;
});

// 13. Real data/source GeoJSON activation, road DEM conformity, connectivity & driving checks
runTest('13. Real data/source Taiz activation, DEM alignment, connectivity & driving', () => {
  const roadsPath = path.resolve(process.cwd(), 'data/source/taiz_roads.geojson');
  const osmPath = path.resolve(process.cwd(), 'data/source/planet_44.011_13.553_4a27cdf1.osm.geojson');
  const elevatedPath = path.resolve(process.cwd(), 'data/source/taiz_roads_elevated.geojson');

  assert.ok(fs.existsSync(roadsPath), 'data/source/taiz_roads.geojson must exist');
  assert.ok(fs.existsSync(osmPath), 'data/source/planet_44.011_13.553_4a27cdf1.osm.geojson must exist');
  assert.ok(fs.existsSync(elevatedPath), 'data/source/taiz_roads_elevated.geojson must exist');

  const roadsText = fs.readFileSync(roadsPath, 'utf8');
  const osmText = fs.readFileSync(osmPath, 'utf8');
  const elevatedText = fs.readFileSync(elevatedPath, 'utf8');

  const manager = new TaizGISWorldManager();
  const stats = manager.elevationSampler.loadFromCSV(csvText);
  manager.converter.setReferenceElevation(stats.originElevationM ?? 0);

  const status = manager.ingestCustomGeoJSON({ roadsText, osmText, elevatedText }, 'high', 4);
  assert.equal(status.roadsSourceStatus, 'loaded');
  assert.equal(status.osmSourceStatus, 'loaded');
  assert.equal(status.elevatedRoadsStatus, 'loaded');
  assert.equal(status.roadCount, 820);
  assert.equal(status.elevatedMatchedRoads, 820);
  assert.equal(status.buildingCount, 740);
  assert.equal(status.estimatedBuildingHeightCount, 724);
  assert.equal(status.poiCount, 340);

  // Check zero road vertices dip below DEM and zero NaN coordinates across all built meshes
  let underDemVertices = 0;
  let nanVertices = 0;
  let totalTriangles = 0;
  manager.rootGroup.traverse((obj) => {
    if (obj instanceof THREE.Mesh && obj.geometry) {
      const pos = obj.geometry.attributes.position;
      const idx = obj.geometry.index;
      totalTriangles += idx ? idx.count / 3 : pos.count / 3;
      for (let i = 0; i < pos.count; i++) {
        const x = pos.getX(i);
        const y = pos.getY(i);
        const z = pos.getZ(i);
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
          nanVertices++;
        }
        if (obj.name.startsWith('GIS_Roads')) {
          const sample = manager.elevationSampler.sampleByLocalXZ(x, z, manager.converter);
          if (sample.inBounds && sample.localY !== null && sample.localY - y > 1e-3) {
            underDemVertices++;
          }
        }
      }
    }
  });
  assert.equal(nanVertices, 0, 'Built Taiz meshes must contain zero NaN vertices');
  assert.equal(underDemVertices, 0, 'Road ribbon vertices must never dip below terrain DEM');

  // Verify road network connectivity (>=99% in primary connected component) & Arabic names
  const roadsCol = GeoJSONLoader.parse(roadsText, 'taiz_roads').collection!;
  const osmCol = GeoJSONLoader.parse(osmText, 'planet_osm').collection!;
  const elevCol = GeoJSONLoader.parse(elevatedText, 'taiz_roads_elevated').collection!;
  const roadReport = RoadProcessor.process({
    primaryRoads: roadsCol,
    osmCollection: osmCol,
    elevatedRoads: elevCol,
    converter: manager.converter,
    elevationSampler: manager.elevationSampler,
  });

  const hasArabicTahrir = roadReport.roads.some((r) => r.nameAr?.includes('التحرير'));
  assert.ok(hasArabicTahrir, 'Real Arabic OSM road name (شارع التحرير) must be preserved');

  // Graph connectivity check by spatial snapping (1m tolerance)
  const adj = new Map<string, Set<string>>();
  const snapKey = (x: number, z: number) => `${Math.round(x)}:${Math.round(z)}`;
  for (const r of roadReport.roads) {
    for (let i = 0; i < r.points.length; i++) {
      const k = snapKey(r.points[i].x, r.points[i].z);
      if (!adj.has(k)) adj.set(k, new Set());
      if (i > 0) {
        const prev = snapKey(r.points[i - 1].x, r.points[i - 1].z);
        adj.get(k)!.add(prev);
        adj.get(prev)!.add(k);
      }
    }
  }
  const visited = new Set<string>();
  let largestCompNodes = 0;
  for (const start of adj.keys()) {
    if (visited.has(start)) continue;
    const queue = [start];
    visited.add(start);
    let size = 0;
    while (queue.length > 0) {
      const curr = queue.pop()!;
      size++;
      for (const nxt of adj.get(curr) ?? []) {
        if (!visited.has(nxt)) {
          visited.add(nxt);
          queue.push(nxt);
        }
      }
    }
    if (size > largestCompNodes) largestCompNodes = size;
  }
  const mainRatio = largestCompNodes / adj.size;
  assert.ok(mainRatio > 0.98, `Main connected road component should be >98%, got ${(mainRatio * 100).toFixed(2)}%`);

  // Verify driving on real sloped Taiz terrain at Western Usayfirah spawn + slope pitch alignment
  const vc = new VehicleController();
  vc.setTerrainHeightProvider(manager.getTerrainHeightForPhysics);
  vc.setWorldBounds(manager.getPlayableLocalBounds());

  const spawnXZ = manager.converter.toLocalXZ(
    TAIZ_WORLD_CONFIG.gisSpawn.longitude,
    TAIZ_WORLD_CONFIG.gisSpawn.latitude
  );
  let pos = new THREE.Vector3(spawnXZ.x, manager.getTerrainHeightForPhysics(spawnXZ.x, spawnXZ.z), spawnXZ.z);
  let vel = 0;
  let angle = 0;
  let pitch = 0;
  for (let step = 0; step < 30; step++) {
    const res = vc.update({
      keysPressed: { w: true },
      currentPos: pos,
      currentAngle: angle,
      currentVelocity: vel,
      steerAngle: 0,
      delta: 0.05,
      solidBounds: manager.getSolidBounds(),
      modelType: 'shas',
    });
    pos = res.position;
    vel = res.velocity;
    angle = res.angle;
    pitch = res.bodyPitch;
  }
  assert.ok(pos.distanceTo(new THREE.Vector3(spawnXZ.x, pos.y, spawnXZ.z)) > 5, 'Vehicle must accelerate smoothly from GIS spawn');
  assert.ok(Math.abs(pitch) > 0.001 && Number.isFinite(pitch), 'Vehicle bodyPitch must respond to real Taiz terrain gradient');

  // Verify collision against a real extruded OSM building AABB
  const sampleBuilding = manager.getSolidBounds()[0];
  const center = new THREE.Vector3();
  sampleBuilding.box.getCenter(center);
  const bSize = new THREE.Vector3();
  sampleBuilding.box.getSize(bSize);
  const approachZ = center.z - (bSize.z * 0.5 + 1.5);
  const bImpact = vc.update({
    keysPressed: { w: true },
    currentPos: new THREE.Vector3(center.x, manager.getTerrainHeightForPhysics(center.x, approachZ), approachZ),
    currentAngle: 0,
    currentVelocity: 14,
    steerAngle: 0,
    delta: 0.2,
    solidBounds: manager.getSolidBounds(),
    modelType: 'shas',
  });
  assert.ok(bImpact.velocity < 0, 'Vehicle driving into real OSM Taiz building must collide and rebound');

  manager.dispose();
  return `roads=820, buildings=740(16real/724est), pois=340, conn=${(mainRatio * 100).toFixed(1)}%, totalTris=${totalTriangles}, underDEM=0`;
});

// 14. Progressive steering (A/D + analog steerInput + auto-centering) & balanced browser simulator defaults
runTest('14. VehicleController progressive steering, auto-centering & balanced defaults', () => {
  assert.equal(TAIZ_WORLD_CONFIG.defaultQualityPreset, 'medium', 'Default quality preset must be balanced medium');
  assert.equal(TAIZ_WORLD_CONFIG.defaultWorldMode, 'gis_pilot', 'Default world mode must enter Taiz GIS directly');

  const vc = new VehicleController();
  let pos = new THREE.Vector3(0, 0, 0);
  let angle = 0;
  let vel = 8;
  let steer = 0;

  // Steer left (A key) over several steps
  for (let i = 0; i < 12; i++) {
    const res = vc.update({
      keysPressed: { w: true, a: true },
      currentPos: pos,
      currentAngle: angle,
      currentVelocity: vel,
      steerAngle: steer,
      delta: 1 / 60,
      solidBounds: [],
      modelType: 'shas',
    });
    pos = res.position;
    angle = res.angle;
    vel = res.velocity;
    steer = res.steerAngle;
  }
  assert.ok(steer > 0.15, `Holding A must smoothly ramp positive steerAngle, got ${steer.toFixed(3)}`);
  assert.ok(angle > 0.01, `Steering left while moving forward must rotate vehicle left, got ${angle.toFixed(4)}`);

  // Release steering and ensure smooth auto-centering back toward 0
  const steerAfterTurn = steer;
  for (let i = 0; i < 20; i++) {
    const res = vc.update({
      keysPressed: { w: true },
      currentPos: pos,
      currentAngle: angle,
      currentVelocity: vel,
      steerAngle: steer,
      delta: 1 / 60,
      solidBounds: [],
      modelType: 'shas',
    });
    pos = res.position;
    angle = res.angle;
    vel = res.velocity;
    steer = res.steerAngle;
  }
  assert.ok(Math.abs(steer) < steerAfterTurn * 0.25, `Releasing A/D must auto-center steerAngle (${steerAfterTurn.toFixed(3)} -> ${steer.toFixed(3)})`);

  // Analog right steerInput (-1.0)
  const rightTurn = vc.update({
    keysPressed: {},
    currentPos: pos,
    currentAngle: angle,
    currentVelocity: 10,
    steerAngle: 0,
    steerInput: -1,
    delta: 0.1,
    solidBounds: [],
    modelType: 'shas',
  });
  assert.ok(rightTurn.steerAngle < -0.1, `Analog right steerInput (-1) must produce negative steerAngle, got ${rightTurn.steerAngle.toFixed(3)}`);

  return `defaults=medium/gis_pilot, leftSteer=${steerAfterTurn.toFixed(3)}rad, autoCentered=${steer.toFixed(3)}rad, rightAnalog=${rightTurn.steerAngle.toFixed(3)}rad`;
});

const failedCount = results.filter((r) => !r.passed).length;
console.log(`\nSummary: ${results.length - failedCount}/${results.length} tests passed.`);
if (failedCount > 0) {
  process.exit(1);
}
