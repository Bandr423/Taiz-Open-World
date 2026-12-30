import * as THREE from 'three';
import { SpatialBoxItem, SpatialHashGrid2D } from '../world/spatial/SpatialHashGrid2D';

export interface VehicleUpdateParams {
  keysPressed: { [key: string]: boolean };
  currentPos: THREE.Vector3;
  currentAngle: number;
  currentVelocity: number;
  steerAngle: number;
  steerInput?: number; // -1 (right) .. 0 .. +1 (left)
  delta: number;
  solidBounds: SpatialBoxItem[];
  spatialGrid?: SpatialHashGrid2D;
  modelType: 'shas' | 'hilux' | 'hiace' | 'motorcycle' | 'aircraft';
}

export interface VehicleState {
  position: THREE.Vector3;
  angle: number;
  velocity: number;
  steerAngle: number;
  bodyRoll: number;   // Roll in radians (due to centrifugal force & terrain slope)
  bodyPitch: number;  // Pitch in radians (due to acceleration, braking & terrain incline)
  suspensionOffsets: number[]; // 4 offsets (FL, FR, RL, RR) for bumpy ride over terrain
  isDrifting: boolean;
  enginePitchFactor: number;
}

export type TerrainHeightProvider = (x: number, z: number) => number;

export interface WorldBounds2D {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

export class VehicleController {
  // Physical parameters of Toyota Land Cruiser
  private readonly mass = 1950; // kg
  private readonly gravity = 9.81; // m/s^2
  private readonly wheelbase = 2.8; // meters
  private readonly trackWidth = 1.6; // meters
  
  // Spring suspension constants for Hooke's Law
  private readonly springK = 18000; // N/m
  private readonly dampC = 1500;    // Ns/m
  private suspensionVelocity = [0, 0, 0, 0];
  private suspensionCompression = [0, 0, 0, 0];

  // Dynamic state history
  private prevVelocity = 0;
  private driftFactor = 0.0;

  // Pluggable GIS terrain height provider and world boundaries
  private customHeightProvider: TerrainHeightProvider | null = null;
  private worldBounds: WorldBounds2D | null = null;

  // Pre-allocated collision & sampling objects to eliminate GC pressure
  private readonly carBoxTmp = new THREE.Box3();
  private readonly carMinTmp = new THREE.Vector3();
  private readonly carMaxTmp = new THREE.Vector3();
  private readonly samplePosTmp = new THREE.Vector3();
  private readonly forwardVecTmp = new THREE.Vector3();
  private readonly rightVecTmp = new THREE.Vector3();
  private readonly frontSampleTmp = new THREE.Vector3();
  private readonly rearSampleTmp = new THREE.Vector3();
  private readonly leftSampleTmp = new THREE.Vector3();
  private readonly rightSampleTmp = new THREE.Vector3();
  private readonly nearbySolidsTmp: SpatialBoxItem[] = [];

  public setTerrainHeightProvider(provider: TerrainHeightProvider | null): void {
    this.customHeightProvider = provider;
  }

  public setWorldBounds(bounds: WorldBounds2D | null): void {
    this.worldBounds = bounds;
  }

  /**
   * Returns ground height at (x, z) using the active GIS DEM sampler when configured,
   * or falls back to the procedural Taiz terrain curve.
   */
  public getTerrainHeight(x: number, z: number): number {
    if (this.customHeightProvider) {
      return this.customHeightProvider(x, z);
    }
    return this.getProceduralTerrainHeight(x, z);
  }

  /**
   * Calculates continuous procedurally detailed elevation profile of Jebel Saber slopes.
   * Flat asphalt valley streets are at 0.0, and slopes rise naturally up Jebel Saber foothills.
   */
  public getProceduralTerrainHeight(x: number, z: number): number {
    // Keep coordinates within map bounds
    const clampX = Math.max(-250, Math.min(250, x));
    const clampZ = Math.max(-250, Math.min(250, z));

    // 1. Check if we are on any of the paved road systems.
    // Paved roads are flat or rise at a smooth gradual slope.
    
    // Road A: Central Main Street (X from -6 to 6, Z from -250 to 250)
    if (Math.abs(clampX) < 6.0) {
      // Smoothly slope up as it enters the mountain area in the south
      if (clampZ < -160) {
        return Math.max(0, (-160 - clampZ) * 0.12);
      }
      return 0;
    }

    // Road B: Al-Mudhaffar Avenue (Z from -26 to -14, X from -250 to 250)
    if (Math.abs(clampZ + 20) < 6.0) {
      return 0;
    }

    // Road C: Al Hawban Highway (Z from 142 to 158, X from -250 to 250)
    if (Math.abs(clampZ - 150) < 8.0) {
      return 0.1;
    }

    // Road D: Bab Musa Secondary Road (X from -125 to -115, Z from -250 to 250)
    if (Math.abs(clampX + 120) < 5.0) {
      return 0;
    }

    // Road E: Souq Al Qahira Road (X from 115 to 125, Z from -250 to 250)
    if (Math.abs(clampX - 120) < 5.0) {
      return 0;
    }

    // Road F: Mountain Saber Winding Road (Z is between -240 and -160)
    // S-curve winding up the southern mountains: x = sin(z * 0.05) * 60
    const windingCenter = Math.sin(clampZ * 0.05) * 60;
    if (Math.abs(clampX - windingCenter) < 7.0 && clampZ < -150) {
      // Altitude increases as we go deeper south (negative Z)
      return Math.max(0, (-150 - clampZ) * 0.18);
    }

    // 2. Sidewalk curb bump (elevated slabs at height 0.2 when near sidewalks)
    let curbHeight = 0;
    const absX = Math.abs(clampX);
    if (absX >= 6.0 && absX <= 10.0 && Math.abs(clampZ) < 130) {
      curbHeight = 0.18;
    }

    // 3. Al-Mudhaffar Mountain terrace/mountain steps (elevated level plateau)
    // Coordinates: X from -47 to -25, Z from -50 to -30
    if (clampX >= -47 && clampX <= -25 && clampZ >= -50 && clampZ <= -30) {
      return 2.5; // Flat terrace level
    }

    // 4. Mount Saber foothills slope profile
    // Foothills begin climbing exponentially as we get further from the central streets.
    let slopeHeight = 0;

    // West mountain slope (climbing as X goes negative)
    if (clampX < -25) {
      const slopeFactor = Math.abs(clampX + 25) * 0.09;
      slopeHeight += Math.pow(slopeFactor, 1.4);
    }
    // East mountain slope (climbing as X goes positive)
    if (clampX > 25) {
      const slopeFactor = (clampX - 25) * 0.08;
      slopeHeight += Math.pow(slopeFactor, 1.3);
    }
    // South mountain ridge (Z < -150 or Z > 40)
    if (clampZ > 40) {
      slopeHeight += Math.pow((clampZ - 40) * 0.06, 1.5);
    }
    if (clampZ < -120) {
      slopeHeight += Math.pow(Math.abs(clampZ + 120) * 0.08, 1.6);
    }

    // Cap the maximum height climb to prevent flyaway anomalies
    return Math.min(26.0, slopeHeight + curbHeight);
  }

  /**
   * Resolves vehicle physics step including lateral tire slide, spring suspension, and slope gravity.
   */
  public update(params: VehicleUpdateParams): VehicleState {
    const { keysPressed, currentPos, currentAngle, currentVelocity, steerAngle, delta, solidBounds, modelType } = params;

    // Adjust variables based on vehicle model
    let maxSpeed = 16.5; 
    let maxReverseSpeed = -6.0;
    let enginePower = 16.5; 
    let brakeForce = 32.0;
    let baseFriction = 1.9;

    if (modelType === 'hilux') {
      maxSpeed = 18.0; // Sporty and fast
      enginePower = 18.0;
      baseFriction = 2.0;
    } else if (modelType === 'hiace') {
      maxSpeed = 13.0; // Bulky commuter bus
      enginePower = 13.5;
      baseFriction = 1.7;
    } else if (modelType === 'motorcycle') {
      maxSpeed = 23.0; // Super agile and fast motorcycle
      enginePower = 21.0;
      baseFriction = 2.3;
    } else if (modelType === 'aircraft') {
      maxSpeed = 34.0; // Fast aircraft flying over Taiz
      enginePower = 28.0;
      baseFriction = 0.5; // Very low drag once in air
    }

    // 1. Heading vectors (zero-allocation)
    this.forwardVecTmp.set(Math.sin(currentAngle), 0, Math.cos(currentAngle)).normalize();
    this.rightVecTmp.set(this.forwardVecTmp.z, 0, -this.forwardVecTmp.x).normalize();

    // 2. Incline Slope Calculations (sampling heights at front & rear of wheelbase)
    this.frontSampleTmp.copy(currentPos).addScaledVector(this.forwardVecTmp, this.wheelbase * 0.5);
    this.rearSampleTmp.copy(currentPos).addScaledVector(this.forwardVecTmp, -this.wheelbase * 0.5);

    const heightFront = this.getTerrainHeight(this.frontSampleTmp.x, this.frontSampleTmp.z);
    const heightRear = this.getTerrainHeight(this.rearSampleTmp.x, this.rearSampleTmp.z);

    const heightDelta = heightFront - heightRear;
    const slopeAngle = Math.atan2(heightDelta, this.wheelbase); // pitch of terrain slope

    // 3. Side Slope / Lateral Tilt Calculations (sampling left & right of track width)
    this.leftSampleTmp.copy(currentPos).addScaledVector(this.rightVecTmp, this.trackWidth * 0.5);
    this.rightSampleTmp.copy(currentPos).addScaledVector(this.rightVecTmp, -this.trackWidth * 0.5);

    const heightLeft = this.getTerrainHeight(this.leftSampleTmp.x, this.leftSampleTmp.z);
    const heightRight = this.getTerrainHeight(this.rightSampleTmp.x, this.rightSampleTmp.z);

    const tiltDelta = heightLeft - heightRight;
    const bankAngle = Math.atan2(tiltDelta, this.trackWidth); // roll of terrain bank

    // 4. Resolve Gravity resistance force (F = m * g * sin(theta))
    const gravityForce = -this.mass * this.gravity * Math.sin(slopeAngle);
    const slopeAccelResistance = (gravityForce / this.mass) * 1.5;

    // 5. Apply Inputs for Velocity
    let targetVelocity = currentVelocity;
    let acceleration = 0;
    const isHandbraking = keysPressed['handbrake'] || keysPressed[' '];

    if (isHandbraking) {
      // Powerful rear wheel lock handbrake
      acceleration = -brakeForce * 1.8;
      if (currentVelocity > 0.05) {
        targetVelocity = Math.max(0, currentVelocity + acceleration * delta);
      } else if (currentVelocity < -0.05) {
        targetVelocity = Math.min(0, currentVelocity - acceleration * delta);
      } else {
        targetVelocity = 0;
      }
    } else if (keysPressed['w']) {
      // Accelerating
      acceleration = enginePower + slopeAccelResistance;
      targetVelocity += acceleration * delta;
      targetVelocity = Math.min(maxSpeed, targetVelocity);
    } else if (keysPressed['s']) {
      if (currentVelocity > 0.3) {
        // Active Braking
        acceleration = -brakeForce;
        targetVelocity += acceleration * delta;
        targetVelocity = Math.max(0, targetVelocity);
      } else {
        // Reverse
        acceleration = -enginePower * 0.7 + slopeAccelResistance;
        targetVelocity += acceleration * delta;
        targetVelocity = Math.max(maxReverseSpeed, targetVelocity);
      }
    } else {
      // Natural Deceleration & Friction Roll
      const rollDecel = baseFriction + Math.abs(slopeAccelResistance * 0.2);
      if (currentVelocity > 0.05) {
        targetVelocity = Math.max(0, currentVelocity - rollDecel * delta);
      } else if (currentVelocity < -0.05) {
        targetVelocity = Math.min(0, currentVelocity + rollDecel * delta);
      } else {
        targetVelocity = 0;
      }
    }

    // 6. Progressive Steering & Realistic Lateral Tire Slip / Drift Model
    const rawSteerInput =
      params.steerInput !== undefined
        ? THREE.MathUtils.clamp(params.steerInput, -1, 1)
        : (keysPressed['a'] ? 1 : 0) - (keysPressed['d'] ? 1 : 0);
    const maxSteerAngle = modelType === 'motorcycle' ? 0.62 : 0.52;
    const targetSteerAngle = rawSteerInput * maxSteerAngle;
    const steerDampLambda = Math.abs(rawSteerInput) > 0.05 ? 8.0 : 10.5;
    const nextSteerAngle = THREE.MathUtils.damp(steerAngle, targetSteerAngle, steerDampLambda, delta);

    const turnIntensity = Math.abs(nextSteerAngle);
    const speedRatio = Math.abs(targetVelocity) / maxSpeed;
    const centrifugalForce = speedRatio * speedRatio * turnIntensity * 12.0 + (isHandbraking ? 6.0 : 0.0);

    const driftThreshold = isHandbraking ? 1.5 : 3.5;
    const isDrifting = centrifugalForce > driftThreshold && Math.abs(targetVelocity) > 2.0;

    this.driftFactor = THREE.MathUtils.damp(
      this.driftFactor,
      isDrifting ? 0.65 : 0.0,
      isDrifting ? 3.5 : 5.5,
      delta
    );

    // Adjust steering response at high speed to prevent twitchiness (speed-sensitive steering)
    const speedSteerScaling = 1.0 - speedRatio * 0.42;
    const effectiveSteerAngle = nextSteerAngle * speedSteerScaling;

    // Angle update influenced by lateral drift slip
    const steeringFactor = targetVelocity * (0.145 - this.driftFactor * 0.05);
    let updatedAngle = currentAngle + effectiveSteerAngle * steeringFactor * delta;

    // Keep angle wrapped cleanly
    updatedAngle = ((updatedAngle % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);

    // 7. Dynamic Translation & Collision Checks
    const slideAngleOffset = effectiveSteerAngle * this.driftFactor * 0.7;
    const movementAngle = updatedAngle + slideAngleOffset;

    const nextX = currentPos.x + Math.sin(movementAngle) * targetVelocity * delta;
    const nextZ = currentPos.z + Math.cos(movementAngle) * targetVelocity * delta;
    let nextY = this.getTerrainHeight(nextX, nextZ);

    if (modelType === 'aircraft') {
      let flightAlt = currentPos.y;
      // Allow player to fly up using 'q' / 'Shift' / ' ' (Space) and down using 'e' / 'Control' / 'c'
      if (keysPressed['Shift'] || keysPressed['q'] || keysPressed[' '] || keysPressed['space']) {
        flightAlt += 15.0 * delta; // Rise
      }
      if (keysPressed['Control'] || keysPressed['e'] || keysPressed['c']) {
        flightAlt -= 15.0 * delta; // Descend
      }
      // Ensure aircraft stays above ground plus minimal clearance
      const minAltitude = this.getTerrainHeight(nextX, nextZ) + 0.35;
      nextY = Math.max(minAltitude, flightAlt);
    }

    let collisionDetected = false;
    const carRadius = 1.35;

    this.carMinTmp.set(nextX - carRadius, nextY, nextZ - carRadius);
    this.carMaxTmp.set(nextX + carRadius, nextY + 2.3, nextZ + carRadius);
    this.carBoxTmp.set(this.carMinTmp, this.carMaxTmp);

    const candidates = params.spatialGrid
      ? params.spatialGrid.queryBox(this.carBoxTmp, this.nearbySolidsTmp)
      : solidBounds;

    for (let i = 0; i < candidates.length; i++) {
      if (this.carBoxTmp.intersectsBox(candidates[i].box)) {
        collisionDetected = true;
        break;
      }
    }

    // Map outer boundaries (rectangular GIS pilot bounds if configured, else 250m procedural radius)
    if (this.worldBounds) {
      if (
        nextX < this.worldBounds.minX ||
        nextX > this.worldBounds.maxX ||
        nextZ < this.worldBounds.minZ ||
        nextZ > this.worldBounds.maxZ
      ) {
        collisionDetected = true;
      }
    } else {
      const distanceFromCenter = Math.sqrt(nextX * nextX + nextZ * nextZ);
      if (distanceFromCenter > 250) {
        collisionDetected = true;
      }
    }

    const finalPos = new THREE.Vector3();
    let finalVelocity = targetVelocity;

    if (!collisionDetected) {
      finalPos.set(nextX, nextY, nextZ);
    } else {
      // Hard impact bounce & slide deceleration
      finalPos.copy(currentPos);
      finalVelocity = -currentVelocity * 0.35;
    }

    // 8. Body Suspension Spring Dynamics (Centrifugal roll, acceleration nose-dip)
    // Spring calculations for the 4 wheel shock absorbers
    const offsets = [0, 0, 0, 0];
    const wheelPositions = [
      { x: 0.8, z: 1.4 },  // FL
      { x: -0.8, z: 1.4 }, // FR
      { x: 0.8, z: -1.4 }, // RL
      { x: -0.8, z: -1.4 } // RR
    ];

    // Longitudinal pitch roll (due to braking / acceleration)
    const longAccel = (finalVelocity - this.prevVelocity) / (delta || 0.016);
    this.prevVelocity = finalVelocity;
    const rawPitchOffset = -longAccel * 0.006; // Braking nose dips, accelerating squats
    const dynamicBodyPitch = THREE.MathUtils.clamp(rawPitchOffset + slopeAngle, -0.35, 0.35);

    // Centrifugal body roll (due to high speed turns)
    const rawRollOffset = -finalVelocity * effectiveSteerAngle * 0.012;
    const dynamicBodyRoll = THREE.MathUtils.clamp(rawRollOffset + bankAngle, -0.32, 0.32);

    // Bumpy ride simulations over cobblestones/market tiles (Hooke's Law spring simulation)
    for (let i = 0; i < 4; i++) {
      const wp = wheelPositions[i];
      // Sample local height at individual wheel positions to calculate true bump offset
      this.samplePosTmp
        .copy(finalPos)
        .addScaledVector(this.forwardVecTmp, wp.z)
        .addScaledVector(this.rightVecTmp, wp.x);
      
      const groundAtWheel = this.getTerrainHeight(this.samplePosTmp.x, this.samplePosTmp.z);
      const relativeBump = groundAtWheel - finalPos.y; // positive if wheel is over sidewalk or terrace ridge

      // Solve spring: F = -k * x - c * v
      const springForce = -this.springK * (this.suspensionCompression[i] - relativeBump);
      const dampingForce = -this.dampC * this.suspensionVelocity[i];
      const suspensionAccel = (springForce + dampingForce) / (this.mass * 0.25);

      this.suspensionVelocity[i] += suspensionAccel * delta;
      this.suspensionCompression[i] += this.suspensionVelocity[i] * delta;
      
      // Keep offsets locked in safe boundaries
      offsets[i] = THREE.MathUtils.clamp(this.suspensionCompression[i], -0.25, 0.25);
    }

    // 9. Sound pitch synthesis factor
    const pitchFactor = 1.0 + (Math.abs(finalVelocity) / maxSpeed) * 1.5 + (isDrifting ? 0.3 : 0);

    return {
      position: finalPos,
      angle: updatedAngle,
      velocity: finalVelocity,
      steerAngle: nextSteerAngle,
      bodyRoll: dynamicBodyRoll,
      bodyPitch: dynamicBodyPitch,
      suspensionOffsets: offsets,
      isDrifting: isDrifting,
      enginePitchFactor: pitchFactor
    };
  }
}
