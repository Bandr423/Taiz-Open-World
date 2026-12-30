import * as THREE from 'three';
import { QualityPresetName, TAIZ_WORLD_CONFIG } from '../config/taizWorldConfig';
import { Landmark } from '../types';
import { BuildingBuilder, BuiltBuildingsResult } from './builders/BuildingBuilder';
import { BuiltRoadsResult, RoadBuilder } from './builders/RoadBuilder';
import { BuiltTerrainResult, TerrainBuilder } from './builders/TerrainBuilder';
import { BuildingProcessor, BuildingProcessingReport } from './geospatial/BuildingProcessor';
import { CoordinateConverter, LocalBounds } from './geospatial/CoordinateConverter';
import { DEMGridStats, ElevationSampleResult, ElevationSampler } from './geospatial/ElevationSampler';
import { GeoJSONFeatureCollection, GeoJSONLoader, GeoJSONLoadResult } from './geospatial/GeoJSONLoader';
import { POIProcessor, POIProcessingReport } from './geospatial/POIProcessor';
import { RoadProcessor, RoadProcessingReport } from './geospatial/RoadProcessor';
import { SpatialHashGrid2D } from './spatial/SpatialHashGrid2D';

export interface GISWorldStatus {
  demLoaded: boolean;
  demStats: DEMGridStats | null;
  originElevationM: number | null;
  localBounds: LocalBounds | null;
  roadsSourceStatus: 'loaded' | 'missing' | 'invalid';
  osmSourceStatus: 'loaded' | 'missing' | 'invalid';
  elevatedRoadsStatus: 'loaded' | 'missing' | 'invalid';
  missingSources: string[];
  roadCount: number;
  elevatedMatchedRoads: number;
  buildingCount: number;
  estimatedBuildingHeightCount: number;
  poiCount: number;
  terrainVertexCount: number;
  terrainTriangleCount: number;
}

export interface CustomGeoJSONInputs {
  roadsText?: string;
  osmText?: string;
  elevatedText?: string;
}

export interface GISStreamOptions {
  quality?: QualityPresetName;
  maxAnisotropy?: number;
  isCancelled?: () => boolean;
  onStageProgress?: (stage: 'fetching' | 'roads' | 'buildings' | 'complete', progress: number) => void;
  onRoadsReady?: (status: GISWorldStatus) => void;
  onBuildingsReady?: (status: GISWorldStatus) => void;
}

const yieldMainThread = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/**
 * Coordinates the GIS geospatial pipeline and Three.js world builders for the Taiz pilot region.
 */
export class TaizGISWorldManager {
  public readonly converter: CoordinateConverter;
  public readonly elevationSampler: ElevationSampler;
  public readonly rootGroup: THREE.Group;
  public readonly spatialGrid = new SpatialHashGrid2D(28);

  private terrainResult: BuiltTerrainResult | null = null;
  private roadsResult: BuiltRoadsResult | null = null;
  private buildingsResult: BuiltBuildingsResult | null = null;

  private primaryRoadsCol: GeoJSONFeatureCollection | null = null;
  private osmCol: GeoJSONFeatureCollection | null = null;
  private elevatedRoadsCol: GeoJSONFeatureCollection | null = null;

  private roadsStatus: GeoJSONLoadResult['status'] = 'missing';
  private osmStatus: GeoJSONLoadResult['status'] = 'missing';
  private elevatedStatus: GeoJSONLoadResult['status'] = 'missing';

  private lastRoadReport: RoadProcessingReport | null = null;
  private lastBuildingReport: BuildingProcessingReport | null = null;
  private lastPoiReport: POIProcessingReport | null = null;
  private streamingPromise: Promise<GISWorldStatus> | null = null;

  constructor() {
    this.converter = new CoordinateConverter(TAIZ_WORLD_CONFIG.origin);
    this.elevationSampler = new ElevationSampler();
    this.rootGroup = new THREE.Group();
    this.rootGroup.name = 'Taiz_GIS_Pilot_World';
  }

  /**
   * Fast startup path: loads ONLY the compact 41x41 DEM grid and builds playable ground
   * immediately so the simulator opens without waiting for multi-megabyte GeoJSON parsing.
   */
  public async initializeDemOnly(
    quality: QualityPresetName = TAIZ_WORLD_CONFIG.defaultQualityPreset,
    maxAnisotropy: number = 4
  ): Promise<GISWorldStatus> {
    if (!this.elevationSampler.isReady()) {
      const stats = await this.elevationSampler.loadFromUrl(TAIZ_WORLD_CONFIG.sources.demCsvUrl);
      this.applyReferenceElevation(stats);
    }
    this.rebuildTerrainForQuality(quality, maxAnisotropy);
    return this.getStatus();
  }

  /**
   * Progressive non-blocking background loader: fetches GeoJSON files once, processes features
   * with yield slices, builds roads and buildings in frame-budgeted slices, and populates the
   * 2D spatial hash grid without freezing gameplay.
   */
  public streamGeoLayersAsync(options: GISStreamOptions = {}): Promise<GISWorldStatus> {
    if (this.streamingPromise) return this.streamingPromise;

    const quality = options.quality ?? TAIZ_WORLD_CONFIG.defaultQualityPreset;
    const maxAnisotropy = options.maxAnisotropy ?? 4;
    const cancelled = () => Boolean(options.isCancelled?.());

    this.streamingPromise = (async () => {
      try {
        if (!this.elevationSampler.isReady()) {
          await this.initializeDemOnly(quality, maxAnisotropy);
        }
        if (cancelled()) return this.getStatus();

        options.onStageProgress?.('fetching', 10);

        const needFetch =
          this.roadsStatus !== 'loaded' &&
          this.osmStatus !== 'loaded' &&
          this.elevatedStatus !== 'loaded';

        if (needFetch) {
          const [roadsRes, osmRes, elevatedRes] = await Promise.all([
            GeoJSONLoader.fetchFromCandidateUrls(TAIZ_WORLD_CONFIG.sources.roadsGeoJsonUrls),
            GeoJSONLoader.fetchFromCandidateUrls(TAIZ_WORLD_CONFIG.sources.osmGeoJsonUrls),
            GeoJSONLoader.fetchFromCandidateUrls(TAIZ_WORLD_CONFIG.sources.elevatedRoadsGeoJsonUrls),
          ]);
          if (cancelled()) return this.getStatus();

          this.roadsStatus = roadsRes.status;
          this.osmStatus = osmRes.status;
          this.elevatedStatus = elevatedRes.status;

          this.primaryRoadsCol = roadsRes.collection;
          this.osmCol = osmRes.collection;
          this.elevatedRoadsCol = elevatedRes.collection;
        }

        await yieldMainThread();
        if (cancelled()) return this.getStatus();

        // Stage 1: Process and stream road ribbons
        options.onStageProgress?.('roads', 30);
        this.lastRoadReport = RoadProcessor.process({
          primaryRoads: this.primaryRoadsCol,
          osmCollection: this.osmCol,
          elevatedRoads: this.elevatedRoadsCol,
          converter: this.converter,
          elevationSampler: this.elevationSampler,
        });

        await yieldMainThread();
        if (cancelled()) return this.getStatus();

        const nextRoadsResult = await RoadBuilder.buildAsync({
          roads: this.lastRoadReport.roads,
          elevationSampler: this.elevationSampler,
          converter: this.converter,
          isCancelled: cancelled,
          onProgress: (ratio) => options.onStageProgress?.('roads', 35 + Math.round(ratio * 25)),
        });

        if (cancelled()) {
          nextRoadsResult.dispose();
          return this.getStatus();
        }

        if (this.roadsResult) {
          this.rootGroup.remove(this.roadsResult.group);
          this.roadsResult.dispose();
        }
        this.roadsResult = nextRoadsResult;
        this.rootGroup.add(this.roadsResult.group);
        options.onRoadsReady?.(this.getStatus());

        await yieldMainThread();
        if (cancelled()) return this.getStatus();

        // Stage 2: Process POIs and buildings, then stream building extrusions
        options.onStageProgress?.('buildings', 62);
        this.lastPoiReport = POIProcessor.process({
          osmCollection: this.osmCol,
          converter: this.converter,
          elevationSampler: this.elevationSampler,
        });

        await yieldMainThread();
        if (cancelled()) return this.getStatus();

        this.lastBuildingReport = BuildingProcessor.process({
          osmCollection: this.osmCol,
          converter: this.converter,
          elevationSampler: this.elevationSampler,
        });

        await yieldMainThread();
        if (cancelled()) return this.getStatus();

        const nextBuildingsResult = await BuildingBuilder.buildAsync(
          this.lastBuildingReport.buildings,
          {
            isCancelled: cancelled,
            onProgress: (ratio) => options.onStageProgress?.('buildings', 65 + Math.round(ratio * 32)),
          }
        );

        if (cancelled()) {
          nextBuildingsResult.dispose();
          return this.getStatus();
        }

        if (this.buildingsResult) {
          this.rootGroup.remove(this.buildingsResult.group);
          this.buildingsResult.dispose();
        }
        this.buildingsResult = nextBuildingsResult;
        this.rootGroup.add(this.buildingsResult.group);
        this.spatialGrid.rebuild(this.buildingsResult.solidBounds);

        const finalStatus = this.getStatus();
        options.onStageProgress?.('complete', 100);
        options.onBuildingsReady?.(finalStatus);
        return finalStatus;
      } finally {
        this.streamingPromise = null;
      }
    })();

    return this.streamingPromise;
  }

  /**
   * Loads the primary CSV DEM and attempts to fetch any available GeoJSON layers from data/source/.
   * Never invents mock GeoJSON data if road/building files are absent.
   */
  public async initialize(
    quality: QualityPresetName = TAIZ_WORLD_CONFIG.defaultQualityPreset,
    maxAnisotropy: number = 4
  ): Promise<GISWorldStatus> {
    if (!this.elevationSampler.isReady()) {
      const stats = await this.elevationSampler.loadFromUrl(TAIZ_WORLD_CONFIG.sources.demCsvUrl);
      this.applyReferenceElevation(stats);
    }

    const [roadsRes, osmRes, elevatedRes] = await Promise.all([
      GeoJSONLoader.fetchFromCandidateUrls(TAIZ_WORLD_CONFIG.sources.roadsGeoJsonUrls),
      GeoJSONLoader.fetchFromCandidateUrls(TAIZ_WORLD_CONFIG.sources.osmGeoJsonUrls),
      GeoJSONLoader.fetchFromCandidateUrls(TAIZ_WORLD_CONFIG.sources.elevatedRoadsGeoJsonUrls),
    ]);

    this.roadsStatus = roadsRes.status;
    this.osmStatus = osmRes.status;
    this.elevatedStatus = elevatedRes.status;

    this.primaryRoadsCol = roadsRes.collection;
    this.osmCol = osmRes.collection;
    this.elevatedRoadsCol = elevatedRes.collection;

    this.rebuild3DWorld(quality, maxAnisotropy);
    return this.getStatus();
  }

  /**
   * Allows importing local GeoJSON file text directly in-browser (e.g. via file picker)
   * without altering read-only files on disk.
   */
  public ingestCustomGeoJSON(
    inputs: CustomGeoJSONInputs,
    quality: QualityPresetName,
    maxAnisotropy: number = 4
  ): GISWorldStatus {
    if (inputs.roadsText !== undefined) {
      const res = GeoJSONLoader.parse(inputs.roadsText, 'uploaded:taiz_roads.geojson');
      this.roadsStatus = res.status;
      if (res.collection) this.primaryRoadsCol = res.collection;
    }
    if (inputs.osmText !== undefined) {
      const res = GeoJSONLoader.parse(inputs.osmText, 'uploaded:planet_osm.geojson');
      this.osmStatus = res.status;
      if (res.collection) this.osmCol = res.collection;
    }
    if (inputs.elevatedText !== undefined) {
      const res = GeoJSONLoader.parse(inputs.elevatedText, 'uploaded:taiz_roads_elevated.geojson');
      this.elevatedStatus = res.status;
      if (res.collection) this.elevatedRoadsCol = res.collection;
    }

    this.rebuild3DWorld(quality, maxAnisotropy);
    return this.getStatus();
  }

  public rebuildTerrainForQuality(quality: QualityPresetName, maxAnisotropy: number = 4): void {
    if (!this.elevationSampler.isReady()) return;

    if (this.terrainResult) {
      this.rootGroup.remove(this.terrainResult.group);
      this.terrainResult.dispose();
      this.terrainResult = null;
    }

    const preset = TAIZ_WORLD_CONFIG.qualityPresets[quality];
    this.terrainResult = TerrainBuilder.build({
      elevationSampler: this.elevationSampler,
      converter: this.converter,
      subdivisions: preset.terrainSubdivisions,
      maxAnisotropy,
    });
    this.rootGroup.add(this.terrainResult.group);
  }

  public rebuild3DWorld(quality: QualityPresetName, maxAnisotropy: number = 4): void {
    this.disposeGeometryOnly();

    if (!this.elevationSampler.isReady()) return;

    this.rebuildTerrainForQuality(quality, maxAnisotropy);

    this.lastRoadReport = RoadProcessor.process({
      primaryRoads: this.primaryRoadsCol,
      osmCollection: this.osmCol,
      elevatedRoads: this.elevatedRoadsCol,
      converter: this.converter,
      elevationSampler: this.elevationSampler,
    });

    this.lastBuildingReport = BuildingProcessor.process({
      osmCollection: this.osmCol,
      converter: this.converter,
      elevationSampler: this.elevationSampler,
    });

    this.lastPoiReport = POIProcessor.process({
      osmCollection: this.osmCol,
      converter: this.converter,
      elevationSampler: this.elevationSampler,
    });

    this.roadsResult = RoadBuilder.build({
      roads: this.lastRoadReport.roads,
      elevationSampler: this.elevationSampler,
      converter: this.converter,
    });
    this.rootGroup.add(this.roadsResult.group);

    this.buildingsResult = BuildingBuilder.build(this.lastBuildingReport.buildings);
    this.rootGroup.add(this.buildingsResult.group);
    this.spatialGrid.rebuild(this.buildingsResult.solidBounds);
  }

  private applyReferenceElevation(stats: DEMGridStats): void {
    const mode = TAIZ_WORLD_CONFIG.dem.terrainReferenceMode;
    let refElev = TAIZ_WORLD_CONFIG.dem.customReferenceElevationM;

    if (mode === 'origin' && stats.originElevationM !== null) {
      refElev = stats.originElevationM;
    } else if (mode === 'pilot_min') {
      refElev = stats.pilotMinElevationM;
    } else if (mode === 'grid_mean') {
      refElev = stats.meanElevationM;
    }
    this.converter.setReferenceElevation(refElev);
  }

  public sampleHeightAtLocalXZ(x: number, z: number): ElevationSampleResult {
    return this.elevationSampler.sampleByLocalXZ(x, z, this.converter);
  }

  public getTerrainHeightForPhysics = (x: number, z: number): number => {
    const sample = this.elevationSampler.sampleByLocalXZ(x, z, this.converter);
    if (sample.inBounds && sample.localY !== null) {
      return sample.localY;
    }
    return this.terrainResult?.minLocalY ?? 0;
  };

  public getSolidBounds(): { box: THREE.Box3; type: string }[] {
    return this.buildingsResult?.solidBounds ?? [];
  }

  public getLandmarks(): Landmark[] {
    return this.lastPoiReport?.landmarks ?? [];
  }

  public getNearbyRoadSegments(
    x: number,
    z: number,
    radiusMeters: number
  ): { x1: number; z1: number; x2: number; z2: number }[] {
    const roads = this.lastRoadReport?.roads;
    if (!roads || roads.length === 0) return [];
    const rPad = radiusMeters + 40;
    const rPadSq = rPad * rPad;
    const segments: { x1: number; z1: number; x2: number; z2: number }[] = [];

    for (let i = 0; i < roads.length; i++) {
      const pts = roads[i].points;
      if (pts.length < 2) continue;
      for (let j = 0; j < pts.length - 1; j++) {
        const p1 = pts[j];
        const p2 = pts[j + 1];
        const mx = (p1.x + p2.x) * 0.5 - x;
        const mz = (p1.z + p2.z) * 0.5 - z;
        if (mx * mx + mz * mz <= rPadSq) {
          segments.push({ x1: p1.x, z1: p1.z, x2: p2.x, z2: p2.z });
          if (segments.length >= 280) return segments;
        }
      }
    }
    return segments;
  }

  public getPlayableLocalBounds(): LocalBounds {
    return this.converter.getLocalBounds(TAIZ_WORLD_CONFIG.pilotBounds);
  }

  public getStatus(): GISWorldStatus {
    const stats = this.elevationSampler.getStats();
    const missingSources: string[] = [];
    if (this.roadsStatus !== 'loaded') missingSources.push('taiz_roads.geojson');
    if (this.osmStatus !== 'loaded') missingSources.push('planet_44.011_13.553_4a27cdf1.osm.geojson');
    if (this.elevatedStatus !== 'loaded') missingSources.push('taiz_roads_elevated.geojson');

    return {
      demLoaded: this.elevationSampler.isReady(),
      demStats: stats,
      originElevationM: stats?.originElevationM ?? null,
      localBounds: this.elevationSampler.isReady() ? this.getPlayableLocalBounds() : null,
      roadsSourceStatus: this.roadsStatus,
      osmSourceStatus: this.osmStatus,
      elevatedRoadsStatus: this.elevatedStatus,
      missingSources,
      roadCount: this.lastRoadReport?.roads.length ?? 0,
      elevatedMatchedRoads: this.lastRoadReport?.elevatedMatchedCount ?? 0,
      buildingCount: this.lastBuildingReport?.buildings.length ?? 0,
      estimatedBuildingHeightCount: this.lastBuildingReport?.estimatedHeightCount ?? 0,
      poiCount: this.lastPoiReport?.pois.length ?? 0,
      terrainVertexCount: this.terrainResult?.vertexCount ?? 0,
      terrainTriangleCount: this.terrainResult?.triangleCount ?? 0,
    };
  }

  private disposeGeometryOnly(): void {
    this.spatialGrid.clear();
    if (this.terrainResult) {
      this.rootGroup.remove(this.terrainResult.group);
      this.terrainResult.dispose();
      this.terrainResult = null;
    }
    if (this.roadsResult) {
      this.rootGroup.remove(this.roadsResult.group);
      this.roadsResult.dispose();
      this.roadsResult = null;
    }
    if (this.buildingsResult) {
      this.rootGroup.remove(this.buildingsResult.group);
      this.buildingsResult.dispose();
      this.buildingsResult = null;
    }
  }

  public dispose(): void {
    this.disposeGeometryOnly();
  }
}
