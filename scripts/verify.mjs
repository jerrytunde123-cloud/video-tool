// Focused verification: rights gate, manifests, style-match pacing, text fit.
// Usage: node scripts/verify.mjs [baseUrl]
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const BASE = process.argv[2] || 'http://localhost:8787';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ASSETS = path.join(__dirname, '..', 'test-assets');
const ok = (c, m) => { console.log(`${c ? '  ✓' : '  ✗'} ${m}`); if (!c) process.exitCode = 1; };

async function upload(file) {
  const res = await fetch(`${BASE}/api/upload?name=${encodeURIComponent(file)}`, {
    method: 'POST', body: fs.readFileSync(path.join(ASSETS, file)),
  });
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

async function post(payload) {
  return fetch(`${BASE}/api/jobs`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
  });
}

async function wait(jobId) {
  for (;;) {
    const j = await (await fetch(`${BASE}/api/jobs/${jobId}`)).json();
    if (j.status === 'done' || j.status === 'error') return j;
    await new Promise((r) => setTimeout(r, 700));
  }
}

function loudness(file) {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-i', file, '-af', 'loudnorm=print_format=json', '-f', 'null', '-'], { encoding: 'utf8' });
  const m = (r.stderr || '').match(/"input_i"\s*:\s*"(-?[\d.]+)"/);
  return m ? Number(m[1]) : null;
}

const clip = await upload('clip.mp4');
const ref = await upload('ref-cuts.mp4');
const audioRes = await fetch(`${BASE}/api/upload?name=e2e-audio.m4a`, {
  method: 'POST',
  body: fs.readFileSync(path.join(__dirname, '..', 'data', 'music', 'drift.m4a')),
});
const audio = await audioRes.json();

console.log('\nRights gate');
const denied = await post({ type: 'standardize', inputs: { source: clip.id }, options: {} });
ok(denied.status === 403, `render without declaration is refused (${denied.status})`);
const body = await denied.json();
ok(body.code === 'RIGHTS_REQUIRED', 'error code is RIGHTS_REQUIRED');

const rights = { attested: true, license: 'own', holder: 'verify' };

console.log('\nDuration bounds');
const short = await post({ type: 'text2video', inputs: {}, options: { script: 'Hello', duration: 4 }, rights });
const shortBody = await short.json();
ok(short.status === 400 && shortBody.code === 'DURATION_RANGE', `4s rejected (${short.status})`);
const long = await post({ type: 'text2video', inputs: {}, options: { script: 'Hello', duration: 7201 }, rights });
const longBody = await long.json();
ok(long.status === 400 && longBody.code === 'DURATION_RANGE', `7201s rejected (${long.status})`);

console.log('\nSound bank');
const added = await (await fetch(`${BASE}/api/library`, {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ uploadId: audio.id, name: 'Verify Sound', category: 'sfx', licence: 'own', tags: 'verify' }),
})).json();
const asset = added.asset;
ok(!!asset?.id, 'sound added to the library');
ok(asset?.analysis?.duration > 1, `audio analysed (${asset?.analysis?.duration}s)`);
const patched = await (await fetch(`${BASE}/api/library/${asset.id}`, {
  method: 'PATCH', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ name: 'Verify Sound 2', licence: 'cc0' }),
})).json();
ok(patched.asset?.licence === 'cc0', 'licence metadata edited');
const bankAudio = await fetch(`${BASE}/api/library/${asset.id}/audio`);
ok(bankAudio.status === 200, 'bank sound streams over HTTP');

console.log('\nStyle match');
const sm = await (await post({
  type: 'stylematch',
  inputs: { source: clip.id, reference: ref.id, music: 'bed:drift.m4a' },
  options: { aspect: 'auto', res: '720', gradeStrength: 0.4, matchPacing: true, fit: 'crop' },
  rights,
})).json();
const smDone = await wait(sm.id);
ok(smDone.status === 'done', `render completed${smDone.error ? ': ' + smDone.error : ''}`);
if (smDone.status === 'done') {
  ok(Math.abs(smDone.result.style.avgShot - 2) < 0.3, `avg shot ≈ 2s (got ${smDone.result.style.avgShot})`);
  ok(/Re-cutting into 4 shots/.test(smDone.log.join(' ')), `re-cut preserved the full timeline (${smDone.log.join(' ')})`);
  ok(Math.abs(smDone.result.duration - 8) < 0.2, `duration preserved (${smDone.result.duration}s)`);
  const l = loudness(smDone.result.output);
  ok(l !== null && l > -17 && l < -11, `output loudness publishable (${l} LUFS)`);
  const man = await (await fetch(`${BASE}/api/manifest/${sm.id}`)).json();
  ok(man.sources?.every((s) => s.sha256?.length === 64), 'manifest hashes every input (sha256)');
  ok(man.rights?.license === 'own', 'manifest records the declaration');
}

console.log('\nText video');
const tv = await (await post({
  type: 'text2video',
  inputs: { music: 'bed:signal.m4a' },
  options: { script: 'The ocean holds ninety-seven percent of the planet water.\n\nBut less than one percent of it is fresh.', aspect: '9:16', res: '720', duration: 12 },
  rights,
})).json();
const tvDone = await wait(tv.id);
ok(tvDone.status === 'done', `render completed${tvDone.error ? ': ' + tvDone.error : ''}`);
if (tvDone.status === 'done') {
  const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', tvDone.result.output], { encoding: 'utf8' });
  const streams = probe.stdout.trim().split('\n');
  ok(streams.includes('audio'), 'has an audio stream');
  ok(streams.filter((s) => s === 'video').length === 1, 'has exactly one video stream');

  const pack = await (await fetch(`${BASE}/api/jobs/${tv.id}/package`)).json();
  ok(pack.tags.length > 0 && /Rights declaration/.test(pack.description), 'publish kit has tags and rights line');
  const srt = await (await fetch(`${BASE}${pack.subtitles.srt}`)).text();
  ok(/-->/.test(srt), 'SRT export has timed cues');
  const vtt = await (await fetch(`${BASE}${pack.subtitles.vtt}`)).text();
  ok(vtt.startsWith('WEBVTT'), 'VTT export is well formed');
  const ass = await (await fetch(`${BASE}${pack.subtitles.ass}`)).text();
  ok(ass.includes('[Events]') && ass.includes('Dialogue:'), 'ASS export is well formed');
  const qc = await (await fetch(`${BASE}/api/jobs/${tv.id}/qc`)).json();
  ok(qc.lufs !== null && qc.hasAudio, `QC reports loudness (${qc.lufs} LUFS)`);
  ok(qc.truePeak !== null, `QC reports true peak (${qc.truePeak} dBTP)`);

  fs.mkdirSync(path.join(__dirname, '..', 'qa'), { recursive: true });
  fs.copyFileSync(tvDone.result.output, path.join(__dirname, '..', 'qa', 'verify-text.mp4'));
}

console.log('\nThumbnails');
const th = await (await post({
  type: 'thumbnail',
  inputs: { source: clip.id },
  options: { headline: 'Verify the headline', count: 2, trimStart: 0 },
  rights,
})).json();
const thDone = await wait(th.id);
ok(thDone.status === 'done', `thumbnail render completed${thDone.error ? ': ' + thDone.error : ''}`);
if (thDone.status === 'done') {
  ok(thDone.result.thumbs?.length === 2, `two variants (${thDone.result.thumbs?.length})`);
  const png = await fetch(`${BASE}/api/thumb/${th.id}/1`);
  ok(png.status === 200 && png.headers.get('content-type') === 'image/png', 'PNG served');
}

await fetch(`${BASE}/api/library/${asset.id}`, { method: 'DELETE' });
const afterBank = await (await fetch(`${BASE}/api/library`)).json();
ok(!afterBank.assets.some((a) => a.id === asset.id), 'sound removed');

console.log('\nCapabilities');
const caps = await (await fetch(`${BASE}/api/capabilities`)).json();
ok(caps.available, 'ffmpeg available');
ok(caps.features.captions, 'caption rendering available');
ok(caps.music.length === 3, `three CC0 beds (${caps.music.length})`);
ok(caps.limits?.minDurationSec === 5 && caps.limits?.maxDurationSec === 7200, 'duration limits advertised (5s–7200s)');
ok(Array.isArray(caps.library), 'sound bank listed in capabilities');
