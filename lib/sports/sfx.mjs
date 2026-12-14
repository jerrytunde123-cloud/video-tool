// Original, locally synthesised sports SFX (CC0). No samples from the
// reference video and no third-party audio. Used for cuts/replays/outros.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from '../ffmpeg.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MUSIC = path.join(__dirname, '..', '..', 'data', 'music');

const SFX = [
  {
    file: 'sports-whoosh.m4a',
    args: [
      '-f', 'lavfi', '-i', 'anoisesrc=color=pink:r=48000:d=1.1',
      '-af', 'highpass=f=500,lowpass=f=5000,afade=t=in:d=0.12,afade=t=out:st=0.45:d=0.65,volume=0.55,pan=stereo|c0=c0|c1=c0',
    ],
  },
  {
    file: 'sports-impact.m4a',
    args: [
      '-f', 'lavfi', '-i', 'sine=frequency=68:duration=0.85:sample_rate=48000',
      '-f', 'lavfi', '-i', 'anoisesrc=color=white:r=48000:d=0.3',
      '-filter_complex',
      '[0:a]volume=0.9,afade=t=out:st=0.05:d=0.8[boom];[1:a]highpass=f=900,afade=t=out:st=0:d=0.25,volume=0.35[hit];[boom][hit]amix=inputs=2:normalize=0,alimiter=limit=0.9,pan=stereo|c0=c0|c1=c0',
    ],
  },
  {
    file: 'sports-riser.m4a',
    args: [
      '-f', 'lavfi', '-i', 'anoisesrc=color=pink:r=48000:d=1.6',
      '-af', 'bandpass=f=1200:width_type=h:w=900,volume=0.35,afade=t=in:st=0:d=1.4,afade=t=out:st=1.45:d=0.15,pan=stereo|c0=c0|c1=c0',
    ],
  },
  {
    file: 'sports-crowd.m4a',
    args: [
      '-f', 'lavfi', '-i', 'anoisesrc=color=pink:r=48000:d=2.2',
      '-af', 'bandpass=f=900:width_type=h:w=1200,tremolo=f=0.7:d=0.25,afade=t=in:d=0.4,afade=t=out:st=1.6:d=0.6,volume=0.28,pan=stereo|c0=c0|c1=c0',
    ],
  },
];

/** Generate any missing sports SFX. Safe to call on every render. */
export async function ensureSportsSfx() {
  fs.mkdirSync(MUSIC, { recursive: true });
  for (const s of SFX) {
    const out = path.join(MUSIC, s.file);
    if (fs.existsSync(out) && fs.statSync(out).size > 2000) continue;
    try {
      await run([...s.args, '-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-ac', '2', out]);
    } catch (e) {
      console.error(`sports sfx: failed to build ${s.file}: ${e.message}`);
    }
  }
}

export function sportsSfxPaths() {
  return SFX.map((s) => path.join(MUSIC, s.file)).filter((p) => fs.existsSync(p));
}
