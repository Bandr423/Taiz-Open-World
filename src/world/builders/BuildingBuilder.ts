import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { TAIZ_WORLD_CONFIG } from '../../config/taizWorldConfig';
import { ProcessedBuilding } from '../geospatial/BuildingProcessor';

export interface BuiltBuildingsResult {
  group: THREE.Group;
  buildingCount: number;
  solidBounds: { box: THREE.Box3; type: string }[];
  dispose: () => void;
}

const TAIZ_STONE_PALETTE = [
  0xb99d7a, // Ochre Yemeni stone
  0x8b6a4b, // Warm sandstone
  0x6d6159, // Taiz volcanic basalt
  0xd6cbbd, // Whitewashed lime plaster (Nura)
];

function createBuildingExtrusion(b: ProcessedBuilding): THREE.BufferGeometry | null {
  if (b.outerRing.length < 3) return null;

  // Map local XZ (x, z) -> Shape (x, -z) so rotating -PI/2 around X yields exact (x, 0, z)
  const shape = new THREE.Shape();
  shape.moveTo(b.outerRing[0].x, -b.outerRing[0].z);
  for (let i = 1; i < b.outerRing.length; i++) {
    shape.lineTo(b.outerRing[i].x, -b.outerRing[i].z);
  }
  shape.closePath();

  for (const holeRing of b.holes) {
    if (holeRing.length < 3) continue;
    const hole = new THREE.Path();
    hole.moveTo(holeRing[0].x, -holeRing[0].z);
    for (let i = 1; i < holeRing.length; i++) {
      hole.lineTo(holeRing[i].x, -holeRing[i].z);
    }
    hole.closePath();
    shape.holes.push(hole);
  }

  const sink = TAIZ_WORLD_CONFIG.buildings.foundationSinkMeters;
  const startY = b.minCornerLocalY - sink;
  const topY = b.baseLocalY + b.heightMeters;
  const totalExtrudeDepth = Math.max(2.5, topY - startY);

  const geom = new THREE.ExtrudeGeometry(shape, {
    depth: totalExtrudeDepth,
    bevelEnabled: false,
    steps: 1,
  });

  geom.rotateX(-Math.PI / 2);
  geom.translate(0, startY, 0);
  // Normalize to non-indexed so mergeGeometries succeeds uniformly
  const nonIndexed = geom.index ? geom.toNonIndexed() : geom;
  if (nonIndexed !== geom) geom.dispose();
  return nonIndexed;
}

function yieldBuildingSlice(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function finalizeBuildingBuckets(
  group: THREE.Group,
  buckets: THREE.BufferGeometry[][],
  buildingCount: number,
  solidBounds: { box: THREE.Box3; type: string }[]
): BuiltBuildingsResult {
  const geometriesToDispose: THREE.BufferGeometry[] = [];
  const materialsToDispose: THREE.Material[] = [];

  buckets.forEach((geoms, idx) => {
    if (geoms.length === 0) return;
    const merged = mergeGeometries(geoms, false);
    geoms.forEach((g) => g.dispose());
    if (!merged) return;

    merged.computeBoundingBox();
    merged.computeBoundingSphere();

    const mat = new THREE.MeshStandardMaterial({
      color: TAIZ_STONE_PALETTE[idx],
      roughness: idx === 3 ? 0.8 : 0.9,
      metalness: 0.05,
    });

    const mesh = new THREE.Mesh(merged, mat);
    mesh.name = `GIS_Buildings_Palette_${idx}`;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    group.add(mesh);

    geometriesToDispose.push(merged);
    materialsToDispose.push(mat);
  });

  return {
    group,
    buildingCount,
    solidBounds,
    dispose: () => {
      geometriesToDispose.forEach((g) => g.dispose());
      materialsToDispose.forEach((m) => m.dispose());
    },
  };
}

/**
 * Builds 3D Yemeni-toned buildings from processed OSM polygon footprints,
 * merging geometry by stone palette and generating AABB collision bounds.
 */
export class BuildingBuilder {
  public static build(buildings: ProcessedBuilding[]): BuiltBuildingsResult {
    const group = new THREE.Group();
    group.name = 'GIS_Buildings_Group';

    const solidBounds: { box: THREE.Box3; type: string }[] = [];

    if (buildings.length === 0) {
      return {
        group,
        buildingCount: 0,
        solidBounds,
        dispose: () => {},
      };
    }

    const buckets: THREE.BufferGeometry[][] = TAIZ_STONE_PALETTE.map(() => []);

    buildings.forEach((b, idx) => {
      const geom = createBuildingExtrusion(b);
      if (!geom) return;

      geom.computeBoundingBox();
      if (geom.boundingBox) {
        solidBounds.push({
          box: geom.boundingBox.clone(),
          type: `gis_building_${b.buildingType}`,
        });
      }

      const paletteIdx =
        b.buildingType === 'mosque' ? 3 : idx % TAIZ_STONE_PALETTE.length;
      buckets[paletteIdx].push(geom);
    });

    return finalizeBuildingBuckets(group, buckets, buildings.length, solidBounds);
  }

  public static async buildAsync(
    buildings: ProcessedBuilding[],
    options?: {
      isCancelled?: () => boolean;
      onProgress?: (ratio: number) => void;
      sliceBudgetMs?: number;
    }
  ): Promise<BuiltBuildingsResult> {
    const group = new THREE.Group();
    group.name = 'GIS_Buildings_Group';
    const solidBounds: { box: THREE.Box3; type: string }[] = [];

    if (buildings.length === 0) {
      return {
        group,
        buildingCount: 0,
        solidBounds,
        dispose: () => {},
      };
    }

    const buckets: THREE.BufferGeometry[][] = TAIZ_STONE_PALETTE.map(() => []);
    const budgetMs = options?.sliceBudgetMs ?? 6.5;
    let sliceStart = typeof performance !== 'undefined' ? performance.now() : Date.now();

    for (let idx = 0; idx < buildings.length; idx++) {
      if (options?.isCancelled?.()) {
        buckets.forEach((geoms) => geoms.forEach((g) => g.dispose()));
        return { group, buildingCount: 0, solidBounds: [], dispose: () => {} };
      }

      const b = buildings[idx];
      const geom = createBuildingExtrusion(b);
      if (geom) {
        geom.computeBoundingBox();
        if (geom.boundingBox) {
          solidBounds.push({
            box: geom.boundingBox.clone(),
            type: `gis_building_${b.buildingType}`,
          });
        }
        const paletteIdx =
          b.buildingType === 'mosque' ? 3 : idx % TAIZ_STONE_PALETTE.length;
        buckets[paletteIdx].push(geom);
      }

      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      if (now - sliceStart >= budgetMs && idx + 1 < buildings.length) {
        options?.onProgress?.((idx + 1) / buildings.length);
        await yieldBuildingSlice();
        sliceStart = typeof performance !== 'undefined' ? performance.now() : Date.now();
      }
    }

    options?.onProgress?.(1);
    return finalizeBuildingBuckets(group, buckets, buildings.length, solidBounds);
  }
}
