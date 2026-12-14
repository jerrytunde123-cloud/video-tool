// Video render recipes. Every recipe is a deterministic ffmpeg plan built from
// the job options, so results are reproducible and inspectable.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { run, probe, capabilities, hasFilter } from './ffmpeg.mjs';
import { analyzeReference } from './refstyle.mjs';
import { renderSports } from './sports/render.mjs';

export const DURATION_MIN = 5;
export const DURATION_MAX = 7200; // 120 minutes

const DIMS = {
  '16:9': { 1080: [1920, 1080], 720: [1280, 720] },
  '9:16': { 1080: [1080, 1920], 720: [720, 1280] },
  '1:1': { 1080: [1080, 1080], 720: [720, 720] },
  '4:5': { 1080: [1080, 1350], 720: [864, 1080] },
};

const PALETTES = [
  ['#0B1220', '#1B2A4A'],
  ['#14100B', '#3A2A18'],
  ['#0D1A14', '#1D3B2E'],
  ['#1A0D14', '#3A1D2E'],
  ['#101018', '#26263F'],
  ['#0A1418', '#173340'],
];

function clamp(n, lo, hi) {
  return Math.max(lo, Math.min(hi, n));
}

function even(n) {
  const v = Math.round(n);
  return v - (v % 2);
}

export function dims(aspect, res) {
  if (aspect === 'original') return null;
  const table = DIMS[aspect] || DIMS['16:9'];
  const [w, h] = table[res === '720' ? 720 : 1080];
  return { w, h };
}

export function clampDuration(n) {
  return clamp(Number(n) || 0, DURATION_MIN, DURATION_MAX);
}

function encArgs(caps, { crf = 20, preset = 'veryfast' } = {}) {
  if (caps.videoEncoder === 'h264_mediacodec') {
    return ['-c:v', 'h264_mediacodec', '-b:v', '6M', '-pix_fmt', 'yuv420p', '-movflags', '+faststart'];
  }
  if (caps.videoEncoder === 'mpeg4') {
    return ['-c:v', 'mpeg4', '-q:v', '4', '-pix_fmt', 'yuv420p', '-movflags', '+faststart'];
  }
  return ['-c:v', 'libx264', '-preset', preset, '-crf', String(crf), '-pix_fmt', 'yuv420p', '-movflags', '+faststart'];
}

const AUDIO_ARGS = ['-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2'];

function escPath(p) {
  return String(p).replace(/\\/g, '/').replace(/([:'\[\],;])/g, '\\$1');
}

function wrap(text, max) {
  const words = String(text).replace(/\s+/g, ' ').trim().split(' ');
  const lines = [];
  let cur = '';
  for (const w of words) {
    if (!cur.length) cur = w;
    else if ((cur + ' ' + w).length <= max) cur += ' ' + w;
    else { lines.push(cur); cur = w; }
  }
  if (cur.length) lines.push(cur);
  return lines;
}

/** Split a script into timed caption cues across `duration` seconds. */
export function scriptToCues(script, duration, maxChars = 42) {
  const clean = String(script || '').replace(/\r/g, '').trim();
  if (!clean) return [];
  let blocks = clean.split(/\n\s*\n/).map((s) => s.trim()).filter(Boolean);
  if (blocks.length <= 1) {
    const parts = clean.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
    blocks = parts.length ? parts : [clean];
  }
  const weighted = blocks.map((t) => ({ t, w: Math.max(6, t.length) }));
  const total = weighted.reduce((a, b) => a + b.w, 0);
  let cursor = 0;
  return weighted.map(({ t, w }) => {
    const span = (w / total) * duration;
    const cue = { start: cursor, end: cursor + span, text: t };
    cursor += span;
    return cue;
  });
}

function wrapCue(text, max) {
  return wrap(text, max).join('\n');
}

async function writeText(tmpDir, name, text) {
  await fsp.mkdir(tmpDir, { recursive: true });
  const p = path.join(tmpDir, name);
  await fsp.writeFile(p, text, 'utf8');
  return p;
}

/* ------------------------------------------------------------------ */
/* Shared audio / overlay builders                                     */
/* ------------------------------------------------------------------ */

/** Resolve music, voiceover, SFX cues and logo for a job. */
function collectMedia(job, ctx, { logo = true } = {}) {
  const o = job.options || {};
  const sfx = (Array.isArray(o.sfx) ? o.sfx : [])
    .slice(0, 8)
    .map((c) => ({ ...c, path: c && c.id ? ctx.input(c.id) : null }))
    .filter((c) => c.path);

  return {
    music: job.inputs.music ? ctx.input(job.inputs.music) : null,
    voiceover: job.inputs.voiceover ? ctx.input(job.inputs.voiceover) : null,
    sfx,
    logo: logo && job.inputs.logo ? ctx.input(job.inputs.logo) : null,
  };
}

/**
 * Build the audio filter graph and the matching `-i` arguments.
 * Inputs are appended in the exact order the graph expects.
 */
function buildAudio({ args, startIndex, originalLabel, media, targetLufs, musicGain = 0.22, duck = true }) {
  const parts = [];
  const mix = [];
  let idx = startIndex;

  const musicIdx = media.music ? idx++ : null;
  const voIdx = media.voiceover ? idx++ : null;
  const sfxIdx = media.sfx.map(() => idx++);

  if (media.music) args.push('-stream_loop', '-1', '-i', media.music);
  if (media.voiceover) args.push('-i', media.voiceover);
  for (const c of media.sfx) args.push('-i', c.path);

  let voLabel = null;
  if (voIdx != null) {
    parts.push(`[${voIdx}:a]volume=1.0[voRaw]`);
    voLabel = '[voRaw]';
  }

  if (musicIdx != null) {
    const gain = clamp(Number(musicGain), 0, 2).toFixed(2);
    parts.push(`[${musicIdx}:a]volume=${gain}[mus]`);
    if (duck && voIdx != null) {
      parts.push(`[voRaw]asplit=2[voMain][voKey]`);
      parts.push(`[mus][voKey]sidechaincompress=threshold=0.04:ratio=8:attack=20:release=350[musD]`);
      mix.push('[musD]', '[voMain]');
      voLabel = null;
    } else {
      mix.push('[mus]');
    }
  }

  if (voLabel) mix.push(voLabel);
  if (originalLabel) mix.unshift(originalLabel);

  sfxIdx.forEach((si, i) => {
    const at = Math.max(0, Number(media.sfx[i].at) || 0);
    const g = clamp(Number(media.sfx[i].gain ?? 0.9), 0, 2).toFixed(2);
    const ms = Math.round(at * 1000);
    parts.push(`[${si}:a]volume=${g},adelay=${ms}|${ms}[sfx${i}]`);
    mix.push(`[sfx${i}]`);
  });

  if (!mix.length) {
    return { parts, out: null, nextIndex: idx, hasLooped: !!media.music };
  }

  const lufs = clamp(Number(targetLufs || -14), -24, -9);
  if (mix.length === 1) {
    parts.push(`${mix[0]}loudnorm=I=${lufs}:TP=-1.5:LRA=11[aout]`);
  } else {
    parts.push(
      `${mix.join('')}amix=inputs=${mix.length}:duration=longest:normalize=0,` +
        `loudnorm=I=${lufs}:TP=-1.5:LRA=11[aout]`
    );
  }
  return { parts, out: '[aout]', nextIndex: idx, hasLooped: !!media.music };
}

/** Corner watermark. `prev` is the label of the incoming video. */
function buildWatermark(parts, logoIdx, prev, box, o) {
  const scale = clamp(Number(o.logoScale ?? 0.14), 0.04, 0.5);
  const opacity = clamp(Number(o.logoOpacity ?? 0.85), 0.05, 1);
  const margin = Math.round(box.w * 0.035);
  const pos = o.logoPosition || 'br';
  const xy =
    {
      tl: `${margin}:${margin}`,
      tr: `W-w-${margin}:${margin}`,
      bl: `${margin}:H-h-${margin}`,
      br: `W-w-${margin}:H-h-${margin}`,
      center: `(W-w)/2:(H-h)/2`,
    }[pos] || `W-w-${margin}:H-h-${margin}`;

  parts.push(
    `[${logoIdx}:v]scale=${Math.round(box.w * scale)}:-1,format=rgba,` +
      `colorchannelmixer=aa=${opacity}[lg]`
  );
  parts.push(`${prev}[lg]overlay=${xy}:shortest=1[vout]`);
  return '[vout]';
}

/** Trim window for a source clip, respecting 5s..120min. */
function clipWindow(job, info) {
  const srcDur = info.duration || 0;
  const start = clamp(Number(job.options.trimStart || 0), 0, Math.max(0, srcDur - 1));
  let dur = Number(job.options.duration || 0);
  if (!(dur > 0)) dur = srcDur - start;
  dur = clamp(dur, DURATION_MIN, DURATION_MAX);
  if (srcDur > 0 && start + dur > srcDur) dur = Math.max(1, srcDur - start);
  return { start, dur };
}

function addSourceInput(args, src, start) {
  if (start > 0) args.push('-ss', start.toFixed(3));
  args.push('-i', src);
}

/* ------------------------------------------------------------------ */
/* 1. Standardise existing footage                                     */
/* ------------------------------------------------------------------ */
function baseChain({ w, h, fps, fit, denoise, stabilize, grade, caps }) {
  const f = [];
  if (stabilize && hasFilter(caps, 'deshake')) f.push('deshake');
  if (fit === 'crop') {
    f.push(`scale=${w}:${h}:force_original_aspect_ratio=increase`, `crop=${w}:${h}`);
  } else {
    f.push(
      `scale=${w}:${h}:force_original_aspect_ratio=decrease`,
      `pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=black`
    );
  }
  f.push(`fps=${fps}`);
  if (denoise) f.push('hqdn3d=1.5:1.5:6:6');
  if (grade) f.push('eq=contrast=1.03:brightness=0.012:saturation=1.05');
  f.push('unsharp=5:5:0.45:5:5:0:5:5:0');
  return f;
}

async function captionFilters(cues, tmpDir, box, fontPath) {
  const { w, h } = box;
  if (!cues.length) return [];
  const fsSize = Math.round(h * 0.042);
  const maxChars = Math.round(w / (fsSize * 0.56));
  await fsp.mkdir(tmpDir, { recursive: true });

  const filters = [];
  for (let i = 0; i < cues.length; i++) {
    const c = cues[i];
    const file = path.join(tmpDir, `cue_${i}.txt`);
    await fsp.writeFile(file, wrap(c.text, maxChars).join('\n'), 'utf8');
    const t0 = c.start.toFixed(3);
    const t1 = c.end.toFixed(3);
    const fade = Math.min(0.22, (c.end - c.start) / 4).toFixed(3);
    const alpha =
      `'if(lt(t,${t0}),0,if(lt(t,${t0}+${fade}),(t-${t0})/${fade},` +
      `if(lt(t,${t1}-${fade}),1,if(lt(t,${t1}),(${t1}-t)/${fade},0))))'`;
    const fontOpt = fontPath ? `fontfile='${escPath(fontPath)}':` : '';
    filters.push(
      `drawtext=${fontOpt}textfile='${escPath(file)}':` +
        `fontsize=${fsSize}:fontcolor=white:line_spacing=${Math.round(fsSize * 0.25)}:` +
        `box=1:boxcolor=black@0.55:boxborderw=${Math.round(fsSize * 0.35)}:` +
        `x=(w-text_w)/2:y=h-text_h-${Math.round(h * 0.08)}:` +
        `enable='between(t,${t0},${t1})':alpha=${alpha}`
    );
  }
  return filters;
}

async function renderStandardize(job, ctx) {
  const caps = ctx.caps;
  const o = job.options || {};
  const src = ctx.input(job.inputs.source);
  const info = await probe(src);

  let box = dims(o.aspect || '16:9', o.res || '1080');
  if (!box) {
    const scaleTo = o.res === '720' ? 720 : 1080;
    const long = Math.max(info.video.width, info.video.height);
    const k = scaleTo / long;
    box = { w: even(info.video.width * k), h: even(info.video.height * k) };
  }

  const fps = o.fps || 30;
  const { start, dur } = clipWindow(job, info);
  const media = collectMedia(job, ctx);

  const vf = baseChain({
    w: box.w, h: box.h, fps,
    fit: o.fit === 'crop' ? 'crop' : 'pad',
    denoise: o.denoise !== false,
    stabilize: !!o.stabilize,
    grade: o.grade !== false,
    caps,
  });

  let cues = [];
  if (Array.isArray(o.cues) && o.cues.length) {
    // Imported SRT/VTT cues are timed against the output clip.
    cues = o.cues
      .map((c) => ({
        start: clamp(Number(c.start) || 0, 0, dur),
        end: clamp(Number(c.end) || 0, 0, dur),
        text: String(c.text || '').trim(),
      }))
      .filter((c) => c.text && c.end > c.start)
      .slice(0, 2000);
  } else if (o.captions && o.captions.trim()) {
    cues = scriptToCues(o.captions, dur);
  }
  if (cues.length) {
    vf.push(...(await captionFilters(cues, ctx.tmp, box, caps.font)));
  }
  vf.push('format=yuv420p');

  const args = [];
  addSourceInput(args, src, start);

  const audioTarget = clamp(Number(o.loudness || -14), -20, -9);
  const ag = buildAudio({
    args, startIndex: 1,
    originalLabel: info.audio && o.audio !== 'mute' && o.audio !== 'music-only' ? '[0:a]' : null,
    media,
    targetLufs: audioTarget,
    musicGain: o.musicGain,
  });

  const parts = [`[0:v]${vf.join(',')}[vpre]`, ...ag.parts];
  let vout = '[vpre]';
  if (media.logo) {
    const logoIdx = ag.nextIndex;
    args.push('-loop', '1', '-i', media.logo);
    vout = buildWatermark(parts, logoIdx, '[vpre]', box, o);
  }

  args.push('-filter_complex', parts.join(';'), '-map', vout);
  if (ag.out) args.push('-map', ag.out, ...AUDIO_ARGS);
  else args.push('-an');
  if (ag.hasLooped || media.logo) args.push('-shortest');

  const out = path.join(ctx.outDir, `${job.id}.mp4`);
  args.push(...encArgs(caps, { crf: Number(o.crf || 20) }), '-t', String(dur), out);

  let last = 0;
  await run(args, {
    duration: dur,
    onProgress: (p) => {
      const pct = clamp(p, 0, 1);
      if (pct - last > 0.02) { last = pct; ctx.progress(pct, 'Encoding'); }
    },
  });
  return { output: out, duration: dur, width: box.w, height: box.h, fps, cues };
}

/* ------------------------------------------------------------------ */
/* 2. Text -> video                                                    */
/* ------------------------------------------------------------------ */
function splitScenes(script, target) {
  const clean = String(script || '').replace(/\r/g, '').trim();
  let blocks = clean.split(/\n\s*\n/).map((s) => s.trim()).filter(Boolean);
  if (blocks.length <= 1) {
    const parts = clean.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
    blocks = parts.length ? parts : [clean || 'Untitled'];
  }
  if (blocks.length > 240) {
    const per = Math.ceil(blocks.length / 240);
    const merged = [];
    for (let i = 0; i < blocks.length; i += per) merged.push(blocks.slice(i, i + per).join(' '));
    blocks = merged;
  }
  const weights = blocks.map((t) => Math.max(10, t.length));
  const total = weights.reduce((a, b) => a + b, 0);
  const min = 2.4;
  let durs = weights.map((w) => Math.max(min, (w / total) * target));
  const sum = durs.reduce((a, b) => a + b, 0);
  durs = durs.map((d) => (d / sum) * target);
  return blocks.map((text, i) => ({ text, dur: Math.max(min, durs[i]) }));
}

function fitText(text, w, h) {
  const maxW = w * 0.84;
  const maxH = h * 0.54;
  for (let fs = Math.round(h * 0.1); fs >= Math.round(h * 0.028); fs -= 2) {
    const maxChars = Math.max(10, Math.floor(maxW / (fs * 0.54)));
    const lines = wrap(text, maxChars);
    if (lines.length <= 5 && lines.length * fs * 1.3 <= maxH) return { fs, lines };
  }
  const fs = Math.round(h * 0.03);
  return { fs, lines: wrap(text, Math.max(10, Math.floor(maxW / (fs * 0.54)))).slice(0, 7) };
}

async function renderSceneClip(scene, i, total, opts, ctx, out) {
  const { w, h } = opts.box;
  const fps = 30;
  const d = scene.dur;
  const [bg0, bg1] = PALETTES[i % PALETTES.length];
  const accent = i % 2 ? '#8B7CF6' : '#7CF7C8';

  const { fs, lines } = fitText(scene.text, w, h);
  const textFile = await writeText(ctx.tmp, `scene_${i}_text.txt`, lines.join('\n'));
  const blockH = lines.length * fs * 1.3;
  const top = (h - blockH) / 2;
  const accentY = Math.max(h * 0.08, top - fs * 0.9);
  const fontOpt = ctx.caps.font ? `fontfile='${escPath(ctx.caps.font)}':` : '';

  const textFilters = [
    `drawbox=x=(w-${Math.round(fs * 1.8)})/2:y=${Math.round(accentY)}:w=${Math.round(fs * 1.8)}:` +
      `h=${Math.max(4, Math.round(fs * 0.09))}:color=${accent}@0.9:t=fill`,
    `drawtext=${fontOpt}text='${String(i + 1).padStart(2, '0')} / ${String(total).padStart(2, '0')}':` +
      `fontsize=${Math.round(h * 0.022)}:fontcolor=white@0.45:` +
      `x=${Math.round(w * 0.08)}:y=${Math.round(h * 0.07)}`,
    `drawtext=${fontOpt}textfile='${escPath(textFile)}':fontsize=${fs}:fontcolor=white:` +
      `line_spacing=${Math.round(fs * 0.3)}:x=(w-text_w)/2:y=${Math.round(top)}`,
  ];

  const fadeOut = Math.max(0, d - 0.35).toFixed(3);
  const tail = [
    'vignette=PI/5',
    'noise=alls=4:allf=t+u',
    ...textFilters,
    'fade=t=in:st=0:d=0.35',
    `fade=t=out:st=${fadeOut}:d=0.35`,
    'format=yuv420p',
  ];

  if (ctx.caps.hasGradients) {
    const args = [
      '-f', 'lavfi',
      '-i', `gradients=s=${w}x${h}:c0=${bg0}:c1=${bg1}:x0=0:y0=0:x1=${w}:y1=${h}:d=${d.toFixed(3)}:speed=0.008:r=${fps}`,
      '-t', d.toFixed(3), '-vf', tail.join(','),
      ...encArgs(ctx.caps, { crf: 22 }), out,
    ];
    try { return await run(args); } catch { ctx.log('gradient source failed, using solid colour'); }
  }

  return run([
    '-f', 'lavfi',
    '-i', `color=c=${bg0}:s=${w}x${h}:r=${fps}:d=${d.toFixed(3)}`,
    '-vf', tail.join(','),
    ...encArgs(ctx.caps, { crf: 22 }), out,
  ]);
}

async function concatClips(clips, out, ctx, totalDuration) {
  const listFile = path.join(ctx.tmp, `concat_${Date.now()}.txt`);
  await fsp.writeFile(
    listFile,
    clips.map((c) => `file '${escPath(c).replace(/'/g, "'\\''")}'`).join('\n'),
    'utf8'
  );
  await run(['-f', 'concat', '-safe', '0', '-i', listFile, '-c', 'copy', '-movflags', '+faststart', out], {
    duration: totalDuration,
  });
  return out;
}

/**
 * Attach audio, SFX, voiceover and watermark to an already-encoded timeline.
 * Video is stream-copied unless a watermark forces a re-encode.
 */
async function finalize(job, ctx, timeline, { duration, box, targetLufs, hasOriginalAudio = false }) {
  const media = collectMedia(job, ctx);
  const args = ['-i', timeline];
  const ag = buildAudio({
    args, startIndex: 1,
    originalLabel: hasOriginalAudio ? '[0:a]' : null,
    media, targetLufs,
    musicGain: job.options?.musicGain,
  });

  const parts = [];
  if (media.logo) {
    const logoIdx = ag.nextIndex;
    args.push('-loop', '1', '-i', media.logo);
    parts.push('[0:v]null[vpre]');
    buildWatermark(parts, logoIdx, '[vpre]', box, job.options || {});
  }
  if (ag.parts.length) parts.push(...ag.parts);

  const out = path.join(ctx.outDir, `${job.id}.mp4`);
  if (parts.length) args.push('-filter_complex', parts.join(';'));

  if (media.logo) args.push('-map', '[vout]');
  else args.push('-map', '0:v:0');

  if (ag.out) args.push('-map', ag.out, ...AUDIO_ARGS);
  else args.push('-an');
  if (ag.hasLooped || media.logo) args.push('-shortest');

  args.push(...(media.logo ? encArgs(ctx.caps, { crf: 21 }) : ['-c:v', 'copy']));
  if (!ag.out) args.push('-an');
  args.push('-movflags', '+faststart', out);

  let last = 0;
  await run(args, {
    duration,
    onProgress: (p) => {
      if (p - last > 0.03) { last = p; ctx.progress(0.85 + 0.15 * p, 'Mixing audio'); }
    },
  });
  return { output: out, duration, width: box.w, height: box.h, fps: 30 };
}

async function renderText2Video(job, ctx) {
  const o = job.options || {};
  const box = dims(o.aspect || '9:16', o.res || '1080');
  const target = clampDuration(o.duration || 30);
  const scenes = splitScenes(o.script, target);
  const cues = scriptToCues(o.script, target).slice(0, 2000);

  const clips = [];
  let done = 0;
  for (let i = 0; i < scenes.length; i++) {
    const out = path.join(ctx.tmp, `scene_${String(i).padStart(3, '0')}.mp4`);
    await renderSceneClip(scenes[i], i, scenes.length, { box }, ctx, out);
    clips.push(out);
    done += scenes[i].dur;
    ctx.progress(Math.min(0.8, (0.8 * done) / target), `Scene ${i + 1}/${scenes.length}`);
  }

  const silent = path.join(ctx.tmp, 'timeline.mp4');
  await concatClips(clips, silent, ctx, target);

  const fin = await finalize(job, ctx, silent, {
    duration: target,
    box,
    targetLufs: clamp(Number(o.loudness || -14), -20, -9),
  });

  ctx.progress(1, 'Done');
  return { ...fin, scenes: scenes.length, cues };
}

/* ------------------------------------------------------------------ */
/* 3. Images -> video (Ken Burns)                                      */
/* ------------------------------------------------------------------ */
async function renderImage2Video(job, ctx) {
  const o = job.options || {};
  const box = dims(o.aspect || '16:9', o.res || '1080');
  const ids = (job.inputs.images || []).slice(0, 60);
  if (!ids.length) throw new Error('Add at least one image');

  let per = clamp(Number(o.perImage || 4), 1.5, 20);
  let count = ids.length;
  if (o.targetDuration) {
    const target = clampDuration(o.targetDuration);
    count = clamp(Math.ceil(target / per), ids.length, 600);
    // If 600 frames is not enough to reach the target, lengthen each hold
    // instead of silently coming up short of a 120-minute request.
    if (count * per < target) per = target / count;
  }
  const seq = Array.from({ length: count }, (_, i) => ids[i % ids.length]);

  let total = per * seq.length;
  if (total > DURATION_MAX) {
    per = DURATION_MAX / seq.length;
    total = per * seq.length;
  }
  per = clamp(per, 1.5, DURATION_MAX);
  total = clamp(total, DURATION_MIN, DURATION_MAX);

  const fps = 30;
  const clips = [];
  for (let i = 0; i < seq.length; i++) {
    const img = ctx.input(seq[i]);
    const d = Math.round(per * fps);
    const zoomIn = `z='min(zoom+${(0.9 / d).toFixed(6)},1.25)'`;
    const zoomOut = `z='if(lte(zoom,1.0),1.25,max(1.001,zoom-${(0.9 / d).toFixed(6)}))'`;
    const pan = `z=1.18:x='(iw-iw/zoom)*(on/${d})':y='(ih-ih/zoom)/2'`;
    const mode = i % 3;
    const zoomExpr = mode === 0 ? zoomIn : mode === 1 ? zoomOut : pan;

    const out = path.join(ctx.tmp, `img_${String(i).padStart(3, '0')}.mp4`);
    const vf = [
      `scale=${box.w * 2}:${box.h * 2}:force_original_aspect_ratio=increase`,
      `crop=${box.w * 2}:${box.h * 2}`,
      `zoompan=${zoomExpr}:d=${d}:s=${box.w}x${box.h}:fps=${fps}`,
      'fade=t=in:st=0:d=0.3',
      `fade=t=out:st=${(per - 0.3).toFixed(3)}:d=0.3`,
      'format=yuv420p',
    ].join(',');

    await run(['-i', img, '-vf', vf, '-t', per.toFixed(3), ...encArgs(ctx.caps, { crf: 21 }), out], {
      duration: per,
    });
    clips.push(out);
    ctx.progress((0.75 * (i + 1)) / seq.length, `Image ${i + 1}/${seq.length}`);
  }

  const silent = path.join(ctx.tmp, 'timeline.mp4');
  await concatClips(clips, silent, ctx, total);

  const fin = await finalize(job, ctx, silent, {
    duration: total,
    box,
    targetLufs: clamp(Number(o.loudness || -14), -20, -9),
  });
  ctx.progress(1, 'Done');
  return { ...fin, frames: seq.length };
}

/* ------------------------------------------------------------------ */
/* 4. Toon / comic stylisation                                         */
/* ------------------------------------------------------------------ */
async function renderToon(job, ctx) {
  const caps = ctx.caps;
  const o = job.options || {};
  const src = ctx.input(job.inputs.source);
  const info = await probe(src);
  const box = dims(o.aspect && o.aspect !== 'auto' ? o.aspect : nearestAspect(info.video.aspect || 1.777), o.res || '1080');
  const fps = o.fps || 30;
  const { start, dur } = clipWindow(job, info);
  const media = collectMedia(job, ctx);

  const comic = o.look === 'comic';
  const lumaStep = comic ? 44 : 32;
  const chromaStep = comic ? 24 : 20;
  const sat = comic ? 1.85 : 1.55;
  const contrast = comic ? 1.2 : 1.12;

  const vf = [
    `scale=${box.w}:${box.h}:force_original_aspect_ratio=increase`,
    `crop=${box.w}:${box.h}`,
    `fps=${fps}`,
    'hqdn3d=3:3:12:12',
    `lutyuv=y='round(val/${lumaStep})*${lumaStep}':u='round(val/${chromaStep})*${chromaStep}':v='round(val/${chromaStep})*${chromaStep}'`,
    `eq=saturation=${sat}:contrast=${contrast}:brightness=0.03`,
    'unsharp=5:5:0.6:5:5:0',
    'vignette=PI/6',
    'format=yuv420p',
  ];

  const args = [];
  addSourceInput(args, src, start);
  const ag = buildAudio({
    args, startIndex: 1,
    originalLabel: info.audio && o.audio !== 'mute' && o.audio !== 'music-only' ? '[0:a]' : null,
    media,
    targetLufs: clamp(Number(o.loudness || -14), -20, -9),
    musicGain: o.musicGain,
  });

  const parts = [`[0:v]${vf.join(',')}[vpre]`, ...ag.parts];
  let vout = '[vpre]';
  if (media.logo) {
    const logoIdx = ag.nextIndex;
    args.push('-loop', '1', '-i', media.logo);
    vout = buildWatermark(parts, logoIdx, '[vpre]', box, o);
  }

  args.push('-filter_complex', parts.join(';'), '-map', vout);
  if (ag.out) args.push('-map', ag.out, ...AUDIO_ARGS);
  else args.push('-an');
  if (ag.hasLooped || media.logo) args.push('-shortest');

  const out = path.join(ctx.outDir, `${job.id}.mp4`);
  args.push(...encArgs(caps, { crf: 21 }), '-t', String(dur), out);

  let last = 0;
  await run(args, {
    duration: dur,
    onProgress: (p) => {
      if (p - last > 0.02) { last = p; ctx.progress(p, 'Stylising frames'); }
    },
  });
  return { output: out, duration: dur, width: box.w, height: box.h, fps, look: comic ? 'comic' : 'toon' };
}

function nearestAspect(a) {
  const options = [
    ['16:9', 16 / 9],
    ['9:16', 9 / 16],
    ['1:1', 1],
    ['4:5', 0.8],
  ];
  let best = options[0];
  let dist = Infinity;
  for (const o of options) {
    const d = Math.abs(o[1] - a);
    if (d < dist) { dist = d; best = o; }
  }
  return best[0];
}

/* ------------------------------------------------------------------ */
/* 5. Match the style of a reference clip (your footage only)          */
/* ------------------------------------------------------------------ */
async function renderStyleMatch(job, ctx) {
  const caps = ctx.caps;
  const o = job.options || {};
  const src = ctx.input(job.inputs.source);
  const ref = ctx.input(job.inputs.reference);
  const info = await probe(src);
  const { start, dur } = clipWindow(job, info);

  ctx.progress(0.02, 'Analysing reference style');
  const style = await analyzeReference(ref);
  ctx.log(`Reference: ${style.cutCount} cuts, ~${style.avgShot}s shots, ${style.loudness?.integratedLufs ?? '?'} LUFS`);

  const aspect = o.aspect && o.aspect !== 'auto' ? o.aspect : nearestAspect(style.aspect || 1.777);
  const box = dims(aspect, o.res || '1080');
  const fps = clamp(Math.round(style.fps || 30) || 30, 12, 60);

  const refLufs = style.loudness?.integratedLufs ?? -14;
  const targetLufs = clamp(refLufs, -16, -12);
  if (Math.abs(targetLufs - refLufs) > 0.5) {
    ctx.log(`Reference loudness ${refLufs} LUFS clamped to ${targetLufs} LUFS for a publishable mix`);
  }

  let grade = '';
  if (style.colour) {
    const tint = style.colour.mean;
    const strength = clamp(Number(o.gradeStrength ?? 0.35), 0, 1);
    const rs = ((tint.r - 128) / 255) * strength * 0.5;
    const gs = ((tint.g - 128) / 255) * strength * 0.5;
    const bs = ((tint.b - 128) / 255) * strength * 0.5;
    const sat = clamp(1 + (style.colour.saturation - 0.35) * strength, 0.85, 1.5);
    const bri = clamp((style.colour.luma - 0.45) * strength * 0.25, -0.06, 0.06);
    grade = `colorbalance=rs=${rs.toFixed(3)}:gs=${gs.toFixed(3)}:bs=${bs.toFixed(3)},eq=saturation=${sat.toFixed(2)}:brightness=${bri.toFixed(3)}`;
  }

  const bench = [`scale=${box.w}:${box.h}:force_original_aspect_ratio=${o.fit === 'pad' ? 'decrease' : 'increase'}`];
  if (o.fit === 'pad') bench.push(`pad=${box.w}:${box.h}:(ow-iw)/2:(oh-ih)/2:color=black`);
  else bench.push(`crop=${box.w}:${box.h}`);
  bench.push(`fps=${fps}`);
  if (grade) bench.push(grade);
  bench.push('unsharp=5:5:0.4:5:5:0');

  const graded = path.join(ctx.tmp, 'graded.mp4');
  const matchPacing = !!o.matchPacing && style.avgShot > 0.4;

  if (matchPacing) {
    const seg = clamp(style.avgShot, 0.8, 12);
    const n = Math.min(60, Math.max(1, Math.round(dur / seg)));
    const shot = dur / n;
    ctx.log(`Re-cutting into ${n} shots of ${shot.toFixed(2)}s to match reference pacing`);
    const clips = [];
    for (let i = 0; i < n; i++) {
      const at = start + i * shot;
      const out = path.join(ctx.tmp, `seg_${String(i).padStart(3, '0')}.mp4`);
      await run(
        ['-ss', at.toFixed(3), '-t', shot.toFixed(3), '-i', src, '-vf', [...bench, 'format=yuv420p'].join(','), '-an',
          ...encArgs(caps, { crf: 21 }), out],
        { duration: shot }
      );
      clips.push(out);
      ctx.progress(0.05 + 0.65 * ((i + 1) / n), `Re-cut ${i + 1}/${n}`);
    }
    await concatClips(clips, graded, ctx, dur);
  } else {
    await run(
      ['-ss', start.toFixed(3), '-t', dur.toFixed(3), '-i', src, '-vf', [...bench, 'format=yuv420p'].join(','), '-an',
        ...encArgs(caps, { crf: 20 }), graded],
      { duration: dur, onProgress: (p) => ctx.progress(0.05 + 0.6 * p, 'Grading') }
    );
  }

  const fin = await finalize(job, ctx, graded, { duration: dur, box, targetLufs });
  ctx.progress(1, 'Done');
  return {
    ...fin,
    style: {
      avgShot: style.avgShot,
      cuts: style.cutCount,
      loudness: style.loudness?.integratedLufs ?? null,
      palette: style.colour?.palette || [],
      notes: style.notes,
    },
  };
}

/* ------------------------------------------------------------------ */
/* 6. Thumbnail candidates                                             */
/* ------------------------------------------------------------------ */
async function renderThumbnail(job, ctx) {
  const o = job.options || {};
  const src = ctx.input(job.inputs.source);
  const info = await probe(src);
  const count = clamp(Number(o.count || 4), 1, 6);
  const start = clamp(Number(o.trimStart || 0), 0, Math.max(0, (info.duration || 0) - 1));
  const span = clamp(Number(o.duration || info.duration || 10), 1, Math.max(1, (info.duration || 10) - start));

  const headline = String(o.headline || job.title || '').trim();
  const lines = headline ? wrap(headline, 22).slice(0, 3) : [];
  const fontOpt = ctx.caps.font ? `fontfile='${escPath(ctx.caps.font)}':` : '';
  const textFile = lines.length ? await writeText(ctx.tmp, 'thumb.txt', lines.join('\n')) : null;

  const w = 1280, h = 720;
  const thumbs = [];
  for (let i = 0; i < count; i++) {
    const t = start + (span * (i + 0.5)) / count;
    const fs = lines.length > 2 ? 66 : 78;
    const blocks = [];
    // bottom scrim for legibility
    blocks.push(`drawbox=x=0:y=h*0.55:w=iw:h=ih*0.45:color=black@0.55:t=fill`);
    blocks.push(`drawbox=x=${Math.round(w * 0.06)}:y=${Math.round(h * 0.66)}:w=${Math.round(w * 0.09)}:h=8:color=#7CF7C8@0.95:t=fill`);
    if (textFile) {
      blocks.push(
        `drawtext=${fontOpt}textfile='${escPath(textFile)}':fontsize=${fs}:fontcolor=white:` +
          `line_spacing=${Math.round(fs * 0.16)}:x=${Math.round(w * 0.06)}:y=${Math.round(h * 0.7)}`
      );
    }
    blocks.push('format=yuv420p');

    const out = path.join(ctx.outDir, `${job.id}-thumb-${i + 1}.png`);
    await run([
      '-ss', Math.max(0, t).toFixed(3), '-i', src, '-frames:v', '1',
      '-vf', `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},${blocks.join(',')}`,
      out,
    ], {});
    thumbs.push({ n: i + 1, at: Math.round(t * 100) / 100, url: `/api/thumb/${job.id}/${i + 1}` });
    ctx.progress((i + 1) / count, `Frame ${i + 1}/${count}`);
  }
  return { output: thumbs[0] ? path.join(ctx.outDir, `${job.id}-thumb-1.png`) : null, duration: 0, thumbs, kind: 'thumbnail' };
}

/* ------------------------------------------------------------------ */

export async function renderJob(job, ctx) {
  switch (job.type) {
    case 'standardize':
      return renderStandardize(job, ctx);
    case 'text2video':
      return renderText2Video(job, ctx);
    case 'image2video':
      return renderImage2Video(job, ctx);
    case 'toon':
      return renderToon(job, ctx);
    case 'stylematch':
      return renderStyleMatch(job, ctx);
    case 'thumbnail':
      return renderThumbnail(job, ctx);
    case 'sports':
      return renderSports(job, ctx);
    default:
      throw new Error(`Unknown job type: ${job.type}`);
  }
}

/** Build an SRT, VTT or ASS document from stored cues. */
export function cuesToSubs(cues, format = 'srt') {
  const fmt = String(format || 'srt').toLowerCase();
  const ts = (sec, sep) => {
    const ms = Math.round(Math.max(0, sec) * 1000);
    const hh = String(Math.floor(ms / 3600000)).padStart(2, '0');
    const mm = String(Math.floor((ms % 3600000) / 60000)).padStart(2, '0');
    const ss = String(Math.floor((ms % 60000) / 1000)).padStart(2, '0');
    const mmm = String(ms % 1000).padStart(3, '0');
    return `${hh}:${mm}:${ss}${sep}${mmm}`;
  };
  const assTs = (sec) => {
    const cs = Math.round(Math.max(0, sec) * 100);
    const h = Math.floor(cs / 360000);
    const m = String(Math.floor((cs % 360000) / 6000)).padStart(2, '0');
    const s = String(Math.floor((cs % 6000) / 100)).padStart(2, '0');
    const c = String(cs % 100).padStart(2, '0');
    return `${h}:${m}:${s}.${c}`;
  };

  if (fmt === 'ass' || fmt === 'ssa') {
    const events = (cues || [])
      .map((c) => {
        const text = String(c.text || '').replace(/\r?\n/g, '\\N');
        return `Dialogue: 0,${assTs(c.start)},${assTs(c.end)},Default,,0,0,0,,${text}`;
      })
      .join('\n');
    return (
      `[Script Info]\nScriptType: v4.00+\nWrapStyle: 0\nScaledBorderAndShadow: yes\n\n` +
      `[V4+ Styles]\n` +
      `Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n` +
      `Style: Default,Arial,52,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,3,1,2,40,40,70,1\n\n` +
      `[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n` +
      `${events}\n`
    );
  }

  const body = (cues || [])
    .map((c, i) => {
      const sep = fmt === 'vtt' ? '.' : ',';
      return `${i + 1}\n${ts(c.start, sep)} --> ${ts(c.end, sep)}\n${c.text}\n`;
    })
    .join('\n');
  return fmt === 'vtt' ? `WEBVTT\n\n${body}` : body;
}

/** Fast quality check, sampling up to 60s of audio. */
export async function qcVideo(file) {
  const info = await probe(file);
  const qc = {
    duration: Math.round((info.duration || 0) * 100) / 100,
    width: info.video?.width || 0,
    height: info.video?.height || 0,
    fps: info.video?.fps || 0,
    hasAudio: !!info.audio,
    lufs: null,
    truePeak: null,
    sampled: Math.min(60, Math.max(5, info.duration || 0)),
  };
  if (info.audio) {
    try {
      const { stderr } = await run(
        ['-t', String(qc.sampled), '-i', file, '-vn', '-af', 'loudnorm=print_format=json', '-f', 'null', '-'],
        {}
      );
      const m = String(stderr).match(/\{[^{}]*"input_i"[^{}]*\}/s);
      if (m) {
        const j = JSON.parse(m[0]);
        qc.lufs = Number.isFinite(Number(j.input_i)) ? Number(j.input_i) : null;
        qc.truePeak = Number.isFinite(Number(j.input_tp)) ? Number(j.input_tp) : null;
      }
    } catch {}
  }
  return qc;
}

export async function describeCapabilities() {
  const caps = await capabilities();
  return {
    ...caps,
    filters: undefined,
    encoders: undefined,
    filterCount: caps.filters.length,
    features: {
      captions: caps.hasSubtitles || caps.filters.includes('drawtext'),
      gradients: caps.hasGradients,
      deshake: caps.filters.includes('deshake'),
      colorbalance: caps.filters.includes('colorbalance'),
      canRender: caps.available,
    },
    sports: {
      analysis: true,
      tracking: 'motion-blob',
      semanticDetection: false,
      overlays: ['circle', 'box', 'arrow'],
      transitions: ['cut', 'fade', 'flash'],
      codecs: {
        h264: caps.encoders.includes('libx264'),
        h265: caps.encoders.includes('libx265'),
      },
    },
  };
}
