// Thin wrappers around ffmpeg / ffprobe with capability detection.
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const execFileP = promisify(execFile);
const IS_WIN = process.platform === 'win32';

function isExecutable(p) {
  try {
    if (!fs.statSync(p).isFile()) return false;
    if (!IS_WIN) fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function extraBinDirs() {
  const dirs = [
    path.join(process.cwd(), 'bin'),
    path.join(process.cwd(), 'node_modules', 'ffmpeg-static'),
    '/data/data/com.termux/files/usr/bin', // Termux
    '/usr/local/bin',
    '/opt/homebrew/bin', // Apple Silicon Homebrew
    '/usr/bin',
    '/snap/bin',
  ];
  if (IS_WIN) {
    for (const key of ['ProgramFiles', 'ProgramFiles(x86)', 'LOCALAPPDATA']) {
      const base = process.env[key];
      if (base) {
        dirs.push(path.join(base, 'ffmpeg', 'bin'));
        dirs.push(path.join(base, 'Programs', 'ffmpeg', 'bin'));
      }
    }
    // Winget, Scoop and Chocolatey put their launchers here even when the
    // current PowerShell session still has the pre-install PATH.
    if (process.env.LOCALAPPDATA) {
      dirs.push(path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links'));
    }
    if (process.env.USERPROFILE) {
      dirs.push(path.join(process.env.USERPROFILE, 'scoop', 'shims'));
    }
    dirs.push(path.join(process.env.ProgramData || 'C:\\ProgramData', 'chocolatey', 'bin'));
    dirs.push('C:\\ffmpeg\\bin');
  }
  return dirs.filter(Boolean);
}

/** Walk a small package tree (Winget extracts ffmpeg into a versioned folder). */
function findInTree(root, name, depth = 0) {
  if (depth > 4) return null;
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const e of entries) {
    if (e.isFile() && e.name.toLowerCase() === `${name}.exe`) return path.join(root, e.name);
  }
  // Prefer a bin/ directory before wandering the rest of the tree.
  for (const e of entries) {
    if (e.isDirectory() && e.name.toLowerCase() === 'bin') {
      const hit = findInTree(path.join(root, e.name), name, depth + 1);
      if (hit) return hit;
    }
  }
  for (const e of entries) {
    if (!e.isDirectory() || e.name.toLowerCase() === 'bin') continue;
    const hit = findInTree(path.join(root, e.name), name, depth + 1);
    if (hit) return hit;
  }
  return null;
}

/** Winget installs Gyan.FFmpeg under a package folder that is not on PATH. */
function findWindowsPackageBinary(name) {
  const local = process.env.LOCALAPPDATA;
  if (!local) return null;
  const root = path.join(local, 'Microsoft', 'WinGet', 'Packages');
  let packages;
  try {
    packages = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const pkg of packages) {
    if (!pkg.isDirectory() || !/ffmpeg/i.test(pkg.name)) continue;
    const hit = findInTree(path.join(root, pkg.name), name);
    if (hit) return hit;
  }
  return null;
}

/**
 * Resolve a binary from FFMPEG_BIN / FFMPEG_PATH overrides, then PATH, then
 * common install locations. Falls back to the bare name so the failure message
 * from spawn stays accurate when nothing is installed.
 */
function resolveBinary(envNames, name) {
  for (const key of envNames) {
    if (process.env[key]) return process.env[key];
  }
  const names = IS_WIN ? [`${name}.exe`, name] : [name];
  const dirs = [
    ...(process.env.PATH || '').split(path.delimiter),
    ...extraBinDirs(),
  ].filter(Boolean);
  for (const dir of dirs) {
    for (const n of names) {
      const p = path.isAbsolute(dir) ? path.join(dir, n) : path.resolve(dir, n);
      if (isExecutable(p)) return p;
    }
  }
  if (IS_WIN) {
    const packed = findWindowsPackageBinary(name);
    if (packed) return packed;
  }
  return name;
}

export const FFMPEG = resolveBinary(['FFMPEG_BIN', 'FFMPEG_PATH'], 'ffmpeg');
export const FFPROBE = resolveBinary(['FFPROBE_BIN', 'FFPROBE_PATH'], 'ffprobe');

export function ffmpegHint() {
  if (IS_WIN) {
    return 'Install ffmpeg with: winget install --id Gyan.FFmpeg -e ; then close and reopen PowerShell. Or set FFMPEG_BIN and FFPROBE_BIN to the full paths of ffmpeg.exe and ffprobe.exe.';
  }
  if (process.platform === 'darwin') {
    return 'Install ffmpeg with: brew install ffmpeg (or set FFMPEG_BIN to its full path).';
  }
  if (process.env.PREFIX?.includes('com.termux')) {
    return 'Install ffmpeg with: pkg install ffmpeg';
  }
  return 'Install ffmpeg with your package manager (for example: sudo apt install ffmpeg), or set FFMPEG_BIN to its full path.';
}

const WIN_FONTS = process.env.WINDIR ? path.join(process.env.WINDIR, 'Fonts') : 'C:\\Windows\\Fonts';
const FONT_CANDIDATES = [
  process.env.CAPTION_FONT,
  '/system/fonts/Roboto-Bold.ttf',
  '/system/fonts/NotoSans-Bold.ttf',
  '/system/fonts/DroidSans-Bold.ttf',
  '/system/fonts/Roboto-Regular.ttf',
  '/system/fonts/DroidSans.ttf',
  '/data/data/com.termux/files/usr/share/fonts/TTF/DejaVuSans-Bold.ttf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
  path.join(WIN_FONTS, 'arialbd.ttf'),
  path.join(WIN_FONTS, 'segoeuib.ttf'),
  path.join(WIN_FONTS, 'arial.ttf'),
  path.join(WIN_FONTS, 'segoeui.ttf'),
].filter(Boolean);

let capsCache = null;

/** Detect ffmpeg availability, filters, encoders and a usable caption font. */
export async function capabilities(force = false) {
  if (capsCache && !force) return capsCache;
  const caps = {
    available: false,
    version: null,
    binary: FFMPEG,
    probe: FFPROBE,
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
    caps.error = `ffmpeg not found (${FFMPEG}). ${ffmpegHint()}`;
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
