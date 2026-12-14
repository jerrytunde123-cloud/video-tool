// Builds an editable sports edit plan from a reference profile and footage
// analysis. The plan is plain JSON: the UI can trim, split, reorder and rerender.
import { randomUUID } from 'node:crypto';

const DIMS = {
  '16:9': { 720: [1280, 720], 1080: [1920, 1080], 2160: [3840, 2160] },
  '9:16': { 720: [720, 1280], 1080: [1080, 1920], 2160: [2160, 3840] },
  '1:1': { 720: [720, 720], 1080: [1080, 1080], 2160: [2160, 2160] },
  '4:5': { 720: [864, 1080], 1080: [1080, 1350], 2160: [2160, 2700] },
};

function clamp(n, lo, hi) {
  return Math.max(lo, Math.min(hi, n));
}

function round(n, p = 2) {
  const k = Math.pow(10, p);
  return Math.round((Number(n) || 0) * k) / k;
}

function nearestAspect(a) {
  const opts = [['16:9', 16 / 9], ['9:16', 9 / 16], ['1:1', 1], ['4:5', 0.8]];
  let best = opts[0];
  let dist = Infinity;
  for (const o of opts) {
    const d = Math.abs(o[1] - a);
    if (d < dist) { dist = d; best = o; }
  }
  return best[0];
}

export function sportsBox(aspect, res) {
  const table = DIMS[aspect] || DIMS['16:9'];
  const key = res === '720' ? 720 : res === '2160' ? 2160 : 1080;
  const [w, h] = table[key];
  return { w, h };
}

function snapDuration(d, unit) {
  if (!unit || unit <= 0.1) return round(d, 2);
  const snapped = Math.round(d / unit) * unit;
  return round(clamp(snapped, unit, 120), 2);
}

function makeSegment(kind, patch) {
  return {
    id: patch.id || `${kind}-${randomUUID().slice(0, 6)}`,
    kind,
    label: patch.label || kind,
    srcStart: patch.srcStart == null ? null : round(patch.srcStart, 3),
    srcDur: patch.srcDur == null ? null : round(patch.srcDur, 3),
    speed: patch.speed == null ? 1 : patch.speed,
    duration: round(patch.duration, 3),
    text: patch.text || '',
    subtext: patch.subtext || '',
    zoom: patch.zoom == null ? 0 : patch.zoom,
    overlay: patch.overlay === undefined ? 'none' : patch.overlay,
    track: patch.track || [],
    transition: patch.transition || 'fade',
    volume: patch.volume == null ? 1 : patch.volume,
    repeat: !!patch.repeat,
  };
}

/**
 * @param {object} opts
 * @param {object|null} opts.reference  analyseSportsReference() result
 * @param {object} opts.footage         analyzeFootball() result
 * @param {object} opts.options         user controls
 */
export function buildSportsPlan({ reference = null, footage, options = {} }) {
  if (!footage || !Array.isArray(footage.highlights)) throw new Error('Footage analysis is required');

  const sourceDuration = Number(footage.duration) || 0;
  const refStyle = reference?.sports?.style || {};
  const refBpm = Number(reference?.sports?.bpm || 0);
  const footBpm = Number(footage?.sports?.bpm || 0);
  const bpm = refBpm || footBpm || 0;

  const aspect =
    options.aspect && options.aspect !== 'auto'
      ? options.aspect
      : nearestAspect(Number(reference?.aspect || footage.aspect || 9 / 16));
  const res = ['720', '1080', '2160'].includes(String(options.res)) ? String(options.res) : '1080';
  const box = sportsBox(aspect, res);
  const fps = clamp(Math.round(Number(options.fps) || 30), 12, 60);

  const target = clamp(Number(options.targetDuration) || (aspect === '9:16' ? 30 : 60), 5, 7200);
  const transition = ['cut', 'fade', 'flash'].includes(options.transition) ? options.transition : 'fade';
  const overlay = ['none', 'circle', 'box', 'arrow'].includes(options.overlay) ? options.overlay : 'circle';
  const overlayScale = clamp(Number(options.overlayScale ?? 1), 0.5, 2.5);
  const zoomStrength = clamp(Number(options.zoom ?? refStyle.zoomPunch ?? 0.08), 0, 0.25);
  const gradeStrength = clamp(Number(options.gradeStrength ?? 0.4), 0, 1);
  const replayCount = clamp(Math.round(Number(options.replayCount ?? 1)), 0, 6);
  const freeze = options.freeze !== false;
  const order = options.order === 'chronological' ? 'chronological' : 'score';
  const exclude = new Set(Array.isArray(options.excludeHighlights) ? options.excludeHighlights : []);

  const eligible = (footage.highlights || [])
    .filter((h) => h.duration >= 1.2 && !exclude.has(h.id))
    .sort((a, b) => (order === 'chronological' ? a.start - b.start : b.score - a.score));

  if (!eligible.length) throw new Error('No usable action windows found. Try a longer or more active clip.');

  const introDur = target < 12 ? 0.7 : 1.0;
  const outroDur = target < 12 ? 0.9 : 1.4;
  const unit = bpm ? clamp(60 / bpm / 2, 0.18, 1) : 0;
  const freezeBudget = freeze ? 0.7 : 0;

  // Keep individual clips close to the reference shot length. A 9 s highlight
  // should not become the whole reel, and a replay should not be longer than
  // the action it repeats.
  const baseClip = clamp((refStyle.shotLength || 0) * 1.1 || 4.5, 2.6, 6.5);
  const clipLenFor = (h) => clamp(Number(h.duration) || baseClip, 2.4, baseClip + 1.5);
  const replayLenFor = (d) => round(clamp(d * 0.55, 0.9, 1.7) / 0.5, 3);
  const reserveReplay = Math.min(replayCount, eligible.length) * replayLenFor(baseClip);
  const clipBudget = Math.max(2.5, target - introDur - outroDur - freezeBudget - reserveReplay);

  const picks = [];
  let clipSum = 0;
  for (const h of eligible) {
    const d = clipLenFor(h);
    if (picks.length && clipSum + d > clipBudget * 1.05) break;
    picks.push(h);
    clipSum += d;
    if (clipSum >= clipBudget * 0.98) break;
  }

  // Trim too many picks down to the budget, then scale/extend the rest.
  let durs = picks.map(clipLenFor);
  const replaySet = new Set(picks.slice(0, replayCount).map((h) => h.id));
  const replayDurs = new Map(picks.filter((h) => replaySet.has(h.id)).map((h, i) => [h.id, replayLenFor(durs[picks.indexOf(h)] || baseClip)]));
  const replaySum = [...replayDurs.values()].reduce((a, b) => a + b, 0);
  let available = Math.max(2.5, target - introDur - outroDur - freezeBudget - replaySum);

  while (durs.length > 1 && durs.reduce((a, b) => a + b, 0) > available * 1.08) {
    picks.pop();
    durs.pop();
  }
  clipSum = durs.reduce((a, b) => a + b, 0);

  if (clipSum > available) {
    const scale = available / clipSum;
    durs = durs.map((d) => clamp(d * scale, 1.5, d));
  } else if (clipSum < available) {
    let need = available - clipSum;
    for (let i = 0; i < picks.length && need > 0.05; i++) {
      const h = picks[i];
      const maxDur = Math.min(9, Math.max(1.5, sourceDuration - h.start));
      const add = Math.min(maxDur - durs[i], need);
      if (add > 0.02) { durs[i] += add; need -= add; }
    }
  }

  // Still short: repeat the strongest action windows rather than stretching one.
  const repeats = [];
  let repeatSum = durs.reduce((a, b) => a + b, 0);
  let guard = 0;
  while (repeatSum < available * 0.99 && guard < 12) {
    const i = guard % picks.length;
    const h = picks[i];
    const d = clamp(clipLenFor(h), 2.4, Math.min(8, Math.max(2.4, sourceDuration - h.start)));
    if (repeatSum + d > target - introDur - outroDur - freezeBudget) break;
    repeats.push({ h, d });
    repeatSum += d;
    guard++;
  }

  const segments = [];

  segments.push(
    makeSegment('title', {
      label: 'Intro',
      duration: clamp(snapDuration(introDur, unit), 0.5, 3),
      text: String(options.title || 'MATCH HIGHLIGHTS').slice(0, 60),
      subtext: String(options.subtitle || 'AI-assisted sports edit').slice(0, 90),
      zoom: 0.04,
      transition,
    })
  );

  const freezeStar = picks[0] || eligible[0];

  for (let pi = 0; pi < picks.length; pi++) {
    const h = picks[pi];
    const srcDur = clamp(durs[pi], 1.2, Math.max(1.2, sourceDuration - h.start));

    // Overlay track is relative to the highlight start.
    const track = (h.track || [])
      .filter((p) => p.t <= srcDur + 0.1)
      .map((p) => ({
        t: round(p.t, 2),
        x: p.x,
        y: p.y,
        r: round(clamp(p.r * overlayScale, 0.03, 0.25), 3),
      }));

    segments.push(
      makeSegment('clip', {
        label: h.label || 'Action',
        srcStart: h.start,
        srcDur,
        speed: 1,
        duration: srcDur,
        zoom: zoomStrength,
        overlay: overlay === 'none' ? 'none' : overlay,
        track,
        transition,
        text: '',
        volume: 1,
      })
    );

    if (replaySet.has(h.id) && srcDur >= 1) {
      const rSrc = clamp((replayDurs.get(h.id) || 2) * 0.5, 0.6, Math.min(srcDur, Math.max(0.6, sourceDuration - h.start)));
      const rDur = round(rSrc / 0.5, 3);
      const rTrack = track
        .filter((p) => p.t <= rSrc)
        .map((p) => ({ ...p, t: round(p.t / 0.5, 2), r: round(clamp(p.r * 1.1, 0.03, 0.25), 3) }));
      segments.push(
        makeSegment('replay', {
          label: 'Slow-motion replay',
          srcStart: h.start,
          srcDur: rSrc,
          speed: 0.5,
          duration: rDur,
          zoom: zoomStrength * 1.4,
          overlay: overlay === 'none' ? 'none' : overlay,
          track: rTrack,
          transition,
          text: options.replayText || 'REPLAY',
          volume: 0.85,
        })
      );
    }

    if (freeze && freezeStar && h.id === freezeStar.id && srcDur >= 0.6) {
      segments.push(
        makeSegment('freeze', {
          label: 'Freeze frame',
          srcStart: h.peak,
          srcDur: 0.1,
          speed: 1,
          duration: 0.7,
          zoom: 0.12,
          overlay: overlay === 'none' ? 'none' : overlay,
          track: [{ t: 0, x: h.track?.[0]?.x || 0.5, y: h.track?.[0]?.y || 0.45, r: overlayScale * 0.09 }],
          transition: 'flash',
          text: options.freezeText || 'MOMENT',
          volume: 0,
        })
      );
    }
  }

  for (const rep of repeats) {
    const h = rep.h;
    const d = clamp(rep.d, 1.2, Math.max(1.2, sourceDuration - h.start));
    segments.push(
      makeSegment('clip', {
        label: 'Action (repeat)',
        srcStart: h.start,
        srcDur: d,
        speed: 1,
        duration: d,
        zoom: zoomStrength * 1.2,
        overlay: overlay === 'none' ? 'none' : overlay,
        track: (h.track || []).filter((p) => p.t <= d),
        transition,
        repeat: true,
        volume: 1,
      })
    );
  }

  segments.push(
    makeSegment('outro', {
      label: 'Outro',
      duration: clamp(snapDuration(outroDur, unit), 0.7, 4),
      text: String(options.outroText || (options.handle ? `FOLLOW ${options.handle}` : 'FOLLOW FOR MORE')).slice(0, 70),
      subtext: String(options.branding || '').slice(0, 90),
      zoom: 0.06,
      transition,
    })
  );

  // Final duration correction: extend/shrink the last source clip so the plan
  // lands on the requested length when the source allows it.
  let total = segments.reduce((n, s) => n + s.duration, 0);
  if (Math.abs(total - target) > 0.1 || total < 5) {
    const delta = target - total;
    const lastClip =
      [...segments].reverse().find((s) => s.kind === 'clip' && !s.repeat) ||
      [...segments].reverse().find((s) => s.kind === 'clip');
    if (lastClip) {
      if (delta > 0) {
        // Try every clip (not just the last): a pick near the end of the source
        // may have no tail left to extend, while an earlier one does.
        let need = delta;
        const clips = [...segments].filter((s) => s.kind === 'clip').reverse();
        for (const clip of clips) {
          if (need <= 0.02) break;
          const avail = Math.max(0, sourceDuration - clip.srcStart - clip.srcDur);
          const addSrc = Math.min(need * clip.speed, avail);
          if (addSrc <= 0.02) continue;
          clip.srcDur = round(clip.srcDur + addSrc, 3);
          clip.duration = round(clip.srcDur / clip.speed, 3);
          need -= addSrc / clip.speed;
        }
        // Last resort: a slightly longer outro/title keeps short reels above
        // the 5 s minimum without inventing footage.
        if (need > 0.02) {
          const outro = segments.find((s) => s.kind === 'outro');
          if (outro) {
            const add = Math.min(need, Math.max(0, 4 - outro.duration));
            outro.duration = round(outro.duration + add, 3);
            need -= add;
          }
        }
        if (need > 0.02) {
          const title = segments.find((s) => s.kind === 'title');
          if (title) {
            const add = Math.min(need, Math.max(0, 3 - title.duration));
            title.duration = round(title.duration + add, 3);
          }
        }
      } else {
        const cut = Math.min(lastClip.duration - 1, -delta);
        if (cut > 0.02) {
          lastClip.srcDur = round(Math.max(1, lastClip.srcDur - cut * lastClip.speed), 3);
          lastClip.duration = round(lastClip.srcDur / lastClip.speed, 3);
        }
      }
      total = segments.reduce((n, s) => n + s.duration, 0);
    }
  }

  // Never hand the renderer a reel below the 5 s minimum: extend a clip (or the
  // title card as a last resort) by the tiny remainder.
  if (total < 5) {
    const need = 5.05 - total;
    const clip = [...segments]
      .filter((s) => s.kind === 'clip')
      .reverse()
      .find((c) => sourceDuration - c.srcStart - c.srcDur > 0.02);
    if (clip) {
      const addSrc = Math.min(need * clip.speed, sourceDuration - clip.srcStart - clip.srcDur);
      clip.srcDur = round(clip.srcDur + addSrc, 3);
      clip.duration = round(clip.srcDur / clip.speed, 3);
    } else {
      const title = segments.find((s) => s.kind === 'title');
      if (title) title.duration = round(title.duration + need, 3);
    }
    total = segments.reduce((n, s) => n + s.duration, 0);
  }

  const grade = reference?.sports?.style?.grade || footage.colour
    ? {
        strength: gradeStrength,
        mean: reference?.sports?.style?.grade || {
          r: footage.colour.mean.r, g: footage.colour.mean.g, b: footage.colour.mean.b,
          luma: footage.colour.luma, saturation: footage.colour.saturation,
        },
      }
    : { strength: gradeStrength, mean: null };

  const sfx = [];
  // Auto cues are original generated sounds (CC0), added by the renderer only
  // if the files exist. They make cuts feel intentional without copying a ref.
  const firstClip = segments.find((s) => s.kind === 'clip');
  if (firstClip) sfx.push({ id: 'bed:sports-impact.m4a', at: round(introDur, 2), gain: 0.55, role: 'impact' });
  if (replayCount) sfx.push({ id: 'bed:sports-whoosh.m4a', at: round(introDur + firstClip.duration, 2), gain: 0.4, role: 'replay' });
  sfx.push({ id: 'bed:sports-riser.m4a', at: round(Math.max(0, total - outroDur - 1.2), 2), gain: 0.35, role: 'riser' });

  const plan = {
    version: 1,
    id: randomUUID().slice(0, 12),
    createdAt: new Date().toISOString(),
    source: {
      duration: round(sourceDuration, 2),
      width: footage.width,
      height: footage.height,
      fps: footage.fps,
    },
    reference: reference
      ? {
          duration: reference.duration,
          bpm: reference.sports?.bpm || 0,
          shotLength: reference.sports?.style?.shotLength || reference.avgShot,
          grade: reference.sports?.style?.grade || null,
          freezeRate: reference.sports?.style?.freezeRate || 0,
          beatSync: reference.sports?.beatSync || 0,
        }
      : null,
    aspect,
    res,
    box,
    fps,
    duration: round(total, 2),
    beat: { bpm, unit: round(unit, 3) },
    grade,
    audio: {
      originalGain: clamp(Number(options.originalGain ?? 1), 0, 2),
      musicGain: clamp(Number(options.musicGain ?? 0.22), 0, 1.5),
      sfxGain: clamp(Number(options.sfxGain ?? 0.8), 0, 1.5),
      duck: options.duck !== false,
      targetLufs: clamp(Number(options.targetLufs ?? refStyle.targetLufs ?? -14), -20, -9),
      fadeIn: 0.25,
      fadeOut: 0.4,
      sfx: sfx.filter((c) => c.at < total - 0.1),
    },
    segments,
    options: {
      codec: options.codec === 'h265' ? 'h265' : 'h264',
      bitrate: String(options.bitrate || ''),
      preset: options.preset || 'veryfast',
      logoScale: clamp(Number(options.logoScale ?? 0.14), 0.04, 0.5),
      logoPosition: options.logoPosition || 'br',
      handle: String(options.handle || '').slice(0, 40),
    },
    notes: [
      `Plan length ${round(total, 2)}s from ${picks.length} highlight window(s).`,
      bpm ? `Cut durations snapped toward ${bpm} BPM (${round(unit, 2)}s grid).` : 'No beat grid; cuts use reference shot length.',
      `${replayCount} replay(s), ${freeze ? '1 freeze frame' : 'no freeze frames'}.`,
      'Review highlight selection and tracking before publishing; this is an assistant, not an auto-publisher.',
    ],
  };

  return plan;
}

/** Total duration of an arbitrary edited plan. */
export function planDuration(plan) {
  return round((plan?.segments || []).reduce((n, s) => n + (Number(s.duration) || 0), 0), 2);
}

/** Recompute derived values after the UI edits a plan. */
export function refreshPlan(plan) {
  plan.duration = planDuration(plan);
  plan.audio = plan.audio || {};
  plan.audio.sfx = (plan.audio.sfx || []).filter((c) => Number(c.at) >= 0 && Number(c.at) < plan.duration);
  return plan;
}
