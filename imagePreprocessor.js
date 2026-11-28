const sharp = require("sharp");
const { isLowMemoryEnvironment } = require("./runtimeConfig");

if (isLowMemoryEnvironment()) {
  sharp.cache({ memory: 24, files: 0, items: 32 });
  sharp.concurrency(1);
}

/**
 * Linear-time 2-pass separable box blur for background illumination estimation
 */
function fastBoxBlur(src, w, h, radius) {
  const tmp = new Float32Array(w * h);
  const dst = new Uint8ClampedArray(w * h);

  for (let y = 0; y < h; y++) {
    const rowOffset = y * w;
    let sum = 0;
    let count = 0;
    for (let x = -radius; x <= radius; x++) {
      const px = Math.min(Math.max(x, 0), w - 1);
      sum += src[rowOffset + px];
      count++;
    }
    tmp[rowOffset] = sum / count;

    for (let x = 1; x < w; x++) {
      const left = Math.max(x - radius - 1, 0);
      const right = Math.min(x + radius, w - 1);
      sum += src[rowOffset + right] - src[rowOffset + left];
      tmp[rowOffset + x] = sum / count;
    }
  }

  for (let x = 0; x < w; x++) {
    let sum = 0;
    let count = 0;
    for (let y = -radius; y <= radius; y++) {
      const py = Math.min(Math.max(y, 0), h - 1);
      sum += tmp[py * w + x];
      count++;
    }
    dst[x] = Math.round(sum / count);

    for (let y = 1; y < h; y++) {
      const top = Math.max(y - radius - 1, 0);
      const bottom = Math.min(y + radius, h - 1);
      sum += tmp[bottom * w + x] - tmp[top * w + x];
      dst[y * w + x] = Math.round(sum / count);
    }
  }

  return dst;
}

/**
 * Normalize uneven shadows, flash glare, and indoor lighting gradients
 */
function removeShadowsAndGlare(lum, w, h, radius = 45) {
  const bg = fastBoxBlur(lum, w, h, Math.max(36, radius));
  const out = new Uint8ClampedArray(w * h);
  for (let i = 0; i < lum.length; i++) {
    const norm = (lum[i] / (bg[i] + 1)) * 205;
    const blended = 0.72 * norm + 0.28 * lum[i];
    out[i] = Math.max(0, Math.min(255, Math.round(blended)));
  }
  return out;
}

/**
 * Tile-based Contrast Limited Adaptive Histogram Equalization (CLAHE)
 * Boosts local contrast inside shadows without blowing out flash hotspots
 */
function applyClahe(lum, w, h, tilesX = 8, tilesY = 4, clipLimit = 2.6) {
  const tileW = Math.max(8, Math.ceil(w / tilesX));
  const tileH = Math.max(8, Math.ceil(h / tilesY));
  const luts = Array.from({ length: tilesY }, () => new Array(tilesX));

  for (let ty = 0; ty < tilesY; ty++) {
    const y0 = ty * tileH;
    const y1 = Math.min(h, (ty + 1) * tileH);
    for (let tx = 0; tx < tilesX; tx++) {
      const x0 = tx * tileW;
      const x1 = Math.min(w, (tx + 1) * tileW);
      const hist = new Int32Array(256);
      let count = 0;

      for (let y = y0; y < y1; y++) {
        const rowOff = y * w;
        for (let x = x0; x < x1; x++) {
          hist[lum[rowOff + x]]++;
          count++;
        }
      }

      const maxBin = Math.max(1, Math.round((clipLimit * count) / 256));
      let excess = 0;
      for (let i = 0; i < 256; i++) {
        if (hist[i] > maxBin) {
          excess += hist[i] - maxBin;
          hist[i] = maxBin;
        }
      }
      const addEach = Math.floor(excess / 256);
      const rem = excess % 256;
      for (let i = 0; i < 256; i++) {
        hist[i] += addEach + (i < rem ? 1 : 0);
      }

      const lut = new Uint8ClampedArray(256);
      let cdf = 0;
      for (let i = 0; i < 256; i++) {
        cdf += hist[i];
        lut[i] = Math.min(255, Math.round((cdf / Math.max(1, count)) * 255));
      }
      luts[ty][tx] = lut;
    }
  }

  const out = new Uint8ClampedArray(w * h);
  for (let y = 0; y < h; y++) {
    const fy = (y + 0.5) / tileH - 0.5;
    const ty0 = Math.max(0, Math.min(tilesY - 1, Math.floor(fy)));
    const ty1 = Math.min(tilesY - 1, ty0 + 1);
    const wy = Math.max(0, Math.min(1, fy - ty0));

    const rowOff = y * w;
    for (let x = 0; x < w; x++) {
      const fx = (x + 0.5) / tileW - 0.5;
      const tx0 = Math.max(0, Math.min(tilesX - 1, Math.floor(fx)));
      const tx1 = Math.min(tilesX - 1, tx0 + 1);
      const wx = Math.max(0, Math.min(1, fx - tx0));

      const v = lum[rowOff + x];
      const c00 = luts[ty0][tx0][v];
      const c10 = luts[ty0][tx1][v];
      const c01 = luts[ty1][tx0][v];
      const c11 = luts[ty1][tx1][v];

      const top = c00 * (1 - wx) + c10 * wx;
      const bot = c01 * (1 - wx) + c11 * wx;
      out[rowOff + x] = Math.round(top * (1 - wy) + bot * wy);
    }
  }
  return out;
}

/**
 * Percentile-clipped histogram stretch
 */
function adaptiveHistogramStretch(lum, w, h, clipPercent = 1.0) {
  const hist = new Int32Array(256);
  for (let i = 0; i < lum.length; i++) hist[lum[i]]++;
  const total = lum.length;
  const clipCount = Math.floor(total * (clipPercent / 100));

  let low = 0;
  let sumL = 0;
  while (low < 255 && sumL + hist[low] < clipCount) {
    sumL += hist[low];
    low++;
  }

  let high = 255;
  let sumH = 0;
  while (high > 0 && sumH + hist[high] < clipCount) {
    sumH += hist[high];
    high--;
  }

  const range = Math.max(high - low, 1);
  const out = new Uint8ClampedArray(w * h);
  for (let i = 0; i < lum.length; i++) {
    const val = Math.max(0, Math.min(255, Math.round(((lum[i] - low) / range) * 255)));
    out[i] = val;
  }
  return out;
}

/**
 * Gentle unsharp mask sharpening scaled for OCR glyphs
 */
function adaptiveSharpen(lum, w, h, strength = 0.5) {
  const out = new Uint8ClampedArray(w * h);
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      const idx = row + x;
      const center = lum[idx];
      const laplacian =
        -lum[idx - w - 1] - lum[idx - w] - lum[idx - w + 1] -
        lum[idx - 1] + 9 * center - lum[idx + 1] -
        lum[idx + w - 1] - lum[idx + w] - lum[idx + w + 1];

      const val = Math.round((1 - strength) * center + strength * laplacian);
      out[idx] = Math.max(0, Math.min(255, val));
    }
  }
  for (let x = 0; x < w; x++) {
    out[x] = lum[x];
    out[(h - 1) * w + x] = lum[(h - 1) * w + x];
  }
  for (let y = 0; y < h; y++) {
    out[y * w] = lum[y * w];
    out[y * w + w - 1] = lum[y * w + w - 1];
  }
  return out;
}

/**
 * Local adaptive Sauvola thresholding for blurry, low-contrast, or degraded images
 */
function sauvolaBinarize(lum, w, h, radius = 14, k = 0.18) {
  const out = new Uint8ClampedArray(w * h);
  for (let y = 0; y < h; y += 2) {
    const yMin = Math.max(0, y - radius);
    const yMax = Math.min(h - 1, y + radius);
    for (let x = 0; x < w; x += 2) {
      const xMin = Math.max(0, x - radius);
      const xMax = Math.min(w - 1, x + radius);
      let sum = 0;
      let sumSq = 0;
      let count = 0;
      for (let py = yMin; py <= yMax; py += 3) {
        for (let px = xMin; px <= xMax; px += 3) {
          const val = lum[py * w + px];
          sum += val;
          sumSq += val * val;
          count++;
        }
      }
      const m = sum / (count || 1);
      const variance = Math.max(0, sumSq / (count || 1) - m * m);
      const s = Math.sqrt(variance);
      const t = m * (1 + k * (s / 128 - 1));

      for (let dy = 0; dy < 2 && y + dy < h; dy++) {
        for (let dx = 0; dx < 2 && x + dx < w; dx++) {
          const idx = (y + dy) * w + (x + dx);
          out[idx] = lum[idx] < t ? 0 : 255;
        }
      }
    }
  }
  return out;
}

/**
 * Estimate document skew (-11° to +11°) using row edge-projection variance
 */
function estimateSkewAngle(lum, w, h) {
  if (w < h * 0.95) return 0;

  const coarseAngles = [-11, -9.5, -8, -6.5, -5, -3.5, -2, -1, 0, 1, 2, 3.5, 5, 6.5, 8, 9.5, 11];

  function evaluateBandSkew(yStartFrac, yEndFrac) {
    const sampleYStart = Math.floor(h * yStartFrac);
    const sampleYEnd = Math.floor(h * yEndFrac);
    const sampleH = Math.max(8, sampleYEnd - sampleYStart);
    const cx = w / 2;
    const cy = (sampleYStart + sampleYEnd) / 2;

    const testAngle = (angle) => {
      const rad = (angle * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      const rowSums = new Float32Array(sampleH);

      for (let sy = 0; sy < sampleH; sy += 2) {
        const y = sampleYStart + sy;
        let sum = 0;
        let count = 0;
        for (let x = Math.floor(w * 0.12); x < Math.floor(w * 0.88); x += 4) {
          const rx = Math.round(cx + (x - cx) * cos + (y - cy) * sin);
          const ry = Math.round(cy - (x - cx) * sin + (y - cy) * cos);
          if (rx >= 0 && rx < w && ry >= 2 && ry < h) {
            const v0 = lum[ry * w + rx];
            const v1 = lum[(ry - 2) * w + rx];
            if (v0 < 15 || v1 < 15) continue;
            sum += Math.abs(v0 - v1);
            count++;
          }
        }
        rowSums[sy] = count > 0 ? sum / count : 0;
      }

      let mean = 0;
      let n = 0;
      for (let sy = 0; sy < sampleH; sy += 2) {
        mean += rowSums[sy];
        n++;
      }
      mean /= n || 1;
      let variance = 0;
      for (let sy = 0; sy < sampleH; sy += 2) {
        const diff = rowSums[sy] - mean;
        variance += diff * diff;
      }
      return variance;
    };

    const zeroVariance = testAngle(0);
    let bestAngle = 0;
    let maxVariance = zeroVariance;

    for (const angle of coarseAngles) {
      if (angle === 0) continue;
      const v = testAngle(angle);
      if (v > maxVariance) {
        maxVariance = v;
        bestAngle = angle;
      }
    }

    if (bestAngle !== 0) {
      for (const offset of [-0.5, 0.5]) {
        const fineAngle = bestAngle + offset;
        const v = testAngle(fineAngle);
        if (v > maxVariance) {
          maxVariance = v;
          bestAngle = fineAngle;
        }
      }
    }

    return {
      bestAngle,
      ratio: maxVariance / Math.max(1, zeroVariance),
    };
  }

  const mrzBandRes = evaluateBandSkew(0.68, 0.95);
  const lowerBandRes = evaluateBandSkew(0.58, 0.95);

  if (mrzBandRes.bestAngle !== 0 && mrzBandRes.ratio >= 1.40) {
    return mrzBandRes.bestAngle;
  }
  if (lowerBandRes.bestAngle !== 0 && lowerBandRes.ratio >= 1.24) {
    return lowerBandRes.bestAngle;
  }
  return 0;
}

/**
 * Analyze focus, brightness, contrast, and lighting uniformity
 */
function analyzeQuality(lum, w, h, origW = w, origH = h) {
  let sum = 0;
  let sumSq = 0;
  for (let i = 0; i < lum.length; i++) {
    const v = lum[i];
    sum += v;
    sumSq += v * v;
  }
  const mean = sum / (lum.length || 1);
  const stdDev = Math.sqrt(Math.max(0, sumSq / (lum.length || 1) - mean * mean));

  let lapSum = 0;
  let lapSumSq = 0;
  let lapCount = 0;
  for (let y = 10; y < h - 10; y += 2) {
    for (let x = 10; x < w - 10; x += 2) {
      const idx = y * w + x;
      const lap = Math.abs(
        -lum[idx - w] - lum[idx - 1] + 4 * lum[idx] - lum[idx + 1] - lum[idx + w]
      );
      lapSum += lap;
      lapSumSq += lap * lap;
      lapCount++;
    }
  }
  const lapMean = lapSum / (lapCount || 1);
  const lapVariance = lapSumSq / (lapCount || 1) - lapMean * lapMean;

  return {
    width: origW,
    height: origH,
    meanBrightness: mean,
    contrast: stdDev,
    blurMetric: lapVariance,
    isBlurry: lapVariance < 110,
    isLowRes: origW < 1200 || origH < 800,
    isDark: mean < 85,
    isOverexposed: mean > 215,
    hasLowContrast: stdDev < 35,
  };
}

/**
 * Detect whether a tall portrait image is a 2-page open passport booklet (Visa top + Bio-data bottom)
 * so VIZ passes can isolate the bio-data page and ignore perforated visa digits
 */
function detectBookletLowerPageRegion(lum, w, h) {
  if (h <= w * 1.15) return null;

  let topEnergy = 0;
  let bottomEnergy = 0;
  const midY = Math.floor(h * 0.48);

  for (let y = Math.floor(h * 0.08); y < Math.floor(h * 0.94); y += 2) {
    const rowOff = y * w;
    let rowE = 0;
    for (let x = Math.floor(w * 0.08); x < Math.floor(w * 0.92); x += 2) {
      if (Math.abs(lum[rowOff + x] - lum[rowOff + x - 2]) > 14) rowE++;
    }
    if (y < midY) topEnergy += rowE;
    else bottomEnergy += rowE;
  }

  // Bottom half has significantly richer printed data + MRZ than the top visa half
  if (bottomEnergy > topEnergy * 1.35) {
    return { label: "booklet_lower_biodata", xRatio: 0, yRatio: 0.44, wRatio: 1.0, hRatio: 0.56 };
  }
  return null;
}

/**
 * Locate ranked horizontal candidate bands containing the 2-line TD3 MRZ
 */
function findMrzCandidateBands(lum, w, h) {
  const startY = Math.floor(h * 0.14);
  const endY = Math.floor(h * 0.99);
  const rowTransitions = new Int32Array(h);
  const rowMeanLum = new Float32Array(h);
  const isWide = w / Math.max(1, h) >= 1.25;
  let scanStart = 15;
  let scanEnd = Math.max(16, w - 15);
  let dominantXHalf = null;

  if (isWide) {
    let leftHalfTrans = 0;
    let rightHalfTrans = 0;
    let leftPeakRow = 0;
    let rightPeakRow = 0;
    const midX = Math.floor(w * 0.50);
    for (let y = Math.floor(h * 0.18); y < Math.floor(h * 0.96); y += 2) {
      const rowOff = y * w;
      let lRow = 0;
      let rRow = 0;
      for (let x = 15; x < midX; x += 2) {
        if (Math.abs(lum[rowOff + x] - lum[rowOff + x - 2]) > 14) lRow++;
      }
      for (let x = midX; x < w - 15; x += 2) {
        if (Math.abs(lum[rowOff + x] - lum[rowOff + x - 2]) > 14) rRow++;
      }
      leftHalfTrans += lRow;
      rightHalfTrans += rRow;
      if (lRow > leftPeakRow) leftPeakRow = lRow;
      if (rRow > rightPeakRow) rightPeakRow = rRow;
    }
    if (leftHalfTrans > rightHalfTrans * 1.35) {
      scanEnd = Math.floor(w * 0.60);
      if (leftHalfTrans > rightHalfTrans * 1.65 && leftPeakRow > rightPeakRow * 1.65) {
        dominantXHalf = { xStartRatio: 0, xEndRatio: 0.60 };
      }
    } else if (rightHalfTrans > leftHalfTrans * 1.35) {
      scanStart = Math.floor(w * 0.40);
      if (rightHalfTrans > leftHalfTrans * 1.65 && rightPeakRow > leftPeakRow * 1.65) {
        dominantXHalf = { xStartRatio: 0.40, xEndRatio: 1.0 };
      }
    }
  }

  const sampleCount = Math.max(1, Math.floor((scanEnd - scanStart) / 2));
  const leftEndX = Math.floor(scanStart + (scanEnd - scanStart) * 0.65);
  const rightStartX = Math.floor(scanStart + (scanEnd - scanStart) * 0.35);
  const partialSampleCount = Math.max(1, Math.floor((leftEndX - scanStart) / 2));

  for (let y = startY; y < endY; y++) {
    const rowOffset = y * w;
    let transitions = 0;
    let sumLum = 0;
    let leftLum = 0;
    let rightLum = 0;
    for (let x = scanStart; x < scanEnd; x += 2) {
      const cur = lum[rowOffset + x];
      sumLum += cur;
      if (x < leftEndX) leftLum += cur;
      if (x >= rightStartX) rightLum += cur;
      const diff = Math.abs(cur - lum[rowOffset + x - 2]);
      if (diff > 12) transitions++;
    }
    rowTransitions[y] = transitions;
    rowMeanLum[y] = Math.max(
      sumLum / sampleCount,
      leftLum / partialSampleCount,
      rightLum / partialSampleCount
    );
  }

  const smoothed = new Float32Array(h);
  for (let y = startY + 2; y < endY - 2; y++) {
    smoothed[y] =
      (rowTransitions[y - 2] +
        rowTransitions[y - 1] +
        rowTransitions[y] +
        rowTransitions[y + 1] +
        rowTransitions[y + 2]) /
      5;
  }

  const margin = Math.round(h * 0.035);
  const winH = Math.max(14, Math.round(h * 0.14));
  const maxBandSpan = Math.round(h * 0.34);

  function findBestWindowInRange(rStart, rEnd) {
    let bestY = rStart;
    let bestScore = -1;
    let peakRowVal = 0;
    for (let y = rStart; y < rEnd; y++) {
      if (smoothed[y] > peakRowVal) peakRowVal = smoothed[y];
    }
    if (peakRowVal < 10) return null;

    for (let y = rStart; y <= Math.max(rStart, rEnd - winH); y++) {
      let sumT = 0;
      let brightRows = 0;
      for (let k = 0; k < winH && y + k < rEnd; k++) {
        sumT += smoothed[y + k];
        if (rowMeanLum[y + k] >= 75 && rowMeanLum[y + k] <= 245) brightRows++;
      }
      const avgT = sumT / winH;
      const paperBonus = (brightRows / winH) * 0.25 + 0.75;
      const score = avgT * paperBonus;
      if (score > bestScore) {
        bestScore = score;
        bestY = y;
      }
    }

    const thresh = peakRowVal * 0.35;
    const winEnd = Math.min(rEnd, bestY + winH);
    let peakY = bestY;
    for (let y = bestY; y < winEnd; y++) {
      if (smoothed[y] > smoothed[peakY]) peakY = y;
    }

    const maxGap = Math.max(8, Math.round(h * 0.055));
    let y0 = peakY;
    let y1 = peakY + 1;

    let gapUp = 0;
    for (let y = peakY - 1; y >= rStart && y1 - y0 < maxBandSpan; y--) {
      if (rowMeanLum[y] < 70) break;
      if (smoothed[y] >= thresh) {
        y0 = y;
        gapUp = 0;
      } else {
        gapUp++;
        if (gapUp > maxGap) break;
      }
    }

    let gapDown = 0;
    for (let y = peakY + 1; y < rEnd && y1 - y0 < maxBandSpan; y++) {
      if (rowMeanLum[y] < 70) break;
      if (smoothed[y] >= thresh) {
        y1 = y + 1;
        gapDown = 0;
      } else {
        gapDown++;
        if (gapDown > maxGap) break;
      }
    }

    return {
      yStart: Math.max(0, y0 - margin),
      yEnd: Math.min(h, y1 + margin),
      score: bestScore,
    };
  }

  const candidates = [];
  let bottomPaperRows = 0;
  let bottomSampleRows = 0;
  let bottomPeakTrans = 0;
  for (let y = Math.floor(h * 0.82); y < Math.floor(h * 0.97); y++) {
    bottomSampleRows++;
    if (rowMeanLum[y] >= 115 && rowMeanLum[y] <= 248) bottomPaperRows++;
    if (smoothed[y] > bottomPeakTrans) bottomPeakTrans = smoothed[y];
  }
  const hasBottomMrzPaper =
    bottomSampleRows > 0 &&
    bottomPaperRows / bottomSampleRows >= 0.55 &&
    bottomPeakTrans >= 12;

  let upperHalfTransSum = 0;
  let lowerHalfTransSum = 0;
  for (let y = Math.floor(h * 0.16); y < Math.floor(h * 0.52); y++) {
    upperHalfTransSum += smoothed[y];
  }
  for (let y = Math.floor(h * 0.58); y < Math.floor(h * 0.96); y++) {
    lowerHalfTransSum += smoothed[y];
  }
  const isPassportAboveImage = upperHalfTransSum > lowerHalfTransSum * 1.30 && !hasBottomMrzPaper;
  const isVerticalPhoto = (w / Math.max(1, h) < 0.80 && !hasBottomMrzPaper) || isPassportAboveImage;

  const midBand = findBestWindowInRange(Math.floor(h * 0.16), Math.floor(h * 0.82));
  if (midBand && isVerticalPhoto) {
    candidates.push({
      yStart: midBand.yStart,
      yEnd: midBand.yEnd,
      label: "mid_frame_mrz",
      score: (midBand.score || 50) + 40,
    });
  }

  const lowerStart = Math.floor(h * 0.46);
  let maxLower = 0;
  for (let y = lowerStart; y < endY; y++) {
    if (smoothed[y] > maxLower) maxLower = smoothed[y];
  }

  if (maxLower >= 12) {
    const thresh = maxLower * 0.35;
    let firstY = 0;
    let lastY = 0;
    for (let y = lowerStart; y < endY; y++) {
      if (smoothed[y] >= thresh) {
        if (!firstY) firstY = y;
        lastY = y;
      }
    }
    const rawStart = Math.max(lowerStart, (firstY || Math.floor(h * 0.50)) - margin);
    const rawEnd = Math.min(h, (lastY || h) + margin);

    let bottomStripEnd = h;
    if (!isVerticalPhoto && rawEnd >= Math.floor(h * 0.84) && rawEnd < h) {
      let darkBottomRows = 0;
      for (let y = rawEnd; y < h; y++) {
        if (rowMeanLum[y] < 85 && smoothed[y] < thresh) darkBottomRows++;
      }
      if (darkBottomRows >= Math.max(2, Math.floor((h - rawEnd) * 0.5))) {
        bottomStripEnd = Math.min(h, rawEnd + Math.round(h * 0.015));
      }
    }
    // On tall 2-page booklets, tighten bottom strip to bottom ~22% so bio-data labels don't mix into MRZ
    const bottomStripStartRatio = h > w * 1.15 ? 0.78 : 0.72;
    const bottomStripCand = {
      yStart: Math.max(lowerStart, Math.floor(h * bottomStripStartRatio)),
      yEnd: bottomStripEnd,
      label: "bottom_strip_mrz",
      score: isVerticalPhoto ? Math.max(1, maxLower - 30) : maxLower + 8,
    };

    let focusedCand = null;
    if (rawEnd - rawStart > Math.round(h * 0.35) || isVerticalPhoto) {
      const focusedSearchStart = isVerticalPhoto ? lowerStart : Math.floor(h * 0.65);
      const focusedLower = findBestWindowInRange(
        focusedSearchStart,
        Math.min(endY, Math.floor(h * (isVerticalPhoto ? 0.82 : 0.99)))
      );
      if (focusedLower) {
        focusedCand = {
          yStart: focusedLower.yStart,
          yEnd: focusedLower.yEnd,
          label: "lower_focused_mrz",
          score: focusedLower.score + (isVerticalPhoto ? 25 : 10),
        };
      }
    }

    let bottomBorderIsPadding = false;
    if (focusedCand && focusedCand.yEnd < Math.floor(h * 0.93)) {
      let padRows = 0;
      const tailRows = h - focusedCand.yEnd;
      for (let y = focusedCand.yEnd; y < h; y++) {
        if (rowMeanLum[y] < 70 || rowMeanLum[y] > 246) padRows++;
      }
      bottomBorderIsPadding = tailRows > 0 && padRows / tailRows >= 0.45;
    }

    const focusedClipsMrz =
      !isVerticalPhoto &&
      focusedCand &&
      (focusedCand.yStart > Math.floor(h * 0.76) ||
        focusedCand.yStart < Math.floor(h * 0.64) ||
        (!bottomBorderIsPadding && focusedCand.yEnd < Math.floor(h * 0.93)) ||
        focusedCand.yEnd - focusedCand.yStart < Math.floor(h * 0.16));

    if (focusedCand && (isVerticalPhoto || (!focusedClipsMrz && focusedCand.score > bottomStripCand.score))) {
      candidates.push(focusedCand);
      if (!isVerticalPhoto) candidates.push(bottomStripCand);
    } else if (focusedCand) {
      candidates.push(bottomStripCand, focusedCand);
    } else if (!isVerticalPhoto) {
      candidates.push(bottomStripCand);
    }

    if (dominantXHalf && candidates.length >= 1) {
      const primary = candidates[0];
      candidates.splice(1, 0, {
        yStart: primary.yStart,
        yEnd: primary.yEnd,
        xStartRatio: dominantXHalf.xStartRatio,
        xEndRatio: dominantXHalf.xEndRatio,
        label: `${primary.label}_x_isolated`,
        score: primary.score - 2,
      });
    }

    if (midBand && !isVerticalPhoto && midBand.yStart < Math.floor(h * 0.60)) {
      const midCand = {
        yStart: midBand.yStart,
        yEnd: midBand.yEnd,
        label: "mid_frame_mrz",
        score: midBand.score,
      };
      if (midBand.yStart < Math.floor(h * 0.50) && midBand.score >= maxLower * 0.85 && !dominantXHalf && candidates.length >= 1) {
        candidates.splice(1, 0, midCand);
      } else {
        candidates.push(midCand);
      }
    }
  }

  candidates.push({
    yStart: Math.floor(h * 0.50),
    yEnd: h,
    label: "lower_half_fallback",
    score: 1,
  });

  return candidates;
}

/**
 * Sample grayscale luminance and compute quality / skew / booklet / MRZ bands
 */
async function analyzeBuffer(buffer) {
  const meta = await sharp(buffer).metadata();
  const width = meta.width || 1;
  const height = meta.height || 1;

  const sampleW = 600;
  const sampleH = Math.max(1, Math.round(sampleW * (height / Math.max(1, width))));
  const { data } = await sharp(buffer)
    .resize(sampleW, sampleH, { fit: "fill" })
    .grayscale()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const sampleLum = new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength);
  const quality = analyzeQuality(sampleLum, sampleW, sampleH, width, height);
  const detectedSkew = width / Math.max(1, height) >= 1.15 ? estimateSkewAngle(sampleLum, sampleW, sampleH) : 0;
  const mrzBands = findMrzCandidateBands(sampleLum, sampleW, sampleH);
  const bookletLowerRegion = detectBookletLowerPageRegion(sampleLum, sampleW, sampleH);

  return {
    buffer,
    width,
    height,
    sampleLum,
    sampleW,
    sampleH,
    quality,
    detectedSkew,
    mrzBands,
    bookletLowerRegion,
  };
}

/**
 * Normalize EXIF orientation once, analyze quality/skew, and pre-level tilted landscape scans
 */
async function prepareBaseImage(imageBuffer) {
  const { data: orientedBuffer } = await sharp(imageBuffer)
    .rotate()
    .png()
    .toBuffer({ resolveWithObject: true });

  const initialCtx = await analyzeBuffer(orientedBuffer);
  if (initialCtx.detectedSkew && Math.abs(initialCtx.detectedSkew) >= 1.5) {
    const leveledCtx = await prepareRotatedImage(initialCtx, initialCtx.detectedSkew);
    leveledCtx.preDeskewAngle = initialCtx.detectedSkew;
    return leveledCtx;
  }
  return initialCtx;
}

/**
 * Create a rotated & re-analyzed image context for orientation/deskew recovery
 */
async function prepareRotatedImage(baseContext, angle) {
  const rotatedBuf = await sharp(baseContext.buffer)
    .rotate(angle, { background: { r: 255, g: 255, b: 255, alpha: 1 } })
    .png()
    .toBuffer();

  return analyzeBuffer(rotatedBuf);
}

/**
 * Render an enhanced, cropped, upscaled PNG buffer tailored for the requested OCR pass
 * Supports standard luminance as well as Red-channel isolation (`channel: "red"`) + CLAHE (`useClahe: true`).
 */
async function renderPassImage(ctx, mode = "mrz_clean", options = {}) {
  let workCtx = ctx;

  const effectiveAngle =
    typeof options.rotateAngle === "number" && Number.isFinite(options.rotateAngle)
      ? options.rotateAngle
      : 0;

  if (effectiveAngle && Math.abs(effectiveAngle) >= 0.5) {
    workCtx = await prepareRotatedImage(ctx, effectiveAngle);
  }

  let baseX = 0;
  let baseY = 0;
  let baseW = workCtx.width;
  let baseH = workCtx.height;

  const effectiveCropRegion =
    options.cropRegion ||
    ((mode === "viz_zone" || mode === "viz_clean") && workCtx.bookletLowerRegion ? workCtx.bookletLowerRegion : null);

  if (effectiveCropRegion) {
    const r = effectiveCropRegion;
    baseX = Math.max(0, Math.round(workCtx.width * (r.xRatio || 0)));
    baseY = Math.max(0, Math.round(workCtx.height * (r.yRatio || 0)));
    baseW = Math.max(32, Math.min(workCtx.width - baseX, Math.round(workCtx.width * (r.wRatio || 1))));
    baseH = Math.max(32, Math.min(workCtx.height - baseY, Math.round(workCtx.height * (r.hRatio || 1))));
  }

  let srcX = baseX;
  let srcY = baseY;
  let srcW = baseW;
  let srcH = baseH;

  if ((mode === "mrz_clean" || mode === "mrz_zone" || mode === "mrz_red") && !options.cropRegion) {
    const bandIdx = options.bandIndex || 0;
    const chosenBand = workCtx.mrzBands[bandIdx] || workCtx.mrzBands[0];
    if (chosenBand) {
      const scaleY = workCtx.height / Math.max(1, workCtx.sampleH);
      srcY = Math.max(0, Math.floor(chosenBand.yStart * scaleY));
      srcH = Math.max(
        24,
        Math.min(workCtx.height - srcY, Math.ceil((chosenBand.yEnd - chosenBand.yStart) * scaleY))
      );
      if (typeof chosenBand.xStartRatio === "number" && typeof chosenBand.xEndRatio === "number") {
        srcX = Math.max(0, Math.floor(workCtx.width * chosenBand.xStartRatio));
        srcW = Math.max(
          32,
          Math.min(workCtx.width - srcX, Math.ceil(workCtx.width * (chosenBand.xEndRatio - chosenBand.xStartRatio)))
        );
      } else {
        srcX = 0;
        srcW = workCtx.width;
      }
    }
  }

  srcX = Math.max(0, Math.min(workCtx.width - 1, srcX));
  srcY = Math.max(0, Math.min(workCtx.height - 1, srcY));
  srcW = Math.max(16, Math.min(workCtx.width - srcX, srcW));
  srcH = Math.max(16, Math.min(workCtx.height - srcY, srcH));

  let targetW = 1650;
  if (mode === "mrz_zone" || mode === "mrz_clean" || mode === "mrz_red") {
    targetW = 1650;
  } else if (workCtx.quality.isLowRes) {
    targetW = Math.min(Math.max(srcW * 2, 1400), 1800);
  } else {
    targetW = Math.min(Math.max(srcW, 1400), 1800);
  }
  targetW = Math.min(targetW, 1800);
  const scale = targetW / Math.max(1, srcW);
  const targetH = Math.max(16, Math.round(srcH * scale));

  let pipeline = sharp(workCtx.buffer)
    .extract({ left: srcX, top: srcY, width: srcW, height: srcH })
    .resize(targetW, targetH, { kernel: sharp.kernel.lanczos3, fit: "fill" });

  // Red-channel isolation strips blue/cyan passport security backgrounds while keeping dark text ink strong
  if (options.channel === "red" || mode === "mrz_red") {
    pipeline = pipeline.extractChannel("red");
  } else {
    pipeline = pipeline.grayscale();
  }

  const { data: rawGray } = await pipeline.raw().toBuffer({ resolveWithObject: true });

  const lum = new Uint8ClampedArray(rawGray.buffer, rawGray.byteOffset, rawGray.byteLength);
  const isCleanPass =
    (mode === "mrz_clean" || mode === "viz_clean" || mode === "clean_full") &&
    !options.forceEnhanced &&
    !options.useClahe;

  let processed;
  if (isCleanPass) {
    processed = adaptiveHistogramStretch(lum, targetW, targetH, 0.25);
    if (workCtx.quality.blurMetric < 250) {
      processed = adaptiveSharpen(processed, targetW, targetH, 0.16);
    }
  } else {
    const shadowRadius = Math.max(45, Math.round(targetW * 0.035));
    processed = removeShadowsAndGlare(lum, targetW, targetH, shadowRadius);

    if (options.useClahe || mode === "mrz_red") {
      processed = applyClahe(processed, targetW, targetH, 8, 4, 2.4);
    }

    const stretchClip = mode === "mrz_zone" || mode === "mrz_red" ? 0.35 : 0.8;
    processed = adaptiveHistogramStretch(processed, targetW, targetH, stretchClip);

    const sharpenStrength =
      mode === "mrz_zone" || mode === "mrz_red"
        ? (workCtx.quality.isBlurry ? 0.36 : 0.20)
        : (workCtx.quality.isBlurry ? 0.65 : 0.30);
    processed = adaptiveSharpen(processed, targetW, targetH, sharpenStrength);

    if (mode === "sauvola_binary") {
      processed = sauvolaBinarize(processed, targetW, targetH, 15, 0.2);
    }
  }

  return sharp(Buffer.from(processed.buffer, processed.byteOffset, processed.byteLength), {
    raw: { width: targetW, height: targetH, channels: 1 },
  })
    .png()
    .toBuffer();
}

/**
 * Split a cropped MRZ PNG buffer into individual Line 1 and Line 2 PNG strips
 * using horizontal dark-pixel projection valleys so PSM 7 single-line OCR-B runs cleanly.
 */
async function splitMrzIntoLineBuffers(mrzPngBuffer) {
  try {
    const { data, info } = await sharp(mrzPngBuffer)
      .grayscale()
      .raw()
      .toBuffer({ resolveWithObject: true });

    const w = info.width;
    const h = info.height;
    if (w < 60 || h < 40) return [];

    // Compute dark pixel density per row across middle 80% horizontally
    const rowDark = new Float32Array(h);
    const xStart = Math.floor(w * 0.06);
    const xEnd = Math.floor(w * 0.94);

    for (let y = 0; y < h; y++) {
      const rowOff = y * w;
      let dark = 0;
      for (let x = xStart; x < xEnd; x += 2) {
        if (data[rowOff + x] < 145) dark++;
      }
      rowDark[y] = dark;
    }

    // Smooth vertically (3-row box)
    const smooth = new Float32Array(h);
    for (let y = 1; y < h - 1; y++) {
      smooth[y] = (rowDark[y - 1] + rowDark[y] + rowDark[y + 1]) / 3;
    }

    let peak = 0;
    for (let y = 2; y < h - 2; y++) {
      if (smooth[y] > peak) peak = smooth[y];
    }
    if (peak < 10) return [];

    const activeThresh = peak * 0.22;
    // Group contiguous active row segments
    const segments = [];
    let inSeg = false;
    let segStart = 0;
    for (let y = 0; y < h; y++) {
      if (smooth[y] >= activeThresh) {
        if (!inSeg) {
          inSeg = true;
          segStart = y;
        }
      } else if (inSeg) {
        inSeg = false;
        segments.push({ yStart: segStart, yEnd: y, height: y - segStart });
      }
    }
    if (inSeg) {
      segments.push({ yStart: segStart, yEnd: h, height: h - segStart });
    }

    // Filter out tiny noise (< 12px tall) and take the bottom 2 substantial text lines (Line 1 and Line 2)
    const lineSegs = segments.filter((s) => s.height >= Math.max(12, Math.round(h * 0.05)));
    if (lineSegs.length < 2) return [];

    const twoLines = lineSegs.slice(-2);
    // Ensure Line 1 and Line 2 heights are plausible MRZ strips (not a tall VIZ paragraph)
    const maxLineH = Math.round(h * 0.45);
    if (twoLines.some((s) => s.height > maxLineH)) return [];

    const padY = Math.max(10, Math.round(twoLines[0].height * 0.35));
    const lineBuffers = [];

    for (const seg of twoLines) {
      const top = Math.max(0, seg.yStart - padY);
      const bottom = Math.min(h, seg.yEnd + padY);
      const extractH = bottom - top;
      if (extractH < 16) continue;

      const linePng = await sharp(mrzPngBuffer)
        .extract({ left: 0, top, width: w, height: extractH })
        .extend({
          top: 12,
          bottom: 12,
          left: 16,
          right: 16,
          background: { r: 255, g: 255, b: 255 },
        })
        .png()
        .toBuffer();
      lineBuffers.push(linePng);
    }

    return lineBuffers.length === 2 ? lineBuffers : [];
  } catch (_err) {
    return [];
  }
}

module.exports = {
  prepareBaseImage,
  prepareRotatedImage,
  renderPassImage,
  splitMrzIntoLineBuffers,
  analyzeQuality,
  estimateSkewAngle,
  findMrzCandidateBands,
  applyClahe,
};
