// Reference intelligence for sports edits.
// Combines the existing colour/loudness/cut analysis with motion, freeze,
// camera and beat analysis, then reduces it to an editable numeric style.
import { probe } from '../ffmpeg.mjs';
import { analyzeReference } from '../refstyle.mjs';
import { analyzeVision } from './vision.mjs';
import { analyzeAudio } from './audio.mjs';
import { detectFreezes, lumaTimeline } from './scenes.mjs';

function round(n, p = 2) {
  const k = Math.pow(10, p);
  return Math.round((Number(n) || 0) * k) / k;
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

function nearestBeat(beats, t) {
  if (!beats || !beats.length) return Infinity;
  let best = Infinity;
  // beats are sorted; cheap linear scan is fine at this size
  for (const b of beats) {
    const d = Math.abs(b - t);
    if (d < best) best = d;
    if (b > t + 1) break;
  }
  return best;
}

/**
 * Full sports reference profile. Non-destructive: only measurements.
 */
export async function analyzeSportsReference(file) {
  const info = await probe(file);
  const duration = info.duration || 0;

  const [base, audio, vision, freezes, luma] = await Promise.all([
    analyzeReference(file),
    analyzeAudio(file, { duration }),
    analyzeVision(file, { fps: 8, duration }).catch(() => null),
    detectFreezes(file),
    lumaTimeline(file, 4),
  ]);

  const cuts = base.cuts || [];
  const beats = audio.beatTimes || [];

  // Classify each cut as a hard cut or a dip/fade using the luma timeline.
  const transitions = cuts.map((t) => {
    const i = Math.round(t * 4);
    const before = luma[Math.max(0, i - 2)] ?? 128;
    const at = luma[Math.max(0, Math.min(luma.length - 1, i))] ?? before;
    const after = luma[Math.min(luma.length - 1, i + 2)] ?? at;
    const dip = before > 0 && (before - at) / before > 0.18;
    return { t, type: dip ? 'dip' : 'hard', luma: round(at, 1) };
  });

  const nearBeat = cuts.filter((t) => nearestBeat(beats, t) <= 0.14).length;
  const beatSync = cuts.length ? round(nearBeat / cuts.length, 2) : 0;

  const freezesPerMinute = duration > 0 ? round((freezes.length / duration) * 60, 2) : 0;
  const dipCount = transitions.filter((x) => x.type === 'dip').length;

  const motion = vision?.stats || { mean: 0, p90: 0, p99: 0, panAvg: 0, handheld: 0, edge: 0 };
  const slowFrames = vision
    ? vision.smoothDiff.reduce((n, v) => n + (v >= 0.0022 && v < 0.012 ? 1 : 0), 0)
    : 0;
  const slowRatio = vision && vision.frames ? round(slowFrames / vision.frames, 2) : 0;

  // Style numbers used by the plan builder. These are deliberately bounded:
  // a reference should influence the edit, not break the render.
  const suggested = {
    shotLength: round(Math.max(0.8, Math.min(12, base.avgShot || 3.5))),
    cutsPerMinute: round(base.shotsPerMinute || 0, 1),
    bpm: audio.bpm || 0,
    beatSync,
    freezeRate: freezesPerMinute,
    slowMoRatio: slowRatio,
    transitionMix: cuts.length ? { hard: round((cuts.length - dipCount) / cuts.length, 2), dip: round(dipCount / cuts.length, 2) } : { hard: 1, dip: 0 },
    zoomPunch: round(Math.max(0.05, Math.min(0.16, 0.055 + motion.p90 * 0.35)), 3),
    handheld: motion.handheld,
    cameraPan: motion.panAvg,
    edgeDensity: motion.edge,
    loudness: base.loudness?.integratedLufs ?? -14,
    truePeak: base.loudness?.truePeak ?? -1.5,
    targetLufs: round(Math.max(-16, Math.min(-12, base.loudness?.integratedLufs ?? -14)), 1),
    grade: base.colour
      ? {
          meanHex: base.colour.meanHex,
          r: round(base.colour.mean.r, 1),
          g: round(base.colour.mean.g, 1),
          b: round(base.colour.mean.b, 1),
          luma: round(base.colour.luma, 3),
          saturation: round(base.colour.saturation, 3),
          palette: base.colour.palette,
        }
      : null,
    aspect: base.aspect,
  };

  const notes = [
    ...(base.notes || []),
    audio.bpm
      ? `Tempo ≈ ${audio.bpm} BPM · ${audio.beatCount} beats · ${Math.round(beatSync * 100)}% of cuts land on a beat`
      : 'Tempo not detected — cuts will use the reference shot length',
    freezes.length
      ? `${freezes.length} freeze/hold sections (≈${freezesPerMinute}/min)`
      : 'No freeze/hold sections detected',
    `Motion: mean ${motion.mean}, p90 ${motion.p90}; camera pan ${motion.panAvg}px low-res/frame`,
    `Transition mix: ${cuts.length - dipCount} hard, ${dipCount} dip/fade`,
    'Semantic labels (goal/tackle/celebration) and OCR overlay detection are not claimed; highlight candidates are motion+audio peaks with manual correction.',
  ];

  return {
    ...base,
    cuts,
    width: info.video?.width || base.width,
    height: info.video?.height || base.height,
    fps: info.video?.fps || base.fps,
    sports: {
      bpm: audio.bpm,
      beats: beats.slice(0, 5000),
      beatCount: audio.beatCount,
      sections: audio.sections,
      audio: {
        peakDb: audio.peakDb,
        avgDb: audio.avgDb,
        energy: audio.energy,
        silence: audio.silence,
        truncated: !!audio.truncated,
      },
      envelope: compressEnvelope(audio.envelope),
      motion,
      freezes,
      transitions,
      beatSync,
      slowMoRatio: slowRatio,
      style: suggested,
    },
    notes,
    analysedAt: new Date().toISOString(),
  };
}
