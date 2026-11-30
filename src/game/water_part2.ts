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
