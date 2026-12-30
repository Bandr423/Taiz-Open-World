import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { TAIZ_WORLD_CONFIG } from '../../config/taizWorldConfig';
import { CoordinateConverter } from '../geospatial/CoordinateConverter';
import { ElevationSampler } from '../geospatial/ElevationSampler';
import { ProcessedRoad, ProcessedRoadPoint } from '../geospatial/RoadProcessor';

export interface BuiltRoadsResult {
  group: THREE.Group;
  roadCount: number;
  meshCount: number;
  dispose: () => void;
}

function resampleRoadPoints(
  points: ProcessedRoadPoint[],
  stepMeters: number,
  elevationSampler: ElevationSampler,
  converter: CoordinateConverter,
  preferInterpolatedZ: boolean
): THREE.Vector3[] {
  if (points.length < 2) return [];
  const result: THREE.Vector3[] = [];

  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const dist = Math.hypot(dx, dz);
    const steps = Math.max(1, Math.ceil(dist / stepMeters));

    for (let s = 0; s < steps; s++) {
      const t = s / steps;
      const x = a.x + dx * t;
      const z = a.z + dz * t;
      let y = a.y + (b.y - a.y) * t;

      const dem = elevationSampler.sampleByLocalXZ(x, z, converter);
      if (dem.inBounds && dem.localY !== null) {
        if (!preferInterpolatedZ || s > 0) {
          // Ensure long segments between sparse nodes follow intermediate DEM curvature instead of cutting underground
          y = Math.max(y, dem.localY);
          if (!preferInterpolatedZ) y = dem.localY;
        } else {
          y = Math.max(y, dem.localY);
        }
      }
      result.push(new THREE.Vector3(x, y, z));
    }
  }

  const last = points[points.length - 1];
  const lastDem = elevationSampler.sampleByLocalXZ(last.x, last.z, converter);
  const lastY =
    lastDem.inBounds && lastDem.localY !== null
      ? Math.max(last.y, lastDem.localY)
      : last.y;
  result.push(new THREE.Vector3(last.x, lastY, last.z));
  return result;
}

function buildRibbonGeometry(
  pts: THREE.Vector3[],
  width: number,
  yOffset: number,
  elevationSampler: ElevationSampler,
  converter: CoordinateConverter,
  roadHalfWidthForPlane?: number
): THREE.BufferGeometry | null {
  if (pts.length < 2) return null;
  const halfW = width * 0.5;
  const planeHalfW = (roadHalfWidthForPlane ?? width) * 0.5;
  const count = pts.length;
  const positions = new Float32Array(count * 2 * 3);
  const uvs = new Float32Array(count * 2 * 2);
  const indices: number[] = [];

  let accumDist = 0;
  const dir = new THREE.Vector3();
  const perp = new THREE.Vector3();
  const planePerp = new THREE.Vector3();

  for (let i = 0; i < count; i++) {
    const curr = pts[i];
    const prev = pts[Math.max(0, i - 1)];
    const next = pts[Math.min(count - 1, i + 1)];

    if (i > 0) {
      accumDist += Math.hypot(curr.x - prev.x, curr.z - prev.z);
    }

    dir.set(next.x - prev.x, 0, next.z - prev.z);
    if (dir.lengthSq() < 1e-6) {
      dir.set(0, 0, 1);
    } else {
      dir.normalize();
    }

    // Perpendicular vector in XZ plane
    perp.set(-dir.z, 0, dir.x).multiplyScalar(halfW);
    planePerp.set(-dir.z, 0, dir.x).multiplyScalar(planeHalfW);

    const lx = curr.x - perp.x;
    const lz = curr.z - perp.z;
    const rx = curr.x + perp.x;
    const rz = curr.z + perp.z;

    const pLeftDem = elevationSampler.sampleByLocalXZ(curr.x - planePerp.x, curr.z - planePerp.z, converter);
    const pRightDem = elevationSampler.sampleByLocalXZ(curr.x + planePerp.x, curr.z + planePerp.z, converter);

    const pLeftY =
      pLeftDem.inBounds && pLeftDem.localY !== null
        ? Math.max(curr.y, pLeftDem.localY)
        : curr.y;
    const pRightY =
      pRightDem.inBounds && pRightDem.localY !== null
        ? Math.max(curr.y, pRightDem.localY)
        : curr.y;

    let leftY: number;
    let rightY: number;

    if (roadHalfWidthForPlane !== undefined) {
      // Centerline stripe sits cleanly on top of the road ribbon's interpolated cross-section plane
      const planeCenterY = 0.5 * (pLeftY + pRightY);
      const t = halfW / Math.max(planeHalfW, halfW);
      leftY = planeCenterY + (pLeftY - planeCenterY) * t + yOffset;
      rightY = planeCenterY + (pRightY - planeCenterY) * t + yOffset;
    } else {
      leftY = pLeftY + yOffset;
      rightY = pRightY + yOffset;
    }

    const vIdx = i * 2;
    positions[vIdx * 3] = lx;
    positions[vIdx * 3 + 1] = leftY;
    positions[vIdx * 3 + 2] = lz;

    positions[(vIdx + 1) * 3] = rx;
    positions[(vIdx + 1) * 3 + 1] = rightY;
    positions[(vIdx + 1) * 3 + 2] = rz;

    uvs[vIdx * 2] = 0;
    uvs[vIdx * 2 + 1] = accumDist / width;
    uvs[(vIdx + 1) * 2] = 1;
    uvs[(vIdx + 1) * 2 + 1] = accumDist / width;

    if (i < count - 1) {
      const a = vIdx;
      const b = vIdx + 1;
      const c = vIdx + 2;
      const d = vIdx + 3;
      indices.push(a, b, c, b, d, c);
    }
  }

  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geom.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geom.setIndex(indices);
  geom.computeVertexNormals();
  return geom;
}

function yieldFrameSlice(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function finalizeRoadMeshes(
  group: THREE.Group,
  byClass: Map<string, THREE.BufferGeometry[]>,
  centerLineGeoms: THREE.BufferGeometry[],
  roadCount: number
): BuiltRoadsResult {
  const geometriesToDispose: THREE.BufferGeometry[] = [];
  const materialsToDispose: THREE.Material[] = [];
  let meshCount = 0;

  byClass.forEach((geoms, highway) => {
    if (geoms.length === 0) return;
    const merged = mergeGeometries(geoms, false);
    geoms.forEach((g) => g.dispose());
    if (!merged) return;

    merged.computeBoundingBox();
    merged.computeBoundingSphere();

    const style = TAIZ_WORLD_CONFIG.roads.stylesByHighway[highway];
    const mat = new THREE.MeshStandardMaterial({
      color: style?.color ?? 0x2a2c30,
      roughness: 0.85,
      metalness: 0.05,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });

    const mesh = new THREE.Mesh(merged, mat);
    mesh.name = `GIS_Roads_${highway}`;
    mesh.receiveShadow = true;
    mesh.castShadow = false;
    group.add(mesh);

    geometriesToDispose.push(merged);
    materialsToDispose.push(mat);
    meshCount++;
  });

  if (centerLineGeoms.length > 0) {
    const mergedLines = mergeGeometries(centerLineGeoms, false);
    centerLineGeoms.forEach((g) => g.dispose());
    if (mergedLines) {
      mergedLines.computeBoundingBox();
      mergedLines.computeBoundingSphere();
      const lineMat = new THREE.MeshStandardMaterial({
        color: 0xe6d690,
        roughness: 0.6,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -2,
      });
      const lineMesh = new THREE.Mesh(mergedLines, lineMat);
      lineMesh.name = 'GIS_Road_Markings';
      lineMesh.receiveShadow = true;
      group.add(lineMesh);

      geometriesToDispose.push(mergedLines);
      materialsToDispose.push(lineMat);
      meshCount++;
    }
  }

  return {
    group,
    roadCount,
    meshCount,
    dispose: () => {
      geometriesToDispose.forEach((g) => g.dispose());
      materialsToDispose.forEach((m) => m.dispose());
    },
  };
}

function appendRoadGeometry(
  road: ProcessedRoad,
  elevationSampler: ElevationSampler,
  converter: CoordinateConverter,
  byClass: Map<string, THREE.BufferGeometry[]>,
  centerLineGeoms: THREE.BufferGeometry[]
): void {
  const style = TAIZ_WORLD_CONFIG.roads.stylesByHighway[road.highway] ?? {
    width: TAIZ_WORLD_CONFIG.roads.defaultWidth,
    color: 0x2d2f34,
    yOffset: TAIZ_WORLD_CONFIG.roads.minYOffsetAboveTerrain,
    hasCenterLine: false,
    priority: 3,
  };

  const sampledPts = resampleRoadPoints(
    road.points,
    TAIZ_WORLD_CONFIG.roads.sampleStepMeters,
    elevationSampler,
    converter,
    road.hasInterpolatedZ
  );

  const ribbon = buildRibbonGeometry(
    sampledPts,
    road.widthMeters,
    style.yOffset,
    elevationSampler,
    converter
  );
  if (!ribbon) return;

  const list = byClass.get(road.highway) ?? [];
  list.push(ribbon);
  byClass.set(road.highway, list);

  if (style.hasCenterLine) {
    const stripe = buildRibbonGeometry(
      sampledPts,
      0.26,
      style.yOffset + 0.04,
      elevationSampler,
      converter,
      road.widthMeters
    );
    if (stripe) centerLineGeoms.push(stripe);
  }
}

/**
 * Builds terrain-conforming 3D road ribbons merged by OSM highway class for low draw calls.
 * Never creates fabricated roads when input list is empty.
 */
export class RoadBuilder {
  public static build(params: {
    roads: ProcessedRoad[];
    elevationSampler: ElevationSampler;
    converter: CoordinateConverter;
  }): BuiltRoadsResult {
    const group = new THREE.Group();
    group.name = 'GIS_Roads_Group';

    if (params.roads.length === 0) {
      return {
        group,
        roadCount: 0,
        meshCount: 0,
        dispose: () => {},
      };
    }

    const byClass = new Map<string, THREE.BufferGeometry[]>();
    const centerLineGeoms: THREE.BufferGeometry[] = [];

    for (const road of params.roads) {
      appendRoadGeometry(
        road,
        params.elevationSampler,
        params.converter,
        byClass,
        centerLineGeoms
      );
    }

    return finalizeRoadMeshes(group, byClass, centerLineGeoms, params.roads.length);
  }

  public static async buildAsync(params: {
    roads: ProcessedRoad[];
    elevationSampler: ElevationSampler;
    converter: CoordinateConverter;
    isCancelled?: () => boolean;
    onProgress?: (ratio: number) => void;
    sliceBudgetMs?: number;
  }): Promise<BuiltRoadsResult> {
    const group = new THREE.Group();
    group.name = 'GIS_Roads_Group';

    if (params.roads.length === 0) {
      return {
        group,
        roadCount: 0,
        meshCount: 0,
        dispose: () => {},
      };
    }

    const byClass = new Map<string, THREE.BufferGeometry[]>();
    const centerLineGeoms: THREE.BufferGeometry[] = [];
    const budgetMs = params.sliceBudgetMs ?? 6.5;
    let sliceStart = typeof performance !== 'undefined' ? performance.now() : Date.now();

    for (let i = 0; i < params.roads.length; i++) {
      if (params.isCancelled?.()) {
        byClass.forEach((geoms) => geoms.forEach((g) => g.dispose()));
        centerLineGeoms.forEach((g) => g.dispose());
        return { group, roadCount: 0, meshCount: 0, dispose: () => {} };
      }

      appendRoadGeometry(
        params.roads[i],
        params.elevationSampler,
        params.converter,
        byClass,
        centerLineGeoms
      );

      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      if (now - sliceStart >= budgetMs && i + 1 < params.roads.length) {
        params.onProgress?.((i + 1) / params.roads.length);
        await yieldFrameSlice();
        sliceStart = typeof performance !== 'undefined' ? performance.now() : Date.now();
      }
    }

    params.onProgress?.(1);
    return finalizeRoadMeshes(group, byClass, centerLineGeoms, params.roads.length);
  }
}
