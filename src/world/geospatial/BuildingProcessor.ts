import { GeographicBoundingBox, TAIZ_WORLD_CONFIG } from '../../config/taizWorldConfig';
import { CoordinateConverter, LocalXZ } from './CoordinateConverter';
import { ElevationSampler } from './ElevationSampler';
import { GeoJSONFeatureCollection, GeoJSONPosition, GeoJSONProperties } from './GeoJSONLoader';

export interface ProcessedBuilding {
  id: string;
  name?: string;
  nameAr?: string;
  buildingType: string;
  outerRing: LocalXZ[];
  holes: LocalXZ[][];
  centroid: LocalXZ;
  baseLocalY: number;
  minCornerLocalY: number;
  heightMeters: number;
  stories: number;
  isEstimatedHeight: boolean;
  inDemBounds: boolean;
}

export interface BuildingProcessingReport {
  buildings: ProcessedBuilding[];
  totalInputFeatures: number;
  filteredOutOfBounds: number;
  estimatedHeightCount: number;
  explicitHeightCount: number;
}

function getStringProp(props: GeoJSONProperties | null, key: string): string | undefined {
  if (!props) return undefined;
  const val = props[key];
  if (typeof val === 'string' && val.trim().length > 0) return val.trim();
  if (typeof val === 'number' && Number.isFinite(val)) return String(val);
  return undefined;
}

function parseMeters(raw: string | undefined): number | null {
  if (!raw) return null;
  const cleaned = raw.replace(/m/gi, '').trim();
  const num = Number(cleaned);
  return Number.isFinite(num) && num > 1.5 && num < 200 ? num : null;
}

function parseLevels(raw: string | undefined): number | null {
  if (!raw) return null;
  const num = Number(raw);
  return Number.isFinite(num) && num >= 1 && num <= 40 ? Math.round(num) : null;
}

function deterministicHash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

function ringCentroidLonLat(ring: GeoJSONPosition[]): { lon: number; lat: number } {
  let sumLon = 0;
  let sumLat = 0;
  const count = ring.length > 1 && ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1]
    ? ring.length - 1
    : ring.length;

  for (let i = 0; i < count; i++) {
    sumLon += ring[i][0];
    sumLat += ring[i][1];
  }
  return {
    lon: sumLon / Math.max(1, count),
    lat: sumLat / Math.max(1, count),
  };
}

/**
 * Extracts Polygon and MultiPolygon building footprints within pilot bounds,
 * preserves OSM metadata, and flags estimated heights transparently.
 */
export class BuildingProcessor {
  public static process(params: {
    osmCollection: GeoJSONFeatureCollection | null;
    converter: CoordinateConverter;
    elevationSampler: ElevationSampler;
    pilotBounds?: GeographicBoundingBox;
  }): BuildingProcessingReport {
    const bounds = params.pilotBounds ?? TAIZ_WORLD_CONFIG.pilotBounds;
    const { converter, elevationSampler } = params;

    if (!params.osmCollection) {
      return {
        buildings: [],
        totalInputFeatures: 0,
        filteredOutOfBounds: 0,
        estimatedHeightCount: 0,
        explicitHeightCount: 0,
      };
    }

    const buildings: ProcessedBuilding[] = [];
    let totalInputFeatures = 0;
    let filteredOutOfBounds = 0;
    let estimatedHeightCount = 0;
    let explicitHeightCount = 0;

    for (const feat of params.osmCollection.features) {
      if (!feat.geometry) continue;
      const buildingTag = getStringProp(feat.properties, 'building');
      if (!buildingTag) continue;

      const polygons: GeoJSONPosition[][][] =
        feat.geometry.type === 'Polygon'
          ? [feat.geometry.coordinates]
          : feat.geometry.type === 'MultiPolygon'
            ? feat.geometry.coordinates
            : [];

      if (polygons.length === 0) continue;

      const baseId = String(feat.id ?? feat.properties?.['@id'] ?? `bldg_${totalInputFeatures}`);

      polygons.forEach((rings, polyIdx) => {
        totalInputFeatures++;
        const outer = rings[0];
        if (!outer || outer.length < 3) return;

        const centerGeo = ringCentroidLonLat(outer);
        if (!converter.isWithinBounds(centerGeo.lon, centerGeo.lat, bounds)) {
          filteredOutOfBounds++;
          return;
        }

        const id = polygons.length > 1 ? `${baseId}_${polyIdx}` : baseId;
        const outerRing = outer.map((p) => converter.toLocalXZ(p[0], p[1]));
        const holes = rings.slice(1).map((r) => r.map((p) => converter.toLocalXZ(p[0], p[1])));
        const centroid = converter.toLocalXZ(centerGeo.lon, centerGeo.lat);

        const centroidDem = elevationSampler.sampleByLatLon(centerGeo.lon, centerGeo.lat, converter);
        let minCornerLocalY = centroidDem.localY ?? 0;
        let inDemBounds = centroidDem.inBounds;

        for (const pt of outer) {
          const cornerDem = elevationSampler.sampleByLatLon(pt[0], pt[1], converter);
          if (!cornerDem.inBounds) {
            inDemBounds = false;
          } else if (cornerDem.localY !== null && cornerDem.localY < minCornerLocalY) {
            minCornerLocalY = cornerDem.localY;
          }
        }

        const explicitHeight = parseMeters(getStringProp(feat.properties, 'height'));
        const explicitLevels = parseLevels(getStringProp(feat.properties, 'building:levels'));
        const storyH = TAIZ_WORLD_CONFIG.buildings.defaultStoryHeightMeters;

        let heightMeters: number;
        let stories: number;
        let isEstimatedHeight: boolean;

        if (explicitHeight !== null) {
          heightMeters = explicitHeight;
          stories = Math.max(1, Math.round(explicitHeight / storyH));
          isEstimatedHeight = false;
          explicitHeightCount++;
        } else if (explicitLevels !== null) {
          stories = explicitLevels;
          heightMeters = explicitLevels * storyH;
          isEstimatedHeight = false;
          explicitHeightCount++;
        } else {
          const minS = TAIZ_WORLD_CONFIG.buildings.estimatedStoriesMin;
          const maxS = TAIZ_WORLD_CONFIG.buildings.estimatedStoriesMax;
          const span = Math.max(1, maxS - minS + 1);
          stories = minS + (deterministicHash(id) % span);
          if (buildingTag === 'mosque') stories = Math.max(stories, 3);
          heightMeters = stories * storyH;
          isEstimatedHeight = true;
          estimatedHeightCount++;
        }

        buildings.push({
          id,
          name: getStringProp(feat.properties, 'name'),
          nameAr: getStringProp(feat.properties, 'name:ar'),
          buildingType: buildingTag,
          outerRing,
          holes,
          centroid,
          baseLocalY: centroidDem.localY ?? 0,
          minCornerLocalY,
          heightMeters,
          stories,
          isEstimatedHeight,
          inDemBounds,
        });
      });
    }

    return {
      buildings,
      totalInputFeatures,
      filteredOutOfBounds,
      estimatedHeightCount,
      explicitHeightCount,
    };
  }
}
