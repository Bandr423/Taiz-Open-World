import { GeographicBoundingBox, TAIZ_WORLD_CONFIG } from '../../config/taizWorldConfig';
import { CoordinateConverter } from './CoordinateConverter';

export interface DEMPoint {
  row: number;
  col: number;
  latitude: number;
  longitude: number;
  elevationM: number;
}

export interface ElevationSampleResult {
  inBounds: boolean;
  elevationM: number | null;
  localY: number | null;
  status: 'ok' | 'out_of_dem_bounds' | 'not_loaded';
}

export interface DEMGridStats {
  loaded: boolean;
  rows: number;
  cols: number;
  totalPoints: number;
  isCompleteGrid: boolean;
  minLat: number;
  maxLat: number;
  minLon: number;
  maxLon: number;
  minElevationM: number;
  maxElevationM: number;
  meanElevationM: number;
  pilotMinElevationM: number;
  pilotMaxElevationM: number;
  originElevationM: number | null;
}

/**
 * Parses the authoritative 41x41 CSV DEM grid, verifies completeness, performs bilinear interpolation,
 * and reports explicit out-of-bounds status without fabricating heights outside DEM coverage.
 */
export class ElevationSampler {
  private rows = 0;
  private cols = 0;
  private grid: DEMPoint[][] = [];
  private latAxis: number[] = [];
  private lonAxis: number[] = [];
  private isLoaded = false;
  private isComplete = false;
  private stats: DEMGridStats | null = null;

  public loadFromCSV(
    csvText: string,
    expectedRows: number = TAIZ_WORLD_CONFIG.dem.expectedRows,
    expectedCols: number = TAIZ_WORLD_CONFIG.dem.expectedCols,
    pilotBounds: GeographicBoundingBox = TAIZ_WORLD_CONFIG.pilotBounds
  ): DEMGridStats {
    const lines = csvText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);

    if (lines.length < 2) {
      throw new Error('Elevation CSV does not contain header and data rows.');
    }

    const header = lines[0].split(',').map((h) => h.trim().toLowerCase());
    const idxRow = header.indexOf('row');
    const idxCol = header.indexOf('col');
    const idxLat = header.indexOf('latitude');
    const idxLon = header.indexOf('longitude');
    const idxElev = header.indexOf('elevation_m');

    if (idxRow < 0 || idxCol < 0 || idxLat < 0 || idxLon < 0 || idxElev < 0) {
      throw new Error(
        `Unexpected CSV header: "${lines[0]}". Expected row,col,latitude,longitude,elevation_m.`
      );
    }

    const points: DEMPoint[] = [];
    for (let i = 1; i < lines.length; i++) {
      const parts = lines[i].split(',');
      if (parts.length < 5) continue;
      const row = Number(parts[idxRow]);
      const col = Number(parts[idxCol]);
      const latitude = Number(parts[idxLat]);
      const longitude = Number(parts[idxLon]);
      const elevationM = Number(parts[idxElev]);

      if (
        !Number.isInteger(row) ||
        !Number.isInteger(col) ||
        !Number.isFinite(latitude) ||
        !Number.isFinite(longitude) ||
        !Number.isFinite(elevationM)
      ) {
        throw new Error(`Invalid numeric entry at CSV line ${i + 1}: "${lines[i]}"`);
      }

      points.push({ row, col, latitude, longitude, elevationM });
    }

    // Sort strictly by row ascending, then col ascending
    points.sort((a, b) => (a.row !== b.row ? a.row - b.row : a.col - b.col));

    const rowSet = new Set(points.map((p) => p.row));
    const colSet = new Set(points.map((p) => p.col));
    this.rows = rowSet.size;
    this.cols = colSet.size;

    const expectedTotal = expectedRows * expectedCols;
    this.isComplete =
      this.rows === expectedRows &&
      this.cols === expectedCols &&
      points.length === expectedTotal;

    if (!this.isComplete) {
      throw new Error(
        `DEM grid completeness check failed: got ${points.length} points (${this.rows}x${this.cols}), expected ${expectedTotal} (${expectedRows}x${expectedCols}).`
      );
    }

    this.grid = Array.from({ length: this.rows }, () => new Array<DEMPoint>(this.cols));
    for (const p of points) {
      if (p.row < 0 || p.row >= this.rows || p.col < 0 || p.col >= this.cols) {
        throw new Error(`Out-of-range grid indices row=${p.row}, col=${p.col}`);
      }
      this.grid[p.row][p.col] = p;
    }

    // Verify no missing cells
    for (let r = 0; r < this.rows; r++) {
      for (let c = 0; c < this.cols; c++) {
        if (!this.grid[r][c]) {
          throw new Error(`Missing DEM cell at row=${r}, col=${c}`);
        }
      }
    }

    this.latAxis = this.grid.map((rowArr) => rowArr[0].latitude);
    this.lonAxis = this.grid[0].map((cell) => cell.longitude);

    // Ensure strictly ascending lat/lon axes
    for (let r = 1; r < this.rows; r++) {
      if (this.latAxis[r] <= this.latAxis[r - 1]) {
        throw new Error('DEM latitude axis is not strictly ascending by row.');
      }
    }
    for (let c = 1; c < this.cols; c++) {
      if (this.lonAxis[c] <= this.lonAxis[c - 1]) {
        throw new Error('DEM longitude axis is not strictly ascending by col.');
      }
    }

    this.isLoaded = true;

    let minElev = Infinity;
    let maxElev = -Infinity;
    let sumElev = 0;
    let pilotMinElev = Infinity;
    let pilotMaxElev = -Infinity;

    for (const p of points) {
      if (p.elevationM < minElev) minElev = p.elevationM;
      if (p.elevationM > maxElev) maxElev = p.elevationM;
      sumElev += p.elevationM;

      if (
        p.longitude >= pilotBounds.west &&
        p.longitude <= pilotBounds.east &&
        p.latitude >= pilotBounds.south &&
        p.latitude <= pilotBounds.north
      ) {
        if (p.elevationM < pilotMinElev) pilotMinElev = p.elevationM;
        if (p.elevationM > pilotMaxElev) pilotMaxElev = p.elevationM;
      }
    }

    const originSample = this.sampleByLatLon(
      TAIZ_WORLD_CONFIG.origin.longitude,
      TAIZ_WORLD_CONFIG.origin.latitude
    );

    this.stats = {
      loaded: true,
      rows: this.rows,
      cols: this.cols,
      totalPoints: points.length,
      isCompleteGrid: this.isComplete,
      minLat: this.latAxis[0],
      maxLat: this.latAxis[this.rows - 1],
      minLon: this.lonAxis[0],
      maxLon: this.lonAxis[this.cols - 1],
      minElevationM: minElev,
      maxElevationM: maxElev,
      meanElevationM: sumElev / points.length,
      pilotMinElevationM: Number.isFinite(pilotMinElev) ? pilotMinElev : minElev,
      pilotMaxElevationM: Number.isFinite(pilotMaxElev) ? pilotMaxElev : maxElev,
      originElevationM: originSample.elevationM,
    };

    return this.stats;
  }

  public async loadFromUrl(url: string = TAIZ_WORLD_CONFIG.sources.demCsvUrl): Promise<DEMGridStats> {
    const res = await fetch(url);
    if (!res.ok) {
      throw new Error(`Failed to fetch DEM CSV from ${url}: HTTP ${res.status}`);
    }
    const text = await res.text();
    return this.loadFromCSV(text);
  }

  public getStats(): DEMGridStats | null {
    return this.stats ? { ...this.stats } : null;
  }

  public isReady(): boolean {
    return this.isLoaded;
  }

  /**
   * Checks whether (lon, lat) lies strictly inside the loaded DEM geographic rectangle.
   */
  public isWithinDEMBounds(longitude: number, latitude: number): boolean {
    if (!this.isLoaded) return false;
    return (
      longitude >= this.lonAxis[0] &&
      longitude <= this.lonAxis[this.cols - 1] &&
      latitude >= this.latAxis[0] &&
      latitude <= this.latAxis[this.rows - 1]
    );
  }

  /**
   * Bilinearly interpolates absolute elevation in meters at (longitude, latitude).
   * Never fabricates heights outside DEM bounds.
   */
  public sampleByLatLon(
    longitude: number,
    latitude: number,
    converter?: CoordinateConverter
  ): ElevationSampleResult {
    if (!this.isLoaded) {
      return { inBounds: false, elevationM: null, localY: null, status: 'not_loaded' };
    }

    if (!this.isWithinDEMBounds(longitude, latitude)) {
      return { inBounds: false, elevationM: null, localY: null, status: 'out_of_dem_bounds' };
    }

    const rIdx = this.findIntervalIndex(this.latAxis, latitude);
    const cIdx = this.findIntervalIndex(this.lonAxis, longitude);

    const lat0 = this.latAxis[rIdx];
    const lat1 = this.latAxis[rIdx + 1];
    const lon0 = this.lonAxis[cIdx];
    const lon1 = this.lonAxis[cIdx + 1];

    const ty = lat1 === lat0 ? 0 : (latitude - lat0) / (lat1 - lat0);
    const tx = lon1 === lon0 ? 0 : (longitude - lon0) / (lon1 - lon0);

    const z00 = this.grid[rIdx][cIdx].elevationM;
    const z10 = this.grid[rIdx][cIdx + 1].elevationM;
    const z01 = this.grid[rIdx + 1][cIdx].elevationM;
    const z11 = this.grid[rIdx + 1][cIdx + 1].elevationM;

    const z0 = z00 + (z10 - z00) * tx;
    const z1 = z01 + (z11 - z01) * tx;
    const elevationM = z0 + (z1 - z0) * ty;

    return {
      inBounds: true,
      elevationM,
      localY: converter ? converter.toLocalY(elevationM) : null,
      status: 'ok',
    };
  }

  public sampleByLocalXZ(
    x: number,
    z: number,
    converter: CoordinateConverter
  ): ElevationSampleResult {
    const { longitude, latitude } = converter.toWGS84(x, z);
    return this.sampleByLatLon(longitude, latitude, converter);
  }

  private findIntervalIndex(axis: number[], value: number): number {
    // Binary search for largest index i <= axis.length - 2 with axis[i] <= value
    let low = 0;
    let high = axis.length - 2;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if (axis[mid] <= value) {
        if (value <= axis[mid + 1]) {
          return mid;
        }
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    return Math.max(0, Math.min(axis.length - 2, low));
  }
}
