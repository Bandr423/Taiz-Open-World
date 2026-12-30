import { GeographicBoundingBox, TAIZ_WORLD_CONFIG } from '../../config/taizWorldConfig';
import { CoordinateConverter } from './CoordinateConverter';
import { ElevationSampler } from './ElevationSampler';
import { GeoJSONFeatureCollection, GeoJSONPosition, GeoJSONProperties } from './GeoJSONLoader';

export interface ProcessedRoadPoint {
  x: number;
  y: number;
  z: number;
  longitude: number;
  latitude: number;
  elevationSource: 'interpolated_geojson' | 'dem' | 'out_of_dem_bounds';
}

export interface ProcessedRoad {
  id: string;
  highway: string;
  name?: string;
  nameAr?: string;
  oneway: boolean;
  surface?: string;
  widthMeters: number;
  points: ProcessedRoadPoint[];
  hasInterpolatedZ: boolean;
  sourceDataset: string;
}

export interface RoadProcessingReport {
  roads: ProcessedRoad[];
  totalInputFeatures: number;
  filteredOutOfBounds: number;
  deduplicatedCount: number;
  elevatedMatchedCount: number;
  highwayBreakdown: Record<string, number>;
}

function getStringProp(props: GeoJSONProperties | null, key: string): string | undefined {
  if (!props) return undefined;
  const val = props[key];
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined;
}

function extractOsmId(featId: string | number | undefined, props: GeoJSONProperties | null): string | null {
  if (props) {
    const raw = props['@id'] ?? props['osm_id'] ?? props['id'];
    if (typeof raw === 'string' || typeof raw === 'number') {
      return String(raw);
    }
  }
  if (featId !== undefined) return String(featId);
  return null;
}

function lineIntersectsBounds(coords: GeoJSONPosition[], bounds: GeographicBoundingBox): boolean {
  let minLon = Infinity;
  let maxLon = -Infinity;
  let minLat = Infinity;
  let maxLat = -Infinity;

  for (const pos of coords) {
    const lon = pos[0];
    const lat = pos[1];
    if (lon >= bounds.west && lon <= bounds.east && lat >= bounds.south && lat <= bounds.north) {
      return true;
    }
    if (lon < minLon) minLon = lon;
    if (lon > maxLon) maxLon = lon;
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
  }

  return !(
    maxLon < bounds.west ||
    minLon > bounds.east ||
    maxLat < bounds.south ||
    minLat > bounds.north
  );
}

function buildGeometrySignature(coords: GeoJSONPosition[]): string {
  const first = coords[0];
  const last = coords[coords.length - 1];
  const mid = coords[Math.floor(coords.length / 2)];
  const fmt = (p: GeoJSONPosition) => `${p[0].toFixed(5)},${p[1].toFixed(5)}`;
  const forward = `${coords.length}|${fmt(first)}|${fmt(mid)}|${fmt(last)}`;
  const reverse = `${coords.length}|${fmt(last)}|${fmt(mid)}|${fmt(first)}`;
  return forward < reverse ? forward : reverse;
}

/**
 * Processes OSM and elevated GeoJSON road networks for the Taiz pilot region:
 * filters to pilot bounds, merges interpolated Z elevations, deduplicates,
 * and projects into local metric coordinates.
 */
export class RoadProcessor {
  public static process(params: {
    primaryRoads: GeoJSONFeatureCollection | null;
    osmCollection: GeoJSONFeatureCollection | null;
    elevatedRoads: GeoJSONFeatureCollection | null;
    converter: CoordinateConverter;
    elevationSampler: ElevationSampler;
    pilotBounds?: GeographicBoundingBox;
  }): RoadProcessingReport {
    const bounds = params.pilotBounds ?? TAIZ_WORLD_CONFIG.pilotBounds;
    const { converter, elevationSampler } = params;

    // 1. Index elevated road geometries by OSM ID and by spatial centerline signature
    const elevatedById = new Map<string, GeoJSONPosition[]>();
    const elevatedBySig = new Map<string, GeoJSONPosition[]>();

    if (params.elevatedRoads) {
      for (const feat of params.elevatedRoads.features) {
        if (!feat.geometry) continue;
        const lines: GeoJSONPosition[][] =
          feat.geometry.type === 'LineString'
            ? [feat.geometry.coordinates]
            : feat.geometry.type === 'MultiLineString'
              ? feat.geometry.coordinates
              : [];

        const osmId = extractOsmId(feat.id, feat.properties);
        lines.forEach((line, idx) => {
          if (line.length < 2) return;
          if (osmId) elevatedById.set(`${osmId}_${idx}`, line);
          elevatedBySig.set(buildGeometrySignature(line), line);
        });
      }
    }

    const candidates: Array<{
      source: string;
      osmId: string | null;
      props: GeoJSONProperties | null;
      coords: GeoJSONPosition[];
      partIdx: number;
    }> = [];

    const collectFrom = (col: GeoJSONFeatureCollection | null, sourceLabel: string) => {
      if (!col) return;
      for (const feat of col.features) {
        if (!feat.geometry) continue;
        const hw = getStringProp(feat.properties, 'highway');
        if (!hw) continue;

        const osmId = extractOsmId(feat.id, feat.properties);
        const lines: GeoJSONPosition[][] =
          feat.geometry.type === 'LineString'
            ? [feat.geometry.coordinates]
            : feat.geometry.type === 'MultiLineString'
              ? feat.geometry.coordinates
              : [];

        lines.forEach((coords, partIdx) => {
          if (coords.length >= 2) {
            candidates.push({
              source: sourceLabel,
              osmId,
              props: feat.properties,
              coords,
              partIdx,
            });
          }
        });
      }
    };

    // Prioritize dedicated roads file first, then general OSM export
    collectFrom(params.primaryRoads, 'taiz_roads');
    collectFrom(params.osmCollection, 'planet_osm');

    const seenIds = new Set<string>();
    const seenSigs = new Set<string>();
    const roads: ProcessedRoad[] = [];
    const highwayBreakdown: Record<string, number> = {};

    let filteredOutOfBounds = 0;
    let deduplicatedCount = 0;
    let elevatedMatchedCount = 0;

    for (const item of candidates) {
      if (!lineIntersectsBounds(item.coords, bounds)) {
        filteredOutOfBounds++;
        continue;
      }

      const idKey = item.osmId ? `${item.osmId}_${item.partIdx}` : null;
      const sigKey = buildGeometrySignature(item.coords);

      if ((idKey && seenIds.has(idKey)) || seenSigs.has(sigKey)) {
        deduplicatedCount++;
        continue;
      }
      if (idKey) seenIds.add(idKey);
      seenSigs.add(sigKey);

      const highway = getStringProp(item.props, 'highway') ?? 'unclassified';
      const style = TAIZ_WORLD_CONFIG.roads.stylesByHighway[highway];
      const widthMeters = style?.width ?? TAIZ_WORLD_CONFIG.roads.defaultWidth;

      // Match elevated GeoJSON Z source if available
      const matchedElevated =
        (idKey ? elevatedById.get(idKey) : undefined) ?? elevatedBySig.get(sigKey);

      let usedInterpolatedZ = false;
      const sourceLine = matchedElevated && matchedElevated.length === item.coords.length
        ? matchedElevated
        : item.coords;

      const points: ProcessedRoadPoint[] = sourceLine.map((pos) => {
        const lon = pos[0];
        const lat = pos[1];
        const xz = converter.toLocalXZ(lon, lat);

        if (pos.length >= 3 && typeof pos[2] === 'number' && Number.isFinite(pos[2])) {
          usedInterpolatedZ = true;
          return {
            x: xz.x,
            y: converter.toLocalY(pos[2]),
            z: xz.z,
            longitude: lon,
            latitude: lat,
            elevationSource: 'interpolated_geojson',
          };
        }

        const demSample = elevationSampler.sampleByLatLon(lon, lat, converter);
        if (demSample.inBounds && demSample.localY !== null) {
          return {
            x: xz.x,
            y: demSample.localY,
            z: xz.z,
            longitude: lon,
            latitude: lat,
            elevationSource: 'dem',
          };
        }

        return {
          x: xz.x,
          y: 0,
          z: xz.z,
          longitude: lon,
          latitude: lat,
          elevationSource: 'out_of_dem_bounds',
        };
      });

      if (usedInterpolatedZ) elevatedMatchedCount++;

      const onewayRaw = getStringProp(item.props, 'oneway');
      const oneway = onewayRaw === 'yes' || onewayRaw === '1' || onewayRaw === 'true';

      roads.push({
        id: idKey ?? `road_${roads.length}`,
        highway,
        name: getStringProp(item.props, 'name'),
        nameAr: getStringProp(item.props, 'name:ar'),
        oneway,
        surface: getStringProp(item.props, 'surface'),
        widthMeters,
        points,
        hasInterpolatedZ: usedInterpolatedZ,
        sourceDataset: item.source,
      });

      highwayBreakdown[highway] = (highwayBreakdown[highway] ?? 0) + 1;
    }

    return {
      roads,
      totalInputFeatures: candidates.length,
      filteredOutOfBounds,
      deduplicatedCount,
      elevatedMatchedCount,
      highwayBreakdown,
    };
  }
}
