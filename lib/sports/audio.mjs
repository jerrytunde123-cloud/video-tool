// Audio intelligence for sports edits: tempo, beat grid, energy sections and
// excitement peaks. Uses ffmpeg for decoding and plain DSP in Node — no
// librosa/PyTorch dependency, so it runs on the same device as the renderer.
import { spawn } from 'node:child_process';
import { FFMPEG } from '../ffmpeg.mjs';

const DEFAULT_RATE = 8000;

/** Decode any audio track to mono signed 16-bit PCM. */
export function decodePcm(file, { rate = DEFAULT_RATE, maxSeconds = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const args = ['-hide_banner', '-nostdin', '-i', file, '-vn', '-ac', '1', '-ar', String(rate), '-f', 's16le'];
    if (maxSeconds > 0) args.push('-t', String(maxSeconds));
    args.push('-');

    const child = spawn(FFMPEG, args);
    const chunks = [];
    let stderr = '';
    let size = 0;

    child.stdout.on('data', (d) => {
      chunks.push(d);
      size += d.length;
      // Hard cap: 30 minutes at 8 kHz mono is ~28 MB, plenty for a reel.
      if (size > 32 * 1024 * 1024) {
        child.kill('SIGKILL');
      }
    });
    child.stderr.on('data', (d) => { stderr += d.toString(); if (stderr.length > 8000) stderr = stderr.slice(-8000); });
    child.on('error', reject);
    child.on('close', () => {
      const buf = Buffer.concat(chunks);
      const copy = new Int16Array(buf.length / 2);
      for (let i = 0; i < copy.length; i++) copy[i] = buf.readInt16LE(i * 2);
      resolve({ pcm: copy, rate, truncated: size >= 32 * 1024 * 1024 });
    });
  });
}

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const i = Math.min(sorted.length - 1, Math.max(0, Math.round((p / 100) * (sorted.length - 1))));
  return sorted[i];
}

function movingAverage(values, radius) {
  const out = new Float32Array(values.length);
  let sum = 0;
  const win = radius * 2 + 1;
  for (let i = 0; i < values.length; i++) {
    const add = i + radius;
    const sub = i - radius - 1;
    if (add < values.length) sum += values[add];
    if (sub >= 0) sum -= values[sub];
    const n = Math.min(values.length - 1, add) - Math.max(0, sub) || 1;
    out[i] = sum / n;
  }
  return out;
}

/**
 * Analyse raw PCM.
 * Returns a compact profile plus a 10 Hz envelope for the UI.
 */
export function analyzePcm(pcm, rate, { duration = 0 } = {}) {
  const hop = Math.max(1, Math.round(rate * 0.02)); // 20 ms
  const frames = Math.floor(pcm.length / hop);
  if (!frames) {
    return {
      duration: 0, bpm: 0, beatTimes: [], envelope: [], rmsDb: [], sections: [],
      peaks: [], energy: 0, silence: 1, rate,
    };
  }

  const rms = new Float32Array(frames);
  let peak = 0;
  for (let f = 0; f < frames; f++) {
    let sum = 0;
    const start = f * hop;
    for (let i = 0; i < hop; i++) {
      const s = pcm[start + i] / 32768;
      sum += s * s;
    }
    const v = Math.sqrt(sum / hop);
    rms[f] = v;
    if (v > peak) peak = v;
  }

  const smooth = movingAverage(rms, 2);
  const avg = smooth.reduce((a, b) => a + b, 0) / smooth.length;
  const loud = percentile(Array.from(smooth), 90);
  const floor = percentile(Array.from(smooth), 10);

  // Onset strength: positive spectral-energy change, smoothed.
  const flux = new Float32Array(frames);
  for (let i = 1; i < frames; i++) flux[i] = Math.max(0, smooth[i] - smooth[i - 1]);
  const fluxSmooth = movingAverage(flux, 2);

  // Adaptive peak picking (1 s local statistics).
  const win = Math.max(8, Math.round(1 / 0.02));
  const peaks = [];
  let lastPeak = -Infinity;
  for (let i = 2; i < frames - 2; i++) {
    const lo = Math.max(0, i - win);
    const hi = Math.min(frames, i + win);
    let sum = 0, sum2 = 0;
    for (let j = lo; j < hi; j++) { sum += fluxSmooth[j]; sum2 += fluxSmooth[j] * fluxSmooth[j]; }
    const n = hi - lo;
    const mean = sum / n;
    const std = Math.sqrt(Math.max(0, sum2 / n - mean * mean));
    const threshold = mean + std * 0.9 + 1e-5;
    if (
      fluxSmooth[i] > threshold &&
      fluxSmooth[i] >= fluxSmooth[i - 1] &&
      fluxSmooth[i] >= fluxSmooth[i + 1] &&
      (i - lastPeak) * 0.02 > 0.16
    ) {
      peaks.push({
        t: Math.round(i * 0.02 * 1000) / 1000,
        strength: Math.round((fluxSmooth[i] / (loud + 1e-6)) * 1000) / 1000,
      });
      lastPeak = i;
    }
  }

  // Tempo from autocorrelation of the onset envelope, 60–190 BPM.
  const hopSec = 0.02;
  let bestBpm = 0;
  let bestScore = -Infinity;
  for (let bpm = 60; bpm <= 190; bpm++) {
    const lag = Math.round((60 / bpm) / hopSec);
    if (lag < 2 || lag >= frames) continue;
    let score = 0;
    for (let i = lag; i < frames; i++) score += fluxSmooth[i] * fluxSmooth[i - lag];
    score /= (frames - lag) || 1;
    // Prefer tempos in the 85–160 range when scores are close.
    const centre = Math.exp(-Math.pow((bpm - 122) / 70, 2)) * 0.12;
    score *= 1 + centre;
    if (score > bestScore) { bestScore = score; bestBpm = bpm; }
  }

  const beatTimes = [];
  if (bestBpm > 0) {
    const lag = Math.round((60 / bestBpm) / hopSec);
    let bestPhase = 0, bestPhaseScore = -Infinity;
    for (let phase = 0; phase < lag; phase++) {
      let score = 0;
      for (let i = phase; i < frames; i += lag) score += fluxSmooth[i];
      if (score > bestPhaseScore) { bestPhaseScore = score; bestPhase = phase; }
    }
    for (let i = bestPhase; i < frames; i += lag) {
      beatTimes.push(Math.round(i * hopSec * 1000) / 1000);
    }
  }

  // Sections: 1 s mean energy, merged into quiet / build / peak runs.
  const secFrames = Math.round(1 / hopSec);
  const sections = [];
  let current = null;
  for (let s = 0; s < frames; s += secFrames) {
    const end = Math.min(frames, s + secFrames);
    let sum = 0;
    for (let i = s; i < end; i++) sum += smooth[i];
    const e = sum / (end - s);
    const norm = loud > 1e-6 ? e / loud : 0;
    const level = norm < 0.28 ? 'quiet' : norm < 0.62 ? 'build' : 'peak';
    if (!current || current.level !== level) {
      current = { start: Math.round(s * hopSec * 100) / 100, end: Math.round(end * hopSec * 100) / 100, level };
      sections.push(current);
    } else {
      current.end = Math.round(end * hopSec * 100) / 100;
    }
  }

  // 10 Hz envelope for UI waveforms and planning.
  const envStep = Math.round(0.1 / hopSec);
  const envelope = [];
  for (let i = 0; i < frames; i += envStep) {
    let m = 0;
    for (let j = i; j < Math.min(frames, i + envStep); j++) if (smooth[j] > m) m = smooth[j];
    envelope.push(Math.round((m / (loud || 1)) * 1000) / 1000);
  }

  const durationSec = duration || frames * hopSec;
  return {
    duration: Math.round(durationSec * 100) / 100,
    rate,
    bpm: bestBpm,
    beatTimes,
    beatCount: beatTimes.length,
    envelope,
    peakDb: Math.round(20 * Math.log10(Math.max(peak, 1e-6)) * 10) / 10,
    avgDb: Math.round(20 * Math.log10(Math.max(avg, 1e-6)) * 10) / 10,
    loud,
    floor,
    energy: Math.round((loud / (floor + 1e-6)) * 10) / 10,
    silence: Math.round((floor / (loud || 1)) * 1000) / 1000,
    peaks: peaks.slice(0, 400),
    sections: sections.slice(0, 300),
  };
}

/** Convenience: decode + analyse in one call. */
export async function analyzeAudio(file, { duration = 0, rate = DEFAULT_RATE, maxSeconds = 0 } = {}) {
  const { pcm, truncated } = await decodePcm(file, { rate, maxSeconds });
  return { ...analyzePcm(pcm, rate, { duration }), truncated };
}
