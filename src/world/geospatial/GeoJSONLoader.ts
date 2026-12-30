export type GeoJSONPosition = [number, number] | [number, number, number];

export interface GeoJSONPointGeometry {
  type: 'Point';
  coordinates: GeoJSONPosition;
}

export interface GeoJSONMultiPointGeometry {
  type: 'MultiPoint';
  coordinates: GeoJSONPosition[];
}

export interface GeoJSONLineStringGeometry {
  type: 'LineString';
  coordinates: GeoJSONPosition[];
}

export interface GeoJSONMultiLineStringGeometry {
  type: 'MultiLineString';
  coordinates: GeoJSONPosition[][];
}

export interface GeoJSONPolygonGeometry {
  type: 'Polygon';
  coordinates: GeoJSONPosition[][];
}

export interface GeoJSONMultiPolygonGeometry {
  type: 'MultiPolygon';
  coordinates: GeoJSONPosition[][][];
}

export type GeoJSONGeometry =
  | GeoJSONPointGeometry
  | GeoJSONMultiPointGeometry
  | GeoJSONLineStringGeometry
  | GeoJSONMultiLineStringGeometry
  | GeoJSONPolygonGeometry
  | GeoJSONMultiPolygonGeometry;

export type GeoJSONProperties = Record<string, string | number | boolean | null | undefined>;

export interface GeoJSONFeature {
  type: 'Feature';
  id?: string | number;
  geometry: GeoJSONGeometry | null;
  properties: GeoJSONProperties | null;
}

export interface GeoJSONFeatureCollection {
  type: 'FeatureCollection';
  features: GeoJSONFeature[];
}

export interface GeoJSONLoadResult {
  status: 'loaded' | 'missing' | 'invalid';
  sourceLabel: string;
  collection: GeoJSONFeatureCollection | null;
  validFeatureCount: number;
  skippedFeatureCount: number;
  geometryCounts: Record<string, number>;
  errors: string[];
}

function isFinitePosition(pos: unknown): pos is GeoJSONPosition {
  if (!Array.isArray(pos) || pos.length < 2) return false;
  return (
    typeof pos[0] === 'number' &&
    Number.isFinite(pos[0]) &&
    typeof pos[1] === 'number' &&
    Number.isFinite(pos[1]) &&
    (pos.length < 3 || (typeof pos[2] === 'number' && Number.isFinite(pos[2])))
  );
}

function isValidGeometry(geom: unknown): geom is GeoJSONGeometry {
  if (!geom || typeof geom !== 'object') return false;
  const g = geom as { type?: unknown; coordinates?: unknown };
  if (typeof g.type !== 'string' || !Array.isArray(g.coordinates)) return false;

  switch (g.type) {
    case 'Point':
      return isFinitePosition(g.coordinates);
    case 'MultiPoint':
    case 'LineString':
      return g.coordinates.length >= 1 && g.coordinates.every(isFinitePosition);
    case 'MultiLineString':
      return (
        g.coordinates.length >= 1 &&
        g.coordinates.every((line) => Array.isArray(line) && line.length >= 2 && line.every(isFinitePosition))
      );
    case 'Polygon':
      return (
        g.coordinates.length >= 1 &&
        g.coordinates.every((ring) => Array.isArray(ring) && ring.length >= 3 && ring.every(isFinitePosition))
      );
    case 'MultiPolygon':
      return (
        g.coordinates.length >= 1 &&
        g.coordinates.every(
          (poly) =>
            Array.isArray(poly) &&
            poly.length >= 1 &&
            poly.every((ring) => Array.isArray(ring) && ring.length >= 3 && ring.every(isFinitePosition))
        )
      );
    default:
      return false;
  }
}

/**
 * Loads, parses, and validates GeoJSON FeatureCollections without fabricating fallback features.
 */
export class GeoJSONLoader {
  public static parse(rawText: string, sourceLabel: string): GeoJSONLoadResult {
    const trimmed = rawText.trim();
    if (!trimmed || trimmed.startsWith('<!doctype') || trimmed.startsWith('<html')) {
      return {
        status: 'invalid',
        sourceLabel,
        collection: null,
        validFeatureCount: 0,
        skippedFeatureCount: 0,
        geometryCounts: {},
        errors: [`Source ${sourceLabel} did not return valid JSON.`],
      };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      return {
        status: 'invalid',
        sourceLabel,
        collection: null,
        validFeatureCount: 0,
        skippedFeatureCount: 0,
        geometryCounts: {},
        errors: [`JSON parse error in ${sourceLabel}: ${err instanceof Error ? err.message : String(err)}`],
      };
    }

    if (!parsed || typeof parsed !== 'object') {
      return {
        status: 'invalid',
        sourceLabel,
        collection: null,
        validFeatureCount: 0,
        skippedFeatureCount: 0,
        geometryCounts: {},
        errors: [`Root value in ${sourceLabel} is not a GeoJSON object.`],
      };
    }

    const candidate = parsed as { type?: unknown; features?: unknown };
    if (candidate.type !== 'FeatureCollection' || !Array.isArray(candidate.features)) {
      return {
        status: 'invalid',
        sourceLabel,
        collection: null,
        validFeatureCount: 0,
        skippedFeatureCount: 0,
        geometryCounts: {},
        errors: [`Root object in ${sourceLabel} must be a GeoJSON FeatureCollection.`],
      };
    }

    const validFeatures: GeoJSONFeature[] = [];
    const geometryCounts: Record<string, number> = {};
    let skipped = 0;

    for (const item of candidate.features) {
      if (!item || typeof item !== 'object') {
        skipped++;
        continue;
      }
      const feat = item as { type?: unknown; id?: unknown; geometry?: unknown; properties?: unknown };
      if (feat.type !== 'Feature' || !isValidGeometry(feat.geometry)) {
        skipped++;
        continue;
      }

      const geomType = feat.geometry.type;
      geometryCounts[geomType] = (geometryCounts[geomType] ?? 0) + 1;

      validFeatures.push({
        type: 'Feature',
        id: typeof feat.id === 'string' || typeof feat.id === 'number' ? feat.id : undefined,
        geometry: feat.geometry,
        properties:
          feat.properties && typeof feat.properties === 'object'
            ? (feat.properties as GeoJSONProperties)
            : {},
      });
    }

    return {
      status: 'loaded',
      sourceLabel,
      collection: {
        type: 'FeatureCollection',
        features: validFeatures,
      },
      validFeatureCount: validFeatures.length,
      skippedFeatureCount: skipped,
      geometryCounts,
      errors: [],
    };
  }

  public static async fetchFromCandidateUrls(urls: string[]): Promise<GeoJSONLoadResult> {
    const errors: string[] = [];

    for (const url of urls) {
      try {
        const res = await fetch(url);
        if (!res.ok) {
          errors.push(`${url}: HTTP ${res.status}`);
          continue;
        }
        const contentType = res.headers.get('content-type') ?? '';
        const text = await res.text();
        if (contentType.includes('text/html') || text.trimStart().startsWith('<')) {
          errors.push(`${url}: HTML fallback returned (file absent on server)`);
          continue;
        }
        const parsed = GeoJSONLoader.parse(text, url);
        if (parsed.status === 'loaded') {
          return parsed;
        }
        errors.push(...parsed.errors);
      } catch (err) {
        errors.push(`${url}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    return {
      status: 'missing',
      sourceLabel: urls[0] ?? 'unknown',
      collection: null,
      validFeatureCount: 0,
      skippedFeatureCount: 0,
      geometryCounts: {},
      errors,
    };
  }
}
