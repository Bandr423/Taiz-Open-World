import { GeographicBoundingBox, TAIZ_WORLD_CONFIG } from '../../config/taizWorldConfig';
import { Landmark } from '../../types';
import { CoordinateConverter } from './CoordinateConverter';
import { ElevationSampler } from './ElevationSampler';
import { GeoJSONFeatureCollection, GeoJSONPosition, GeoJSONProperties } from './GeoJSONLoader';

export interface ProcessedPOI {
  id: string;
  name: string;
  nameAr: string;
  category: string;
  landmarkType: Landmark['type'];
  longitude: number;
  latitude: number;
  x: number;
  y: number;
  z: number;
  inDemBounds: boolean;
}

export interface POIProcessingReport {
  pois: ProcessedPOI[];
  landmarks: Landmark[];
  totalInspected: number;
  filteredOutOfBounds: number;
}

function getStringProp(props: GeoJSONProperties | null, key: string): string | undefined {
  if (!props) return undefined;
  const val = props[key];
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined;
}

function mapCategoryToLandmarkType(props: GeoJSONProperties | null): {
  category: string;
  landmarkType: Landmark['type'];
} {
  const amenity = getStringProp(props, 'amenity');
  const shop = getStringProp(props, 'shop');
  const historic = getStringProp(props, 'historic');
  const tourism = getStringProp(props, 'tourism');
  const building = getStringProp(props, 'building');

  if (amenity === 'place_of_worship' || building === 'mosque') {
    return { category: 'mosque', landmarkType: 'mosque' };
  }
  if (amenity === 'fuel') {
    return { category: 'fuel', landmarkType: 'fuel' };
  }
  if (amenity === 'hospital' || amenity === 'clinic') {
    return { category: amenity, landmarkType: 'hospital' };
  }
  if (amenity === 'school' || amenity === 'university' || amenity === 'college') {
    return { category: amenity, landmarkType: 'school' };
  }
  if (amenity === 'marketplace') {
    return { category: 'market', landmarkType: 'market' };
  }
  if (historic === 'castle' || historic === 'fort' || tourism === 'attraction') {
    return { category: historic ?? tourism ?? 'historic', landmarkType: 'castle' };
  }
  if (shop || amenity === 'cafe' || amenity === 'restaurant') {
    return { category: shop ?? amenity ?? 'shop', landmarkType: 'shop' };
  }
  return { category: amenity ?? tourism ?? 'poi', landmarkType: 'house' };
}

function getRepresentativePosition(geom: NonNullable<GeoJSONFeatureCollection['features'][number]['geometry']>): GeoJSONPosition | null {
  switch (geom.type) {
    case 'Point':
      return geom.coordinates;
    case 'MultiPoint':
      return geom.coordinates[0] ?? null;
    case 'Polygon': {
      const ring = geom.coordinates[0];
      if (!ring || ring.length === 0) return null;
      let lon = 0;
      let lat = 0;
      for (const p of ring) {
        lon += p[0];
        lat += p[1];
      }
      return [lon / ring.length, lat / ring.length];
    }
    case 'MultiPolygon': {
      const ring = geom.coordinates[0]?.[0];
      if (!ring || ring.length === 0) return null;
      let lon = 0;
      let lat = 0;
      for (const p of ring) {
        lon += p[0];
        lat += p[1];
      }
      return [lon / ring.length, lat / ring.length];
    }
    default:
      return null;
  }
}

/**
 * Extracts real named POIs, amenities, shops, and historic landmarks from OSM GeoJSON.
 * Never fabricates names or locations.
 */
export class POIProcessor {
  public static process(params: {
    osmCollection: GeoJSONFeatureCollection | null;
    converter: CoordinateConverter;
    elevationSampler: ElevationSampler;
    pilotBounds?: GeographicBoundingBox;
  }): POIProcessingReport {
    const bounds = params.pilotBounds ?? TAIZ_WORLD_CONFIG.pilotBounds;
    const { converter, elevationSampler } = params;

    if (!params.osmCollection) {
      return {
        pois: [],
        landmarks: [],
        totalInspected: 0,
        filteredOutOfBounds: 0,
      };
    }

    const pois: ProcessedPOI[] = [];
    const landmarks: Landmark[] = [];
    let totalInspected = 0;
    let filteredOutOfBounds = 0;

    for (const feat of params.osmCollection.features) {
      if (!feat.geometry) continue;
      // Skip roads; POIs come from Points or named places/amenities/shops
      if (getStringProp(feat.properties, 'highway')) continue;

      const name = getStringProp(feat.properties, 'name');
      const nameAr = getStringProp(feat.properties, 'name:ar');
      const amenity = getStringProp(feat.properties, 'amenity');
      const shop = getStringProp(feat.properties, 'shop');
      const historic = getStringProp(feat.properties, 'historic');
      const tourism = getStringProp(feat.properties, 'tourism');

      if (!name && !nameAr && !amenity && !shop && !historic && !tourism) {
        continue;
      }

      totalInspected++;
      const pos = getRepresentativePosition(feat.geometry);
      if (!pos) continue;

      const [longitude, latitude] = pos;
      if (!converter.isWithinBounds(longitude, latitude, bounds)) {
        filteredOutOfBounds++;
        continue;
      }

      const xz = converter.toLocalXZ(longitude, latitude);
      const demSample = elevationSampler.sampleByLatLon(longitude, latitude, converter);
      const { category, landmarkType } = mapCategoryToLandmarkType(feat.properties);

      const resolvedName = name ?? nameAr ?? `${category}`;
      const resolvedNameAr = nameAr ?? name ?? `${category}`;
      const id = String(feat.id ?? feat.properties?.['@id'] ?? `poi_${pois.length}`);

      pois.push({
        id,
        name: resolvedName,
        nameAr: resolvedNameAr,
        category,
        landmarkType,
        longitude,
        latitude,
        x: xz.x,
        y: demSample.localY ?? 0,
        z: xz.z,
        inDemBounds: demSample.inBounds,
      });

      landmarks.push({
        id,
        name: resolvedName,
        nameAr: resolvedNameAr,
        type: landmarkType,
        position: { x: xz.x, z: xz.z },
      });
    }

    return {
      pois,
      landmarks,
      totalInspected,
      filteredOutOfBounds,
    };
  }
}
