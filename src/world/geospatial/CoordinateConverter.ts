import {
  GeographicBoundingBox,
  GeographicOrigin,
  TAIZ_WORLD_CONFIG,
} from '../../config/taizWorldConfig';

export interface LocalXZ {
  x: number;
  z: number;
}

export interface WGS84Coord {
  longitude: number;
  latitude: number;
}

export interface LocalBounds {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  widthMeters: number;
  depthMeters: number;
}

/**
 * Responsible for accurate local tangent plane conversion between WGS84 (lon/lat)
 * and Three.js right-handed local metric coordinates (+X East, -Z North, +Y Up).
 */
export class CoordinateConverter {
  private readonly origin: GeographicOrigin;
  private readonly cosOriginLat: number;
  private referenceElevationM: number;
  private readonly verticalExaggeration: number;

  constructor(
    origin: GeographicOrigin = TAIZ_WORLD_CONFIG.origin,
    referenceElevationM: number = TAIZ_WORLD_CONFIG.dem.customReferenceElevationM,
    verticalExaggeration: number = TAIZ_WORLD_CONFIG.dem.verticalExaggeration
  ) {
    this.origin = { ...origin };
    this.cosOriginLat = Math.cos((this.origin.latitude * Math.PI) / 180);
    this.referenceElevationM = referenceElevationM;
    this.verticalExaggeration = verticalExaggeration;
  }

  public setReferenceElevation(elevationM: number): void {
    this.referenceElevationM = elevationM;
  }

  public getReferenceElevation(): number {
    return this.referenceElevationM;
  }

  public getOrigin(): GeographicOrigin {
    return { ...this.origin };
  }

  /**
   * Converts WGS84 longitude/latitude into local metric X/Z coordinates (meters).
   */
  public toLocalXZ(longitude: number, latitude: number): LocalXZ {
    const x =
      (longitude - this.origin.longitude) *
      this.origin.metersPerDegreeLat *
      this.cosOriginLat;
    const z = -(latitude - this.origin.latitude) * this.origin.metersPerDegreeLat;
    return { x, z };
  }

  /**
   * Inverse converts local metric X/Z coordinates (meters) back to WGS84 lon/lat.
   */
  public toWGS84(x: number, z: number): WGS84Coord {
    const longitude =
      this.origin.longitude +
      x / (this.origin.metersPerDegreeLat * this.cosOriginLat);
    const latitude = this.origin.latitude - z / this.origin.metersPerDegreeLat;
    return { longitude, latitude };
  }

  /**
   * Converts absolute sea-level elevation (meters) to local game Y coordinate.
   */
  public toLocalY(elevationMeters: number): number {
    return (elevationMeters - this.referenceElevationM) * this.verticalExaggeration;
  }

  /**
   * Converts local game Y coordinate back to absolute sea-level elevation (meters).
   */
  public toAbsoluteElevation(localY: number): number {
    return this.referenceElevationM + localY / this.verticalExaggeration;
  }

  public isWithinBounds(
    longitude: number,
    latitude: number,
    bounds: GeographicBoundingBox = TAIZ_WORLD_CONFIG.pilotBounds
  ): boolean {
    return (
      longitude >= bounds.west &&
      longitude <= bounds.east &&
      latitude >= bounds.south &&
      latitude <= bounds.north
    );
  }

  public getLocalBounds(
    bounds: GeographicBoundingBox = TAIZ_WORLD_CONFIG.pilotBounds
  ): LocalBounds {
    const sw = this.toLocalXZ(bounds.west, bounds.south);
    const ne = this.toLocalXZ(bounds.east, bounds.north);
    const minX = Math.min(sw.x, ne.x);
    const maxX = Math.max(sw.x, ne.x);
    const minZ = Math.min(sw.z, ne.z);
    const maxZ = Math.max(sw.z, ne.z);
    return {
      minX,
      maxX,
      minZ,
      maxZ,
      widthMeters: maxX - minX,
      depthMeters: maxZ - minZ,
    };
  }
}
