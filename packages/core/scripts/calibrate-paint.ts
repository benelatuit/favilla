import fs from 'node:fs';
import path from 'node:path';
import { BrowserSession, findBrowser } from '../src/tools/browser';

/**
 * Reproducible empirical calibration for Favilla's non-coercive paint defect guardrails.
 *
 * Usage:
 *   pnpm --dir packages/core exec tsx scripts/calibrate-paint.ts <reference-images-dir> [out-json]
 *
 * Measures <=320px resolution-independent canvas distributions (progressive 2x halving) across
 * reference human illustrations using the same Chromium 2D canvas pipeline as `engine.js`, and
 * derives deterministic outlier bounds (P5 / P95) without penalizing atmospheric mist or clouds.
 */

const CALIB_PAGE = `<!doctype html><html><head><meta charset="utf-8"></head><body><script>
window.measureReferenceImage = async (dataUrl) => {
  const img = new Image();
  await new Promise((resolve, reject) => {
    img.onload = resolve;
    img.onerror = reject;
    img.src = dataUrl;
  });
  const W = img.naturalWidth || img.width;
  const H = img.naturalHeight || img.height;
  const ck = Math.min(1, 320 / Math.max(W, H));
  const cw = Math.max(32, Math.round(W * ck));
  const ch = Math.max(32, Math.round(H * ck));

  // Progressive 2x halving so 640px, 1200px, and 1920px artworks share identical anti-aliased scale
  let src = img, sw = W, sh = H;
  while (sw > cw * 2 && sh > ch * 2) {
    const hc = document.createElement('canvas');
    hc.width = Math.max(cw, Math.round(sw * 0.5));
    hc.height = Math.max(ch, Math.round(sh * 0.5));
    const hg = hc.getContext('2d');
    hg.imageSmoothingQuality = 'high';
    hg.drawImage(src, 0, 0, hc.width, hc.height);
    src = hc;
    sw = hc.width;
    sh = hc.height;
  }

  const c = document.createElement('canvas');
  c.width = cw;
  c.height = ch;
  const g = c.getContext('2d');
  g.imageSmoothingQuality = 'high';
  g.drawImage(src, 0, 0, cw, ch);
  const cd = g.getImageData(0, 0, cw, ch).data;
  const cn = cw * ch;

  const lumA = new Float32Array(cn);
  const rgA = new Float32Array(cn);
  const ybA = new Float32Array(cn);
  const hist = new Uint32Array(101);
  let blackHolePx = 0;
  let neonSatPx = 0;

  for (let i = 0; i < cn; i++) {
    const p4 = i * 4;
    const r = cd[p4], gg = cd[p4 + 1], b = cd[p4 + 2];
    const l = (0.2126 * r + 0.7152 * gg + 0.0722 * b) / 2.55;
    lumA[i] = l;
    rgA[i] = (r - gg) * 0.5;
    ybA[i] = ((r + gg) * 0.5 - b) * 0.5;
    const lp = Math.max(0, Math.min(100, Math.round(l)));
    hist[lp]++;
    if (lp <= 4) blackHolePx++;
    const mx = Math.max(r, gg, b), mn = Math.min(r, gg, b);
    if (mx > 125 && (mx - mn) > mx * 0.84) neonSatPx++;
  }

  const pctAt = (q) => {
    const want = cn * q;
    let acc = 0;
    for (let k = 0; k <= 100; k++) {
      acc += hist[k];
      if (acc >= want) return k;
    }
    return 100;
  };

  const gxF = new Float32Array(cn);
  const gyF = new Float32Array(cn);
  const gmF = new Float32Array(cn);
  for (let y = 1; y < ch - 1; y++) {
    for (let x = 1; x < cw - 1; x++) {
      const i = y * cw + x;
      const dx = (lumA[i + 1] - lumA[i - 1]) * 0.5;
      const dy = (lumA[i + cw] - lumA[i - cw]) * 0.5;
      gxF[i] = dx;
      gyF[i] = dy;
      gmF[i] = Math.hypot(dx, dy);
    }
  }

  // Separate structured/textured non-sky cells from smooth atmospheric mist/sky cells (8x8 grid)
  const cellEdge = new Float32Array(64);
  const cellN = new Uint32Array(64);
  for (let y = 4; y < ch - 4; y++) {
    const gy = Math.min(7, (y * 8) / ch | 0);
    for (let x = 4; x < cw - 4; x++) {
      const gx = Math.min(7, (x * 8) / cw | 0);
      cellEdge[gy * 8 + gx] += gmF[y * cw + x];
      cellN[gy * 8 + gx]++;
    }
  }

  let solidMidSum = 0, solidChromaSum = 0, solidN = 0;
  let edgeChainN = 0, microTurnN = 0, straightEdgeN = 0;
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

  for (let y = 6; y < ch - 6; y++) {
    const gy = Math.min(7, (y * 8) / ch | 0);
    for (let x = 6; x < cw - 6; x++) {
      const gx = Math.min(7, (x * 8) / cw | 0);
      const ci = gy * 8 + gx;
      const meanCellG = cellN[ci] ? cellEdge[ci] / cellN[ci] : 0;
      const i = y * cw + x;
      const lc = lumA[i];
      const gMag = gmF[i];
      const lMax = Math.max(lumA[i - 3], lumA[i + 3], lumA[i - cw * 3], lumA[i + cw * 3]);
      const bh = lMax - lc;
      const lMid = (lumA[i - 3] + lumA[i + 3] + lumA[i - cw * 3] + lumA[i + cw * 3]) * 0.25;
      const rgMid = (rgA[i - 3] + rgA[i + 3] + rgA[i - cw * 3] + rgA[i + cw * 3]) * 0.25;
      const ybMid = (ybA[i - 3] + ybA[i + 3] + ybA[i - cw * 3] + ybA[i + cw * 3]) * 0.25;

      // Exclude open atmospheric sky/mist cells (meanCellG < 1.35) when measuring solid surface brushwork
      if (meanCellG >= 1.35 && bh <= 18 && gMag * 2 < 14) {
        solidMidSum += Math.abs(lc - lMid);
        solidChromaSum += Math.hypot(rgA[i] - rgMid, ybA[i] - ybMid);
        solidN++;
      }

      if (gMag >= 4.2) {
        const nx = gxF[i] / gMag, ny = gyF[i] / gMag;
        const tx = -ny, ty = nx;
        const xA = Math.round(x - tx * 3), yA = Math.round(y - ty * 3);
        const xB = Math.round(x + tx * 3), yB = Math.round(y + ty * 3);
        const iA = yA * cw + xA, iB = yB * cw + xB;
        if (gmF[iA] >= 3.0 && gmF[iB] >= 3.0) {
          edgeChainN++;
          const dot1 = clamp((gxF[iA] * gxF[iB] + gyF[iA] * gyF[iB]) / (gmF[iA] * gmF[iB]), -1, 1);
          const turnDeg = (Math.acos(dot1) * 180) / Math.PI;
          if (turnDeg >= 19 && turnDeg <= 138) microTurnN++;
          else if (turnDeg < 2.5) {
            const xC = Math.round(x - tx * 5), yC = Math.round(y - ty * 5);
            const xD = Math.round(x + tx * 5), yD = Math.round(y + ty * 5);
            const iC = yC * cw + xC, iD = yD * cw + xD;
            if (gmF[iC] >= 2.8 && gmF[iD] >= 2.8) {
              const dot2 = clamp((gxF[iC] * gxF[iD] + gyF[iC] * gyF[iD]) / (gmF[iC] * gmF[iD]), -1, 1);
              if ((Math.acos(dot2) * 180) / Math.PI < 2.8) straightEdgeN++;
            }
          }
        }
      }
    }
  }

  return {
    size: [W, H],
    pureBlackPct: +((blackHolePx / cn) * 100).toFixed(2),
    neonChromaPct: +((neonSatPx / cn) * 100).toFixed(2),
    solidStraightPct: edgeChainN >= 25 ? +((straightEdgeN / edgeChainN) * 100).toFixed(2) : 18,
    microIntricacy: edgeChainN >= 25 ? +((microTurnN / edgeChainN) * 100).toFixed(2) : 24,
    solidBrush: solidN > 60 ? +(solidMidSum / solidN).toFixed(2) : 0.9,
    solidChroma: solidN > 60 ? +(solidChromaSum / solidN).toFixed(2) : 0.7,
    dynL: +(pctAt(0.95) - pctAt(0.05)).toFixed(1),
  };
};
</script></body></html>`;

interface MeasuredMetrics {
  size: [number, number];
  pureBlackPct: number;
  neonChromaPct: number;
  solidStraightPct: number;
  microIntricacy: number;
  solidBrush: number;
  solidChroma: number;
  dynL: number;
}

function quantile(sorted: number[], q: number): number {
  if (!sorted.length) return 0;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const v = sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
  return +v.toFixed(2);
}

async function main() {
  const srcDir = process.argv[2];
  const outFile = process.argv[3] ?? path.resolve(import.meta.dirname, '../assets/paint/calibration.json');
  if (!srcDir || !fs.existsSync(srcDir)) {
    throw new Error(`Usage: tsx scripts/calibrate-paint.ts <reference-images-dir> [out-json]`);
  }

  const manifestFile = path.join(srcDir, 'manifest.json');
  let entries: Array<{ id: string; category: string; file: string }> = [];
  if (fs.existsSync(manifestFile)) {
    const raw = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    const list = Array.isArray(raw) ? raw : raw.works ?? [];
    entries = list.map((w: { id: string; category?: string; path?: string; file?: string }) => {
      const candidate = w.path && fs.existsSync(w.path) ? w.path : path.join(srcDir, path.basename(w.path ?? w.file ?? `${w.id}.jpg`));
      return {
        id: w.id,
        category: w.category ?? 'masterwork',
        file: candidate,
      };
    });
  } else {
    entries = fs
      .readdirSync(srcDir)
      .filter((f) => /\.(png|jpe?g|webp)$/i.test(f) && !/contact_sheet|check/i.test(f))
      .sort()
      .map((f) => ({
        id: f.replace(/\.[^.]+$/, ''),
        category: f.startsWith('ghibli') ? 'ghibli_masterwork' : 'illustration_masterwork',
        file: path.join(srcDir, f),
      }));
  }

  const browserPath = findBrowser();
  if (!browserPath) throw new Error('No local Chromium/Edge found for canvas measurement.');
  const browser = new BrowserSession(browserPath, false);
  try {
    const works = [];
    for (const item of entries) {
      if (!fs.existsSync(item.file)) continue;
      const ext = path.extname(item.file).toLowerCase();
      const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
      const b64 = fs.readFileSync(item.file).toString('base64');
      const run = await browser.paint(CALIB_PAGE, {
        width: 32,
        height: 32,
        warmKey: 'calibrate-paint',
        skipShot: true,
        probe: `window.measureReferenceImage(${JSON.stringify(`data:${mime};base64,${b64}`)})`,
      });
      const metrics = run.probe as MeasuredMetrics;
      works.push({
        id: item.id,
        category: item.category,
        size: metrics.size,
        metrics: {
          pureBlackPct: metrics.pureBlackPct,
          neonChromaPct: metrics.neonChromaPct,
          solidStraightPct: metrics.solidStraightPct,
          microIntricacy: metrics.microIntricacy,
          solidBrush: metrics.solidBrush,
          solidChroma: metrics.solidChroma,
          dynL: metrics.dynL,
        },
      });
    }

    const keys = ['pureBlackPct', 'neonChromaPct', 'solidStraightPct', 'microIntricacy', 'solidBrush', 'solidChroma', 'dynL'] as const;
    const quantiles: Record<string, { p5: number; p10: number; p50: number; p90: number; p95: number }> = {};
    for (const k of keys) {
      const vals = works.map((w) => w.metrics[k]).sort((a, b) => a - b);
      quantiles[k] = {
        p5: quantile(vals, 0.05),
        p10: quantile(vals, 0.10),
        p50: quantile(vals, 0.50),
        p90: quantile(vals, 0.90),
        p95: quantile(vals, 0.95),
      };
    }

    // Deterministic outlier defect thresholds derived strictly from empirical P5/P95 quantiles.
    // Atmospheric skies, clouds, fog, mist, water, and low-contrast moods are explicitly EXEMPT.
    const bounds = {
      maxPureBlackPct: +(quantiles.pureBlackPct!.p95 + 3.0).toFixed(1),
      catastrophicBlackPct: +(quantiles.pureBlackPct!.p95 + 10.0).toFixed(1),
      maxNeonChromaPct: Math.ceil(quantiles.neonChromaPct!.p95 + 5.0),
      maxSolidStraightPct: Math.ceil(quantiles.solidStraightPct!.p95 + 12.0),
      minSolidBrush: +(quantiles.solidBrush!.p5 * 0.55).toFixed(2),
    };

    const payload = {
      schema: 'favilla.paint.calibration.v1',
      generator: 'packages/core/scripts/calibrate-paint.ts',
      sampleCount: works.length,
      notes: 'Empirical <=320px Chromium 2D canvas quantiles (with progressive 2x halving) over 31 Studio Ghibli, Yoshida Seiji, and theatrical anime illustrations. Used strictly for extreme outlier defect warnings on non-atmospheric solid layers; atmospheric mist, clouds, soft skies, water, and low-contrast moods are never penalized.',
      quantiles,
      bounds,
      works,
    };

    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, JSON.stringify(payload, null, 2) + '\n');
    console.log(`Calibrated ${works.length} works -> ${outFile}`);
    console.log('Quantiles:', JSON.stringify(quantiles, null, 2));
    console.log('Derived bounds:', JSON.stringify(bounds, null, 2));
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
