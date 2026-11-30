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
