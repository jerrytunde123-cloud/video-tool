// Lightweight motion/camera/tracking analysis.
// ffmpeg decodes tiny grayscale frames; Node computes frame difference,
// dominant motion blob and global camera shift. This is deliberately cheap
// enough for phones and long match footage. It is not a semantic detector:
// it finds *where motion is*, not which shirt a player wears.
import { spawn } from 'node:child_process';
import { FFMPEG } from '../ffmpeg.mjs';

const W = 160;
const H = 90;

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.round((p / 100) * (sorted.length - 1))))];
}

function shift1d(cur, prev, max, len) {
  let best = 0;
  let bestCost = Infinity;
  for (let d = -max; d <= max; d++) {
    let cost = 0;
    let n = 0;
    for (let i = max; i < len - max; i += 2) {
      cost += Math.abs(cur[i] - prev[i + d]);
      n++;
    }
    cost /= n || 1;
    if (cost < bestCost) { bestCost = cost; best = d; }
  }
  return best;
}

function smoothSeries(arr, radius = 2) {
  const out = new Float32Array(arr.length);
  for (let i = 0; i < arr.length; i++) {
    let sum = 0, n = 0;
    for (let j = Math.max(0, i - radius); j <= Math.min(arr.length - 1, i + radius); j++) {
      sum += arr[j]; n++;
    }
    out[i] = sum / n;
  }
  return out;
}

/**
 * Decode and measure motion. `fps` is the analysis sampling rate.
 * Resolves with arrays aligned at 1/fps seconds.
 */
export function analyzeVision(file, { fps = 8, duration = 0, onProgress } = {}) {
  return new Promise((resolve, reject) => {
    const args = [
      '-hide_banner', '-nostdin', '-i', file,
      '-vf', `fps=${fps},scale=${W}:${H}:flags=fast_bilinear,format=gray`,
      '-an', '-f', 'rawvideo', '-',
    ];
    const child = spawn(FFMPEG, args);
    const frameBytes = W * H;
    let pending = Buffer.alloc(0);
    let prev = null;
    let idx = 0;
    let stderr = '';

    const diff = [];
    const panX = [];
    const panY = [];
    const cx = [];
    const cy = [];
    const bw = [];
    const bh = [];
    const area = [];
    const edge = [];

    child.stdout.on('data', (chunk) => {
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      while (pending.length >= frameBytes) {
        const cur = pending.subarray(0, frameBytes);
        pending = pending.subarray(frameBytes);

        let dsum = 0;
        let edgeSum = 0;
        let count = 0;
        let sx = 0, sy = 0;
        let minX = W, maxX = 0, minY = H, maxY = 0;

        if (prev) {
          // Frame difference + largest motion cluster on a coarse grid.
          for (let y = 0; y < H; y++) {
            for (let x = 0; x < W; x++) {
              const i = y * W + x;
              const d = Math.abs(cur[i] - prev[i]);
              dsum += d;
              if (x < W - 1) edgeSum += Math.abs(cur[i + 1] - cur[i]);
              if (y < H - 1) edgeSum += Math.abs(cur[i + W] - cur[i]);
            }
          }
          const meanDiff = dsum / frameBytes / 255;
          const threshold = Math.max(5, meanDiff * 255 * 1.6);
          for (let y = 0; y < H; y++) {
            for (let x = 0; x < W; x++) {
              const i = y * W + x;
              if (Math.abs(cur[i] - prev[i]) > threshold) {
                sx += x; sy += y; count++;
                if (x < minX) minX = x; if (x > maxX) maxX = x;
                if (y < minY) minY = y; if (y > maxY) maxY = y;
              }
            }
          }

          // Global camera shift via projection matching.
          const curCols = new Float32Array(W);
          const prevCols = new Float32Array(W);
          const curRows = new Float32Array(H);
          const prevRows = new Float32Array(H);
          for (let y = 0; y < H; y++) {
            for (let x = 0; x < W; x++) {
              const i = y * W + x;
              curCols[x] += cur[i]; prevCols[x] += prev[i];
              curRows[y] += cur[i]; prevRows[y] += prev[i];
            }
          }
          panX.push(shift1d(curCols, prevCols, 8, W));
          panY.push(shift1d(curRows, prevRows, 6, H));
          edge.push(Math.round((edgeSum / (frameBytes * 2 * 255)) * 10000) / 10000);
        } else {
          diff.push(0);
          panX.push(0); panY.push(0); edge.push(0);
          cx.push(0.5); cy.push(0.5); bw.push(0.2); bh.push(0.2); area.push(0);
        }

        if (prev) {
          const meanDiff = dsum / frameBytes / 255;
          diff.push(Math.round(meanDiff * 10000) / 10000);
          if (count > 4) {
            cx.push((sx / count) / W);
            cy.push((sy / count) / H);
            bw.push((maxX - minX + 1) / W);
            bh.push((maxY - minY + 1) / H);
            area.push(count / frameBytes);
          } else {
            cx.push(cx[cx.length - 1] ?? 0.5);
            cy.push(cy[cy.length - 1] ?? 0.5);
            bw.push(0.15); bh.push(0.15); area.push(0);
          }
        }

        prev = Buffer.from(cur); // copy: ffmpeg reuses its buffer
        idx++;
        if (onProgress && duration > 0 && idx % 25 === 0) {
          onProgress(Math.min(0.999, (idx / fps) / duration));
        }
      }
    });

    child.stderr.on('data', (d) => { stderr += d.toString(); if (stderr.length > 8000) stderr = stderr.slice(-8000); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0 && idx === 0) return reject(new Error(`vision decode failed (${code}): ${stderr.slice(-800)}`));

      const smoothDiff = smoothSeries(diff, 2);
      const freezes = [];
      let runStart = -1;
      for (let i = 0; i < smoothDiff.length; i++) {
        const quiet = smoothDiff[i] < 0.0022;
        if (quiet && runStart < 0) runStart = i;
        if ((!quiet || i === smoothDiff.length - 1) && runStart >= 0) {
          const end = quiet ? i + 1 : i;
          if ((end - runStart) / fps >= 0.22) {
            freezes.push({
              start: Math.round((runStart / fps) * 100) / 100,
              end: Math.round((end / fps) * 100) / 100,
              duration: Math.round(((end - runStart) / fps) * 100) / 100,
            });
          }
          runStart = -1;
        }
      }

      const peaks = [];
      for (let i = 1; i < smoothDiff.length - 1; i++) {
        if (smoothDiff[i] > smoothDiff[i - 1] && smoothDiff[i] >= smoothDiff[i + 1] && smoothDiff[i] > 0.02) {
          if (!peaks.length || (i - peaks[peaks.length - 1].i) / fps > 0.8) {
            peaks.push({ i, t: Math.round((i / fps) * 100) / 100, strength: Math.round(smoothDiff[i] * 1000) / 1000 });
          }
        }
      }
      peaks.sort((a, b) => b.strength - a.strength);

      resolve({
        fps,
        width: W,
        height: H,
        frames: idx,
        duration: Math.round((idx / fps) * 100) / 100,
        diff: Array.from(smoothDiff, (v) => Math.round(v * 10000) / 10000),
        rawDiff: diff,
        panX,
        panY,
        cx,
        cy,
        bw,
        bh,
        area,
        edge,
        smoothDiff,
        freezes,
        motionPeaks: peaks.slice(0, 80),
        stats: {
          mean: Math.round((smoothDiff.reduce((a, b) => a + b, 0) / (smoothDiff.length || 1)) * 10000) / 10000,
          p50: Math.round(percentile(Array.from(smoothDiff), 50) * 10000) / 10000,
          p90: Math.round(percentile(Array.from(smoothDiff), 90) * 10000) / 10000,
          p99: Math.round(percentile(Array.from(smoothDiff), 99) * 10000) / 10000,
          panAvg: Math.round((panX.reduce((a, b) => a + Math.abs(b), 0) / (panX.length || 1)) * 100) / 100,
          handheld: Math.round((panY.reduce((a, b) => a + Math.abs(b), 0) / (panY.length || 1)) * 100) / 100,
          edge: Math.round((edge.reduce((a, b) => a + b, 0) / (edge.length || 1)) * 10000) / 10000,
        },
      });
    });
  });
}

/** Interpolate the dominant motion blob at a given time. */
export function trackAt(vision, t, { maxPoints = 40, span = 0 } = {}) {
  if (!vision || !vision.fps) return [];
  const fps = vision.fps;
  const start = Math.max(0, Math.floor(t * fps));
  const end = span > 0 ? Math.min(vision.frames - 1, Math.ceil((t + span) * fps)) : start;
  const step = Math.max(1, Math.round(0.2 * fps));
  const points = [];
  for (let i = start; i <= end; i += step) {
    if (vision.area[i] == null) continue;
    points.push({
      t: Math.round(((i - start) / fps) * 100) / 100,
      x: Math.round((vision.cx[i] ?? 0.5) * 1000) / 1000,
      y: Math.round((vision.cy[i] ?? 0.5) * 1000) / 1000,
      r: Math.round(Math.max(0.035, Math.min(0.2, (vision.bw[i] + vision.bh[i]) / 4)) * 1000) / 1000,
    });
    if (points.length >= maxPoints) break;
  }
  return smoothTrack(points);
}

/** Remove jitter from a normalized track. */
export function smoothTrack(points) {
  if (points.length < 3) return points;
  const out = points.map((p) => ({ ...p }));
  for (let i = 1; i < out.length - 1; i++) {
    out[i].x = Math.round(((out[i - 1].x + out[i].x * 2 + out[i + 1].x) / 4) * 1000) / 1000;
    out[i].y = Math.round(((out[i - 1].y + out[i].y * 2 + out[i + 1].y) / 4) * 1000) / 1000;
    out[i].r = Math.round(((out[i - 1].r + out[i].r * 2 + out[i + 1].r) / 4) * 1000) / 1000;
  }
  return out;
}

/** Convert the vision frame index at a time. */
export function frameAt(vision, t) {
  return Math.max(0, Math.min(vision.frames - 1, Math.round(t * vision.fps)));
}
