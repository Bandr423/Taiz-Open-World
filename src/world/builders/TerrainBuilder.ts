import * as THREE from 'three';
import { TAIZ_WORLD_CONFIG } from '../../config/taizWorldConfig';
import { CoordinateConverter, LocalBounds } from '../geospatial/CoordinateConverter';
import { ElevationSampler } from '../geospatial/ElevationSampler';

export interface BuiltTerrainResult {
  group: THREE.Group;
  terrainMesh: THREE.Mesh;
  localBounds: LocalBounds;
  vertexCount: number;
  triangleCount: number;
  minLocalY: number;
  maxLocalY: number;
  dispose: () => void;
}

function createMineralGroundTexture(maxAnisotropy: number): THREE.CanvasTexture {
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');

  if (ctx) {
    ctx.fillStyle = '#e5ded2';
    ctx.fillRect(0, 0, size, size);

    // Deterministic fine mineral soil & stone speckle
    let seed = 1337;
    const rand = () => {
      seed = (seed * 16807) % 2147483647;
      return (seed - 1) / 2147483646;
    };

    for (let i = 0; i < 3600; i++) {
      const x = rand() * size;
      const y = rand() * size;
      const r = 0.6 + rand() * 1.8;
      const shade = Math.floor(195 + (rand() - 0.5) * 48);
      ctx.fillStyle = `rgb(${shade}, ${Math.floor(shade * 0.94)}, ${Math.floor(shade * 0.84)})`;
      ctx.fillRect(x, y, r, r);
    }
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(48, 48);
  tex.anisotropy = Math.max(1, maxAnisotropy);
  return tex;
}

/**
 * Generates a continuous 3D terrain mesh from real CSV DEM samples within the pilot bounding box,
 * with slope-reactive vertex coloring, PBR stone/soil texture, and horizon skirt.
 */
export class TerrainBuilder {
  public static build(params: {
    elevationSampler: ElevationSampler;
    converter: CoordinateConverter;
    subdivisions?: number;
    maxAnisotropy?: number;
  }): BuiltTerrainResult {
    const { elevationSampler, converter } = params;
    const segX = params.subdivisions ?? TAIZ_WORLD_CONFIG.terrain.meshSegmentsX;
    const segZ = params.subdivisions ?? TAIZ_WORLD_CONFIG.terrain.meshSegmentsZ;
    const localBounds = converter.getLocalBounds(TAIZ_WORLD_CONFIG.pilotBounds);

    const cols = segX + 1;
    const rows = segZ + 1;
    const vertexCount = cols * rows;

    const positions = new Float32Array(vertexCount * 3);
    const uvs = new Float32Array(vertexCount * 2);
    const colors = new Float32Array(vertexCount * 3);
    const indices = new Uint32Array(segX * segZ * 6);

    let minLocalY = Infinity;
    let maxLocalY = -Infinity;

    for (let rz = 0; rz < rows; rz++) {
      const tz = rz / segZ;
      const z = localBounds.minZ + tz * localBounds.depthMeters;

      for (let cx = 0; cx < cols; cx++) {
        const tx = cx / segX;
        const x = localBounds.minX + tx * localBounds.widthMeters;

        const sample = elevationSampler.sampleByLocalXZ(x, z, converter);
        const y = sample.inBounds && sample.localY !== null ? sample.localY : 0;

        if (y < minLocalY) minLocalY = y;
        if (y > maxLocalY) maxLocalY = y;

        const idx = rz * cols + cx;
        positions[idx * 3] = x;
        positions[idx * 3 + 1] = y;
        positions[idx * 3 + 2] = z;

        uvs[idx * 2] = tx;
        uvs[idx * 2 + 1] = tz;
      }
    }

    let ptr = 0;
    for (let rz = 0; rz < segZ; rz++) {
      for (let cx = 0; cx < segX; cx++) {
        const a = rz * cols + cx;
        const b = a + 1;
        const c = (rz + 1) * cols + cx;
        const d = c + 1;

        indices[ptr++] = a;
        indices[ptr++] = c;
        indices[ptr++] = b;

        indices[ptr++] = b;
        indices[ptr++] = c;
        indices[ptr++] = d;
      }
    }

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    geometry.setIndex(new THREE.BufferAttribute(indices, 1));
    geometry.computeVertexNormals();

    // Slope & elevation-driven vertex tinting (Jabal Sabir basalt cliffs vs valley ochre soil)
    const normalAttr = geometry.getAttribute('normal') as THREE.BufferAttribute;
    const elevRange = Math.max(1, maxLocalY - minLocalY);
    const colorValley = new THREE.Color(0xc4a278);
    const colorMidSlope = new THREE.Color(0x9b7c59);
    const colorSteepRock = new THREE.Color(0x5b5046);
    const colorHighRidge = new THREE.Color(0x88745b);
    const tmpColor = new THREE.Color();

    for (let i = 0; i < vertexCount; i++) {
      const ny = normalAttr.getY(i);
      const y = positions[i * 3 + 1];
      const slopeSteepness = Math.max(0, Math.min(1, 1 - ny));
      const heightRatio = (y - minLocalY) / elevRange;

      tmpColor.copy(colorValley).lerp(colorMidSlope, Math.min(1, heightRatio * 1.1));
      if (heightRatio > 0.65) {
        tmpColor.lerp(colorHighRidge, (heightRatio - 0.65) / 0.35);
      }
      if (slopeSteepness > 0.08) {
        tmpColor.lerp(colorSteepRock, Math.min(1, slopeSteepness * 3.2));
      }

      colors[i * 3] = tmpColor.r;
      colors[i * 3 + 1] = tmpColor.g;
      colors[i * 3 + 2] = tmpColor.b;
    }

    geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    geometry.computeBoundingBox();
    geometry.computeBoundingSphere();

    const groundTex =
      typeof document !== 'undefined'
        ? createMineralGroundTexture(params.maxAnisotropy ?? 4)
        : null;

    const material = new THREE.MeshStandardMaterial({
      vertexColors: true,
      map: groundTex,
      roughness: 0.94,
      metalness: 0.04,
    });

    const terrainMesh = new THREE.Mesh(geometry, material);
    terrainMesh.name = 'Ground';
    terrainMesh.receiveShadow = true;
    terrainMesh.castShadow = false;
    terrainMesh.userData.isGISTerrain = true;

    const group = new THREE.Group();
    group.name = 'GIS_Terrain_Group';
    group.add(terrainMesh);

    // Subtle outer horizon apron below pilot terrain edge to avoid harsh void drop-off
    const outerSpan = Math.max(localBounds.widthMeters, localBounds.depthMeters) * 2.6;
    const apronGeo = new THREE.PlaneGeometry(outerSpan, outerSpan);
    apronGeo.rotateX(-Math.PI / 2);
    const apronMat = new THREE.MeshStandardMaterial({
      color: 0x7b6650,
      roughness: 0.98,
      metalness: 0.02,
    });
    const apronMesh = new THREE.Mesh(apronGeo, apronMat);
    apronMesh.position.set(
      (localBounds.minX + localBounds.maxX) * 0.5,
      minLocalY - TAIZ_WORLD_CONFIG.terrain.skirtDepthMeters,
      (localBounds.minZ + localBounds.maxZ) * 0.5
    );
    apronMesh.receiveShadow = true;
    group.add(apronMesh);

    return {
      group,
      terrainMesh,
      localBounds,
      vertexCount,
      triangleCount: segX * segZ * 2,
      minLocalY,
      maxLocalY,
      dispose: () => {
        geometry.dispose();
        material.dispose();
        groundTex?.dispose();
        apronGeo.dispose();
        apronMat.dispose();
      },
    };
  }
}
