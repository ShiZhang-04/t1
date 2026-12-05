/**
 * Droughtline — Timberborn-ground-truth water solver.
 * WATER_SPEC.md v2 (final). Ground truth: Timberborn.WaterSystem.dll IL.
 *
 * ── PORT RULES (§19) ───────────────────────────────────────────────
 *  R1  f32 everywhere except diffusion-limit f64 compares.
 *  R2  unordered compares: NaN => branch taken. uge/ule/une.
 *  R3  ceil() = Math.ceil then |0.
 *  R4  iteration orders semantic.
 *  R5  DirectedFlow entries NOT unique — SUM.
 *  R6  contamination clamps asymmetric — copy as-is.
 *  R7  quirks verbatim.
 *  R8  Floor/Ceiling bytes 0..255 asserted.
 * ────────────────────────────────────────────────────────────────────
 */

const F32 = Math.fround;
const fadd = (a: number, b: number) => F32(a + b);
const fsub = (a: number, b: number) => F32(a - b);
const fmul = (a: number, b: number) => F32(a * b);
const fdiv = (a: number, b: number) => F32(a / b);
const fneg = (a: number) => F32(-a);
const fmax = (a: number, b: number) => F32(Math.max(a, b));
const fmin = (a: number, b: number) => F32(Math.min(a, b));
function fclamp01(v: number): number { return v > 0 ? (v < 1 ? v : 1) : 0; }
function fclamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : (v > hi ? hi : v);
}
const uge = (a: number, b: number) => !(a < b);
const ule = (a: number, b: number) => !(a > b);
const une = (a: number, b: number) => a !== b;

// ── [§3] Constants ─────────────────────────────────────────────────
// [v2 erratum 1] effective = 2.25 × dt(0.3), pre-multiplied at load
const K_WATERFLOWFACTOR_EFFECTIVE = 0.675;
const K_WATERSPILLTHRESHOLD = 0.1;
const K_OVERFLOWPRESSUREFACTOR = 8.0;
const K_OUTFLOWBALANCINGSCALER = 0.8;
const K_SOFTDAMOFFSET = 0.1;
const K_HARDDAMOFFSET = 0.1;
const K_HARDDAMSMOOTHINGFACTOR = 2.25;
const K_MINHARDDAMSMOOTHING = 0.5;
const K_MAXHARDDAMSMOOTHING = 2.0;
const K_MAXHARDDAMDECREASE = 0.02;
const K_NORMALEVAPORATIONSPEED = 0.0001;
const K_FASTEVAPORATIONSPEED = 0.001;
const K_FASTEVAPORATIONDEPTHTHRESHOLD = 0.02;
const K_DIFFUSIONRATE = 0.45;
const K_DIFFUSIONOUTFLOWLIMIT = 0.125;
const K_DIFFUSIONDEPTHLIMIT = 0.1;
const K_MAXWATERCONTAMINATION = 1.0;
const K_FLOWRETENTION = 0.999;
const K_HARDDAMRETENTION = 0.995;
const K_SUBSTEPCOUNT = 2;
const K_MAX_ADAPTIVE_SUBSTEPS = 12;
const K_DEAD_TARGET = -1;
const F32_MAX = 3.4028234663852886e38;
/** Open-ended rational speed encoding half-point: enc = v / (v + WATER_SPEED_HALF) ∈ [0, 1). */
export const WATER_SPEED_HALF = 4.0;
/** Max quantized visual/gameplay wave amplitude (63 levels of 0.02m). */
export const MAX_WAVE_AMP = 1.26;
export type HydraulicsMode = 'classic' | 'manning';

// [v2 erratum 2] Evap modifier table from clusterSaturation (u8 0–9)
// s=0 → 1.0 (special case, NOT formula 7.68)
const EVAP_MOD_TABLE = [1.0, 6.45, 5.34, 4.34, 3.47, 2.71, 2.08, 1.56, 1.16, 0.88];

const OFF_BOTTOM = 0, OFF_LEFT = 1, OFF_TOP = 2, OFF_RIGHT = 3;

function assertByte(v: number, what: string): number {
  const i = v | 0;
  if (i !== v || i < 0 || i > 255) throw new Error(`R8: ${what}=${v} not a byte`);
  return i;
}

export interface WaterSourceDef {
  coords: Array<{ x: number; y: number; z: number }>;
  currentStrength: number;
  contamination: number;
}
export interface WaterChangeDef {
  x: number; y: number; z: number;
  depthChange: number; contaminationChange: number;
}
export interface WaterModification {
  kind: 'obstacle' | 'inflowLimit' | 'heightLimit' | 'directionLimit' | 'undershotLimit' | 'waveKiller' | 'oneWayValve';
  added: boolean; x: number; y: number; z: number;
  obstacleType?: 0 | 1 | 2; value?: number;
  mode?: 'sunken' | 'floating'; permeability?: number;
}

export class WaterSimCore {
  readonly mapX: number;
  readonly mapY: number;
  readonly mapHeight: number;
  readonly maxColumnHeight: number;
  readonly stride: number;
  readonly verticalStride: number;
  readonly cellCount: number;
  readonly maxLevels: number;
  readonly slots: number;

  // Columns (SoA per slot) [§1]
  readonly colFloor: Uint8Array;
  readonly colCeiling: Uint8Array;
  readonly colWaterDepth: Float32Array;
  readonly colOldWaterDepth: Float32Array;
  readonly colContamination: Float32Array;
  readonly colOverflow: Float32Array;
  readonly colCount: Uint8Array;

  readonly baseLevelFlows: Float32Array;
  readonly baseLevelDiffusions: Uint8Array;

  private dfFlow!: Float32Array;
  private dfTarget!: Int32Array;
  private dfOrigin!: Int32Array;
  private dfStart!: Int32Array;
  private dfLen!: Int32Array;
  private dfCursor = 0;

  private tdTarget!: Int32Array;
  private tdOrigin!: Int32Array;
  private tdStart!: Int32Array;
  private tdLen!: Int32Array;
  private tdCursor = 0;
  readonly targetedDiffusionCount: Uint8Array;

  private outSideFlow: Float32Array;
  private outSideTarget: Int32Array;
  private olFlow!: Float32Array;
  private olTarget!: Int32Array;
  private olStart: Int32Array;
  private olLen: Int32Array;
  private olCursor = 0;

  readonly heightLimits: Float32Array;
  readonly inflowLimits: Float32Array;
  readonly undershotLimits: Float32Array;
  readonly waveKillerDamping: Float32Array;
  readonly waveKillerMode: Uint8Array;
  readonly waveKillerPermeability: Float32Array;
  readonly oneWayDirs: Int8Array;
  readonly limitedDirections: Int32Array;
  readonly clusterSaturation: Uint8Array;
  readonly contaminationsBuffer: Float32Array;

  waterSources: WaterSourceDef[] = [];
  waterChanges: WaterChangeDef[] = [];
  removedWater = new Map<number, { clean: number; contaminated: number }>();
  private modQueue: WaterModification[] = [];

  tickIntervalSeconds = NaN;
  hasContamination = false;
  evapScale = 1.0;
  rainRunoffRate = 0;
  hydraulicsMode: HydraulicsMode = 'classic';
  lastTickEvapLoss = 0;
  lastTickRainGain = 0;
  private tickEvapLossAccum = 0;
  sourceRampStep = 0;
  sourceRampTotal = 0;
  onSubstep: ((substep: number, core: WaterSimCore) => void) | null = null;

  // 2-tier local CFL substepping: calm cells run 2 macro-substeps (dt=0.3s),
  // while only hot high-CFL cells + 2-ring halo micro-subcycle up to 12 effective substeps.
  private hotMicroSteps = 2;
  private hotMicroDecay = 0;
  private maxCflRatio = 0;
  private subDt = 0.3;
  private subFlowFactor = F32(K_WATERFLOWFACTOR_EFFECTIVE);
  private subFlowRetention = F32(K_FLOWRETENTION);
  private subHardDamRetention = F32(K_HARDDAMRETENTION);
  private subHardDamDecrease = F32(K_MAXHARDDAMDECREASE);
  private subBalancingScaler = F32(K_OUTFLOWBALANCINGSCALER);

  // Sparse active-cell lists to avoid 65k-cell scans & multi-MB fill(0) on every substep
  private readonly isInterior: Uint8Array;
  private activeCells: Int32Array;
  private activeStamp: Uint32Array;
  private activeCount = 0;
  private stampGen = 1;

  private readonly hotFlag: Uint8Array;
  private readonly nextHotCore: Uint8Array;
  private readonly hotCells: Int32Array;
  private readonly hotTriggerList: Int32Array;
  private readonly hotHaloStamp: Uint32Array;
  private readonly hotBorderStamp: Uint32Array;
  private readonly hotBorderCells: Int32Array;
  private readonly hotBorderRate: Float32Array;
  private hotCount = 0;
  private hotBorderCount = 0;
  private hotTriggerCount = 0;
  private hotStampGen = 1;
  private hotBorderStampGen = 1;

  private hasHeightLimits = false;
  private hasInflowLimits = false;
  private hasDirLimits = false;
  private hasUndershotLimits = false;
  private hasWaveKillers = false;
  private hasOneWayValves = false;
  private readonly cellHasHeightLimit: Uint8Array;
  private readonly cellHasInflowLimit: Uint8Array;
  private readonly cellHasUndershot: Uint8Array;
  private readonly cellHasWaveKiller: Uint8Array;
  private readonly cellHasOneWay: Uint8Array;
  readonly waveKillerLinked: Uint8Array;
  private wkActiveCells: Int32Array;
  private wkActiveCount = 0;
  private wkEdgeMeanFlow: Float32Array | null = null;
  private _tmpWkLinked = 0;
  private _tmpWkSunkenCov = 0;
  private _tmpWkSunkenPerm = 0.22;
  private _tmpWkSunkenDamp = 0;
  private _tmpWkFloatDamp = 0;
  private _tmpGateZ = 0;
  private readonly dirOffsets: Int32Array;

  // 16x16 solver sleep & dry-tile culling + 32x32 dirty render-tile tracking
  readonly sTilesX: number;
  readonly sTilesY: number;
  readonly sTileCount: number;
  readonly rTilesX: number;
  readonly rTilesY: number;
  readonly rTileCount: number;
  private readonly sTileHasWater: Uint8Array;
  private readonly sTileSleep: Uint8Array;
  private readonly sTileCalmTicks: Uint8Array;
  private readonly sTileActivity: Uint8Array;
  private readonly sTilePendingEvapDt: Float32Array;
  private readonly cellToSTile: Uint16Array;
  private readonly cellToRTile: Uint16Array;
  private readonly cellSTileEdgeMask: Uint8Array;
  readonly dirtyRenderTiles: Uint8Array;
  private simTickSeq = 0;
  private readonly catchmentCells: Int32Array;
  private readonly catchmentMask: Uint8Array;
  private catchmentCount = 0;
  private catchmentDirty = true;

  // [v2 visual] renderer multi-column buffer + height-shift wave amplitude
  readonly maxWaterLevels: number;
  readonly waterMulti: Float32Array;
  private readonly slotVelX: Float32Array;
  private readonly slotVelY: Float32Array;
  readonly colWaveAmp: Float32Array;
  private readonly colWaveNext: Float32Array;
  private readonly prevMacroDepth: Float32Array;
  private readonly waveActiveCells: Int32Array;
  private readonly waveCandCells: Int32Array;
  private readonly waveCandStamp: Uint32Array;
  private waveCandGen = 1;
  private waveActiveCount = 0;

  // Profiling
  profile = { outflows: 0, depth: 0, sources: 0, clear: 0, changes: 0 };

  constructor(mapX: number, mapY: number, mapHeight: number, maxLevels = 8) {
    this.mapX = mapX;
    this.mapY = mapY;
    this.mapHeight = mapHeight;
    this.maxColumnHeight = mapHeight + 1;
    this.stride = mapX + 2;
    this.cellCount = (mapX + 2) * (mapY + 2);
    this.verticalStride = this.cellCount;
    this.maxLevels = maxLevels;
    this.slots = maxLevels * this.cellCount;

    const S = this.slots, C = this.cellCount;
    this.colFloor = new Uint8Array(S);
    this.colCeiling = new Uint8Array(S);
    this.colWaterDepth = new Float32Array(S);
    this.colOldWaterDepth = new Float32Array(S);
    this.colContamination = new Float32Array(S);
    this.colOverflow = new Float32Array(S);
    this.colCount = new Uint8Array(C);

    this.baseLevelFlows = new Float32Array(C * 4);
    this.baseLevelDiffusions = new Uint8Array(C * 4);
    this.targetedDiffusionCount = new Uint8Array(S);

    const d0 = Math.max(1024, C * 4);
    this.dfFlow = new Float32Array(d0);
    this.dfTarget = new Int32Array(d0);
    this.dfOrigin = new Int32Array(d0);
    this.dfStart = new Int32Array(C);
    this.dfLen = new Int32Array(C);

    this.tdTarget = new Int32Array(d0);
    this.tdOrigin = new Int32Array(d0);
    this.tdStart = new Int32Array(C);
    this.tdLen = new Int32Array(C);

    this.outSideFlow = new Float32Array(S * 4);
    this.outSideTarget = new Int32Array(S * 4);
    this.outSideTarget.fill(K_DEAD_TARGET);
    const ol0 = Math.max(1024, S);
    this.olFlow = new Float32Array(ol0);
    this.olTarget = new Int32Array(ol0);
    this.olStart = new Int32Array(S);
    this.olLen = new Int32Array(S);

    const ZC = (mapHeight + 2) * C;
    this.heightLimits = new Float32Array(ZC).fill(-F32_MAX);
    this.inflowLimits = new Float32Array(ZC).fill(F32_MAX);
    this.undershotLimits = new Float32Array(ZC).fill(-F32_MAX);
    this.waveKillerDamping = new Float32Array(ZC);
    this.waveKillerMode = new Uint8Array(ZC);
    this.waveKillerPermeability = new Float32Array(ZC).fill(0.22);
    this.oneWayDirs = new Int8Array(ZC);
    this.limitedDirections = new Int32Array(S);
    this.clusterSaturation = new Uint8Array(C);
    this.contaminationsBuffer = new Float32Array(S);

    this.maxWaterLevels = Math.min(maxLevels, 3);
    this.waterMulti = new Float32Array(mapX * mapY * this.maxWaterLevels * 4);
    this.slotVelX = new Float32Array(S);
    this.slotVelY = new Float32Array(S);
    this.colWaveAmp = new Float32Array(S);
    this.colWaveNext = new Float32Array(S);
    this.prevMacroDepth = new Float32Array(S);
    this.waveActiveCells = new Int32Array(C);
    this.waveCandCells = new Int32Array(C);
    this.waveCandStamp = new Uint32Array(C);

    this.isInterior = new Uint8Array(C);
    for (let y = 0; y < mapY; y++) {
      const rowBase = (y + 1) * this.stride + 1;
      for (let x = 0; x < mapX; x++) {
        this.isInterior[rowBase + x] = 1;
      }
    }
    this.activeCells = new Int32Array(C);
    this.activeStamp = new Uint32Array(C);
    this.hotFlag = new Uint8Array(C);
    this.nextHotCore = new Uint8Array(C);
    this.hotCells = new Int32Array(C);
    this.hotTriggerList = new Int32Array(C);
    this.hotHaloStamp = new Uint32Array(C);
    this.hotBorderStamp = new Uint32Array(C);
    this.hotBorderCells = new Int32Array(C);
    this.hotBorderRate = new Float32Array(S);
    this.cellHasHeightLimit = new Uint8Array(C);
    this.cellHasInflowLimit = new Uint8Array(C);
    this.cellHasUndershot = new Uint8Array(C);
    this.cellHasWaveKiller = new Uint8Array(C);
    this.cellHasOneWay = new Uint8Array(C);
    this.waveKillerLinked = new Uint8Array(ZC);
    this.wkActiveCells = new Int32Array(C);
    this.dirOffsets = new Int32Array([-this.stride, -1, this.stride, 1]);

    this.sTilesX = Math.max(1, (mapX + 15) >> 4);
    this.sTilesY = Math.max(1, (mapY + 15) >> 4);
    this.sTileCount = this.sTilesX * this.sTilesY;
    this.rTilesX = Math.max(1, (mapX + 31) >> 5);
    this.rTilesY = Math.max(1, (mapY + 31) >> 5);
    this.rTileCount = this.rTilesX * this.rTilesY;
    this.sTileHasWater = new Uint8Array(this.sTileCount);
    this.sTileSleep = new Uint8Array(this.sTileCount);
    this.sTileCalmTicks = new Uint8Array(this.sTileCount);
    this.sTileActivity = new Uint8Array(this.sTileCount);
    this.sTilePendingEvapDt = new Float32Array(this.sTileCount);
    this.dirtyRenderTiles = new Uint8Array(this.rTileCount);
    this.cellToSTile = new Uint16Array(C);
    this.cellToRTile = new Uint16Array(C);
    this.cellSTileEdgeMask = new Uint8Array(C);
    for (let y = 0; y < mapY; y++) {
      const ty = y >> 4;
      const ly = y & 15;
      const ry = y >> 5;
      const rowBase = (y + 1) * this.stride + 1;
      for (let x = 0; x < mapX; x++) {
        const c = rowBase + x;
        const tx = x >> 4;
        const lx = x & 15;
        this.cellToSTile[c] = ty * this.sTilesX + tx;
        this.cellToRTile[c] = ry * this.rTilesX + (x >> 5);
        let mask = 0;
        if (lx === 0 && tx > 0) mask |= 1;
        else if (lx === 15 && tx + 1 < this.sTilesX) mask |= 2;
        if (ly === 0 && ty > 0) mask |= 4;
        else if (ly === 15 && ty + 1 < this.sTilesY) mask |= 8;
        this.cellSTileEdgeMask[c] = mask;
      }
    }
    this.catchmentCells = new Int32Array(C);
    this.catchmentMask = new Uint8Array(C);
  }

  slotAt(cell: number, level: number): number {
    return level * this.verticalStride + cell;
  }
  cellAt(x: number, y: number): number {
    return (y + 1) * this.stride + (x + 1);
  }

  // ═══════════════════════════════════════════════════════════════
  //  [§16] TERRAIN INIT
  //  Free-interval scan: one column per contiguous free interval.
  //  Same result as §16 AddFullObstacle loop, but O(cells×z) without
  //  per-voxel split/merge overhead.
  // ═══════════════════════════════════════════════════════════════

  loadFromVoxels(voxel: Uint8Array, voxelN: number, voxelZ: number): void {
    const N = voxelN, Z = voxelZ;
    for (let y = 0; y < this.mapY; y++) {
      for (let x = 0; x < this.mapX; x++) {
        const cell = this.cellAt(x, y);
        const vi = y * this.mapX + x;
        this.colCount[cell] = 0;

        let inFree = false, freeStart = 0;
        for (let z = 0; z < Z; z++) {
          const solid = voxel[z * N + vi] !== 0;
          if (!solid && !inFree) {
            inFree = true;
            freeStart = z;
          } else if (solid && inFree) {
            this.createColumn(cell, freeStart, z, 0, 0);
            inFree = false;
          }
        }
        if (inFree) this.createColumn(cell, freeStart, this.maxColumnHeight, 0, 0);
        if (this.colCount[cell] === 0) this.createColumn(cell, Z, this.maxColumnHeight, 0, 0);
      }
    }
    this.initBorderRing();
    this.hotCount = 0;
    this.hotBorderCount = 0;
    this.hotTriggerCount = 0;
    this.hotFlag.fill(0);
    this.nextHotCore.fill(0);
    this.hotBorderRate.fill(0);
    this.hotMicroSteps = 2;
    this.hotMicroDecay = 0;
    this.maxCflRatio = 0;
    this.colWaveAmp.fill(0);
    this.prevMacroDepth.fill(0);
    this.waveActiveCount = 0;
    if (this.wkEdgeMeanFlow) this.wkEdgeMeanFlow.fill(0);
    this.catchmentDirty = true;
    this.wakeAllTiles();
  }

  // ── [§14] Border rings ─────────────────────────────────────────
  private initBorderRing(): void {
    const st = this.stride, H = this.mapY + 2;
    for (let bx = 0; bx < st; bx++) {
      this.initBorderCell(bx);
      this.initBorderCell((H - 1) * st + bx);
    }
    for (let by = 1; by < H - 1; by++) {
      this.initBorderCell(by * st);
      this.initBorderCell(by * st + st - 1);
    }
  }

  private initBorderCell(cell: number): void {
    if (this.colCount[cell] > 0) return;
    const slot = this.slotAt(cell, 0);
    this.colFloor[slot] = 0;
    this.colCeiling[slot] = assertByte(this.maxColumnHeight, 'border');
    this.colWaterDepth[slot] = 0;
    this.colOldWaterDepth[slot] = 0;
    this.colContamination[slot] = 0;
    this.colOverflow[slot] = 0;
    this.colCount[cell] = 1;
  }

  // [v2 §14] Wall ring: sentinel [mapTop, mapTop) = zero capacity
  fullyBlockCell(cell: number): void {
    this.colCount[cell] = 1;
    const slot = this.slotAt(cell, 0);
    this.colFloor[slot] = assertByte(this.maxColumnHeight, 'wall');
    this.colCeiling[slot] = assertByte(this.maxColumnHeight, 'wall');
    this.colWaterDepth[slot] = 0;
    this.colOldWaterDepth[slot] = 0;
    this.colContamination[slot] = 0;
    this.colOverflow[slot] = 0;
    this.slotVelX[slot] = 0;
    this.slotVelY[slot] = 0;
    this.resetOutflowRecord(slot);
  }

  unblockCell(cell: number): void {
    this.colCount[cell] = 1;
    const slot = this.slotAt(cell, 0);
    this.colFloor[slot] = 0;
    this.colCeiling[slot] = assertByte(this.maxColumnHeight, 'unblock');
    this.colWaterDepth[slot] = 0;
    this.colOldWaterDepth[slot] = 0;
    this.colContamination[slot] = 0;
    this.colOverflow[slot] = 0;
    this.slotVelX[slot] = 0;
    this.slotVelY[slot] = 0;
    this.resetOutflowRecord(slot);
  }

  private createColumn(cell: number, floor: number, ceiling: number,
                        depth: number, cont: number): void {
    const vs = this.verticalStride;
    const k = this.colCount[cell];
    if (k >= this.maxLevels) throw new Error('R8: stack overflow');
    const slot = cell + k * vs;
    this.colFloor[slot] = assertByte(floor, 'create floor');
    this.colCeiling[slot] = assertByte(ceiling, 'create ceiling');
    this.colWaterDepth[slot] = F32(depth);
    this.colOldWaterDepth[slot] = 0;
    this.colContamination[slot] = F32(cont);
    this.colOverflow[slot] = 0;
    this.slotVelX[slot] = 0;
    this.slotVelY[slot] = 0;
    this.resetOutflowRecord(slot);
    this.colCount[cell] = k + 1;
  }

  updateTerrainRegion(voxel: Uint8Array, voxelN: number, voxelZ: number,
                      minX: number, maxX: number, minY: number, maxY: number): void {
    const N = voxelN, Z = voxelZ;
    const vs = this.verticalStride;
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const cell = this.cellAt(x, y);
        const vi = y * this.mapX + x;
        const newCols: Array<{ floor: number; ceiling: number }> = [];
        let inFree = false, freeStart = 0;

        for (let z = 0; z < Z; z++) {
          const solid = voxel[z * N + vi] !== 0;
          if (!solid && !inFree) { inFree = true; freeStart = z; }
          else if (solid && inFree) {
            newCols.push({ floor: freeStart, ceiling: z }); inFree = false;
          }
        }
        if (inFree) newCols.push({ floor: freeStart, ceiling: this.maxColumnHeight });

        const saved = new Map<number, {
          d: number; c: number; o: number; od: number;
          oldSlot: number;
          outFlow: [number, number, number, number];
          outTarget: [number, number, number, number];
        }>();
        for (let k = 0; k < this.colCount[cell]; k++) {
          const slot = cell + k * vs;
          const b = slot * 4;
          saved.set(this.colFloor[slot], {
            d: this.colWaterDepth[slot], c: this.colContamination[slot],
            o: this.colOverflow[slot], od: this.colOldWaterDepth[slot],
            oldSlot: slot,
            outFlow: [
              this.outSideFlow[b], this.outSideFlow[b + 1],
              this.outSideFlow[b + 2], this.outSideFlow[b + 3]
            ],
            outTarget: [
              this.outSideTarget[b], this.outSideTarget[b + 1],
              this.outSideTarget[b + 2], this.outSideTarget[b + 3]
            ]
          });
        }

        this.colCount[cell] = 0;
        for (const nc of newCols) {
          const s = saved.get(nc.floor);
          const height = nc.ceiling - nc.floor;
          let depth = s ? s.d : 0;
          let overflow = s ? s.o : 0;
          if (depth > height) {
            const excess = fsub(depth, F32(height));
            depth = height;
            const cap = fdiv(fsub(F32(this.maxColumnHeight), F32(nc.ceiling)), F32(K_OVERFLOWPRESSUREFACTOR));
            overflow = fmin(fadd(overflow, fdiv(excess, F32(K_OVERFLOWPRESSUREFACTOR))), fmax(0, cap));
          }
          this.createColumn(cell, nc.floor, nc.ceiling, depth, s ? s.c : 0);
          if (s) {
            const slot = cell + (this.colCount[cell] - 1) * vs;
            this.colOverflow[slot] = overflow;
            this.colOldWaterDepth[slot] = Math.min(s.od, height);
            // Preserve momentum if slot remained unchanged (e.g. adding a voxel in air above water)
            if (s.oldSlot === slot) {
              const b = slot * 4;
              for (let side = 0; side < 4; side++) {
                this.outSideFlow[b + side] = s.outFlow[side];
                this.outSideTarget[b + side] = s.outTarget[side];
              }
            }
          }
        }
        if (this.colCount[cell] === 0) {
          this.createColumn(cell, Z, this.maxColumnHeight, 0, 0);
        }
      }
    }
    this.catchmentDirty = true;
    this.wakeRegion(minX - 1, maxX + 1, minY - 1, maxY + 1);
  }

  wakeTileAt(x: number, y: number): void {
    const cx = x < 0 ? 0 : (x >= this.mapX ? this.mapX - 1 : x);
    const cy = y < 0 ? 0 : (y >= this.mapY ? this.mapY - 1 : y);
    const tx = cx >> 4;
    const ty = cy >> 4;
    const st = ty * this.sTilesX + tx;
    this.sTileHasWater[st] = 1;
    this.sTileSleep[st] = 0;
    this.sTileCalmTicks[st] = 0;
    this.sTileActivity[st] = 1;
    const rt = (cy >> 5) * this.rTilesX + (cx >> 5);
    this.dirtyRenderTiles[rt] = 1;
  }

  wakeRegion(minX: number, maxX: number, minY: number, maxY: number): void {
    const x0 = Math.max(0, minX);
    const x1 = Math.min(this.mapX - 1, maxX);
    const y0 = Math.max(0, minY);
    const y1 = Math.min(this.mapY - 1, maxY);
    if (x0 > x1 || y0 > y1) return;
    const tx0 = x0 >> 4, tx1 = x1 >> 4;
    const ty0 = y0 >> 4, ty1 = y1 >> 4;
    for (let ty = ty0; ty <= ty1; ty++) {
      for (let tx = tx0; tx <= tx1; tx++) {
        const st = ty * this.sTilesX + tx;
        this.sTileHasWater[st] = 1;
        this.sTileSleep[st] = 0;
        this.sTileCalmTicks[st] = 0;
        this.sTileActivity[st] = 1;
      }
    }
    const rx0 = x0 >> 5, rx1 = x1 >> 5;
    const ry0 = y0 >> 5, ry1 = y1 >> 5;
    for (let ry = ry0; ry <= ry1; ry++) {
      for (let rx = rx0; rx <= rx1; rx++) {
        this.dirtyRenderTiles[ry * this.rTilesX + rx] = 1;
      }
    }
  }

  wakeAllTiles(): void {
    this.sTileHasWater.fill(1);
    this.sTileSleep.fill(0);
    this.sTileCalmTicks.fill(0);
    this.sTileActivity.fill(1);
    this.sTilePendingEvapDt.fill(0);
    this.dirtyRenderTiles.fill(1);
  }

  setHydraulicsMode(mode: HydraulicsMode): void {
    if (this.hydraulicsMode === mode) return;
    this.hydraulicsMode = mode;
    this.wakeAllTiles();
  }

  consumeDirtyRenderTiles(outMask?: Uint8Array): number {
    let dirtyCount = 0;
    const src = this.dirtyRenderTiles;
    const n = src.length;
    if (outMask) {
      for (let i = 0; i < n; i++) {
        if (src[i]) {
          outMask[i] = 1;
          src[i] = 0;
          dirtyCount++;
        }
      }
    } else {
      for (let i = 0; i < n; i++) {
        if (src[i]) {
          src[i] = 0;
          dirtyCount++;
        }
      }
    }
    return dirtyCount;
  }

  private markCellFlowActive(cell: number): void {
    const st = this.cellToSTile[cell];
    this.sTileActivity[st] = 1;
    this.sTileHasWater[st] = 1;

    const mask = this.cellSTileEdgeMask[cell];
    if (mask !== 0) {
      if (mask & 1) {
        const nt = st - 1;
        this.sTileSleep[nt] = 0; this.sTileCalmTicks[nt] = 0; this.sTileHasWater[nt] = 1;
      } else if (mask & 2) {
        const nt = st + 1;
        this.sTileSleep[nt] = 0; this.sTileCalmTicks[nt] = 0; this.sTileHasWater[nt] = 1;
      }
      if (mask & 4) {
        const nt = st - this.sTilesX;
        this.sTileSleep[nt] = 0; this.sTileCalmTicks[nt] = 0; this.sTileHasWater[nt] = 1;
      } else if (mask & 8) {
        const nt = st + this.sTilesX;
        this.sTileSleep[nt] = 0; this.sTileCalmTicks[nt] = 0; this.sTileHasWater[nt] = 1;
      }
    }
  }

  private markCellActiveAndDirty(cell: number): void {
    const st = this.cellToSTile[cell];
    this.sTileActivity[st] = 1;
    this.sTileHasWater[st] = 1;
    this.dirtyRenderTiles[this.cellToRTile[cell]] = 1;

    const mask = this.cellSTileEdgeMask[cell];
    if (mask !== 0) {
      if (mask & 1) {
        const nt = st - 1;
        this.sTileSleep[nt] = 0; this.sTileCalmTicks[nt] = 0; this.sTileHasWater[nt] = 1;
      } else if (mask & 2) {
        const nt = st + 1;
        this.sTileSleep[nt] = 0; this.sTileCalmTicks[nt] = 0; this.sTileHasWater[nt] = 1;
      }
      if (mask & 4) {
        const nt = st - this.sTilesX;
        this.sTileSleep[nt] = 0; this.sTileCalmTicks[nt] = 0; this.sTileHasWater[nt] = 1;
      } else if (mask & 8) {
        const nt = st + this.sTilesX;
        this.sTileSleep[nt] = 0; this.sTileCalmTicks[nt] = 0; this.sTileHasWater[nt] = 1;
      }
    }
  }

  public setRainRunoff(rate: number): void {
    this.rainRunoffRate = rate > 0 && Number.isFinite(rate) ? rate : 0;
  }

  private rebuildCatchmentCells(): void {
    this.catchmentDirty = false;
    const stride = this.stride;
    const vs = this.verticalStride;
    const colCount = this.colCount;
    const colFloor = this.colFloor;
    const mapX = this.mapX, mapY = this.mapY;
    const mask = this.catchmentMask;
    const out = this.catchmentCells;
    mask.fill(0);

    let floorSum = 0;
    let floorCnt = 0;
    for (let y = 1; y < mapY - 1; y++) {
      const rowBase = (y + 1) * stride + 1;
      for (let x = 1; x < mapX - 1; x++) {
        const cell = rowBase + x;
        const n = colCount[cell];
        if (n === 0) continue;
        floorSum += colFloor[n === 1 ? cell : (n - 1) * vs + cell];
        floorCnt++;
      }
    }
    const maxValleyFloor = floorCnt > 0 ? Math.floor(floorSum / floorCnt) : 255;

    let cnt = 0;
    for (let y = 1; y < mapY - 1; y++) {
      const rowBase = (y + 1) * stride + 1;
      for (let x = 1; x < mapX - 1; x++) {
        const cell = rowBase + x;
        const n = colCount[cell];
        if (n === 0) continue;
        const slot = n === 1 ? cell : (n - 1) * vs + cell;
        const f = colFloor[slot];
        let hi = 0;
        let lo = 0;

        const c0 = cell - stride;
        const n0 = colCount[c0];
        if (n0 > 0) {
          const f0 = colFloor[n0 === 1 ? c0 : (n0 - 1) * vs + c0];
          if (f0 > f) hi++; else if (f0 < f) lo++;
        }
        if (lo > 0) continue;

        const c1 = cell + stride;
        const n1 = colCount[c1];
        if (n1 > 0) {
          const f1 = colFloor[n1 === 1 ? c1 : (n1 - 1) * vs + c1];
          if (f1 > f) hi++; else if (f1 < f) lo++;
        }
        if (lo > 0) continue;

        const c2 = cell - 1;
        const n2 = colCount[c2];
        if (n2 > 0) {
          const f2 = colFloor[n2 === 1 ? c2 : (n2 - 1) * vs + c2];
          if (f2 > f) hi++; else if (f2 < f) lo++;
        }
        if (lo > 0) continue;

        const c3 = cell + 1;
        const n3 = colCount[c3];
        if (n3 > 0) {
          const f3 = colFloor[n3 === 1 ? c3 : (n3 - 1) * vs + c3];
          if (f3 > f) hi++; else if (f3 < f) lo++;
        }
        if (lo > 0 || hi < 2) continue;

        if (hi >= 3) {
          mask[cell] = 1;
          out[cnt++] = cell;
          continue;
        }
        if (f > maxValleyFloor) continue;

        // Require no diagonally lower neighbor so water settles in valley troughs rather than spilling down ridges
        let diagLo = false;
        const d0 = cell - stride - 1; const dn0 = colCount[d0];
        if (dn0 > 0 && colFloor[dn0 === 1 ? d0 : (dn0 - 1) * vs + d0] < f) diagLo = true;
        if (!diagLo) {
          const d1 = cell - stride + 1; const dn1 = colCount[d1];
          if (dn1 > 0 && colFloor[dn1 === 1 ? d1 : (dn1 - 1) * vs + d1] < f) diagLo = true;
        }
        if (!diagLo) {
          const d2 = cell + stride - 1; const dn2 = colCount[d2];
          if (dn2 > 0 && colFloor[dn2 === 1 ? d2 : (dn2 - 1) * vs + d2] < f) diagLo = true;
        }
        if (!diagLo) {
          const d3 = cell + stride + 1; const dn3 = colCount[d3];
          if (dn3 > 0 && colFloor[dn3 === 1 ? d3 : (dn3 - 1) * vs + d3] < f) diagLo = true;
        }
        if (!diagLo) {
          mask[cell] = 1;
          out[cnt++] = cell;
        }
      }
    }
    this.catchmentCount = cnt;
  }

  private applyRainRunoff(): void {
    const rate = this.rainRunoffRate;
    if (!(rate > 0)) {
      this.lastTickRainGain = 0;
      return;
    }
    if (this.catchmentDirty) {
      this.rebuildCatchmentCells();
    }
    const fround = Math.fround;
    const rateF = fround(rate);
    const directWaterRate = fround(rateF * 0.35);
    const mapX = this.mapX, mapY = this.mapY;
    const stride = this.stride, vs = this.verticalStride;
    const colCount = this.colCount, colFloor = this.colFloor, colCeiling = this.colCeiling;
    const colWaterDepth = this.colWaterDepth, colOverflow = this.colOverflow;
    const clusterSaturation = this.clusterSaturation;
    const maxColH = this.maxColumnHeight;
    const catchmentMask = this.catchmentMask;
    const cellToSTile = this.cellToSTile;
    const cellToRTile = this.cellToRTile;
    const sTileHasWater = this.sTileHasWater;
    const sTileSleep = this.sTileSleep;
    const sTileCalmTicks = this.sTileCalmTicks;
    const sTileActivity = this.sTileActivity;
    const dirtyRenderTiles = this.dirtyRenderTiles;
    let gainSum = 0;

    // 1. Direct rainfall onto existing pools/rivers (depth >= 0.04m) across wet 16x16 tiles only
    for (let ty = 0; ty < this.sTilesY; ty++) {
      const y0 = ty << 4;
      const y1 = Math.min(mapY, y0 + 16);
      for (let tx = 0; tx < this.sTilesX; tx++) {
        const st = ty * this.sTilesX + tx;
        if (!sTileHasWater[st]) continue;
        const x0 = tx << 4;
        const x1 = Math.min(mapX, x0 + 16);
        let tileWoken = false;
        for (let y = y0; y < y1; y++) {
          const rowBase = (y + 1) * stride + 1;
          for (let x = x0; x < x1; x++) {
            const cell = rowBase + x;
            if (catchmentMask[cell] !== 0) continue; // handled below at full catchment rate
            const n = colCount[cell];
            if (n === 0) continue;
            const slot = n === 1 ? cell : (n - 1) * vs + cell;
            const d = colWaterDepth[slot];
            if (d < 0.04) continue;
            const height = colCeiling[slot] - colFloor[slot];
            const next = fround(d + directWaterRate);
            if (next <= height) {
              colWaterDepth[slot] = next;
            } else {
              colWaterDepth[slot] = height;
              const cap = fround((maxColH - colCeiling[slot]) / 8.0);
              const exc = fround(colOverflow[slot] + (next - height));
              colOverflow[slot] = exc < cap ? exc : cap;
            }
            gainSum += directWaterRate;
            tileWoken = true;
          }
        }
        if (tileWoken) {
          sTileSleep[st] = 0;
          sTileCalmTicks[st] = 0;
          sTileActivity[st] = 1;
        }
      }
    }

    // 2. Concentrated terrain runoff into concave catchment pockets (valley bottoms / cliff feet)
    const cCount = this.catchmentCount;
    if (cCount > 0) {
      const cCells = this.catchmentCells;
      for (let i = 0; i < cCount; i++) {
        const cell = cCells[i];
        if (clusterSaturation[cell] < 8) continue;
        const n = colCount[cell];
        if (n === 0) continue;
        const slot = n === 1 ? cell : (n - 1) * vs + cell;
        const d = colWaterDepth[slot];
        const height = colCeiling[slot] - colFloor[slot];
        const next = fround(d + rateF);
        if (next <= height) {
          colWaterDepth[slot] = next;
        } else {
          colWaterDepth[slot] = height;
          const cap = fround((maxColH - colCeiling[slot]) / 8.0);
          const exc = fround(colOverflow[slot] + (next - height));
          colOverflow[slot] = exc < cap ? exc : cap;
        }
        gainSum += rateF;
        const st = cellToSTile[cell];
        sTileHasWater[st] = 1;
        sTileSleep[st] = 0;
        sTileCalmTicks[st] = 0;
        sTileActivity[st] = 1;
        if (d === 0 && next > 0) {
          dirtyRenderTiles[cellToRTile[cell]] = 1;
        }
      }
    } else {
      // Fallback for flat maps with no concave pockets: sparse stride accumulation on saturated soil
      for (let y = 0; y < mapY; y += 2) {
        const rowBase = (y + 1) * stride + 1;
        for (let x = (y & 2); x < mapX; x += 2) {
          const cell = rowBase + x;
          if (clusterSaturation[cell] < 8) continue;
          const n = colCount[cell];
          if (n === 0) continue;
          const slot = n === 1 ? cell : (n - 1) * vs + cell;
          const d = colWaterDepth[slot];
          const height = colCeiling[slot] - colFloor[slot];
          const next = fround(d + rateF);
          if (next <= height) {
            colWaterDepth[slot] = next;
          } else {
            colWaterDepth[slot] = height;
            const cap = fround((maxColH - colCeiling[slot]) / 8.0);
            const exc = fround(colOverflow[slot] + (next - height));
            colOverflow[slot] = exc < cap ? exc : cap;
          }
          gainSum += rateF;
          const st = cellToSTile[cell];
          sTileHasWater[st] = 1;
          sTileSleep[st] = 0;
          sTileCalmTicks[st] = 0;
          sTileActivity[st] = 1;
          if (d === 0 && next > 0) {
            dirtyRenderTiles[cellToRTile[cell]] = 1;
          }
        }
      }
    }
    this.lastTickRainGain = gainSum;
  }

  private applyPendingEvapToTile(tx: number, ty: number, pendingDt: number): void {
    const evapScaleF = Math.fround(this.evapScale);
    if (!(pendingDt > 0) || !(evapScaleF > 0)) return;
    const x0 = tx << 4;
    const x1 = Math.min(this.mapX, x0 + 16);
    const y0 = ty << 4;
    const y1 = Math.min(this.mapY, y0 + 16);
    const stride = this.stride, vs = this.verticalStride;
    const colCount = this.colCount, colFloor = this.colFloor, colCeiling = this.colCeiling;
    const colWaterDepth = this.colWaterDepth, colOverflow = this.colOverflow;
    const clusterSaturation = this.clusterSaturation;
    const maxColH = this.maxColumnHeight;
    const fround = Math.fround;
    let changed = false;
    let evapSum = 0;

    for (let y = y0; y < y1; y++) {
      const rowBase = (y + 1) * stride + 1;
      for (let x = x0; x < x1; x++) {
        const cell = rowBase + x;
        const levels = colCount[cell];
        const s = clusterSaturation[cell];
        const evapMod = fround(EVAP_MOD_TABLE[s > 9 ? 9 : s]);
        for (let level = 0; level < levels; level++) {
          const slot = level === 0 ? cell : level * vs + cell;
          const depth = colWaterDepth[slot];
          const ovf = colOverflow[slot];
          if (depth === 0 && ovf === 0) continue;
          const speed = !(depth < K_FASTEVAPORATIONDEPTHTHRESHOLD)
            ? 0.00010000000474974513
            : 0.0010000000474974513;
          const evapRate = evapScaleF === 1 ? fround(speed * evapMod) : fround(fround(speed * evapMod) * evapScaleF);
          const delta = fround(-evapRate * pendingDt);
          const prevTot = fround(depth + ovf);
          const total = fround(prevTot + delta);
          const height = colCeiling[slot] - colFloor[slot];
          this.colOldWaterDepth[slot] = depth;
          if (total <= 0) {
            colWaterDepth[slot] = 0;
            colOverflow[slot] = 0;
            this.colContamination[slot] = 0;
            evapSum += prevTot;
          } else if (total > height) {
            colWaterDepth[slot] = height;
            const cap = fround((maxColH - colCeiling[slot]) / 8.0);
            const exc = fround(total - height);
            const nextOvf = exc < cap ? exc : cap;
            colOverflow[slot] = nextOvf;
            if (prevTot > height + nextOvf) evapSum += prevTot - (height + nextOvf);
          } else {
            colWaterDepth[slot] = total;
            colOverflow[slot] = 0;
            if (prevTot > total) evapSum += prevTot - total;
          }
          changed = true;
        }
      }
    }
    this.tickEvapLossAccum += evapSum;
    if (changed) {
      this.dirtyRenderTiles[(y0 >> 5) * this.rTilesX + (x0 >> 5)] = 1;
    }
  }

  // ── pool helpers ─────────────────────────────────────────────────
  private dfEnsure(extra: number): void {
    if (this.dfCursor + extra <= this.dfFlow.length) return;
    let n = this.dfFlow.length * 2;
    while (n < this.dfCursor + extra) n *= 2;
    const gf = new Float32Array(n); gf.set(this.dfFlow.subarray(0, this.dfCursor));
    const gt = new Int32Array(n); gt.set(this.dfTarget.subarray(0, this.dfCursor));
    const go = new Int32Array(n); go.set(this.dfOrigin.subarray(0, this.dfCursor));
    this.dfFlow = gf; this.dfTarget = gt; this.dfOrigin = go;
  }
  private tdEnsure(extra: number): void {
    if (this.tdCursor + extra <= this.tdTarget.length) return;
    let n = this.tdTarget.length * 2;
    while (n < this.tdCursor + extra) n *= 2;
    const gt = new Int32Array(n); gt.set(this.tdTarget.subarray(0, this.tdCursor));
    const go = new Int32Array(n); go.set(this.tdOrigin.subarray(0, this.tdCursor));
    this.tdTarget = gt; this.tdOrigin = go;
  }
  addDirectedFlow(cell: number, flow: number, tgt: number, orig: number): void {
    this.dfEnsure(1);
    const i = this.dfCursor++;
    this.dfFlow[i] = flow; this.dfTarget[i] = tgt; this.dfOrigin[i] = orig;
    this.dfLen[cell]++;
    if (this.dfLen[cell] === 1) this.dfStart[cell] = i;
  }
  addTargetedDiffusion(cell: number, tgt: number, orig: number): void {
    this.tdEnsure(1);
    const i = this.tdCursor++;
    this.tdTarget[i] = tgt; this.tdOrigin[i] = orig;
    this.tdLen[cell]++;
    if (this.tdLen[cell] === 1) this.tdStart[cell] = i;
  }
  sumDirected(cell: number, orig: number, tgt: number): number {
    const s = this.dfStart[cell], n = this.dfLen[cell];
    let acc = 0;
    for (let k = 0; k < n; k++) {
      const i = s + k;
      if (this.dfOrigin[i] === orig && this.dfTarget[i] === tgt) acc = fadd(acc, this.dfFlow[i]);
    }
    return acc;
  }

  resetOutflowRecord(slot: number): void {
    const b = slot * 4;
    for (let s = 0; s < 4; s++) {
      this.outSideFlow[b + s] = 0;
      this.outSideTarget[b + s] = K_DEAD_TARGET;
    }
    this.olLen[slot] = 0;
  }
  publishSideFlow(slot: number, side: number, flow: number, tgt: number): void {
    const b = slot * 4 + side;
    if (this.outSideTarget[b] === K_DEAD_TARGET) {
      this.outSideTarget[b] = tgt;
      this.outSideFlow[b] = flow;
    } else if (this.outSideTarget[b] === tgt) {
      this.outSideFlow[b] = fadd(this.outSideFlow[b], flow);
    } else {
      this.publishListFlow(slot, flow, tgt);
    }
  }
  publishListFlow(slot: number, flow: number, tgt: number): void {
    if (this.olCursor + 1 > this.olFlow.length) {
      const n = this.olFlow.length * 2;
      const gf = new Float32Array(n); gf.set(this.olFlow.subarray(0, this.olCursor));
      const gi = new Int32Array(n); gi.set(this.olTarget.subarray(0, this.olCursor));
      this.olFlow = gf; this.olTarget = gi;
    }
    const i = this.olCursor++;
    this.olFlow[i] = flow; this.olTarget[i] = tgt;
    this.olLen[slot]++;
    if (this.olLen[slot] === 1) this.olStart[slot] = i;
  }
  readPrevFlow(originSlot: number, targetSlot: number): number {
    const b = originSlot * 4;
    for (let side = 0; side < 4; side++)
      if (this.outSideTarget[b + side] === targetSlot) return this.outSideFlow[b + side];
    const s = this.olStart[originSlot], n = this.olLen[originSlot];
    for (let k = 0; k < n; k++)
      if (this.olTarget[s + k] === targetSlot) return this.olFlow[s + k];
    return 0;
  }
  private readPrevFlowList(originSlot: number, targetSlot: number): number {
    const s = this.olStart[originSlot], n = this.olLen[originSlot];
    for (let k = 0; k < n; k++)
      if (this.olTarget[s + k] === targetSlot) return this.olFlow[s + k];
    return 0;
  }
  baseFlowToward(cell: number, delta: number): number {
    const b = cell * 4, st = this.stride;
    if (delta === st) return this.baseLevelFlows[b + OFF_TOP];
    if (delta === 1) return this.baseLevelFlows[b + OFF_RIGHT];
    if (delta === -st) return this.baseLevelFlows[b + OFF_BOTTOM];
    if (delta === -1) return this.baseLevelFlows[b + OFF_LEFT];
    throw new Error('bad offset');
  }

  // ═══════════════════════════════════════════════════════════════
  //  [§4] TICK FRAME
  // ═══════════════════════════════════════════════════════════════
  private setSubstepConstants(dt: number): void {
    const dtScale = dt / 0.3;
    this.subDt = dt;
    this.subFlowFactor = F32(2.25 * dt);
    this.subFlowRetention = F32(Math.pow(K_FLOWRETENTION, dtScale));
    this.subHardDamRetention = F32(Math.pow(K_HARDDAMRETENTION, dtScale));
    this.subHardDamDecrease = F32(K_MAXHARDDAMDECREASE * dtScale);
    this.subBalancingScaler = F32(1.0 - Math.pow(1.0 - K_OUTFLOWBALANCINGSCALER, dtScale));
  }

  private markHotTrigger(cell: number): void {
    if (this.nextHotCore[cell] === 0) {
      this.nextHotCore[cell] = 1;
      this.hotTriggerList[this.hotTriggerCount++] = cell;
    }
  }

  private rebuildHotCells(): void {
    const hotFlag = this.hotFlag;
    const prevHot = this.hotCells;
    const prevCount = this.hotCount;
    for (let i = 0; i < prevCount; i++) hotFlag[prevHot[i]] = 0;

    const prevBorder = this.hotBorderCells;
    const prevBorderCount = this.hotBorderCount;
    if (prevBorderCount > 0) {
      const vs = this.verticalStride;
      const colCount = this.colCount;
      const rate = this.hotBorderRate;
      for (let i = 0; i < prevBorderCount; i++) {
        const c = prevBorder[i];
        const lv = colCount[c];
        if (lv === 1) rate[c] = 0;
        else for (let l = 0; l < lv; l++) rate[l * vs + c] = 0;
      }
    }

    const trigCount = this.hotTriggerCount;
    if (trigCount === 0) {
      this.hotCount = 0;
      this.hotBorderCount = 0;
      return;
    }

    if (this.hotStampGen >= 0x7ffffff0) {
      this.hotHaloStamp.fill(0);
      this.hotStampGen = 1;
    }
    const hGen = ++this.hotStampGen;
    const stride = this.stride;
    const isInterior = this.isInterior;
    const hStamp = this.hotHaloStamp;
    const nextHotCore = this.nextHotCore;
    const trigList = this.hotTriggerList;
    const outHot = this.hotCells;
    const activeStamp = this.activeStamp;
    const activeCells = this.activeCells;
    const tickGen = this.stampGen;
    let ac = this.activeCount;
    let hc = 0;

    // Pass 1: core triggers (hotFlag = 1)
    for (let i = 0; i < trigCount; i++) {
      const cell = trigList[i];
      nextHotCore[cell] = 0;
      if (isInterior[cell]) {
        if (hStamp[cell] !== hGen) { hStamp[cell] = hGen; outHot[hc++] = cell; }
        hotFlag[cell] = 1;
        if (activeStamp[cell] !== tickGen) { activeStamp[cell] = tickGen; activeCells[ac++] = cell; }
      }
    }

    // Pass 2 & 3: 2-ring interior halo (hotFlag = 2) so fast wavefronts don't hit frozen calm cells
    const coreEnd = hc;
    for (let ring = 0, ringStart = 0, ringEnd = coreEnd; ring < 2; ring++) {
      for (let i = ringStart; i < ringEnd; i++) {
        const cell = outHot[i];
        const n0 = cell - stride;
        if (isInterior[n0] && hStamp[n0] !== hGen) {
          hStamp[n0] = hGen; outHot[hc++] = n0; hotFlag[n0] = 2;
          if (activeStamp[n0] !== tickGen) { activeStamp[n0] = tickGen; activeCells[ac++] = n0; }
        }
        const n1 = cell - 1;
        if (isInterior[n1] && hStamp[n1] !== hGen) {
          hStamp[n1] = hGen; outHot[hc++] = n1; hotFlag[n1] = 2;
          if (activeStamp[n1] !== tickGen) { activeStamp[n1] = tickGen; activeCells[ac++] = n1; }
        }
        const n2 = cell + stride;
        if (isInterior[n2] && hStamp[n2] !== hGen) {
          hStamp[n2] = hGen; outHot[hc++] = n2; hotFlag[n2] = 2;
          if (activeStamp[n2] !== tickGen) { activeStamp[n2] = tickGen; activeCells[ac++] = n2; }
        }
        const n3 = cell + 1;
        if (isInterior[n3] && hStamp[n3] !== hGen) {
          hStamp[n3] = hGen; outHot[hc++] = n3; hotFlag[n3] = 2;
          if (activeStamp[n3] !== tickGen) { activeStamp[n3] = tickGen; activeCells[ac++] = n3; }
        }
      }
      ringStart = ringEnd;
      ringEnd = hc;
    }

    this.hotCount = hc;
    this.activeCount = ac;
    this.hotTriggerCount = 0;

    if (this.hotBorderStampGen >= 0x7ffffff0) {
      this.hotBorderStamp.fill(0);
      this.hotBorderStampGen = 1;
    }
    const bGen = ++this.hotBorderStampGen;
    let bc = 0;
    const bStamp = this.hotBorderStamp;
    const bList = this.hotBorderCells;
    for (let i = 0; i < hc; i++) {
      const c = outHot[i];
      const n0 = c - stride, n1 = c - 1, n2 = c + stride, n3 = c + 1;
      if (isInterior[n0] && hotFlag[n0] === 0 && bStamp[n0] !== bGen) { bStamp[n0] = bGen; bList[bc++] = n0; }
      if (isInterior[n1] && hotFlag[n1] === 0 && bStamp[n1] !== bGen) { bStamp[n1] = bGen; bList[bc++] = n1; }
      if (isInterior[n2] && hotFlag[n2] === 0 && bStamp[n2] !== bGen) { bStamp[n2] = bGen; bList[bc++] = n2; }
      if (isInterior[n3] && hotFlag[n3] === 0 && bStamp[n3] !== bGen) { bStamp[n3] = bGen; bList[bc++] = n3; }
    }
    this.hotBorderCount = bc;
  }

  tickFrame(): void {
    if (!(this.tickIntervalSeconds > 0)) throw new Error('set tickIntervalSeconds');
    this.simTickSeq++;
    this.tickEvapLossAccum = 0;
    if (!this.hasContamination) {
      for (let i = 0; i < this.waterSources.length; i++) {
        if (this.waterSources[i].contamination > 0) {
          this.hasContamination = true;
          break;
        }
      }
    }
    this.applyQueuedModifications();
    this.sTileActivity.fill(0);
    this.applyRainRunoff();
    this.seedActiveCells();

    const macroSteps = K_SUBSTEPCOUNT;
    const macroDt = fdiv(F32(this.tickIntervalSeconds), F32(macroSteps));

    for (let m = 0; m < macroSteps; m++) {
      const isLastMacro = m === macroSteps - 1;
      this.hotTriggerCount = 0;
      this.maxCflRatio = 0;

      if (this.hotCount === 0) {
        this.setSubstepConstants(macroDt);
        const t1 = performance.now();
        this.outflowsUpdateActive(macroDt, false, 1, 1);
        const t2 = performance.now();
        this.updateWaterSources(macroDt);
        const tSrc = performance.now();
        this.waterParametersUpdateActive(macroDt, false, isLastMacro, isLastMacro);
        const t3 = performance.now();
        if (this.hasContamination) {
          this.simulateContaminationActive(macroDt, false, false);
          this.updateContaminationActive(macroDt, false, false);
        }
        const tAfterContam = performance.now();
        if (this.onSubstep) this.onSubstep(m, this);

        const tc = performance.now();
        this.clearActiveBuffers();
        const tAfterClear = performance.now();

        this.profile.clear += tAfterClear - tc;
        this.profile.outflows += t2 - t1;
        this.profile.depth += t3 - tSrc;
        this.profile.sources += (tSrc - t2) + (tAfterContam - t3);
      } else {
        // 1) Calm pass (skipHot = true) at macroDt = 0.3s
        this.setSubstepConstants(macroDt);
        const t1 = performance.now();
        this.outflowsUpdateActive(macroDt, true, 1, 1);
        const t2 = performance.now();
        this.updateWaterSourcesFiltered(macroDt, 0);
        const tSrc = performance.now();
        this.waterParametersUpdateActive(macroDt, true, isLastMacro, true);
        const t3 = performance.now();
        if (this.hasContamination) {
          this.simulateContaminationActive(macroDt, true, false);
          this.updateContaminationActive(macroDt, true, false);
        }
        const tAfterCalmContam = performance.now();
        const calmDfEnd = this.dfCursor;
        const calmTdEnd = this.tdCursor;

        // 2) Hot micro-loop at microDt = macroDt / hotMicroSteps (up to 40 m/s CFL)
        const microSteps = this.hotMicroSteps;
        const microDt = fdiv(macroDt, F32(microSteps));
        this.setSubstepConstants(microDt);
        let hotOutMs = 0, hotDepthMs = 0, hotSrcMs = 0, hotClearMs = 0;
        for (let micro = 0; micro < microSteps; micro++) {
          const isLastMicro = micro === microSteps - 1;
          const h1 = performance.now();
          this.outflowsUpdateHot(microDt, microSteps);
          const h2 = performance.now();
          this.updateWaterSourcesFiltered(microDt, 1);
          const hSrc = performance.now();
          this.waterParametersUpdateHot(microDt, isLastMacro, isLastMicro);
          this.applyHotBorderCalmStep(microDt, isLastMicro, isLastMacro, microSteps);
          const h3 = performance.now();
          if (this.hasContamination) {
            this.simulateContaminationActive(microDt, false, true);
            this.updateContaminationActive(microDt, false, true);
          }
          const hAfterContam = performance.now();
          const hc = performance.now();
          this.clearHotBuffers(calmDfEnd, calmTdEnd);
          const hAfterClear = performance.now();
          hotOutMs += h2 - h1;
          hotDepthMs += h3 - hSrc;
          hotSrcMs += (hSrc - h2) + (hAfterContam - h3);
          hotClearMs += hAfterClear - hc;
        }
        if (this.onSubstep) this.onSubstep(m, this);

        const tc = performance.now();
        this.clearActiveBuffers();
        const tAfterClear = performance.now();

        this.profile.clear += (tAfterClear - tc) + hotClearMs;
        this.profile.outflows += (t2 - t1) + hotOutMs;
        this.profile.depth += (t3 - tSrc) + hotDepthMs;
        this.profile.sources += (tSrc - t2) + (tAfterCalmContam - t3) + hotSrcMs;
      }

      this.rebuildHotCells();
      if (this.hotCount === 0) {
        this.hotMicroSteps = 2;
        this.hotMicroDecay = 0;
      } else {
        const desired = this.maxCflRatio > 0
          ? Math.max(2, Math.min(K_MAX_ADAPTIVE_SUBSTEPS, Math.ceil(this.maxCflRatio * 1.35)))
          : 2;
        if (desired > this.hotMicroSteps) {
          this.hotMicroSteps = desired;
          this.hotMicroDecay = 0;
        } else if (desired < this.hotMicroSteps) {
          this.hotMicroDecay++;
          if (this.hotMicroDecay >= 6) {
            this.hotMicroSteps--;
            this.hotMicroDecay = 0;
          }
        } else {
          this.hotMicroDecay = 0;
        }
      }
    }

    if (this.sourceRampTotal > 0 && this.sourceRampStep < this.sourceRampTotal) {
      this.sourceRampStep++;
    }
    if (this.hasWaveKillers) {
      this.applyWaveKillerSurfaceCancel();
    }
    this.updateWaveAmplitudes();

    const t5 = performance.now();
    this.updateWaterChanges();
    this.profile.changes += performance.now() - t5;

    // Update 16x16 sleep states at end of tick
    const phase = this.simTickSeq & 15;
    for (let t = 0; t < this.sTileCount; t++) {
      if (!this.sTileHasWater[t]) {
        this.sTileSleep[t] = 0;
        this.sTileCalmTicks[t] = 0;
        this.sTilePendingEvapDt[t] = 0;
        continue;
      }
      if (this.sTileSleep[t]) {
        if ((t & 15) === phase) {
          this.sTileSleep[t] = 0;
          this.sTileCalmTicks[t] = 4;
        } else if (this.evapScale > 0) {
          this.sTilePendingEvapDt[t] += this.tickIntervalSeconds;
        } else {
          this.sTilePendingEvapDt[t] = 0;
        }
        continue;
      }
      if (this.sTileActivity[t]) {
        this.sTileCalmTicks[t] = 0;
      } else {
        const c = this.sTileCalmTicks[t] + 1;
        this.sTileCalmTicks[t] = c;
        if (c >= 6) {
          this.sTileSleep[t] = 1;
        }
      }
    }
    this.lastTickEvapLoss = this.tickEvapLossAccum;
  }

  /**
   * Pre-warm initial directional outflows for saves loaded with pre-existing water
   * without altering saved water depths or running sources.
   */
  warmUpLoadedFlows(passes = 8): void {
    const dt = fdiv(F32(this.tickIntervalSeconds > 0 ? this.tickIntervalSeconds : 0.6), F32(K_SUBSTEPCOUNT));
    const stride = this.stride, vs = this.verticalStride;
    const offsets = [-stride, -1, stride, 1];
    this.slotVelX.fill(0);
    this.slotVelY.fill(0);
    for (let p = 0; p < passes; p++) {
      const recordVel = p === passes - 1;
      this.clearBuffers();
      this.outflowsUpdate(dt);
      for (let y = 0; y < this.mapY; y++) {
        const rowBase = (y + 1) * stride + 1;
        for (let x = 0; x < this.mapX; x++) {
          const cell = rowBase + x;
          const levels = this.colCount[cell];
          for (let level = 0; level < levels; level++) {
            const index3D = level * vs + cell;
            this.resetOutflowRecord(index3D);
            let fx0 = 0, fx1 = 0, fx2 = 0, fx3 = 0;
            if (cell === index3D) {
              const b = cell * 4;
              for (let side = 0; side < 4; side++) {
                const out = this.baseLevelFlows[b + side];
                const nCell = cell + offsets[side];
                const inFlow = this.baseFlowToward(nCell, -offsets[side]);
                if (out > 0) {
                  const v = fsub(out, fmul(inFlow, F32(K_OUTFLOWBALANCINGSCALER)));
                  if (v > 0) this.publishSideFlow(index3D, side, v, nCell);
                }
                if (recordVel) {
                  const net = out - inFlow;
                  if (side === 0) fx0 += net;
                  else if (side === 1) fx1 += net;
                  else if (side === 2) fx2 += net;
                  else fx3 += net;
                }
              }
            }
            if (recordVel) {
              if (this.dfLen[cell] > 0 || this.dfLen[cell - stride] > 0 || this.dfLen[cell - 1] > 0 ||
                  this.dfLen[cell + stride] > 0 || this.dfLen[cell + 1] > 0) {
                for (let dirIdx = 0; dirIdx < 4; dirIdx++) {
                  const nCell = cell + offsets[dirIdx];
                  if (this.dfLen[cell] === 0 && this.dfLen[nCell] === 0) continue;
                  for (let k = 0; k < this.colCount[nCell]; k++) {
                    if (k === 0 && cell === index3D) continue;
                    const tgt3D = nCell + k * vs;
                    const net = this.sumDirected(cell, index3D, tgt3D) - this.sumDirected(nCell, tgt3D, index3D);
                    if (dirIdx === 0) fx0 += net;
                    else if (dirIdx === 1) fx1 += net;
                    else if (dirIdx === 2) fx2 += net;
                    else fx3 += net;
                  }
                }
              }
              if (this.colWaterDepth[index3D] > 0 || this.colOverflow[index3D] > 0) {
                this.slotVelX[index3D] = F32(0.5 * (fx3 - fx1));
                this.slotVelY[index3D] = F32(0.5 * (fx2 - fx0));
              }
            }
          }
        }
      }
    }
    this.clearBuffers();
  }

  beginSourceRamp(totalTicks = 20, startStep = 3): void {
    this.sourceRampTotal = Math.max(0, totalTicks | 0);
    this.sourceRampStep = Math.max(0, Math.min(this.sourceRampTotal, startStep | 0));
  }

  private clearBuffers(): void {
    this.contaminationsBuffer.fill(0);
    this.targetedDiffusionCount.fill(0);
    this.baseLevelFlows.fill(0);
    this.baseLevelDiffusions.fill(0);
    this.dfLen.fill(0); this.dfCursor = 0;
    this.tdLen.fill(0); this.tdCursor = 0;
  }

  private addActiveCellAndNeighbors(
    cell: number,
    list: Int32Array,
    stampArr: Uint32Array,
    gen: number,
    count: number
  ): number {
    const st = this.stride;
    if (this.isInterior[cell] && stampArr[cell] !== gen) { stampArr[cell] = gen; list[count++] = cell; }
    const cB = cell - st;
    if (this.isInterior[cB] && stampArr[cB] !== gen) { stampArr[cB] = gen; list[count++] = cB; }
    const cL = cell - 1;
    if (this.isInterior[cL] && stampArr[cL] !== gen) { stampArr[cL] = gen; list[count++] = cL; }
    const cT = cell + st;
    if (this.isInterior[cT] && stampArr[cT] !== gen) { stampArr[cT] = gen; list[count++] = cT; }
    const cR = cell + 1;
    if (this.isInterior[cR] && stampArr[cR] !== gen) { stampArr[cR] = gen; list[count++] = cR; }
    return count;
  }

  private seedActiveCells(): void {
    if (this.stampGen >= 0x7ffffff0) {
      this.activeStamp.fill(0);
      this.stampGen = 1;
    }
    const gen = ++this.stampGen;
    let count = 0;
    const stride = this.stride, vs = this.verticalStride;
    const list = this.activeCells, stamp = this.activeStamp;
    const colCount = this.colCount, colWaterDepth = this.colWaterDepth, colOverflow = this.colOverflow;
    const outSideTarget = this.outSideTarget;
    const isInterior = this.isInterior;

    for (let s = 0; s < this.waterSources.length; s++) {
      const coords = this.waterSources[s].coords;
      for (let c = 0; c < coords.length; c++) {
        this.wakeRegion(coords[c].x - 1, coords[c].x + 1, coords[c].y - 1, coords[c].y + 1);
      }
    }
    for (let i = 0; i < this.waterChanges.length; i++) {
      const wc = this.waterChanges[i];
      this.wakeRegion(wc.x - 1, wc.x + 1, wc.y - 1, wc.y + 1);
    }

    for (let ty = 0; ty < this.sTilesY; ty++) {
      const y0 = ty << 4;
      const y1 = Math.min(this.mapY, y0 + 16);
      for (let tx = 0; tx < this.sTilesX; tx++) {
        const st = ty * this.sTilesX + tx;
        if (!this.sTileHasWater[st] || this.sTileSleep[st]) continue;

        const pendDt = this.sTilePendingEvapDt[st];
        if (pendDt > 0) {
          this.sTilePendingEvapDt[st] = 0;
          this.applyPendingEvapToTile(tx, ty, pendDt);
        }

        const x0 = tx << 4;
        const x1 = Math.min(this.mapX, x0 + 16);
        let tileStillHasWater = false;

        for (let y = y0; y < y1; y++) {
          const rowBase = (y + 1) * stride + 1;
          for (let x = x0; x < x1; x++) {
            const cell = rowBase + x;
            const levels = colCount[cell];
            let hasWater = false;
            if (levels === 1) {
              if (colWaterDepth[cell] > 0 || colOverflow[cell] > 0) {
                hasWater = true;
              } else {
                const b = cell * 4;
                if (outSideTarget[b] !== K_DEAD_TARGET ||
                    outSideTarget[b + 1] !== K_DEAD_TARGET ||
                    outSideTarget[b + 2] !== K_DEAD_TARGET ||
                    outSideTarget[b + 3] !== K_DEAD_TARGET) {
                  hasWater = true;
                }
              }
            } else {
              for (let level = 0; level < levels; level++) {
                const slot = level * vs + cell;
                if (colWaterDepth[slot] > 0 || colOverflow[slot] > 0) {
                  hasWater = true;
                  break;
                }
                const b = slot * 4;
                if (outSideTarget[b] !== K_DEAD_TARGET ||
                    outSideTarget[b + 1] !== K_DEAD_TARGET ||
                    outSideTarget[b + 2] !== K_DEAD_TARGET ||
                    outSideTarget[b + 3] !== K_DEAD_TARGET) {
                  hasWater = true;
                  break;
                }
              }
            }
            if (hasWater) {
              tileStillHasWater = true;
              if (isInterior[cell] && stamp[cell] !== gen) { stamp[cell] = gen; list[count++] = cell; }
              const cB = cell - stride;
              if (isInterior[cB] && stamp[cB] !== gen) { stamp[cB] = gen; list[count++] = cB; }
              const cL = cell - 1;
              if (isInterior[cL] && stamp[cL] !== gen) { stamp[cL] = gen; list[count++] = cL; }
              const cT = cell + stride;
              if (isInterior[cT] && stamp[cT] !== gen) { stamp[cT] = gen; list[count++] = cT; }
              const cR = cell + 1;
              if (isInterior[cR] && stamp[cR] !== gen) { stamp[cR] = gen; list[count++] = cR; }
            }
          }
        }
        if (!tileStillHasWater) {
          this.sTileHasWater[st] = 0;
          this.sTileSleep[st] = 0;
          this.sTileCalmTicks[st] = 0;
        }
      }
    }

    for (let s = 0; s < this.waterSources.length; s++) {
      const coords = this.waterSources[s].coords;
      for (let c = 0; c < coords.length; c++) {
        const cell = this.cellAt(coords[c].x, coords[c].y);
        count = this.addActiveCellAndNeighbors(cell, list, stamp, gen, count);
      }
    }
    for (let i = 0; i < this.waterChanges.length; i++) {
      const wc = this.waterChanges[i];
      const cell = this.cellAt(wc.x, wc.y);
      count = this.addActiveCellAndNeighbors(cell, list, stamp, gen, count);
    }
    if (this.hotCount > 0) {
      const hList = this.hotCells;
      const hCount = this.hotCount;
      for (let i = 0; i < hCount; i++) {
        const hc = hList[i];
        if (isInterior[hc] && stamp[hc] !== gen) {
          stamp[hc] = gen;
          list[count++] = hc;
        }
      }
    }
    this.activeCount = count;
  }

  private clearActiveBuffers(): void {
    const count = this.activeCount;
    if (count > (this.cellCount >> 2)) {
      this.baseLevelFlows.fill(0);
      this.baseLevelDiffusions.fill(0);
      this.dfLen.fill(0);
      this.tdLen.fill(0);
      this.contaminationsBuffer.fill(0);
      this.targetedDiffusionCount.fill(0);
      this.dfCursor = 0;
      this.tdCursor = 0;
      return;
    }
    const list = this.activeCells;
    const vs = this.verticalStride;
    const blf = this.baseLevelFlows;
    const bld = this.baseLevelDiffusions;
    const dfLen = this.dfLen;
    const tdLen = this.tdLen;
    const colCount = this.colCount;
    const contamBuf = this.contaminationsBuffer;
    const tdCount = this.targetedDiffusionCount;
    for (let i = 0; i < count; i++) {
      const cell = list[i];
      const b = cell * 4;
      blf[b] = 0; blf[b + 1] = 0; blf[b + 2] = 0; blf[b + 3] = 0;
      bld[b] = 0; bld[b + 1] = 0; bld[b + 2] = 0; bld[b + 3] = 0;
      dfLen[cell] = 0;
      tdLen[cell] = 0;
      const levels = colCount[cell];
      if (levels === 1) {
        contamBuf[cell] = 0;
        tdCount[cell] = 0;
      } else {
        for (let l = 0; l < levels; l++) {
          const slot = l * vs + cell;
          contamBuf[slot] = 0;
          tdCount[slot] = 0;
        }
      }
    }
    this.dfCursor = 0;
    this.tdCursor = 0;
  }

  private clearHotBuffers(calmDfEnd: number, calmTdEnd: number): void {
    const list = this.hotCells;
    const count = this.hotCount;
    const vs = this.verticalStride;
    const blf = this.baseLevelFlows;
    const bld = this.baseLevelDiffusions;
    const dfLen = this.dfLen;
    const tdLen = this.tdLen;
    const colCount = this.colCount;
    const contamBuf = this.contaminationsBuffer;
    const tdCount = this.targetedDiffusionCount;
    for (let i = 0; i < count; i++) {
      const cell = list[i];
      const b = cell * 4;
      blf[b] = 0; blf[b + 1] = 0; blf[b + 2] = 0; blf[b + 3] = 0;
      bld[b] = 0; bld[b + 1] = 0; bld[b + 2] = 0; bld[b + 3] = 0;
      dfLen[cell] = 0;
      tdLen[cell] = 0;
      const levels = colCount[cell];
      if (levels === 1) {
        contamBuf[cell] = 0;
        tdCount[cell] = 0;
      } else {
        for (let l = 0; l < levels; l++) {
          const slot = l * vs + cell;
          contamBuf[slot] = 0;
          tdCount[slot] = 0;
        }
      }
    }
    this.dfCursor = calmDfEnd;
    this.tdCursor = calmTdEnd;
  }

  // ═══════════════════════════════════════════════════════════════
  //  [§5] FLOW PASS
  // ═══════════════════════════════════════════════════════════════
  private outflowsUpdate(dt: number): void {
    const stride = this.stride, vs = this.verticalStride;
    for (let y = 0; y < this.mapY; y++) {
      const rowBase = (y + 1) * stride + 1;
      for (let x = 0; x < this.mapX; x++) {
        const cell = rowBase + x;
        const levels = this.colCount[cell];
        if (levels === 1) {
          this.updateColumnOutflows(cell, cell, dt);
        } else {
          for (let level = 0; level < levels; level++) {
            this.updateColumnOutflows(cell, level * vs + cell, dt);
          }
        }
      }
    }
  }

  private outflowsUpdateActive(dt: number, skipHot: boolean, cflScaleMult: number, listMode: 1): void {
    const vs = this.verticalStride;
    const list = this.activeCells;
    const count = this.activeCount;
    const colCount = this.colCount;
    const hotFlag = this.hotFlag;

    if (this.hasDirLimits || this.hasHeightLimits || this.hasInflowLimits || this.hasUndershotLimits || this.hasWaveKillers || this.hasOneWayValves) {
      for (let i = 0; i < count; i++) {
        const cell = list[i];
        if (skipHot && hotFlag[cell] !== 0) continue;
        const levels = colCount[cell];
        if (levels === 1) {
          this.updateColumnOutflows(cell, cell, dt, cflScaleMult);
        } else {
          for (let level = 0; level < levels; level++) {
            this.updateColumnOutflows(cell, level * vs + cell, dt, cflScaleMult);
          }
        }
      }
      return;
    }

    const fround = Math.fround;
    const stride = this.stride;
    const colFloor = this.colFloor;
    const colCeiling = this.colCeiling;
    const colWaterDepth = this.colWaterDepth;
    const colOverflow = this.colOverflow;
    const outSideTarget = this.outSideTarget;
    const outSideFlow = this.outSideFlow;
    const olLen = this.olLen;
    const blf = this.baseLevelFlows;
    const subFlowRetention = this.subFlowRetention;
    const subDt = this.subDt;
    const subFlowFactor = this.subFlowFactor;
    const isInterior = this.isInterior;
    const maxColH = this.maxColumnHeight;
    const isManning = this.hydraulicsMode === 'manning';
    const subLossRate = 1.0 - subFlowRetention;

    for (let i = 0; i < count; i++) {
      const cell = list[i];
      if (skipHot && hotFlag[cell] !== 0) continue;
      const levels = colCount[cell];
      const n0 = cell - stride;
      const n1 = cell - 1;
      const n2 = cell + stride;
      const n3 = cell + 1;

      if (levels !== 1 || colCount[n0] !== 1 || colCount[n1] !== 1 || colCount[n2] !== 1 || colCount[n3] !== 1) {
        if (levels === 1) {
          this.updateColumnOutflows(cell, cell, dt, cflScaleMult);
        } else {
          for (let level = 0; level < levels; level++) {
            this.updateColumnOutflows(cell, level * vs + cell, dt, cflScaleMult);
          }
        }
        continue;
      }

      const oWd = colWaterDepth[cell];
      const oOvf = colOverflow[cell];
      const available = fround(oWd + oOvf);
      if (available === 0) continue;

      const of = colFloor[cell];
      const osurf = fround(of + oWd);
      const oovf = fround(oOvf * 8.0);
      const oHeadBase = fround(osurf + oovf);
      const oCeiling = colCeiling[cell];
      const effRet = isManning
        ? fround(1.0 - subLossRate * Math.min(12.0, Math.pow(0.65 / (oWd > 0.12 ? oWd : 0.12), 1.1)))
        : subFlowRetention;
      const borderEffD = fround(oWd + oovf);
      const borderOut = isManning
        ? fround(3.132 * Math.sqrt(borderEffD > 0.04 ? borderEffD : 0.04) * borderEffD)
        : fround(3.0 * borderEffD);
      const olC = olLen[cell];
      const b = cell * 4;

      let s0 = 0, s1 = 0, s2 = 0, s3 = 0;
      let is0 = 0, is1 = 0, is2 = 0, is3 = 0;
      let pt0 = 0, pt1 = 0, pt2 = 0, pt3 = 0;

      // Side 0: -stride (BOTTOM)
      if (isInterior[n0] === 0) {
        if (borderOut > 0) { blf[b] = borderOut; s0 = borderOut; }
      } else if (colCeiling[n0] > of) {
        const tf = colFloor[n0];
        if (tf < osurf) {
          const tWd = colWaterDepth[n0];
          const tOvf = colOverflow[n0];
          const tsurf = fround(tf + tWd);
          let effTsurf = tsurf;
          const nInt = true;
          if (tOvf === 0 && tf < of - 1 && effTsurf < of - 1) {
            effTsurf = of - 1;
          }
          const tovf = fround(tOvf * 8.0);
          const diff = fround(oHeadBase - fround(effTsurf + tovf));
          let drive: number;
          if (oOvf === 0 && tOvf === 0 && colCeiling[n0] >= osurf && oCeiling >= tsurf) {
            drive = diff;
          } else if (diff > 0) {
            const headroom = fround(colCeiling[n0] - effTsurf);
            const E = fround(Math.max(diff < oovf ? diff : oovf, fround(diff - headroom)));
            drive = fround(fround(diff - E) + fround(E / 8.0));
          } else {
            const headroom = fround(oCeiling - osurf);
            const over = fround(-diff);
            const E = fround(Math.max(over < tovf ? over : tovf, fround(over - headroom)));
            drive = fround(fround(diff + E) - fround(E / 8.0));
          }
          const rawPrev = outSideTarget[b] === n0 ? outSideFlow[b] : (olC === 0 ? 0 : this.readPrevFlowList(cell, n0));
          pt0 = rawPrev;
          let prev = fround(rawPrev * effRet);
          if (prev > 0) {
            const physH = oWd > 0.03 ? oWd : 0.03;
            const edgeH = tf > of ? ((osurf - tf) > 0.03 ? (osurf - tf) : 0.03) : physH;
            const vPrev = prev / edgeH;
            const vLim = isManning ? 2.8 * Math.sqrt(Math.max(0.20, edgeH / 0.65)) : 2.8;
            if (vPrev > vLim) prev = fround(prev / (1 + 1.5 * (vPrev - vLim) * subDt));
          }
          if (of === tf) {
            const tTot = fround(tWd + tOvf);
            if (tTot < 0.0025) {
              const wWet = tTot * (1 / 0.0025);
              const wFlow = prev > 0 ? (prev >= 0.008 ? 1.0 : prev * (1 / 0.008)) : 0;
              const keep = wWet > wFlow ? wWet : wFlow;
              if (keep < 1.0) drive = fround(drive - fround(0.1 * (1.0 - keep)));
            }
          }
          const f = fround(prev + fround(subFlowFactor * drive));
          if (f > 0) { blf[b] = f; s0 = f; if (nInt) is0 = f; }
        }
      }

      // Side 1: -1 (LEFT)
      if (isInterior[n1] === 0) {
        if (borderOut > 0) { blf[b + 1] = borderOut; s1 = borderOut; }
      } else if (colCeiling[n1] > of) {
        const tf = colFloor[n1];
        if (tf < osurf) {
          const tWd = colWaterDepth[n1];
          const tOvf = colOverflow[n1];
          const tsurf = fround(tf + tWd);
          let effTsurf = tsurf;
          const nInt = true;
          if (tOvf === 0 && tf < of - 1 && effTsurf < of - 1) {
            effTsurf = of - 1;
          }
          const tovf = fround(tOvf * 8.0);
          const diff = fround(oHeadBase - fround(effTsurf + tovf));
          let drive: number;
          if (oOvf === 0 && tOvf === 0 && colCeiling[n1] >= osurf && oCeiling >= tsurf) {
            drive = diff;
          } else if (diff > 0) {
            const headroom = fround(colCeiling[n1] - effTsurf);
            const E = fround(Math.max(diff < oovf ? diff : oovf, fround(diff - headroom)));
            drive = fround(fround(diff - E) + fround(E / 8.0));
          } else {
            const headroom = fround(oCeiling - osurf);
            const over = fround(-diff);
            const E = fround(Math.max(over < tovf ? over : tovf, fround(over - headroom)));
            drive = fround(fround(diff + E) - fround(E / 8.0));
          }
          const b1 = b + 1;
          const rawPrev = outSideTarget[b1] === n1 ? outSideFlow[b1] : (olC === 0 ? 0 : this.readPrevFlowList(cell, n1));
          pt1 = rawPrev;
          let prev = fround(rawPrev * effRet);
          if (prev > 0) {
            const physH = oWd > 0.03 ? oWd : 0.03;
            const edgeH = tf > of ? ((osurf - tf) > 0.03 ? (osurf - tf) : 0.03) : physH;
            const vPrev = prev / edgeH;
            const vLim = isManning ? 2.8 * Math.sqrt(Math.max(0.20, edgeH / 0.65)) : 2.8;
            if (vPrev > vLim) prev = fround(prev / (1 + 1.5 * (vPrev - vLim) * subDt));
          }
          if (of === tf) {
            const tTot = fround(tWd + tOvf);
            if (tTot < 0.0025) {
              const wWet = tTot * (1 / 0.0025);
              const wFlow = prev > 0 ? (prev >= 0.008 ? 1.0 : prev * (1 / 0.008)) : 0;
              const keep = wWet > wFlow ? wWet : wFlow;
              if (keep < 1.0) drive = fround(drive - fround(0.1 * (1.0 - keep)));
            }
          }
          const f = fround(prev + fround(subFlowFactor * drive));
          if (f > 0) { blf[b1] = f; s1 = f; if (nInt) is1 = f; }
        }
      }

      // Side 2: +stride (TOP)
      if (isInterior[n2] === 0) {
        if (borderOut > 0) { blf[b + 2] = borderOut; s2 = borderOut; }
      } else if (colCeiling[n2] > of) {
        const tf = colFloor[n2];
        if (tf < osurf) {
          const tWd = colWaterDepth[n2];
          const tOvf = colOverflow[n2];
          const tsurf = fround(tf + tWd);
          let effTsurf = tsurf;
          const nInt = true;
          if (tOvf === 0 && tf < of - 1 && effTsurf < of - 1) {
            effTsurf = of - 1;
          }
          const tovf = fround(tOvf * 8.0);
          const diff = fround(oHeadBase - fround(effTsurf + tovf));
          let drive: number;
          if (oOvf === 0 && tOvf === 0 && colCeiling[n2] >= osurf && oCeiling >= tsurf) {
            drive = diff;
          } else if (diff > 0) {
            const headroom = fround(colCeiling[n2] - effTsurf);
            const E = fround(Math.max(diff < oovf ? diff : oovf, fround(diff - headroom)));
            drive = fround(fround(diff - E) + fround(E / 8.0));
          } else {
            const headroom = fround(oCeiling - osurf);
            const over = fround(-diff);
            const E = fround(Math.max(over < tovf ? over : tovf, fround(over - headroom)));
            drive = fround(fround(diff + E) - fround(E / 8.0));
          }
          const b2 = b + 2;
          const rawPrev = outSideTarget[b2] === n2 ? outSideFlow[b2] : (olC === 0 ? 0 : this.readPrevFlowList(cell, n2));
          pt2 = rawPrev;
          let prev = fround(rawPrev * effRet);
          if (prev > 0) {
            const physH = oWd > 0.03 ? oWd : 0.03;
            const edgeH = tf > of ? ((osurf - tf) > 0.03 ? (osurf - tf) : 0.03) : physH;
            const vPrev = prev / edgeH;
            const vLim = isManning ? 2.8 * Math.sqrt(Math.max(0.20, edgeH / 0.65)) : 2.8;
            if (vPrev > vLim) prev = fround(prev / (1 + 1.5 * (vPrev - vLim) * subDt));
          }
          if (of === tf) {
            const tTot = fround(tWd + tOvf);
            if (tTot < 0.0025) {
              const wWet = tTot * (1 / 0.0025);
              const wFlow = prev > 0 ? (prev >= 0.008 ? 1.0 : prev * (1 / 0.008)) : 0;
              const keep = wWet > wFlow ? wWet : wFlow;
              if (keep < 1.0) drive = fround(drive - fround(0.1 * (1.0 - keep)));
            }
          }
          const f = fround(prev + fround(subFlowFactor * drive));
          if (f > 0) { blf[b2] = f; s2 = f; if (nInt) is2 = f; }
        }
      }

      // Side 3: +1 (RIGHT)
      if (isInterior[n3] === 0) {
        if (borderOut > 0) { blf[b + 3] = borderOut; s3 = borderOut; }
      } else if (colCeiling[n3] > of) {
        const tf = colFloor[n3];
        if (tf < osurf) {
          const tWd = colWaterDepth[n3];
          const tOvf = colOverflow[n3];
          const tsurf = fround(tf + tWd);
          let effTsurf = tsurf;
          const nInt = true;
          if (tOvf === 0 && tf < of - 1 && effTsurf < of - 1) {
            effTsurf = of - 1;
          }
          const tovf = fround(tOvf * 8.0);
          const diff = fround(oHeadBase - fround(effTsurf + tovf));
          let drive: number;
          if (oOvf === 0 && tOvf === 0 && colCeiling[n3] >= osurf && oCeiling >= tsurf) {
            drive = diff;
          } else if (diff > 0) {
            const headroom = fround(colCeiling[n3] - effTsurf);
            const E = fround(Math.max(diff < oovf ? diff : oovf, fround(diff - headroom)));
            drive = fround(fround(diff - E) + fround(E / 8.0));
          } else {
            const headroom = fround(oCeiling - osurf);
            const over = fround(-diff);
            const E = fround(Math.max(over < tovf ? over : tovf, fround(over - headroom)));
            drive = fround(fround(diff + E) - fround(E / 8.0));
          }
          const b3 = b + 3;
          const rawPrev = outSideTarget[b3] === n3 ? outSideFlow[b3] : (olC === 0 ? 0 : this.readPrevFlowList(cell, n3));
          pt3 = rawPrev;
          let prev = fround(rawPrev * effRet);
          if (prev > 0) {
            const physH = oWd > 0.03 ? oWd : 0.03;
            const edgeH = tf > of ? ((osurf - tf) > 0.03 ? (osurf - tf) : 0.03) : physH;
            const vPrev = prev / edgeH;
            const vLim = isManning ? 2.8 * Math.sqrt(Math.max(0.20, edgeH / 0.65)) : 2.8;
            if (vPrev > vLim) prev = fround(prev / (1 + 1.5 * (vPrev - vLim) * subDt));
          }
          if (of === tf) {
            const tTot = fround(tWd + tOvf);
            if (tTot < 0.0025) {
              const wWet = tTot * (1 / 0.0025);
              const wFlow = prev > 0 ? (prev >= 0.008 ? 1.0 : prev * (1 / 0.008)) : 0;
              const keep = wWet > wFlow ? wWet : wFlow;
              if (keep < 1.0) drive = fround(drive - fround(0.1 * (1.0 - keep)));
            }
          }
          const f = fround(prev + fround(subFlowFactor * drive));
          if (f > 0) { blf[b3] = f; s3 = f; if (nInt) is3 = f; }
        }
      }

      const sum = fround(fround(s0 + s2) + fround(s1 + s3));
      if (sum === 0) continue;
      const interiorSum = fround(fround(is0 + is2) + fround(is1 + is3));
      const prevTotal = (pt0 + pt2) + (pt1 + pt3);
      const need = fround(sum * dt);
      const scale = fround(available / need);
      const effSum = available >= 0.8 ? sum : interiorSum;
      if (effSum > 0) {
        const macroRatio = (effSum * dt * cflScaleMult) / available;
        const canTrigger = available >= 0.12
          || ((oOvf > 0 || oCeiling < maxColH) && available >= 0.03);
        if (macroRatio > 0.96 && canTrigger) {
          this.markHotTrigger(cell);
          if (macroRatio > this.maxCflRatio) this.maxCflRatio = macroRatio;
        }
      }
      if (!(scale < 1.0)) continue;
      blf[b] = fround(blf[b] * scale);
      blf[b + 1] = fround(blf[b + 1] * scale);
      blf[b + 2] = fround(blf[b + 2] * scale);
      blf[b + 3] = fround(blf[b + 3] * scale);
    }
  }

  private outflowsUpdateHot(dt: number, microSteps: number): void {
    const vs = this.verticalStride;
    const list = this.hotCells;
    const count = this.hotCount;
    const colCount = this.colCount;

    if (this.hasDirLimits || this.hasHeightLimits || this.hasInflowLimits || this.hasUndershotLimits || this.hasWaveKillers || this.hasOneWayValves) {
      for (let i = 0; i < count; i++) {
        const cell = list[i];
        const levels = colCount[cell];
        if (levels === 1) {
          this.updateColumnOutflows(cell, cell, dt, microSteps);
        } else {
          for (let level = 0; level < levels; level++) {
            this.updateColumnOutflows(cell, level * vs + cell, dt, microSteps);
          }
        }
      }
      return;
    }

    const fround = Math.fround;
    const stride = this.stride;
    const colFloor = this.colFloor;
    const colCeiling = this.colCeiling;
    const colWaterDepth = this.colWaterDepth;
    const colOverflow = this.colOverflow;
    const outSideTarget = this.outSideTarget;
    const outSideFlow = this.outSideFlow;
    const olLen = this.olLen;
    const blf = this.baseLevelFlows;
    const subFlowRetention = this.subFlowRetention;
    const subDt = this.subDt;
    const subFlowFactor = this.subFlowFactor;
    const isInterior = this.isInterior;
    const hotFlag = this.hotFlag;
    const maxColH = this.maxColumnHeight;
    const isManning = this.hydraulicsMode === 'manning';
    const subLossRate = 1.0 - subFlowRetention;

    for (let i = 0; i < count; i++) {
      const cell = list[i];
      const levels = colCount[cell];
      const n0 = cell - stride;
      const n1 = cell - 1;
      const n2 = cell + stride;
      const n3 = cell + 1;

      if (levels !== 1 || colCount[n0] !== 1 || colCount[n1] !== 1 || colCount[n2] !== 1 || colCount[n3] !== 1) {
        if (levels === 1) {
          this.updateColumnOutflows(cell, cell, dt, microSteps);
        } else {
          for (let level = 0; level < levels; level++) {
            this.updateColumnOutflows(cell, level * vs + cell, dt, microSteps);
          }
        }
        continue;
      }

      const oWd = colWaterDepth[cell];
      const oOvf = colOverflow[cell];
      const available = fround(oWd + oOvf);
      if (available === 0) continue;

      const of = colFloor[cell];
      const osurf = fround(of + oWd);
      const oovf = fround(oOvf * 8.0);
      const oHeadBase = fround(osurf + oovf);
      const oCeiling = colCeiling[cell];
      const physH = oWd > 0.03 ? oWd : 0.03;
      const effRet = isManning
        ? fround(1.0 - subLossRate * Math.min(12.0, Math.pow(0.65 / (oWd > 0.12 ? oWd : 0.12), 1.1)))
        : subFlowRetention;
      const borderEffD = fround(oWd + oovf);
      const borderOut = isManning
        ? fround(3.132 * Math.sqrt(borderEffD > 0.04 ? borderEffD : 0.04) * borderEffD)
        : fround(3.0 * borderEffD);
      const olC = olLen[cell];
      const b = cell * 4;

      let s0 = 0, s1 = 0, s2 = 0, s3 = 0;
      let is0 = 0, is1 = 0, is2 = 0, is3 = 0;
      let pt0 = 0, pt1 = 0, pt2 = 0, pt3 = 0;

      if (isInterior[n0] === 0) {
        if (borderOut > 0) { blf[b] = borderOut; s0 = borderOut; }
      } else if (colCeiling[n0] > of) {
        const tf = colFloor[n0];
        if (tf < osurf) {
          const tWd = colWaterDepth[n0];
          const tOvf = colOverflow[n0];
          const tsurf = fround(tf + tWd);
          let effTsurf = tsurf;
          const nInt = true;
          if (tOvf === 0 && tf < of - 1 && effTsurf < of - 1) {
            effTsurf = of - 1;
          }
          const tovf = fround(tOvf * 8.0);
          const diff = fround(oHeadBase - fround(effTsurf + tovf));
          let drive: number;
          if (oOvf === 0 && tOvf === 0 && colCeiling[n0] >= osurf && oCeiling >= tsurf) {
            drive = diff;
          } else if (diff > 0) {
            const headroom = fround(colCeiling[n0] - effTsurf);
            const E = fround(Math.max(diff < oovf ? diff : oovf, fround(diff - headroom)));
            drive = fround(fround(diff - E) + fround(E / 8.0));
          } else {
            const headroom = fround(oCeiling - osurf);
            const over = fround(-diff);
            const E = fround(Math.max(over < tovf ? over : tovf, fround(over - headroom)));
            drive = fround(fround(diff + E) - fround(E / 8.0));
          }
          const rawPrev = outSideTarget[b] === n0 ? outSideFlow[b] : (olC === 0 ? 0 : this.readPrevFlowList(cell, n0));
          pt0 = rawPrev;
          let prev = fround(rawPrev * effRet);
          if (prev > 0) {
            const edgeH = tf > of ? ((osurf - tf) > 0.03 ? (osurf - tf) : 0.03) : physH;
            const vPrev = prev / edgeH;
            const vLim = isManning ? 2.8 * Math.sqrt(Math.max(0.20, edgeH / 0.65)) : 2.8;
            if (vPrev > vLim) prev = fround(prev / (1 + 1.5 * (vPrev - vLim) * subDt));
          }
          if (of === tf) {
            const tTot = fround(tWd + tOvf);
            if (tTot < 0.0025) {
              const wWet = tTot * (1 / 0.0025);
              const wFlow = prev > 0 ? (prev >= 0.008 ? 1.0 : prev * (1 / 0.008)) : 0;
              const keep = wWet > wFlow ? wWet : wFlow;
              if (keep < 1.0) drive = fround(drive - fround(0.1 * (1.0 - keep)));
            }
          }
          const f = fround(prev + fround(subFlowFactor * drive));
          if (f > 0) { blf[b] = f; s0 = f; if (nInt) is0 = f; }
        }
      }

      if (isInterior[n1] === 0) {
        if (borderOut > 0) { blf[b + 1] = borderOut; s1 = borderOut; }
      } else if (colCeiling[n1] > of) {
        const tf = colFloor[n1];
        if (tf < osurf) {
          const tWd = colWaterDepth[n1];
          const tOvf = colOverflow[n1];
          const tsurf = fround(tf + tWd);
          let effTsurf = tsurf;
          const nInt = true;
          if (tOvf === 0 && tf < of - 1 && effTsurf < of - 1) {
            effTsurf = of - 1;
          }
          const tovf = fround(tOvf * 8.0);
          const diff = fround(oHeadBase - fround(effTsurf + tovf));
          let drive: number;
          if (oOvf === 0 && tOvf === 0 && colCeiling[n1] >= osurf && oCeiling >= tsurf) {
            drive = diff;
          } else if (diff > 0) {
            const headroom = fround(colCeiling[n1] - effTsurf);
            const E = fround(Math.max(diff < oovf ? diff : oovf, fround(diff - headroom)));
            drive = fround(fround(diff - E) + fround(E / 8.0));
          } else {
            const headroom = fround(oCeiling - osurf);
            const over = fround(-diff);
            const E = fround(Math.max(over < tovf ? over : tovf, fround(over - headroom)));
            drive = fround(fround(diff + E) - fround(E / 8.0));
          }
          const b1 = b + 1;
          const rawPrev = outSideTarget[b1] === n1 ? outSideFlow[b1] : (olC === 0 ? 0 : this.readPrevFlowList(cell, n1));
          pt1 = rawPrev;
          let prev = fround(rawPrev * effRet);
          if (prev > 0) {
            const edgeH = tf > of ? ((osurf - tf) > 0.03 ? (osurf - tf) : 0.03) : physH;
            const vPrev = prev / edgeH;
            const vLim = isManning ? 2.8 * Math.sqrt(Math.max(0.20, edgeH / 0.65)) : 2.8;
            if (vPrev > vLim) prev = fround(prev / (1 + 1.5 * (vPrev - vLim) * subDt));
          }
          if (of === tf) {
            const tTot = fround(tWd + tOvf);
            if (tTot < 0.0025) {
              const wWet = tTot * (1 / 0.0025);
              const wFlow = prev > 0 ? (prev >= 0.008 ? 1.0 : prev * (1 / 0.008)) : 0;
              const keep = wWet > wFlow ? wWet : wFlow;
              if (keep < 1.0) drive = fround(drive - fround(0.1 * (1.0 - keep)));
            }
          }
          const f = fround(prev + fround(subFlowFactor * drive));
          if (f > 0) { blf[b1] = f; s1 = f; if (nInt) is1 = f; }
        }
      }

      if (isInterior[n2] === 0) {
        if (borderOut > 0) { blf[b + 2] = borderOut; s2 = borderOut; }
      } else if (colCeiling[n2] > of) {
        const tf = colFloor[n2];
        if (tf < osurf) {
          const tWd = colWaterDepth[n2];
          const tOvf = colOverflow[n2];
          const tsurf = fround(tf + tWd);
          let effTsurf = tsurf;
          const nInt = true;
          if (tOvf === 0 && tf < of - 1 && effTsurf < of - 1) {
            effTsurf = of - 1;
          }
          const tovf = fround(tOvf * 8.0);
          const diff = fround(oHeadBase - fround(effTsurf + tovf));
          let drive: number;
          if (oOvf === 0 && tOvf === 0 && colCeiling[n2] >= osurf && oCeiling >= tsurf) {
            drive = diff;
          } else if (diff > 0) {
            const headroom = fround(colCeiling[n2] - effTsurf);
            const E = fround(Math.max(diff < oovf ? diff : oovf, fround(diff - headroom)));
            drive = fround(fround(diff - E) + fround(E / 8.0));
          } else {
            const headroom = fround(oCeiling - osurf);
            const over = fround(-diff);
            const E = fround(Math.max(over < tovf ? over : tovf, fround(over - headroom)));
            drive = fround(fround(diff + E) - fround(E / 8.0));
          }
          const b2 = b + 2;
          const rawPrev = outSideTarget[b2] === n2 ? outSideFlow[b2] : (olC === 0 ? 0 : this.readPrevFlowList(cell, n2));
          pt2 = rawPrev;
          let prev = fround(rawPrev * effRet);
          if (prev > 0) {
            const edgeH = tf > of ? ((osurf - tf) > 0.03 ? (osurf - tf) : 0.03) : physH;
            const vPrev = prev / edgeH;
            const vLim = isManning ? 2.8 * Math.sqrt(Math.max(0.20, edgeH / 0.65)) : 2.8;
            if (vPrev > vLim) prev = fround(prev / (1 + 1.5 * (vPrev - vLim) * subDt));
          }
          if (of === tf) {
            const tTot = fround(tWd + tOvf);
            if (tTot < 0.0025) {
              const wWet = tTot * (1 / 0.0025);
              const wFlow = prev > 0 ? (prev >= 0.008 ? 1.0 : prev * (1 / 0.008)) : 0;
              const keep = wWet > wFlow ? wWet : wFlow;
              if (keep < 1.0) drive = fround(drive - fround(0.1 * (1.0 - keep)));
            }
          }
          const f = fround(prev + fround(subFlowFactor * drive));
          if (f > 0) { blf[b2] = f; s2 = f; if (nInt) is2 = f; }
        }
      }

      if (isInterior[n3] === 0) {
        if (borderOut > 0) { blf[b + 3] = borderOut; s3 = borderOut; }
      } else if (colCeiling[n3] > of) {
        const tf = colFloor[n3];
        if (tf < osurf) {
          const tWd = colWaterDepth[n3];
          const tOvf = colOverflow[n3];
          const tsurf = fround(tf + tWd);
          let effTsurf = tsurf;
          const nInt = true;
          if (tOvf === 0 && tf < of - 1 && effTsurf < of - 1) {
            effTsurf = of - 1;
          }
          const tovf = fround(tOvf * 8.0);
          const diff = fround(oHeadBase - fround(effTsurf + tovf));
          let drive: number;
          if (oOvf === 0 && tOvf === 0 && colCeiling[n3] >= osurf && oCeiling >= tsurf) {
            drive = diff;
          } else if (diff > 0) {
            const headroom = fround(colCeiling[n3] - effTsurf);
            const E = fround(Math.max(diff < oovf ? diff : oovf, fround(diff - headroom)));
            drive = fround(fround(diff - E) + fround(E / 8.0));
          } else {
            const headroom = fround(oCeiling - osurf);
            const over = fround(-diff);
            const E = fround(Math.max(over < tovf ? over : tovf, fround(over - headroom)));
            drive = fround(fround(diff + E) - fround(E / 8.0));
          }
          const b3 = b + 3;
          const rawPrev = outSideTarget[b3] === n3 ? outSideFlow[b3] : (olC === 0 ? 0 : this.readPrevFlowList(cell, n3));
          pt3 = rawPrev;
          let prev = fround(rawPrev * effRet);
          if (prev > 0) {
            const edgeH = tf > of ? ((osurf - tf) > 0.03 ? (osurf - tf) : 0.03) : physH;
            const vPrev = prev / edgeH;
            const vLim = isManning ? 2.8 * Math.sqrt(Math.max(0.20, edgeH / 0.65)) : 2.8;
            if (vPrev > vLim) prev = fround(prev / (1 + 1.5 * (vPrev - vLim) * subDt));
          }
          if (of === tf) {
            const tTot = fround(tWd + tOvf);
            if (tTot < 0.0025) {
              const wWet = tTot * (1 / 0.0025);
              const wFlow = prev > 0 ? (prev >= 0.008 ? 1.0 : prev * (1 / 0.008)) : 0;
              const keep = wWet > wFlow ? wWet : wFlow;
              if (keep < 1.0) drive = fround(drive - fround(0.1 * (1.0 - keep)));
            }
          }
          const f = fround(prev + fround(subFlowFactor * drive));
          if (f > 0) { blf[b3] = f; s3 = f; if (nInt) is3 = f; }
        }
      }

      const sum = fround(fround(s0 + s2) + fround(s1 + s3));
      if (sum === 0) continue;
      const interiorSum = fround(fround(is0 + is2) + fround(is1 + is3));
      const prevTotal = (pt0 + pt2) + (pt1 + pt3);
      const need = fround(sum * dt);
      const scale = fround(available / need);
      const effSum = available >= 0.8 ? sum : interiorSum;
      if (effSum > 0) {
        const macroRatio = (effSum * dt * microSteps) / available;
        const canTrigger = available >= 0.12
          || ((oOvf > 0 || oCeiling < maxColH) && available >= 0.03);
        const keepHot = hotFlag[cell] === 1
          && (available >= 0.10 || ((oOvf > 0 || oCeiling < maxColH) && available >= 0.025));
        const thresh = keepHot ? 0.78 : 0.96;
        if (macroRatio > thresh && (canTrigger || keepHot)) {
          this.markHotTrigger(cell);
          if (macroRatio > this.maxCflRatio) this.maxCflRatio = macroRatio;
        }
      }
      if (!(scale < 1.0)) continue;
      blf[b] = fround(blf[b] * scale);
      blf[b + 1] = fround(blf[b + 1] * scale);
      blf[b + 2] = fround(blf[b + 2] * scale);
      blf[b + 3] = fround(blf[b + 3] * scale);
    }
  }

  private updateColumnOutflows(index: number, index3D: number, dt: number, macroMult = 1): void {
    const fround = Math.fround;
    const available = fround(this.colWaterDepth[index3D] + this.colOverflow[index3D]);
    if (available === 0) return;

    const vs = this.verticalStride, cc = this.cellCount;
    const colCount = this.colCount;
    const colFloor = this.colFloor;
    const colCeiling = this.colCeiling;
    const colWaterDepth = this.colWaterDepth;
    const colOverflow = this.colOverflow;
    const outSideTarget = this.outSideTarget;
    const outSideFlow = this.outSideFlow;
    const blf = this.baseLevelFlows;

    const of = colFloor[index3D];
    const oWd = colWaterDepth[index3D];
    const oOvf = colOverflow[index3D];
    const F = 8.0; // F32(K_OVERFLOWPRESSUREFACTOR)
    const osurf = fround(of + oWd);
    const oceil = Math.ceil(osurf) | 0;
    const oovf = fround(oOvf * F);
    const oHeadBase = fround(osurf + oovf);
    const oCeiling = colCeiling[index3D];

    const hasDirLimits = this.hasDirLimits;
    const hasInflowLimits = this.hasInflowLimits;
    const hasHeightLimits = this.hasHeightLimits;
    const hasUndershot = this.hasUndershotLimits;
    const hasWaveKillers = this.hasWaveKillers;
    const hasOneWay = this.hasOneWayValves;
    const oLim = hasDirLimits ? this.limitedDirections[index3D] : 0;

    const subFlowRetention = this.subFlowRetention;
    const subDt = this.subDt;
    const subFlowFactor = this.subFlowFactor;
    const subHardDamRetention = this.subHardDamRetention;
    const subHardDamDecrease = this.subHardDamDecrease;

    let sum = 0;
    let interiorSum = 0;
    let prevTotal = 0;
    const dfBefore = this.dfCursor;
    const offsets = this.dirOffsets;
    const olLen = this.olLen;
    const cellHasInflowArr = this.cellHasInflowLimit;
    const cellHasHLArr = this.cellHasHeightLimit;
    const cellHasUndershotArr = this.cellHasUndershot;
    const cellHasWKArr = this.cellHasWaveKiller;
    const cellHasOWArr = this.cellHasOneWay;
    const oHasUndershot = hasUndershot && cellHasUndershotArr[index] !== 0;
    const oHasWK = hasWaveKillers && cellHasWKArr[index] !== 0;
    const oHasOW = hasOneWay && cellHasOWArr[index] !== 0;
    const limitedDirs = this.limitedDirections;
    const colOldWD = this.colOldWaterDepth;
    const inflowLimits = this.inflowLimits;
    const inflowLen = inflowLimits.length;
    const isInterior = this.isInterior;
    const hotFlag = this.hotFlag;
    const maxColH = this.maxColumnHeight;
    const isManning = this.hydraulicsMode === 'manning';
    const effRet = isManning
      ? fround(1.0 - (1.0 - subFlowRetention) * Math.min(12.0, Math.pow(0.65 / (oWd > 0.12 ? oWd : 0.12), 1.1)))
      : subFlowRetention;
    const borderEffD = fround(oWd + oovf);
    const borderOut = isManning
      ? fround(3.132 * Math.sqrt(borderEffD > 0.04 ? borderEffD : 0.04) * borderEffD)
      : fround(3.0 * borderEffD);

    for (let side = 0; side < 4; side++) {
      const offset = offsets[side];
      if (hasDirLimits && !(oLim === 0 || oLim === offset || oLim === -offset)) continue;
      const nCell = index + offset;
      const nCount = colCount[nCell];
      const cellHasInflow = hasInflowLimits && cellHasInflowArr[nCell] !== 0;
      const cellHasHL = hasHeightLimits && cellHasHLArr[nCell] !== 0;
      const tHasOW = hasOneWay && cellHasOWArr[nCell] !== 0;
      const nInt = isInterior[nCell] !== 0;

      if (!nInt) {
        if (oHasOW) {
          const oDir = this.scanOneWay(index, of, oCeiling);
          if (oDir !== 0 && offset !== oDir) continue;
        }
        if (borderOut > 0) {
          if (index === index3D) blf[index * 4 + side] = borderOut;
          else this.addDirectedFlow(index, borderOut, nCell, index3D);
          sum = fround(sum + borderOut);
        }
        continue;
      }

      for (let k = 0; k < nCount; k++) {
        const tSlot = k === 0 ? nCell : nCell + k * vs;
        if (colCeiling[tSlot] <= of) continue;
        const tf = colFloor[tSlot];
        if (tf >= osurf) break;

        if (hasDirLimits) {
          const tLim = limitedDirs[tSlot];
          if (!(tLim === 0 || tLim === offset)) continue;
        }
        if (oHasOW || tHasOW) {
          const owFloor = of > tf ? of : tf;
          const owCeil = oCeiling < colCeiling[tSlot] ? oCeiling : colCeiling[tSlot];
          if (oHasOW) {
            const oDir = this.scanOneWay(index, owFloor, owCeil);
            if (oDir !== 0 && offset !== oDir) continue;
          }
          if (tHasOW) {
            const tDir = this.scanOneWay(nCell, owFloor, owCeil);
            if (tDir !== 0 && offset !== tDir) continue;
          }
        }

        const tWd = colWaterDepth[tSlot];
        const tOvf = colOverflow[tSlot];
        const tsurf = fround(tf + tWd);
        let effTsurf = tsurf;
        if (tOvf === 0 && tf < of - 1 && effTsurf < of - 1) {
          effTsurf = of - 1;
        }
        const tovf = fround(tOvf * F);
        const diff = fround(oHeadBase - fround(effTsurf + tovf));

        let drive: number;
        if (diff > 0) {
          const headroom = fround(colCeiling[tSlot] - effTsurf);
          const min1 = diff < oovf ? diff : oovf;
          const sub1 = fround(diff - headroom);
          const E = fround(Math.max(min1, sub1));
          drive = fround(fround(diff - E) + fround(E / F));
        } else {
          const headroom = fround(oCeiling - osurf);
          const over = fround(-diff);
          const min1 = over < tovf ? over : tovf;
          const sub1 = fround(over - headroom);
          const E = fround(Math.max(min1, sub1));
          drive = fround(fround(diff + E) - fround(E / F));
        }

        const bSide = index3D * 4 + side;
        const rawPrev = outSideTarget[bSide] === tSlot
          ? outSideFlow[bSide]
          : (olLen[index3D] === 0 ? 0 : this.readPrevFlowList(index3D, tSlot));
        prevTotal += rawPrev;
        let prev = fround(rawPrev * effRet);
        if (prev > 0) {
          const physH = oWd > 0.03 ? oWd : 0.03;
          const edgeH = tf > of ? ((osurf - tf) > 0.03 ? (osurf - tf) : 0.03) : physH;
          const vPrev = prev / edgeH;
          const vLim = isManning ? 2.8 * Math.sqrt(Math.max(0.20, edgeH / 0.65)) : 2.8;
          if (vPrev > vLim) {
            prev = fround(prev / (1 + 1.5 * (vPrev - vLim) * subDt));
          }
        }

        let f: number;
        const maxFloor = of > tf ? of : tf;
        const minCeil = oCeiling < colCeiling[tSlot] ? oCeiling : colCeiling[tSlot];

        // Wave-Killer evaluation across shared open column:
        // - Floating (mode=2): non-blocking surface-tracking wave & slosh attenuator
        // - Sunken (mode=1): stackable porous semi-blockage driven by head pressure & speed resistance
        let wkFloatDamp = 0;
        let wkLinked = 0;
        let wkSunkenCov = 0;
        let wkSunkenPerm = 0.22;
        let wkSunkenDamp = 0;
        const edgeSurf = osurf > effTsurf ? osurf : effTsurf;
        if (hasWaveKillers && (oHasWK || cellHasWKArr[nCell] !== 0)) {
          this.scanWaveKillerEdge(
            index,
            oHasWK ? 1 : 0,
            nCell,
            cellHasWKArr[nCell] !== 0 ? 1 : 0,
            maxFloor,
            minCeil,
            edgeSurf
          );
          wkFloatDamp = this._tmpWkFloatDamp;
          wkLinked = this._tmpWkLinked;
          wkSunkenCov = this._tmpWkSunkenCov;
          wkSunkenPerm = this._tmpWkSunkenPerm;
          wkSunkenDamp = this._tmpWkSunkenDamp;
          if (wkFloatDamp > 0) {
            const dtScale = subDt < 0.3 ? subDt / 0.3 : 1.0;
            // Bounded symmetric surface dashpot on AC vertical rate (zero in steady flow, no Nyquist blowup)
            if (oOvf === 0 && tOvf === 0 && oWd >= 0.08 && tWd >= 0.08) {
              const invRate = subDt > 0.025 ? (0.3 / subDt) : 12.0;
              const dO = (oWd - colOldWD[index3D]) * invRate;
              const dT = (tWd - colOldWD[tSlot]) * invRate;
              const rawDash = (dO - dT) * (wkLinked ? 0.14 : 0.09) * wkFloatDamp;
              const maxDash = 0.08;
              const dash = rawDash > maxDash ? maxDash : (rawDash < -maxDash ? -maxDash : rawDash);
              drive = fround(drive + dash);
            }
            if (prev > 0) {
              const revSide = (side + 2) & 3;
              const revB = tSlot * 4 + revSide;
              const revPrev = outSideTarget[revB] === index3D
                ? outSideFlow[revB]
                : (olLen[tSlot] === 0 ? 0 : this.readPrevFlowList(tSlot, index3D));

              if (revPrev > 0.001) {
                const sloshRate = (wkLinked ? 0.90 : 0.45) * wkFloatDamp * dtScale;
                const opposing = revPrev < prev ? revPrev : prev;
                prev = fround(prev - opposing * sloshRate);
                if (prev < 0) prev = 0;
              }
              if (this.wkEdgeMeanFlow && outSideTarget[bSide] === tSlot && oOvf === 0 && tOvf === 0 && oWd >= 0.08) {
                const meanF = this.wkEdgeMeanFlow[bSide];
                if (meanF > 0.002) {
                  const ac = prev - meanF;
                  const acRate = (wkLinked ? 0.72 : 0.45) * wkFloatDamp * dtScale;
                  let relaxed = prev - ac * acRate;
                  const maxTroughBoost = prev + available * 0.45;
                  if (relaxed > maxTroughBoost) relaxed = maxTroughBoost;
                  prev = fround(relaxed > 0 ? relaxed : 0);
                }
              }
              if (drive < -0.015 && oOvf === 0 && tOvf === 0) {
                const tRise = tWd - colOldWD[tSlot];
                if (tRise > 0.005) {
                  const effH = oWd > 0.10 ? oWd : 0.10;
                  const vEdge = prev / effH;
                  if (vEdge < 1.35) {
                    const riseFactor = tRise >= 0.05 ? 1.0 : (tRise - 0.005) / 0.045;
                    const advFactor = (-drive - 0.015) >= 0.06 ? 1.0 : (-drive - 0.015) / 0.06;
                    const subcritFactor = vEdge < 0.7 ? 1.0 : (1.35 - vEdge) / 0.65;
                    const damp = (wkLinked ? 0.22 : 0.14) * wkFloatDamp * riseFactor * advFactor * subcritFactor * dtScale;
                    prev = fround(prev * (1.0 - damp));
                  }
                }
              }
            }
          }
        }

        // Open-Bottom Floodgate (undershot sluice) check on both target & origin cells
        let uOpen = -1;
        let uGateZ = 0;
        if (hasUndershot && (oHasUndershot || cellHasUndershotArr[nCell] !== 0)) {
          if (cellHasUndershotArr[nCell] !== 0) {
            const uT = this.scanUndershot(nCell, maxFloor, minCeil);
            if (uT >= 0) { uOpen = uT; uGateZ = this._tmpGateZ; }
          }
          if (oHasUndershot) {
            const uO = this.scanUndershot(index, maxFloor, minCeil);
            if (uO >= 0 && (uOpen < 0 || uO < uOpen)) { uOpen = uO; uGateZ = this._tmpGateZ; }
          }
        }

        const limit = cellHasHL
          ? this.getHeightLimit(tSlot, tf, maxFloor, oceil)
          : -F32_MAX;

        if (uOpen >= 0) {
          const gateGapTop = fround(uGateZ + uOpen);
          const gateTop = uGateZ + 1.0;
          if (!(oHeadBase > gateGapTop) && !(effTsurf > gateGapTop)) {
            // Shallow flow stays completely beneath the suspended gate leaf
            if (limit >= 0) {
              prev = fround(prev * subHardDamRetention);
              const excess = fround(oHeadBase - tf);
              if (!(excess < limit)) {
                const above = fround(excess - limit);
                if (above < K_SOFTDAMOFFSET && drive > 0) {
                  drive = fround(drive * fround(above / 0.1));
                }
                f = fround(prev + fround(subFlowFactor * drive));
              } else {
                const rawClose = fround(fround(limit - excess) / 0.1);
                const closeness = rawClose > 0 ? (rawClose < 1 ? rawClose : 1) : 0;
                const rise = fround(osurf - fround(of + colOldWD[index3D]));
                const rawSmooth = fround(1 - fround(rise * 2.25));
                const smoothing = rawSmooth < 0.5 ? 0.5 : (rawSmooth > 2.0 ? 2.0 : rawSmooth);
                const rawProd = fround(closeness * smoothing);
                const clampProd = rawProd > 0 ? (rawProd < 1 ? rawProd : 1) : 0;
                f = fround(prev - fround(subHardDamDecrease * clampProd));
              }
            } else {
              if (of === tf) {
                const tTot = fround(tWd + tOvf);
                if (tTot < 0.0025) {
                  const wWet = tTot * (1 / 0.0025);
                  const wFlow = prev > 0 ? (prev >= 0.008 ? 1.0 : prev * (1 / 0.008)) : 0;
                  const keep = wWet > wFlow ? wWet : wFlow;
                  if (keep < 1.0) drive = fround(drive - fround(0.1 * (1.0 - keep)));
                }
              }
              f = fround(prev + fround(subFlowFactor * drive));
            }
          } else {
            // Orifice flow underneath the sluice plate [uGateZ + uOpen, uGateZ + 1.0)
            let fOrifice = 0;
            if (uOpen > 0.001) {
              const prevOrif = fround(prev * (0.65 + 0.35 * uOpen));
              const cand = fround(prevOrif + fround(subFlowFactor * drive));
              if (cand > 0) {
                const dh = fround(oHeadBase - effTsurf);
                if (dh > 0) {
                  const vOrif = Math.min(6.0, 2.85 * Math.sqrt(dh > 8.0 ? 8.0 : dh));
                  const qCap = fround(uOpen * vOrif);
                  fOrifice = cand < qCap ? cand : qCap;
                } else {
                  fOrifice = fround(cand * uOpen * 0.5);
                }
              }
            }
            // Overtop spillover above uGateZ + 1.0 if top of gate has open space (no wall/block stacked on top)
            let fOvertop = 0;
            if (oHeadBase > gateTop && minCeil > gateTop) {
              const blockedAbove = (cellHasUndershotArr[nCell] !== 0 && this.scanUndershot(nCell, uGateZ + 1, minCeil) >= 0)
                || (oHasUndershot && this.scanUndershot(index, uGateZ + 1, minCeil) >= 0);
              if (!blockedAbove) {
                const aboveTop = fround(oHeadBase - gateTop);
                const overHead = aboveTop < drive ? aboveTop : drive;
                if (overHead > 0) {
                  let effOver = overHead;
                  if (aboveTop < K_SOFTDAMOFFSET) {
                    effOver = fround(effOver * fround(aboveTop / 0.1));
                  }
                  fOvertop = fround(subFlowFactor * effOver);
                }
              }
            }
            f = fround(fOrifice + fOvertop);
          }
        } else if (limit >= 0) {
          prev = fround(prev * subHardDamRetention);
          const excess = fround(oHeadBase - tf);
          if (!(excess < limit)) {
            const above = fround(excess - limit);
            if (above < K_SOFTDAMOFFSET && drive > 0) {
              drive = fround(drive * fround(above / 0.1));
            }
            f = fround(prev + fround(subFlowFactor * drive));
          } else {
            const rawClose = fround(fround(limit - excess) / 0.1);
            const closeness = rawClose > 0 ? (rawClose < 1 ? rawClose : 1) : 0;
            const rise = fround(osurf - fround(of + colOldWD[index3D]));
            const rawSmooth = fround(1 - fround(rise * 2.25));
            const smoothing = rawSmooth < 0.5 ? 0.5 : (rawSmooth > 2.0 ? 2.0 : rawSmooth);
            const rawProd = fround(closeness * smoothing);
            const clampProd = rawProd > 0 ? (rawProd < 1 ? rawProd : 1) : 0;
            f = fround(prev - fround(subHardDamDecrease * clampProd));
          }
        } else {
          if (of === tf) {
            const tTot = fround(tWd + tOvf);
            if (tTot < 0.0025) {
              const wWet = tTot * (1 / 0.0025);
              const wFlow = prev > 0 ? (prev >= 0.008 ? 1.0 : prev * (1 / 0.008)) : 0;
              const keep = wWet > wFlow ? wWet : wFlow;
              if (keep < 1.0) drive = fround(drive - fround(0.1 * (1.0 - keep)));
            }
          }
          f = fround(prev + fround(subFlowFactor * drive));
        }

        if (wkSunkenCov > 0 && f > 0) {
          const waterH = edgeSurf - maxFloor > 0.05 ? edgeSurf - maxFloor : 0.05;
          const dh = Math.abs(oHeadBase - fround(effTsurf + tovf));
          const levelPressure = 0.35 + waterH * 0.25 < 1.35 ? 0.35 + waterH * 0.25 : 1.35;
          const headDrive = dh <= 0.25 ? dh * 1.4 : 0.35 + 1.15 * Math.sqrt(dh - 0.25);
          const hCol = waterH < 2.5 ? waterH : 2.5;
          const qCap = wkSunkenPerm * levelPressure * hCol * headDrive;
          const vIn = Math.abs(prev) / (waterH > 0.2 ? waterH : 0.2);
          const speedResist = 1.0 / (1.0 + (1.6 + 2.8 * wkSunkenDamp) * vIn);
          const posDrive = drive > 0 ? drive : 0;
          const candPorous = fround(
            prev * (0.28 + 0.48 * wkSunkenPerm) * speedResist +
            subFlowFactor * posDrive * (0.12 + 0.88 * wkSunkenPerm) * speedResist
          );
          const pressureCap = qCap * speedResist + subFlowFactor * posDrive * wkSunkenPerm * 0.35;
          const rawPorous = candPorous < pressureCap ? candPorous : pressureCap;
          const fPorous = rawPorous > 0 ? rawPorous : 0;
          f = fround(f * (1.0 - wkSunkenCov) + fPorous * wkSunkenCov);
        }

        if (!(f > 0)) continue;
        if (cellHasInflow) {
          const infIdx = tf * cc + nCell;
          if (infIdx < inflowLen) {
            const lim = inflowLimits[infIdx];
            if (f > lim) f = lim;
          }
        }
        if (index === index3D && k === 0) blf[index * 4 + side] = f;
        else this.addDirectedFlow(index, f, tSlot, index3D);
        sum = fround(sum + f);
        if (nInt) interiorSum = fround(interiorSum + f);
      }
    }

    if (sum === 0) return;
    const need = fround(sum * dt);
    const scale = fround(available / need);
    const effSum = available >= 0.8 ? sum : interiorSum;
    if (effSum > 0) {
      const macroRatio = (effSum * dt * macroMult) / available;
      const canTrigger = available >= 0.12
        || ((oOvf > 0 || oCeiling < maxColH) && available >= 0.03);
      const keepHot = hotFlag[index] === 1
        && (available >= 0.10 || ((oOvf > 0 || oCeiling < maxColH) && available >= 0.025));
      const thresh = keepHot ? 0.78 : 0.96;
      if (macroRatio > thresh && (canTrigger || keepHot)) {
        this.markHotTrigger(index);
        if (macroRatio > this.maxCflRatio) this.maxCflRatio = macroRatio;
      }
    }
    if (!(scale < 1.0)) return;
    if (index === index3D) {
      const b = index * 4;
      blf[b] = fround(blf[b] * scale);
      blf[b + 1] = fround(blf[b + 1] * scale);
      blf[b + 2] = fround(blf[b + 2] * scale);
      blf[b + 3] = fround(blf[b + 3] * scale);
    }
    for (let i = dfBefore; i < this.dfCursor; i++) {
      this.dfFlow[i] = fround(this.dfFlow[i] * scale);
    }
  }

  private getHeightLimit(targetSlot: number, tf: number, maxFloor: number, oceil: number): number {
    const cell = targetSlot % this.verticalStride, cc = this.cellCount;
    const hl = this.heightLimits, maxIdx = hl.length;
    let best = -F32_MAX;
    for (let z = maxFloor; z < oceil; z++) {
      const idx = z * cc + cell;
      if (idx >= maxIdx) break;
      const v = hl[idx];
      if (v >= 0) {
        const rel = (z - tf) + v;
        if (rel > best) best = rel;
      }
    }
    return best;
  }

  private scanUndershot(cell: number, bandFloor: number, bandCeil: number): number {
    const cc = this.cellCount;
    const ul = this.undershotLimits;
    const maxIdx = ul.length;
    const endZ = bandCeil < this.mapHeight + 2 ? bandCeil : this.mapHeight + 2;
    let minOpen = 2.0;
    let found = false;
    let foundZ = bandFloor;
    for (let z = bandFloor; z < endZ; z++) {
      const idx = z * cc + cell;
      if (idx >= maxIdx) break;
      const v = ul[idx];
      if (v >= 0 && v < minOpen) {
        minOpen = v;
        foundZ = z;
        found = true;
      }
    }
    if (found) {
      this._tmpGateZ = foundZ;
      return minOpen;
    }
    return -1;
  }

  private scanWaveKillerCell(cell: number, bandFloor: number, bandCeil: number, surfZ: number): void {
    const cc = this.cellCount;
    const wk = this.waveKillerDamping;
    const wkm = this.waveKillerMode;
    const wkp = this.waveKillerPermeability;
    const wkl = this.waveKillerLinked;
    const maxIdx = wk.length;
    const endZ = bandCeil < this.mapHeight + 2 ? bandCeil : this.mapHeight + 2;
    const waterH = surfZ - bandFloor > 0.02 ? surfZ - bandFloor : 0.02;

    let floatDamp = 0;
    let linked = 0;
    let sunkenBlockedH = 0;
    let sunkenDamp = 0;
    let sunkenPerm = 0.8;

    for (let z = bandFloor; z < endZ; z++) {
      const idx = z * cc + cell;
      if (idx >= maxIdx) break;
      const mode = wkm[idx];
      if (mode === 0) continue;
      const damp = wk[idx];
      if (!(damp > 0)) continue;

      if (mode === 2) {
        if (waterH >= 0.05 && surfZ >= z - 0.12) {
          const hRamp = waterH >= 0.10 ? 1.0 : (waterH - 0.05) * 20.0;
          const zRamp = surfZ >= z + 0.06 ? 1.0 : (surfZ - (z - 0.12)) / 0.18;
          const effDamp = damp * hRamp * zRamp;
          if (effDamp > floatDamp) floatDamp = effDamp;
          if (wkl[idx] !== 0 && zRamp > 0.25) linked = 1;
        }
      } else if (mode === 1) {
        const ovLo = z > bandFloor ? z : bandFloor;
        const ovHi = (z + 1) < surfZ ? (z + 1) : surfZ;
        if (ovHi > ovLo) {
          sunkenBlockedH += ovHi - ovLo;
          if (damp > sunkenDamp) sunkenDamp = damp;
          const p = wkp[idx];
          if (p < sunkenPerm) sunkenPerm = p;
        }
      }
    }

    const cov = sunkenBlockedH / waterH;
    this._tmpWkFloatDamp = floatDamp;
    this._tmpWkLinked = linked;
    this._tmpWkSunkenCov = cov > 1 ? 1 : cov;
    this._tmpWkSunkenDamp = sunkenDamp;
    this._tmpWkSunkenPerm = sunkenBlockedH > 0 ? sunkenPerm : 0.22;
  }

  private scanWaveKillerEdge(
    oCell: number,
    oHas: number,
    tCell: number,
    tHas: number,
    bandFloor: number,
    bandCeil: number,
    surfZ: number
  ): void {
    const cc = this.cellCount;
    const wk = this.waveKillerDamping;
    const wkm = this.waveKillerMode;
    const wkp = this.waveKillerPermeability;
    const wkl = this.waveKillerLinked;
    const maxIdx = wk.length;
    const endZ = bandCeil < this.mapHeight + 2 ? bandCeil : this.mapHeight + 2;
    const waterH = surfZ - bandFloor > 0.02 ? surfZ - bandFloor : 0.02;

    let floatDamp = 0;
    let linked = 0;
    let sunkenBlockedH = 0;
    let sunkenDamp = 0;
    let sunkenPerm = 0.8;

    for (let z = bandFloor; z < endZ; z++) {
      const zOff = z * cc;
      if (zOff + oCell >= maxIdx || zOff + tCell >= maxIdx) break;

      const mO = oHas ? wkm[zOff + oCell] : 0;
      const mT = tHas ? wkm[zOff + tCell] : 0;
      if (mO === 0 && mT === 0) continue;

      if (waterH >= 0.05 && surfZ >= z - 0.12) {
        const hRamp = waterH >= 0.10 ? 1.0 : (waterH - 0.05) * 20.0;
        const zRamp = surfZ >= z + 0.06 ? 1.0 : (surfZ - (z - 0.12)) / 0.18;
        const ramp = hRamp * zRamp;
        if (mO === 2) {
          const d = wk[zOff + oCell] * ramp;
          if (d > floatDamp) floatDamp = d;
          if (wkl[zOff + oCell] !== 0 && zRamp > 0.25) linked = 1;
        }
        if (mT === 2) {
          const d = wk[zOff + tCell] * ramp;
          if (d > floatDamp) floatDamp = d;
          if (wkl[zOff + tCell] !== 0 && zRamp > 0.25) linked = 1;
        }
      }

      if (mO === 1 || mT === 1) {
        const ovLo = z > bandFloor ? z : bandFloor;
        const ovHi = (z + 1) < surfZ ? (z + 1) : surfZ;
        if (ovHi > ovLo) {
          sunkenBlockedH += ovHi - ovLo;
          if (mO === 1) {
            const d = wk[zOff + oCell];
            if (d > sunkenDamp) sunkenDamp = d;
            const p = wkp[zOff + oCell];
            if (p < sunkenPerm) sunkenPerm = p;
          }
          if (mT === 1) {
            const d = wk[zOff + tCell];
            if (d > sunkenDamp) sunkenDamp = d;
            const p = wkp[zOff + tCell];
            if (p < sunkenPerm) sunkenPerm = p;
          }
        }
      }
    }

    const cov = sunkenBlockedH / waterH;
    this._tmpWkFloatDamp = floatDamp;
    this._tmpWkLinked = linked;
    this._tmpWkSunkenCov = cov > 1 ? 1 : cov;
    this._tmpWkSunkenDamp = sunkenDamp;
    this._tmpWkSunkenPerm = sunkenBlockedH > 0 ? sunkenPerm : 0.22;
  }

  private rebuildWaveKillerLinks(): void {
    this.waveKillerLinked.fill(0);
    if (!this.hasWaveKillers) {
      this.wkActiveCount = 0;
      return;
    }
    const cc = this.cellCount;
    const stride = this.stride;
    const maxZ = this.mapHeight + 2;
    const wk = this.waveKillerDamping;
    const wkm = this.waveKillerMode;
    const wkl = this.waveKillerLinked;
    const cellHasWK = this.cellHasWaveKiller;
    const isInt = this.isInterior;
    let count = 0;

    for (let y = 0; y < this.mapY; y++) {
      const rowBase = (y + 1) * stride + 1;
      for (let x = 0; x < this.mapX; x++) {
        const cell = rowBase + x;
        if (!isInt[cell] || cellHasWK[cell] === 0) continue;
        let hasFloating = false;
        const n0 = cell - stride, n1 = cell - 1, n2 = cell + stride, n3 = cell + 1;
        for (let z = 0; z < maxZ; z++) {
          const zOff = z * cc;
          if (wkm[zOff + cell] !== 2 || !(wk[zOff + cell] > 0)) continue;
          hasFloating = true;
          const zLo = z > 0 ? z - 1 : 0;
          const zHi = z + 1 < maxZ ? z + 1 : maxZ - 1;
          let linkedHere = false;
          for (let nz = zLo; nz <= zHi && !linkedHere; nz++) {
            const nzOff = nz * cc;
            if ((isInt[n0] && wkm[nzOff + n0] === 2 && wk[nzOff + n0] > 0)
             || (isInt[n1] && wkm[nzOff + n1] === 2 && wk[nzOff + n1] > 0)
             || (isInt[n2] && wkm[nzOff + n2] === 2 && wk[nzOff + n2] > 0)
             || (isInt[n3] && wkm[nzOff + n3] === 2 && wk[nzOff + n3] > 0)) {
              linkedHere = true;
            }
          }
          if (linkedHere) {
            wkl[zOff + cell] = 1;
          }
        }
        if (hasFloating) {
          this.wkActiveCells[count++] = cell;
        }
      }
    }
    this.wkActiveCount = count;
    if (count > 0 && !this.wkEdgeMeanFlow) {
      this.wkEdgeMeanFlow = new Float32Array(this.slots * 4);
    }
  }

  private applyWaveKillerSurfaceCancel(): void {
    const wkCount = this.wkActiveCount;
    if (wkCount === 0) return;
    const fround = Math.fround;
    const stride = this.stride;
    const vs = this.verticalStride;
    const isInt = this.isInterior;
    const cellHasWK = this.cellHasWaveKiller;
    const colCount = this.colCount;
    const colFloor = this.colFloor;
    const colCeiling = this.colCeiling;
    const colWaterDepth = this.colWaterDepth;
    const colOverflow = this.colOverflow;
    const list = this.wkActiveCells;
    const outSideFlow = this.outSideFlow;
    const outSideTarget = this.outSideTarget;

    for (let i = 0; i < wkCount; i++) {
      const cellA = list[i];
      const nA = colCount[cellA];
      if (nA === 0) continue;

      for (let dir = 0; dir < 2; dir++) {
        const cellB = dir === 0 ? cellA + 1 : cellA + stride;
        if (!isInt[cellB] || cellHasWK[cellB] === 0) continue;
        const nB = colCount[cellB];
        if (nB === 0) continue;

        for (let ka = 0; ka < nA; ka++) {
          const slotA = ka === 0 ? cellA : cellA + ka * vs;
          const dA = colWaterDepth[slotA];
          if (!(dA >= 0.08) || colOverflow[slotA] > 0) continue;
          const fA = colFloor[slotA];
          const cA = colCeiling[slotA];

          for (let kb = 0; kb < nB; kb++) {
            const slotB = kb === 0 ? cellB : cellB + kb * vs;
            if (colFloor[slotB] !== fA) continue;
            const dB = colWaterDepth[slotB];
            if (!(dB >= 0.08) || colOverflow[slotB] > 0) continue;

            const minC = cA < colCeiling[slotB] ? cA : colCeiling[slotB];
            this.scanWaveKillerCell(cellA, fA, minC, fA + dA);
            const dampA = this._tmpWkFloatDamp;
            if (!(dampA > 0)) continue;
            this.scanWaveKillerCell(cellB, fA, minC, fA + dB);
            const dampB = this._tmpWkFloatDamp;
            if (!(dampB > 0)) continue;

            const bA = slotA * 4;
            const bB = slotB * 4;
            let fAB = 0, fBA = 0;
            for (let s = 0; s < 4; s++) {
              if (outSideTarget[bA + s] === slotB) fAB += outSideFlow[bA + s];
              if (outSideTarget[bB + s] === slotA) fBA += outSideFlow[bB + s];
            }
            if (!(fAB > 0.001 && fBA > 0.001)) continue;

            const minDamp = dampA < dampB ? dampA : dampB;
            // Cancel ONLY bidirectional opposing slosh without altering colWaterDepth out-of-band
            const opp = (fAB < fBA ? fAB : fBA) * 0.80 * minDamp;
            const scaleA = fAB > 0 ? Math.max(0, (fAB - opp) / fAB) : 1;
            const scaleB = fBA > 0 ? Math.max(0, (fBA - opp) / fBA) : 1;
            for (let s = 0; s < 4; s++) {
              if (outSideTarget[bA + s] === slotB) outSideFlow[bA + s] = fround(outSideFlow[bA + s] * scaleA);
              if (outSideTarget[bB + s] === slotA) outSideFlow[bB + s] = fround(outSideFlow[bB + s] * scaleB);
            }
          }
        }
      }
    }
  }

  private updateWaveAmplitudes(): void {
    const fround = Math.fround;
    const vs = this.verticalStride;
    const isInt = this.isInterior;
    const colCount = this.colCount;
    const colFloor = this.colFloor;
    const colCeiling = this.colCeiling;
    const colWaterDepth = this.colWaterDepth;
    const colOverflow = this.colOverflow;
    const colWaveAmp = this.colWaveAmp;
    const colWaveNext = this.colWaveNext;
    const prevMacroDepth = this.prevMacroDepth;

    const hasWK = this.hasWaveKillers;
    const cellHasWK = this.cellHasWaveKiller;
    const dirtyTiles = this.dirtyRenderTiles;
    const cellToRTile = this.cellToRTile;
    const offsets = this.dirOffsets;

    if (this.waveCandGen >= 0x7ffffff0) {
      this.waveCandStamp.fill(0);
      this.waveCandGen = 1;
    }
    const gen = ++this.waveCandGen;
    const stamp = this.waveCandStamp;
    const cand = this.waveCandCells;
    let candCount = 0;

    // 1. Existing wavy cells + 4 neighbors (so surface ripples propagate smoothly across calm water)
    const prevWaveCount = this.waveActiveCount;
    const prevWaveList = this.waveActiveCells;
    for (let i = 0; i < prevWaveCount; i++) {
      const c = prevWaveList[i];
      if (!isInt[c]) continue;
      if (stamp[c] !== gen) { stamp[c] = gen; cand[candCount++] = c; }
      for (let d = 0; d < 4; d++) {
        const nc = c + offsets[d];
        if (isInt[nc] && stamp[nc] !== gen) { stamp[nc] = gen; cand[candCount++] = nc; }
      }
    }

    // 2. Currently active solver cells
    const ac = this.activeCount;
    const aList = this.activeCells;
    for (let i = 0; i < ac; i++) {
      const c = aList[i];
      if (isInt[c] && stamp[c] !== gen) { stamp[c] = gen; cand[candCount++] = c; }
    }

    let nextWaveCount = 0;
    const nextWaveList = this.waveActiveCells;

    const outSideTarget = this.outSideTarget;
    const outSideFlow = this.outSideFlow;
    const olLen = this.olLen;
    const slotVelX = this.slotVelX;
    const slotVelY = this.slotVelY;

    let mutCount = 0;
    for (let i = 0; i < candCount; i++) {
      const cell = cand[i];
      const levels = colCount[cell];
      let cellHasWave = false;
      let cellMutated = false;
      let tileDirty = false;

      for (let l = 0; l < levels; l++) {
        const slot = l === 0 ? cell : cell + l * vs;
        const curTot = fround(colWaterDepth[slot] + colOverflow[slot]);
        const prevTot = prevMacroDepth[slot];
        const dh = Math.abs(curTot - prevTot);
        prevMacroDepth[slot] = curTot;
        const oldAmp = colWaveAmp[slot];

        if (curTot < 0.005) {
          if (oldAmp !== 0) {
            colWaveNext[slot] = 0;
            cellMutated = true;
            tileDirty = true;
          }
          continue;
        }
        const ovf = colOverflow[slot];
        if (curTot < 0.08 && dh <= 0.008 && ovf <= 0.01 && oldAmp === 0) {
          continue;
        }

        const dhImpulse = dh > 0.004 ? Math.min(0.95, (dh - 0.004) * 3.6) : 0;
        const ovfImpulse = ovf > 0.01 ? Math.min(0.45, (ovf - 0.01) * 1.2) : 0;

        const myF = colFloor[slot];
        const mySurf = myF + curTot;
        let maxNeigh = 0;
        let de0 = 0, de1 = 0, de2 = 0, de3 = 0;

        for (let d = 0; d < 4; d++) {
          let dirDown = 0;
          const nc = cell + offsets[d];
          if (!isInt[nc]) continue;
          const nLv = colCount[nc];
          const nHasWK = hasWK && cellHasWK[nc] !== 0;
          const revSide = (d + 2) & 3;

          if (nLv === 1) {
            const nTot = colWaterDepth[nc] + colOverflow[nc];
            if (nTot >= 0.005) {
              const nF = colFloor[nc];
              const nSurf = nF + nTot;
              if (nF > myF && mySurf < nF + 0.15 && nSurf > mySurf + 0.25) {
                const revB = nc * 4 + revSide;
                const qFall = outSideTarget[revB] === slot
                  ? outSideFlow[revB]
                  : (olLen[nc] === 0 ? 0 : this.readPrevFlowList(nc, slot));
                if (qFall > 0.05 && nTot >= 0.06) {
                  const dropH = nSurf - (mySurf > myF ? mySurf : myF);
                  if (dropH > 0.25) {
                    dirDown += qFall * Math.sqrt(dropH);
                  }
                }
              }
              const maxF = nF > myF ? nF : myF;
              const minS = nSurf < mySurf ? nSurf : mySurf;
              if (maxF <= minS + 0.15) {
                let nAmp = colWaveAmp[nc];
                if (nHasWK && nAmp > 0) {
                  this.scanWaveKillerCell(nc, nF, colCeiling[nc], nSurf);
                  if (this._tmpWkSunkenCov > 0) {
                    nAmp *= (1.0 - 0.92 * this._tmpWkSunkenDamp * this._tmpWkSunkenCov);
                  }
                }
                if (nAmp > maxNeigh) maxNeigh = nAmp;
              }
            }
          } else {
            for (let k = 0; k < nLv; k++) {
              const nSlot = k === 0 ? nc : nc + k * vs;
              const nTot = colWaterDepth[nSlot] + colOverflow[nSlot];
              if (nTot >= 0.005) {
                const nF = colFloor[nSlot];
                const nSurf = nF + nTot;
                if (nF > myF && mySurf < nF + 0.15 && nSurf > mySurf + 0.25) {
                  const revB = nSlot * 4 + revSide;
                  const qFall = outSideTarget[revB] === slot
                    ? outSideFlow[revB]
                    : (olLen[nSlot] === 0 ? 0 : this.readPrevFlowList(nSlot, slot));
                  if (qFall > 0.025) {
                    const dropH = nSurf - (mySurf > myF ? mySurf : myF);
                    if (dropH > 0.25) {
                      dirDown += qFall * Math.sqrt(dropH);
                    }
                  }
                }
                if (Math.abs(nF - myF) <= 1) {
                  const maxF = nF > myF ? nF : myF;
                  const minS = nSurf < mySurf ? nSurf : mySurf;
                  if (maxF <= minS + 0.15) {
                    let nAmp = colWaveAmp[nSlot];
                    if (nHasWK && nAmp > 0) {
                      this.scanWaveKillerCell(nc, nF, colCeiling[nSlot], nSurf);
                      if (this._tmpWkSunkenCov > 0) {
                        nAmp *= (1.0 - 0.92 * this._tmpWkSunkenDamp * this._tmpWkSunkenCov);
                      }
                    }
                    if (nAmp > maxNeigh) maxNeigh = nAmp;
                  }
                }
              }
            }
          }
          if (d === 0) de0 = dirDown;
          else if (d === 1) de1 = dirDown;
          else if (d === 2) de2 = dirDown;
          else de3 = dirDown;
        }
        const downfallEnergy = (de0 + de2) + (de1 + de3);

        let selfWkFloat = 0;
        let selfWkLinked = 0;
        let selfWkSunkenCov = 0;
        let selfWkSunkenDamp = 0;
        if (hasWK && cellHasWK[cell] !== 0) {
          this.scanWaveKillerCell(cell, myF, colCeiling[slot], mySurf);
          selfWkFloat = this._tmpWkFloatDamp;
          selfWkLinked = this._tmpWkLinked;
          selfWkSunkenCov = this._tmpWkSunkenCov;
          selfWkSunkenDamp = this._tmpWkSunkenDamp;
        }

        const downfallImpulse = downfallEnergy > 0 ? Math.min(1.18, 0.28 * Math.pow(downfallEnergy, 0.78)) : 0;
        const effD = curTot > 0.2 ? curTot : 0.2;
        const speedMag = Math.hypot(slotVelX[slot], slotVelY[slot]) / effD;
        const jetImpulse = (speedMag > 1.8 && curTot >= 0.08)
          ? Math.min(0.38, (speedMag - 1.8) * 0.08 * (curTot >= 0.25 ? 1.0 : (curTot - 0.08) / 0.17))
          : 0;
        const propDecay = curTot >= 0.30 ? 0.80 : (curTot <= 0.10 ? 0.66 : 0.66 + 0.14 * ((curTot - 0.10) / 0.20));

        let newAmp = Math.max(oldAmp * 0.86, maxNeigh * propDecay, dhImpulse + ovfImpulse + downfallImpulse + jetImpulse);
        if (selfWkSunkenCov > 0) {
          newAmp *= (1.0 - 0.95 * selfWkSunkenDamp * selfWkSunkenCov);
        }
        if (selfWkFloat > 0) {
          const sup = selfWkLinked ? 0.92 : 0.42;
          newAmp *= (1.0 - sup * selfWkFloat);
        }
        if (newAmp > MAX_WAVE_AMP) newAmp = MAX_WAVE_AMP;
        else if (newAmp < 0.005) newAmp = 0;

        const newAmpF = F32(newAmp);
        if (newAmpF !== oldAmp) {
          colWaveNext[slot] = newAmpF;
          cellMutated = true;
          if (Math.abs(newAmpF - oldAmp) > 0.008) tileDirty = true;
        } else if (colWaveNext[slot] !== newAmpF) {
          colWaveNext[slot] = newAmpF;
        }
        if (newAmpF > 0) cellHasWave = true;
      }

      if (cellMutated) cand[mutCount++] = cell;
      if (cellHasWave) nextWaveList[nextWaveCount++] = cell;
      if (tileDirty) {
        dirtyTiles[cellToRTile[cell]] = 1;
      }
    }

    for (let i = 0; i < mutCount; i++) {
      const cell = cand[i];
      const levels = colCount[cell];
      if (levels === 1) {
        colWaveAmp[cell] = colWaveNext[cell];
      } else {
        for (let l = 0; l < levels; l++) {
          const slot = l === 0 ? cell : cell + l * vs;
          colWaveAmp[slot] = colWaveNext[slot];
        }
      }
    }

    this.waveActiveCount = nextWaveCount;

    // Update slow DC mean outflow on Floating Wave-Killer cells and their immediate neighbors
    const wkMean = this.wkEdgeMeanFlow;
    if (wkMean && this.wkActiveCount > 0) {
      const wkList = this.wkActiveCells;
      const wkN = this.wkActiveCount;
      for (let i = 0; i < wkN; i++) {
        const c = wkList[i];
        for (let k = -1; k < 4; k++) {
          const uc = k < 0 ? c : c + offsets[k];
          if (!isInt[uc]) continue;
          const lv = colCount[uc];
          for (let l = 0; l < lv; l++) {
            const sl = l === 0 ? uc : uc + l * vs;
            const b = sl * 4;
            if (colWaterDepth[sl] < 0.01 && colOverflow[sl] === 0) {
              wkMean[b] = 0; wkMean[b + 1] = 0; wkMean[b + 2] = 0; wkMean[b + 3] = 0;
              continue;
            }
            for (let s = 0; s < 4; s++) {
              const idx = b + s;
              const q = outSideTarget[idx] >= 0 ? outSideFlow[idx] : 0;
              const prevM = wkMean[idx];
              if (prevM === 0 && q > 0) wkMean[idx] = q;
              else wkMean[idx] = fround(prevM + (q - prevM) * 0.08);
            }
          }
        }
      }
    }
  }

  private dirCodeToOffset(code: number): number {
    switch (code) {
      case 1: return this.stride;  // Cw0 (+Y)
      case 2: return 1;            // Cw90 (+X)
      case 3: return -this.stride; // Cw180 (-Y)
      case 4: return -1;           // Cw270 (-X)
      default: return 0;
    }
  }

  private scanOneWay(cell: number, bandFloor: number, bandCeil: number): number {
    const cc = this.cellCount;
    const ow = this.oneWayDirs;
    const maxIdx = ow.length;
    const endZ = bandCeil < this.mapHeight + 2 ? bandCeil : this.mapHeight + 2;
    for (let z = bandFloor; z < endZ; z++) {
      const idx = z * cc + cell;
      if (idx >= maxIdx) break;
      const code = ow[idx];
      if (code !== 0) return this.dirCodeToOffset(code);
    }
    return 0;
  }

  // ═══════════════════════════════════════════════════════════════
  //  [§6] DEPTH PASS
  // ═══════════════════════════════════════════════════════════════
  private activateNewlyWetCell(cell: number): void {
    const stride = this.stride;
    const isInterior = this.isInterior;
    const stamp = this.activeStamp;
    const list = this.activeCells;
    const gen = this.stampGen;
    let ac = this.activeCount;
    if (isInterior[cell] && stamp[cell] !== gen) { stamp[cell] = gen; list[ac++] = cell; }
    const cB = cell - stride;
    if (isInterior[cB] && stamp[cB] !== gen) { stamp[cB] = gen; list[ac++] = cB; }
    const cL = cell - 1;
    if (isInterior[cL] && stamp[cL] !== gen) { stamp[cL] = gen; list[ac++] = cL; }
    const cT = cell + stride;
    if (isInterior[cT] && stamp[cT] !== gen) { stamp[cT] = gen; list[ac++] = cT; }
    const cR = cell + 1;
    if (isInterior[cR] && stamp[cR] !== gen) { stamp[cR] = gen; list[ac++] = cR; }
    this.activeCount = ac;
  }

  private applyHotBorderCalmStep(dt: number, isLastMicro: boolean, isLastMacro: boolean, microSteps: number): void {
    const fround = Math.fround;
    const stride = this.stride;
    const vs = this.verticalStride;
    const list = this.hotBorderCells;
    const count = this.hotBorderCount;
    const colCount = this.colCount;
    const hotFlag = this.hotFlag;
    const blf = this.baseLevelFlows;
    const dfLen = this.dfLen;
    const anyDirected = this.dfCursor > 0;
    const colFloor = this.colFloor;
    const colCeiling = this.colCeiling;
    const colWaterDepth = this.colWaterDepth;
    const colOldWaterDepth = this.colOldWaterDepth;
    const colOverflow = this.colOverflow;
    const colContam = this.colContamination;
    const hasContam = this.hasContamination;
    const maxColH = this.maxColumnHeight;
    const rate = this.hotBorderRate;
    const outSideTarget = this.outSideTarget;
    const olLen = this.olLen;
    const slotVelX = this.slotVelX;
    const slotVelY = this.slotVelY;
    const invMicro = isLastMacro ? 1 / microSteps : 0;

    for (let i = 0; i < count; i++) {
      const cell = list[i];
      const levels = colCount[cell];
      const n0 = cell - stride;
      const n1 = cell - 1;
      const n2 = cell + stride;
      const n3 = cell + 1;
      const h0 = hotFlag[n0] !== 0;
      const h1 = hotFlag[n1] !== 0;
      const h2 = hotFlag[n2] !== 0;
      const h3 = hotFlag[n3] !== 0;
      const hasHotDir = anyDirected && (
        (h0 && dfLen[n0] > 0) ||
        (h1 && dfLen[n1] > 0) ||
        (h2 && dfLen[n2] > 0) ||
        (h3 && dfLen[n3] > 0)
      );

      let becameWet = false;
      for (let level = 0; level < levels; level++) {
        const index3D = level === 0 ? cell : level * vs + cell;
        const r = rate[index3D];

        let in0 = 0, in1 = 0, in2 = 0, in3 = 0;
        if (level === 0) {
          if (h0) in0 = blf[n0 * 4 + OFF_TOP];
          if (h1) in1 = blf[n1 * 4 + OFF_RIGHT];
          if (h2) in2 = blf[n2 * 4 + OFF_BOTTOM];
          if (h3) in3 = blf[n3 * 4 + OFF_LEFT];
        }

        let d0 = 0, d1 = 0, d2 = 0, d3 = 0;
        if (hasHotDir) {
          if (h0 && dfLen[n0] > 0) {
            const nl = colCount[n0];
            for (let k = level === 0 ? 1 : 0; k < nl; k++) {
              d0 = fround(d0 + this.sumDirected(n0, k === 0 ? n0 : k * vs + n0, index3D));
            }
          }
          if (h1 && dfLen[n1] > 0) {
            const nl = colCount[n1];
            for (let k = level === 0 ? 1 : 0; k < nl; k++) {
              d1 = fround(d1 + this.sumDirected(n1, k === 0 ? n1 : k * vs + n1, index3D));
            }
          }
          if (h2 && dfLen[n2] > 0) {
            const nl = colCount[n2];
            for (let k = level === 0 ? 1 : 0; k < nl; k++) {
              d2 = fround(d2 + this.sumDirected(n2, k === 0 ? n2 : k * vs + n2, index3D));
            }
          }
          if (h3 && dfLen[n3] > 0) {
            const nl = colCount[n3];
            for (let k = level === 0 ? 1 : 0; k < nl; k++) {
              d3 = fround(d3 + this.sumDirected(n3, k === 0 ? n3 : k * vs + n3, index3D));
            }
          }
        }

        const f0 = fround(in0 + d0);
        const f1 = fround(in1 + d1);
        const f2 = fround(in2 + d2);
        const f3 = fround(in3 + d3);
        const hotRate = fround(fround(f0 + f2) + fround(f1 + f3));

        if (r === 0 && hotRate === 0) {
          if (isLastMicro && isLastMacro) {
            const ob = index3D * 4;
            if (outSideTarget[ob] !== K_DEAD_TARGET || outSideTarget[ob + 1] !== K_DEAD_TARGET || outSideTarget[ob + 2] !== K_DEAD_TARGET || outSideTarget[ob + 3] !== K_DEAD_TARGET || olLen[index3D] > 0) {
              this.markCellFlowActive(cell);
            }
          }
          continue;
        }

        if (isLastMacro && hotRate > 0) {
          slotVelX[index3D] = fround(slotVelX[index3D] + fround(0.5 * fround(f1 - f3) * invMicro));
          slotVelY[index3D] = fround(slotVelY[index3D] + fround(0.5 * fround(f0 - f2) * invMicro));
        }

        const depth = colWaterDepth[index3D];
        const ovf = colOverflow[index3D];
        if (hasContam && hotRate > 0) {
          const hotVol = fround(hotRate * dt);
          const effOld = fround(depth + fround(ovf * 8.0));
          const effNew = fround(effOld + hotVol);
          if (effNew > 0) {
            const curC = colContam[index3D] > 0 ? colContam[index3D] : 0;
            const c0 = f0 > 0 && colContam[n0] > 0 ? fround(colContam[n0] * fround(f0 * dt)) : 0;
            const c1 = f1 > 0 && colContam[n1] > 0 ? fround(colContam[n1] * fround(f1 * dt)) : 0;
            const c2 = f2 > 0 && colContam[n2] > 0 ? fround(colContam[n2] * fround(f2 * dt)) : 0;
            const c3 = f3 > 0 && colContam[n3] > 0 ? fround(colContam[n3] * fround(f3 * dt)) : 0;
            const srcMix = fround(fround(c0 + c2) + fround(c1 + c3));
            if (curC > 0 || srcMix > 0) {
              const mixed = fround(fround(fround(curC * effOld) + srcMix) / effNew);
              colContam[index3D] = mixed > 0 ? (mixed < 1.0 ? mixed : 1.0) : 0;
            }
          }
        }

        const preTotal = fround(depth + ovf);
        const delta = fround(fround(r * dt) + fround(hotRate * dt));
        const total = fround(preTotal + delta);
        const height = colCeiling[index3D] - colFloor[index3D];
        colOldWaterDepth[index3D] = depth;
        if (total < 0) {
          colWaterDepth[index3D] = 0;
          colOverflow[index3D] = 0;
        } else if (total > height) {
          colWaterDepth[index3D] = height;
          const cap = fround((maxColH - colCeiling[index3D]) / 8.0);
          const exc = fround(total - height);
          colOverflow[index3D] = exc < cap ? exc : cap;
        } else {
          colWaterDepth[index3D] = total;
          colOverflow[index3D] = 0;
        }
        if (depth === 0 && ovf === 0 && (colWaterDepth[index3D] > 0 || colOverflow[index3D] > 0)) {
          becameWet = true;
        }
        if (Math.abs(r) > 1e-4 || hotRate > 1e-4 || Math.abs(colWaterDepth[index3D] - depth) > 1e-5 || colOverflow[index3D] > 0 || becameWet) {
          this.markCellActiveAndDirty(cell);
        } else if (isLastMicro && isLastMacro && colWaterDepth[index3D] > 0) {
          const ob = index3D * 4;
          if (outSideTarget[ob] !== K_DEAD_TARGET || outSideTarget[ob + 1] !== K_DEAD_TARGET || outSideTarget[ob + 2] !== K_DEAD_TARGET || outSideTarget[ob + 3] !== K_DEAD_TARGET || olLen[index3D] > 0) {
            this.markCellFlowActive(cell);
          }
        }
      }
      if (becameWet) this.activateNewlyWetCell(cell);
    }
  }

  private waterParametersUpdateActive(dt: number, skipHot: boolean, isLastMacro: boolean, recordVel: boolean): void {
    const fround = Math.fround;
    const stride = this.stride, vs = this.verticalStride;
    const offsets = this.dirOffsets;
    const dfLen = this.dfLen;
    const list = this.activeCells;
    const count = this.activeCount;
    const colCount = this.colCount;
    const blf = this.baseLevelFlows;
    const outSideFlow = this.outSideFlow;
    const outSideTarget = this.outSideTarget;
    const olLen = this.olLen;
    const colFloor = this.colFloor;
    const colCeiling = this.colCeiling;
    const colWaterDepth = this.colWaterDepth;
    const colOldWaterDepth = this.colOldWaterDepth;
    const colOverflow = this.colOverflow;
    const clusterSaturation = this.clusterSaturation;
    const slotVelX = this.slotVelX;
    const slotVelY = this.slotVelY;
    const subBalancingScaler = this.subBalancingScaler;
    const maxColH = this.maxColumnHeight;
    const hotFlag = this.hotFlag;
    const activeStamp = this.activeStamp;
    const gen = this.stampGen;
    const anyDirected = this.dfCursor > 0;
    const isInterior = this.isInterior;
    const evapScaleF = fround(this.evapScale);
    let evapSum = 0;

    const sTileActivity = this.sTileActivity;
    const sTileHasWater = this.sTileHasWater;
    const sTileSleep = this.sTileSleep;
    const sTileCalmTicks = this.sTileCalmTicks;
    const cellToSTile = this.cellToSTile;
    const cellToRTile = this.cellToRTile;
    const dirtyRenderTiles = this.dirtyRenderTiles;
    const cellEdgeMask = this.cellSTileEdgeMask;
    const sTilesX = this.sTilesX;

    const hotBorderStamp = this.hotBorderStamp;
    const hotBorderStampGen = this.hotBorderStampGen;
    const hotBorderRate = this.hotBorderRate;

    if (!anyDirected) {
      for (let idx = 0; idx < count; idx++) {
        const cell = list[idx];
        if (skipHot && hotFlag[cell] !== 0) continue;
        const levels = colCount[cell];
        if (levels !== 1) {
          let becameWet = false;
          for (let level = 0; level < levels; level++) {
            const index3D = level === 0 ? cell : level * vs + cell;
            let balance = 0;
            let fx0 = 0, fx1 = 0, fx2 = 0, fx3 = 0;
            const ob = index3D * 4;
            let prevH0 = 0, prevH1 = 0, prevH2 = 0, prevH3 = 0;
            const n0 = cell - stride, n1 = cell - 1, n2 = cell + stride, n3 = cell + 1;
            if (skipHot && level === 0) {
              if (hotFlag[n0] !== 0 && outSideTarget[n0 * 4 + OFF_TOP] === cell) prevH0 = outSideFlow[n0 * 4 + OFF_TOP];
              if (hotFlag[n1] !== 0 && outSideTarget[n1 * 4 + OFF_RIGHT] === cell) prevH1 = outSideFlow[n1 * 4 + OFF_RIGHT];
              if (hotFlag[n2] !== 0 && outSideTarget[n2 * 4 + OFF_BOTTOM] === cell) prevH2 = outSideFlow[n2 * 4 + OFF_BOTTOM];
              if (hotFlag[n3] !== 0 && outSideTarget[n3 * 4 + OFF_LEFT] === cell) prevH3 = outSideFlow[n3 * 4 + OFF_LEFT];
            }
            outSideFlow[ob] = 0; outSideFlow[ob + 1] = 0; outSideFlow[ob + 2] = 0; outSideFlow[ob + 3] = 0;
            outSideTarget[ob] = K_DEAD_TARGET; outSideTarget[ob + 1] = K_DEAD_TARGET;
            outSideTarget[ob + 2] = K_DEAD_TARGET; outSideTarget[ob + 3] = K_DEAD_TARGET;
            olLen[index3D] = 0;

            if (level === 0) {
              const b = cell * 4;
              const out0 = blf[b], in0 = (skipHot && hotFlag[n0] !== 0) ? 0 : blf[n0 * 4 + OFF_TOP];
              if (out0 > 0) {
                const balIn0 = (skipHot && hotFlag[n0] !== 0) ? prevH0 : in0;
                const v0 = fround(out0 - fround(balIn0 * subBalancingScaler));
                if (v0 > 0) { outSideTarget[ob] = n0; outSideFlow[ob] = v0; }
              }
              const out1 = blf[b + 1], in1 = (skipHot && hotFlag[n1] !== 0) ? 0 : blf[n1 * 4 + OFF_RIGHT];
              if (out1 > 0) {
                const balIn1 = (skipHot && hotFlag[n1] !== 0) ? prevH1 : in1;
                const v1 = fround(out1 - fround(balIn1 * subBalancingScaler));
                if (v1 > 0) { outSideTarget[ob + 1] = n1; outSideFlow[ob + 1] = v1; }
              }
              const out2 = blf[b + 2], in2 = (skipHot && hotFlag[n2] !== 0) ? 0 : blf[n2 * 4 + OFF_BOTTOM];
              if (out2 > 0) {
                const balIn2 = (skipHot && hotFlag[n2] !== 0) ? prevH2 : in2;
                const v2 = fround(out2 - fround(balIn2 * subBalancingScaler));
                if (v2 > 0) { outSideTarget[ob + 2] = n2; outSideFlow[ob + 2] = v2; }
              }
              const out3 = blf[b + 3], in3 = (skipHot && hotFlag[n3] !== 0) ? 0 : blf[n3 * 4 + OFF_LEFT];
              balance = fround(fround(fround(in0 - out0) + fround(in2 - out2)) + fround(fround(in1 - out1) + fround(in3 - out3)));
              if (out3 > 0) {
                const balIn3 = (skipHot && hotFlag[n3] !== 0) ? prevH3 : in3;
                const v3 = fround(out3 - fround(balIn3 * subBalancingScaler));
                if (v3 > 0) { outSideTarget[ob + 3] = n3; outSideFlow[ob + 3] = v3; }
              }
              if (isLastMacro) { fx0 = out0 - in0; fx1 = out1 - in1; fx2 = out2 - in2; fx3 = out3 - in3; }
            }

            const depth = colWaterDepth[index3D];
            const ovf = colOverflow[index3D];
            if (skipHot) hotBorderRate[index3D] = 0;
            if (depth === 0 && ovf === 0 && balance === 0) {
              if (isLastMacro) { slotVelX[index3D] = 0; slotVelY[index3D] = 0; }
              continue;
            }
            let delta: number;
            let evapAmt = 0;
            if (evapScaleF > 0) {
              const speed = !(depth < K_FASTEVAPORATIONDEPTHTHRESHOLD) ? 0.00010000000474974513 : 0.0010000000474974513;
              const s = clusterSaturation[cell];
              const evapMod = fround(EVAP_MOD_TABLE[s > 9 ? 9 : s]);
              const evapStep = evapScaleF === 1 ? fround(speed * evapMod) : fround(fround(speed * evapMod) * evapScaleF);
              evapAmt = fround(evapStep * dt);
              delta = fround(fround(balance - evapStep) * dt);
            } else {
              delta = fround(balance * dt);
            }
            if (skipHot && hotBorderStamp[cell] === hotBorderStampGen) {
              hotBorderRate[index3D] = fround(delta / dt);
              if (evapAmt > 0) evapSum += evapAmt;
              if (isLastMacro && (recordVel || skipHot)) {
                slotVelX[index3D] = fround(0.5 * (fx3 - fx1));
                slotVelY[index3D] = fround(0.5 * (fx2 - fx0));
              }
              continue;
            }
            const floor = colFloor[index3D];
            const ceiling = colCeiling[index3D];
            const preTotal = fround(depth + ovf);
            const total = fround(preTotal + delta);
            const height = ceiling - floor;
            colOldWaterDepth[index3D] = depth;
            if (total < 0) {
              colWaterDepth[index3D] = 0;
              colOverflow[index3D] = 0;
              if (evapAmt > 0) {
                const avail = fround(preTotal + fround(balance * dt));
                if (avail > 0) evapSum += avail < evapAmt ? avail : evapAmt;
              }
            } else if (total > height) {
              colWaterDepth[index3D] = height;
              const cap = fround((maxColH - ceiling) / 8.0);
              const exc = fround(total - height);
              colOverflow[index3D] = exc < cap ? exc : cap;
              if (evapAmt > 0) evapSum += evapAmt;
            } else {
              colWaterDepth[index3D] = total;
              colOverflow[index3D] = 0;
              if (evapAmt > 0) evapSum += evapAmt;
            }
            const newD = colWaterDepth[index3D];
            const newO = colOverflow[index3D];
            if (newD > 0 || newO > 0) {
              if (depth === 0 && ovf === 0) becameWet = true;
              if (isLastMacro && (recordVel || skipHot)) {
                slotVelX[index3D] = fround(0.5 * (fx3 - fx1));
                slotVelY[index3D] = fround(0.5 * (fx2 - fx0));
              }
              if (Math.abs(balance) > 1e-4 || Math.abs(newD - depth) > 1e-4 || newO > 0 || becameWet) {
                if (becameWet || newO > 0 || Math.abs(balance) > 0.0022 || Math.abs(newD - depth) > 0.004) {
                  this.markCellActiveAndDirty(cell);
                } else {
                  this.markCellFlowActive(cell);
                }
              } else if (outSideTarget[ob] !== K_DEAD_TARGET || outSideTarget[ob + 1] !== K_DEAD_TARGET || outSideTarget[ob + 2] !== K_DEAD_TARGET || outSideTarget[ob + 3] !== K_DEAD_TARGET || olLen[index3D] > 0) {
                this.markCellFlowActive(cell);
              }
            } else {
              outSideFlow[ob] = 0; outSideFlow[ob + 1] = 0; outSideFlow[ob + 2] = 0; outSideFlow[ob + 3] = 0;
              outSideTarget[ob] = K_DEAD_TARGET; outSideTarget[ob + 1] = K_DEAD_TARGET;
              outSideTarget[ob + 2] = K_DEAD_TARGET; outSideTarget[ob + 3] = K_DEAD_TARGET;
              olLen[index3D] = 0;
              slotVelX[index3D] = 0;
              slotVelY[index3D] = 0;
              if (depth > 0 || ovf > 0) this.markCellActiveAndDirty(cell);
            }
          }
          if (becameWet) {
            let nc = this.activeCount;
            if (isInterior[cell] && activeStamp[cell] !== gen) { activeStamp[cell] = gen; list[nc++] = cell; }
            const cB = cell - stride, cL = cell - 1, cT = cell + stride, cR = cell + 1;
            if (isInterior[cB] && activeStamp[cB] !== gen) { activeStamp[cB] = gen; list[nc++] = cB; }
            if (isInterior[cL] && activeStamp[cL] !== gen) { activeStamp[cL] = gen; list[nc++] = cL; }
            if (isInterior[cT] && activeStamp[cT] !== gen) { activeStamp[cT] = gen; list[nc++] = cT; }
            if (isInterior[cR] && activeStamp[cR] !== gen) { activeStamp[cR] = gen; list[nc++] = cR; }
            this.activeCount = nc;
          }
          continue;
        }

        // Fast 1-level calm cell path (covers >99% of terrain cells)
        const ob = cell * 4;
        const n0 = cell - stride;
        const n1 = cell - 1;
        const n2 = cell + stride;
        const n3 = cell + 1;

        let prevH0 = 0, prevH1 = 0, prevH2 = 0, prevH3 = 0;
        if (skipHot) {
          if (hotFlag[n0] !== 0 && outSideTarget[n0 * 4 + OFF_TOP] === cell) prevH0 = outSideFlow[n0 * 4 + OFF_TOP];
          if (hotFlag[n1] !== 0 && outSideTarget[n1 * 4 + OFF_RIGHT] === cell) prevH1 = outSideFlow[n1 * 4 + OFF_RIGHT];
          if (hotFlag[n2] !== 0 && outSideTarget[n2 * 4 + OFF_BOTTOM] === cell) prevH2 = outSideFlow[n2 * 4 + OFF_BOTTOM];
          if (hotFlag[n3] !== 0 && outSideTarget[n3 * 4 + OFF_LEFT] === cell) prevH3 = outSideFlow[n3 * 4 + OFF_LEFT];
        }

        outSideFlow[ob] = 0; outSideFlow[ob + 1] = 0; outSideFlow[ob + 2] = 0; outSideFlow[ob + 3] = 0;
        outSideTarget[ob] = K_DEAD_TARGET; outSideTarget[ob + 1] = K_DEAD_TARGET;
        outSideTarget[ob + 2] = K_DEAD_TARGET; outSideTarget[ob + 3] = K_DEAD_TARGET;
        olLen[cell] = 0;

        const out0 = blf[ob];
        const in0 = (skipHot && hotFlag[n0] !== 0) ? 0 : blf[n0 * 4 + OFF_TOP];
        if (out0 > 0) {
          const balIn0 = (skipHot && hotFlag[n0] !== 0) ? prevH0 : in0;
          const v0 = out0 - balIn0 * subBalancingScaler;
          if (v0 > 0) { outSideTarget[ob] = n0; outSideFlow[ob] = v0; }
        }
        const out1 = blf[ob + 1];
        const in1 = (skipHot && hotFlag[n1] !== 0) ? 0 : blf[n1 * 4 + OFF_RIGHT];
        if (out1 > 0) {
          const balIn1 = (skipHot && hotFlag[n1] !== 0) ? prevH1 : in1;
          const v1 = out1 - balIn1 * subBalancingScaler;
          if (v1 > 0) { outSideTarget[ob + 1] = n1; outSideFlow[ob + 1] = v1; }
        }
        const out2 = blf[ob + 2];
        const in2 = (skipHot && hotFlag[n2] !== 0) ? 0 : blf[n2 * 4 + OFF_BOTTOM];
        if (out2 > 0) {
          const balIn2 = (skipHot && hotFlag[n2] !== 0) ? prevH2 : in2;
          const v2 = out2 - balIn2 * subBalancingScaler;
          if (v2 > 0) { outSideTarget[ob + 2] = n2; outSideFlow[ob + 2] = v2; }
        }
        const out3 = blf[ob + 3];
        const in3 = (skipHot && hotFlag[n3] !== 0) ? 0 : blf[n3 * 4 + OFF_LEFT];
        if (out3 > 0) {
          const balIn3 = (skipHot && hotFlag[n3] !== 0) ? prevH3 : in3;
          const v3 = out3 - balIn3 * subBalancingScaler;
          if (v3 > 0) { outSideTarget[ob + 3] = n3; outSideFlow[ob + 3] = v3; }
        }
        const balance = (in0 - out0) + (in2 - out2) + (in1 - out1) + (in3 - out3);

        const depth = colWaterDepth[cell];
        const ovf = colOverflow[cell];
        if (skipHot) hotBorderRate[cell] = 0;
        if (depth === 0 && ovf === 0 && balance === 0) {
          if (isLastMacro) {
            slotVelX[cell] = 0;
            slotVelY[cell] = 0;
          }
          continue;
        }

        let delta: number;
        let evapAmt = 0;
        if (evapScaleF > 0) {
          const speed = !(depth < K_FASTEVAPORATIONDEPTHTHRESHOLD)
            ? 0.00010000000474974513
            : 0.0010000000474974513;
          const s = clusterSaturation[cell];
          const evapMod = EVAP_MOD_TABLE[s > 9 ? 9 : s];
          const evapStep = evapScaleF === 1 ? (speed * evapMod) : (speed * evapMod * evapScaleF);
          evapAmt = evapStep * dt;
          delta = (balance - evapStep) * dt;
        } else {
          delta = balance * dt;
        }

        if (skipHot && hotBorderStamp[cell] === hotBorderStampGen) {
          hotBorderRate[cell] = delta / dt;
          if (evapAmt > 0) evapSum += evapAmt;
          if (isLastMacro && (recordVel || skipHot)) {
            slotVelX[cell] = 0.5 * ((out3 - in3) - (out1 - in1));
            slotVelY[cell] = 0.5 * ((out2 - in2) - (out0 - in0));
          }
          continue;
        }

        const floor = colFloor[cell];
        const ceiling = colCeiling[cell];
        const preTotal = depth + ovf;
        const total = preTotal + delta;
        const height = ceiling - floor;
        colOldWaterDepth[cell] = depth;
        if (total < 0) {
          colWaterDepth[cell] = 0;
          colOverflow[cell] = 0;
          if (evapAmt > 0) {
            const avail = preTotal + balance * dt;
            if (avail > 0) evapSum += avail < evapAmt ? avail : evapAmt;
          }
        } else if (total > height) {
          colWaterDepth[cell] = height;
          const cap = (maxColH - ceiling) / 8.0;
          const exc = total - height;
          colOverflow[cell] = exc < cap ? exc : cap;
          if (evapAmt > 0) evapSum += evapAmt;
        } else {
          colWaterDepth[cell] = total;
          colOverflow[cell] = 0;
          if (evapAmt > 0) evapSum += evapAmt;
        }

        const newD = colWaterDepth[cell];
        const newO = colOverflow[cell];
        if (newD > 0 || newO > 0) {
          const becameWet = depth === 0 && ovf === 0;
          if (isLastMacro && (recordVel || skipHot)) {
            slotVelX[cell] = 0.5 * ((out3 - in3) - (out1 - in1));
            slotVelY[cell] = 0.5 * ((out2 - in2) - (out0 - in0));
          }
          const dDiff = Math.abs(newD - depth);
          const flowActive = Math.abs(balance) > 1e-4 || dDiff > 1e-4 || newO > 0 || becameWet
            || outSideTarget[ob] !== K_DEAD_TARGET || outSideTarget[ob + 1] !== K_DEAD_TARGET
            || outSideTarget[ob + 2] !== K_DEAD_TARGET || outSideTarget[ob + 3] !== K_DEAD_TARGET;
          if (flowActive) {
            const st = cellToSTile[cell];
            sTileActivity[st] = 1;
            sTileHasWater[st] = 1;
            const mask = cellEdgeMask[cell];
            if (mask !== 0) {
              if (mask & 1) { const nt = st - 1; sTileSleep[nt] = 0; sTileCalmTicks[nt] = 0; sTileHasWater[nt] = 1; }
              else if (mask & 2) { const nt = st + 1; sTileSleep[nt] = 0; sTileCalmTicks[nt] = 0; sTileHasWater[nt] = 1; }
              if (mask & 4) { const nt = st - sTilesX; sTileSleep[nt] = 0; sTileCalmTicks[nt] = 0; sTileHasWater[nt] = 1; }
              else if (mask & 8) { const nt = st + sTilesX; sTileSleep[nt] = 0; sTileCalmTicks[nt] = 0; sTileHasWater[nt] = 1; }
            }
            if (becameWet || newO > 0 || Math.abs(balance) > 0.0022 || dDiff > 0.004) {
              dirtyRenderTiles[cellToRTile[cell]] = 1;
            }
          }
          if (becameWet) {
            let nc = this.activeCount;
            if (isInterior[cell] && activeStamp[cell] !== gen) { activeStamp[cell] = gen; list[nc++] = cell; }
            if (isInterior[n0] && activeStamp[n0] !== gen) { activeStamp[n0] = gen; list[nc++] = n0; }
            if (isInterior[n1] && activeStamp[n1] !== gen) { activeStamp[n1] = gen; list[nc++] = n1; }
            if (isInterior[n2] && activeStamp[n2] !== gen) { activeStamp[n2] = gen; list[nc++] = n2; }
            if (isInterior[n3] && activeStamp[n3] !== gen) { activeStamp[n3] = gen; list[nc++] = n3; }
            this.activeCount = nc;
          }
        } else {
          outSideFlow[ob] = 0; outSideFlow[ob + 1] = 0; outSideFlow[ob + 2] = 0; outSideFlow[ob + 3] = 0;
          outSideTarget[ob] = K_DEAD_TARGET; outSideTarget[ob + 1] = K_DEAD_TARGET;
          outSideTarget[ob + 2] = K_DEAD_TARGET; outSideTarget[ob + 3] = K_DEAD_TARGET;
          slotVelX[cell] = 0;
          slotVelY[cell] = 0;
          if (depth > 0 || ovf > 0) {
            this.markCellActiveAndDirty(cell);
          }
        }
      }
      this.tickEvapLossAccum += evapSum;
      return;
    }

    for (let idx = 0; idx < count; idx++) {
      const cell = list[idx];
      if (skipHot && hotFlag[cell] !== 0) continue;
      const levels = colCount[cell];
      const hasDirected = anyDirected && (dfLen[cell] > 0 || dfLen[cell - stride] > 0 || dfLen[cell - 1] > 0 ||
        dfLen[cell + stride] > 0 || dfLen[cell + 1] > 0);
      let becameWet = false;

      for (let level = 0; level < levels; level++) {
        const index3D = level === 0 ? cell : level * vs + cell;

        let balance = 0;
        let fx0 = 0, fx1 = 0, fx2 = 0, fx3 = 0;
        const ob = index3D * 4;
        let prevH0 = 0, prevH1 = 0, prevH2 = 0, prevH3 = 0;
        const n0 = cell - stride;
        const n1 = cell - 1;
        const n2 = cell + stride;
        const n3 = cell + 1;

        if (skipHot && level === 0) {
          if (hotFlag[n0] !== 0 && outSideTarget[n0 * 4 + OFF_TOP] === cell) prevH0 = outSideFlow[n0 * 4 + OFF_TOP];
          if (hotFlag[n1] !== 0 && outSideTarget[n1 * 4 + OFF_RIGHT] === cell) prevH1 = outSideFlow[n1 * 4 + OFF_RIGHT];
          if (hotFlag[n2] !== 0 && outSideTarget[n2 * 4 + OFF_BOTTOM] === cell) prevH2 = outSideFlow[n2 * 4 + OFF_BOTTOM];
          if (hotFlag[n3] !== 0 && outSideTarget[n3 * 4 + OFF_LEFT] === cell) prevH3 = outSideFlow[n3 * 4 + OFF_LEFT];
        }

        outSideFlow[ob] = 0; outSideFlow[ob + 1] = 0; outSideFlow[ob + 2] = 0; outSideFlow[ob + 3] = 0;
        outSideTarget[ob] = K_DEAD_TARGET; outSideTarget[ob + 1] = K_DEAD_TARGET;
        outSideTarget[ob + 2] = K_DEAD_TARGET; outSideTarget[ob + 3] = K_DEAD_TARGET;
        olLen[index3D] = 0;

        // ── base-level flows [§6] (unrolled 4 cardinal directions) ──
        if (level === 0) {
          const b = cell * 4;

          const out0 = blf[b];
          const in0 = (skipHot && hotFlag[n0] !== 0) ? 0 : blf[n0 * 4 + OFF_TOP];
          const bal0 = fround(in0 - out0);
          if (out0 > 0) {
            const balIn0 = (skipHot && hotFlag[n0] !== 0) ? prevH0 : in0;
            const v0 = fround(out0 - fround(balIn0 * subBalancingScaler));
            if (v0 > 0) { outSideTarget[ob] = n0; outSideFlow[ob] = v0; }
          }

          const out1 = blf[b + 1];
          const in1 = (skipHot && hotFlag[n1] !== 0) ? 0 : blf[n1 * 4 + OFF_RIGHT];
          const bal1 = fround(in1 - out1);
          if (out1 > 0) {
            const balIn1 = (skipHot && hotFlag[n1] !== 0) ? prevH1 : in1;
            const v1 = fround(out1 - fround(balIn1 * subBalancingScaler));
            if (v1 > 0) { outSideTarget[ob + 1] = n1; outSideFlow[ob + 1] = v1; }
          }

          const out2 = blf[b + 2];
          const in2 = (skipHot && hotFlag[n2] !== 0) ? 0 : blf[n2 * 4 + OFF_BOTTOM];
          const bal2 = fround(in2 - out2);
          if (out2 > 0) {
            const balIn2 = (skipHot && hotFlag[n2] !== 0) ? prevH2 : in2;
            const v2 = fround(out2 - fround(balIn2 * subBalancingScaler));
            if (v2 > 0) { outSideTarget[ob + 2] = n2; outSideFlow[ob + 2] = v2; }
          }

          const out3 = blf[b + 3];
          const in3 = (skipHot && hotFlag[n3] !== 0) ? 0 : blf[n3 * 4 + OFF_LEFT];
          const bal3 = fround(in3 - out3);
          balance = fround(balance + fround(fround(bal0 + bal2) + fround(bal1 + bal3)));
          if (out3 > 0) {
            const balIn3 = (skipHot && hotFlag[n3] !== 0) ? prevH3 : in3;
            const v3 = fround(out3 - fround(balIn3 * subBalancingScaler));
            if (v3 > 0) { outSideTarget[ob + 3] = n3; outSideFlow[ob + 3] = v3; }
          }

          if (isLastMacro) {
            fx0 = out0 - in0;
            fx1 = out1 - in1;
            fx2 = out2 - in2;
            fx3 = out3 - in3;
          }
        }

        // ── directed flows [§6] ──
        if (hasDirected) {
          let db0 = 0, db1 = 0, db2 = 0, db3 = 0;
          for (let dirIdx = 0; dirIdx < 4; dirIdx++) {
            const nCell = cell + offsets[dirIdx];
            if (dfLen[cell] === 0 && dfLen[nCell] === 0) continue;
            const nIsHot = skipHot && hotFlag[nCell] !== 0;
            let dirBal = 0;
            for (let k = 0; k < colCount[nCell]; k++) {
              if (k === 0 && level === 0) continue;
              const tgt3D = nCell + k * vs;
              const mine = this.sumDirected(cell, index3D, tgt3D);
              const theirs = nIsHot ? 0 : this.sumDirected(nCell, tgt3D, index3D);
              dirBal = fround(dirBal + fround(theirs - mine));
              const v = fround(mine - fround(theirs * subBalancingScaler));
              if (v > 0) this.publishSideFlow(index3D, dirIdx, v, tgt3D);
              if (isLastMacro) {
                const net = mine - theirs;
                if (dirIdx === 0) fx0 += net;
                else if (dirIdx === 1) fx1 += net;
                else if (dirIdx === 2) fx2 += net;
                else fx3 += net;
              }
            }
            if (dirIdx === 0) db0 = dirBal;
            else if (dirIdx === 1) db1 = dirBal;
            else if (dirIdx === 2) db2 = dirBal;
            else db3 = dirBal;
          }
          balance = fround(balance + fround(fround(db0 + db2) + fround(db1 + db3)));
        }

        // ── evaporation + depth update [§6] ──
        const depth = colWaterDepth[index3D];
        const ovf = colOverflow[index3D];
        if (skipHot) this.hotBorderRate[index3D] = 0;
        if (depth === 0 && ovf === 0 && balance === 0) {
          if (isLastMacro) {
            slotVelX[index3D] = 0;
            slotVelY[index3D] = 0;
          }
          continue;
        }

        let delta: number;
        let evapAmt = 0;
        if (evapScaleF > 0) {
          const speed = !(depth < K_FASTEVAPORATIONDEPTHTHRESHOLD)
            ? 0.00010000000474974513 // F32(K_NORMALEVAPORATIONSPEED)
            : 0.0010000000474974513; // F32(K_FASTEVAPORATIONSPEED)
          const s = clusterSaturation[cell];
          const evapMod = fround(EVAP_MOD_TABLE[s > 9 ? 9 : s]);
          const evapStep = evapScaleF === 1 ? fround(speed * evapMod) : fround(fround(speed * evapMod) * evapScaleF);
          evapAmt = fround(evapStep * dt);
          delta = fround(fround(balance - evapStep) * dt);
        } else {
          delta = fround(balance * dt);
        }

        if (skipHot && this.hotBorderStamp[cell] === this.hotBorderStampGen) {
          this.hotBorderRate[index3D] = fround(delta / dt);
          if (evapAmt > 0) evapSum += evapAmt;
          if (isLastMacro && (recordVel || skipHot)) {
            slotVelX[index3D] = fround(0.5 * (fx3 - fx1));
            slotVelY[index3D] = fround(0.5 * (fx2 - fx0));
          }
          continue;
        }

        const floor = colFloor[index3D];
        const ceiling = colCeiling[index3D];
        const preTotal = fround(depth + ovf);
        const total = fround(preTotal + delta);
        const height = ceiling - floor;
        colOldWaterDepth[index3D] = depth;
        if (total < 0) {
          colWaterDepth[index3D] = 0;
          colOverflow[index3D] = 0;
          if (evapAmt > 0) {
            const avail = fround(preTotal + fround(balance * dt));
            if (avail > 0) evapSum += avail < evapAmt ? avail : evapAmt;
          }
        } else if (total > height) {
          colWaterDepth[index3D] = height;
          const cap = fround((maxColH - ceiling) / 8.0);
          const exc = fround(total - height);
          colOverflow[index3D] = exc < cap ? exc : cap;
          if (evapAmt > 0) evapSum += evapAmt;
        } else {
          colWaterDepth[index3D] = total;
          colOverflow[index3D] = 0;
          if (evapAmt > 0) evapSum += evapAmt;
        }

        if (colWaterDepth[index3D] > 0 || colOverflow[index3D] > 0) {
          if (depth === 0 && ovf === 0) becameWet = true;
          if (isLastMacro && (recordVel || skipHot)) {
            slotVelX[index3D] = fround(0.5 * (fx3 - fx1));
            slotVelY[index3D] = fround(0.5 * (fx2 - fx0));
          }
          if (Math.abs(balance) > 1e-4 || Math.abs(colWaterDepth[index3D] - depth) > 1e-4 || colOverflow[index3D] > 0 || becameWet) {
            if (becameWet || colOverflow[index3D] > 0 || Math.abs(balance) > 5e-4 || Math.abs(colWaterDepth[index3D] - depth) > 0.0018) {
              this.markCellActiveAndDirty(cell);
            } else {
              this.markCellFlowActive(cell);
            }
          } else if (outSideTarget[ob] !== K_DEAD_TARGET || outSideTarget[ob + 1] !== K_DEAD_TARGET || outSideTarget[ob + 2] !== K_DEAD_TARGET || outSideTarget[ob + 3] !== K_DEAD_TARGET || olLen[index3D] > 0) {
            this.markCellFlowActive(cell);
          }
        } else {
          outSideFlow[ob] = 0; outSideFlow[ob + 1] = 0; outSideFlow[ob + 2] = 0; outSideFlow[ob + 3] = 0;
          outSideTarget[ob] = K_DEAD_TARGET; outSideTarget[ob + 1] = K_DEAD_TARGET;
          outSideTarget[ob + 2] = K_DEAD_TARGET; outSideTarget[ob + 3] = K_DEAD_TARGET;
          olLen[index3D] = 0;
          slotVelX[index3D] = 0;
          slotVelY[index3D] = 0;
          if (depth > 0 || ovf > 0) {
            this.markCellActiveAndDirty(cell);
          }
        }
      }

      if (becameWet) {
        let nc = this.activeCount;
        if (isInterior[cell] && activeStamp[cell] !== gen) { activeStamp[cell] = gen; list[nc++] = cell; }
        const cB = cell - stride;
        if (isInterior[cB] && activeStamp[cB] !== gen) { activeStamp[cB] = gen; list[nc++] = cB; }
        const cL = cell - 1;
        if (isInterior[cL] && activeStamp[cL] !== gen) { activeStamp[cL] = gen; list[nc++] = cL; }
        const cT = cell + stride;
        if (isInterior[cT] && activeStamp[cT] !== gen) { activeStamp[cT] = gen; list[nc++] = cT; }
        const cR = cell + 1;
        if (isInterior[cR] && activeStamp[cR] !== gen) { activeStamp[cR] = gen; list[nc++] = cR; }
        this.activeCount = nc;
      }
    }
    this.tickEvapLossAccum += evapSum;
  }

  private waterParametersUpdateHot(dt: number, isLastMacro: boolean, isLastMicro: boolean): void {
    const fround = Math.fround;
    const stride = this.stride, vs = this.verticalStride;
    const offsets = this.dirOffsets;
    const dfLen = this.dfLen;
    const list = this.hotCells;
    const count = this.hotCount;
    const colCount = this.colCount;
    const blf = this.baseLevelFlows;
    const outSideFlow = this.outSideFlow;
    const outSideTarget = this.outSideTarget;
    const olLen = this.olLen;
    const colFloor = this.colFloor;
    const colCeiling = this.colCeiling;
    const colWaterDepth = this.colWaterDepth;
    const colOldWaterDepth = this.colOldWaterDepth;
    const colOverflow = this.colOverflow;
    const clusterSaturation = this.clusterSaturation;
    const slotVelX = this.slotVelX;
    const slotVelY = this.slotVelY;
    const subBalancingScaler = this.subBalancingScaler;
    const maxColH = this.maxColumnHeight;
    const anyDirected = this.dfCursor > 0;
    const evapScaleF = fround(this.evapScale);
    let evapSum = 0;

    for (let idx = 0; idx < count; idx++) {
      const cell = list[idx];
      const levels = colCount[cell];
      const hasDirected = anyDirected && (dfLen[cell] > 0 || dfLen[cell - stride] > 0 || dfLen[cell - 1] > 0 ||
        dfLen[cell + stride] > 0 || dfLen[cell + 1] > 0);
      let becameWet = false;

      for (let level = 0; level < levels; level++) {
        const index3D = level === 0 ? cell : level * vs + cell;

        let balance = 0;
        let fx0 = 0, fx1 = 0, fx2 = 0, fx3 = 0;
        const ob = index3D * 4;
        outSideFlow[ob] = 0; outSideFlow[ob + 1] = 0; outSideFlow[ob + 2] = 0; outSideFlow[ob + 3] = 0;
        outSideTarget[ob] = K_DEAD_TARGET; outSideTarget[ob + 1] = K_DEAD_TARGET;
        outSideTarget[ob + 2] = K_DEAD_TARGET; outSideTarget[ob + 3] = K_DEAD_TARGET;
        olLen[index3D] = 0;

        if (level === 0) {
          const b = cell * 4;
          const n0 = cell - stride;
          const n1 = cell - 1;
          const n2 = cell + stride;
          const n3 = cell + 1;

          const out0 = blf[b];
          const in0 = blf[n0 * 4 + OFF_TOP];
          const bal0 = fround(in0 - out0);
          if (out0 > 0) {
            const v0 = fround(out0 - fround(in0 * subBalancingScaler));
            if (v0 > 0) { outSideTarget[ob] = n0; outSideFlow[ob] = v0; }
          }

          const out1 = blf[b + 1];
          const in1 = blf[n1 * 4 + OFF_RIGHT];
          const bal1 = fround(in1 - out1);
          if (out1 > 0) {
            const v1 = fround(out1 - fround(in1 * subBalancingScaler));
            if (v1 > 0) { outSideTarget[ob + 1] = n1; outSideFlow[ob + 1] = v1; }
          }

          const out2 = blf[b + 2];
          const in2 = blf[n2 * 4 + OFF_BOTTOM];
          const bal2 = fround(in2 - out2);
          if (out2 > 0) {
            const v2 = fround(out2 - fround(in2 * subBalancingScaler));
            if (v2 > 0) { outSideTarget[ob + 2] = n2; outSideFlow[ob + 2] = v2; }
          }

          const out3 = blf[b + 3];
          const in3 = blf[n3 * 4 + OFF_LEFT];
          const bal3 = fround(in3 - out3);
          balance = fround(balance + fround(fround(bal0 + bal2) + fround(bal1 + bal3)));
          if (out3 > 0) {
            const v3 = fround(out3 - fround(in3 * subBalancingScaler));
            if (v3 > 0) { outSideTarget[ob + 3] = n3; outSideFlow[ob + 3] = v3; }
          }

          if (isLastMicro && isLastMacro) {
            fx0 = out0 - in0;
            fx1 = out1 - in1;
            fx2 = out2 - in2;
            fx3 = out3 - in3;
          }
        }

        if (hasDirected) {
          let db0 = 0, db1 = 0, db2 = 0, db3 = 0;
          for (let dirIdx = 0; dirIdx < 4; dirIdx++) {
            const nCell = cell + offsets[dirIdx];
            if (dfLen[cell] === 0 && dfLen[nCell] === 0) continue;
            let dirBal = 0;
            for (let k = 0; k < colCount[nCell]; k++) {
              if (k === 0 && level === 0) continue;
              const tgt3D = nCell + k * vs;
              const mine = this.sumDirected(cell, index3D, tgt3D);
              const theirs = this.sumDirected(nCell, tgt3D, index3D);
              dirBal = fround(dirBal + fround(theirs - mine));
              const v = fround(mine - fround(theirs * subBalancingScaler));
              if (v > 0) this.publishSideFlow(index3D, dirIdx, v, tgt3D);
              if (isLastMicro && isLastMacro) {
                const net = mine - theirs;
                if (dirIdx === 0) fx0 += net;
                else if (dirIdx === 1) fx1 += net;
                else if (dirIdx === 2) fx2 += net;
                else fx3 += net;
              }
            }
            if (dirIdx === 0) db0 = dirBal;
            else if (dirIdx === 1) db1 = dirBal;
            else if (dirIdx === 2) db2 = dirBal;
            else db3 = dirBal;
          }
          balance = fround(balance + fround(fround(db0 + db2) + fround(db1 + db3)));
        }

        const depth = colWaterDepth[index3D];
        const ovf = colOverflow[index3D];
        if (depth === 0 && ovf === 0 && balance === 0) {
          if (isLastMicro && isLastMacro) {
            slotVelX[index3D] = 0;
            slotVelY[index3D] = 0;
          }
          continue;
        }

        let delta: number;
        let evapAmt = 0;
        if (evapScaleF > 0) {
          const speed = !(depth < K_FASTEVAPORATIONDEPTHTHRESHOLD)
            ? 0.00010000000474974513
            : 0.0010000000474974513;
          const s = clusterSaturation[cell];
          const evapMod = fround(EVAP_MOD_TABLE[s > 9 ? 9 : s]);
          const evapStep = evapScaleF === 1 ? fround(speed * evapMod) : fround(fround(speed * evapMod) * evapScaleF);
          evapAmt = fround(evapStep * dt);
          delta = fround(fround(balance - evapStep) * dt);
        } else {
          delta = fround(balance * dt);
        }

        const floor = colFloor[index3D];
        const ceiling = colCeiling[index3D];
        const preTotal = fround(depth + ovf);
        const total = fround(preTotal + delta);
        const height = ceiling - floor;
        colOldWaterDepth[index3D] = depth;
        if (total < 0) {
          colWaterDepth[index3D] = 0;
          colOverflow[index3D] = 0;
          if (evapAmt > 0) {
            const avail = fround(preTotal + fround(balance * dt));
            if (avail > 0) evapSum += avail < evapAmt ? avail : evapAmt;
          }
        } else if (total > height) {
          colWaterDepth[index3D] = height;
          const cap = fround((maxColH - ceiling) / 8.0);
          const exc = fround(total - height);
          colOverflow[index3D] = exc < cap ? exc : cap;
          if (evapAmt > 0) evapSum += evapAmt;
        } else {
          colWaterDepth[index3D] = total;
          colOverflow[index3D] = 0;
          if (evapAmt > 0) evapSum += evapAmt;
        }

        if (colWaterDepth[index3D] > 0 || colOverflow[index3D] > 0) {
          if (depth === 0 && ovf === 0) becameWet = true;
          if (isLastMicro && isLastMacro) {
            slotVelX[index3D] = fround(0.5 * (fx3 - fx1));
            slotVelY[index3D] = fround(0.5 * (fx2 - fx0));
          }
          this.markCellActiveAndDirty(cell);
        } else {
          outSideFlow[ob] = 0; outSideFlow[ob + 1] = 0; outSideFlow[ob + 2] = 0; outSideFlow[ob + 3] = 0;
          outSideTarget[ob] = K_DEAD_TARGET; outSideTarget[ob + 1] = K_DEAD_TARGET;
          outSideTarget[ob + 2] = K_DEAD_TARGET; outSideTarget[ob + 3] = K_DEAD_TARGET;
          olLen[index3D] = 0;
          slotVelX[index3D] = 0;
          slotVelY[index3D] = 0;
          if (depth > 0 || ovf > 0) {
            this.markCellActiveAndDirty(cell);
          }
        }
      }

      if (becameWet) this.activateNewlyWetCell(cell);
    }
    this.tickEvapLossAccum += evapSum;
  }

  /** [§7] SetWaterDepth. mapTop = maxColumnHeight. */
  private setWaterDepth(index3D: number, delta: number): void {
    const fround = Math.fround;
    const floor = this.colFloor[index3D];
    const ceiling = this.colCeiling[index3D];
    const wd = this.colWaterDepth[index3D];
    const ovf = this.colOverflow[index3D];
    const total = fround(fround(wd + ovf) + delta);
    const height = ceiling - floor;
    this.colOldWaterDepth[index3D] = wd;
    if (total < 0) {
      this.colWaterDepth[index3D] = 0;
      this.colOverflow[index3D] = 0;
    } else if (total > height) {
      this.colWaterDepth[index3D] = height;
      const cap = fround((this.maxColumnHeight - ceiling) / 8.0);
      const exc = fround(total - height);
      this.colOverflow[index3D] = exc < cap ? exc : cap;
    } else {
      this.colWaterDepth[index3D] = total;
      this.colOverflow[index3D] = 0;
    }
  }

  // ═══════════════════════════════════════════════════════════════
  //  [§8] CONTAMINATION (skipped when hasContamination is false)
  // ═══════════════════════════════════════════════════════════════
  private simulateContaminationActive(dt: number, skipHot: boolean, hotOnly: boolean): void {
    const fround = Math.fround;
    const vs = this.verticalStride, stride = this.stride, cc = this.cellCount;
    const offsets = this.dirOffsets;
    const list = hotOnly ? this.hotCells : this.activeCells;
    const count = hotOnly ? this.hotCount : this.activeCount;
    const hotFlag = this.hotFlag;
    const colCount = this.colCount;
    const colFloor = this.colFloor;
    const colCeiling = this.colCeiling;
    const colWaterDepth = this.colWaterDepth;
    const colOverflow = this.colOverflow;
    const colContam = this.colContamination;
    const contamBuf = this.contaminationsBuffer;
    const outSideTarget = this.outSideTarget;
    const outSideFlow = this.outSideFlow;
    const olLen = this.olLen;
    const bld = this.baseLevelDiffusions;
    const tdCount = this.targetedDiffusionCount;
    const hasHeightLimits = this.hasHeightLimits;
    const hasDirLimits = this.hasDirLimits;
    const cellHasHL = this.cellHasHeightLimit;
    const hl = this.heightLimits;
    const hlLen = hl.length;
    const limDirs = this.limitedDirections;
    const hasOneWay = this.hasOneWayValves;
    const cellHasOW = this.cellHasOneWay;
    const noLimits = !hasHeightLimits && !hasDirLimits && !this.hasUndershotLimits && !hasOneWay;

    for (let idx = 0; idx < count; idx++) {
      const cell = list[idx];
      if (skipHot && hotFlag[cell] !== 0) continue;
      const levels = colCount[cell];

      if (noLimits && levels === 1) {
        const n0 = cell - stride;
        const n1 = cell - 1;
        const n2 = cell + stride;
        const n3 = cell + 1;
        if (colCount[n0] === 1 && colCount[n1] === 1 && colCount[n2] === 1 && colCount[n3] === 1) {
          const srcDepth = colWaterDepth[cell];
          const srcOvf = colOverflow[cell];
          const curC = colContam[cell];
          const sB = cell * 4;
          const olS = olLen[cell];
          const cb = cell * 4;

          // Quick clean-water check: if cell and all 4 neighbors have 0 contam, skip advection & diffusion math
          if (curC <= 0 && colContam[n0] <= 0 && colContam[n1] <= 0 && colContam[n2] <= 0 && colContam[n3] <= 0) {
            contamBuf[cell] = 0;
            continue;
          }

          const srcFloor = colFloor[cell];
          const srcSurf = fround(fround(srcFloor + srcDepth) + fround(srcOvf * 8.0));
          let inVol = 0, inContMass = 0, dCount = 0;

          // d = 0 (neighbor n0 = cell - stride, revD = 2)
          {
            const tB = n0 * 4 + 2;
            const flowIn = (skipHot && hotFlag[n0] !== 0) ? 0
              : (outSideTarget[tB] === cell ? outSideFlow[tB] : (olLen[n0] === 0 ? 0 : this.readPrevFlowList(n0, cell)));
            const flowOut = outSideTarget[sB] === n0 ? outSideFlow[sB] : (olS === 0 ? 0 : this.readPrevFlowList(cell, n0));
            const net = fround(flowIn - flowOut);
            if (net !== 0) {
              const vol = fround(net * dt);
              if (vol > 0) {
                inVol = fround(inVol + vol);
                const tgtC = colContam[n0];
                if (tgtC > 0) inContMass = fround(inContMass + fround(vol * tgtC));
              }
              if ((net > -K_DIFFUSIONOUTFLOWLIMIT && net < K_DIFFUSIONOUTFLOWLIMIT) && srcDepth > 0) {
                const tgtDepth = colWaterDepth[n0];
                if (tgtDepth > 0) {
                  const tgtSurf = fround(fround(colFloor[n0] + tgtDepth) + fround(colOverflow[n0] * 8.0));
                  const sd = srcSurf - tgtSurf;
                  if (sd >= -K_DIFFUSIONDEPTHLIMIT && sd <= K_DIFFUSIONDEPTHLIMIT) {
                    bld[cb] = 1; dCount++;
                  }
                }
              }
            }
          }
          // d = 1 (neighbor n1 = cell - 1, revD = 3)
          {
            const tB = n1 * 4 + 3;
            const flowIn = (skipHot && hotFlag[n1] !== 0) ? 0
              : (outSideTarget[tB] === cell ? outSideFlow[tB] : (olLen[n1] === 0 ? 0 : this.readPrevFlowList(n1, cell)));
            const flowOut = outSideTarget[sB + 1] === n1 ? outSideFlow[sB + 1] : (olS === 0 ? 0 : this.readPrevFlowList(cell, n1));
            const net = fround(flowIn - flowOut);
            if (net !== 0) {
              const vol = fround(net * dt);
              if (vol > 0) {
                inVol = fround(inVol + vol);
                const tgtC = colContam[n1];
                if (tgtC > 0) inContMass = fround(inContMass + fround(vol * tgtC));
              }
              if ((net > -K_DIFFUSIONOUTFLOWLIMIT && net < K_DIFFUSIONOUTFLOWLIMIT) && srcDepth > 0) {
                const tgtDepth = colWaterDepth[n1];
                if (tgtDepth > 0) {
                  const tgtSurf = fround(fround(colFloor[n1] + tgtDepth) + fround(colOverflow[n1] * 8.0));
                  const sd = srcSurf - tgtSurf;
                  if (sd >= -K_DIFFUSIONDEPTHLIMIT && sd <= K_DIFFUSIONDEPTHLIMIT) {
                    bld[cb + 1] = 1; dCount++;
                  }
                }
              }
            }
          }
          // d = 2 (neighbor n2 = cell + stride, revD = 0)
          {
            const tB = n2 * 4;
            const flowIn = (skipHot && hotFlag[n2] !== 0) ? 0
              : (outSideTarget[tB] === cell ? outSideFlow[tB] : (olLen[n2] === 0 ? 0 : this.readPrevFlowList(n2, cell)));
            const flowOut = outSideTarget[sB + 2] === n2 ? outSideFlow[sB + 2] : (olS === 0 ? 0 : this.readPrevFlowList(cell, n2));
            const net = fround(flowIn - flowOut);
            if (net !== 0) {
              const vol = fround(net * dt);
              if (vol > 0) {
                inVol = fround(inVol + vol);
                const tgtC = colContam[n2];
                if (tgtC > 0) inContMass = fround(inContMass + fround(vol * tgtC));
              }
              if ((net > -K_DIFFUSIONOUTFLOWLIMIT && net < K_DIFFUSIONOUTFLOWLIMIT) && srcDepth > 0) {
                const tgtDepth = colWaterDepth[n2];
                if (tgtDepth > 0) {
                  const tgtSurf = fround(fround(colFloor[n2] + tgtDepth) + fround(colOverflow[n2] * 8.0));
                  const sd = srcSurf - tgtSurf;
                  if (sd >= -K_DIFFUSIONDEPTHLIMIT && sd <= K_DIFFUSIONDEPTHLIMIT) {
                    bld[cb + 2] = 1; dCount++;
                  }
                }
              }
            }
          }
          // d = 3 (neighbor n3 = cell + 1, revD = 1)
          {
            const tB = n3 * 4 + 1;
            const flowIn = (skipHot && hotFlag[n3] !== 0) ? 0
              : (outSideTarget[tB] === cell ? outSideFlow[tB] : (olLen[n3] === 0 ? 0 : this.readPrevFlowList(n3, cell)));
            const flowOut = outSideTarget[sB + 3] === n3 ? outSideFlow[sB + 3] : (olS === 0 ? 0 : this.readPrevFlowList(cell, n3));
            const net = fround(flowIn - flowOut);
            if (net !== 0) {
              const vol = fround(net * dt);
              if (vol > 0) {
                inVol = fround(inVol + vol);
                const tgtC = colContam[n3];
                if (tgtC > 0) inContMass = fround(inContMass + fround(vol * tgtC));
              }
              if ((net > -K_DIFFUSIONOUTFLOWLIMIT && net < K_DIFFUSIONOUTFLOWLIMIT) && srcDepth > 0) {
                const tgtDepth = colWaterDepth[n3];
                if (tgtDepth > 0) {
                  const tgtSurf = fround(fround(colFloor[n3] + tgtDepth) + fround(colOverflow[n3] * 8.0));
                  const sd = srcSurf - tgtSurf;
                  if (sd >= -K_DIFFUSIONDEPTHLIMIT && sd <= K_DIFFUSIONDEPTHLIMIT) {
                    bld[cb + 3] = 1; dCount++;
                  }
                }
              }
            }
          }

          if (dCount > 0) tdCount[cell] = dCount;
          if (inVol > 0) {
            const eff = fround(srcDepth + fround(srcOvf * 8.0));
            if (eff > 0) {
              const cont = curC > 0 ? curC : 0;
              const r = fround(cont + fround(fround(inContMass - fround(cont * inVol)) / eff));
              contamBuf[cell] = r > 0 ? (r < 1.0 ? r : 1.0) : 0;
            } else {
              contamBuf[cell] = inContMass > 0 ? fclamp01(fround(inContMass / inVol)) : 0;
            }
          } else {
            contamBuf[cell] = curC > 0 ? (curC < 1.0 ? curC : 1.0) : 0;
          }
          continue;
        }
      }

      for (let level = 0; level < levels; level++) {
        const index3D = level === 0 ? cell : level * vs + cell;
        const srcDepth = colWaterDepth[index3D];
        const srcOvf = colOverflow[index3D];
        const srcFloor = colFloor[index3D];
        const srcSurf = fround(fround(srcFloor + srcDepth) + fround(srcOvf * 8.0));
        const srcDirLim = hasDirLimits ? limDirs[index3D] : 0;
        const olS = olLen[index3D];

        let inVol = 0, inContMass = 0;
        for (let d = 0; d < 4; d++) {
          const dir = offsets[d];
          const nCell = cell + dir;
          const nCount = colCount[nCell];
          const revD = (d + 2) & 3;
          const tgtHasHL = hasHeightLimits && cellHasHL[nCell] !== 0;
          const nIsHot = skipHot && hotFlag[nCell] !== 0;

          for (let k = 0; k < nCount; k++) {
            const tgt3D = k === 0 ? nCell : nCell + k * vs;
            const tB = tgt3D * 4 + revD;
            const sB = index3D * 4 + d;
            const flowIn = nIsHot ? 0 : (outSideTarget[tB] === index3D
              ? outSideFlow[tB]
              : (olLen[tgt3D] === 0 ? 0 : this.readPrevFlowList(tgt3D, index3D)));
            const flowOut = outSideTarget[sB] === tgt3D
              ? outSideFlow[sB]
              : (olS === 0 ? 0 : this.readPrevFlowList(index3D, tgt3D));
            const net = fround(flowIn - flowOut);
            if (net === 0) continue;

            const vol = fround(net * dt);
            if (vol > 0) {
              inVol = fround(inVol + vol);
              const tgtC = colContam[tgt3D];
              if (tgtC > 0) inContMass = fround(inContMass + fround(vol * tgtC));
            }

            // Inline canDiffuse(index3D, tgt3D, net, cell, nCell)
            if (Math.abs(net) < K_DIFFUSIONOUTFLOWLIMIT && srcDepth > 0) {
              const tgtDepth = colWaterDepth[tgt3D];
              if (tgtDepth > 0) {
                let allowHL = true;
                if (tgtHasHL) {
                  const tgtFloor = colFloor[tgt3D];
                  const maxFloor = srcFloor > tgtFloor ? srcFloor : tgtFloor;
                  const hlIdx = maxFloor * cc + nCell;
                  if (hlIdx < hlLen && hl[hlIdx] >= 0) {
                    allowHL = srcDepth > 1 && tgtDepth > 1;
                  }
                }
                if (allowHL) {
                  let allowDir = true;
                  if (hasDirLimits) {
                    const tLim = limDirs[tgt3D];
                    allowDir = (tLim === 0 || tLim === dir) && (srcDirLim === 0 || srcDirLim === -dir);
                  }
                  if (allowDir && hasOneWay) {
                    const tgtFloor = colFloor[tgt3D];
                    const maxFloor = srcFloor > tgtFloor ? srcFloor : tgtFloor;
                    const minCeil = colCeiling[index3D] < colCeiling[tgt3D] ? colCeiling[index3D] : colCeiling[tgt3D];
                    if (cellHasOW[cell] !== 0 && this.scanOneWay(cell, maxFloor, minCeil) !== 0) {
                      allowDir = false;
                    } else if (cellHasOW[nCell] !== 0 && this.scanOneWay(nCell, maxFloor, minCeil) !== 0) {
                      allowDir = false;
                    }
                  }
                  if (allowDir) {
                    const tgtSurf = fround(fround(colFloor[tgt3D] + tgtDepth) + fround(colOverflow[tgt3D] * 8.0));
                    if (Math.abs(fround(srcSurf - tgtSurf)) <= K_DIFFUSIONDEPTHLIMIT) {
                      if (level === 0 && k === 0) bld[cell * 4 + d] = 1;
                      else this.addTargetedDiffusion(cell, tgt3D, index3D);
                      tdCount[index3D]++;
                    }
                  }
                }
              }
            }
          }
        }

        const eff = fround(srcDepth + fround(srcOvf * 8.0));
        if (inVol > 0) {
          if (eff > 0) {
            const curC = colContam[index3D];
            const cont = curC > 0 ? curC : 0;
            const r = fround(cont + fround(fround(inContMass - fround(cont * inVol)) / eff));
            contamBuf[index3D] = r > 0 ? (r < 1.0 ? r : 1.0) : 0;
          } else {
            contamBuf[index3D] = inContMass > 0 ? fclamp01(fround(inContMass / inVol)) : 0;
          }
        } else {
          const curC = colContam[index3D];
          contamBuf[index3D] = curC > 0 ? (curC < 1.0 ? curC : 1.0) : 0;
        }
      }
    }
  }

  private updateContaminationActive(dt: number, skipHot: boolean, hotOnly: boolean): void {
    const fround = Math.fround;
    const vs = this.verticalStride, stride = this.stride;
    const list = hotOnly ? this.hotCells : this.activeCells;
    const count = hotOnly ? this.hotCount : this.activeCount;
    const hotFlag = this.hotFlag;
    const colCount = this.colCount;
    const colWaterDepth = this.colWaterDepth;
    const colContam = this.colContamination;
    const contamBuf = this.contaminationsBuffer;
    const tdCount = this.targetedDiffusionCount;
    const bld = this.baseLevelDiffusions;
    const tdStart = this.tdStart, tdLen = this.tdLen;
    const tdOrigin = this.tdOrigin, tdTarget = this.tdTarget;
    const diffRate = 0.44999998807907104; // F32(K_DIFFUSIONRATE)
    const anyTargeted = this.tdCursor > 0;

    for (let idx = 0; idx < count; idx++) {
      const cell = list[idx];
      if (skipHot && hotFlag[cell] !== 0) continue;
      const levels = colCount[cell];

      if (levels === 1 && (!anyTargeted || tdLen[cell] === 0)) {
        const depth = colWaterDepth[cell];
        if (!(depth > 0)) { colContam[cell] = 0; continue; }
        const cbVal = contamBuf[cell];
        const rawSrc = colContam[cell];
        const n0 = cell - stride, n1 = cell - 1, n2 = cell + stride, n3 = cell + 1;
        if (cbVal === 0 && rawSrc <= 0 &&
            contamBuf[n0] === 0 && contamBuf[n1] === 0 && contamBuf[n2] === 0 && contamBuf[n3] === 0) {
          colContam[cell] = 0;
          continue;
        }
        const tdc = tdCount[cell];
        if (tdc === 0) {
          const nextC = cbVal > 0 ? (cbVal < 1.0 ? cbVal : 1.0) : 0;
          if (Math.abs(nextC - rawSrc) > 1e-4) this.markCellActiveAndDirty(cell);
          colContam[cell] = nextC;
          continue;
        }
        const safeSrc = rawSrc > 0 ? rawSrc : 0;
        let sum = 0;
        const frac = fround(1.0 / (tdc > 1 ? tdc : 1));
        const cb = cell * 4;
        if (bld[cb]) {
          const rawTgt = contamBuf[n0];
          if (safeSrc > 0 || rawTgt > 0) {
            const tgtDepth = colWaterDepth[n0];
            if (tgtDepth > 0) {
              const tgtCont = rawTgt > 0 ? rawTgt : 0;
              const delta = fround(tgtCont - safeSrc);
              const amt = delta > 0 ? fmin(delta, fround(frac * tgtCont)) : fmax(delta, fround(-fround(frac * safeSrc)));
              sum = fround(sum + fround(fround(tgtDepth / fround(depth + tgtDepth)) * fround(amt * diffRate)));
            }
          }
        }
        if (bld[cb + 1]) {
          const rawTgt = contamBuf[n1];
          if (safeSrc > 0 || rawTgt > 0) {
            const tgtDepth = colWaterDepth[n1];
            if (tgtDepth > 0) {
              const tgtCont = rawTgt > 0 ? rawTgt : 0;
              const delta = fround(tgtCont - safeSrc);
              const amt = delta > 0 ? fmin(delta, fround(frac * tgtCont)) : fmax(delta, fround(-fround(frac * safeSrc)));
              sum = fround(sum + fround(fround(tgtDepth / fround(depth + tgtDepth)) * fround(amt * diffRate)));
            }
          }
        }
        if (bld[cb + 2]) {
          const rawTgt = contamBuf[n2];
          if (safeSrc > 0 || rawTgt > 0) {
            const tgtDepth = colWaterDepth[n2];
            if (tgtDepth > 0) {
              const tgtCont = rawTgt > 0 ? rawTgt : 0;
              const delta = fround(tgtCont - safeSrc);
              const amt = delta > 0 ? fmin(delta, fround(frac * tgtCont)) : fmax(delta, fround(-fround(frac * safeSrc)));
              sum = fround(sum + fround(fround(tgtDepth / fround(depth + tgtDepth)) * fround(amt * diffRate)));
            }
          }
        }
        if (bld[cb + 3]) {
          const rawTgt = contamBuf[n3];
          if (safeSrc > 0 || rawTgt > 0) {
            const tgtDepth = colWaterDepth[n3];
            if (tgtDepth > 0) {
              const tgtCont = rawTgt > 0 ? rawTgt : 0;
              const delta = fround(tgtCont - safeSrc);
              const amt = delta > 0 ? fmin(delta, fround(frac * tgtCont)) : fmax(delta, fround(-fround(frac * safeSrc)));
              sum = fround(sum + fround(fround(tgtDepth / fround(depth + tgtDepth)) * fround(amt * diffRate)));
            }
          }
        }
        const r = fround(cbVal + fround(sum * dt));
        const nextC = r > 0 ? (r < 1.0 ? r : 1.0) : 0;
        if (Math.abs(nextC - rawSrc) > 1e-4) this.markCellActiveAndDirty(cell);
        colContam[cell] = nextC;
        continue;
      }

      for (let level = 0; level < levels; level++) {
        const index3D = level === 0 ? cell : level * vs + cell;
        const depth = colWaterDepth[index3D];
        if (!(depth > 0)) { colContam[index3D] = 0; continue; }

        const rawSrc = colContam[index3D];
        const safeSrc = rawSrc > 0 ? rawSrc : 0;
        let sum = 0;
        const tdc = tdCount[index3D];
        const frac = fround(1.0 / (tdc > 1 ? tdc : 1));

        if (level === 0) {
          const cb = cell * 4;
          if (bld[cb]) {
            const tgt = cell - stride;
            const rawTgt = contamBuf[tgt];
            if (safeSrc > 0 || rawTgt > 0) {
              const tgtDepth = colWaterDepth[tgt];
              if (tgtDepth > 0) {
                const tgtCont = rawTgt > 0 ? rawTgt : 0;
                const delta = fround(tgtCont - safeSrc);
                const amt = delta > 0
                  ? fmin(delta, fround(frac * tgtCont))
                  : fmax(delta, fround(-fround(frac * safeSrc)));
                sum = fround(sum + fround(fround(tgtDepth / fround(depth + tgtDepth)) * fround(amt * diffRate)));
              }
            }
          }
          if (bld[cb + 1]) {
            const tgt = cell - 1;
            const rawTgt = contamBuf[tgt];
            if (safeSrc > 0 || rawTgt > 0) {
              const tgtDepth = colWaterDepth[tgt];
              if (tgtDepth > 0) {
                const tgtCont = rawTgt > 0 ? rawTgt : 0;
                const delta = fround(tgtCont - safeSrc);
                const amt = delta > 0
                  ? fmin(delta, fround(frac * tgtCont))
                  : fmax(delta, fround(-fround(frac * safeSrc)));
                sum = fround(sum + fround(fround(tgtDepth / fround(depth + tgtDepth)) * fround(amt * diffRate)));
              }
            }
          }
          if (bld[cb + 2]) {
            const tgt = cell + stride;
            const rawTgt = contamBuf[tgt];
            if (safeSrc > 0 || rawTgt > 0) {
              const tgtDepth = colWaterDepth[tgt];
              if (tgtDepth > 0) {
                const tgtCont = rawTgt > 0 ? rawTgt : 0;
                const delta = fround(tgtCont - safeSrc);
                const amt = delta > 0
                  ? fmin(delta, fround(frac * tgtCont))
                  : fmax(delta, fround(-fround(frac * safeSrc)));
                sum = fround(sum + fround(fround(tgtDepth / fround(depth + tgtDepth)) * fround(amt * diffRate)));
              }
            }
          }
          if (bld[cb + 3]) {
            const tgt = cell + 1;
            const rawTgt = contamBuf[tgt];
            if (safeSrc > 0 || rawTgt > 0) {
              const tgtDepth = colWaterDepth[tgt];
              if (tgtDepth > 0) {
                const tgtCont = rawTgt > 0 ? rawTgt : 0;
                const delta = fround(tgtCont - safeSrc);
                const amt = delta > 0
                  ? fmin(delta, fround(frac * tgtCont))
                  : fmax(delta, fround(-fround(frac * safeSrc)));
                sum = fround(sum + fround(fround(tgtDepth / fround(depth + tgtDepth)) * fround(amt * diffRate)));
              }
            }
          }
        }

        const tdS = tdStart[cell], tdN = tdLen[cell];
        for (let k = 0; k < tdN; k++) {
          const i = tdS + k;
          if (tdOrigin[i] === index3D) {
            const tgt = tdTarget[i];
            const rawTgt = contamBuf[tgt];
            if (safeSrc > 0 || rawTgt > 0) {
              const tgtDepth = colWaterDepth[tgt];
              if (tgtDepth > 0) {
                const tgtCont = rawTgt > 0 ? rawTgt : 0;
                const delta = fround(tgtCont - safeSrc);
                const amt = delta > 0
                  ? fmin(delta, fround(frac * tgtCont))
                  : fmax(delta, fround(-fround(frac * safeSrc)));
                sum = fround(sum + fround(fround(tgtDepth / fround(depth + tgtDepth)) * fround(amt * diffRate)));
              }
            }
          }
        }
        const r = fround(contamBuf[index3D] + fround(sum * dt));
        const nextC = r > 0 ? (r < 1.0 ? r : 1.0) : 0;
        if (Math.abs(nextC - colContam[index3D]) > 1e-4) {
          this.markCellActiveAndDirty(cell);
        }
        colContam[index3D] = nextC;
      }
    }
  }

  // ═══════════════════════════════════════════════════════════════
  //  [§9] SOURCES
  // ═══════════════════════════════════════════════════════════════
  getColumnSlot(cell: number, z: number): number {
    const vs = this.verticalStride;
    for (let k = 0; k < this.colCount[cell]; k++) {
      const slot = cell + k * vs;
      if (this.colFloor[slot] <= z && z < this.colCeiling[slot]) return slot;
    }
    return -1;
  }

  private updateWaterSources(dt: number): void {
    const F = F32(K_OVERFLOWPRESSUREFACTOR);
    const rampScale = (this.sourceRampTotal > 0 && this.sourceRampStep < this.sourceRampTotal)
      ? Math.max(0.15, this.sourceRampStep / this.sourceRampTotal)
      : 1.0;
    for (let s = 0; s < this.waterSources.length; s++) {
      const src = this.waterSources[s];
      const count = src.coords.length;
      if (count === 0) continue;
      const per = fdiv(fmul(fmul(dt, F32(src.currentStrength)), F32(rampScale)), F32(count));
      for (let c = 0; c < count; c++) {
        const coord = src.coords[c];
        const cell = this.cellAt(coord.x, coord.y);
        const col = this.getColumnSlot(cell, coord.z);
        if (col < 0) continue;
        const effOld = fadd(this.colWaterDepth[col], fmul(this.colOverflow[col], F));
        this.setWaterDepth(col, per);
        const effNew = fadd(this.colWaterDepth[col], fmul(this.colOverflow[col], F));
        if (effNew !== effOld) this.markCellActiveAndDirty(cell);
        if (!(effNew > 0)) { this.colContamination[col] = 0; continue; }
        const curC = this.colContamination[col] > 0 ? this.colContamination[col] : 0;
        const r = fdiv(
          fadd(fmul(curC, effOld),
               fmul(F32(src.contamination), fsub(effNew, effOld))),
          effNew);
        this.colContamination[col] = (r > 0) ? fmin(r, F32(K_MAXWATERCONTAMINATION)) : 0;
      }
    }
  }

  private updateWaterSourcesFiltered(dt: number, wantHot: 0 | 1): void {
    const F = F32(K_OVERFLOWPRESSUREFACTOR);
    const rampScale = (this.sourceRampTotal > 0 && this.sourceRampStep < this.sourceRampTotal)
      ? Math.max(0.15, this.sourceRampStep / this.sourceRampTotal)
      : 1.0;
    const hotFlag = this.hotFlag;
    for (let s = 0; s < this.waterSources.length; s++) {
      const src = this.waterSources[s];
      const count = src.coords.length;
      if (count === 0) continue;
      const per = fdiv(fmul(fmul(dt, F32(src.currentStrength)), F32(rampScale)), F32(count));
      for (let c = 0; c < count; c++) {
        const coord = src.coords[c];
        const cell = this.cellAt(coord.x, coord.y);
        const isHot = (hotFlag[cell] !== 0 || this.hotBorderStamp[cell] === this.hotBorderStampGen) ? 1 : 0;
        if (isHot !== wantHot) continue;
        const col = this.getColumnSlot(cell, coord.z);
        if (col < 0) continue;
        const effOld = fadd(this.colWaterDepth[col], fmul(this.colOverflow[col], F));
        this.setWaterDepth(col, per);
        const effNew = fadd(this.colWaterDepth[col], fmul(this.colOverflow[col], F));
        if (effNew !== effOld) this.markCellActiveAndDirty(cell);
        if (!(effNew > 0)) { this.colContamination[col] = 0; continue; }
        const curC = this.colContamination[col] > 0 ? this.colContamination[col] : 0;
        const r = fdiv(
          fadd(fmul(curC, effOld),
               fmul(F32(src.contamination), fsub(effNew, effOld))),
          effNew);
        this.colContamination[col] = (r > 0) ? fmin(r, F32(K_MAXWATERCONTAMINATION)) : 0;
      }
    }
  }

  // ═══════════════════════════════════════════════════════════════
  //  [§10] WATER CHANGES
  // ═══════════════════════════════════════════════════════════════
  private updateWaterChanges(): void {
    this.removedWater.clear();
    const F = F32(K_OVERFLOWPRESSUREFACTOR);
    for (let i = 0; i < this.waterChanges.length; i++) {
      const wc = this.waterChanges[i];
      const cell = this.cellAt(wc.x, wc.y);
      const col = this.getColumnSlot(cell, wc.z);
      if (col < 0) continue;
      this.wakeRegion(wc.x - 1, wc.x + 1, wc.y - 1, wc.y + 1);
      const effOld = fadd(this.colWaterDepth[col], fmul(this.colOverflow[col], F));
      const c = this.colContamination[col] > 0 ? this.colContamination[col] : 0;
      const volOld = fadd(this.colWaterDepth[col], this.colOverflow[col]);
      const dc = F32(wc.depthChange), dcc = F32(wc.contaminationChange);
      const clean = fmax(0, fadd(fmul(effOld, fsub(1, c)), fmul(dc, fsub(1, dcc))));
      const cont = fmax(0, fadd(fmul(effOld, c), fmul(dc, dcc)));
      this.setWaterDepth(col, fsub(fadd(clean, cont), effOld));
      const newTotal = fadd(clean, cont);
      this.colContamination[col] = !(newTotal > 0) ? 0 : fclamp01(fdiv(cont, newTotal));
      if (wc.depthChange < 0) {
        const after = fadd(this.colWaterDepth[col], this.colOverflow[col]);
        const cN = this.colContamination[col];
        const key = wc.y * this.mapX + wc.x;
        const entry = this.removedWater.get(key) || { clean: 0, contaminated: 0 };
        entry.clean = fadd(entry.clean, fsub(fmul(volOld, fsub(1, c)), fmul(after, fsub(1, cN))));
        entry.contaminated = fadd(entry.contaminated, fsub(fmul(volOld, c), fmul(after, cN)));
        this.removedWater.set(key, entry);
      }
    }
  }

  // ═══════════════════════════════════════════════════════════════
  //  [§11][§12][§13] TOPOLOGY + LIMITS
  // ═══════════════════════════════════════════════════════════════
  private recomputeGlobalModFlag(arr: Uint8Array): boolean {
    for (let i = 0; i < arr.length; i++) {
      if (arr[i] !== 0) return true;
    }
    return false;
  }

  public flushModifications(): void {
    this.applyQueuedModifications();
  }

  private applyQueuedModifications(): void {
    const cc = this.cellCount;
    const maxZ = this.mapHeight + 2;
    let wkDirty = false;
    while (this.modQueue.length > 0) {
      const mod = this.modQueue.shift()!;
      if (mod.x < 0 || mod.x >= this.mapX || mod.y < 0 || mod.y >= this.mapY || mod.z < 0 || mod.z >= maxZ) continue;
      const cell = this.cellAt(mod.x, mod.y);
      this.wakeRegion(mod.x - 1, mod.x + 1, mod.y - 1, mod.y + 1);
      switch (mod.kind) {
        case 'obstacle':
          if (mod.added) this.addObstacle(cell, mod.z, mod.obstacleType ?? 0);
          else this.removeObstacle(cell, mod.z, mod.obstacleType ?? 0);
          this.markCellActiveAndDirty(cell);
          break;
        case 'inflowLimit': {
          const idx = mod.z * cc + cell;
          this.inflowLimits[idx] = mod.added ? F32(mod.value!) : F32_MAX;
          if (mod.added) {
            this.cellHasInflowLimit[cell] = 1;
            this.hasInflowLimits = true;
          } else {
            let anyInCell = 0;
            for (let z = 0; z < maxZ; z++) {
              if (this.inflowLimits[z * cc + cell] < F32_MAX) { anyInCell = 1; break; }
            }
            this.cellHasInflowLimit[cell] = anyInCell;
            if (!anyInCell) this.hasInflowLimits = this.recomputeGlobalModFlag(this.cellHasInflowLimit);
          }
          break;
        }
        case 'heightLimit': {
          const idx = mod.z * cc + cell;
          this.heightLimits[idx] = mod.added ? F32(mod.value!) : -F32_MAX;
          if (mod.added) {
            this.cellHasHeightLimit[cell] = 1;
            this.hasHeightLimits = true;
          } else {
            let anyInCell = 0;
            for (let z = 0; z < maxZ; z++) {
              if (this.heightLimits[z * cc + cell] >= 0) { anyInCell = 1; break; }
            }
            this.cellHasHeightLimit[cell] = anyInCell;
            if (!anyInCell) this.hasHeightLimits = this.recomputeGlobalModFlag(this.cellHasHeightLimit);
          }
          break;
        }
        case 'undershotLimit': {
          const idx = mod.z * cc + cell;
          this.undershotLimits[idx] = mod.added ? F32(Math.max(0, Math.min(1, mod.value ?? 0))) : -F32_MAX;
          if (mod.added) {
            this.cellHasUndershot[cell] = 1;
            this.hasUndershotLimits = true;
          } else {
            let anyInCell = 0;
            for (let z = 0; z < maxZ; z++) {
              if (this.undershotLimits[z * cc + cell] >= 0) { anyInCell = 1; break; }
            }
            this.cellHasUndershot[cell] = anyInCell;
            if (!anyInCell) this.hasUndershotLimits = this.recomputeGlobalModFlag(this.cellHasUndershot);
          }
          break;
        }
        case 'waveKiller': {
          wkDirty = true;
          const idx = mod.z * cc + cell;
          const dampVal = mod.added ? F32(Math.max(0, Math.min(1, mod.value ?? 0.85))) : 0;
          const modeVal = mod.added && dampVal > 0 ? (mod.mode === 'floating' ? 2 : 1) : 0;
          const permVal = F32(Math.max(0.02, Math.min(0.80, mod.permeability ?? 0.22)));
          this.waveKillerDamping[idx] = dampVal;
          this.waveKillerMode[idx] = modeVal;
          this.waveKillerPermeability[idx] = permVal;
          if (dampVal > 0) {
            this.cellHasWaveKiller[cell] = 1;
            this.hasWaveKillers = true;
          } else {
            let anyInCell = 0;
            for (let z = 0; z < maxZ; z++) {
              if (this.waveKillerDamping[z * cc + cell] > 0) { anyInCell = 1; break; }
            }
            this.cellHasWaveKiller[cell] = anyInCell;
            if (!anyInCell) this.hasWaveKillers = this.recomputeGlobalModFlag(this.cellHasWaveKiller);
          }
          break;
        }
        case 'directionLimit': {
          const vs = this.verticalStride;
          for (let k = 0; k < this.colCount[cell]; k++)
            this.limitedDirections[cell + k * vs] = mod.added ? (mod.value! | 0) : 0;
          if (mod.added) {
            this.hasDirLimits = true;
          } else {
            let anyDir = false;
            for (let i = 0; i < this.limitedDirections.length; i++) {
              if (this.limitedDirections[i] !== 0) { anyDir = true; break; }
            }
            this.hasDirLimits = anyDir;
          }
          break;
        }
        case 'oneWayValve': {
          const idx = mod.z * cc + cell;
          const code = mod.added ? ((mod.value ?? 1) | 0) : 0;
          this.oneWayDirs[idx] = code;
          if (code !== 0) {
            this.cellHasOneWay[cell] = 1;
            this.hasOneWayValves = true;
          } else {
            let anyInCell = 0;
            for (let z = 0; z < maxZ; z++) {
              if (this.oneWayDirs[z * cc + cell] !== 0) { anyInCell = 1; break; }
            }
            this.cellHasOneWay[cell] = anyInCell;
            if (!anyInCell) this.hasOneWayValves = this.recomputeGlobalModFlag(this.cellHasOneWay);
          }
          break;
        }
      }
    }
    if (wkDirty) this.rebuildWaveKillerLinks();
  }

  private addObstacle(cell: number, z: number, type: 0 | 1 | 2): void {
    if (type !== 0) return;
    const col = this.getColumnSlot(cell, z);
    if (col < 0) return;
    const floor = this.colFloor[col], ceiling = this.colCeiling[col];
    if (floor === z) {
      if (ceiling - 1 === z) this.removeColumn(cell, col);
      else {
        this.colFloor[col] = (z + 1) | 0;
        this.colWaterDepth[col] = fmax(0, fsub(this.colWaterDepth[col], 1));
        this.colOldWaterDepth[col] = Math.min(this.colOldWaterDepth[col], this.colWaterDepth[col]);
        this.resetOutflowRecord(col);
      }
    } else if (ceiling - 1 === z) {
      this.colCeiling[col] = z | 0;
      const maxH = z - floor;
      if (this.colWaterDepth[col] > maxH) {
        this.colWaterDepth[col] = maxH;
        this.colOldWaterDepth[col] = Math.min(this.colOldWaterDepth[col], maxH);
      }
    } else {
      this.splitColumn(cell, col, z);
    }
  }

  private removeObstacle(cell: number, z: number, type: 0 | 1 | 2): void {
    if (type !== 0) return;
    const vs = this.verticalStride;
    let belowSlot = -1, aboveSlot = -1;
    for (let k = 0; k < this.colCount[cell]; k++) {
      const slot = cell + k * vs;
      if (this.colCeiling[slot] === z) belowSlot = slot;
      if (this.colFloor[slot] === z + 1) aboveSlot = slot;
    }
    if (belowSlot >= 0 && aboveSlot >= 0) this.mergeColumns(cell, belowSlot, aboveSlot);
    else if (belowSlot >= 0) this.colCeiling[belowSlot] = assertByte(z + 1, 'restore');
    else if (aboveSlot >= 0) this.colFloor[aboveSlot] = assertByte(z, 'restore');
    else this.insertColumn(cell, z, z + 1, 0, 0);
  }

  insertColumn(cell: number, floor: number, ceiling: number, depth: number, cont: number): void {
    const vs = this.verticalStride;
    const count = this.colCount[cell];
    if (count >= this.maxLevels) throw new Error('R8: stack overflow');
    let insertLevel = count;
    for (let k = 0; k < count; k++) {
      if (this.colFloor[cell + k * vs] > floor) { insertLevel = k; break; }
    }
    for (let k = count - 1; k >= insertLevel; k--) {
      const o = cell + k * vs, n = cell + (k + 1) * vs;
      this.colFloor[n] = this.colFloor[o]; this.colCeiling[n] = this.colCeiling[o];
      this.colWaterDepth[n] = this.colWaterDepth[o]; this.colOldWaterDepth[n] = this.colOldWaterDepth[o];
      this.colContamination[n] = this.colContamination[o]; this.colOverflow[n] = this.colOverflow[o];
      this.retargetSlotRefs(cell, o, n);
    }
    const slot = cell + insertLevel * vs;
    this.colFloor[slot] = assertByte(floor, 'ins floor');
    this.colCeiling[slot] = assertByte(ceiling, 'ins ceil');
    this.colWaterDepth[slot] = F32(depth);
    this.colOldWaterDepth[slot] = 0;
    this.colContamination[slot] = F32(cont);
    this.colOverflow[slot] = 0;
    this.resetOutflowRecord(slot);
    this.colCount[cell] = count + 1;
  }

  removeColumn(cell: number, slot: number): void {
    const vs = this.verticalStride;
    const level = (((slot - cell) / vs) | 0);
    const count = this.colCount[cell];
    this.retargetSlotRefs(cell, slot, K_DEAD_TARGET);
    for (let k = level; k < count - 1; k++) {
      const o = cell + (k + 1) * vs, n = cell + k * vs;
      this.colFloor[n] = this.colFloor[o]; this.colCeiling[n] = this.colCeiling[o];
      this.colWaterDepth[n] = this.colWaterDepth[o]; this.colOldWaterDepth[n] = this.colOldWaterDepth[o];
      this.colContamination[n] = this.colContamination[o]; this.colOverflow[n] = this.colOverflow[o];
      this.retargetSlotRefs(cell, o, n);
    }
    const tail = cell + (count - 1) * vs;
    this.colFloor[tail] = 0; this.colCeiling[tail] = 0;
    this.colWaterDepth[tail] = 0; this.colOldWaterDepth[tail] = 0;
    this.colContamination[tail] = 0; this.colOverflow[tail] = 0;
    this.resetOutflowRecord(tail);
    this.colCount[cell] = count - 1;
  }

  /** [§11] Split at z. Block [z, z+1). Upper [z+1, oldCeiling). */
  private splitColumn(cell: number, slot: number, z: number): void {
    const floor = this.colFloor[slot], ceiling = this.colCeiling[slot];
    const depth = this.colWaterDepth[slot], cont = this.colContamination[slot];
    const surface = floor + depth;
    this.colCeiling[slot] = assertByte(z, 'split');
    let upperDepth = 0, upperCont = 0;
    if (surface > z + 1) {
      upperDepth = surface - (z + 1);
      upperCont = cont;
      this.colWaterDepth[slot] = z - floor;
    }
    this.insertColumn(cell, z + 1, ceiling, upperDepth, upperCont);
  }

  private mergeColumns(cell: number, lo: number, hi: number): void {
    const d1 = this.colWaterDepth[lo], d2 = this.colWaterDepth[hi];
    const c1 = this.colContamination[lo], c2 = this.colContamination[hi];
    this.colCeiling[lo] = this.colCeiling[hi];
    this.colWaterDepth[lo] = fadd(d1, d2);
    const total = fadd(d1, d2);
    if (total > 0) {
      const s1 = c1 > 0 ? c1 : 0;
      const s2 = c2 > 0 ? c2 : 0;
      this.colContamination[lo] = fclamp01(fdiv(fadd(fmul(d1, s1), fmul(d2, s2)), total));
    }
    this.removeColumn(cell, hi);
  }

  private retargetSlotRefs(cell: number, oldSlot: number, newSlot: number): void {
    const stride = this.stride, vs = this.verticalStride;
    const offsets = [-stride, -1, stride, 1];
    for (let d = 0; d < 4; d++) {
      const nCell = cell + offsets[d];
      for (let k = 0; k < this.colCount[nCell]; k++) {
        const nSlot = nCell + k * vs;
        const b = nSlot * 4;
        for (let s = 0; s < 4; s++)
          if (this.outSideTarget[b + s] === oldSlot) this.outSideTarget[b + s] = newSlot;
        const olS = this.olStart[nSlot], olN = this.olLen[nSlot];
        for (let i = olS; i < olS + olN; i++)
          if (this.olTarget[i] === oldSlot) this.olTarget[i] = newSlot;
      }
    }
  }

  queueModification(mod: WaterModification): void { this.modQueue.push(mod); }

  adjustContaminationPacked(triplets: Float32Array, floatCount: number): void {
    const fround = Math.fround;
    const len = Math.min(triplets.length, floatCount);
    for (let i = 0; i + 2 < len; i += 3) {
      const x = triplets[i] | 0;
      const y = triplets[i + 1] | 0;
      const delta = triplets[i + 2];
      if (delta === 0 || x < 0 || x >= this.mapX || y < 0 || y >= this.mapY) continue;
      const cell = this.cellAt(x, y);
      const n = this.colCount[cell];
      if (n === 0) continue;
      let modified = false;
      for (let k = 0; k < n; k++) {
        const slot = this.slotAt(cell, k);
        if (this.colWaterDepth[slot] + this.colOverflow[slot] <= 0.002) continue;
        const prev = this.colContamination[slot];
        const next = fround(fclamp01(prev + delta));
        if (Math.abs(next - prev) > 1e-4) {
          this.colContamination[slot] = next;
          if (next > 0) this.hasContamination = true;
          modified = true;
        }
      }
      if (modified) {
        this.wakeRegion(x - 1, x + 1, y - 1, y + 1);
      }
    }
  }

  exportWaterState() {
    return {
      colWaterDepth: this.colWaterDepth.slice(),
      colOldWaterDepth: this.colOldWaterDepth.slice(),
      colContamination: this.colContamination.slice(),
      colOverflow: this.colOverflow.slice(),
      hasContamination: this.hasContamination,
      sourceRampStep: this.sourceRampStep,
      sourceRampTotal: this.sourceRampTotal,
    };
  }

  importWaterState(state: {
    colWaterDepth: Float32Array | ArrayLike<number>;
    colOldWaterDepth?: Float32Array | ArrayLike<number>;
    colContamination?: Float32Array | ArrayLike<number>;
    colOverflow?: Float32Array | ArrayLike<number>;
    hasContamination?: boolean;
    sourceRampStep?: number;
    sourceRampTotal?: number;
  }): void {
    const len = Math.min(this.colWaterDepth.length, state.colWaterDepth.length);
    let foundContam = Boolean(state.hasContamination);
    for (let i = 0; i < len; i++) {
      const h = Math.max(0, this.colCeiling[i] - this.colFloor[i]);
      const d = Math.max(0, state.colWaterDepth[i] || 0);
      this.colWaterDepth[i] = F32(d > h ? h : d);
      this.colOldWaterDepth[i] = F32(
        state.colOldWaterDepth ? Math.min(h, Math.max(0, state.colOldWaterDepth[i] || 0)) : this.colWaterDepth[i]
      );
      const c = state.colContamination ? fclamp01(state.colContamination[i] || 0) : 0;
      this.colContamination[i] = F32(c);
      if (c > 0) foundContam = true;
      this.colOverflow[i] = F32(state.colOverflow ? Math.max(0, state.colOverflow[i] || 0) : 0);
      this.prevMacroDepth[i] = F32(this.colWaterDepth[i] + this.colOverflow[i]);
    }
    this.hasContamination = foundContam;
    this.sourceRampStep = state.sourceRampStep ?? 0;
    this.sourceRampTotal = state.sourceRampTotal ?? 0;
    this.slotVelX.fill(0);
    this.slotVelY.fill(0);
    this.colWaveAmp.fill(0);
    this.waveActiveCount = 0;
    this.hotCount = 0;
    this.hotTriggerCount = 0;
    this.hotFlag.fill(0);
    this.nextHotCore.fill(0);
    this.hotMicroSteps = 2;
    this.hotMicroDecay = 0;
    this.maxCflRatio = 0;
    this.wakeAllTiles();
  }

  syncCompatMirrors(water: Float32Array, dirtyRenderMask?: Uint8Array, forceFull = true): void {
    const fround = Math.fround;
    const maxWL = this.maxWaterLevels;
    const stride = this.stride, vs = this.verticalStride;
    const mapX = this.mapX, mapY = this.mapY;
    const colCount = this.colCount;
    const colFloor = this.colFloor;
    const colWaterDepth = this.colWaterDepth;
    const colOverflow = this.colOverflow;
    const colContam = this.colContamination;
    const slotVelX = this.slotVelX;
    const slotVelY = this.slotVelY;
    const colWaveAmp = this.colWaveAmp;
    const wm = this.waterMulti;
    const STILL_CODE = 255 * 512 + 255 + 1;
    const invMaxWave63 = 63 / MAX_WAVE_AMP;

    for (let ry = 0; ry < this.rTilesY; ry++) {
      const y0 = ry << 5;
      const y1 = Math.min(mapY, y0 + 32);
      for (let rx = 0; rx < this.rTilesX; rx++) {
        const rt = ry * this.rTilesX + rx;
        if (!forceFull && dirtyRenderMask && !dirtyRenderMask[rt]) continue;
        const x0 = rx << 5;
        const x1 = Math.min(mapX, x0 + 32);

        for (let y = y0; y < y1; y++) {
          const cellRow = (y + 1) * stride + 1;
          const iRow = y * mapX;
          for (let x = x0; x < x1; x++) {
            const cell = cellRow + x;
            const n = colCount[cell];
            const i = iRow + x;
            const baseOff = i * maxWL * 4;

        if (n === 0) {
          water[i] = 0;
          for (let l = 0; l < maxWL; l++) {
            const off = baseOff + l * 4;
            wm[off] = 0; wm[off + 1] = 0; wm[off + 2] = 0; wm[off + 3] = 0;
          }
          continue;
        }

        if (n === 1) {
          const d0 = colWaterDepth[cell];
          const o0 = colOverflow[cell];
          const depthHere = fround(d0 + o0);
          water[i] = depthHere;

          wm[baseOff] = colFloor[cell];
          if (depthHere > 0) {
            const contHere = colContam[cell];
            wm[baseOff + 1] = contHere > 0 ? (contHere < 1 ? contHere : 1) : 0;
            wm[baseOff + 2] = depthHere;
            const wAmp = colWaveAmp[cell];
            const qw = wAmp > 0 ? Math.min(63, (wAmp * invMaxWave63 + 0.5) | 0) : 0;
            const vx = depthHere > 1e-6 ? slotVelX[cell] : 0;
            const vy = depthHere > 1e-6 ? slotVelY[cell] : 0;
            if (vx === 0 && vy === 0) {
              wm[baseOff + 3] = qw * 262144 + STILL_CODE;
            } else {
              const mag = Math.sqrt(vx * vx + vy * vy);
              const physDepth = d0 > 0.001 ? d0 : depthHere;
              const effDepth = physDepth > 0.2 ? physDepth : 0.2;
              const velMag = mag / effDepth;
              const satMag = velMag > 1e-6 ? velMag / (velMag + WATER_SPEED_HALF) : 0;
              const invMag = mag > 1e-6 ? satMag / mag : 0;
              const nvx = vx * invMag;
              const nvy = vy * invMag;
              const qx = Math.max(0, Math.min(510, ((nvx * 0.5 + 0.5) * 510 + 0.5) | 0));
              const qy = Math.max(0, Math.min(510, ((nvy * 0.5 + 0.5) * 510 + 0.5) | 0));
              wm[baseOff + 3] = qw * 262144 + qx * 512 + qy + 1;
            }
          } else {
            wm[baseOff + 1] = 0;
            wm[baseOff + 2] = 0;
            wm[baseOff + 3] = STILL_CODE;
          }
          for (let l = 1; l < maxWL; l++) {
            const off = baseOff + l * 4;
            wm[off] = 0; wm[off + 1] = 0; wm[off + 2] = 0; wm[off + 3] = 0;
          }
          continue;
        }

        let totalWater = 0;
        for (let k = 0; k < n; k++) {
          const slot = cell + k * vs;
          totalWater = fround(totalWater + fround(colWaterDepth[slot] + colOverflow[slot]));
        }
        water[i] = totalWater;
        for (let l = 0; l < maxWL; l++) {
          const off = baseOff + l * 4;
          if (l < n) {
            const s2 = cell + l * vs;
            wm[off] = colFloor[s2];
            const contHere = colContam[s2];
            wm[off + 1] = contHere > 0 ? (contHere < 1 ? contHere : 1) : 0;
            const d2 = colWaterDepth[s2];
            const depthHere = fround(d2 + colOverflow[s2]);
            wm[off + 2] = depthHere;

            const wAmp = depthHere > 0 ? colWaveAmp[s2] : 0;
            const qw = wAmp > 0 ? Math.min(63, (wAmp * invMaxWave63 + 0.5) | 0) : 0;
            const vx = depthHere > 1e-6 ? slotVelX[s2] : 0;
            const vy = depthHere > 1e-6 ? slotVelY[s2] : 0;
            if (vx === 0 && vy === 0) {
              wm[off + 3] = qw * 262144 + STILL_CODE;
            } else {
              const mag = Math.sqrt(vx * vx + vy * vy);
              const physDepth = d2 > 0.001 ? d2 : depthHere;
              const effDepth = physDepth > 0.2 ? physDepth : 0.2;
              const velMag = mag / effDepth;
              const satMag = velMag > 1e-6 ? velMag / (velMag + WATER_SPEED_HALF) : 0;
              const invMag = mag > 1e-6 ? satMag / mag : 0;
              const nvx = vx * invMag;
              const nvy = vy * invMag;
              const qx = Math.max(0, Math.min(510, ((nvx * 0.5 + 0.5) * 510 + 0.5) | 0));
              const qy = Math.max(0, Math.min(510, ((nvy * 0.5 + 0.5) * 510 + 0.5) | 0));
              wm[off + 3] = qw * 262144 + qx * 512 + qy + 1;
            }
            } else {
              wm[off] = 0; wm[off + 1] = 0; wm[off + 2] = 0; wm[off + 3] = 0;
            }
          }
        }
      }
    }
  }
}
}
