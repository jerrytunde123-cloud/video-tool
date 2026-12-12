// Thin wrappers around ffmpeg / ffprobe with capability detection.
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';

const execFileP = promisify(execFile);

export const FFMPEG = process.env.FFMPEG_BIN || 'ffmpeg';
export const FFPROBE = process.env.FFPROBE_BIN || 'ffprobe';

const FONT_CANDIDATES = [
  process.env.CAPTION_FONT,
  '/system/fonts/Roboto-Bold.ttf',
  '/system/fonts/NotoSans-Bold.ttf',
  '/system/fonts/DroidSans-Bold.ttf',
  '/system/fonts/Roboto-Regular.ttf',
  '/system/fonts/DroidSans.ttf',
  '/data/data/com.termux/files/usr/share/fonts/TTF/DejaVuSans-Bold.ttf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
].filter(Boolean);

let capsCache = null;

/** Detect ffmpeg availability, filters, encoders and a usable caption font. */
export async function capabilities(force = false) {
  if (capsCache && !force) return capsCache;
  const caps = {
    available: false,
    version: null,
    filters: [],
    encoders: [],
    font: null,
    hasSubtitles: false,
    hasGradients: false,
    videoEncoder: 'libx264',
    error: null,
  };

  for (const f of FONT_CANDIDATES) {
    try { if (fs.existsSync(f)) { caps.font = f; break; } } catch {}
  }

  try {
    const { stdout: v } = await execFileP(FFMPEG, ['-hide_banner', '-version']);
    caps.available = true;
    caps.version = String(v).split('\n')[0].trim();
  } catch (e) {
    caps.error = 'ffmpeg not found on PATH. Install it with: pkg install ffmpeg';
    capsCache = caps;
    return caps;
  }

  const parseList = (text) =>
    String(text)
      .split('\n')
      .map((l) => l.match(/^\s*[A-Z.]{1,6}\s+(\S+)/)?.[1])
      .filter((n) => n && n !== '=' && n !== 'Filters:' && n !== 'Encoders:');

  try {
    const { stdout } = await execFileP(FFMPEG, ['-hide_banner', '-filters'], { maxBuffer: 8 << 20 });
    caps.filters = parseList(stdout);
  } catch {}

  try {
    const { stdout } = await execFileP(FFMPEG, ['-hide_banner', '-encoders'], { maxBuffer: 8 << 20 });
    caps.encoders = parseList(stdout);
  } catch {}

  caps.hasSubtitles = caps.filters.includes('subtitles');
  caps.hasGradients = caps.filters.includes('gradients');
  caps.videoEncoder =
    caps.encoders.includes('libx264') ? 'libx264'
    : caps.encoders.includes('h264_mediacodec') ? 'h264_mediacodec'
    : caps.encoders.includes('mpeg4') ? 'mpeg4'
    : 'libx264';

  capsCache = caps;
  return caps;
}

export function hasFilter(caps, name) {
  return caps.filters.includes(name);
}

/** Probe a media file. Returns normalised stream/format information. */
export async function probe(file) {
  const { stdout } = await execFileP(
    FFPROBE,
    ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file],
    { maxBuffer: 8 << 20 }
  );
  const raw = JSON.parse(stdout);
  const v = (raw.streams || []).find((s) => s.codec_type === 'video');
  const a = (raw.streams || []).find((s) => s.codec_type === 'audio');
  const duration = Number(raw.format?.duration || v?.duration || 0) || 0;
  const [num, den] = String(v?.avg_frame_rate || '0/1').split('/').map(Number);
  const fps = den ? num / den : 0;
  return {
    duration,
    size: Number(raw.format?.size || 0),
    bitrate: Number(raw.format?.bit_rate || 0),
    format: raw.format?.format_name || null,
    video: v
      ? {
          codec: v.codec_name,
          width: v.width,
          height: v.height,
          fps: Math.round(fps * 1000) / 1000,
          aspect: v.width && v.height ? Math.round((v.width / v.height) * 1000) / 1000 : null,
          pixFmt: v.pix_fmt,
        }
      : null,
    audio: a
      ? { codec: a.codec_name, channels: a.channels, sampleRate: Number(a.sample_rate), bitrate: Number(a.bit_rate || 0) }
      : null,
  };
}

/**
 * Run ffmpeg with a list of args. Reports progress 0..1 via `onProgress`
 * by parsing `-progress pipe:1` output against a known duration.
 */
export function run(args, { onProgress, duration, cwd } = {}) {
  return new Promise((resolve, reject) => {
    const full = ['-hide_banner', '-nostdin', '-y', '-progress', 'pipe:1', '-nostats', ...args];
    const child = spawn(FFMPEG, full, { cwd });

    let stderr = '';
    let buf = '';

    child.stdout.on('data', (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        const us = /^out_time_us=(\d+)/.exec(line);
        const ms = /^out_time_ms=(\d+)/.exec(line);
        if (onProgress && duration > 0) {
          const micros = us ? Number(us[1]) : ms ? Number(ms[1]) : null;
          if (micros != null) onProgress(Math.max(0, Math.min(1, micros / (duration * 1e6))));
        }
      }
    });

    child.stderr.on('data', (d) => {
      stderr += d.toString();
      if (stderr.length > 30000) stderr = stderr.slice(-30000);
    });

    child.on('error', (err) => reject(Object.assign(err, { stderr })));
    child.on('close', (code) => {
      if (code === 0) return resolve({ stderr });
      reject(new Error(`ffmpeg exited with ${code}\n${stderr.slice(-4000)}`));
    });
  });
}

/** Convenience wrapper used when a duration is not yet known. */
export function runSimple(args, cwd) {
  return run(args, { cwd });
}
