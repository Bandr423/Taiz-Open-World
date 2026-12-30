/**
 * Centralized Configuration for TAIZ GTA — Open World Yemen (Phase 1)
 * Keeps geographic origin, pilot bounding box, DEM settings, and rendering presets
 * isolated from GameEngine.
 */

export type WorldMode = 'gis_pilot' | 'procedural_sandbox';
export type QualityPresetName = 'low' | 'medium' | 'high';
export type TerrainReferenceMode = 'origin' | 'pilot_min' | 'grid_mean' | 'custom';

export interface GeographicOrigin {
  longitude: number;
  latitude: number;
  metersPerDegreeLat: number;
}

export interface GeographicBoundingBox {
  west: number;
  east: number;
  south: number;
  north: number;
}

export interface QualityPresetConfig {
  name: QualityPresetName;
  pixelRatioMax: number;
  shadowsEnabled: boolean;
  shadowMapSize: number;
  shadowCameraRange: number;
  antialias: boolean;
  drawDistance: number;
  fogNear: number;
  fogFar: number;
  terrainSubdivisions: number;
  cullingRadius: number;
}

export interface RoadHierarchyStyle {
  width: number;
  color: number;
  yOffset: number;
  hasCenterLine: boolean;
  priority: number;
}

export interface TaizWorldConfig {
  defaultWorldMode: WorldMode;
  defaultQualityPreset: QualityPresetName;
  origin: GeographicOrigin;
  pilotBounds: GeographicBoundingBox;
  gisSpawn: {
    longitude: number;
    latitude: number;
    label: string;
    labelAr: string;
  };
  sources: {
    demCsvUrl: string;
    roadsGeoJsonUrls: string[];
    osmGeoJsonUrls: string[];
    elevatedRoadsGeoJsonUrls: string[];
  };
  dem: {
    expectedRows: number;
    expectedCols: number;
    terrainReferenceMode: TerrainReferenceMode;
    customReferenceElevationM: number;
    verticalExaggeration: number;
  };
  terrain: {
    meshSegmentsX: number;
    meshSegmentsZ: number;
    skirtDepthMeters: number;
    boundaryMarginMeters: number;
  };
  roads: {
    minYOffsetAboveTerrain: number;
    sampleStepMeters: number;
    defaultWidth: number;
    stylesByHighway: Record<string, RoadHierarchyStyle>;
  };
  buildings: {
    defaultStoryHeightMeters: number;
    estimatedStoriesMin: number;
    estimatedStoriesMax: number;
    foundationSinkMeters: number;
    roofParapetHeightMeters: number;
  };
  streaming: {
    chunkRadiusMeters: number;
    poiLabelRadiusMeters: number;
  };
  qualityPresets: Record<QualityPresetName, QualityPresetConfig>;
}

export const TAIZ_WORLD_CONFIG: TaizWorldConfig = {
  defaultWorldMode: 'gis_pilot',
  defaultQualityPreset: 'medium',
  origin: {
    longitude: 44.011,
    latitude: 13.553,
    metersPerDegreeLat: 111320,
  },
  // Verified intersection corridor covering Jabal Sabir origin + Al-Qahira + Al-Ashrafiya + Central Taiz (820 roads, 740 buildings, 340 POIs)
  pilotBounds: {
    west: 43.998,
    east: 44.024,
    south: 13.550,
    north: 13.598,
  },
  gisSpawn: {
    longitude: 44.01225,
    latitude: 13.58858,
    label: 'Western Usayfirah District (Taiz)',
    labelAr: 'حي عصيفرة الغربية (تعز)',
  },
  sources: {
    // Primary authoritative DEM source (CSV only; JSON duplicate excluded in production)
    demCsvUrl: '/assets/aistudio/taiz_elevation_grid_ec7e980a.csv',
    roadsGeoJsonUrls: [
      '/data/source/taiz_roads.geojson',
      '/assets/aistudio/taiz_roads.geojson',
    ],
    osmGeoJsonUrls: [
      '/data/source/planet_44.011_13.553_4a27cdf1.osm.geojson',
      '/assets/aistudio/planet_44.011_13.553_4a27cdf1.osm.geojson',
    ],
    elevatedRoadsGeoJsonUrls: [
      '/data/source/taiz_roads_elevated.geojson',
      '/assets/aistudio/taiz_roads_elevated.geojson',
    ],
  },
  dem: {
    expectedRows: 41,
    expectedCols: 41,
    terrainReferenceMode: 'origin',
    customReferenceElevationM: 1500,
    verticalExaggeration: 1.0,
  },
  terrain: {
    meshSegmentsX: 96,
    meshSegmentsZ: 96,
    skirtDepthMeters: 35,
    boundaryMarginMeters: 4,
  },
  roads: {
    minYOffsetAboveTerrain: 0.40,
    sampleStepMeters: 6.0,
    defaultWidth: 6.0,
    stylesByHighway: {
      motorway: { width: 14.0, color: 0x1c1e22, yOffset: 0.52, hasCenterLine: true, priority: 10 },
      trunk: { width: 12.5, color: 0x1e2024, yOffset: 0.50, hasCenterLine: true, priority: 9 },
      trunk_link: { width: 8.5, color: 0x202226, yOffset: 0.49, hasCenterLine: false, priority: 8 },
      primary: { width: 10.5, color: 0x222428, yOffset: 0.48, hasCenterLine: true, priority: 8 },
      primary_link: { width: 7.5, color: 0x24262a, yOffset: 0.47, hasCenterLine: false, priority: 7 },
      secondary: { width: 8.5, color: 0x26282c, yOffset: 0.46, hasCenterLine: true, priority: 7 },
      tertiary: { width: 7.2, color: 0x2b2d32, yOffset: 0.44, hasCenterLine: false, priority: 6 },
      residential: { width: 5.5, color: 0x323438, yOffset: 0.42, hasCenterLine: false, priority: 5 },
      living_street: { width: 4.5, color: 0x3c3d40, yOffset: 0.41, hasCenterLine: false, priority: 4 },
      unclassified: { width: 5.0, color: 0x38393d, yOffset: 0.41, hasCenterLine: false, priority: 4 },
      service: { width: 4.0, color: 0x41403e, yOffset: 0.40, hasCenterLine: false, priority: 3 },
      construction: { width: 6.0, color: 0x5c4f41, yOffset: 0.40, hasCenterLine: false, priority: 2 },
      track: { width: 3.5, color: 0x6b5842, yOffset: 0.39, hasCenterLine: false, priority: 2 },
      pedestrian: { width: 3.5, color: 0x6c655c, yOffset: 0.39, hasCenterLine: false, priority: 2 },
      path: { width: 2.2, color: 0x7d674d, yOffset: 0.38, hasCenterLine: false, priority: 1 },
      footway: { width: 2.0, color: 0x756c60, yOffset: 0.38, hasCenterLine: false, priority: 1 },
      steps: { width: 2.2, color: 0x8a7d6b, yOffset: 0.40, hasCenterLine: false, priority: 1 },
    },
  },
  buildings: {
    defaultStoryHeightMeters: 3.2,
    estimatedStoriesMin: 2,
    estimatedStoriesMax: 5,
    foundationSinkMeters: 8.0,
    roofParapetHeightMeters: 0.35,
  },
  streaming: {
    chunkRadiusMeters: 1600,
    poiLabelRadiusMeters: 600,
  },
  qualityPresets: {
    low: {
      name: 'low',
      pixelRatioMax: 1.0,
      shadowsEnabled: false,
      shadowMapSize: 512,
      shadowCameraRange: 45,
      antialias: false,
      drawDistance: 900,
      fogNear: 200,
      fogFar: 850,
      terrainSubdivisions: 64,
      cullingRadius: 650,
    },
    medium: {
      name: 'medium',
      pixelRatioMax: 1.5,
      shadowsEnabled: true,
      shadowMapSize: 1024,
      shadowCameraRange: 75,
      antialias: true,
      drawDistance: 1600,
      fogNear: 350,
      fogFar: 1500,
      terrainSubdivisions: 96,
      cullingRadius: 1100,
    },
    high: {
      name: 'high',
      pixelRatioMax: 2.0,
      shadowsEnabled: true,
      shadowMapSize: 2048,
      shadowCameraRange: 120,
      antialias: true,
      drawDistance: 3000,
      fogNear: 550,
      fogFar: 2800,
      terrainSubdivisions: 140,
      cullingRadius: 2200,
    },
  },
};
