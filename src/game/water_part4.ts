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
