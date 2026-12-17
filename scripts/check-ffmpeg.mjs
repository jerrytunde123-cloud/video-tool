// Prints what the server actually resolves for ffmpeg / ffprobe. Run this when
// the UI says ffmpeg is missing: node scripts/check-ffmpeg.mjs
import { execFileSync } from 'node:child_process';
import { FFMPEG, FFPROBE, capabilities, ffmpegHint } from '../lib/ffmpeg.mjs';

const caps = await capabilities(true);
console.log(`platform : ${process.platform} ${process.arch} (node ${process.version})`);
console.log(`ffmpeg   : ${FFMPEG}`);
console.log(`ffprobe  : ${FFPROBE}`);
console.log(`found    : ${caps.available ? 'yes' : 'NO'}`);
if (caps.version) console.log(`version  : ${caps.version}`);
if (caps.error) console.log(`error    : ${caps.error}`);

try {
  const v = execFileSync(FFPROBE, ['-hide_banner', '-version'], { encoding: 'utf8' });
  console.log(`ffprobe  : ${String(v).split('\n')[0].trim()}`);
} catch (e) {
  console.log(`ffprobe  : FAILED (${e.code || e.message})`);
}

console.log(`caption font: ${caps.font || 'none found (set CAPTION_FONT)'}`);
if (caps.available) {
  const has = (n) => (caps.encoders.includes(n) ? 'yes' : 'NO');
  const filt = (n) => (caps.filters.includes(n) ? 'yes' : 'NO');
  console.log(`encoders: libx264 ${has('libx264')}, libx265 ${has('libx265')}, aac ${has('aac')}`);
  console.log(`filters : drawtext ${filt('drawtext')}, subtitles ${filt('subtitles')}, gradients ${filt('gradients')}, loudnorm ${filt('loudnorm')}`);
  console.log(`preferred video encoder: ${caps.videoEncoder}`);
} else {
  console.log('\nFix:');
  console.log(ffmpegHint());
  process.exitCode = 1;
}
