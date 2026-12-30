import * as THREE from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { AssetBuilder } from './AssetBuilder';
import { AssetLoader } from './AssetLoader';
import { YemeniArchitectureGenerator } from '../utils/yemeniAssets';
import { VehicleController } from '../systems/VehicleController';
import {
  QualityPresetName,
  TAIZ_WORLD_CONFIG,
  WorldMode,
} from '../config/taizWorldConfig';
import {
  CustomGeoJSONInputs,
  GISWorldStatus,
  TaizGISWorldManager,
} from '../world/TaizGISWorldManager';
import { SpatialBoxItem, SpatialHashGrid2D } from '../world/spatial/SpatialHashGrid2D';
import { 
  PlayerStats, 
  InventoryItem, 
  Landmark, 
  InteractionPrompt, 
  WeatherType, 
  WantedLevel, 
  MarketState, 
  NPCActivity, 
  NPCScheduleEntry,
  Chapter,
  Quest,
  QuestStatus,
  ObjectiveType,
  StoryProgress,
  CutsceneSegment,
  GameSaveData
} from '../types';
import { STORY_DATA } from '../data/storyData';

export class Timer {
  private startMs: number;
  private prevMs: number;

  constructor() {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    this.startMs = now;
    this.prevMs = now;
  }

  public getDelta(): number {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const dt = (now - this.prevMs) / 1000;
    this.prevMs = now;
    return Math.max(0, dt);
  }

  public getElapsedTime(): number {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    return (now - this.startMs) / 1000;
  }
}

export interface GISTelemetrySnapshot {
  worldMode: WorldMode;
  qualityPreset: QualityPresetName;
  localX: number;
  localY: number;
  localZ: number;
  longitude: number;
  latitude: number;
  elevationM: number | null;
  inDemBounds: boolean;
  speedKmh: number;
  drawCalls: number;
  triangles: number;
  status: GISWorldStatus;
}

export interface GameEngineCallbacks {
  onPlayerCoords: (x: number, z: number, rotation: number, isDriving: boolean, speed: number) => void;
  onPlaceVisited: (placeKey: string) => void;
  onDialoguePrompt: (p: string | null) => void;
  onDialogueActive: (d: string[] | null, s: string) => void;
  onStatsUpdate?: (stats: PlayerStats) => void;
  onInventoryUpdate?: (items: InventoryItem[]) => void;
  onStoryUpdate?: (progress: StoryProgress) => void;
  onWeatherUpdate?: (weather: WeatherType) => void;
  onWantedUpdate?: (level: WantedLevel) => void;
  onFPS?: (fps: number) => void;
  onGISUpdate?: (telemetry: GISTelemetrySnapshot) => void;
  onTimeUpdate?: (hours: number) => void;
  onGISStreamProgress?: (stage: 'fetching' | 'roads' | 'buildings' | 'complete', progress: number) => void;
}

export enum PlayerState {
  Idle,
  Walk,
  Jog,
  Run,
  Sprint,
  Jump,
  Fall,
  Landing,
  EnteringVehicle,
  ExitingVehicle,
  Driving
}

export class GameEngine {
  private canvas: HTMLCanvasElement;
  private scene!: THREE.Scene;
  private camera!: THREE.PerspectiveCamera;
  private renderer!: THREE.WebGLRenderer;
  private timer!: Timer;
  private animationFrameId?: number;
  private resizeObserver?: ResizeObserver;
  private resizeRafId?: number;
  private lastViewportW = 0;
  private lastViewportH = 0;

  // Lights
  private sunLight!: THREE.DirectionalLight;
  private ambientLight!: THREE.AmbientLight;
  private hemisphereLight!: THREE.HemisphereLight;
  private streetLights: { lightPos: THREE.Vector3; mesh: THREE.Object3D }[] = [];
  private activeLightsPool: THREE.PointLight[] = [];

  // Entities
  public playerGroup!: THREE.Group;
  public vehicleGroup!: THREE.Group;
  private debugGroup!: THREE.Group;
  public npcs: {
    id: string;
    name: string;
    nameAr: string;
    job: 'Merchant' | 'Student' | 'Police' | 'Resident' | 'Child';
    group: THREE.Group;
    path: THREE.Vector3[];
    currentPathIdx: number;
    speed: number;
    dialogue: string[];
    dialogueAr: string[];
    activity: NPCActivity;
    schedule: NPCScheduleEntry[];
    homeId: string;
    targetLocationId: string | null;
  }[] = [];

  // Physics Bounds (AABBs) & Spatial Index
  private solidBounds: { box: THREE.Box3; type: string }[] = [];
  private proceduralSolidBounds: { box: THREE.Box3; type: string }[] = [];
  private proceduralLandmarks: Landmark[] = [];
  private proceduralSpatialGrid = new SpatialHashGrid2D(28);
  private gisWorldManager = new TaizGISWorldManager();
  private activeSpatialGrid: SpatialHashGrid2D = this.gisWorldManager.spatialGrid;
  private nearbySolidsTmp: SpatialBoxItem[] = [];

  // Dual World Mode & GIS Integration
  private proceduralWorldGroup = new THREE.Group();
  private proceduralBuilt = false;
  private worldMode: WorldMode = TAIZ_WORLD_CONFIG.defaultWorldMode;
  private qualityPreset: QualityPresetName = TAIZ_WORLD_CONFIG.defaultQualityPreset;
  private isSoftwareGl = false;
  private isDisposed = false;
  private softwareGlTimerId?: number;
  private envRenderTarget: THREE.WebGLRenderTarget | null = null;
  private handleContextLost: ((e: Event) => void) | null = null;
  private handleContextRestored: (() => void) | null = null;

  // Game States
  public isDriving: boolean = false;
  private hasLoadedSave: boolean = false;
  private lastGisPos: THREE.Vector3 | null = null;
  private lastSandboxPos: THREE.Vector3 = new THREE.Vector3(0, 0, 10);
  private previousAppliedMode: WorldMode | null = null;
  private gameState: 'menu' | 'loading' | 'playing' = 'menu';
  private keysPressed: { [key: string]: boolean } = {};
  private mouseState = { isDragging: false, prevX: 0, prevY: 0 };
  private lastManualOrbitTime = 0;
  
  // Player physical vectors
  private playerPos = new THREE.Vector3(0, 0, 10);
  private playerVelocity = new THREE.Vector3();
  private playerRotation = 0; // facing direction
  private isGrounded = true;

  // Multi-vehicle sandbox driving system
  private spawnedVehicles: {
    id: string;
    model: 'shas' | 'hilux' | 'hiace' | 'motorcycle' | 'aircraft';
    color: number;
    pos: THREE.Vector3;
    velocity: number;
    angle: number;
    steerAngle: number;
    group: THREE.Group;
    ownerId: string | null; // NPC id or 'player'
    price: number;
  }[] = [];
  private trafficVehicles: {
    group: THREE.Group;
    route: 'main' | 'hawban' | 'bab_musa' | 'qahira';
    speed: number;
    direction: number;
    progress: number;
  }[] = [];
  private parkedVehiclesGroup: THREE.Group[] = [];
  private activeVehicleIdx: number = -1; // -1 means walking on foot

  // Real-time Sound Synthesis (Web Audio)
  private audioCtx: AudioContext | null = null;
  private engineOsc: OscillatorNode | null = null;
  private engineGain: GainNode | null = null;

  // Visual ambiance - mountain dust particles
  private dustParticles!: THREE.Points;

  // Visual checkpoint system
  private activeMissionId: string | null = null;
  private missionMarkerGroup: THREE.Group | null = null;

  // Custom Vehicle Physics Controller
  private vehicleController = new VehicleController();

  // Active vehicle physical vectors (refers to the selected/driven vehicle)
  private carPos = new THREE.Vector3(8, 0, 0); // Parked near fuel station
  private carVelocity = 0;
  private carAngle = Math.PI; // facing direction
  private steerAngle = 0;

  // Camera Orbit system
  private cameraAngleH = Math.PI; // Horizontal orbital angle
  private cameraAngleV = 0.25; // Vertical orbital angle
  private targetCameraAngleH = Math.PI;
  private targetCameraAngleV = 0.25;
  private cameraRadius = 6.5;
  private wasDriving = false;

  // Time of Day (0 to 24)
  private timeOfDay: number = 8.0; // Starts at 8:00 AM
  private streetLightIntensity: number = 0.0;

  // Gameplay Transitions & Mechanics State
  private isEnteringVehicle = false;
  private isExitingVehicle = false;
  private vehicleAnimTimer = 0.0;
  private animStartPos = new THREE.Vector3();
  private animEndPos = new THREE.Vector3();
  private animTargetVehIdx = -1;
  private engineStartTimer = 0.0;
  private landingSquatTimer = 0.0;
  private footstepTimer = 0.0;

  // Custom high-quality character and camera animations (v0.5 Polish)
  private blinkTimer = 0.0;
  private breathTimer = 0.0;
  private walkCycleTime = 0.0;
  private cameraLookTarget = new THREE.Vector3();
  private currentCameraRadius = 4.5;
  private cameraSpringArm = new THREE.Vector3();
  private cameraCollisionOffset = new THREE.Vector3();
  private cameraLag = 0.15; // Smooth lag factor
  private cameraMode: 'follow' | 'vehicle' | 'static' = 'follow';
  private cameraPitchMin = -Math.PI / 4;
  private cameraPitchMax = Math.PI / 3;
  private joystickInput = new THREE.Vector2(0, 0);
  private playerState: PlayerState = PlayerState.Idle;
  private lastState: PlayerState = PlayerState.Idle;
  private stateTimer: number = 0;
  private groundRaycaster = new THREE.Raycaster();
  private cameraRaycaster = new THREE.Raycaster();
  private tempVec3 = new THREE.Vector3();
  private tempBox = new THREE.Box3();
  private jumpAnticipationTimer = 0.0;

  // Pre-allocated math & collision helpers to prevent GC allocation stutter
  private playerBoxTmp = new THREE.Box3();
  private lastStepSin = 0;
  private ambientGain: GainNode | null = null;
  private saveTimer = 0;
  private language: 'ar' | 'en' = 'ar';
  private frameCount = 0;
  private handleKeyDown: ((e: KeyboardEvent) => void) | null = null;
  private handleKeyUp: ((e: KeyboardEvent) => void) | null = null;
  private playerMinTmp = new THREE.Vector3();
  private playerMaxTmp = new THREE.Vector3();
  private timeSyncAccum = 0;
  private lastEmittedMinute = -1;
  private hudEmitAccum = 0;
  private lastHudDriving: boolean | null = null;
  private lastHudX = Number.NaN;
  private lastHudZ = Number.NaN;
  private lastHudSpeed = -1;
  private lastStatsSignature = '';
  private readonly streetLightTopIdx: number[] = [-1, -1, -1, -1, -1, -1];
  private readonly streetLightTopDist: number[] = [Infinity, Infinity, Infinity, Infinity, Infinity, Infinity];
  private readonly dayColorTmp = new THREE.Color();
  private readonly twilightColorTmp = new THREE.Color();
  private readonly skyColorTmp = new THREE.Color();
  private readonly skyHorizonTmp = new THREE.Color();
  private readonly nightBaseTmp = new THREE.Color(0x06060c);
  private readonly nightTwilightTmp = new THREE.Color(0x1a0f26);
  private cachedPlayerBoneRoot: THREE.Object3D | null = null;
  private cachedPlayerBones: {
    leftArm?: THREE.Object3D;
    rightArm?: THREE.Object3D;
    leftLeg?: THREE.Object3D;
    rightLeg?: THREE.Object3D;
    thobe?: THREE.Object3D;
    head?: THREE.Object3D;
  } | null = null;
  private cachedVehicleBodyRoot: THREE.Object3D | null = null;
  private cachedVehicleBody: THREE.Object3D | null = null;
  private readonly upAxis = new THREE.Vector3(0, 1, 0);
  private readonly camPivotTmp = new THREE.Vector3();
  private readonly camRightTmp = new THREE.Vector3();
  private readonly camOffsetTmp = new THREE.Vector3();
  private readonly camIdealPosTmp = new THREE.Vector3();
  private readonly camFinalPosTmp = new THREE.Vector3();
  private readonly camRayDirTmp = new THREE.Vector3();
  private readonly camRayTmp = new THREE.Ray();
  private readonly camHitTmp = new THREE.Vector3();
  private readonly solidCenterTmp = new THREE.Vector3();
  private readonly solidDiffTmp = new THREE.Vector3();
  private readonly playerBoxSizeTmp = new THREE.Vector3(1, 2, 1);
  private readonly npcTargetTmp = new THREE.Vector3();
  private readonly npcDirTmp = new THREE.Vector3();
  private readonly animalStepTmp = new THREE.Vector3();
  private readonly animalLookTmp = new THREE.Vector3();
  private readonly exitForwardTmp = new THREE.Vector3();
  private readonly exitRightTmp = new THREE.Vector3();
  private readonly cutsceneStartTmp = new THREE.Vector3();
  private readonly cutsceneEndTmp = new THREE.Vector3();
  private readonly cutsceneLookTmp = new THREE.Vector3();
  private readonly cutsceneLookEndTmp = new THREE.Vector3();
  private showDebugCircles = false;
  private debugUnitRingGeom: THREE.BufferGeometry | null = null;
  private debugNpcRingMat: THREE.LineBasicMaterial | null = null;
  private debugVehRingMat: THREE.LineBasicMaterial | null = null;
  private debugNpcCircles: THREE.LineLoop[] = [];
  private debugVehCircles: THREE.LineLoop[] = [];

  // Audio Settings
  private soundVolume = 0.5;
  private musicVolume = 0.5;
  private isMuted = true;

  // Customizable outfit colors
  private thobeColor: number = 0xfcf9f2;
  private turbanColor: number = 0x990000;
  
  // v1.0 Core Gameplay State
  private playerStats: PlayerStats = {
    hunger: 100,
    thirst: 100,
    energy: 100,
    reputation: 0,
    money: 1500, // Starting amount in YER
  };
  private inventory: InventoryItem[] = [];
  private landmarks: Landmark[] = [];
  private currentInteraction: InteractionPrompt | null = null;
  private activeJob: { id: string; title: string; reward: number; targetPos: { x: number, z: number } } | null = null;
  private taxiDistanceAcc = 0;
  
  // v1.0 Callbacks for UI sync
  private onInteractionUpdate: ((prompt: InteractionPrompt | null) => void) | null = null;
  private onStatsUpdate: ((stats: PlayerStats) => void) | null = null;
  private onMapUpdate: ((landmarks: Landmark[]) => void) | null = null;
  private onInventoryUpdate: ((items: InventoryItem[]) => void) | null = null;
  private onDialogue: ((d: { name: string, nameAr: string, text: string, textAr: string } | null) => void) | null = null;
  private onWeatherUpdate: ((weather: WeatherType) => void) | null = null;
  private onWantedUpdate: ((level: WantedLevel) => void) | null = null;
  private onStoryUpdate: ((progress: StoryProgress) => void) | null = null;
  private onCutsceneUpdate: ((active: boolean, text?: string, textAr?: string) => void) | null = null;

  // v3.0 Story System State
  private storyProgress: StoryProgress = {
    currentChapter: 1,
    completedQuests: [],
    activeQuestId: null,
    achievements: []
  };
  private isCutsceneActive: boolean = false;
  private cutsceneTimer: number = 0;
  private currentCutscene: CutsceneSegment[] = [];
  private cutsceneSegmentIdx: number = 0;
  private cutsceneSegmentTimer: number = 0;
  private originalCameraPos = new THREE.Vector3();
  private originalCameraTarget = new THREE.Vector3();

  // v2.0 Living World Systems State
  private currentWeather: WeatherType = WeatherType.Sunny;
  private weatherTransition: number = 0; // 0-1 lerp
  private targetWeather: WeatherType = WeatherType.Sunny;
  private rainParticles: THREE.Points | null = null;
  private fogDensity: number = 0.002;
  
  private marketState: MarketState = {
    prices: {},
    lastUpdate: 0
  };
  
  private wantedLevel: WantedLevel = WantedLevel.Clear;
  private heat: number = 0; // 0-100, grows with violations
  private policePatrols: THREE.Group[] = [];
  
  private prayerActive: boolean = false;
  private currentAdhanType: 'fajr' | 'dhuhr' | 'asr' | 'maghrib' | 'isha' | null = null;
  
  private playerHouseId: string = 'house_sabr_1';
  private ownedVehicles: string[] = []; // vehicle ids
  private currentInteriorId: string | null = null;
  private lastExteriorPos: THREE.Vector3 = new THREE.Vector3();

  // Animation system for external models
  private armsCache: THREE.Object3D[] = [];
  private playerMixer: THREE.AnimationMixer | null = null;
  private playerClips: THREE.AnimationClip[] = [];
  private activeAction: THREE.AnimationAction | null = null;
  private currentAnimState: 'idle' | 'walk' | 'sprint' | 'drive' | null = null;

  // Callbacks
  private callbacks: GameEngineCallbacks;
  private onLoadingProgress?: (progress: number, label: string) => void;

  private handleMouseMove: (e: MouseEvent) => void = () => {};
  private handleMouseUp: () => void = () => {};
  private handleMouseDown: (e: MouseEvent) => void = () => {};
  private handleWheel: (e: WheelEvent) => void = () => {};
  private handleTouchStart: (e: TouchEvent) => void = () => {};
  private handleTouchMove: (e: TouchEvent) => void = () => {};
  private handleTouchEnd: () => void = () => {};

  public saveGame(activeDistrict: string = 'SouqAlQahira') {
    const saveData: GameSaveData = {
      timeOfDay: this.timeOfDay,
      activeDistrict,
      playerStats: { ...this.playerStats },
      inventory: [...this.inventory],
      storyProgress: { ...this.storyProgress },
      playerPosition: { x: this.playerPos.x, y: this.playerPos.y, z: this.playerPos.z },
      playerRotation: this.playerRotation,
      lastSaved: Date.now()
    };

    try {
      localStorage.setItem('lumen_engine_save', JSON.stringify(saveData));
      console.log('[LUMEN ENGINE] Info: Progress saved successfully.');
    } catch (e) {
      console.error('[LUMEN ENGINE] Error: Failed to save progress:', e);
    }
  }

  public loadGame(): string | null {
    try {
      const saved = localStorage.getItem('lumen_engine_save');
      if (!saved) return null;

      const data: GameSaveData = JSON.parse(saved);
      
      // Restore states
      this.timeOfDay = data.timeOfDay || 8.0;
      this.playerStats = { ...this.playerStats, ...data.playerStats };
      this.inventory = [...(data.inventory || [])];
      this.storyProgress = { ...this.storyProgress, ...data.storyProgress };
      
      if (data.playerPosition) {
        this.playerPos.set(data.playerPosition.x, data.playerPosition.y, data.playerPosition.z);
        this.hasLoadedSave = true;
      }
      this.playerRotation = data.playerRotation || 0;

      // Update UI via callbacks
      if (this.callbacks.onStatsUpdate) this.callbacks.onStatsUpdate(this.playerStats);
      if (this.callbacks.onInventoryUpdate) this.callbacks.onInventoryUpdate(this.inventory);
      if (this.callbacks.onStoryUpdate) this.callbacks.onStoryUpdate(this.storyProgress);
      
      console.log('[LUMEN ENGINE] Info: Progress loaded successfully from', new Date(data.lastSaved).toLocaleString());
      return data.activeDistrict;
    } catch (e) {
      console.error('[LUMEN ENGINE] Error: Failed to load progress:', e);
      return null;
    }
  }

  public getScene(): THREE.Scene {
    return this.scene;
  }

  public getPlayerPos(): THREE.Vector3 {
    return this.playerPos.clone();
  }

  public getPlayerRotation(): number {
    return this.playerRotation;
  }

  public getSpawnedVehicles() {
    return this.spawnedVehicles;
  }

  constructor(canvas: HTMLCanvasElement, callbacks: GameEngineCallbacks, options?: { thobeColor?: number; turbanColor?: number; onLoadingProgress?: (progress: number, label: string) => void }) {
    this.canvas = canvas;
    this.callbacks = callbacks;
    this.onLoadingProgress = options?.onLoadingProgress;
    
    if (options) {
      if (options.thobeColor !== undefined) this.thobeColor = options.thobeColor;
      if (options.turbanColor !== undefined) this.turbanColor = options.turbanColor;
    }
    
    this.initScene();
    this.initInput();
    this.initAtmosphericEffects();
    this.initBirds();
    this.initAnimals();
    if (this.worldMode === 'procedural_sandbox') {
      this.ensureProceduralWorldBuilt();
    }
    
    this.setGameState('menu');
    this.startLoop();
  }

  private ensureProceduralWorldBuilt() {
    if (this.proceduralBuilt) return;
    this.proceduralBuilt = true;
    this.buildEnvironment();
    this.buildInfrastructure();
    this.buildStreetLights();
    this.buildAtmosphere();
    this.buildBuildings();
    this.buildLandmarks();
    this.proceduralSpatialGrid.rebuild(this.proceduralSolidBounds);
  }

  public async startLoading() {
    if (this.isDisposed) return;
    this.setGameState('loading');

    if (this.onLoadingProgress) {
      this.onLoadingProgress(25, 'جاري تهيئة تضاريس مدينة تعز...');
    }

    const maxAniso = this.renderer?.capabilities.getMaxAnisotropy() ?? 4;
    try {
      // Instant boot: load compact 41x41 DEM only, then stream heavy GeoJSON layers asynchronously
      await this.gisWorldManager.initializeDemOnly(this.qualityPreset, maxAniso);
    } catch (err) {
      console.error('[TAIZ GIS] Failed to initialize GIS terrain:', err);
    }

    if (this.isDisposed) return;

    if (this.onLoadingProgress) {
      this.onLoadingProgress(75, 'تجهيز المركبات والشخصية...');
    }

    await AssetLoader.getInstance().runFastAssetCheck((progress, label) => {
      if (this.isDisposed || !this.onLoadingProgress) return;
      const mappedProgress = Math.min(92, 75 + Math.round(progress * 0.17));
      this.onLoadingProgress(mappedProgress, label);
    });

    if (this.isDisposed) return;

    this.buildDetailed();
    this.applyWorldMode(this.worldMode);

    if (this.onLoadingProgress) {
      this.onLoadingProgress(100, 'مدينة تعز جاهزة');
    }

    // Stream roads & buildings progressively in background without freezing the simulator
    void this.gisWorldManager.streamGeoLayersAsync({
      quality: this.qualityPreset,
      maxAnisotropy: maxAniso,
      isCancelled: () => this.isDisposed,
      onStageProgress: (stage, progress) => {
        if (!this.isDisposed) {
          this.callbacks.onGISStreamProgress?.(stage, progress);
        }
      },
      onRoadsReady: () => {
        if (this.isDisposed) return;
        if (this.worldMode === 'gis_pilot') {
          this.callbacks.onGISUpdate?.(this.getGISTelemetry());
        }
      },
      onBuildingsReady: () => {
        if (this.isDisposed) return;
        if (this.worldMode === 'gis_pilot') {
          this.solidBounds = this.gisWorldManager.getSolidBounds();
          this.activeSpatialGrid = this.gisWorldManager.spatialGrid;
          const gisLandmarks = this.gisWorldManager.getLandmarks();
          if (gisLandmarks.length > 0) {
            this.landmarks = gisLandmarks;
          }
          if (this.onMapUpdate) this.onMapUpdate(this.landmarks);
          this.callbacks.onGISUpdate?.(this.getGISTelemetry());
        }
      },
    });
  }

  private getGisSpawnXZ(): { x: number; z: number } {
    return this.gisWorldManager.converter.toLocalXZ(
      TAIZ_WORLD_CONFIG.gisSpawn.longitude,
      TAIZ_WORLD_CONFIG.gisSpawn.latitude
    );
  }

  public setGameState(state: 'menu' | 'loading' | 'playing') {
    this.gameState = state;
    
    if (state === 'playing') {
      if (this.hasLoadedSave) {
        this.playerPos.y = this.vehicleController.getTerrainHeight(this.playerPos.x, this.playerPos.z);
      } else if (this.worldMode === 'gis_pilot' && this.gisWorldManager.elevationSampler.isReady()) {
        const gisSpawn = this.lastGisPos ?? this.getGisSpawnXZ();
        const groundY = this.vehicleController.getTerrainHeight(gisSpawn.x, gisSpawn.z);
        this.playerPos.set(gisSpawn.x, groundY, gisSpawn.z);
      } else {
        const groundY = this.vehicleController.getTerrainHeight(0, 10);
        this.playerPos.set(0, groundY, 10);
      }
      this.playerGroup?.position.copy(this.playerPos);
      this.isDriving = false;
      if (this.playerGroup) this.playerGroup.visible = true;
      
      // Place camera cleanly behind player facing north (-Z)
      this.cameraAngleH = 0;
      this.targetCameraAngleH = 0;
      this.cameraAngleV = 0.28;
      this.targetCameraAngleV = 0.28;
      this.cameraRadius = 5.5;
      this.currentCameraRadius = 5.5;
      this.cameraLookTarget.set(this.playerPos.x, this.playerPos.y + 1.7, this.playerPos.z);
      this.camera.position.set(this.playerPos.x, this.playerPos.y + 3.2, this.playerPos.z + 5.5);
      this.camera.lookAt(this.cameraLookTarget);
    }
  }

  public startGame() {
    this.setGameState('playing');
  }

  private initScene() {
    this.timer = new Timer();
    this.scene = new THREE.Scene();
    this.scene.fog = new THREE.FogExp2(0x87ceeb, 0.0018);

    this.proceduralWorldGroup.name = 'Procedural_Sandbox_World';
    this.scene.add(this.proceduralWorldGroup);
    this.scene.add(this.gisWorldManager.rootGroup);

    this.debugGroup = new THREE.Group();
    this.scene.add(this.debugGroup);

    // Detect software WebGL cleanly without altering scene objects
    this.isSoftwareGl = (() => {
      try {
        const probe = document.createElement('canvas').getContext('webgl2');
        if (!probe) return true;
        const ext = probe.getExtension('WEBGL_debug_renderer_info');
        const param = ext ? ext.UNMASKED_RENDERER_WEBGL : probe.RENDERER;
        const gpu = String(probe.getParameter(param));
        probe.getExtension('WEBGL_lose_context')?.loseContext();
        return /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(gpu);
      } catch {
        return false;
      }
    })();

    const preset = TAIZ_WORLD_CONFIG.qualityPresets[this.qualityPreset];

    // Ensure CSS controls canvas visual dimensions while WebGL buffer tracks parent container
    this.canvas.style.width = '100%';
    this.canvas.style.height = '100%';
    this.canvas.style.display = 'block';

    const { width, height } = this.getViewportDimensions();

    // Camera setup with clean 0.25m near plane (reduces mobile Z-fighting) and extended far plane for GIS region
    this.camera = new THREE.PerspectiveCamera(
      45,
      width / height,
      0.25,
      preset.drawDistance
    );

    // Renderer setup (updateStyle=false preserves CSS 100% sizing across mobile & desktop)
    this.renderer = new THREE.WebGLRenderer({
      canvas: this.canvas,
      antialias: !this.isSoftwareGl && preset.antialias,
      alpha: false,
      powerPreference: 'high-performance',
    });
    this.renderer.setPixelRatio(
      this.isSoftwareGl ? 1 : Math.min(window.devicePixelRatio || 1, preset.pixelRatioMax)
    );
    this.renderer.setSize(width, height, false);
    this.lastViewportW = width;
    this.lastViewportH = height;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    this.renderer.shadowMap.enabled = !this.isSoftwareGl && preset.shadowsEnabled;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;

    // Studio/Sky PBR Environment Reflection via PMREM + RoomEnvironment
    try {
      const pmremGenerator = new THREE.PMREMGenerator(this.renderer);
      this.envRenderTarget = pmremGenerator.fromScene(new RoomEnvironment(), 0.04);
      this.scene.environment = this.envRenderTarget.texture;
      pmremGenerator.dispose();
    } catch (err) {
      console.warn('PMREM environment generation skipped:', err);
    }

    // WebGL Context Loss Recovery
    this.handleContextLost = (e: Event) => {
      e.preventDefault();
      if (this.animationFrameId) {
        cancelAnimationFrame(this.animationFrameId);
        this.animationFrameId = undefined;
      }
    };
    this.handleContextRestored = () => {
      if (!this.animationFrameId) {
        this.startLoop();
      }
    };
    this.canvas.addEventListener('webglcontextlost', this.handleContextLost);
    this.canvas.addEventListener('webglcontextrestored', this.handleContextRestored);

    // Calibrated Outdoor Lighting Rig
    this.ambientLight = new THREE.AmbientLight(0xffffff, 0.25);
    this.scene.add(this.ambientLight);

    // Initialize pooled lights for dynamic streetlight system (Max 6 active lights)
    for (let i = 0; i < 6; i++) {
      const pl = new THREE.PointLight(0xffaa44, 0, 18, 1.8);
      pl.castShadow = false;
      this.activeLightsPool.push(pl);
      this.scene.add(pl);
    }

    this.hemisphereLight = new THREE.HemisphereLight(0xffe6c7, 0x3b2f24, 0.55);
    this.scene.add(this.hemisphereLight);

    this.sunLight = new THREE.DirectionalLight(0xfff5e6, 1.35);
    this.sunLight.castShadow = !this.isSoftwareGl && preset.shadowsEnabled;
    this.sunLight.shadow.mapSize.width = preset.shadowMapSize;
    this.sunLight.shadow.mapSize.height = preset.shadowMapSize;
    this.sunLight.shadow.bias = -0.0005;
    this.sunLight.shadow.normalBias = 0.02;
    this.sunLight.shadow.camera.near = 0.5;
    this.sunLight.shadow.camera.far = 280;
    this.sunLight.shadow.camera.left = -preset.shadowCameraRange;
    this.sunLight.shadow.camera.right = preset.shadowCameraRange;
    this.sunLight.shadow.camera.top = preset.shadowCameraRange;
    this.sunLight.shadow.camera.bottom = -preset.shadowCameraRange;
    this.scene.add(this.sunLight);

    // Handle Resize, Container ResizeObserver, and Mobile Orientation Changes
    window.addEventListener('resize', this.onResize);
    window.addEventListener('orientationchange', this.onOrientationChange);
    window.visualViewport?.addEventListener('resize', this.onResize);
    if (typeof ResizeObserver !== 'undefined' && this.canvas.parentElement) {
      this.resizeObserver = new ResizeObserver(() => {
        this.onResize();
      });
      this.resizeObserver.observe(this.canvas.parentElement);
    }
  }

  private getViewportDimensions(): { width: number; height: number } {
    const host = this.canvas?.parentElement;
    const rawW = host?.clientWidth || this.canvas?.clientWidth || window.innerWidth || 1280;
    const rawH = host?.clientHeight || this.canvas?.clientHeight || window.innerHeight || 720;
    return {
      width: Math.max(1, Math.round(rawW)),
      height: Math.max(1, Math.round(rawH)),
    };
  }

  private syncViewportSize(force = false) {
    if (this.isDisposed || !this.canvas || !this.renderer || !this.camera) return;
    const { width, height } = this.getViewportDimensions();
    if (!force && width === this.lastViewportW && height === this.lastViewportH) return;

    this.lastViewportW = width;
    this.lastViewportH = height;

    const preset = TAIZ_WORLD_CONFIG.qualityPresets[this.qualityPreset];
    this.renderer.setPixelRatio(
      this.isSoftwareGl ? 1 : Math.min(window.devicePixelRatio || 1, preset.pixelRatioMax)
    );
    this.renderer.setSize(width, height, false);

    const aspect = width / height;
    if (Number.isFinite(aspect) && aspect > 0) {
      this.camera.aspect = aspect;
      this.camera.updateProjectionMatrix();
    }

    if (this.scene && this.camera && this.gameState !== 'loading') {
      this.renderer.render(this.scene, this.camera);
    }
  }

  private onResize = () => {
    this.syncViewportSize(false);
  };

  private onOrientationChange = () => {
    this.syncViewportSize(true);
    if (this.resizeRafId) cancelAnimationFrame(this.resizeRafId);
    this.resizeRafId = requestAnimationFrame(() => {
      this.resizeRafId = undefined;
      this.syncViewportSize(true);
    });
  };

  /**
   * Refined build systems for the cinematic open world.
   * Split into Environment, Infrastructure, and Detailed modules for seamless loading.
   */
  private buildEnvironment() {
    // 1. Expanded Ground (Saber mountain slopes / valleys) - 500x500m seamless world
    const groundGeom = new THREE.PlaneGeometry(500, 500);
    const groundMat = new THREE.MeshStandardMaterial({
      color: 0xc19a6b, 
      roughness: 0.95
    });
    const ground = new THREE.Mesh(groundGeom, groundMat);
    ground.rotation.x = -Math.PI / 2;
    ground.receiveShadow = true;
    ground.name = "Ground";
    this.proceduralWorldGroup.add(ground);

    // 3. Mountains surrounding the map ( Mount Saber peaks / Al-Qahira foothills )
    const mountainColors = [0x422f1c, 0x543b23, 0x6e5238, 0x3d2816];
    for (let m = 0; m < 50; m++) {
      const mScale = 25 + Math.random() * 35;
      const mHeight = 40 + Math.random() * 65;
      const mGeom = new THREE.ConeGeometry(mScale, mHeight, 5);
      const mMat = new THREE.MeshStandardMaterial({
        color: mountainColors[m % mountainColors.length],
        roughness: 0.98
      });
      const mountain = new THREE.Mesh(mGeom, mMat);
      const angle = (m / 50) * Math.PI * 2;
      const dist = 245 + Math.random() * 25;
      mountain.position.set(Math.cos(angle) * dist, mHeight / 2 - 3, Math.sin(angle) * dist);
      mountain.castShadow = true;
      mountain.receiveShadow = true;
      this.proceduralWorldGroup.add(mountain);
    }
  }

  private buildStreetLights() {
    // Place street lights along main roads
    const streetLightPositions = [
      // Central Road
      ...Array.from({ length: 20 }, (_, i) => new THREE.Vector3(-8.2, 0, -120 + i * 15)),
      ...Array.from({ length: 20 }, (_, i) => new THREE.Vector3(8.2, 0, -120 + i * 15)),
      // Al-Mudhaffar Avenue
      ...Array.from({ length: 15 }, (_, i) => new THREE.Vector3(-100 + i * 15, 0, -22)),
      ...Array.from({ length: 15 }, (_, i) => new THREE.Vector3(-100 + i * 15, 0, -18))
    ];

    streetLightPositions.forEach((pos) => {
      const lamp = AssetBuilder.createStreetLight();
      const groundY = this.vehicleController.getProceduralTerrainHeight(pos.x, pos.z);
      lamp.position.set(pos.x, groundY, pos.z);
      
      // Face the road
      if (Math.abs(pos.x) < 10) {
        lamp.rotation.y = pos.x < 0 ? Math.PI / 2 : -Math.PI / 2;
      } else {
        lamp.rotation.y = pos.z < -20 ? 0 : Math.PI;
      }
      
      this.proceduralWorldGroup.add(lamp);
      
      // Calculate exact light emission point (top of the lamp post)
      const lightPos = lamp.position.clone().add(new THREE.Vector3(0, 4.5, 0));
      this.streetLights.push({ lightPos, mesh: lamp });
    });
  }

  private buildInfrastructure() {
    const streetMat = new THREE.MeshStandardMaterial({ color: 0x1d1d1f, roughness: 0.8 });
    
    // Central Main Street (Z-axis, 12m wide, length 500)
    const mainStreetGeom = new THREE.PlaneGeometry(12, 500);
    const mainStreet = new THREE.Mesh(mainStreetGeom, streetMat);
    mainStreet.rotation.x = -Math.PI / 2;
    mainStreet.position.set(0, 0.015, 0);
    mainStreet.receiveShadow = true;
    this.proceduralWorldGroup.add(mainStreet);

    // Al-Mudhaffar Avenue
    const crossStreetGeom = new THREE.PlaneGeometry(500, 12);
    const crossStreet = new THREE.Mesh(crossStreetGeom, streetMat);
    crossStreet.rotation.x = -Math.PI / 2;
    crossStreet.position.set(0, 0.012, -20);
    crossStreet.receiveShadow = true;
    this.proceduralWorldGroup.add(crossStreet);

    // Al Hawban Highway
    const hawbanHighwayGeom = new THREE.PlaneGeometry(500, 16);
    const hawbanHighway = new THREE.Mesh(hawbanHighwayGeom, streetMat);
    hawbanHighway.rotation.x = -Math.PI / 2;
    hawbanHighway.position.set(0, 0.01, 150);
    hawbanHighway.receiveShadow = true;
    this.proceduralWorldGroup.add(hawbanHighway);

    // Bab Musa Road
    const babMusaRoadGeom = new THREE.PlaneGeometry(10, 500);
    const babMusaRoad = new THREE.Mesh(babMusaRoadGeom, streetMat);
    babMusaRoad.rotation.x = -Math.PI / 2;
    babMusaRoad.position.set(-120, 0.008, 0);
    babMusaRoad.receiveShadow = true;
    this.proceduralWorldGroup.add(babMusaRoad);

    // Souq Al Qahira Road
    const qahiraRoadGeom = new THREE.PlaneGeometry(10, 500);
    const qahiraRoad = new THREE.Mesh(qahiraRoadGeom, streetMat);
    qahiraRoad.rotation.x = -Math.PI / 2;
    qahiraRoad.position.set(120, 0.006, 0);
    qahiraRoad.receiveShadow = true;
    this.proceduralWorldGroup.add(qahiraRoad);

    // 1. Road Markings (Dashed white lines for central road)
    const markingMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.5 });
    const dashGeom = new THREE.PlaneGeometry(0.15, 3);
    for (let i = 0; i < 50; i++) {
        const dash = new THREE.Mesh(dashGeom, markingMat);
        dash.rotation.x = -Math.PI / 2;
        dash.position.set(0, 0.02, -250 + i * 10);
        this.proceduralWorldGroup.add(dash);
    }

    // 2. Sidewalks & Curbs
    const swMat = new THREE.MeshStandardMaterial({ color: 0x76767c, roughness: 0.95 });
    const curbMatWhite = new THREE.MeshStandardMaterial({ color: 0xffffff });
    const curbMatBlack = new THREE.MeshStandardMaterial({ color: 0x111111 });
    const curbSegmentGeom = new THREE.BoxGeometry(0.3, 0.25, 2);

    // Main Street Sidewalks
    const swLeft = new THREE.Mesh(new THREE.BoxGeometry(4, 0.2, 500), swMat);
    swLeft.position.set(-8, 0.1, 0);
    swLeft.receiveShadow = true;
    this.proceduralWorldGroup.add(swLeft);

    const swRight = swLeft.clone();
    swRight.position.x = 8;
    this.proceduralWorldGroup.add(swRight);

    // Curbs for Main Street
    for (let i = 0; i < 250; i++) {
        const curbL = new THREE.Mesh(curbSegmentGeom, i % 2 === 0 ? curbMatWhite : curbMatBlack);
        curbL.position.set(-6.15, 0.125, -250 + i * 2);
        this.proceduralWorldGroup.add(curbL);
        
        const curbR = new THREE.Mesh(curbSegmentGeom, i % 2 === 0 ? curbMatWhite : curbMatBlack);
        curbR.position.set(6.15, 0.125, -250 + i * 2);
        this.proceduralWorldGroup.add(curbR);
    }

    // 3. Traffic Signs
    const stopSign = AssetBuilder.createTrafficSign('stop');
    stopSign.position.set(-9.5, 0, -25);
    stopSign.rotation.y = Math.PI / 2;
    this.proceduralWorldGroup.add(stopSign);

    const dangerSign = AssetBuilder.createTrafficSign('danger');
    dangerSign.position.set(9.5, 0, 140);
    dangerSign.rotation.y = -Math.PI / 2;
    this.proceduralWorldGroup.add(dangerSign);

    // v2.0 Landmarks Initialization
    this.proceduralLandmarks = [
      { id: 'qahira_castle', name: 'Al-Qahira Castle', nameAr: 'قلعة القاهرة', type: 'castle', position: { x: 0, z: -180 } },
      { id: 'main_mosque', name: 'Al-Mudhaffar Mosque', nameAr: 'جامع المظفر', type: 'mosque', position: { x: -45, z: -60 } },
      { id: 'ashrafiya_mosque', name: 'Al-Ashrafiya Mosque', nameAr: 'جامع الأشرفية', type: 'mosque', position: { x: 30, z: -40 } },
      { id: 'city_hospital', name: 'Al-Thawra Hospital', nameAr: 'مستشفى الثورة', type: 'hospital', position: { x: 60, z: 20 } },
      { id: 'city_school', name: 'Al-Kuwait School', nameAr: 'مدرسة الكويت', type: 'school', position: { x: -60, z: 80 } },
      { id: 'market_square', name: 'Souq Al-Mudhaffar', nameAr: 'سوق المظفر', type: 'market', position: { x: -10, z: 5 } },
      { id: 'fruit_stall', name: 'Sabr Fruits', nameAr: 'بسطة فواكه صبر', type: 'shop', position: { x: -15, z: 25 } },
      { id: 'honey_shop', name: 'Mountain Honey', nameAr: 'عسل الجبال', type: 'shop', position: { x: 12, z: -10 } },
      { id: 'clothing_shop', name: 'Heritage Clothes', nameAr: 'ملابس التراث', type: 'shop', position: { x: -20, z: -30 } },
      { id: 'tea_shop', name: 'Adeni Tea', nameAr: 'شاهي عدني', type: 'shop', position: { x: 8, z: 40 } },
      { id: 'gas_station_1', name: 'Main Station', nameAr: 'المحطة الرئيسية', type: 'fuel', position: { x: 20, z: 12 } },
      { id: 'house_player', name: 'My Home', nameAr: 'منزلي', type: 'house', position: { x: 15, z: -45 }, interiorId: 'int_player_home' },
      { id: 'house_npc_1', name: 'Saeed House', nameAr: 'بيت سعيد', type: 'house', position: { x: -30, z: -20 }, interiorId: 'int_npc_1' },
      { id: 'house_npc_2', name: 'Ahmed House', nameAr: 'بيت أحمد', type: 'house', position: { x: -35, z: -25 } },
      { id: 'house_npc_3', name: 'Ali House', nameAr: 'بيت علي', type: 'house', position: { x: -40, z: -30 } },
      { id: 'house_npc_4', name: 'Omar House', nameAr: 'بيت عمر', type: 'house', position: { x: -45, z: -35 } },
      { id: 'house_npc_5', name: 'Saleh House', nameAr: 'بيت صالح', type: 'house', position: { x: -50, z: -40 } },
      { id: 'house_npc_6', name: 'Nasser House', nameAr: 'بيت ناصر', type: 'house', position: { x: -55, z: -45 } },
      { id: 'house_npc_7', name: 'Fahd House', nameAr: 'بيت فهد', type: 'house', position: { x: -60, z: -50 } },
      { id: 'house_npc_8', name: 'Zaid House', nameAr: 'بيت زيد', type: 'house', position: { x: -65, z: -55 } },
      { id: 'house_npc_9', name: 'Mousa House', nameAr: 'بيت موسى', type: 'house', position: { x: -70, z: -60 } },
      { id: 'house_npc_10', name: 'Yahya House', nameAr: 'بيت يحيى', type: 'house', position: { x: -75, z: -65 } }
    ];
    this.landmarks = [...this.proceduralLandmarks];
  }

  private buildAtmosphere() {
    // 1. Scatter Trash Bins
    const trashBinPositions = [
        new THREE.Vector3(-8.2, 0, -50),
        new THREE.Vector3(8.2, 0, -80),
        new THREE.Vector3(-125, 0, 20),
        new THREE.Vector3(-115, 0, -40),
        new THREE.Vector3(20, 0, -26.5),
        new THREE.Vector3(-40, 0, -13.5),
    ];

    trashBinPositions.forEach(pos => {
        const bin = AssetBuilder.createTrashBin();
        bin.position.set(pos.x, this.vehicleController.getProceduralTerrainHeight(pos.x, pos.z), pos.z);
        bin.rotation.y = Math.random() * Math.PI;
        this.proceduralWorldGroup.add(bin);
    });

    // 2. Market Stalls in busy areas
    const stallPositions = [
        new THREE.Vector3(-10, 0, -10),
        new THREE.Vector3(-10, 0, -15),
        new THREE.Vector3(-10, 0, -20),
        new THREE.Vector3(10, 0, -10),
        new THREE.Vector3(10, 0, -15),
        new THREE.Vector3(10, 0, -30),
        new THREE.Vector3(-110, 0, -15),
        new THREE.Vector3(-130, 0, -25),
    ];

    stallPositions.forEach(pos => {
        const stall = AssetBuilder.createStreetStall();
        stall.position.set(pos.x, this.vehicleController.getProceduralTerrainHeight(pos.x, pos.z), pos.z);
        if (Math.abs(pos.x) < 20) {
            stall.rotation.y = pos.x < 0 ? Math.PI/2 : -Math.PI/2;
        } else {
            stall.rotation.y = pos.z < -20 ? 0 : Math.PI;
        }
        this.proceduralWorldGroup.add(stall);
    });

    // 3. Electric Poles
    for (let i = 0; i < 15; i++) {
        const poleL = AssetBuilder.createElectricPole();
        poleL.position.set(-8.5, 0, -200 + i * 30);
        this.proceduralWorldGroup.add(poleL);

        const poleR = AssetBuilder.createElectricPole();
        poleR.position.set(8.5, 0, -200 + i * 30);
        this.proceduralWorldGroup.add(poleR);
    }

    // 4. Palm Trees
    const palmPositions = [
        new THREE.Vector3(0, 0, -40),
        new THREE.Vector3(0, 0, 40),
        new THREE.Vector3(-110, 0, 10),
        new THREE.Vector3(120, 0, -50),
        new THREE.Vector3(-45, 0, -145),
    ];

    palmPositions.forEach(pos => {
        const palm = AssetBuilder.createPalmTree();
        palm.position.set(pos.x, this.vehicleController.getProceduralTerrainHeight(pos.x, pos.z), pos.z);
        this.proceduralWorldGroup.add(palm);
    });

    // 5. Fruit Stands & Market Polish
    const fruitStandPositions = [
        new THREE.Vector3(-10, 0, -25),
        new THREE.Vector3(10, 0, -35),
        new THREE.Vector3(-120, 0, -15),
    ];
    fruitStandPositions.forEach(pos => {
        const stand = AssetBuilder.createFruitStand();
        stand.position.set(pos.x, this.vehicleController.getProceduralTerrainHeight(pos.x, pos.z), pos.z);
        stand.rotation.y = pos.x < 0 ? Math.PI/2 : -Math.PI/2;
        this.proceduralWorldGroup.add(stand);
    });

    // 6. Clothes Lines in Alleys
    const clothesPositions = [
        { pos: new THREE.Vector3(-15, 4, -40), rot: Math.PI/2, w: 6 },
        { pos: new THREE.Vector3(15, 4, -60), rot: Math.PI/2, w: 6 },
        { pos: new THREE.Vector3(-125, 4, 30), rot: 0, w: 8 },
    ];
    clothesPositions.forEach(c => {
        const line = AssetBuilder.createClothesLine(c.w);
        line.position.set(c.pos.x, c.pos.y, c.pos.z);
        line.rotation.y = c.rot;
        this.proceduralWorldGroup.add(line);
    });

    // 7. Stray Cats
    for (let i = 0; i < 10; i++) {
        const cat = AssetBuilder.createCat();
        const rx = (Math.random() - 0.5) * 100;
        const rz = (Math.random() - 0.5) * 100;
        cat.position.set(rx, this.vehicleController.getProceduralTerrainHeight(rx, rz), rz);
        cat.rotation.y = Math.random() * Math.PI * 2;
        this.proceduralWorldGroup.add(cat);
    }

    // 6. Mosque Minaret Lights (Green)
    this.proceduralWorldGroup.traverse((obj) => {
        if (obj.name === "minaret_top") {
            const greenLight = new THREE.PointLight(0x00ff00, 5, 20);
            greenLight.position.copy(obj.position).add(new THREE.Vector3(0, 5, 0));
            this.proceduralWorldGroup.add(greenLight);
        }
    });
  }

  private initAtmosphericEffects() {
    if (this.dustParticles) return;
    const dustCount = 450;
    const dustGeom = new THREE.BufferGeometry();
    const dustPositions = new Float32Array(dustCount * 3);
    for (let i = 0; i < dustCount; i++) {
      dustPositions[i * 3] = (Math.random() - 0.5) * 320;
      dustPositions[i * 3 + 1] = Math.random() * 20;
      dustPositions[i * 3 + 2] = (Math.random() - 0.5) * 320;
    }
    dustGeom.setAttribute('position', new THREE.BufferAttribute(dustPositions, 3));
    const dustMat = new THREE.PointsMaterial({
      color: 0x967b5c,
      size: 0.12,
      transparent: true,
      opacity: 0.22,
      sizeAttenuation: true
    });
    const dust = new THREE.Points(dustGeom, dustMat);
    this.scene.add(dust);
    this.dustParticles = dust;
  }

  private buildDetailed() {
    if (this.worldMode === 'procedural_sandbox') {
      this.ensureProceduralWorldBuilt();
    }
    if (this.npcs.length === 0) {
      this.initNPCs();
    }
    if (this.spawnedVehicles.length === 0) {
      this.initVehicles();
    }
    if (!this.playerGroup) {
      this.initPlayer();
    }
  }

  private buildBuildings() {
    const streetMat = new THREE.MeshStandardMaterial({ color: 0x1d1d1f, roughness: 0.8 });
    // Mountains winding road
    for (let z = -150; z >= -240; z -= 8) {
      const x = Math.sin(z * 0.05) * 60;
      const nextZ = z - 8;
      const nextX = Math.sin(nextZ * 0.05) * 60;
      const dx = nextX - x;
      const dz = nextZ - z;
      const len = Math.sqrt(dx * dx + dz * dz);
      const angle = Math.atan2(dx, dz);
      
      const roadPiece = new THREE.Mesh(
        new THREE.BoxGeometry(10, 0.05, len + 0.3),
        streetMat
      );
      const pieceY = this.vehicleController.getProceduralTerrainHeight((x + nextX) / 2, (z + nextZ) / 2);
      roadPiece.position.set((x + nextX) / 2, pieceY + 0.02, (z + nextZ) / 2);
      roadPiece.rotation.y = angle;
      roadPiece.receiveShadow = true;
      this.proceduralWorldGroup.add(roadPiece);
    }

    const hp: { x: number; z: number; w: number; d: number; h: number; stories: number; simplified?: boolean }[] = [];

    // Districts Building Logic
    for (let x = -45; x <= 45; x += 15) {
      if (Math.abs(x) < 12) continue; 
      for (let z = -75; z <= 75; z += 20) {
        if (Math.abs(z + 20) < 15) continue; 
        hp.push({
          x: x + (Math.random() - 0.5) * 3,
          z: z + (Math.random() - 0.5) * 3,
          w: 6 + Math.floor(Math.random() * 3),
          d: 6 + Math.floor(Math.random() * 3),
          h: 11 + Math.floor(Math.random() * 7),
          stories: 3 + Math.floor(Math.random() * 3),
          simplified: Math.abs(x) > 25 || Math.abs(z) > 40
        });
      }
    }
    // District B
    for (let x = -170; x <= -90; x += 16) {
      if (Math.abs(x + 120) < 12) continue; 
      for (let z = -70; z <= 70; z += 18) {
        hp.push({ x: x + (Math.random() - 0.5) * 2, z: z + (Math.random() - 0.5) * 2, w: 5.5, d: 5.5, h: 12, stories: 4, simplified: true });
      }
    }
    // District C
    for (let x = 90; x <= 170; x += 16) {
      if (Math.abs(x - 120) < 12) continue; 
      for (let z = -70; z <= 70; z += 18) {
        hp.push({ x: x + (Math.random() - 0.5) * 2, z: z + (Math.random() - 0.5) * 2, w: 6, d: 6, h: 13, stories: 4, simplified: true });
      }
    }

    hp.forEach((b) => {
      const house = AssetBuilder.createYemeniHouse({ width: b.w, depth: b.d, height: b.h, stories: b.stories, colorSeed: Math.floor(Math.random() * 1000) });
      const groundY = this.vehicleController.getProceduralTerrainHeight(b.x, b.z);
      house.position.set(b.x, groundY, b.z);
      this.proceduralWorldGroup.add(house);
      this.proceduralSolidBounds.push({ box: new THREE.Box3().setFromObject(house), type: 'house' });
    });
  }

  private buildLandmarks() {
    // Sabeel
    const sabeel = new THREE.Group();
    sabeel.position.set(0, 0.1, -20);
    const baseMesh = new THREE.Mesh(new THREE.BoxGeometry(4.2, 1.2, 4.2), new THREE.MeshStandardMaterial({ color: 0x5c4033 }));
    sabeel.add(baseMesh);
    this.proceduralWorldGroup.add(sabeel);
    this.proceduralSolidBounds.push({ box: new THREE.Box3(new THREE.Vector3(-2, 0, -22), new THREE.Vector3(2, 3, -18)), type: 'sabeel' });

    // Mosque
    const mosque = AssetBuilder.createYemeniMosque();
    mosque.position.set(18, 0.15, -8);
    this.proceduralWorldGroup.add(mosque);
    this.proceduralSolidBounds.push({ box: new THREE.Box3(new THREE.Vector3(10, 0, -16), new THREE.Vector3(26, 5, 0)), type: 'mosque' });

    // Castle
    const castle = YemeniArchitectureGenerator.createCairoCastle();
    castle.position.set(-85, 3.5, -45);
    this.proceduralWorldGroup.add(castle);

    // Fuel Station
    const fuelStation = AssetBuilder.createFuelStation();
    fuelStation.position.set(16, 0.15, 12);
    this.proceduralWorldGroup.add(fuelStation);
    this.proceduralSolidBounds.push({
      box: new THREE.Box3(new THREE.Vector3(16 - 7.5, 0, 12 - 5), new THREE.Vector3(16 + 7.5, 4.5, 12 + 5)),
      type: 'fuel_station'
    });
  }

  private initVehicles() {
    // Spawned Drivable Vehicles (Shas and Hilux immediately drivable; HiAce purchasable)
    this.spawnedVehicles = [
      { id: "veh_shas", model: "shas", color: 0xdfdfd7, pos: new THREE.Vector3(8, 0, 0), angle: Math.PI, velocity: 0, steerAngle: 0, group: null as any, ownerId: null, price: 25000 },
      { id: "veh_hilux", model: "hilux", color: 0x9e1313, pos: new THREE.Vector3(14, 0, -18), angle: 0, velocity: 0, steerAngle: 0, group: null as any, ownerId: null, price: 18000 },
      { id: "veh_hiace", model: "hiace", color: 0xfbfbf9, pos: new THREE.Vector3(-15, 0, 150), angle: Math.PI / 2, velocity: 0, steerAngle: 0, group: null as any, ownerId: 'npc_amin_8', price: 15000 }
    ];

    this.spawnedVehicles.forEach(v => {
      v.group = AssetBuilder.createYemeniVehicle({ model: v.model as any, color: v.color });
      v.pos.y = this.vehicleController.getTerrainHeight(v.pos.x, v.pos.z);
      v.group.position.copy(v.pos);
      v.group.rotation.y = v.angle;
      this.scene.add(v.group);
    });

    // Parked Scenic Vehicles
    const parkCoords = [
      { x: 22, z: 12, angle: Math.PI / 2, model: 'shas' as const, color: 0x9e1313 },
      { x: 22, z: 8, angle: Math.PI / 2, model: 'hiace' as const, color: 0xffffff }
    ];

    parkCoords.forEach((pk) => {
      const pGroup = AssetBuilder.createYemeniVehicle({ model: pk.model, color: pk.color });
      const pkY = this.vehicleController.getProceduralTerrainHeight(pk.x, pk.z);
      pGroup.position.set(pk.x, pkY + 0.15, pk.z);
      pGroup.rotation.y = pk.angle;
      this.proceduralWorldGroup.add(pGroup);
      this.parkedVehiclesGroup.push(pGroup);
      this.proceduralSolidBounds.push({ box: new THREE.Box3().setFromObject(pGroup), type: 'parked_vehicle' });
    });
  }

  private initPlayer() {
    this.playerGroup = AssetBuilder.createYemeniPlayer(0xd2a679, this.thobeColor, this.turbanColor, false, 'yemeni_man');
    this.playerGroup.position.copy(this.playerPos);
    this.scene.add(this.playerGroup);
  }

  private initNPCs() {
    const occupations = [
      { name: "Saleh", nameAr: "العم صالح (بائع البهارات)", job: "Spice Seller", thobe: 0xebe6dd, turban: 0x990000, startPos: new THREE.Vector3(-8.5, 0, -3), charType: 'yemeni_man' as const, dialogueAr: ["أهلاً بك في سوق تعز القديم! هل جربت بهاراتنا المميزة وبن صبر الأصيل؟", "كن حذراً عند قيادة السيارة في نقيل جبل صبر، الطريق وعر ويحتاج سيارة شاص قوية!", "إذا كنت تبحث عن عمل، العم صالح سيوفر لك مهام توصيل قريباً."] },
      { name: "Mukhtar", nameAr: "مختار (سائق تاكسي)", job: "Taxi Driver", thobe: 0xfcf9f2, turban: 0x2244aa, startPos: new THREE.Vector3(12, 0, 5), charType: 'modern_man' as const, dialogueAr: ["مرحباً يا أخي! سيارتي الشاص واقفة عند المحطة، بإمكانك قيادتها وتجربتها الآن.", "مدينتنا تعز ساحرة وخلابة، لكن شوارعها ضيقة. قد بحذر وبطء!"] },
      { name: "Imam Ghalib", nameAr: "الإمام غالب (إمام الجامع)", job: "Imam of Mosque", thobe: 0xffffff, turban: 0xffffff, startPos: new THREE.Vector3(18, 0, -2.5), charType: 'yemeni_man' as const, dialogueAr: ["السلام عليكم ورحمة الله. أهلاً بك في حي الأشرفية التاريخي العريق.", "تذكر دائماً أن مساعدة المحتاجين وتوصيل الأمانات من شيم الكرام."] },
      { name: "Bassam", nameAr: "بسام (مهندس المحطة)", job: "Station Operator", thobe: 0x4a525a, turban: 0xcc5500, startPos: new THREE.Vector3(15, 0, 11), charType: 'modern_man' as const, dialogueAr: ["الوقود جاهز في المحطة! سيارة الشاص لا تقبل إلا البنزين الممتاز.", "مشهد الغروب في تعز ساحر، خصوصاً عندما تضاء مصابيح الشوارع تدريجياً."] },
      { name: "Fares", nameAr: "فارس (شاب تعزي)", job: "Student", thobe: 0xe5e0d8, turban: 0x006622, startPos: new THREE.Vector3(-10, 0, 30), charType: 'modern_man' as const, dialogueAr: ["هل صعدت إلى جبل صبر من قبل؟ إطلالة مدينة تعز من الأعلى ليلاً لا تُنسى.", "أنا متوجه الآن لشراء بعض الفواكه الطازجة من بسطات السوق."] },
      { name: "Sadeq", nameAr: "صادق (معلم شاهي)", job: "Tea Maker", thobe: 0xfbfbf9, turban: 0x881111, startPos: new THREE.Vector3(-8.5, 0, -1), charType: 'yemeni_man' as const, dialogueAr: ["أهلاً بك! الشاهي العدني الساخن بنكهة الهيل والقرنفل جاهز الآن.", "أعمل هنا طوال النهار لتجهيز الشاي لزوار سوق المظفر القديم."] },
      { name: "Yahya", nameAr: "العم يحيى (عسال)", job: "Honey Dealer", thobe: 0xeeeeee, turban: 0xaa6600, startPos: new THREE.Vector3(-8.5, 0, 3), charType: 'yemeni_man' as const, dialogueAr: ["هذا هو العسل السدر اليمني الحر الأصلي، دواء لكل داء.", "يأتينا هذا العسل من جبال وصاب وعتمة خصيصاً لزبائننا في تعز."] },
      { name: "Hamoud", nameAr: "حمود (مزارع صبر)", job: "Mountain Farmer", thobe: 0xdcd0c0, turban: 0x445522, startPos: new THREE.Vector3(-12, 0, 50), charType: 'yemeni_man' as const, dialogueAr: ["أهلاً بك! لقد جلبنا اليوم أفضل أنواع الخضار الطازجة والنعناع الصبري العطري.", "العيش في جبال صبر هادئ وجميل، والزراعة في مدرجاتنا بركة."] },
      { name: "Amin", nameAr: "أمين (سائق دباب)", job: "Dabab Driver", thobe: 0xefefef, turban: 0x005577, startPos: new THREE.Vector3(-13, 0, 12), charType: 'modern_man' as const, dialogueAr: ["الدباب الأبيض جاهز لرحلة حول حي المظفر القديم. الركوب بـ 500 ريال فقط!", "نقوم بتوصيل الطلاب والمواطنين عبر شوارع تعز الضيقة يومياً."] },
      { name: "Faisal", nameAr: "فيصل (شاب مغترب)", job: "Visitor", thobe: 0xf2f2f2, turban: 0xaa2266, startPos: new THREE.Vector3(12, 0, -32), charType: 'modern_man' as const, dialogueAr: ["أنا سعيد جداً بالعودة لتعز وزيارة مسجد المظفر وجامع الأشرفية الأثري.", "الهواء هنا في المساء ينعش الروح."] },
      { name: "Mazen", nameAr: "مازن (دليل سياحي)", job: "Tour Guide", thobe: 0xffffff, turban: 0x55aa55, startPos: new THREE.Vector3(12, 0, -15), charType: 'modern_man' as const, dialogueAr: ["هذا المسجد بني في عهد الدولة الرسولية، ويتميز بنقوشه الإسلامية النادرة.", "أرشد السياح والزوار للتعرف على عظمة تاريخ عاصمة اليمن الثقافية تعز."] },
      { name: "Fatimah", nameAr: "فاطمة (بائعة نعناع)", job: "Herbs Vendor", thobe: 0x111111, turban: 0x111111, startPos: new THREE.Vector3(-8.5, 0, 7), charType: 'veiled_woman' as const, dialogueAr: ["اشترِ نعناع صبري فواح وريحان معطر لتزيين منزلك اليوم.", "نقطف النعناع فجراً من قمم جبل صبر الشاهق ونأتي به مباشرة للسوق."] },
      { name: "Tawfeeq", nameAr: "توفيق (ميكانيكي)", job: "Mechanic", thobe: 0x5a5a60, turban: 0x333333, startPos: new THREE.Vector3(11, 0, 13), charType: 'modern_man' as const, dialogueAr: ["نقوم بصيانة سيارات الشاص والهايلكس وتجهيزها للطرقات الجبلية الوعرة.", "تذكر فحص ضغط الإطارات والمكابح دائماً قبل صعود نقيل جبل صبر."] },
      { name: "Adel", nameAr: "عادل (صانع قمريات)", job: "Qamariyah Craftsman", thobe: 0xfbf9f5, turban: 0x770000, startPos: new THREE.Vector3(-25, 0, -25), charType: 'yemeni_man' as const, dialogueAr: ["نقوم بنحت الحجر والجبس وتطعيمه بالزجاج الملون لصناعة القمريات التقليدية.", "القمارية هي عين البيت اليمني ورمز هويته المعمارية الفريدة."] },
      { name: "Yasir", nameAr: "ياسر (بائع بخور)", job: "Incense Vendor", thobe: 0xe0d6c8, turban: 0x224422, startPos: new THREE.Vector3(-8.5, 0, -8), charType: 'yemeni_man' as const, dialogueAr: ["لدينا بخور تعزي وبخور عدني ملكي ذو رائحة زكية تدوم لأيام.", "نجهز الخلطات يدوياً وبطرق متوارثة في عائلتنا منذ عقود."] },
      { name: "Arwa", nameAr: "أروى (متسوقة)", job: "Shopper", thobe: 0x111111, turban: 0x111111, startPos: new THREE.Vector3(-5, 0, -10), charType: 'veiled_woman' as const, dialogueAr: ["السوق ممتلئ بالبضائع الجميلة والنعناع الصبري الطازج اليوم.", "الحمد لله على نعمة الأمن والأمان في مدينتنا الحبيبة تعز."] },
      { name: "Bilqis", nameAr: "بلقيس (معلمة مدرسة)", job: "Teacher", thobe: 0x111111, turban: 0x111111, startPos: new THREE.Vector3(16, 0, -18), charType: 'veiled_woman' as const, dialogueAr: ["العلم هو الضياء والنور لمدينتنا العريقة تعز العاصمة الثقافية.", "تلاميذنا في مدرسة حي الأشرفية مجتهدون وذوو طموح عالٍ جداً."] }
    ];

    // Procedurally scale up to 30 unique NPCs spread across the district
    for (let i = 0; i < 30; i++) {
      const configIdx = i % occupations.length;
      const ref = occupations[configIdx];
      
      const id = `npc_${ref.name.toLowerCase()}_${i}`;
      const name = `${ref.name} ${String.fromCharCode(65 + (i % 6))}`;
      const nameAr = `${ref.nameAr} (${i + 1})`;
      const homeId = `house_npc_${i % 5 + 1}`;
      
      // Assign schedule based on job
      let schedule: NPCScheduleEntry[] = [];
      if (ref.job === 'Student') {
          schedule = [
              { startTime: 0, endTime: 7, activity: NPCActivity.Sleeping, locationId: homeId },
              { startTime: 7, endTime: 13, activity: NPCActivity.Working, locationId: 'city_school' },
              { startTime: 13, endTime: 15, activity: NPCActivity.Eating, locationId: homeId },
              { startTime: 15, endTime: 18, activity: NPCActivity.Playing, locationId: 'market_square' },
              { startTime: 18, endTime: 24, activity: NPCActivity.Sleeping, locationId: homeId },
          ];
      } else if (ref.job.includes('Seller') || ref.job.includes('Vendor')) {
          schedule = [
              { startTime: 0, endTime: 6, activity: NPCActivity.Sleeping, locationId: homeId },
              { startTime: 6, endTime: 12, activity: NPCActivity.Working, locationId: 'market_square' },
              { startTime: 12, endTime: 13, activity: NPCActivity.Praying, locationId: 'main_mosque' },
              { startTime: 13, endTime: 19, activity: NPCActivity.Working, locationId: 'market_square' },
              { startTime: 19, endTime: 24, activity: NPCActivity.Sleeping, locationId: homeId },
          ];
      } else {
          schedule = [
              { startTime: 0, endTime: 8, activity: NPCActivity.Sleeping, locationId: homeId },
              { startTime: 8, endTime: 17, activity: NPCActivity.Walking, locationId: 'market_square' },
              { startTime: 17, endTime: 24, activity: NPCActivity.Sleeping, locationId: homeId },
          ];
      }

      // Calculate a distinct position along the district roads/hills
      let startPos: THREE.Vector3;
      if (i < 10) {
        // Main street sidewalk spots
        startPos = ref.startPos.clone().add(new THREE.Vector3(0, 0, (i - 5) * 6));
      } else if (i < 20) {
        // Al-Mudhaffar avenue cross street spots
        startPos = new THREE.Vector3((i - 15) * 10, 0, -20 + (i % 2 === 0 ? 1.5 : -1.5));
      } else {
        // Elevated terrace / hills spots
        startPos = new THREE.Vector3(-36 + (i - 25) * 2, i % 2 === 0 ? 0.2 : 1.4, -40 + (i % 3) * 3);
      }

      // Generate walking patrol path loops
      const path = [
        startPos.clone(),
        startPos.clone().add(new THREE.Vector3(i % 2 === 0 ? 3 : -3, 0, i % 2 === 0 ? 0 : 4)),
        startPos.clone()
      ];

      const npcModel = AssetBuilder.createYemeniPlayer(0xd2a679, ref.thobe, ref.turban, true, ref.charType);
      npcModel.position.copy(startPos);
      this.scene.add(npcModel);

      this.npcs.push({
        id: id,
        name: name,
        nameAr: nameAr,
        job: ref.job as any,
        group: npcModel,
        path: path,
        currentPathIdx: 0,
        speed: 1.0 + Math.random() * 0.6,
        dialogue: [
          `Hello! I am ${name}, working as a ${ref.job} here in Al-Mudhaffar, Taiz.`,
          `Welcome to Version 2.0 Living World update! Enjoy the dynamic city life.`,
          `Have a great time exploring our traditional stone houses and visiting checkpoints!`
        ],
        dialogueAr: ref.dialogueAr,
        activity: NPCActivity.Idle,
        schedule: schedule,
        homeId: homeId,
        targetLocationId: null
      });
    }

    // Add Children NPCs (playing in groups)
    for (let i = 0; i < 6; i++) {
        const startPos = new THREE.Vector3(-30 + Math.random() * 5, 0.2, -35 + Math.random() * 5);
        const childModel = AssetBuilder.createYemeniPlayer(0xd2a679, 0xffffff, 0x000000, true, 'modern_man');
        childModel.scale.set(0.65, 0.65, 0.65); // Children are smaller
        childModel.position.copy(startPos);
        this.scene.add(childModel);
        
        const path = [startPos.clone()];
        this.npcs.push({
            id: `child_${i}`,
            name: `Child ${i}`,
            nameAr: `طفل ${i+1}`,
            job: "Child",
            group: childModel,
            path: path,
            currentPathIdx: 0,
            speed: 3.5, // kids run fast
            dialogue: ["Playing is fun!", "Look at the castle!", "Taiz is beautiful!"],
            dialogueAr: ["هل تلعب معنا الغميضة؟", "انظر إلى قلعة القاهرة كيف تلمع في السماء!", "أنا أحب مدينة تعز كثيراً."],
            activity: NPCActivity.Playing,
            schedule: [
                { startTime: 7, endTime: 12, activity: NPCActivity.Working, locationId: 'city_school' },
                { startTime: 12, endTime: 18, activity: NPCActivity.Playing, locationId: 'market_square' },
                { startTime: 18, endTime: 24, activity: NPCActivity.Sleeping, locationId: 'house_npc_1' }
            ],
            homeId: 'house_npc_1',
            targetLocationId: null
        });
        (this.npcs[this.npcs.length - 1] as any).isChild = true;
        (this.npcs[this.npcs.length - 1] as any).state = 'playing';
    }
  }

  /**
   * Initializes inputs (WASD, shift, space, E interaction, and mouse drags)
   */
  private initInput() {
    this.handleKeyDown = (e: KeyboardEvent) => {
      const key = e.key.toLowerCase();
      this.keysPressed[key] = true;

      // Handle custom single-trigger actions
      if (key === 'e') {
        this.handleEInteraction();
      } else if (key === 'f' && this.isDriving) {
        this.exitVehicle();
      }
    };

    this.handleKeyUp = (e: KeyboardEvent) => {
      this.keysPressed[e.key.toLowerCase()] = false;
    };

    this.handleMouseMove = (e: MouseEvent) => {
      if (!this.mouseState.isDragging) return;
      const deltaX = e.clientX - this.mouseState.prevX;
      const deltaY = e.clientY - this.mouseState.prevY;
      
      this.targetCameraAngleH -= deltaX * 0.0055;
      this.targetCameraAngleV = THREE.MathUtils.clamp(this.targetCameraAngleV + deltaY * 0.0055, 0.08, Math.PI / 2.2);
      this.lastManualOrbitTime = performance.now();

      this.mouseState.prevX = e.clientX;
      this.mouseState.prevY = e.clientY;
    };

    this.handleMouseUp = () => {
      this.mouseState.isDragging = false;
    };

    this.handleMouseDown = (e: MouseEvent) => {
      this.mouseState.isDragging = true;
      this.mouseState.prevX = e.clientX;
      this.mouseState.prevY = e.clientY;
      this.lastManualOrbitTime = performance.now();
    };

    this.handleWheel = (e: WheelEvent) => {
      e.preventDefault();
      const zoomAmount = e.deltaY * 0.012;
      this.zoomCamera(zoomAmount);
    };

    this.handleTouchStart = (e: TouchEvent) => {
      if (e.touches.length === 1) {
        this.mouseState.isDragging = true;
        this.mouseState.prevX = e.touches[0].clientX;
        this.mouseState.prevY = e.touches[0].clientY;
        this.lastManualOrbitTime = performance.now();
      }
    };

    this.handleTouchMove = (e: TouchEvent) => {
      if (!this.mouseState.isDragging || e.touches.length === 0) return;
      const deltaX = e.touches[0].clientX - this.mouseState.prevX;
      const deltaY = e.touches[0].clientY - this.mouseState.prevY;

      this.targetCameraAngleH -= deltaX * 0.007;
      this.targetCameraAngleV = THREE.MathUtils.clamp(this.targetCameraAngleV + deltaY * 0.007, 0.08, Math.PI / 2.2);
      this.lastManualOrbitTime = performance.now();

      this.mouseState.prevX = e.touches[0].clientX;
      this.mouseState.prevY = e.touches[0].clientY;
    };

    this.handleTouchEnd = () => {
      this.mouseState.isDragging = false;
    };

    window.addEventListener('mousemove', this.handleMouseMove);
    window.addEventListener('mouseup', this.handleMouseUp);
    
    this.canvas.addEventListener('mousedown', this.handleMouseDown);
    this.canvas.addEventListener('wheel', this.handleWheel, { passive: false });
    this.canvas.addEventListener('touchstart', this.handleTouchStart);
    this.canvas.addEventListener('touchmove', this.handleTouchMove);
    this.canvas.addEventListener('touchend', this.handleTouchEnd);
  }

  /**
   * Real-time Sound Synthesis (Web Audio) for engine sounds
   */
  private startEngineSound() {
    try {
      if (!this.audioCtx) {
        this.audioCtx = new (window.AudioContext || (window as any).webkitAudioContext)();
      }
      if (this.audioCtx.state === 'suspended') {
        this.audioCtx.resume();
      }
      
      this.engineOsc = this.audioCtx.createOscillator();
      this.engineGain = this.audioCtx.createGain();
      
      this.engineOsc.type = 'sawtooth';
      this.engineOsc.frequency.setValueAtTime(45, this.audioCtx.currentTime); // Low engine rumble
      
      this.engineGain.gain.setValueAtTime(0.06, this.audioCtx.currentTime); // Safe, non-annoying volume
      
      this.engineOsc.connect(this.engineGain);
      this.engineGain.connect(this.audioCtx.destination);
      this.engineOsc.start();
    } catch (e) {
      console.warn("Audio Context init blocked by browser user gesture policies:", e);
    }
  }

  private stopEngineSound() {
    try {
      if (this.engineOsc) {
        this.engineOsc.stop();
        this.engineOsc.disconnect();
        this.engineOsc = null;
      }
      if (this.engineGain) {
        this.engineGain.disconnect();
        this.engineGain = null;
      }
    } catch (e) {
      console.warn("Audio stop error:", e);
    }
  }

  /**
   * Displays / Hides the rotating 3D visual mission checkpoint in the scene
   */
  public setMissionId(id: string | null) {
    this.activeMissionId = id;
    if (this.missionMarkerGroup) {
      this.scene.remove(this.missionMarkerGroup);
      this.missionMarkerGroup = null;
    }

    if (!id) return;

    this.missionMarkerGroup = new THREE.Group();

    // Cylindrical visual beam
    const colGeom = new THREE.CylinderGeometry(1.5, 1.5, 9, 16, 1, true);
    const colColor = id === 'taxi' ? 0xffbb00 : (id === 'delivery' ? 0x00ff66 : 0x00ccff);
    const colMat = new THREE.MeshBasicMaterial({
      color: colColor,
      transparent: true,
      opacity: 0.35,
      side: THREE.DoubleSide
    });
    const col = new THREE.Mesh(colGeom, colMat);
    col.position.y = 4.5;
    this.missionMarkerGroup.add(col);

    // Glowing rotating flat ring
    const ringGeom = new THREE.RingGeometry(1.2, 1.5, 16);
    const ringMat = new THREE.MeshBasicMaterial({ color: colColor, side: THREE.DoubleSide });
    const ring = new THREE.Mesh(ringGeom, ringMat);
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.15;
    this.missionMarkerGroup.add(ring);

    // Position exactly at the destination coordinates and snap to active terrain elevation
    let mx = 0;
    let mz = 0;
    if (id === 'taxi') {
      mx = -10;
      mz = 30;
    } else if (id === 'delivery') {
      mx = 18;
      mz = -8;
    } else if (id === 'hiace_run') {
      mx = 16;
      mz = 12;
    }
    const my = this.vehicleController.getTerrainHeight(mx, mz);
    this.missionMarkerGroup.position.set(mx, my, mz);

    this.scene.add(this.missionMarkerGroup);
  }

  /**
   * Action trigger when [E] is pressed:
   * - Enter/Exit vehicle
   * - Initiate conversation with nearby NPCs
   */
  private tryBuyVehicle(idx: number) {
    const v = this.spawnedVehicles[idx];
    if (this.playerStats.money >= v.price) {
        this.playerStats.money -= v.price;
        v.ownerId = 'player';
        this.ownedVehicles.push(v.id);
        this.saveGame();
        
        if (this.onStatsUpdate) this.onStatsUpdate(this.playerStats);
        if (this.onDialogue) {
            this.onDialogue({
                name: "System",
                nameAr: "النظام",
                text: `You now own this ${v.model}!`,
                textAr: `أصبحت تمتلك هذه السيارة (${v.model}) الآن!`
            });
        }
    } else {
        if (this.onDialogue) {
            this.onDialogue({
                name: "System",
                nameAr: "النظام",
                text: `You don't have enough money.`,
                textAr: `ليس لديك رصيد كافٍ لشراء هذه السيارة.`
            });
        }
    }
  }

  private tryEnterVehicle(idx: number) {
    const v = this.spawnedVehicles[idx];
    if (v.ownerId && v.ownerId !== 'player') {
        if (this.onDialogue) {
            this.onDialogue({
                name: "System",
                nameAr: "النظام",
                text: `You don't own this vehicle.`,
                textAr: `أنت لا تملك هذه السيارة.`
            });
        }
        return;
    }

    this.isEnteringVehicle = true;
    this.vehicleAnimTimer = 0.5;
    this.animStartPos.copy(this.playerPos);
    this.animEndPos.copy(v.pos);
    this.animTargetVehIdx = idx;
    this.callbacks.onPlaceVisited('fuel_station');
  }

  private handleEInteraction() {
    if (this.currentInteraction) {
      this.currentInteraction.action();
      return;
    }
  }

  /**
   * Updates light intensity and sky color depending on custom Day/Night hours
   */
  private animals: { group: THREE.Group; type: 'cat' | 'dog'; velocity: THREE.Vector3; timer: number }[] = [];
  private smokeSystems: THREE.Points[] = [];

  private initAnimals() {
    for (let i = 0; i < 8; i++) {
        const type = Math.random() > 0.5 ? 'cat' : 'dog';
        const color = type === 'cat' ? 0xffaa44 : 0x885522;
        const group = new THREE.Group();
        const body = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.3, 0.6), new THREE.MeshPhongMaterial({ color }));
        body.position.y = 0.2;
        group.add(body);
        
        group.position.set((Math.random() - 0.5) * 100, 0, (Math.random() - 0.5) * 100);
        this.scene.add(group);
        this.animals.push({ group, type, velocity: new THREE.Vector3(), timer: Math.random() * 5 });
    }
  }

  private updateAnimals(delta: number) {
    this.animals.forEach(animal => {
        animal.timer -= delta;
        if (animal.timer <= 0) {
            animal.timer = 2 + Math.random() * 5;
            animal.velocity.set((Math.random() - 0.5) * 2, 0, (Math.random() - 0.5) * 2);
        }
        
        if (animal.velocity.lengthSq() > 0.01) {
            this.animalStepTmp.copy(animal.velocity).multiplyScalar(delta);
            animal.group.position.add(this.animalStepTmp);
            animal.group.position.y = this.vehicleController.getTerrainHeight(animal.group.position.x, animal.group.position.z);
            this.animalLookTmp.copy(animal.group.position).add(animal.velocity);
            animal.group.lookAt(this.animalLookTmp);
        }
    });
  }

  private initBirds() {
    (this as any).birds = [];
    for (let i = 0; i < 8; i++) {
        const bird = new THREE.Group();
        const body = new THREE.Mesh(
            new THREE.BoxGeometry(0.2, 0.1, 0.4),
            new THREE.MeshStandardMaterial({ color: 0x222222 })
        );
        bird.add(body);
        
        const wingL = new THREE.Mesh(new THREE.BoxGeometry(0.6, 0.02, 0.2), body.material);
        wingL.position.set(-0.35, 0, 0);
        wingL.name = "wingL";
        bird.add(wingL);

        const wingR = wingL.clone();
        wingR.position.x = 0.35;
        wingR.name = "wingR";
        bird.add(wingR);

        this.scene.add(bird);
        (this as any).birds.push({
            group: bird,
            angle: Math.random() * Math.PI * 2,
            radius: 30 + Math.random() * 80,
            height: 20 + Math.random() * 15,
            speed: 0.2 + Math.random() * 0.3
        });
    }
  }

  public updateDayNightCycle(hours: number) {
    this.timeOfDay = hours;

    // Convert hours (0-24) to solar angle
    const angle = (hours / 24) * Math.PI * 2 - Math.PI / 2;
    const sunY = Math.sin(angle);
    const sunX = Math.cos(angle);

    // Dynamic light vector orientation
    this.sunLight.position.set(sunX * 50, sunY * 50, 20);

    // Compute sun colors and hemisphere hues using pre-allocated Color instances (zero-GC)
    if (sunY > 0.1) {
      const factor = Math.min(1.0, sunY * 3.0);

      this.dayColorTmp.setHex(0xfff5e6);
      this.twilightColorTmp.setHex(0xffaa44);
      this.dayColorTmp.lerp(this.twilightColorTmp, 1.0 - factor);
      this.sunLight.color.copy(this.dayColorTmp);
      this.sunLight.intensity = factor * 1.5;
      this.ambientLight.color.setHex(0xffffff);
      this.ambientLight.intensity = 0.35 + factor * 0.15;

      this.skyColorTmp.setHex(0x87ceeb);
      this.skyHorizonTmp.setHex(0xfba544);
      this.skyColorTmp.lerp(this.skyHorizonTmp, 1.0 - factor);
      this.renderer.setClearColor(this.skyColorTmp, 1.0);
      this.scene.fog!.color.copy(this.skyColorTmp);

      const wasNight = this.streetLightIntensity > 0;
      this.streetLightIntensity = 0.0;
      if (wasNight) {
        for (let i = 0; i < this.streetLights.length; i++) {
          const bulb = this.streetLights[i].mesh.getObjectByName("bulb") as THREE.Mesh | undefined;
          if (bulb && bulb.material) {
            (bulb.material as THREE.MeshStandardMaterial).emissiveIntensity = 0.0;
          }
        }
      }
    } else {
      const factor = Math.max(0.0, (sunY + 0.1) * 5.0);
      this.sunLight.color.setHex(0x557799);
      this.sunLight.intensity = (1.0 - factor) * 0.35;
      this.ambientLight.color.setHex(0x223344);
      this.ambientLight.intensity = 0.15;

      this.skyColorTmp.copy(this.nightBaseTmp).lerp(this.nightTwilightTmp, factor);
      this.renderer.setClearColor(this.skyColorTmp, 1.0);
      this.scene.fog!.color.copy(this.skyColorTmp);

      this.streetLightIntensity = 2.0 * (1.0 - factor);
      const bulbEmissive = 1.5 * (1.0 - factor);
      for (let i = 0; i < this.streetLights.length; i++) {
        const bulb = this.streetLights[i].mesh.getObjectByName("bulb") as THREE.Mesh | undefined;
        if (bulb && bulb.material) {
          (bulb.material as THREE.MeshStandardMaterial).emissiveIntensity = bulbEmissive;
        }
      }
    }

    const isNightHeadlights = hours < 6 || hours > 18;
    for (let v = 0; v < this.spawnedVehicles.length; v++) {
      const body = this.spawnedVehicles[v].group.getObjectByName("body");
      if (body) {
        for (let c = 0; c < body.children.length; c++) {
          const child = body.children[c] as THREE.Mesh;
          if (child.type === 'Mesh' && child.position.z > 2.0 && child.material) {
            (child.material as THREE.MeshStandardMaterial).emissiveIntensity = isNightHeadlights ? 2.0 : 0.0;
          }
        }
      }
    }
  }

  /**
   * Main game physics and frame updates
   */
  private update(delta: number) {
    if (this.gameState === 'loading') return;
    this.frameCount++;
    this.updateDebugVisuals();

    // Update NPC Schedules every few frames
    if (this.frameCount % 60 === 0) {
      this.updateNPCSchedules();
    }

    // 0. Update Animations Mixers for high-fidelity rigged models
    if (this.playerGroup) {
      this.checkModelAnimations();
    }
    if (this.playerMixer) {
      this.playerMixer.update(delta);
    }

    // 1b. Move AI Traffic Vehicles dynamically along procedural avenues (sandbox mode)
    if (this.worldMode === 'procedural_sandbox' && this.trafficVehicles && this.trafficVehicles.length > 0) {
      this.trafficVehicles.forEach((v) => {
        // Traffic Logic: Slow down if near player or other vehicles
        let currentSpeed = v.speed;
        const distToPlayer = v.group.position.distanceTo(this.playerPos);
        if (distToPlayer < 8.0) {
            currentSpeed *= 0.2; // Brake for player
        }

        v.progress += currentSpeed * v.direction * delta;

        if (v.route === 'main') {
          if (v.progress > 250 && v.direction > 0) v.progress = -250;
          if (v.progress < -250 && v.direction < 0) v.progress = 250;
          const targetX = v.direction > 0 ? 2.5 : -2.5;
          const ty = this.vehicleController.getTerrainHeight(targetX, v.progress);
          v.group.position.set(targetX, ty + 0.15, v.progress);
        } else if (v.route === 'hawban') {
          if (v.progress > 250 && v.direction > 0) v.progress = -250;
          if (v.progress < -250 && v.direction < 0) v.progress = 250;
          const targetZ = 150 + (v.direction > 0 ? 3.5 : -3.5);
          const ty = this.vehicleController.getTerrainHeight(v.progress, targetZ);
          v.group.position.set(v.progress, ty + 0.15, targetZ);
        } else if (v.route === 'bab_musa') {
          if (v.progress > 250 && v.direction > 0) v.progress = -250;
          if (v.progress < -250 && v.direction < 0) v.progress = 250;
          const targetX = -120 + (v.direction > 0 ? 2.0 : -2.0);
          const ty = this.vehicleController.getTerrainHeight(targetX, v.progress);
          v.group.position.set(targetX, ty + 0.15, v.progress);
        } else if (v.route === 'qahira') {
          if (v.progress > 250 && v.direction > 0) v.progress = -250;
          if (v.progress < -250 && v.direction < 0) v.progress = 250;
          const targetX = 120 + (v.direction > 0 ? 2.0 : -2.0);
          const ty = this.vehicleController.getTerrainHeight(targetX, v.progress);
          v.group.position.set(targetX, ty + 0.15, v.progress);
        }
      });
    }

    // 2. Control Transitions or Player/Vehicle locomotion
    if (this.isEnteringVehicle) {
      this.vehicleAnimTimer -= delta;
      const alpha = Math.max(0, Math.min(1.0, 1.0 - (this.vehicleAnimTimer / 0.5)));
      this.playerPos.lerpVectors(this.animStartPos, this.animEndPos, alpha);
      this.playerGroup.position.copy(this.playerPos);
      
      // Animate arms walking (using cached meshes for performance)
      if (this.armsCache.length === 0) {
        this.armsCache = this.playerGroup.children.filter(c => c.name === "leftArm" || c.name === "rightArm");
      }
      const swing = Math.sin(this.timer.getElapsedTime() * 12) * 0.15;
      this.armsCache.forEach((arm, i) => { 
        if (arm && arm.rotation) {
          arm.rotation.x = i === 0 ? swing : -swing; 
        }
      });

      if (this.vehicleAnimTimer <= 0) {
        this.isEnteringVehicle = false;
        // Complete the entry
        const idx = this.animTargetVehIdx;
        const veh = this.spawnedVehicles[idx];
        if (veh) {
          this.activeVehicleIdx = idx;
          this.vehicleGroup = veh.group;
          this.carPos = veh.pos;
          this.carAngle = veh.angle;
          this.carVelocity = 0;
          this.steerAngle = 0;
          this.isDriving = true;
          this.playerGroup.visible = false;
          this.playerVelocity.set(0, 0, 0);
          this.engineStartTimer = 1.0; // trigger engine vibration and starting
          this.targetCameraAngleH = this.carAngle + Math.PI;
          this.lastManualOrbitTime = 0;
          this.startEngineSound();
        }
      }
    } else if (this.isExitingVehicle) {
      this.vehicleAnimTimer -= delta;
      const alpha = Math.max(0, Math.min(1.0, 1.0 - (this.vehicleAnimTimer / 0.4)));
      this.playerPos.lerpVectors(this.animStartPos, this.animEndPos, alpha);
      this.playerGroup.position.copy(this.playerPos);

      // Animate jumping/stepping out
      this.playerGroup.scale.y = 1.0 + Math.sin(alpha * Math.PI) * 0.1;

      if (this.vehicleAnimTimer <= 0) {
        this.isExitingVehicle = false;
        this.playerGroup.scale.y = 1.0;
      }
    } else if (this.isDriving) {
      this.updateVehiclePhysics(delta);
    } else {
      this.updatePlayerPhysics(delta);
    }

    // 3. Float and circulate atmospheric gold dust particles slowly
    if (this.dustParticles) {
      const positions = this.dustParticles.geometry.attributes.position.array as Float32Array;
      for (let i = 0; i < positions.length; i += 3) {
        positions[i] += Math.sin(this.timer.getElapsedTime() * 0.5 + i) * 0.005;
        positions[i+1] -= 0.15 * delta; // slow fall
        if (positions[i+1] < 0) {
          positions[i+1] = 15; // wrap height
        }
      }
      this.dustParticles.geometry.attributes.position.needsUpdate = true;
    }

    // 4. Update Birds
    this.updateBirds(delta);
    this.updateAnimals(delta);

    // 5. Rotate 3D checkpoint rings for visual game feedback
    if (this.missionMarkerGroup) {
      this.missionMarkerGroup.children.forEach(child => {
        if (!child) return;
        const mesh = child as THREE.Mesh;
        if (mesh && mesh.isMesh && mesh.geometry && mesh.geometry.type === 'RingGeometry') {
          if (mesh.rotation) {
            mesh.rotation.z += 1.5 * delta;
          }
        }
      });
    }

    // 5. Resolve Camera spring arm following
    this.updateCameraFollow(delta);

    // 6. Gameplay system updates
    this.updateStats(delta);
    this.updateWeather(delta);
    this.updatePrayerSystem();
    this.checkInteractions();
    this.checkJobCompletion();
    this.updateEconomy(delta);
    this.updateNPCs(delta);
    this.updatePolice(delta);
    this.updateQuestSystem(delta);
    this.updateCutscene(delta);

    // 7. Throttled HUD coordinate sync (<= 10 Hz when moving, immediate on driving toggle)
    this.hudEmitAccum += delta;
    const activeX = this.isDriving ? this.carPos.x : this.playerPos.x;
    const activeZ = this.isDriving ? this.carPos.z : this.playerPos.z;
    const activeRot = this.isDriving ? this.carAngle : this.playerRotation;
    const activeSpeed = this.isDriving ? Math.abs(this.carVelocity) * 12 : this.playerVelocity.length() * 8;
    const dxHud = activeX - this.lastHudX;
    const dzHud = activeZ - this.lastHudZ;
    const movedOrSpun =
      Number.isNaN(this.lastHudX) ||
      dxHud * dxHud + dzHud * dzHud > 0.02 ||
      Math.abs(activeSpeed - this.lastHudSpeed) >= 0.5;
    if (this.isDriving !== this.lastHudDriving || (this.hudEmitAccum >= 0.1 && movedOrSpun)) {
      this.hudEmitAccum = 0;
      this.lastHudDriving = this.isDriving;
      this.lastHudX = activeX;
      this.lastHudZ = activeZ;
      this.lastHudSpeed = activeSpeed;
      this.callbacks.onPlayerCoords(activeX, activeZ, activeRot, this.isDriving, activeSpeed);
    }

    // 7b. Advance day/night cycle internally without 1s App-level React setInterval churn
    this.timeOfDay += 0.015 * delta;
    if (this.timeOfDay >= 24) this.timeOfDay -= 24;
    this.timeSyncAccum += delta;
    if (this.timeSyncAccum >= 1.0) {
      this.timeSyncAccum = 0;
      this.updateDayNightCycle(this.timeOfDay);
      const displayMinute = Math.floor(this.timeOfDay) * 60 + Math.floor((this.timeOfDay % 1) * 60);
      if (displayMinute !== this.lastEmittedMinute) {
        this.lastEmittedMinute = displayMinute;
        this.callbacks.onTimeUpdate?.(this.timeOfDay);
      }
    }

    // 8. Dynamically assign pooled lights to nearest street lamps to prevent WebGL uniform limits
    if (this.frameCount % 5 === 0) {
      this.updateDynamicLights();
    }

    // 9. Throttled GIS telemetry snapshot for HUD (3 Hz)
    if (this.frameCount % 20 === 0 && this.callbacks.onGISUpdate) {
      this.callbacks.onGISUpdate(this.getGISTelemetry());
    }
  }

  /**
   * Dynamically tracks the closest 6 streetlights to the player/car focus position,
   * positioning the pooled PointLights exactly at those locations without sorting allocations.
   */
  private updateDynamicLights() {
    if (!this.streetLights || this.streetLights.length === 0 || !this.activeLightsPool || this.activeLightsPool.length === 0) {
      return;
    }

    if (this.streetLightIntensity <= 0.0) {
      for (let i = 0; i < this.activeLightsPool.length; i++) {
        this.activeLightsPool[i].intensity = 0.0;
      }
      return;
    }

    const focusPos = this.isDriving ? this.carPos : this.playerPos;
    const poolCount = Math.min(this.activeLightsPool.length, this.streetLightTopIdx.length);
    for (let k = 0; k < poolCount; k++) {
      this.streetLightTopIdx[k] = -1;
      this.streetLightTopDist[k] = Infinity;
    }

    for (let i = 0; i < this.streetLights.length; i++) {
      const dSq = this.streetLights[i].lightPos.distanceToSquared(focusPos);
      if (dSq >= this.streetLightTopDist[poolCount - 1]) continue;

      let insertAt = poolCount - 1;
      while (insertAt > 0 && dSq < this.streetLightTopDist[insertAt - 1]) {
        this.streetLightTopDist[insertAt] = this.streetLightTopDist[insertAt - 1];
        this.streetLightTopIdx[insertAt] = this.streetLightTopIdx[insertAt - 1];
        insertAt--;
      }
      this.streetLightTopDist[insertAt] = dSq;
      this.streetLightTopIdx[insertAt] = i;
    }

    for (let k = 0; k < poolCount; k++) {
      const pl = this.activeLightsPool[k];
      const idx = this.streetLightTopIdx[k];
      if (idx >= 0) {
        pl.position.copy(this.streetLights[idx].lightPos);
        pl.intensity = this.streetLightIntensity;
      } else {
        pl.intensity = 0.0;
      }
    }
  }

  /**
   * Standard WASD/Sprinting Third-Person movement
   */
  /**
   * AAA-Inspired Physics-Based Locomotive & Character Controller
   */
  private updatePlayerPhysics(delta: number) {
    if (!this.playerGroup || this.gameState !== 'playing') return;

    if (this.isDriving && this.activeVehicleIdx !== -1) {
      this.updateVehiclePhysics(delta);
      
      // Exit vehicle with 'F' or 'E'
      if (this.keysPressed['f'] || this.keysPressed['e']) {
        this.exitVehicle();
      }
      return;
    }

    // 1. Input Processing (Camera-relative screen space: W walks away from camera, D walks right)
    const isSprinting = this.keysPressed['shift'];
    const isJumping = this.keysPressed[' '];
    
    let moveX = this.joystickInput.x;
    let moveZ = this.joystickInput.y;
    
    if (this.joystickInput.lengthSq() < 0.01) {
      if (this.keysPressed['w']) moveZ = 1;
      if (this.keysPressed['s']) moveZ = -1;
      if (this.keysPressed['a']) moveX = -1;
      if (this.keysPressed['d']) moveX = 1;
    }

    const camSin = Math.sin(this.cameraAngleH);
    const camCos = Math.cos(this.cameraAngleH);
    // Screen forward = (-sin H, 0, -cos H), Screen right = (cos H, 0, -sin H)
    const worldMoveX = moveX * camCos - moveZ * camSin;
    const worldMoveZ = -moveX * camSin - moveZ * camCos;

    this.tempVec3.set(worldMoveX, 0, worldMoveZ);
    if (this.tempVec3.lengthSq() > 1) this.tempVec3.normalize();

    const hasInput = this.tempVec3.lengthSq() > 0.01;
    
    // 2. State Machine Logic
    this.lastState = this.playerState;
    
    if (this.isDriving) {
      this.playerState = PlayerState.Driving;
    } else if (this.isEnteringVehicle) {
      this.playerState = PlayerState.EnteringVehicle;
    } else if (this.isExitingVehicle) {
      this.playerState = PlayerState.ExitingVehicle;
    } else if (!this.isGrounded) {
      this.playerState = this.playerVelocity.y > 0 ? PlayerState.Jump : PlayerState.Fall;
    } else if (this.landingSquatTimer > 0) {
      this.playerState = PlayerState.Landing;
      this.landingSquatTimer -= delta;
    } else if (hasInput) {
      const speedSq = this.playerVelocity.x * this.playerVelocity.x + this.playerVelocity.z * this.playerVelocity.z;
      if (isSprinting) this.playerState = PlayerState.Sprint;
      else if (speedSq > 64) this.playerState = PlayerState.Run;
      else if (speedSq > 16) this.playerState = PlayerState.Jog;
      else this.playerState = PlayerState.Walk;
    } else {
      this.playerState = PlayerState.Idle;
      
      // Idle Animation: Breathing & Micro-movement
      const breathe = Math.sin(this.timer.getElapsedTime() * 1.5) * 0.015;
      this.playerGroup.scale.y = 1.0 + breathe;
    }

    if (this.playerState !== this.lastState) {
      this.stateTimer = 0;
    }
    this.stateTimer += delta;

    // 3. Movement Physics
    let targetSpeed = 0;
    switch (this.playerState) {
      case PlayerState.Sprint: targetSpeed = 12.5; break;
      case PlayerState.Run: targetSpeed = 8.5; break;
      case PlayerState.Jog: targetSpeed = 5.5; break;
      case PlayerState.Walk: targetSpeed = 3.5; break;
    }

    const accel = this.isGrounded ? (hasInput ? 22 : 14) : 5;
    
    if (hasInput && !this.isEnteringVehicle && !this.isExitingVehicle) {
      this.playerVelocity.x = THREE.MathUtils.damp(this.playerVelocity.x, this.tempVec3.x * targetSpeed, accel, delta);
      this.playerVelocity.z = THREE.MathUtils.damp(this.playerVelocity.z, this.tempVec3.z * targetSpeed, accel, delta);
      
      const targetRotation = Math.atan2(this.tempVec3.x, this.tempVec3.z);
      const rotationDiff = Math.atan2(
        Math.sin(targetRotation - this.playerRotation),
        Math.cos(targetRotation - this.playerRotation)
      );
      this.playerRotation += rotationDiff * (1 - Math.exp(-12 * delta));
    } else {
      this.playerVelocity.x = THREE.MathUtils.damp(this.playerVelocity.x, 0, accel, delta);
      this.playerVelocity.z = THREE.MathUtils.damp(this.playerVelocity.z, 0, accel, delta);
    }

    // Gravity & Jump
    this.playerVelocity.y -= 28 * delta;
    if (isJumping && this.isGrounded && !this.isEnteringVehicle && !this.isExitingVehicle) {
      this.playerVelocity.y = 11;
      this.isGrounded = false;
      this.playFootstep();
    }

    this.playerPos.addScaledVector(this.playerVelocity, delta);
    
    const groundY = this.vehicleController.getTerrainHeight(this.playerPos.x, this.playerPos.z);
    if (this.playerPos.y <= groundY) {
      if (!this.isGrounded && this.playerVelocity.y < -6) this.landingSquatTimer = 0.25;
      this.playerPos.y = groundY;
      this.playerVelocity.y = Math.max(0, this.playerVelocity.y);
      this.isGrounded = true;
    } else {
      this.isGrounded = false;
    }

    // Zero-GC Spatial Hash AABB Collision sliding
    this.playerBoxTmp.setFromCenterAndSize(this.playerPos, this.playerBoxSizeTmp);
    const nearbyPlayerSolids = this.activeSpatialGrid.queryBox(
      this.playerBoxTmp,
      this.nearbySolidsTmp
    );
    for (let i = 0; i < nearbyPlayerSolids.length; i++) {
      const solid = nearbyPlayerSolids[i];
      if (this.playerBoxTmp.intersectsBox(solid.box)) {
        solid.box.getCenter(this.solidCenterTmp);
        this.solidDiffTmp.subVectors(this.playerPos, this.solidCenterTmp);
        this.solidDiffTmp.y = 0;
        if (this.solidDiffTmp.lengthSq() > 1e-5) {
          this.playerPos.addScaledVector(this.solidDiffTmp.normalize(), 0.12);
        }
        this.playerVelocity.set(0, this.playerVelocity.y, 0);
      }
    }

    // Playable world boundary containment on foot
    if (this.worldMode === 'gis_pilot' && this.gisWorldManager.elevationSampler.isReady()) {
      const b = this.gisWorldManager.getPlayableLocalBounds();
      this.playerPos.x = THREE.MathUtils.clamp(this.playerPos.x, b.minX + 1, b.maxX - 1);
      this.playerPos.z = THREE.MathUtils.clamp(this.playerPos.z, b.minZ + 1, b.maxZ - 1);
    } else {
      this.playerPos.x = THREE.MathUtils.clamp(this.playerPos.x, -248, 248);
      this.playerPos.z = THREE.MathUtils.clamp(this.playerPos.z, -248, 248);
    }
    this.playerPos.y = Math.max(
      this.playerPos.y,
      this.vehicleController.getTerrainHeight(this.playerPos.x, this.playerPos.z)
    );

    this.playerGroup.position.copy(this.playerPos);
    this.playerGroup.rotation.y = this.playerRotation;

    this.animateCharacter(delta);
  }

  /**
   * Detects if the player model has loaded and initializes its animation mixer
   */
  private checkModelAnimations() {
    if (!this.playerGroup) return;

    const model = this.playerGroup.getObjectByName("characterModel");
    if (model && !this.playerMixer) {
      const animations = model.userData.animations;
      if (animations && animations.length > 0) {
        this.playerMixer = new THREE.AnimationMixer(model);
        
        // Map animations to clips
        this.playerClips = animations;
        
        // Find default idle animation
        const idleClip = animations.find((a: THREE.AnimationClip) => 
          a.name.toLowerCase().includes('idle') || a.name.toLowerCase().includes('wait')
        ) || animations[0];
        
        this.playerMixer.clipAction(idleClip).play();
        console.log(`[LUMEN ENGINE] Info: Initialized animation mixer for player model with ${animations.length} clips.`);
      }
    }
  }

  /**
   * Procedural Character Animation based on State
   */
  private animateCharacter(delta: number) {
    if (this.playerMixer) {
      this.updateAnimationState();
      return;
    }

    if (this.cachedPlayerBoneRoot !== this.playerGroup || !this.cachedPlayerBones) {
      this.cachedPlayerBoneRoot = this.playerGroup;
      this.cachedPlayerBones = {
        leftArm: this.playerGroup.getObjectByName("leftArm"),
        rightArm: this.playerGroup.getObjectByName("rightArm"),
        leftLeg: this.playerGroup.getObjectByName("leftLeg"),
        rightLeg: this.playerGroup.getObjectByName("rightLeg"),
        thobe: this.playerGroup.getObjectByName("thobe"),
        head: this.playerGroup.getObjectByName("head")
      };
    }
    const bones = this.cachedPlayerBones;
    
    if (!bones.leftArm || !bones.rightArm || !bones.leftLeg || !bones.rightLeg) return;

    // 1. Torso Squash & Stretch and Breathing
    const breathing = Math.sin(this.timer.getElapsedTime() * 2.5) * 0.02;
    const squatAmount = this.landingSquatTimer > 0 ? (this.landingSquatTimer / 0.25) * 0.2 : 0;
    
    if (bones.thobe) {
      bones.thobe.scale.y = THREE.MathUtils.lerp(bones.thobe.scale.y, 1.0 - squatAmount + breathing, 12 * delta);
      bones.thobe.position.y = 1.35 - squatAmount * 0.5;
    }

    let animSpeed = 0;
    let swingAmp = 0;

    switch (this.playerState) {
      case PlayerState.Sprint: animSpeed = 16; swingAmp = 0.55; break;
      case PlayerState.Run: animSpeed = 13; swingAmp = 0.45; break;
      case PlayerState.Jog: animSpeed = 10; swingAmp = 0.35; break;
      case PlayerState.Walk: animSpeed = 7; swingAmp = 0.25; break;
      case PlayerState.Idle: animSpeed = 3.5; swingAmp = 0.08; break;
    }

    this.walkCycleTime += delta * animSpeed;
    const swing = Math.sin(this.walkCycleTime) * swingAmp;
    const lerpSpeed = 14 * delta;
    
    // Footstep trigger logic
    if (this.isGrounded && this.playerState !== PlayerState.Idle && this.playerState !== PlayerState.Landing) {
        const stepTrigger = Math.sin(this.walkCycleTime);
        if ((this.lastStepSin > 0 && stepTrigger <= 0) || (this.lastStepSin < 0 && stepTrigger >= 0)) {
            this.playFootstep();
        }
        this.lastStepSin = stepTrigger;
    } else {
        this.lastStepSin = 0;
    }

    bones.leftArm.rotation.x = THREE.MathUtils.lerp(bones.leftArm.rotation.x, -swing, lerpSpeed);
    bones.rightArm.rotation.x = THREE.MathUtils.lerp(bones.rightArm.rotation.x, swing, lerpSpeed);
    
    // Head tracking and idle breathing
    if (bones.head) {
        if (this.playerState === PlayerState.Idle) {
            bones.head.rotation.y = THREE.MathUtils.lerp(bones.head.rotation.y, Math.sin(this.timer.getElapsedTime() * 0.8) * 0.35, lerpSpeed * 0.5);
            bones.head.rotation.x = THREE.MathUtils.lerp(bones.head.rotation.x, Math.sin(this.timer.getElapsedTime() * 1.2) * 0.1, lerpSpeed * 0.5);
        } else {
            bones.head.rotation.y = THREE.MathUtils.lerp(bones.head.rotation.y, 0, lerpSpeed);
            bones.head.rotation.x = THREE.MathUtils.lerp(bones.head.rotation.x, 0, lerpSpeed);
        }
    }
    
    if (this.playerState !== PlayerState.Idle && this.isGrounded && this.playerState !== PlayerState.Landing) {
      bones.leftLeg.rotation.x = THREE.MathUtils.lerp(bones.leftLeg.rotation.x, swing, lerpSpeed);
      bones.rightLeg.rotation.x = THREE.MathUtils.lerp(bones.rightLeg.rotation.x, -swing, lerpSpeed);
    } else {
      bones.leftLeg.rotation.x = THREE.MathUtils.lerp(bones.leftLeg.rotation.x, 0, lerpSpeed);
      bones.rightLeg.rotation.x = THREE.MathUtils.lerp(bones.rightLeg.rotation.x, 0, lerpSpeed);
    }

    // Air pose
    if (!this.isGrounded) {
      bones.leftArm.rotation.z = THREE.MathUtils.lerp(bones.leftArm.rotation.z, 0.6, lerpSpeed);
      bones.rightArm.rotation.z = THREE.MathUtils.lerp(bones.rightArm.rotation.z, -0.6, lerpSpeed);
      bones.leftLeg.rotation.x = THREE.MathUtils.lerp(bones.leftLeg.rotation.x, -0.2, lerpSpeed);
      bones.rightLeg.rotation.x = THREE.MathUtils.lerp(bones.rightLeg.rotation.x, -0.2, lerpSpeed);
    } else {
      bones.leftArm.rotation.z = THREE.MathUtils.lerp(bones.leftArm.rotation.z, 0.1, lerpSpeed);
      bones.rightArm.rotation.z = THREE.MathUtils.lerp(bones.rightArm.rotation.z, -0.1, lerpSpeed);
    }
  }

  private updateAnimationState() {
    if (!this.playerMixer || !this.playerClips) return;

    let targetAnim = 'idle';
    switch (this.playerState) {
      case PlayerState.Walk: targetAnim = 'walk'; break;
      case PlayerState.Jog: targetAnim = 'jog'; break;
      case PlayerState.Run: targetAnim = 'run'; break;
      case PlayerState.Sprint: targetAnim = 'sprint'; break;
      case PlayerState.Jump: targetAnim = 'jump'; break;
      case PlayerState.Fall: targetAnim = 'fall'; break;
      case PlayerState.Landing: targetAnim = 'land'; break;
      default: targetAnim = 'idle';
    }

    const clip = this.playerClips.find(c => c.name.toLowerCase().includes(targetAnim));
    if (clip) {
      const action = this.playerMixer.clipAction(clip);
      if (!action.isRunning()) {
        // Smoothly crossfade to new animation
        const currentActions = (this.playerMixer as any)._actions;
        if (currentActions) {
           currentActions.forEach((a: any) => {
             if (a !== action && a.isRunning()) a.fadeOut(0.2);
           });
        }
        action.reset().fadeIn(0.2).play();
      }
    }
  }

  /**
   * Refined Vehicle Physics & Controls
   */
  private updateVehiclePhysics(delta: number) {
    if (!this.vehicleGroup || !this.isDriving) return;
    
    const activeVeh = this.spawnedVehicles[this.activeVehicleIdx];
    if (!activeVeh) return;

    const analogSteer = Math.abs(this.joystickInput.x) > 0.05 ? -this.joystickInput.x : undefined;

    const newState = this.vehicleController.update({
      keysPressed: this.keysPressed,
      currentPos: this.carPos,
      currentAngle: this.carAngle,
      currentVelocity: this.carVelocity,
      steerAngle: this.steerAngle,
      steerInput: analogSteer,
      delta: delta,
      solidBounds: this.solidBounds,
      spatialGrid: this.activeSpatialGrid,
      modelType: activeVeh.model
    });

    this.carPos.copy(newState.position);
    this.carAngle = newState.angle;
    this.carVelocity = newState.velocity;
    this.steerAngle = newState.steerAngle;

    this.vehicleGroup.position.copy(this.carPos);
    this.vehicleGroup.rotation.y = this.carAngle;

    if (this.cachedVehicleBodyRoot !== this.vehicleGroup) {
      this.cachedVehicleBodyRoot = this.vehicleGroup;
      this.cachedVehicleBody = this.vehicleGroup.getObjectByName("body") ?? null;
    }
    const body = this.cachedVehicleBody;
    if (body) {
      body.rotation.z = THREE.MathUtils.damp(body.rotation.z, newState.bodyRoll, 8, delta);
      body.rotation.x = THREE.MathUtils.damp(body.rotation.x, newState.bodyPitch, 8, delta);
    }

    for (let i = 0; i < this.vehicleGroup.children.length; i++) {
      const wh = this.vehicleGroup.children[i];
      if (wh.name.startsWith("wheel_")) {
        wh.rotation.x += this.carVelocity * 2 * delta;
        if (wh.name === "wheel_fl" || wh.name === "wheel_fr") {
          wh.rotation.y = this.steerAngle;
        }
      }
    }

    if (this.audioCtx && this.engineOsc) {
      const pitch = 42 + Math.abs(this.carVelocity) * 1.8;
      this.engineOsc.frequency.setTargetAtTime(pitch, this.audioCtx.currentTime, 0.1);
    }
  }

  /**
   * Balanced Spring-Arm Chase & Orbit Camera (Zero-GC, Auto-Follow, Analytical AABB Collision)
   */
  private updateCameraFollow(delta: number) {
    if (this.isCutsceneActive) return;

    if (this.gameState === 'menu') {
      const time = this.timer.getElapsedTime();
      this.cameraAngleH += 0.06 * delta;
      this.cameraAngleV = 0.25 + Math.sin(time * 0.1) * 0.05;
      this.camera.position.set(130 * Math.sin(this.cameraAngleH), 45, 130 * Math.cos(this.cameraAngleH));
      this.camera.lookAt(0, 5, 0);
      return;
    }

    const focus = this.isDriving ? this.vehicleGroup : this.playerGroup;
    if (!focus) return;

    // Auto-follow behind moving vehicle when user isn't actively orbiting manually
    const manualCooldownElapsed = performance.now() - this.lastManualOrbitTime > 1150;
    if (this.isDriving && !this.mouseState.isDragging && manualCooldownElapsed) {
      const speedAbs = Math.abs(this.carVelocity);
      if (speedAbs > 0.35) {
        const behindCarAngle = this.carAngle + Math.PI;
        const diff = Math.atan2(
          Math.sin(behindCarAngle - this.targetCameraAngleH),
          Math.cos(behindCarAngle - this.targetCameraAngleH)
        );
        const followStrength = THREE.MathUtils.clamp(2.2 + speedAbs * 0.22, 2.2, 5.5);
        this.targetCameraAngleH += diff * (1 - Math.exp(-followStrength * delta));

        // Gentle pitch balance behind vehicle
        this.targetCameraAngleV = THREE.MathUtils.damp(this.targetCameraAngleV, 0.24, 2.5, delta);
      }
    }

    // Subtle speed-based FOV cue
    const speedNorm = this.isDriving ? THREE.MathUtils.clamp(Math.abs(this.carVelocity) / 22, 0, 1) : 0;
    const targetFov = 45 + speedNorm * 6.5;
    if (Math.abs(this.camera.fov - targetFov) > 0.05) {
      this.camera.fov = THREE.MathUtils.damp(this.camera.fov, targetFov, 5, delta);
      this.camera.updateProjectionMatrix();
    }

    const pivotHeight = this.isDriving ? 1.65 : 1.75;
    const shoulderOff = this.isDriving ? 0 : 0.35;

    this.camPivotTmp.set(focus.position.x, focus.position.y + pivotHeight, focus.position.z);
    if (shoulderOff !== 0) {
      this.camRightTmp.set(Math.cos(this.cameraAngleH), 0, -Math.sin(this.cameraAngleH));
      this.camPivotTmp.addScaledVector(this.camRightTmp, shoulderOff);
    }

    const pivotSmooth = 1 - Math.exp(-14 * delta);
    this.cameraLookTarget.lerp(this.camPivotTmp, pivotSmooth);

    // Shortest-angle smooth camera orbit interpolation
    const hDiff = Math.atan2(
      Math.sin(this.targetCameraAngleH - this.cameraAngleH),
      Math.cos(this.targetCameraAngleH - this.cameraAngleH)
    );
    this.cameraAngleH += hDiff * (1 - Math.exp(-11 * delta));
    this.cameraAngleV = THREE.MathUtils.damp(this.cameraAngleV, this.targetCameraAngleV, 11, delta);

    const dynamicRadius = this.isDriving
      ? Math.max(this.cameraRadius, 6.4 + speedNorm * 1.4)
      : this.cameraRadius;

    const cosV = Math.cos(this.cameraAngleV);
    this.camOffsetTmp.set(
      dynamicRadius * Math.sin(this.cameraAngleH) * cosV,
      dynamicRadius * Math.sin(this.cameraAngleV),
      dynamicRadius * Math.cos(this.cameraAngleH) * cosV
    );

    // Fast analytical AABB ray occlusion against nearby spatial grid cells
    let resolvedRadius = dynamicRadius;
    this.camRayDirTmp.copy(this.camOffsetTmp).normalize();
    this.camRayTmp.set(this.cameraLookTarget, this.camRayDirTmp);

    const nearbyCamSolids = this.activeSpatialGrid.queryRadius(
      this.cameraLookTarget.x,
      this.cameraLookTarget.z,
      dynamicRadius + 6,
      this.nearbySolidsTmp
    );
    for (let i = 0; i < nearbyCamSolids.length; i++) {
      const box = nearbyCamSolids[i].box;
      if (this.camRayTmp.intersectBox(box, this.camHitTmp)) {
        const dist = this.cameraLookTarget.distanceTo(this.camHitTmp);
        if (dist > 0.6 && dist < resolvedRadius) {
          resolvedRadius = Math.max(1.8, dist * 0.9);
        }
      }
    }

    this.currentCameraRadius = THREE.MathUtils.damp(this.currentCameraRadius, resolvedRadius, 12, delta);
    this.camFinalPosTmp
      .copy(this.cameraLookTarget)
      .addScaledVector(this.camRayDirTmp, this.currentCameraRadius);

    const terrainAtCam = this.vehicleController.getTerrainHeight(this.camFinalPosTmp.x, this.camFinalPosTmp.z);
    if (this.camFinalPosTmp.y < terrainAtCam + 0.75) {
      this.camFinalPosTmp.y = terrainAtCam + 0.75;
    }

    const posSmooth = 1 - Math.exp(-16 * delta);
    this.camera.position.lerp(this.camFinalPosTmp, posSmooth);
    this.camera.lookAt(this.cameraLookTarget);

    if (this.sunLight) {
      this.sunLight.position.set(
        this.cameraLookTarget.x + 35,
        this.cameraLookTarget.y + 60,
        this.cameraLookTarget.z + 20
      );
      this.sunLight.target.position.copy(this.cameraLookTarget);
      this.sunLight.target.updateMatrixWorld();
    }
  }

  private scheduleAfterSoftwareDraw(cb: () => void) {
    if (this.isDisposed || !this.renderer) return;
    try {
      const gl = this.renderer.getContext() as WebGL2RenderingContext;
      const sync = gl.fenceSync?.(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      if (!sync) {
        this.softwareGlTimerId = window.setTimeout(cb, 80);
        return;
      }
      gl.flush();
      const poll = () => {
        if (this.isDisposed) {
          gl.deleteSync(sync);
          return;
        }
        const state = gl.getSyncParameter(sync, gl.SYNC_STATUS);
        if (state === gl.UNSIGNALED) {
          this.softwareGlTimerId = window.setTimeout(poll, 5);
        } else {
          gl.deleteSync(sync);
          this.softwareGlTimerId = window.setTimeout(cb, 80);
        }
      };
      this.softwareGlTimerId = window.setTimeout(poll, 5);
    } catch {
      this.softwareGlTimerId = window.setTimeout(cb, 80);
    }
  }

  private startLoop() {
    let lastTime = performance.now();
    let frames = 0;
    let fpsTimer = 0;

    const tick = () => {
      if (this.isDisposed) return;
      const now = performance.now();
      const delta = Math.min(this.timer.getDelta(), 0.08);
      
      if (this.gameState === 'loading') {
        lastTime = now;
        this.animationFrameId = requestAnimationFrame(tick);
        return;
      }

      // FPS Tracking logic (rendered gameplay frames only)
      frames++;
      fpsTimer += (now - lastTime);
      lastTime = now;

      if (fpsTimer >= 1000) {
        const fps = Math.max(1, Math.round((frames * 1000) / fpsTimer));
        if (this.callbacks.onFPS) this.callbacks.onFPS(fps);
        frames = 0;
        fpsTimer = 0;
      }

      this.update(delta);
      this.renderer.render(this.scene, this.camera);
      if (this.isSoftwareGl) {
        this.scheduleAfterSoftwareDraw(tick);
      } else {
        this.animationFrameId = requestAnimationFrame(tick);
      }
    };
    tick();
  }

  /**
   * Generates procedurally synthesized high-quality footstep sounds on stone or asphalt.
   */
  private playFootstep() {
    if (!this.audioCtx || this.isMuted) return;
    try {
      if (this.audioCtx.state === 'suspended') {
        this.audioCtx.resume();
      }

      // We synthesize a short noise-based low thud
      const osc = this.audioCtx.createOscillator();
      const gain = this.audioCtx.createGain();
      const filter = this.audioCtx.createBiquadFilter();

      osc.type = 'triangle';
      // Low frequency thud
      osc.frequency.setValueAtTime(58, this.audioCtx.currentTime);
      osc.frequency.exponentialRampToValueAtTime(8, this.audioCtx.currentTime + 0.12);

      filter.type = 'lowpass';
      filter.frequency.setValueAtTime(140, this.audioCtx.currentTime);

      gain.gain.setValueAtTime(this.soundVolume * 0.18, this.audioCtx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, this.audioCtx.currentTime + 0.12);

      osc.connect(filter);
      filter.connect(gain);
      gain.connect(this.audioCtx.destination);

      osc.start();
      osc.stop(this.audioCtx.currentTime + 0.14);
    } catch (e) {
      // safe fallback
    }
  }

  // --- PUBLIC API FOR FRONTEND INTEGRATION ---

  public setSoundVolume(v: number) {
    this.soundVolume = v;
  }

  public setMusicVolume(v: number) {
    this.musicVolume = v;
  }

  public setMuted(muted: boolean) {
    this.isMuted = muted;
    if (muted) {
      this.stopEngineSound();
    } else if (this.isDriving) {
      this.startEngineSound();
    }
  }

  public zoomCamera(amount: number) {
    this.cameraRadius = THREE.MathUtils.clamp(this.cameraRadius + amount, 2.0, 250.0);
  }

  private snapCameraToFocus() {
    if (!this.camera) return;
    const focusPos = this.isDriving ? this.carPos : this.playerPos;
    const pivotHeight = this.isDriving ? 1.65 : 1.75;
    const radius = Math.max(2.5, this.currentCameraRadius || this.cameraRadius || 5.5);
    this.cameraLookTarget.set(focusPos.x, focusPos.y + pivotHeight, focusPos.z);
    const cosV = Math.cos(this.cameraAngleV);
    this.camera.position.set(
      this.cameraLookTarget.x + radius * Math.sin(this.cameraAngleH) * cosV,
      this.cameraLookTarget.y + radius * Math.sin(this.cameraAngleV),
      this.cameraLookTarget.z + radius * Math.cos(this.cameraAngleH) * cosV
    );
    const terrainAtCam = this.vehicleController.getTerrainHeight(this.camera.position.x, this.camera.position.z);
    if (this.camera.position.y < terrainAtCam + 0.75) {
      this.camera.position.y = terrainAtCam + 0.75;
    }
    this.camera.lookAt(this.cameraLookTarget);
  }

  public resetCamera() {
    this.cameraRadius = this.isDriving ? 6.8 : 5.5;
    this.currentCameraRadius = this.cameraRadius;
    const targetH = this.isDriving ? this.carAngle + Math.PI : this.playerRotation + Math.PI;
    this.cameraAngleH = targetH;
    this.cameraAngleV = 0.24;
    this.targetCameraAngleH = targetH;
    this.targetCameraAngleV = 0.24;
    this.lastManualOrbitTime = 0;
    this.snapCameraToFocus();
  }

  public clearInputs() {
    Object.keys(this.keysPressed).forEach((k) => {
      this.keysPressed[k] = false;
    });
    this.joystickInput.set(0, 0);
    this.mouseState.isDragging = false;
  }

  public handleMobileButton(btnKey: string, pressed: boolean) {
    const key = btnKey.toLowerCase();
    this.keysPressed[key] = pressed;
    if ((key === 'e' || (key === 'f' && this.isDriving)) && pressed) {
      this.handleEInteraction();
    }
  }

  public setJoystickInput(x: number, y: number) {
    this.joystickInput.set(x, y);
  }

  public rotateCameraMobile(deltaH: number, deltaV: number) {
    this.targetCameraAngleH += deltaH;
    this.targetCameraAngleV = THREE.MathUtils.clamp(this.targetCameraAngleV + deltaV, 0.08, Math.PI / 2.2);
    this.lastManualOrbitTime = performance.now();
  }

  public setDebugCirclesVisible(visible: boolean) {
    this.showDebugCircles = visible;
    if (this.debugGroup) {
      this.debugGroup.visible = visible;
    }
  }

  public getNearbyMinimapRoads(
    x: number,
    z: number,
    radiusMeters: number
  ): { x1: number; z1: number; x2: number; z2: number }[] {
    if (this.worldMode === 'gis_pilot') {
      return this.gisWorldManager.getNearbyRoadSegments(x, z, radiusMeters);
    }
    return [];
  }

  public setGraphicsQuality(quality: QualityPresetName) {
    this.qualityPreset = quality;
    if (!this.renderer) return;
    const preset = TAIZ_WORLD_CONFIG.qualityPresets[quality];

    this.syncViewportSize(true);
    this.renderer.shadowMap.enabled = !this.isSoftwareGl && preset.shadowsEnabled;

    if (this.sunLight) {
      this.sunLight.castShadow = !this.isSoftwareGl && preset.shadowsEnabled;
      this.sunLight.shadow.mapSize.width = preset.shadowMapSize;
      this.sunLight.shadow.mapSize.height = preset.shadowMapSize;
      this.sunLight.shadow.camera.left = -preset.shadowCameraRange;
      this.sunLight.shadow.camera.right = preset.shadowCameraRange;
      this.sunLight.shadow.camera.top = preset.shadowCameraRange;
      this.sunLight.shadow.camera.bottom = -preset.shadowCameraRange;
      this.sunLight.shadow.camera.updateProjectionMatrix();
      if (this.sunLight.shadow.map) {
        this.sunLight.shadow.map.dispose();
        this.sunLight.shadow.map = null;
      }
    }

    if (this.camera) {
      this.camera.far = preset.drawDistance;
      this.camera.updateProjectionMatrix();
    }

    if (this.worldMode === 'gis_pilot' && this.gisWorldManager.elevationSampler.isReady()) {
      this.gisWorldManager.rebuildTerrainForQuality(quality, this.renderer.capabilities.getMaxAnisotropy());
    }
  }

  public setWorldMode(mode: WorldMode) {
    this.worldMode = mode;
    this.applyWorldMode(mode);
  }

  public getWorldMode(): WorldMode {
    return this.worldMode;
  }

  public ingestGeoJSONInputs(inputs: CustomGeoJSONInputs): GISWorldStatus {
    const maxAniso = this.renderer?.capabilities.getMaxAnisotropy() ?? 4;
    const status = this.gisWorldManager.ingestCustomGeoJSON(inputs, this.qualityPreset, maxAniso);
    if (this.worldMode === 'gis_pilot') {
      this.applyWorldMode('gis_pilot');
    }
    return status;
  }

  public getGISTelemetry(): GISTelemetrySnapshot {
    const focus = this.isDriving ? this.carPos : this.playerPos;
    const wgs = this.gisWorldManager.converter.toWGS84(focus.x, focus.z);
    const sample = this.gisWorldManager.sampleHeightAtLocalXZ(focus.x, focus.z);
    const speedKmh = this.isDriving ? Math.abs(this.carVelocity) * 12 : this.playerVelocity.length() * 8;

    return {
      worldMode: this.worldMode,
      qualityPreset: this.qualityPreset,
      localX: focus.x,
      localY: focus.y,
      localZ: focus.z,
      longitude: wgs.longitude,
      latitude: wgs.latitude,
      elevationM: sample.elevationM,
      inDemBounds: sample.inBounds,
      speedKmh,
      drawCalls: this.renderer?.info.render.calls ?? 0,
      triangles: this.renderer?.info.render.triangles ?? 0,
      status: this.gisWorldManager.getStatus(),
    };
  }

  private applyWorldMode(mode: WorldMode) {
    const isGIS = mode === 'gis_pilot' && this.gisWorldManager.elevationSampler.isReady();
    const targetEffectiveMode: WorldMode = isGIS ? 'gis_pilot' : 'procedural_sandbox';

    if (!isGIS) {
      this.ensureProceduralWorldBuilt();
    }

    // Save current position for the mode we are leaving
    if (this.previousAppliedMode === 'gis_pilot' && targetEffectiveMode === 'procedural_sandbox') {
      this.lastGisPos = this.playerPos.clone();
    } else if (this.previousAppliedMode === 'procedural_sandbox' && targetEffectiveMode === 'gis_pilot') {
      this.lastSandboxPos.copy(this.playerPos);
    }

    this.proceduralWorldGroup.visible = !isGIS;
    this.gisWorldManager.rootGroup.visible = isGIS;
    this.trafficVehicles.forEach((tv) => {
      tv.group.visible = !isGIS;
    });

    const sandboxVehicleCoords = [
      new THREE.Vector3(8, 0, 0),
      new THREE.Vector3(14, 0, -18),
      new THREE.Vector3(-15, 0, 150),
    ];

    if (isGIS) {
      const gisBounds = this.gisWorldManager.getPlayableLocalBounds();
      this.vehicleController.setTerrainHeightProvider(this.gisWorldManager.getTerrainHeightForPhysics);
      this.vehicleController.setWorldBounds(gisBounds);
      this.solidBounds = this.gisWorldManager.getSolidBounds();
      this.activeSpatialGrid = this.gisWorldManager.spatialGrid;
      const gisLandmarks = this.gisWorldManager.getLandmarks();
      this.landmarks = gisLandmarks.length > 0 ? gisLandmarks : [...this.proceduralLandmarks];

      const gisSpawn = this.getGisSpawnXZ();
      if (!this.hasLoadedSave && !this.isDriving) {
        const targetPos = this.lastGisPos ?? new THREE.Vector3(gisSpawn.x, 0, gisSpawn.z);
        this.playerPos.x = THREE.MathUtils.clamp(targetPos.x, gisBounds.minX + 2, gisBounds.maxX - 2);
        this.playerPos.z = THREE.MathUtils.clamp(targetPos.z, gisBounds.minZ + 2, gisBounds.maxZ - 2);
      } else {
        this.playerPos.x = THREE.MathUtils.clamp(this.playerPos.x, gisBounds.minX + 2, gisBounds.maxX - 2);
        this.playerPos.z = THREE.MathUtils.clamp(this.playerPos.z, gisBounds.minZ + 2, gisBounds.maxZ - 2);
      }

      // Park vehicles near Al-Tahrir Street (GIS spawn)
      const gisVehicleOffsets = [
        new THREE.Vector3(gisSpawn.x + 4.0, 0, gisSpawn.z - 6),
        new THREE.Vector3(gisSpawn.x - 5.0, 0, gisSpawn.z - 15),
        new THREE.Vector3(gisSpawn.x + 8.0, 0, gisSpawn.z + 18),
      ];
      this.spawnedVehicles.forEach((v, idx) => {
        if (this.isDriving && idx === this.activeVehicleIdx) {
          v.pos.x = THREE.MathUtils.clamp(gisSpawn.x + 4.0, gisBounds.minX + 2, gisBounds.maxX - 2);
          v.pos.z = THREE.MathUtils.clamp(gisSpawn.z - 6, gisBounds.minZ + 2, gisBounds.maxZ - 2);
        } else if (gisVehicleOffsets[idx]) {
          v.pos.x = THREE.MathUtils.clamp(gisVehicleOffsets[idx].x, gisBounds.minX + 2, gisBounds.maxX - 2);
          v.pos.z = THREE.MathUtils.clamp(gisVehicleOffsets[idx].z, gisBounds.minZ + 2, gisBounds.maxZ - 2);
        }
      });

      // Distribute NPCs & animals around Al-Tahrir Street in GIS mode so streets feel alive
      this.npcs.forEach((npc, idx) => {
        if (!npc.group.userData.sandboxPos) {
          npc.group.userData.sandboxPos = npc.group.position.clone();
        }
        const angle = (idx / Math.max(1, this.npcs.length)) * Math.PI * 2;
        const radius = 8 + (idx % 6) * 7;
        npc.group.position.x = THREE.MathUtils.clamp(gisSpawn.x + Math.cos(angle) * radius, gisBounds.minX + 3, gisBounds.maxX - 3);
        npc.group.position.z = THREE.MathUtils.clamp(gisSpawn.z + Math.sin(angle) * radius, gisBounds.minZ + 3, gisBounds.maxZ - 3);
      });
      this.animals.forEach((animal, idx) => {
        if (!animal.group.userData.sandboxPos) {
          animal.group.userData.sandboxPos = animal.group.position.clone();
        }
        const angle = (idx / Math.max(1, this.animals.length)) * Math.PI * 2;
        animal.group.position.x = THREE.MathUtils.clamp(gisSpawn.x + Math.cos(angle) * 18, gisBounds.minX + 3, gisBounds.maxX - 3);
        animal.group.position.z = THREE.MathUtils.clamp(gisSpawn.z + Math.sin(angle) * 18, gisBounds.minZ + 3, gisBounds.maxZ - 3);
      });
    } else {
      this.vehicleController.setTerrainHeightProvider(null);
      this.vehicleController.setWorldBounds(null);
      this.solidBounds = this.proceduralSolidBounds;
      this.proceduralSpatialGrid.rebuild(this.proceduralSolidBounds);
      this.activeSpatialGrid = this.proceduralSpatialGrid;
      this.landmarks = [...this.proceduralLandmarks];

      if (!this.isDriving) {
        this.playerPos.x = THREE.MathUtils.clamp(this.lastSandboxPos.x, -245, 245);
        this.playerPos.z = THREE.MathUtils.clamp(this.lastSandboxPos.z, -245, 245);
      } else {
        this.playerPos.x = THREE.MathUtils.clamp(this.playerPos.x, -245, 245);
        this.playerPos.z = THREE.MathUtils.clamp(this.playerPos.z, -245, 245);
      }

      this.spawnedVehicles.forEach((v, idx) => {
        if (this.isDriving && idx === this.activeVehicleIdx) {
          v.pos.x = THREE.MathUtils.clamp(v.pos.x, -245, 245);
          v.pos.z = THREE.MathUtils.clamp(v.pos.z, -245, 245);
        } else if (sandboxVehicleCoords[idx]) {
          v.pos.x = sandboxVehicleCoords[idx].x;
          v.pos.z = sandboxVehicleCoords[idx].z;
        }
      });

      this.npcs.forEach((npc) => {
        if (npc.group.userData.sandboxPos) {
          npc.group.position.copy(npc.group.userData.sandboxPos);
        }
      });
      this.animals.forEach((animal) => {
        if (animal.group.userData.sandboxPos) {
          animal.group.position.copy(animal.group.userData.sandboxPos);
        }
      });
    }

    this.previousAppliedMode = targetEffectiveMode;

    // Re-ground player, vehicles, NPCs, animals, and mission beacon onto active terrain height cleanly
    this.playerPos.y = this.vehicleController.getTerrainHeight(this.playerPos.x, this.playerPos.z);
    this.playerGroup?.position.copy(this.playerPos);

    this.spawnedVehicles.forEach((v) => {
      v.pos.y = this.vehicleController.getTerrainHeight(v.pos.x, v.pos.z);
      v.group?.position.copy(v.pos);
    });
    if (this.isDriving && this.vehicleGroup) {
      this.carPos.y = this.vehicleController.getTerrainHeight(this.carPos.x, this.carPos.z);
      this.vehicleGroup.position.copy(this.carPos);
    }

    this.npcs.forEach((npc) => {
      npc.group.position.y = this.vehicleController.getTerrainHeight(
        npc.group.position.x,
        npc.group.position.z
      );
    });

    this.animals.forEach((animal) => {
      animal.group.position.y = this.vehicleController.getTerrainHeight(
        animal.group.position.x,
        animal.group.position.z
      );
    });

    if (this.missionMarkerGroup) {
      this.missionMarkerGroup.position.y = this.vehicleController.getTerrainHeight(
        this.missionMarkerGroup.position.x,
        this.missionMarkerGroup.position.z
      );
    }

    this.snapCameraToFocus();

    if (this.onMapUpdate) this.onMapUpdate(this.landmarks);
    if (this.callbacks.onGISUpdate) this.callbacks.onGISUpdate(this.getGISTelemetry());
  }

  public setLanguage(lang: 'ar' | 'en') {
    this.language = lang;
  }

  // v2.0 Living World Systems Implementation
  private updateWeather(delta: number) {
    if (Math.random() < 0.0001) { // Random weather change
      const types: WeatherType[] = [WeatherType.Sunny, WeatherType.Cloudy, WeatherType.Rain, WeatherType.Fog, WeatherType.DustStorm];
      this.targetWeather = types[Math.floor(Math.random() * types.length)];
    }

    // Transition logic
    if (this.currentWeather !== this.targetWeather) {
      this.weatherTransition += delta * 0.1;
      if (this.weatherTransition >= 1) {
        this.currentWeather = this.targetWeather;
        this.weatherTransition = 0;
        if (this.onWeatherUpdate) this.onWeatherUpdate(this.currentWeather);
      }
    }

    // Apply effects
    this.updateAtmosphericParticles(delta);
  }

  private updateAtmosphericParticles(delta: number) {
    const isRaining = this.currentWeather === WeatherType.Rain || (this.targetWeather === WeatherType.Rain && this.weatherTransition > 0.5);
    const isDusty = this.currentWeather === WeatherType.DustStorm;

    if (isRaining) {
      if (!this.rainParticles) this.initRain();
      if (this.rainParticles) this.rainParticles.visible = true;
    } else {
      if (this.rainParticles) this.rainParticles.visible = false;
    }

    // Dynamic Fog (mutate existing FogExp2 instance rather than allocating per frame)
    let targetFog = this.worldMode === 'gis_pilot' ? 0.00085 : 0.002;
    if (this.currentWeather === WeatherType.Fog) targetFog = 0.015;
    if (this.currentWeather === WeatherType.DustStorm) targetFog = 0.012;
    
    this.fogDensity = THREE.MathUtils.lerp(this.fogDensity, targetFog, delta * 0.5);
    if (this.scene.fog instanceof THREE.FogExp2) {
      this.scene.fog.density = this.fogDensity;
      if (isDusty) {
        this.scene.fog.color.setHex(0xccaa88);
      }
    }
    
    // NPC Behavior modification based on weather
    if (isRaining) {
        this.npcs.forEach(npc => {
            if (npc.activity === NPCActivity.Walking || npc.activity === NPCActivity.Playing) {
                npc.speed = 4.5; // Run to shelter
            }
        });
    }
  }

  private initRain() {
    const geometry = new THREE.BufferGeometry();
    const count = 5000;
    const positions = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
        positions[i * 3] = (Math.random() - 0.5) * 400;
        positions[i * 3 + 1] = Math.random() * 200;
        positions[i * 3 + 2] = (Math.random() - 0.5) * 400;
    }
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    const material = new THREE.PointsMaterial({ color: 0xaaaaaa, size: 0.1, transparent: true, opacity: 0.5 });
    this.rainParticles = new THREE.Points(geometry, material);
    this.scene.add(this.rainParticles);
  }

  private updatePrayerSystem() {
    // Schedule based on timeOfDay
    const times = [
      { h: 4.5, type: 'fajr' },
      { h: 12.2, type: 'dhuhr' },
      { h: 15.5, type: 'asr' },
      { h: 18.2, type: 'maghrib' },
      { h: 19.8, type: 'isha' }
    ];

    const currentMinute = (this.timeOfDay % 1) * 60;
    const isAthanTime = times.find(t => Math.abs(t.h - this.timeOfDay) < 0.1);

    if (isAthanTime && !this.prayerActive) {
      this.prayerActive = true;
      this.currentAdhanType = isAthanTime.type as any;
      this.triggerAdhanEffect();
    } else if (!isAthanTime && this.prayerActive) {
      this.prayerActive = false;
      this.currentAdhanType = null;
    }
  }

  private triggerAdhanEffect() {
    console.log(`LUMEN: Adhan ${this.currentAdhanType} starting...`);
    // NPCs move to mosques
    this.npcs.forEach(npc => {
        if (npc.job !== 'Police') {
            npc.activity = NPCActivity.Praying;
            npc.targetLocationId = 'main_mosque';
        }
    });
  }

  private updateEconomy(delta: number) {
    this.marketState.lastUpdate += delta;
    if (this.marketState.lastUpdate > 300) { // Every 5 minutes
      this.marketState.lastUpdate = 0;
      this.landmarks.forEach(lm => {
        if (lm.type === 'shop' || lm.type === 'market') {
          // Dynamic price multiplier between 0.8 and 1.5
          this.marketState.prices[lm.id] = 0.8 + Math.random() * 0.7;
        }
      });
    }
  }

  private updatePolice(delta: number) {
    const oldLevel = this.wantedLevel;
    // Basic wanted level logic
    if (this.heat > 0) {
      this.heat -= delta * 0.2; // Heat decays slowly
      if (this.heat < 20) this.wantedLevel = WantedLevel.Clear;
      else if (this.heat < 40) this.wantedLevel = WantedLevel.Citation;
      else if (this.heat < 70) this.wantedLevel = WantedLevel.Wanted;
      else this.wantedLevel = WantedLevel.HighSpeedChase;
    }

    if (this.wantedLevel !== oldLevel && this.onWantedUpdate) {
        this.onWantedUpdate(this.wantedLevel);
    }

    // Violation checks
    if (this.isDriving && Math.abs(this.carVelocity) > 60) {
        this.heat += delta * 2.0; // Speeding adds heat
    }
  }

  // v3.0 Story & Cinematic Systems
  private startCutscene(segments: CutsceneSegment[]) {
    if (this.isCutsceneActive) return;
    
    this.isCutsceneActive = true;
    this.currentCutscene = segments;
    this.cutsceneSegmentIdx = 0;
    this.cutsceneSegmentTimer = 0;
    
    this.originalCameraPos.copy(this.camera.position);
    this.originalCameraTarget.copy(this.cameraLookTarget);
    
    if (this.onCutsceneUpdate) {
        const seg = segments[0];
        this.onCutsceneUpdate(true, seg.text, seg.textAr);
    }
  }

  private updateCutscene(delta: number) {
    if (!this.isCutsceneActive) return;
    
    const segment = this.currentCutscene[this.cutsceneSegmentIdx];
    if (!segment) {
        this.endCutscene();
        return;
    }
    
    this.cutsceneSegmentTimer += delta;
    const progress = Math.min(this.cutsceneSegmentTimer / segment.duration, 1);
    
    // Interpolate camera without allocations
    this.cutsceneStartTmp.set(segment.cameraStart.x, segment.cameraStart.y, segment.cameraStart.z);
    this.cutsceneEndTmp.set(segment.cameraEnd.x, segment.cameraEnd.y, segment.cameraEnd.z);
    this.camera.position.lerpVectors(this.cutsceneStartTmp, this.cutsceneEndTmp, progress);
    
    this.cutsceneLookTmp.set(segment.lookAtStart.x, segment.lookAtStart.y, segment.lookAtStart.z);
    this.cutsceneLookEndTmp.set(segment.lookAtEnd.x, segment.lookAtEnd.y, segment.lookAtEnd.z);
    this.cutsceneLookTmp.lerp(this.cutsceneLookEndTmp, progress);
    this.camera.lookAt(this.cutsceneLookTmp);
    this.cameraLookTarget.copy(this.cutsceneLookTmp);
    
    if (this.cutsceneSegmentTimer >= segment.duration) {
        this.cutsceneSegmentIdx++;
        this.cutsceneSegmentTimer = 0;
        
        if (this.cutsceneSegmentIdx >= this.currentCutscene.length) {
            this.endCutscene();
        } else {
            const nextSeg = this.currentCutscene[this.cutsceneSegmentIdx];
            if (this.onCutsceneUpdate) this.onCutsceneUpdate(true, nextSeg.text, nextSeg.textAr);
        }
    }
  }

  private endCutscene() {
    this.isCutsceneActive = false;
    this.camera.position.copy(this.originalCameraPos);
    this.cameraLookTarget.copy(this.originalCameraTarget);
    if (this.onCutsceneUpdate) this.onCutsceneUpdate(false);
  }

  private startQuest(questId: string) {
    const chapter = STORY_DATA.find(c => c.quests.some(q => q.id === questId));
    if (!chapter) return;
    
    const quest = chapter.quests.find(q => q.id === questId);
    if (!quest) return;
    
    this.storyProgress.activeQuestId = questId;
    quest.status = QuestStatus.InProgress;
    
    console.log(`Quest Started: ${quest.title}`);
    
    if (quest.startDialogue) {
        this.onDialogue?.({
            name: quest.startDialogue[0].speaker,
            nameAr: quest.startDialogue[0].speakerAr,
            text: quest.startDialogue[0].text,
            textAr: quest.startDialogue[0].textAr
        });
    }
    
    if (this.onStoryUpdate) this.onStoryUpdate(this.storyProgress);
    this.saveGame();
  }

  private updateQuestSystem(delta: number) {
    if (!this.storyProgress.activeQuestId) {
        // Auto-start first quest if nothing active
        const firstQuest = STORY_DATA[0].quests[0];
        if (!this.storyProgress.completedQuests.includes(firstQuest.id)) {
            this.startQuest(firstQuest.id);
        }
        return;
    }
    
    const activeQuest = this.getActiveQuest();
    if (!activeQuest) return;
    
    activeQuest.objectives.forEach(obj => {
        if (obj.isCompleted) return;
        
        if (obj.type === ObjectiveType.ReachLocation && obj.targetId) {
            const target = this.landmarks.find(l => l.id === obj.targetId);
            if (target) {
                const dist = Math.hypot(this.playerPos.x - target.position.x, this.playerPos.z - target.position.z);
                if (dist < 5) {
                    obj.isCompleted = true;
                    this.triggerObjectiveComplete(activeQuest, obj);
                }
            }
        }
    });
  }

  private getActiveQuest(): Quest | null {
    if (!this.storyProgress.activeQuestId) return null;
    for (const chapter of STORY_DATA) {
        const quest = chapter.quests.find(q => q.id === this.storyProgress.activeQuestId);
        if (quest) return quest;
    }
    return null;
  }

  private triggerObjectiveComplete(quest: Quest, obj: any) {
    console.log(`Objective Complete: ${obj.description}`);
    
    const allDone = quest.objectives.every(o => o.isCompleted);
    if (allDone) {
        this.completeQuest(quest);
    }
    
    if (this.onStoryUpdate) this.onStoryUpdate(this.storyProgress);
  }

  private completeQuest(quest: Quest) {
    quest.status = QuestStatus.Completed;
    this.storyProgress.completedQuests.push(quest.id);
    this.storyProgress.activeQuestId = null;
    
    // Rewards
    this.playerStats.money += quest.rewards.money;
    this.playerStats.reputation += quest.rewards.reputation;
    if (this.onStatsUpdate) this.onStatsUpdate(this.playerStats);
    
    console.log(`Quest Completed: ${quest.title}`);
    
    // Check for next quest
    const chapter = STORY_DATA.find(c => c.quests.some(q => q.id === quest.id));
    if (chapter) {
        const idx = chapter.quests.findIndex(q => q.id === quest.id);
        if (idx < chapter.quests.length - 1) {
            this.startQuest(chapter.quests[idx + 1].id);
        } else {
            // Next chapter?
            console.log("Chapter Complete!");
        }
    }
    
    this.saveGame();
  }

  private updateNPCs(delta: number) {
    this.npcs.forEach(npc => {
        // Handle schedule transitions
        if (!npc.schedule) return;
        
        const currentHour = this.timeOfDay;
        const entry = npc.schedule.find(s => currentHour >= s.startTime && currentHour < s.endTime);
        
        if (entry && npc.activity !== entry.activity) {
            npc.activity = entry.activity;
            npc.targetLocationId = entry.locationId;
        }

        // Logic for walking towards target (zero-GC)
        if (npc.targetLocationId) {
            const targetLm = this.landmarks.find(l => l.id === npc.targetLocationId);
            if (targetLm) {
                this.npcTargetTmp.set(targetLm.position.x, npc.group.position.y, targetLm.position.z);
                const dist = npc.group.position.distanceTo(this.npcTargetTmp);
                
                if (dist > 1.5) {
                    this.npcDirTmp.subVectors(this.npcTargetTmp, npc.group.position).normalize();
                    npc.group.position.addScaledVector(this.npcDirTmp, npc.speed * delta);
                    npc.group.position.y = this.vehicleController.getTerrainHeight(npc.group.position.x, npc.group.position.z);
                    npc.group.lookAt(this.npcTargetTmp.x, npc.group.position.y, this.npcTargetTmp.z);

                    // Animation swing
                    const swing = Math.sin(this.timer.getElapsedTime() * 7) * 0.15;
                    for (let cIdx = 0; cIdx < npc.group.children.length; cIdx++) {
                      const c = npc.group.children[cIdx];
                      if (c.name === "leftArm" || c.name === "rightArm") {
                        c.rotation.x = c.name === "leftArm" ? -swing : swing;
                      }
                      if (c.name === "leftLeg" || c.name === "rightLeg") {
                        c.rotation.x = c.name === "leftLeg" ? swing : -swing;
                      }
                    }
                } else {
                    npc.targetLocationId = null;
                }
            }
        }
    });
  }
  private updateStats(delta: number) {
    // Hunger/Thirst decay: -1 every 2 minutes (approx)
    const decayRate = delta * (100 / (120)); // 2 mins to zero
    this.playerStats.hunger = Math.max(0, this.playerStats.hunger - decayRate * 0.1);
    this.playerStats.thirst = Math.max(0, this.playerStats.thirst - decayRate * 0.2);
    
    // Energy: slowly decreases when moving, recovers when sitting/resting
    if (this.playerVelocity.length() > 0.1) {
      this.playerStats.energy = Math.max(0, this.playerStats.energy - delta * 0.5);
    } else {
      this.playerStats.energy = Math.min(100, this.playerStats.energy + delta * 2.0);
    }

    // Taxi income logic
    if (this.isDriving && Math.abs(this.carVelocity) > 2) {
        this.taxiDistanceAcc += delta * Math.abs(this.carVelocity);
        if (this.taxiDistanceAcc > 500) { // Every 500 units of distance
            const fare = 500 + Math.floor(Math.random() * 200);
            this.playerStats.money += fare;
            this.taxiDistanceAcc = 0;
            if (this.onStatsUpdate) this.onStatsUpdate(this.playerStats);
        }
    }

    if (this.frameCount % 60 === 0 && this.onStatsUpdate) {
      const sig = `${Math.round(this.playerStats.hunger)}|${Math.round(this.playerStats.thirst)}|${Math.round(this.playerStats.energy)}|${this.playerStats.reputation}|${this.playerStats.money}`;
      if (sig !== this.lastStatsSignature) {
        this.lastStatsSignature = sig;
        this.onStatsUpdate({ ...this.playerStats });
      }
    }
  }

  private checkInteractions() {
    if (this.frameCount % 5 !== 0) return;

    // Spatial check for nearby interactable objects
    const interactRadius = 3.5;
    const focusPos = this.isDriving ? this.carPos : this.playerPos;
    let nearest: InteractionPrompt | null = null;
    let minDist = Infinity;

    // 0. If in interior, show EXIT interaction
    if (this.currentInteriorId) {
        let interactions: InteractionPrompt[] = [
            {
                id: "exit_interior",
                label: "Exit House",
                labelAr: "الخروج من المنزل",
                action: () => this.exitInterior()
            }
        ];

        if (this.currentInteriorId === 'int_player_home') {
            interactions.push({
                id: "sleep",
                label: "Sleep (Save Progress)",
                labelAr: "النوم (حفظ التقدم)",
                action: () => {
                    this.playerStats.energy = 100;
                    this.saveGame();
                    if (this.onStatsUpdate) this.onStatsUpdate(this.playerStats);
                    if (this.onDialogue) {
                        this.onDialogue({
                            name: "Home",
                            nameAr: "المنزل",
                            text: "You feel refreshed! Game saved.",
                            textAr: "استعدت نشاطك! تم حفظ اللعبة."
                        });
                    }
                }
            });
        }
        nearest = interactions[0];
    } else if (this.isDriving) {
        // 0. If driving, only option is EXIT
        nearest = {
            id: "exit_veh",
            label: "Exit Vehicle",
            labelAr: "النزول من السيارة",
            action: () => this.exitVehicle()
        };
    } else {
        // 1. Check NPCs
        this.npcs.forEach(npc => {
            const dist = npc.group.position.distanceTo(focusPos);
            if (dist < interactRadius && dist < minDist) {
                minDist = dist;
                nearest = {
                    id: npc.id,
                    label: `Talk to ${npc.name}`,
                    labelAr: `تحدث مع ${npc.nameAr}`,
                    action: () => this.startDialogue(npc)
                };
            }
        });

        // 2. Check Vehicles (if not driving)
        this.spawnedVehicles.forEach((v, idx) => {
            const dist = v.group.position.distanceTo(focusPos);
            if (dist < 4.5 && dist < minDist) {
                minDist = dist;
                
                if (v.ownerId && v.ownerId !== 'player') {
                    nearest = {
                        id: `buy_veh_${idx}`,
                        label: `Buy ${v.model.toUpperCase()} (﷼${v.price})`,
                        labelAr: `شراء ${v.model} (﷼${v.price})`,
                        action: () => this.tryBuyVehicle(idx)
                    };
                } else {
                    nearest = {
                        id: `veh_${idx}`,
                        label: "Drive Vehicle",
                        labelAr: "قيادة السيارة",
                        action: () => this.tryEnterVehicle(idx)
                    };
                }
            }
        });

        // 3. Check specific landmarks (Shops, Benches, etc.) using 2D XZ proximity on sloped terrain
        this.landmarks.forEach(lm => {
            const dist = Math.hypot(lm.position.x - focusPos.x, lm.position.z - focusPos.z);
            if (dist < 4.5 && dist < minDist) {
                minDist = dist;
                let label = "Interact";
                let labelAr = "تفاعل";
                let action = () => {};

                if (lm.type === 'shop') {
                    label = `Enter ${lm.name}`;
                    labelAr = `دخول ${lm.nameAr}`;
                    action = () => this.openShop(lm.id);
                } else if (lm.type === 'fuel') {
                    label = "Refuel";
                    labelAr = "تعبئة وقود";
                    action = () => this.refuel();
                } else if (lm.type === 'mosque') {
                    label = "Pray";
                    labelAr = "الصلاة";
                    action = () => {
                        this.playerStats.energy = 100;
                        this.playerStats.reputation += 5;
                        this.saveGame();
                        if (this.onStatsUpdate) this.onStatsUpdate(this.playerStats);
                    };
                } else if (lm.type === 'house' && lm.interiorId) {
                    label = `Enter House`;
                    labelAr = `دخول المنزل`;
                    action = () => this.enterInterior(lm);
                } else if (lm.type === 'hospital') {
                    label = "Heal";
                    labelAr = "تداوي";
                    action = () => {
                        this.playerStats.energy = 100;
                        if (this.onStatsUpdate) this.onStatsUpdate(this.playerStats);
                    };
                }

                nearest = { id: lm.id, label, labelAr, action };
            }
        });
    }

    if (nearest?.id !== this.currentInteraction?.id) {
      this.currentInteraction = nearest;
      if (this.onInteractionUpdate) this.onInteractionUpdate(nearest);
      
      // Update simple dialogue prompt too
      if (this.callbacks.onDialoguePrompt) {
          if (nearest) {
              const promptLabel = this.language === 'ar' ? nearest.labelAr : nearest.label;
              this.callbacks.onDialoguePrompt(this.language === 'ar' ? `اضغط E لـ ${promptLabel}` : `Press E to ${promptLabel}`);
          } else {
              this.callbacks.onDialoguePrompt(null);
          }
      }
    }
  }

  private startDialogue(npc: any) {
    if (this.onDialogue) {
        const lineIdx = Math.floor(Math.random() * npc.dialogue.length);
        
        // Randomly offer a job if no active job exists
        if (!this.activeJob && Math.random() > 0.7 && npc.job !== 'Child') {
            const jobReward = 2000 + Math.floor(Math.random() * 3000);
            const target = this.landmarks[Math.floor(Math.random() * this.landmarks.length)];
            
            this.onDialogue({
                name: npc.name,
                nameAr: npc.nameAr,
                text: `I have a delivery for you! Take this package to ${target.name} for ${jobReward} YER.`,
                textAr: `لدي مهمة توصيل لك! خذ هذا الطرد إلى ${target.nameAr} مقابل ${jobReward} ريال يمني.`
            });

            this.activeJob = {
                id: `job_${Date.now()}`,
                title: `Delivery to ${target.name}`,
                reward: jobReward,
                targetPos: target.position
            };
            return;
        }

        this.onDialogue({
            name: npc.name,
            nameAr: npc.nameAr,
            text: npc.dialogue[lineIdx],
            textAr: npc.dialogueAr[lineIdx]
        });
    }
  }

  private checkJobCompletion() {
    if (!this.activeJob) return;

    const dist = Math.hypot(
      this.playerPos.x - this.activeJob.targetPos.x,
      this.playerPos.z - this.activeJob.targetPos.z
    );
    if (dist < 5.0) {
        const reward = this.activeJob.reward;
        this.playerStats.money += reward;
        this.playerStats.reputation += 10;
        
        if (this.onDialogue) {
            this.onDialogue({
                name: "System",
                nameAr: "النظام",
                text: `Job Completed! You earned ${reward} YER and +10 Reputation.`,
                textAr: `تمت المهمة! حصلت على ${reward} ريال و+10 سمعة.`
            });
        }
        
        this.activeJob = null;
        this.saveGame();
        if (this.onStatsUpdate) this.onStatsUpdate(this.playerStats);
    }
  }

  private openShop(shopId: string) {
    // Determine shop inventory based on ID
    const shop = this.landmarks.find(l => l.id === shopId);
    if (!shop) return;

    // Define items per shop type
    const inventoryMap: Record<string, InventoryItem[]> = {
        'market_square': [
            { id: 'fruit_basket', name: 'Fruit Basket', nameAr: 'سلة فواكه', value: 1200, type: 'food' },
            { id: 'yemeni_honey', name: 'Yemeni Honey', nameAr: 'عسل يمني', value: 3500, type: 'food' }
        ],
        'honey_shop': [
            { id: 'sidr_honey', name: 'Sidr Honey', nameAr: 'عسل سدر أصلي', value: 5000, type: 'food' },
            { id: 'wax_honey', name: 'Honeycomb', nameAr: 'شمع عسل', value: 2500, type: 'food' }
        ],
        'fruit_stall': [
            { id: 'bananas', name: 'Bananas', nameAr: 'موز صبر', value: 500, type: 'food' },
            { id: 'grapes', name: 'Yemeni Grapes', nameAr: 'عنب يمني', value: 800, type: 'food' }
        ],
        'clothing_shop': [
            { id: 'white_thobe', name: 'White Thobe', nameAr: 'ثوب أبيض', value: 7000, type: 'clothing' },
            { id: 'red_shemagh', name: 'Red Shemagh', nameAr: 'شماغ أحمر', value: 3000, type: 'clothing' }
        ]
    };

    const items = inventoryMap[shopId] || [
        { id: 'tea', name: 'Adeni Tea', nameAr: 'شاهي عدني', value: 200, type: 'food' },
        { id: 'bread', name: 'Roti Bread', nameAr: 'روتي', value: 100, type: 'food' }
    ];

    // For simplicity in this engine, we'll auto-buy the first item if enough money
    const item = items[0];
    if (this.playerStats.money >= item.value) {
        this.playerStats.money -= item.value;
        this.inventory.push(item);
        this.playerStats.reputation += 1;
        
        this.saveGame();
        if (this.onStatsUpdate) this.onStatsUpdate(this.playerStats);
        if (this.onInventoryUpdate) this.onInventoryUpdate(this.inventory);
        
        // Temporary feedback via dialogue
        if (this.onDialogue) {
            this.onDialogue({
                name: shop.name,
                nameAr: shop.nameAr,
                text: `Thank you for buying ${item.name}! It costs ${item.value} YER.`,
                textAr: `شكراً لشرائك ${item.nameAr}! السعر هو ${item.value} ريال يمني.`
            });
        }
    } else {
        if (this.onDialogue) {
            this.onDialogue({
                name: shop.name,
                nameAr: shop.nameAr,
                text: `I'm sorry, you don't have enough money for ${item.name}.`,
                textAr: `عذراً، ليس لديك رصيد كافٍ لشراء ${item.nameAr}.`
            });
        }
    }
  }

  private enterInterior(landmark: Landmark) {
    if (!landmark.interiorId) return;
    
    this.lastExteriorPos.copy(this.playerPos);
    this.currentInteriorId = landmark.interiorId;
    
    // Teleport to interior zone (e.g., very high up or far away)
    this.playerPos.set(0, 50, 0); // Interior offset
    this.playerGroup.position.copy(this.playerPos);
    
    // Notify UI or handle visual fade
    console.log(`Entering interior: ${landmark.interiorId}`);
    
    if (this.onDialogue) {
        this.onDialogue({
            name: landmark.name,
            nameAr: landmark.nameAr,
            text: `Welcome inside ${landmark.name}.`,
            textAr: `مرحباً بك داخل ${landmark.nameAr}.`
        });
    }
  }

  private exitInterior() {
    if (!this.currentInteriorId) return;
    
    this.playerPos.copy(this.lastExteriorPos);
    this.playerGroup.position.copy(this.playerPos);
    this.currentInteriorId = null;
    
    console.log("Exited interior.");
  }

  private refuel() {
    const cost = 1500;
    if (this.playerStats.money >= cost) {
        this.playerStats.money -= cost;
        this.playerStats.reputation += 1;
        
        this.saveGame();
        if (this.onStatsUpdate) this.onStatsUpdate(this.playerStats);
        
        if (this.onDialogue) {
            this.onDialogue({
                name: "Station",
                nameAr: "المحطة",
                text: "Refueling complete! That will be 1500 YER.",
                textAr: "تمت تعبئة الوقود! التكلفة هي 1500 ريال يمني."
            });
        }
    } else {
        if (this.onDialogue) {
            this.onDialogue({
                name: "Station",
                nameAr: "المحطة",
                text: "You don't have enough money for fuel.",
                textAr: "ليس لديك رصيد كافٍ لتعبئة الوقود."
            });
        }
    }
  }

  public addMoney(amount: number) {
    this.playerStats.money += amount;
    this.saveGame();
    if (this.onStatsUpdate) this.onStatsUpdate(this.playerStats);
  }

  public addReputation(amount: number) {
    this.playerStats.reputation += amount;
    this.saveGame();
    if (this.onStatsUpdate) this.onStatsUpdate(this.playerStats);
  }

  public registerCallbacks(cb: {
    onInteraction?: (p: InteractionPrompt | null) => void;
    onStats?: (s: PlayerStats) => void;
    onMap?: (l: Landmark[]) => void;
    onInventory?: (i: InventoryItem[]) => void;
    onDialogue?: (d: { name: string, nameAr: string, text: string, textAr: string } | null) => void;
    onWeather?: (w: WeatherType) => void;
    onWanted?: (l: WantedLevel) => void;
    onStory?: (p: StoryProgress) => void;
    onCutscene?: (active: boolean, text?: string, textAr?: string) => void;
  }) {
    if (cb.onInteraction) this.onInteractionUpdate = cb.onInteraction;
    if (cb.onStats) this.onStatsUpdate = cb.onStats;
    if (cb.onMap) this.onMapUpdate = cb.onMap;
    if (cb.onInventory) this.onInventoryUpdate = cb.onInventory;
    if (cb.onDialogue) this.onDialogue = cb.onDialogue;
    if (cb.onWeather) this.onWeatherUpdate = cb.onWeather;
    if (cb.onWanted) this.onWantedUpdate = cb.onWanted;
    if (cb.onStory) this.onStoryUpdate = cb.onStory;
    if (cb.onCutscene) this.onCutsceneUpdate = cb.onCutscene;
    
    // Initial sync
    if (this.onStatsUpdate) this.onStatsUpdate(this.playerStats);
    if (this.onMapUpdate) this.onMapUpdate(this.landmarks);
    if (this.onInventoryUpdate) this.onInventoryUpdate(this.inventory);
    if (this.onWeatherUpdate) this.onWeatherUpdate(this.currentWeather);
    if (this.onWantedUpdate) this.onWantedUpdate(this.wantedLevel);
    if (this.onStoryUpdate) this.onStoryUpdate(this.storyProgress);

    // Skip hijacking camera with procedural intro cutscene in direct GIS simulator mode
    if (
      this.worldMode === 'procedural_sandbox' &&
      this.storyProgress.currentChapter === 1 &&
      this.storyProgress.completedQuests.length === 0 &&
      !this.isCutsceneActive
    ) {
      this.startCutscene(STORY_DATA[0].introCutscene || []);
    }
  }

  public setOutfit(thobe: number, turban: number) {
    this.thobeColor = thobe;
    this.turbanColor = turban;
    
    // Update existing character materials in-place without tearing down WebGL engine
    if (this.playerGroup) {
      const thobeMats = this.playerGroup.userData.thobeMaterials as THREE.MeshStandardMaterial[] | undefined;
      const turbanMat = this.playerGroup.userData.turbanMaterial as THREE.MeshStandardMaterial | undefined;
      if (thobeMats && thobeMats.length > 0) {
        thobeMats.forEach((m) => m.color.setHex(thobe));
        if (turbanMat) turbanMat.color.setHex(turban);
      } else {
        this.scene.remove(this.playerGroup);
        this.initPlayer();
      }
    }
  }

  private updateBirds(delta: number) {
    if (!(this as any).birds) return;
    const time = this.timer.getElapsedTime();
    (this as any).birds.forEach((bird: any) => {
      bird.angle += bird.speed * delta;
      bird.group.position.set(
        Math.cos(bird.angle) * bird.radius,
        bird.height + Math.sin(time * 2) * 2,
        Math.sin(bird.angle) * bird.radius
      );
      bird.group.rotation.y = -bird.angle + Math.PI / 2;
      
      // Flap wings
      const flap = Math.sin(time * 15) * 0.6;
      const wingL = bird.group.getObjectByName("wingL");
      const wingR = bird.group.getObjectByName("wingR");
      if (wingL) wingL.rotation.z = flap;
      if (wingR) wingR.rotation.z = -flap;
    });
  }

  public shutdown() {
    this.isDisposed = true;
    if (this.animationFrameId) {
      cancelAnimationFrame(this.animationFrameId);
      this.animationFrameId = undefined;
    }
    if (this.softwareGlTimerId !== undefined) {
      window.clearTimeout(this.softwareGlTimerId);
      this.softwareGlTimerId = undefined;
    }
    if (this.resizeRafId) {
      cancelAnimationFrame(this.resizeRafId);
      this.resizeRafId = undefined;
    }
    this.resizeObserver?.disconnect();
    this.resizeObserver = undefined;
    window.removeEventListener('resize', this.onResize);
    window.removeEventListener('orientationchange', this.onOrientationChange);
    window.visualViewport?.removeEventListener('resize', this.onResize);
    if (this.handleKeyDown) window.removeEventListener('keydown', this.handleKeyDown);
    if (this.handleKeyUp) window.removeEventListener('keyup', this.handleKeyUp);
    window.removeEventListener('mousemove', this.handleMouseMove);
    window.removeEventListener('mouseup', this.handleMouseUp);
    
    this.canvas.removeEventListener('mousedown', this.handleMouseDown);
    this.canvas.removeEventListener('wheel', this.handleWheel);
    this.canvas.removeEventListener('touchstart', this.handleTouchStart);
    this.canvas.removeEventListener('touchmove', this.handleTouchMove);
    this.canvas.removeEventListener('touchend', this.handleTouchEnd);
    if (this.handleContextLost) {
      this.canvas.removeEventListener('webglcontextlost', this.handleContextLost);
    }
    if (this.handleContextRestored) {
      this.canvas.removeEventListener('webglcontextrestored', this.handleContextRestored);
    }

    this.gisWorldManager.dispose();
    this.envRenderTarget?.dispose();
    this.debugUnitRingGeom?.dispose();
    this.debugNpcRingMat?.dispose();
    this.debugVehRingMat?.dispose();

    if (this.renderer) {
      this.renderer.dispose();
      this.renderer.forceContextLoss();
    }
    
    if (this.audioCtx) {
      this.audioCtx.close();
    }

    // Deep disposal of scene resources to prevent memory leaks
    this.scene.traverse((object) => {
      if (object instanceof THREE.Mesh) {
        if (object.geometry) {
          object.geometry.dispose();
        }

        if (object.material) {
          if (Array.isArray(object.material)) {
            object.material.forEach((material) => this.disposeMaterial(material));
          } else {
            this.disposeMaterial(object.material);
          }
        }
      }
    });

    this.scene.clear();
  }

  private disposeMaterial(material: THREE.Material) {
    material.dispose();
    
    // Dispose textures within the material
    for (const key of Object.keys(material)) {
      const value = (material as any)[key];
      if (value instanceof THREE.Texture) {
        value.dispose();
      }
    }
  }

  private exitVehicle() {
    if (!this.isDriving || this.activeVehicleIdx === -1) return;
    
    this.isDriving = false;
    this.isExitingVehicle = true;
    this.vehicleAnimTimer = 0.4;
    this.animStartPos.copy(this.carPos);
    
    // Calculate exit position: left of cabin relative to car angle (zero-GC)
    this.exitForwardTmp.set(Math.sin(this.carAngle), 0, Math.cos(this.carAngle)).normalize();
    this.exitRightTmp.set(this.exitForwardTmp.z, 0, -this.exitForwardTmp.x).normalize();
    this.animEndPos.copy(this.carPos).addScaledVector(this.exitRightTmp, -1.8);
    this.animEndPos.y = this.vehicleController.getTerrainHeight(this.animEndPos.x, this.animEndPos.z);
    
    const veh = this.spawnedVehicles[this.activeVehicleIdx];
    if (veh) {
        veh.pos.copy(this.carPos);
        veh.angle = this.carAngle;
        veh.velocity = 0;
    }
    
    this.playerGroup.position.copy(this.carPos);
    this.playerGroup.visible = true;
    this.activeVehicleIdx = -1;
    this.cameraMode = 'follow';
    this.stopEngineSound();
    if (this.callbacks.onDialoguePrompt) this.callbacks.onDialoguePrompt(null);
  }

  private updateNPCSchedules() {
    const hour = this.timeOfDay;
    const isPraying = (hour > 4.5 && hour < 5) || (hour > 12 && hour < 12.5) || (hour > 15.5 && hour < 16) || (hour > 18.5 && hour < 19) || (hour > 19.5 && hour < 20);

    this.npcs.forEach(npc => {
      if (isPraying) {
        npc.activity = NPCActivity.Praying;
        if (npc.group.userData.originalVelocity === undefined) {
          npc.group.userData.originalVelocity = npc.speed;
        }
        npc.speed = 0;
        npc.group.rotation.y = Math.PI * 0.75;
      } else {
        if (npc.group.userData.originalVelocity !== undefined) {
          npc.speed = npc.group.userData.originalVelocity;
          delete npc.group.userData.originalVelocity;
        }
      }
    });
  }

  private updateDebugVisuals() {
    if (!this.debugGroup) return;
    this.debugGroup.visible = this.showDebugCircles;
    if (!this.showDebugCircles) return;

    // Pooled zero-allocation proximity circles updated smoothly every 6 frames
    if (this.frameCount % 6 !== 0) return;

    if (!this.debugUnitRingGeom) {
      const segmentCount = 28;
      const vertices: number[] = [];
      for (let i = 0; i <= segmentCount; i++) {
        const theta = (i / segmentCount) * Math.PI * 2;
        vertices.push(Math.cos(theta), 0, Math.sin(theta));
      }
      this.debugUnitRingGeom = new THREE.BufferGeometry();
      this.debugUnitRingGeom.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
      this.debugNpcRingMat = new THREE.LineBasicMaterial({ color: 0x00ff88, transparent: true, opacity: 0.4 });
      this.debugVehRingMat = new THREE.LineBasicMaterial({ color: 0xffaa00, transparent: true, opacity: 0.45 });
    }

    while (this.debugNpcCircles.length < this.npcs.length) {
      const loop = new THREE.LineLoop(this.debugUnitRingGeom, this.debugNpcRingMat!);
      loop.scale.setScalar(3.5);
      this.debugGroup.add(loop);
      this.debugNpcCircles.push(loop);
    }
    for (let i = 0; i < this.debugNpcCircles.length; i++) {
      const circle = this.debugNpcCircles[i];
      if (i < this.npcs.length) {
        const pos = this.npcs[i].group.position;
        circle.visible = true;
        circle.position.set(pos.x, this.vehicleController.getTerrainHeight(pos.x, pos.z) + 0.18, pos.z);
      } else {
        circle.visible = false;
      }
    }

    while (this.debugVehCircles.length < this.spawnedVehicles.length) {
      const loop = new THREE.LineLoop(this.debugUnitRingGeom, this.debugVehRingMat!);
      loop.scale.setScalar(4.5);
      this.debugGroup.add(loop);
      this.debugVehCircles.push(loop);
    }
    for (let i = 0; i < this.debugVehCircles.length; i++) {
      const circle = this.debugVehCircles[i];
      if (i < this.spawnedVehicles.length) {
        const pos = this.spawnedVehicles[i].group.position;
        circle.visible = true;
        circle.position.set(pos.x, this.vehicleController.getTerrainHeight(pos.x, pos.z) + 0.18, pos.z);
      } else {
        circle.visible = false;
      }
    }
  }
}
