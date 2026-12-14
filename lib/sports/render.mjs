// Sports renderer: turns the editable plan into an MP4.
// Segment-first rendering keeps the graph inspectable and avoids one enormous
// ffmpeg command. Audio is built per segment, concatenated, then mixed with
// music/SFX, ducked and loudness-normalised.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { run, probe, capabilities, hasFilter } from '../ffmpeg.mjs';
import { ensureSportsSfx } from './sfx.mjs';
import { refreshPlan } from './plan.mjs';

const AUDIO_RATE = 48000;

function clamp(n, lo, hi) {
  return Math.max(lo, Math.min(hi, n));
}

function even(n) {
  const v = Math.round(n);
  return Math.max(2, v - (v % 2));
}

function escPath(p) {
  return String(p).replace(/\\/g, '/').replace(/([:'\[\],;])/g, '\\$1');
}

function round(n, p = 3) {
  const k = Math.pow(10, p);
  return Math.round((Number(n) || 0) * k) / k;
}

function previewBox(box) {
  const long = Math.max(box.w, box.h);
  const k = Math.min(1, 640 / long);
  return { w: even(box.w * k), h: even(box.h * k) };
}

function gradeFilter(plan) {
  const g = plan.grade || {};
  const s = clamp(Number(g.strength ?? 0.4), 0, 1);
  const m = g.mean;
  if (!m) {
    return `eq=contrast=${(1 + 0.05 * s).toFixed(3)}:saturation=${(1 + 0.1 * s).toFixed(3)}:brightness=0.008,` +
      `colorbalance=rs=${(-0.02 * s).toFixed(3)}:bs=${(0.025 * s).toFixed(3)}:rh=${(0.03 * s).toFixed(3)}:bh=${(-0.02 * s).toFixed(3)}`;
  }
  const rs = clamp((((m.r ?? 128) - 128) / 255) * s * 0.55, -0.12, 0.12);
  const gs = clamp((((m.g ?? 128) - 128) / 255) * s * 0.55, -0.12, 0.12);
  const bs = clamp((((m.b ?? 128) - 128) / 255) * s * 0.55, -0.12, 0.12);
  const sat = clamp(1 + (((m.saturation ?? 0.35) - 0.35) * s), 0.85, 1.55);
  const bri = clamp((((m.luma ?? 0.45) - 0.45) * s) * 0.22, -0.06, 0.06);
  const contrast = clamp(1.03 + s * 0.05, 1, 1.12);
  return (
    `colorbalance=rs=${rs.toFixed(3)}:gs=${gs.toFixed(3)}:bs=${bs.toFixed(3)},` +
    `eq=contrast=${contrast.toFixed(3)}:saturation=${sat.toFixed(3)}:brightness=${bri.toFixed(3)}`
  );
}

function fadeFilters(seg, dur) {
  const t = seg.transition || 'fade';
  if (t === 'cut' || dur < 0.35) return [];
  const d = Math.min(0.14, dur * 0.2);
  if (t === 'flash') {
    return [`fade=t=in:st=0:d=${d.toFixed(3)}:color=white`, `fade=t=out:st=${(dur - d).toFixed(3)}:d=${d.toFixed(3)}:color=white`];
  }
  return [`fade=t=in:st=0:d=${d.toFixed(3)}`, `fade=t=out:st=${(dur - d).toFixed(3)}:d=${d.toFixed(3)}`];
}

async function writeText(tmp, name, text) {
  const p = path.join(tmp, name);
  await fsp.writeFile(p, String(text || '').replace(/\r/g, ''), 'utf8');
  return p;
}

function drawTextFilter({ file = null, text = null, fontPath, size, color = 'white', x, y, box = false, alpha = null, enable = null, lineSpacing = 0 }) {
  const fontOpt = fontPath ? `fontfile='${escPath(fontPath)}':` : '';
  const source = text != null ? `text='${String(text).replace(/'/g, "\\'")}':` : `textfile='${escPath(file)}':`;
  const boxOpt = box
    ? `box=1:boxcolor=black@0.45:boxborderw=${Math.round(size * 0.28)}:`
    : '';
  const alphaOpt = alpha ? `alpha=${alpha}:` : '';
  const enableOpt = enable ? `enable='${enable}':` : '';
  const spacing = lineSpacing ? `line_spacing=${Math.round(lineSpacing)}:` : '';
  return (
    `drawtext=${fontOpt}${source}fontsize=${Math.round(size)}:fontcolor=${color}:` +
    `${spacing}${boxOpt}${alphaOpt}${enableOpt}x=${x}:y=${y}`
  );
}

function wrapText(text, maxChars) {
  const words = String(text || '').replace(/\s+/g, ' ').trim().split(' ');
  const lines = [];
  let cur = '';
  for (const word of words) {
    if (!cur) cur = word;
    else if ((cur + ' ' + word).length <= maxChars) cur += ' ' + word;
    else { lines.push(cur); cur = word; }
  }
  if (cur) lines.push(cur);
  return lines.length ? lines : [''];
}

function assTime(t) {
  const cs = Math.max(0, Math.round(Number(t) * 100));
  const h = Math.floor(cs / 360000);
  const m = Math.floor((cs % 360000) / 6000);
  const s = Math.floor((cs % 6000) / 100);
  const c = cs % 100;
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(c).padStart(2, '0')}`;
}

function circleDrawing(r) {
  const k = r * 0.5523;
  const n = (x) => (Math.round(x * 100) / 100).toFixed(2);
  return (
    `m ${n(r)} 0 b ${n(r + k)} 0 ${n(2 * r)} ${n(r - k)} ${n(2 * r)} ${n(r)} ` +
    `b ${n(2 * r)} ${n(r + k)} ${n(r + k)} ${n(2 * r)} ${n(r)} ${n(2 * r)} ` +
    `b ${n(r - k)} ${n(2 * r)} 0 ${n(r + k)} 0 ${n(r)} ` +
    `b 0 ${n(r - k)} ${n(r - k)} 0 ${n(r)} 0`
  );
}

function arrowDrawing(s) {
  const n = (x) => (Math.round(x * 100) / 100).toFixed(2);
  return (
    `m 0 ${n(s * 0.3)} l ${n(s * 0.55)} ${n(s * 0.3)} l ${n(s * 0.55)} ${n(s * 0.08)} ` +
    `l ${n(s)} ${n(s * 0.5)} l ${n(s * 0.55)} ${n(s * 0.92)} l ${n(s * 0.55)} ${n(s * 0.7)} ` +
    `l 0 ${n(s * 0.7)}`
  );
}

/**
 * Tracking overlays are burned as ASS vector drawings. This avoids relying on
 * a font containing ●/▶ and gives smooth \move interpolation between keys.
 */
async function overlayAss(seg, { w, h, tmp, index }) {
  if (!seg.overlay || seg.overlay === 'none' || !Array.isArray(seg.track) || !seg.track.length) return null;
  const points = [];
  const step = Math.max(1, Math.ceil(seg.track.length / 20));
  for (let i = 0; i < seg.track.length; i += step) points.push(seg.track[i]);
  const last = seg.track[seg.track.length - 1];
  if (last && last.t < seg.duration - 0.15) points.push({ ...last, t: seg.duration - 0.001, end: seg.duration });

  const events = [];
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    const next = points[i + 1];
    const a = Math.max(0, Number(p.t) || 0);
    const b = Math.min(seg.duration, next ? Number(next.t) : Number(p.end ?? seg.duration));
    if (b <= a) continue;
    const r = clamp(Number(p.r) || 0.08, 0.03, 0.12);
    const px = clamp(Number(p.x) || 0.5, 0, 1) * w;
    const py = clamp(Number(p.y) || 0.5, 0, 1) * h;
    const size = Math.max(20, r * 2 * h);
    const nx = next ? clamp(Number(next.x) || 0.5, 0, 1) * w : px;
    const ny = next ? clamp(Number(next.y) || 0.5, 0, 1) * h : py;

    let pos;
    if (seg.overlay === 'arrow') {
      pos = `\\move(${Math.round(px - size / 2)},${Math.round(py - size / 2)},${Math.round(nx - size / 2)},${Math.round(ny - size / 2)})`;
    } else {
      const ox = Math.round(px - size / 2);
      const oy = Math.round(py - size / 2);
      const ox2 = Math.round(nx - size / 2);
      const oy2 = Math.round(ny - size / 2);
      pos = ox === ox2 && oy === oy2 ? `\\pos(${ox},${oy})` : `\\move(${ox},${oy},${ox2},${oy2})`;
    }

    const draw = seg.overlay === 'arrow' ? arrowDrawing(size) : circleDrawing(size / 2);
    // Fill is transparent; the ring/arrow is drawn with the outline colour so
    // the player stays visible inside the highlight.
    const bord = Math.max(3, Math.round(h * 0.0045));
    const tags = seg.overlay === 'arrow'
      ? `\\an7${pos}\\p1\\1a&H40&\\c&H0000FF&\\bord${bord}\\3c&H0000FF&\\3a&H10&`
      : `\\an7${pos}\\p1\\1a&HFF&\\c&H0000FF&\\bord${bord}\\3c&H0000FF&\\3a&H08&`;
    events.push(`Dialogue: 0,${assTime(a)},${assTime(b)},Default,,0,0,0,,{${tags}}${draw}`);
  }
  if (!events.length) return null;

  const ass = [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${w}`,
    `PlayResY: ${h}`,
    'WrapStyle: 2',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    'Style: Default,Arial,20,&H000000FF,&H000000FF,&H00FFFFFF,&H00000000,0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1',
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    ...events,
  ].join('\n');
  const file = path.join(tmp, `overlay_${index}_${seg.id}.ass`);
  await fsp.writeFile(file, ass, 'utf8');
  return file;
}


async function segmentLabelFilter(seg, { w, h, fontPath, tmp, index }) {
  if (!seg.text) return [];
  const isTitle = seg.kind === 'title' || seg.kind === 'outro';
  let size = Math.round(h * (isTitle ? 0.085 : 0.045));
  let lines;
  if (isTitle) {
    for (; size >= Math.round(h * 0.035); size -= 2) {
      const maxChars = Math.max(6, Math.floor((w * 0.86) / (size * 0.55)));
      lines = wrapText(seg.text, maxChars);
      const longest = Math.max(...lines.map((l) => l.length));
      if (lines.length <= 2 && longest * size * 0.55 <= w * 0.86) break;
    }
    if (!lines) lines = wrapText(seg.text, Math.max(6, Math.floor((w * 0.86) / (size * 0.55))));
  } else {
    const maxChars = Math.max(8, Math.floor((w * 0.9) / (size * 0.55)));
    lines = wrapText(seg.text, maxChars).slice(0, 2);
  }
  const file = await writeText(tmp, `label_${index}_${seg.id}.txt`, lines.join('\n'));
  const y = isTitle ? '(h-text_h)*0.38' : Math.round(h * 0.74);
  const alpha = `'if(lt(t,0.2),t/0.2,if(gt(t,${(seg.duration - 0.3).toFixed(3)}),max(0,(${seg.duration.toFixed(3)}-t)/0.3),1))'`;
  return [
    drawTextFilter({
      file, fontPath, size,
      color: isTitle ? 'white' : 'white@0.95',
      x: '(w-text_w)/2', y,
      box: !isTitle,
      alpha,
      enable: `between(t,0,${seg.duration.toFixed(3)})`,
      lineSpacing: Math.round(size * 0.18),
    }),
  ];
}

async function subtitleFilter(seg, { w, h, fontPath, tmp, index }) {
  if (!seg.subtext) return null;
  const size = Math.round(h * 0.032);
  const maxChars = Math.max(12, Math.floor((w * 0.86) / (size * 0.52)));
  const lines = wrapText(seg.subtext, maxChars).slice(0, 2);
  const file = await writeText(tmp, `sub_${index}_${seg.id}.txt`, lines.join('\n'));
  return drawTextFilter({
    file, fontPath, size, color: 'white@0.72',
    x: '(w-text_w)/2', y: '(h-text_h)*0.68',
    alpha: `'if(lt(t,0.35),t/0.35,1)'`,
    enable: `between(t,0,${seg.duration.toFixed(3)})`,
    lineSpacing: Math.round(size * 0.2),
  });
}

function accentBar(w, h, y) {
  return `drawbox=x=${Math.round(w * 0.5 - w * 0.035)}:y=${Math.round(y)}:w=${Math.round(w * 0.07)}:h=${Math.max(4, Math.round(h * 0.006))}:color=#7CF7C8@0.95:t=fill`;
}

async function renderTitleSegment(seg, opts) {
  const { w, h, fps, tmp, ctx } = opts;
  const dur = seg.duration;
  const frames = Math.max(1, Math.round(dur * fps));
  const label = await segmentLabelFilter(seg, { w, h, fontPath: ctx.caps.font, tmp, index: opts.index });
  const sub = await subtitleFilter(seg, { w, h, fontPath: ctx.caps.font, tmp, index: opts.index });
  const filters = [
    'noise=alls=4:allf=t+u',
    'vignette=PI/5',
    accentBar(w, h, h * 0.255),
    ...label,
    ...(sub ? [sub] : []),
    ...fadeFilters(seg, dur),
    'format=yuv420p',
  ];
  const out = opts.out;
  const src = ctx.caps.hasGradients
    ? `gradients=s=${w}x${h}:c0=#07121A:c1=#0E3B2E:x0=0:y0=0:x1=${w}:y1=${h}:d=${dur.toFixed(3)}:speed=0.006:r=${fps}`
    : `color=c=#07121A:s=${w}x${h}:r=${fps}:d=${dur.toFixed(3)}`;
  await run(['-f', 'lavfi', '-i', src, '-vf', filters.join(','), ...encVideo(opts), '-frames:v', String(frames), out]);
  return out;
}

async function renderFreezeSegment(seg, opts) {
  const { w, h, fps, tmp, ctx, source } = opts;
  const dur = seg.duration;
  const frames = Math.max(1, Math.round(dur * fps));
  const frame = path.join(tmp, `freeze_${opts.index}.png`);
  const at = clamp(Number(seg.srcStart) || 0, 0, Math.max(0, (opts.info.duration || 0) - 0.05));
  await run([
    '-ss', at.toFixed(3), '-i', source, '-frames:v', '1',
    '-vf', `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h}`,
    frame,
  ]);
  const label = await segmentLabelFilter(seg, { w, h, fontPath: ctx.caps.font, tmp, index: opts.index });
  const overlayFile = await overlayAss(seg, { w, h, tmp, index: opts.index });
  const zoom = clamp(Number(seg.zoom) || 0, 0, 0.3);
  const filters = [
    `zoompan=z='min(1+${zoom}*on/${Math.max(1, dur * fps)},${(1 + zoom).toFixed(3)})':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=${w}x${h}:fps=${fps}`,
    gradeFilter(opts.plan),
    'unsharp=5:5:0.5:5:5:0',
    ...(overlayFile && canAss(opts) ? [`ass=filename='${escPath(overlayFile)}'`] : []),
    ...label,
    ...fadeFilters(seg, dur),
    'format=yuv420p',
  ];
  await run([
    '-loop', '1', '-framerate', String(fps), '-i', frame,
    '-vf', filters.join(','), ...encVideo(opts), '-frames:v', String(frames), opts.out,
  ], { duration: dur });
  return opts.out;
}

async function renderSourceSegment(seg, opts) {
  const { w, h, fps, tmp, ctx, source, info } = opts;
  const speed = clamp(Number(seg.speed) || 1, 0.5, 4);
  const srcStart = clamp(Number(seg.srcStart) || 0, 0, Math.max(0, (info.duration || 0) - 0.05));
  const srcDur = clamp(Number(seg.srcDur) || 1, 0.1, Math.max(0.1, (info.duration || 1) - srcStart));
  const dur = round(srcDur / speed, 3);
  const frames = Math.max(1, Math.round(dur * fps));
  const label = await segmentLabelFilter(seg, { w, h, fontPath: ctx.caps.font, tmp, index: opts.index });
  const overlayFile = await overlayAss(seg, { w, h, tmp, index: opts.index });
  const zoom = clamp(Number(seg.zoom) || 0, 0, 0.3);

  const filters = [`setpts=PTS-STARTPTS`];
  if (speed !== 1) filters.push(`setpts=${(1 / speed).toFixed(4)}*PTS`);
  filters.push(
    `scale=${w}:${h}:force_original_aspect_ratio=increase`,
    `crop=${w}:${h}`,
    `fps=${fps}`,
    gradeFilter(opts.plan),
    'unsharp=5:5:0.5:5:5:0'
  );
  if (zoom > 0.001) {
    filters.push(
      `zoompan=z='min(1+${zoom}*on/${Math.max(1, dur * fps)},${(1 + zoom).toFixed(3)})':` +
        `x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=${w}x${h}:fps=${fps}`
    );
  }
  filters.push(...(overlayFile && canAss(opts) ? [`ass=filename='${escPath(overlayFile)}'`] : []), ...label, ...fadeFilters(seg, dur), 'format=yuv420p');

  const args = ['-ss', srcStart.toFixed(3), '-t', srcDur.toFixed(3), '-i', source, '-vf', filters.join(','), ...encVideo(opts), '-frames:v', String(frames), opts.out];
  await run(args, { duration: dur, onProgress: opts.onProgress });
  return opts.out;
}

function canAss(opts) {
  return !opts.ctx?.caps?.filters || opts.ctx.caps.filters.includes('ass') || opts.ctx.caps.filters.includes('subtitles');
}

function encVideo(opts) {
  const { preview, plan } = opts;
  const preset = preview ? 'ultrafast' : (plan.options?.preset || 'veryfast');
  const crf = preview ? 31 : 20;
  const args = [
    '-an',
    '-c:v', 'libx264',
    '-preset', preset,
    '-crf', String(crf),
    '-pix_fmt', 'yuv420p',
    '-r', String(opts.fps),
    '-video_track_timescale', '90000',
  ];
  // 4K frames are ~33 MB each; cap x264's frame threads so low-RAM phones
  // (where the renderer usually runs) do not get killed by the OS.
  if (opts.w * opts.h > 3_500_000) args.push('-threads', '4');
  return args;
}

async function concatSegments(files, out, tmp) {
  if (!files.length) throw new Error('No segments to render');
  if (files.length === 1) {
    await fsp.copyFile(files[0], out);
    return;
  }
  const list = path.join(tmp, `concat_${Date.now()}.txt`);
  await fsp.writeFile(list, files.map((f) => `file '${escPath(f)}'`).join('\n'), 'utf8');
  await run(['-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', '-movflags', '+faststart', out]);
}

async function silenceWav(out, dur) {
  await run(['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', dur.toFixed(3), '-c:a', 'pcm_s16le', out]);
}

async function sourceWav(seg, { source, info, tmp, index, hasAudio }) {
  const out = path.join(tmp, `a_${String(index).padStart(3, '0')}.wav`);
  const dur = Number(seg.duration) || 1;
  if (!hasAudio || seg.srcStart == null || Number(seg.volume ?? 1) === 0) {
    await silenceWav(out, dur);
    return out;
  }
  const speed = clamp(Number(seg.speed) || 1, 0.5, 4);
  const start = clamp(Number(seg.srcStart) || 0, 0, Math.max(0, (info.duration || 0) - 0.05));
  const srcDur = clamp(Number(seg.srcDur) || 1, 0.1, Math.max(0.1, (info.duration || 1) - start));
  const filt = [
    `atempo=${speed.toFixed(3)}`,
    `volume=${clamp(Number(seg.volume ?? 1), 0, 2).toFixed(2)}`,
    `afade=t=in:st=0:d=0.06`,
    `afade=t=out:st=${Math.max(0, dur - 0.08).toFixed(3)}:d=0.08`,
    `aresample=${AUDIO_RATE}`,
    `apad=whole_dur=${dur.toFixed(3)}`,
    `atrim=0:${dur.toFixed(3)}`,
    `asetpts=PTS-STARTPTS`,
  ];
  await run(['-ss', start.toFixed(3), '-t', srcDur.toFixed(3), '-i', source, '-vn', '-af', filt.join(','), '-ac', '2', '-c:a', 'pcm_s16le', out], { duration: dur });
  return out;
}

async function concatAudio(files, out, tmp) {
  const list = path.join(tmp, `aconcat_${Date.now()}.txt`);
  await fsp.writeFile(list, files.map((f) => `file '${escPath(f)}'`).join('\n'), 'utf8');
  await run(['-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', out]);
}

async function mixAudio(plan, { job, ctx, tmp, total, out }) {  const a = plan.audio || {};
  const args = ['-i', path.join(tmp, 'original.wav')];
  let idx = 1;
  const musicPath = job.inputs.music ? ctx.input(job.inputs.music) : null;
  if (musicPath) args.push('-stream_loop', '-1', '-i', musicPath);
  const musicIdx = musicPath ? idx++ : null;

  const sfx = [];
  for (const cue of (a.sfx || []).slice(0, 12)) {
    let p = null;
    try { p = cue?.id ? ctx.input(cue.id) : null; } catch { p = null; }
    if (!p) continue;
    args.push('-i', p);
    sfx.push({ idx: idx++, at: Math.max(0, Number(cue.at) || 0), gain: clamp(Number(cue.gain ?? 0.8), 0, 1.5) });
  }

  const parts = [];
  const mix = [];
  const origGain = clamp(Number(a.originalGain ?? 1), 0, 2).toFixed(2);
  const duckKey = musicIdx != null && a.duck !== false;
  if (duckKey) {
    parts.push(`[0:a]volume=${origGain},atrim=0:${total.toFixed(3)},asetpts=PTS-STARTPTS,asplit=2[orig][key]`);
  } else {
    parts.push(`[0:a]volume=${origGain},atrim=0:${total.toFixed(3)},asetpts=PTS-STARTPTS[orig]`);
  }
  mix.push('[orig]');

  if (musicIdx != null) {
    const mg = clamp(Number(a.musicGain ?? 0.22), 0, 1.5).toFixed(2);
    parts.push(`[${musicIdx}:a]volume=${mg},atrim=0:${total.toFixed(3)},asetpts=PTS-STARTPTS[mus]`);
    if (duckKey) {
      parts.push(`[mus][key]sidechaincompress=threshold=0.045:ratio=6:attack=18:release=380[musD]`);
      mix.push('[musD]');
    } else {
      mix.push('[mus]');
    }
  }

  sfx.forEach((s, i) => {
    const ms = Math.round(s.at * 1000);
    const g = clamp(s.gain * Number(a.sfxGain ?? 0.8), 0, 2).toFixed(2);
    parts.push(`[${s.idx}:a]volume=${g},adelay=${ms}|${ms},atrim=0:${total.toFixed(3)},asetpts=PTS-STARTPTS[sfx${i}]`);
    mix.push(`[sfx${i}]`);
  });

  const lufs = clamp(Number(a.targetLufs ?? -14), -20, -9);
  // A gentle compressor tames impulsive SFX/crowd peaks so the loudness pass
  // can reach the target inside the -1.5 dBTP ceiling.
  const comp = 'acompressor=threshold=0.12:ratio=2.5:attack=8:release=200:makeup=1.2';
  if (mix.length === 1) {
    parts.push(`${mix[0]}${comp},anull[mixout]`);
  } else {
    parts.push(`${mix.join('')}amix=inputs=${mix.length}:duration=first:normalize=0,${comp}[mixout]`);
  }

  // Two-pass loudness: measure the un-normalised mix, then apply a linear gain
  // that actually reaches the target. A single loudnorm pass undershoots when
  // short SFX peaks dominate the true-peak budget.
  const premix = path.join(tmp, 'premix.wav');
  await run(
    ['-y', ...args, '-filter_complex', parts.join(';'), '-map', '[mixout]', '-c:a', 'pcm_s16le', '-ar', '48000', premix],
    { duration: total }
  );

  const fadeIn = Math.max(0, Number(a.fadeIn ?? 0.25));
  const fadeOut = Math.max(0.05, Number(a.fadeOut ?? 0.4));
  const measured = await measureLoudness(premix, lufs);
  const norm = measured
    ? `loudnorm=I=${lufs}:TP=-1.5:LRA=11:measured_I=${measured.i}:measured_TP=${measured.tp}` +
      `:measured_LRA=${measured.lra}:measured_thresh=${measured.thresh}:offset=${measured.offset}:linear=true`
    : `loudnorm=I=${lufs}:TP=-1.5:LRA=11`;
  const chain =
    `${norm},afade=t=in:d=${fadeIn.toFixed(3)},` +
    `afade=t=out:st=${Math.max(0, total - fadeOut).toFixed(3)}:d=${fadeOut.toFixed(3)}`;

  await run(['-y', '-i', premix, '-af', chain, '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', out], { duration: total });
  return out;
}

async function measureLoudness(file, target) {
  try {
    const { stderr } = await run([
      '-i', file,
      '-af', `loudnorm=I=${target}:TP=-1.5:LRA=11:print_format=json`,
      '-f', 'null', '-',
    ]);
    const m = String(stderr).match(/\{[^{}]*"input_i"[^{}]*\}/s);
    if (!m) return null;
    const j = JSON.parse(m[0]);
    const values = {
      i: Number(j.input_i),
      tp: Number(j.input_tp),
      lra: Number(j.input_lra),
      thresh: Number(j.input_thresh),
      offset: Number(j.target_offset ?? 0),
    };
    return Object.values(values).every((n) => Number.isFinite(n)) ? values : null;
  } catch {
    return null;
  }
}

async function watermark(master, logo, plan, { ctx, tmp, total, preview, box }) {
  const scale = clamp(Number(plan.options?.logoScale ?? 0.14), 0.04, 0.5);
  const margin = Math.round(box.w * 0.03);
  const pos = plan.options?.logoPosition || 'br';
  const xy = {
    tl: `${margin}:${margin}`,
    tr: `W-w-${margin}:${margin}`,
    bl: `${margin}:H-h-${margin}`,
    br: `W-w-${margin}:H-h-${margin}`,
    center: `(W-w)/2:(H-h)/2`,
  }[pos] || `W-w-${margin}:H-h-${margin}`;
  const out = path.join(tmp, 'watermarked.mp4');
  await run([
    '-i', master, '-loop', '1', '-i', logo,
    '-filter_complex',
    `[1:v]scale=${Math.round(box.w * scale)}:-1,format=rgba,colorchannelmixer=aa=0.86[lg];[0:v][lg]overlay=${xy}:shortest=1[vout]`,
    '-map', '[vout]', '-an', '-t', total.toFixed(3),
    '-c:v', 'libx264', '-preset', preview ? 'ultrafast' : 'veryfast', '-crf', preview ? 31 : 20,
    '-pix_fmt', 'yuv420p', '-r', String(preview ? 24 : plan.fps),
    ...(box.w * box.h > 3_500_000 ? ['-threads', '4'] : []), out,
  ], { duration: total });
  return out;
}

async function finalMux(video, audio, plan, { out, preview, ctx }) {
  const codec = plan.options?.codec || 'h264';
  const bitrate = String(plan.options?.bitrate || '').trim();
  const useHevc = codec === 'h265' && ctx.caps.encoders.includes('libx265');
  if (!useHevc && !bitrate) {
    await run(['-i', video, '-i', audio, '-map', '0:v:0', '-map', '1:a:0', '-c', 'copy', '-shortest', '-movflags', '+faststart', out]);
    return { codec: 'h264', reencoded: false };
  }
  const args = ['-i', video, '-i', audio, '-map', '0:v:0', '-map', '1:a:0'];
  const big = (Number(plan.box?.w) || 1080) * (Number(plan.box?.h) || 1920) > 3_500_000;
  if (useHevc) {
    args.push('-c:v', 'libx265', '-preset', preview ? 'ultrafast' : 'fast', '-crf', preview ? 32 : 22, '-tag:v', 'hvc1');
  } else {
    args.push('-c:v', 'libx264', '-preset', preview ? 'ultrafast' : 'veryfast', '-crf', preview ? 31 : 20);
  }
  if (big) args.push('-threads', '4');
  if (bitrate) args.push('-b:v', bitrate);
  args.push('-c:a', 'copy', '-shortest', '-movflags', '+faststart', out);
  await run(args);
  return { codec: useHevc ? 'h265' : 'h264', reencoded: true };
}

/**
 * Render a sports plan. Requires job.inputs.source; optional music/logo.
 */
export async function renderSports(job, ctx) {
  const o = job.options || {};
  const plan = o.plan;
  if (!plan || !Array.isArray(plan.segments) || !plan.segments.length) {
    throw new Error('A sports edit plan is required');
  }
  if (plan.segments.length > 220) throw new Error('Too many timeline segments (max 220)');

  const source = ctx.input(job.inputs.source);
  const info = await probe(source);
  const preview = !!o.preview;
  const rawBox = {
    w: clamp(Number(plan.box?.w) || 1080, 64, 3840),
    h: clamp(Number(plan.box?.h) || 1920, 64, 4096),
  };
  const box = preview ? previewBox(rawBox) : { w: even(rawBox.w), h: even(rawBox.h) };
  const fps = preview ? 24 : clamp(Number(plan.fps) || 30, 12, 60);
  const tmp = ctx.tmp;

  await ensureSportsSfx();

  // Snap every cut to the frame grid before measuring. Each segment is encoded
  // with -frames:v, so the concatenated reel keeps exactly the planned length
  // instead of drifting up to a frame per cut over a 200-segment timeline.
  for (const seg of plan.segments) {
    seg.duration = clamp(Number(seg.duration) || 0.5, 0.1, 600);
    const frames = Math.max(1, Math.round(seg.duration * fps));
    seg.duration = Math.round((frames / fps) * 10000) / 10000;
    if ((seg.kind === 'clip' || seg.kind === 'replay') && Number(seg.srcDur) > 0) {
      const speed = clamp(Number(seg.speed) || 1, 0.5, 4);
      seg.srcDur = Math.round(seg.duration * speed * 10000) / 10000;
    }
  }
  // Frame snapping can shave a few milliseconds off a reel that was exactly at
  // the 5 s floor. Give the shortfall back to the outro (or title), never to a
  // source clip that might not have the tail to spare.
  let snapped = plan.segments.reduce((n, s) => n + (Number(s.duration) || 0), 0);
  if (snapped < 5) {
    const card = [...plan.segments].reverse().find((s) => s.kind === 'outro') ||
      [...plan.segments].reverse().find((s) => s.kind === 'title');
    if (card) {
      const frames = Math.round(card.duration * fps) + Math.ceil((5 - snapped) * fps);
      card.duration = Math.round((frames / fps) * 10000) / 10000;
    }
  }
  refreshPlan(plan);

  const total = plan.segments.reduce((n, s) => n + (Number(s.duration) || 0), 0);
  if (!(total >= 5)) throw new Error('Sports plan is shorter than 5 seconds');

  const files = [];
  const audioFiles = [];
  let lastProgress = 0;
  const report = (p, msg) => {
    const v = clamp(p, 0, 1);
    if (v - lastProgress > 0.01) { lastProgress = v; ctx.progress(v, msg); }
  };

  for (let i = 0; i < plan.segments.length; i++) {
    const seg = plan.segments[i];
    const out = path.join(tmp, `s_${String(i).padStart(3, '0')}.mp4`);
    const opts = {
      index: i, out, w: box.w, h: box.h, fps, tmp, ctx, source, info, plan, preview,
      onProgress: (p) => report(0.03 + 0.6 * ((i + p) / plan.segments.length), `Rendering ${i + 1}/${plan.segments.length}`),
    };

    if (seg.kind === 'title' || seg.kind === 'outro') {
      await renderTitleSegment(seg, opts);
    } else if (seg.kind === 'freeze') {
      await renderFreezeSegment(seg, opts);
    } else {
      await renderSourceSegment(seg, opts);
    }
    files.push(out);

    if (seg.kind === 'clip' || seg.kind === 'replay') {
      audioFiles.push(await sourceWav(seg, { source, info, tmp, index: i, hasAudio: !!info.audio }));
    } else {
      const silence = path.join(tmp, `a_${String(i).padStart(3, '0')}.wav`);
      await silenceWav(silence, seg.duration);
      audioFiles.push(silence);
    }
    report(0.03 + 0.65 * ((i + 1) / plan.segments.length), `Segment ${i + 1}/${plan.segments.length}`);
  }

  report(0.7, 'Joining video');
  const master0 = path.join(tmp, 'master_video.mp4');
  await concatSegments(files, master0, tmp);

  let master = master0;
  if (job.inputs.logo) {
    report(0.74, 'Adding branding');
    master = await watermark(master0, ctx.input(job.inputs.logo), plan, { ctx, tmp, total, preview, box });
  }

  report(0.78, 'Mixing audio');
  const orig = path.join(tmp, 'original.wav');
  await concatAudio(audioFiles, orig, tmp);
  const mixed = path.join(tmp, 'mixed.m4a');
  await mixAudio(plan, { job, ctx, tmp, total, out: mixed });

  report(0.92, 'Writing MP4');
  const out = path.join(ctx.outDir, `${job.id}.mp4`);
  const codecInfo = await finalMux(master, mixed, plan, { out, preview, ctx });

  // Keep the exact plan next to the render for auditability.
  try {
    await fsp.writeFile(path.join(ctx.outDir, `${job.id}.plan.json`), JSON.stringify(plan, null, 2));
  } catch {}

  report(1, 'Done');
  return {
    output: out,
    duration: round(total, 2),
    width: box.w,
    height: box.h,
    fps,
    kind: 'sports',
    preview,
    codec: codecInfo.codec,
    reencoded: codecInfo.reencoded,
    segments: plan.segments.length,
    planId: plan.id,
    plan: {
      id: plan.id,
      duration: plan.duration,
      aspect: plan.aspect,
      res: preview ? 'preview' : plan.res,
      beat: plan.beat,
      segments: plan.segments.map((s) => ({ id: s.id, kind: s.kind, label: s.label, duration: s.duration })),
    },
  };
}
