// Generates original, royalty-free music beds locally with ffmpeg.
// These are synthesised from sine tones — no samples, no third-party audio —
// and are dedicated to the public domain (CC0 1.0).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { run, ffmpegHint } from './ffmpeg.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MUSIC = path.join(__dirname, '..', 'data', 'music');

const BEDS = [
  {
    file: 'deep-focus.m4a',
    title: 'Deep Focus',
    mood: 'Ambient · slow',
    notes: [110.0, 164.81, 220.0, 329.63], // A2 E3 A3 E4
    volume: [0.45, 0.3, 0.22, 0.12],
    chain: 'tremolo=f=0.12:d=0.6,lowpass=f=1200,aecho=0.8:0.7:420|840:0.28|0.18',
  },
  {
    file: 'signal.m4a',
    title: 'Signal',
    mood: 'Minimal pulse · 2 Hz',
    notes: [130.81, 155.56, 196.0, 261.63], // C3 Eb3 G3 C4
    volume: [0.4, 0.3, 0.28, 0.12],
    chain: 'tremolo=f=2:d=0.35,lowpass=f=1600,aecho=0.8:0.6:300|600:0.25|0.15',
  },
  {
    file: 'drift.m4a',
    title: 'Drift',
    mood: 'Warm pad · slow',
    notes: [87.31, 174.61, 261.63, 349.23], // F2 F3 C4 F4
    volume: [0.4, 0.26, 0.2, 0.14],
    chain: 'tremolo=f=0.1:d=0.5,lowpass=f=900,aecho=0.9:0.8:500|1000:0.3|0.2',
  },
];

const DURATION = 90;

function makeArgs(bed) {
  const inputs = [];
  const filters = [];
  const mixed = [];
  bed.notes.forEach((f, i) => {
    inputs.push('-f', 'lavfi', '-i', `sine=frequency=${f}:sample_rate=48000:duration=${DURATION}`);
    filters.push(`[${i}:a]volume=${bed.volume[i]}[s${i}]`);
    mixed.push(`[s${i}]`);
  });
  filters.push(
    `${mixed.join('')}amix=inputs=${bed.notes.length}:normalize=0,` +
      `${bed.chain},alimiter=limit=0.9,` +
      `afade=t=in:d=2,afade=t=out:st=${DURATION - 2}:d=2[aout]`
  );
  return [...inputs, '-filter_complex', filters.join(';'), '-map', '[aout]', '-c:a', 'aac', '-b:a', '128k'];
}

let inflight = null;

export async function ensureBeds() {
  if (inflight) return inflight;
  inflight = (async () => {
    fs.mkdirSync(MUSIC, { recursive: true });
    const license = path.join(MUSIC, 'LICENSE.txt');
    if (!fs.existsSync(license)) {
      fs.writeFileSync(
        license,
        'These audio beds are synthesised locally by Restyle Studio from sine tones.\n' +
          'They contain no sampled or third-party material and are dedicated to the\n' +
          'public domain under CC0 1.0 (https://creativecommons.org/publicdomain/zero/1.0/).\n'
      );
    }
    for (const bed of BEDS) {
      const out = path.join(MUSIC, bed.file);
      if (fs.existsSync(out) && fs.statSync(out).size > 2000) continue;
      try {
        await run([...makeArgs(bed), out], {});
      } catch (e) {
        const hint = e.code === 'ENOENT' ? ` ${ffmpegHint()}` : '';
        console.error(`beds: failed to build ${bed.file}:`, e.message + hint);
      }
    }
  })();
  try {
    await inflight;
  } finally {
    inflight = null;
  }
}

export function listBeds() {
  try {
    return BEDS.filter((b) => fs.existsSync(path.join(MUSIC, b.file))).map((b) => ({
      file: b.file,
      title: b.title,
      mood: b.mood,
      licence: 'CC0 1.0 (locally generated)',
    }));
  } catch {
    return [];
  }
}

export function bedPath(file) {
  return path.join(MUSIC, path.basename(file));
}
