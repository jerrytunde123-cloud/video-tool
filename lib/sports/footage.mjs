// Football footage analysis and highlight candidate generation.
// Real measurements: scene cuts, motion energy, camera movement, crowd/commentary
// energy, beat grid and freeze runs. Highlight ranking is a transparent heuristic;
// it does not pretend to classify goals or players semantically.
import { probe } from '../ffmpeg.mjs';
import { analyzeReference } from '../refstyle.mjs';
import { analyzeVision, trackAt } from './vision.mjs';
import { analyzeAudio } from './audio.mjs';
import { detectFreezes } from './scenes.mjs';

const STEP = 0.25;

function round(n, p = 2) {
  const k = Math.pow(10, p);
  return Math.round((Number(n) || 0) * k) / k;
}

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.round((p / 100) * (sorted.length - 1))))];
}

function maxIn(arr, a, b) {
  let m = 0;
  const start = Math.max(0, Math.floor(a));
  const end = Math.min(arr.length, Math.ceil(b));
  for (let i = start; i < end; i++) if (arr[i] > m) m = arr[i];
  return m;
}

function minIn(arr, a, b) {
  let m = Infinity;
  const start = Math.max(0, Math.floor(a));
  const end = Math.min(arr.length, Math.ceil(b));
  for (let i = start; i < end; i++) if (arr[i] < m) m = arr[i];
  return m === Infinity ? 0 : m;
}

function clamp(n, lo, hi) {
  return Math.max(lo, Math.min(hi, n));
}

function compressEnvelope(env, maxPoints = 900) {
  if (!env || env.length <= maxPoints) return env || [];
  const out = [];
  const size = env.length / maxPoints;
  for (let i = 0; i < maxPoints; i++) {
    const a = Math.floor(i * size);
    const b = Math.min(env.length, Math.floor((i + 1) * size));
    let m = 0;
    for (let j = a; j < b; j++) if (env[j] > m) m = env[j];
    out.push(round(m, 2));
  }
  return out;
}

/**
 * Analyse a football clip and return ranked action windows.
 * `refProfile` is optional; when present its shot length guides window length.
 */
export async function analyzeFootball(file, refProfile = null) {
  const info = await probe(file);
  const duration = info.duration || 0;

  const [base, audio, vision, freezes] = await Promise.all([
    analyzeReference(file),
    analyzeAudio(file, { duration }),
    analyzeVision(file, { fps: 8, duration }).catch(() => null),
    detectFreezes(file),
  ]);

  if (!vision) {
    return {
      ...base,
      sports: { error: 'motion analysis unavailable' },
      highlights: [],
      notes: ['Could not decode frames for motion analysis.'],
    };
  }

  const gridN = Math.max(1, Math.floor(duration / STEP));
  const motion = new Float32Array(gridN);
  const audioE = new Float32Array(gridN);
  const score = new Float32Array(gridN);

  const motionP10 = percentile(Array.from(vision.smoothDiff), 10);
  const motionP90 = Math.max(motionP10 + 1e-4, percentile(Array.from(vision.smoothDiff), 90));
  const audioP90 = Math.max(1e-4, percentile(audio.envelope, 90));
  const audioFloor = percentile(audio.envelope, 20);

  let prevCx = 0.5;
  let prevCy = 0.5;
  for (let i = 0; i < gridN; i++) {
    const t = i * STEP;
    const f0 = t * vision.fps;
    const f1 = (t + STEP) * vision.fps;

    let m = 0;
    for (let f = Math.floor(f0); f < Math.ceil(f1) && f < vision.smoothDiff.length; f++) {
      if (vision.smoothDiff[f] > m) m = vision.smoothDiff[f];
    }
    motion[i] = round(clamp((m - motionP10) / (motionP90 - motionP10), 0, 1.5), 3);

    const a0 = t * 10;
    const a1 = (t + STEP) * 10;
    let a = 0;
    for (let j = Math.floor(a0); j < Math.ceil(a1) && j < audio.envelope.length; j++) {
      if (audio.envelope[j] > a) a = audio.envelope[j];
    }
    audioE[i] = round(clamp((a - audioFloor) / (audioP90 - audioFloor + 1e-6), 0, 1.5), 3);

    score[i] = round(clamp(motion[i] * 0.62 + audioE[i] * 0.38 + motion[i] * audioE[i] * 0.18, 0, 1.6), 3);

    // Track the dominant motion blob in source-normalised coordinates.
    const f = Math.round(t * vision.fps);
    if (vision.area[f] > 0.0008) { prevCx = vision.cx[f]; prevCy = vision.cy[f]; }
    vision.cx[f] = vision.cx[f] ?? prevCx;
    vision.cy[f] = vision.cy[f] ?? prevCy;
  }

  // Candidate peaks: local maxima separated by at least 4.5 s.
  const raw = [];
  for (let i = 3; i < gridN - 3; i++) {
    if (score[i] < 0.34) continue;
    let isMax = true;
    for (let j = i - 2; j <= i + 2; j++) {
      if (j !== i && score[j] > score[i]) { isMax = false; break; }
    }
    if (isMax) raw.push({ i, t: i * STEP, score: score[i] });
  }
  raw.sort((a, b) => b.score - a.score);

  const chosen = [];
  for (const c of raw) {
    if (chosen.length >= 36) break;
    if (chosen.some((x) => Math.abs(x.t - c.t) < 4.5)) continue;
    chosen.push(c);
  }
  chosen.sort((a, b) => a.t - b.t);

  const refShot = Number(refProfile?.sports?.style?.shotLength || refProfile?.avgShot || 0);
  const baseLen = refShot > 0.8 ? refShot * 1.15 : 4.5;

  const highlights = chosen.map((c, n) => {
    const len = round(clamp(baseLen, 2.8, 9), 2);
    let start = clamp(c.t - len * 0.38, 0, Math.max(0, duration - len));
    if (start + len > duration) start = Math.max(0, duration - len);
    const end = start + len;

    // Look at the next 4 s for a celebration-like pattern: loud, low motion.
    let celebration = false;
    if (end + 2 < duration) {
      const a = maxIn(audioE, (end) / STEP, (end + 3) / STEP);
      const m = maxIn(motion, (end) / STEP, (end + 3) / STEP);
      celebration = a > 0.55 && m < 0.55;
    }

    const reasons = [];
    if (maxIn(motion, start / STEP, end / STEP) > 0.55) reasons.push('motion');
    if (maxIn(audioE, start / STEP, end / STEP) > 0.55) reasons.push('crowd/commentary');
    const nearCut = (base.cuts || []).some((t) => t > start - 0.6 && t < end + 0.6);
    if (nearCut) reasons.push('scene change');
    if (celebration) reasons.push('possible celebration');

    const track = trackAt(vision, start, { span: len, maxPoints: 32 });
    const peakAt = round(clamp(c.t, start, end), 2);

    return {
      id: `h${String(n + 1).padStart(2, '0')}`,
      index: n + 1,
      start: round(start, 2),
      end: round(end, 2),
      duration: round(end - start, 2),
      peak: peakAt,
      score: Math.round(clamp(c.score, 0, 1.6) / 1.6 * 100),
      rawScore: round(c.score, 3),
      motion: round(maxIn(motion, start / STEP, end / STEP), 2),
      audio: round(maxIn(audioE, start / STEP, end / STEP), 2),
      celebration,
      reasons,
      track: track && track.length ? track : [{ t: 0, x: 0.5, y: 0.5, r: 0.08 }],
      label: celebration ? 'Action + celebration' : 'Action peak',
    };
  });

  const timeline = [];
  for (let i = 0; i < gridN; i += 2) {
    timeline.push({
      t: round(i * STEP, 1),
      motion: motion[i],
      audio: audioE[i],
      score: score[i],
    });
  }

  const best = highlights.reduce((a, b) => (!a || b.score > a.score ? b : a), null);

  const notes = [
    info.audio ? 'Original audio analysed; commentary and crowd are preserved by default.' : 'No audio track found — the mix will be music/SFX only.',
    audio.bpm ? `Footage tempo ≈ ${audio.bpm} BPM` : 'No strong tempo in the footage; the reference tempo will drive cuts.',
    `${highlights.length} action candidates ranked from motion + audio energy. Verify before publishing.`,
    freezes.length ? `${freezes.length} freeze/hold runs detected.` : 'No freeze/hold runs detected.',
    'Player tracking follows the dominant motion blob. Use manual offset/radius controls when it drifts.',
  ];

  return {
    ...base,
    width: info.video?.width || base.width,
    height: info.video?.height || base.height,
    fps: info.video?.fps || base.fps,
    sports: {
      bpm: audio.bpm,
      beats: (audio.beatTimes || []).slice(0, 5000),
      beatCount: audio.beatCount,
      envelope: compressEnvelope(audio.envelope),
      sections: audio.sections,
      audio: { peakDb: audio.peakDb, avgDb: audio.avgDb, energy: audio.energy, silence: audio.silence },
      motion: vision.stats,
      freezes,
      timeline,
    },
    highlights,
    mainTrack: best?.track || null,
    notes,
    analysedAt: new Date().toISOString(),
  };
}
