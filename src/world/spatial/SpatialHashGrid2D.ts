import * as THREE from 'three';

export interface SpatialBoxItem {
  box: THREE.Box3;
  type: string;
}

/**
 * Lightweight 2D XZ uniform spatial hash grid for fast O(1) AABB lookups
 * without allocating Sets or temporary arrays inside the per-frame physics loop.
 */
export class SpatialHashGrid2D {
  private readonly cellSize: number;
  private readonly invCellSize: number;
  private items: SpatialBoxItem[] = [];
  private buckets = new Map<number, number[]>();
  private seenStamp: Uint32Array = new Uint32Array(0);
  private currentStamp = 0;

  constructor(cellSize: number = 28) {
    this.cellSize = Math.max(4, cellSize);
    this.invCellSize = 1 / this.cellSize;
  }

  private hashCell(cx: number, cz: number): number {
    // Szudzik-style signed pairing safe for [-32768..32767] cell coordinates (~900km coverage)
    const sx = cx >= 0 ? cx * 2 : -cx * 2 - 1;
    const sz = cz >= 0 ? cz * 2 : -cz * 2 - 1;
    return sx >= sz ? sx * sx + sx + sz : sz * sz + sx;
  }

  public clear(): void {
    this.items = [];
    this.buckets.clear();
    this.currentStamp = 0;
  }

  public get size(): number {
    return this.items.length;
  }

  public rebuild(items: SpatialBoxItem[]): void {
    this.clear();
    this.items = items;
    if (items.length === 0) return;

    if (this.seenStamp.length < items.length) {
      this.seenStamp = new Uint32Array(items.length);
    }

    for (let i = 0; i < items.length; i++) {
      const box = items[i].box;
      const minX = Math.floor(box.min.x * this.invCellSize);
      const maxX = Math.floor(box.max.x * this.invCellSize);
      const minZ = Math.floor(box.min.z * this.invCellSize);
      const maxZ = Math.floor(box.max.z * this.invCellSize);

      for (let cx = minX; cx <= maxX; cx++) {
        for (let cz = minZ; cz <= maxZ; cz++) {
          const key = this.hashCell(cx, cz);
          let list = this.buckets.get(key);
          if (!list) {
            list = [i];
            this.buckets.set(key, list);
          } else {
            list.push(i);
          }
        }
      }
    }
  }

  private nextStamp(): number {
    this.currentStamp++;
    if (this.currentStamp >= 0xfffffffe) {
      this.seenStamp.fill(0);
      this.currentStamp = 1;
    }
    return this.currentStamp;
  }

  public queryRadius(x: number, z: number, radiusMeters: number, out: SpatialBoxItem[]): SpatialBoxItem[] {
    out.length = 0;
    if (this.items.length === 0) return out;

    const minX = Math.floor((x - radiusMeters) * this.invCellSize);
    const maxX = Math.floor((x + radiusMeters) * this.invCellSize);
    const minZ = Math.floor((z - radiusMeters) * this.invCellSize);
    const maxZ = Math.floor((z + radiusMeters) * this.invCellSize);
    const stamp = this.nextStamp();

    for (let cx = minX; cx <= maxX; cx++) {
      for (let cz = minZ; cz <= maxZ; cz++) {
        const list = this.buckets.get(this.hashCell(cx, cz));
        if (!list) continue;
        for (let k = 0; k < list.length; k++) {
          const idx = list[k];
          if (this.seenStamp[idx] !== stamp) {
            this.seenStamp[idx] = stamp;
            out.push(this.items[idx]);
          }
        }
      }
    }

    return out;
  }

  public queryBox(box: THREE.Box3, out: SpatialBoxItem[]): SpatialBoxItem[] {
    out.length = 0;
    if (this.items.length === 0) return out;

    const minX = Math.floor(box.min.x * this.invCellSize);
    const maxX = Math.floor(box.max.x * this.invCellSize);
    const minZ = Math.floor(box.min.z * this.invCellSize);
    const maxZ = Math.floor(box.max.z * this.invCellSize);
    const stamp = this.nextStamp();

    for (let cx = minX; cx <= maxX; cx++) {
      for (let cz = minZ; cz <= maxZ; cz++) {
        const list = this.buckets.get(this.hashCell(cx, cz));
        if (!list) continue;
        for (let k = 0; k < list.length; k++) {
          const idx = list[k];
          if (this.seenStamp[idx] !== stamp) {
            this.seenStamp[idx] = stamp;
            out.push(this.items[idx]);
          }
        }
      }
    }

    return out;
  }
}
