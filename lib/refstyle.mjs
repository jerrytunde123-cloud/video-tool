// Analyses a reference video so its *style* can be applied to footage you own.
// It extracts timing, colour statistics and audio loudness only. It never
// extracts frames, audio, or footage from the reference for reuse.
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { FFMPEG, probe } from './ffmpeg.mjs';

const execFileP = promisify(execFile);

function parseNum(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function hex(r, g, b) {
  const c = (x) => Math.max(0, Math.min(255, Math.round(x))).toString(16).padStart(2, '0');
  return `#${c(r)}${c(g)}${c(b)}`;
}

/** Detect hard cuts and return their timestamps (seconds). */
async function detectCuts(file, duration) {
  try {
    const { stderr } = await execFileP(
      FFMPEG,
      [
        '-hide_banner', '-nostdin', '-i', file,
        '-vf', "select='gt(scene,0.35)',metadata=print",
        '-an', '-f', 'null', '-',
      ],
      { maxBuffer: 16 << 20 }
    );
    const times = [];
    for (const m of String(stderr).matchAll(/pts_time:([0-9.]+)/g)) times.push(parseFloat(m[1]));
    return times.filter((t) => t > 0 && t < duration).sort((a, b) => a - b);
  } catch {
    return [];
  }
}

/** Average colour of N evenly spaced frames, plus mean luma and saturation. */
async function colourProfile(file, duration) {
  const samples = 9;
  const fps = Math.max(0.05, samples / Math.max(duration, 1));
  try {
    const { stdout } = await execFileP(
      FFMPEG,
      [
        '-hide_banner', '-nostdin', '-i', file,
        '-vf', `fps=${fps},scale=8:8:flags=area,format=rgb24`,
        '-frames:v', String(samples), '-f', 'rawvideo', '-',
      ],
      { maxBuffer: 8 << 20, encoding: 'buffer' }
    );
    const buf = Buffer.from(stdout);
    const px = 8 * 8;
    const frameBytes = px * 3;
    const frames = Math.floor(buf.length / frameBytes);
    if (!frames) return null;

    let r = 0, g = 0, b = 0, luma = 0, sat = 0;
    const palette = [];
    for (let f = 0; f < frames; f++) {
      let fr = 0, fg = 0, fb = 0;
      for (let i = 0; i < px; i++) {
        const o = f * frameBytes + i * 3;
        fr += buf[o]; fg += buf[o + 1]; fb += buf[o + 2];
      }
      fr /= px; fg /= px; fb /= px;
      r += fr; g += fg; b += fb;
      luma += 0.2126 * fr + 0.7152 * fg + 0.0722 * fb;
      const mx = Math.max(fr, fg, fb), mn = Math.min(fr, fg, fb);
      sat += mx > 0 ? (mx - mn) / mx : 0;
      palette.push(hex(fr, fg, fb));
    }
    return {
      mean: { r: r / frames, g: g / frames, b: b / frames },
      meanHex: hex(r / frames, g / frames, b / frames),
      luma: luma / frames / 255,
      saturation: sat / frames,
      palette,
    };
  } catch {
    return null;
  }
}

/** Measure integrated loudness (LUFS) of the reference. */
async function measureLoudness(file) {
  try {
    const { stderr } = await execFileP(
      FFMPEG,
      ['-hide_banner', '-nostdin', '-i', file, '-vn', '-af', 'loudnorm=print_format=json', '-f', 'null', '-'],
      { maxBuffer: 16 << 20 }
    );
    const m = String(stderr).match(/\{[^{}]*"input_i"[^{}]*\}/s);
    if (!m) return null;
    const json = JSON.parse(m[0]);
    return {
      integratedLufs: parseNum(json.input_i, -14),
      truePeak: parseNum(json.input_tp, -1.5),
      lra: parseNum(json.input_lra, 11),
    };
  } catch {
    return null;
  }
}

/**
 * Build a style profile from a reference clip.
 * The result is a recipe (numbers), never copied media.
 */
export async function analyzeReference(file) {
  const info = await probe(file);
  const duration = info.duration || 0;

  const [cuts, colour, loudness] = await Promise.all([
    detectCuts(file, duration),
    colourProfile(file, duration),
    measureLoudness(file),
  ]);

  const shotLengths = [];
  let prev = 0;
  for (const t of cuts) { shotLengths.push(t - prev); prev = t; }
  if (duration > prev) shotLengths.push(duration - prev);
  const usable = shotLengths.filter((s) => s > 0.25);
  const avgShot = usable.length ? usable.reduce((a, b) => a + b, 0) / usable.length : duration || 4;

  return {
    duration,
    width: info.video?.width || 0,
    height: info.video?.height || 0,
    fps: info.video?.fps || 0,
    aspect: info.video?.aspect || null,
    bitrate: info.bitrate,
    cuts,
    cutCount: cuts.length,
    avgShot: Math.round(avgShot * 100) / 100,
    shotsPerMinute: Math.round((60 / Math.max(avgShot, 0.5)) * 10) / 10,
    loudness,
    colour,
    notes: [
      cuts.length ? `${cuts.length} cuts detected (≈${avgShot.toFixed(2)}s per shot)` : 'No hard cuts detected (single continuous take or soft transitions)',
      colour ? `Average frame colour ${colour.meanHex}, saturation ${(colour.saturation * 100).toFixed(0)}%` : 'Colour profile unavailable',
      loudness ? `Audio loudness ${loudness.integratedLufs} LUFS, true peak ${loudness.truePeak} dBTP` : 'No audio track measured',
    ],
  };
}
