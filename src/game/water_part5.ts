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
