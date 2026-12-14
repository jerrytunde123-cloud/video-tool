// Scene / cut / freeze detection using ffmpeg's own filters.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { FFMPEG } from '../ffmpeg.mjs';

const execFileP = promisify(execFile);

/** Hard-cut timestamps (seconds). */
export async function detectCuts(file, duration, threshold = 0.32) {
  try {
    const { stderr } = await execFileP(
      FFMPEG,
      [
        '-hide_banner', '-nostdin', '-i', file,
        '-vf', `select='gt(scene,${threshold})',metadata=print`,
        '-an', '-f', 'null', '-',
      ],
      { maxBuffer: 24 << 20 }
    );
    const times = [];
    for (const m of String(stderr).matchAll(/pts_time:([0-9.]+)/g)) times.push(parseFloat(m[1]));
    return [...new Set(times.filter((t) => t > 0.05 && (!duration || t < duration - 0.05)).map((t) => Math.round(t * 1000) / 1000))]
      .sort((a, b) => a - b);
  } catch {
    return [];
  }
}

/** Freeze ranges, from ffmpeg's freezedetect filter. */
export async function detectFreezes(file, { noise = 0.002, minDuration = 0.25 } = {}) {
  try {
    const { stderr } = await execFileP(
      FFMPEG,
      ['-hide_banner', '-nostdin', '-i', file, '-vf', `freezedetect=n=${noise}:d=${minDuration}`, '-an', '-f', 'null', '-'],
      { maxBuffer: 16 << 20 }
    );
    const text = String(stderr);
    const starts = [...text.matchAll(/freezedetect\.freeze_start:\s*([0-9.]+)/g)].map((m) => parseFloat(m[1]));
    const ends = [...text.matchAll(/freezedetect\.freeze_end:\s*([0-9.]+)/g)].map((m) => parseFloat(m[1]));
    const out = [];
    for (let i = 0; i < starts.length; i++) {
      const end = ends[i] ?? starts[i] + minDuration;
      if (end > starts[i] + 0.1) out.push({ start: +starts[i].toFixed(2), end: +end.toFixed(2), duration: +(end - starts[i]).toFixed(2) });
    }
    return out.slice(0, 100);
  } catch {
    return [];
  }
}

/** Average luma over time using signalstats — used to spot fades/dips. */
export async function lumaTimeline(file, fps = 4) {
  try {
    const { stderr } = await execFileP(
      FFMPEG,
      [
        '-hide_banner', '-nostdin', '-i', file,
        '-vf', `fps=${fps},signalstats,metadata=print:key=lavfi.signalstats.YAVG`,
        '-an', '-f', 'null', '-',
      ],
      { maxBuffer: 16 << 20 }
    );
    const values = [];
    for (const m of String(stderr).matchAll(/YAVG=([0-9.]+)/g)) values.push(parseFloat(m[1]));
    return values.map((v) => Math.round(v * 10) / 10);
  } catch {
    return [];
  }
}
