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

