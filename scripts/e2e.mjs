// End-to-end smoke test. Usage: node scripts/e2e.mjs [baseUrl]
// Uploads the fixtures in test-assets/, exercises every render type and the
// sound bank / subtitles / QC / publish-kit endpoints, and polls to completion.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = process.argv[2] || 'http://localhost:8787';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const ASSETS = path.join(ROOT, 'test-assets');

const rights = { attested: true, license: 'own', holder: 'e2e test' };
const ok = (c, m) => {
  console.log(`${c ? '  ✓' : '  ✗'} ${m}`);
  if (!c) process.exitCode = 1;
};

async function upload(file, fullPath = null) {
  const p = fullPath || path.join(ASSETS, file);
  const res = await fetch(`${BASE}/api/upload?name=${encodeURIComponent(file)}`, {
    method: 'POST',
    body: fs.readFileSync(p),
  });
  if (!res.ok) throw new Error(`upload ${file}: ${res.status} ${await res.text()}`);
  return res.json();
}

async function postJson(url, payload, method = 'POST') {
  const res = await fetch(`${BASE}${url}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok, body };
}

async function run(name, payload) {
  const res = await fetch(`${BASE}/api/jobs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...payload, rights }),
  });
  if (!res.ok) throw new Error(`${name}: ${res.status} ${await res.text()}`);
  const job = await res.json();
  process.stdout.write(`\n→ ${name} (${job.id}) `);
  const t0 = Date.now();
  for (;;) {
    const r = await (await fetch(`${BASE}/api/jobs/${job.id}`)).json();
    if (r.status === 'done') {
      const s = Math.round((Date.now() - t0) / 100) / 10;
      const dims = r.result.width ? `${r.result.width}x${r.result.height}` : r.result.kind || '';
      console.log(`\n  ✓ done in ${s}s → ${path.basename(r.result.output)} ${dims}`);
      return r;
    }
    if (r.status === 'error') {
      console.log(`\n  ✗ FAILED\n${r.error}`);
      throw new Error(`${name} failed: ${r.error}`);
    }
    process.stdout.write(`\r  ${String(Math.round(r.progress * 100)).padStart(3)}% ${r.message}`.padEnd(60));
    await new Promise((r2) => setTimeout(r2, 900));
  }
}

/* ------------------------------------------------------------------ */
/* fixtures                                                            */
/* ------------------------------------------------------------------ */
const files = {};
for (const f of ['clip.mp4', 'ref-cuts.mp4', 'img1.png', 'img2.png', 'img3.png']) {
  const u = await upload(f);
  files[f] = u.id;
  console.log(`uploaded ${f} → ${u.id} (${u.kind})`);
}
const audio = await upload('e2e-tone.m4a', path.join(ROOT, 'data', 'music', 'signal.m4a'));
console.log(`uploaded audio → ${audio.id} (${audio.kind})`);

/* ------------------------------------------------------------------ */
/* sound bank                                                          */
/* ------------------------------------------------------------------ */
console.log('\nSound bank');
const added = await postJson('/api/library', {
  uploadId: audio.id,
  name: 'E2E Bank Sound',
  category: 'music',
  licence: 'own',
  tags: 'e2e, bed',
  notes: 'created by the e2e test',
});
const asset = added.body.asset;
ok(added.status === 201 && !!asset?.id, `sound added (${added.status})`);
ok(asset?.analysis?.duration > 1, `duration analysed (${asset?.analysis?.duration}s)`);
ok(typeof asset?.analysis?.lufs === 'number', `loudness analysed (${asset?.analysis?.lufs} LUFS)`);

const lib = await (await fetch(`${BASE}/api/library`)).json();
const found = lib.assets.find((a) => a.id === asset.id);
ok(!!found && found.exists, 'sound appears in the library listing');
ok(found?.licence === 'own', 'licence metadata stored');

const patched = await postJson(`/api/library/${asset.id}`, { name: 'E2E Bank Sound v2', licence: 'cc0' }, 'PATCH');
ok(patched.body.asset?.name === 'E2E Bank Sound v2', 'sound metadata can be edited');
const audioRes = await fetch(`${BASE}/api/library/${asset.id}/audio`);
ok(audioRes.status === 200 && Number(audioRes.headers.get('content-length')) > 1000, 'bank audio streams');

/* ------------------------------------------------------------------ */
/* duration guard                                                      */
/* ------------------------------------------------------------------ */
console.log('\nDuration bounds');
const tooShort = await postJson('/api/jobs', {
  type: 'text2video', inputs: {}, options: { script: 'Hello', duration: 4 }, rights,
});
ok(tooShort.status === 400 && tooShort.body.code === 'DURATION_RANGE', `4s is rejected (${tooShort.status})`);
const tooLong = await postJson('/api/jobs', {
  type: 'text2video', inputs: {}, options: { script: 'Hello', duration: 7201 }, rights,
});
ok(tooLong.status === 400 && tooLong.body.code === 'DURATION_RANGE', `7201s is rejected (${tooLong.status})`);

const caps = await (await fetch(`${BASE}/api/capabilities`)).json();
ok(caps.limits?.minDurationSec === 5, `minimum length advertised (${caps.limits?.minDurationSec}s)`);
ok(caps.limits?.maxDurationSec === 7200, `120-minute maximum advertised (${caps.limits?.maxDurationSec}s)`);

/* ------------------------------------------------------------------ */
/* renders                                                             */
/* ------------------------------------------------------------------ */
const results = [];

const std = await run('standardize (6s, bank music + voice + SFX + logo + captions)', {
  type: 'standardize',
  title: 'E2E standardise',
  inputs: {
    source: files['clip.mp4'],
    music: `lib:${asset.id}`,
    voiceover: `lib:${asset.id}`,
    logo: files['img2.png'],
  },
  options: {
    aspect: '16:9', res: '720', fit: 'crop', fps: 30, loudness: -14,
    cues: [
      { start: 0, end: 3, text: 'The ocean holds most of the planet water.' },
      { start: 3, end: 6, text: 'But only a fraction is fresh.' },
    ],
    audio: 'music-only', denoise: true, stabilize: false, grade: true,
    duration: 6, trimStart: 0, logoPosition: 'br', logoScale: 0.12,
    sfx: [{ id: `lib:${asset.id}`, at: 1, gain: 0.35 }],
  },
});
results.push(std);
ok(std.result.duration >= 5.5 && std.result.duration <= 6.5, `6s target honoured (${std.result.duration}s)`);
ok(std.result.cues?.length === 2, `imported caption cues rendered (${std.result.cues?.length})`);
const stdPack = await (await fetch(`${BASE}/api/jobs/${std.id}/package`)).json();
const stdSrt = await (await fetch(`${BASE}${stdPack.subtitles.srt}`)).text();
ok((stdSrt.match(/-->/g) || []).length === 2, 'imported cues export as two SRT events');
const stdMan = await (await fetch(`${BASE}/api/manifest/${std.id}`)).json();
ok(stdMan.sources.some((s) => s.name === 'E2E Bank Sound v2'), 'manifest names the bank sound');
ok(stdMan.sources.some((s) => s.role === 'sfx' && s.licence === 'cc0'), 'manifest records SFX cue and licence');
ok(stdMan.sources.every((s) => s.sha256?.length === 64), 'manifest hashes bank music, voiceover, logo and source');

const tv = await run('text2video (3 scenes)', {
  type: 'text2video',
  title: 'E2E text',
  inputs: { music: 'bed:deep-focus.m4a' },
  options: {
    script: 'The ocean holds ninety-seven percent of the planet water.\n\nBut less than one percent of it is fresh.\n\nHere is how that tiny fraction keeps us alive.',
    aspect: '9:16', res: '720', duration: 18, loudness: -14,
  },
});
results.push(tv);

const iv = await run('image2video (3 stills, 10s target)', {
  type: 'image2video',
  title: 'E2E images',
  inputs: { images: [files['img1.png'], files['img2.png'], files['img3.png']], music: 'bed:drift.m4a' },
  options: { perImage: 2, aspect: '16:9', res: '720', targetDuration: 10 },
});
results.push(iv);
ok(iv.result.duration >= 9.5 && iv.result.duration <= 10.5, `10s target honoured (${iv.result.duration}s)`);

const toon = await run('toon restyle', {
  type: 'toon',
  title: 'E2E toon',
  inputs: { source: files['clip.mp4'], logo: files['img1.png'] },
  options: { look: 'toon', aspect: 'auto', res: '720', audio: 'original', duration: 5 },
});
results.push(toon);
ok(toon.result.duration >= 4.5 && toon.result.duration <= 5.5, `5s minimum honoured (${toon.result.duration}s)`);

const sm = await run('style match (with re-cut)', {
  type: 'stylematch',
  title: 'E2E style match',
  inputs: { source: files['clip.mp4'], reference: files['ref-cuts.mp4'], music: 'bed:drift.m4a' },
  options: { aspect: 'auto', res: '720', gradeStrength: 0.4, matchPacing: true, fit: 'crop' },
});
results.push(sm);

const thumbs = await run('thumbnail candidates', {
  type: 'thumbnail',
  title: 'E2E thumbnail',
  inputs: { source: files['clip.mp4'] },
  options: { headline: 'The ocean is running out', count: 3, trimStart: 0 },
});
results.push(thumbs);
ok(thumbs.result.kind === 'thumbnail' && thumbs.result.thumbs?.length === 3, 'three thumbnail variants rendered');
const png = await fetch(`${BASE}/api/thumb/${thumbs.id}/1`);
ok(png.status === 200 && png.headers.get('content-type') === 'image/png', 'thumbnail PNG served');

/* ------------------------------------------------------------------ */
/* subtitles / QC / publish kit                                        */
/* ------------------------------------------------------------------ */
console.log('\nPublish kit');
const pack = await (await fetch(`${BASE}/api/jobs/${tv.id}/package`)).json();
ok(!!pack.title, `title generated (${pack.title})`);
ok(pack.titleOptions.length >= 2, 'alternative titles generated');
ok(/Rights declaration/.test(pack.description), 'description includes the rights line');
ok(pack.tags.length > 2, `keywords generated (${pack.tags.join(', ')})`);
ok(!!pack.subtitles?.srt, 'subtitle links present');

const srt = await (await fetch(`${BASE}${pack.subtitles.srt}`)).text();
ok(/-->/.test(srt) && /\d\d:\d\d:\d\d,\d\d\d/.test(srt), 'SRT has timed cues');
const vtt = await (await fetch(`${BASE}${pack.subtitles.vtt}`)).text();
ok(vtt.startsWith('WEBVTT'), 'VTT is well formed');
const ass = await (await fetch(`${BASE}${pack.subtitles.ass}`)).text();
ok(ass.includes('[Events]') && ass.includes('Dialogue:'), 'ASS is well formed');

const qc = await (await fetch(`${BASE}/api/jobs/${tv.id}/qc`)).json();
ok(qc.duration > 1 && qc.hasAudio, 'QC reports duration and audio');
ok(qc.lufs !== null && qc.lufs > -20 && qc.lufs < -8, `QC loudness in range (${qc.lufs} LUFS)`);
ok(qc.truePeak !== null, `QC true peak measured (${qc.truePeak} dBTP)`);

const metaScript = Array.from({ length: 6 }, (_, i) => `Chapter ${i + 1} covers a distinct part of the story in detail.`).join('\n\n');
const meta = await postJson('/api/metadata', { script: metaScript, duration: 120, title: 'Ocean documentary', aspect: '16:9' });
ok(meta.status === 200 && meta.body.chapters.length >= 3, `chapters generated (${meta.body.chapters?.length})`);
ok(meta.body.chapters[0]?.timestamp === '0:00', 'chapters start at 0:00');

/* ------------------------------------------------------------------ */
/* cleanup + summary                                                   */
/* ------------------------------------------------------------------ */
await fetch(`${BASE}/api/library/${asset.id}`, { method: 'DELETE' });
const after = await (await fetch(`${BASE}/api/library`)).json();
ok(!after.assets.some((a) => a.id === asset.id), 'sound removed from the bank');

console.log('\nAll renders completed:');
for (const r of results) {
  const st = fs.statSync(r.result.output);
  const dims = r.result.width ? `${r.result.width}x${r.result.height}` : r.result.kind;
  console.log(`  ${r.type.padEnd(12)} ${(st.size / 1e6).toFixed(2)} MB  ${(r.result.duration || 0).toFixed(1)}s  ${dims}`);
}
