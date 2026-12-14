// Sports pipeline smoke test. Usage: node scripts/sports-e2e.mjs [baseUrl]
//
// Generates a synthetic "match" clip and a cutty reference, then exercises the
// full flow: analysis, plan, 9:16 render, waveform, manifest, aspect rebuilds
// and an H.265 preview. No real footage or third-party media is used.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { FFMPEG, probe } from '../lib/ffmpeg.mjs';

const BASE = process.argv[2] || 'http://localhost:8787';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const TMP = path.join(ROOT, 'data', 'test-sports');

const rights = { attested: true, license: 'own', holder: 'sports e2e' };
let SOURCE_ID = null;
let failed = 0;
const ok = (cond, msg) => {
  console.log(`${cond ? '  ✓' : '  ✗'} ${msg}`);
  if (!cond) failed++;
};

function sh(args) {
  execFileSync(FFMPEG, ['-y', '-hide_banner', '-loglevel', 'error', ...args], { stdio: 'pipe' });
}

async function upload(file) {
  const res = await fetch(`${BASE}/api/upload?name=${encodeURIComponent(path.basename(file))}`, {
    method: 'POST',
    body: fs.readFileSync(file),
  });
  if (!res.ok) throw new Error(`upload ${file}: ${res.status} ${await res.text()}`);
  return res.json();
}

async function postJson(url, payload) {
  const res = await fetch(`${BASE}${url}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => null);
  return { res, data };
}

async function waitJob(id, timeoutMs = 480000) {
  const start = Date.now();
  for (;;) {
    const job = await (await fetch(`${BASE}/api/jobs/${id}`)).json();
    if (job.status === 'done' || job.status === 'error') return job;
    if (Date.now() - start > timeoutMs) throw new Error(`job ${id} timed out`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

async function render(plan, extra = {}) {
  const { res, data } = await postJson('/api/jobs', {
    type: 'sports',
    title: 'Sports e2e',
    inputs: { source: SOURCE_ID },
    options: { plan, ...extra },
    rights,
  });
  if (!res.ok) throw new Error(`job create: ${res.status} ${JSON.stringify(data)}`);
  return waitJob(data.id);
}

function makeMatchClip(out, seconds = 14) {
  sh([
    '-f', 'lavfi', '-i', `color=c=0x0d5a2c:s=640x360:r=30:d=${seconds}`,
    '-f', 'lavfi', '-i', `anoisesrc=color=pink:duration=${seconds}:amplitude=0.08`,
    '-filter_complex',
    `[0:v]drawbox=x='40+mod(t*130,500)':y=58:w=24:h=24:color=white@0.95:t=fill,` +
      `drawbox=x='180+90*sin(t*1.8)':y='150+60*cos(t*1.3)':w=34:h=54:color=0xff4d4d:t=fill,` +
      `drawbox=x='380+80*sin(t*1.4+1)':y='140+55*sin(t*1.1)':w=34:h=54:color=0x4d7dff:t=fill,` +
      `drawbox=x='40+100*sin(t*0.9)':y='235+35*cos(t*1.7)':w=34:h=54:color=0xffd24d:t=fill,` +
      `drawbox=x=560:y=80:w=60:h=200:color=white@0.22:t=fill[v];` +
      `[1:a]volume=1.1[a]`,
    '-map', '[v]', '-map', '[a]', '-t', String(seconds),
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '26', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '96k', out,
  ]);
}

function makeCuttyReference(out) {
  const colors = ['0xd94f4f', '0x3f56d9', '0x2f9e5f', '0xd9a53f'];
  const art = [
    'drawbox=x=30:y=40:w=150:h=200:color=white@0.85:t=fill,drawgrid=w=40:h=40:t=2:c=black@0.3',
    'drawbox=x=200:y=300:w=120:h=180:color=white@0.85:t=fill,drawgrid=w=24:h=24:t=2:c=white@0.35',
    'drawbox=x=60:y=420:w=200:h=120:color=black@0.6:t=fill,drawgrid=w=56:h=56:t=2:c=black@0.4',
    'drawbox=x=180:y=80:w=130:h=150:color=white@0.85:t=fill,drawgrid=w=32:h=32:t=2:c=white@0.4',
  ];
  const args = [];
  for (const c of colors) args.push('-f', 'lavfi', '-i', `color=c=${c}:s=360x640:r=30:d=2`);
  args.push('-f', 'lavfi', '-i', 'anoisesrc=color=pink:duration=8:amplitude=0.05');
  const chains = colors.map((_, i) => `[${i}:v]${art[i]}[v${i}]`).join(';');
  const joined = colors.map((_, i) => `[v${i}]`).join('');
  args.push(
    '-filter_complex',
    `${chains};${joined}concat=n=${colors.length}:v=1:a=0[v];[${colors.length}:a]volume=0.7[a]`,
    '-map', '[v]', '-map', '[a]', '-t', '8',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '28', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '96k', out
  );
  sh(args);
}

async function main() {
  fs.mkdirSync(TMP, { recursive: true });
  const matchPath = path.join(TMP, 'match.mp4');
  const refPath = path.join(TMP, 'reference.mp4');
  console.log('Generating synthetic football footage…');
  makeMatchClip(matchPath);
  makeCuttyReference(refPath);

  const src = await upload(matchPath);
  const ref = await upload(refPath);
  SOURCE_ID = src.id;

  console.log('\nAnalysis + plan (9:16 · 720)');
  const { res: aRes, data: a } = await postJson('/api/sports/analyze', {
    source: src.id,
    reference: ref.id,
    force: true,
    options: {
      targetDuration: 10, aspect: '9:16', res: '720', fps: 30,
      replayCount: 1, freeze: true, overlay: 'circle', transition: 'fade',
      title: 'MATCH HIGHLIGHTS', subtitle: 'sports e2e',
    },
  });
  ok(aRes.ok, `analysis returned ${aRes.status}`);
  if (!aRes.ok) {
    console.log(a);
    throw new Error('analysis failed');
  }
  ok(a.reference && a.reference.cutCount >= 2, `reference cuts detected (${a.reference?.cutCount})`);
  ok(Array.isArray(a.footage.highlights) && a.footage.highlights.length >= 1, `highlights found (${a.footage.highlights?.length})`);
  ok(!!a.footage.highlights[0]?.track?.length, 'highlight has a tracking path');
  ok(a.plan.aspect === '9:16' && a.plan.box.w === 720 && a.plan.box.h === 1280, 'plan box is 720×1280');
  ok(Math.abs(a.plan.duration - 10) <= 2, `plan duration near target (${a.plan.duration}s)`);
  ok(a.plan.segments.some((s) => s.kind === 'title') && a.plan.segments.some((s) => s.kind === 'clip'), 'timeline has title + clip');
  ok(Array.isArray(a.plan.audio.sfx) && a.plan.audio.sfx.length >= 1, `plan has ${a.plan.audio.sfx?.length} SFX cue(s)`);
  ok(a.plan.beat && a.plan.beat.unit > 0, `beat grid unit ${a.plan.beat?.unit}s`);

  console.log('\nWaveform');
  const wf = await fetch(`${BASE}/api/sports/waveform/${src.id}`);
  const wfBuf = Buffer.from(await wf.arrayBuffer());
  ok(wf.ok && wfBuf.slice(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])), 'waveform is a PNG');

  console.log('\nRender 9:16 · 720p');
  const job = await render(a.plan);
  ok(job.status === 'done', `render finished (${job.status})`);
  if (job.status !== 'done') {
    console.log(job.error, job.log?.slice(-8));
    throw new Error('render failed');
  }
  const out = job.result.output;
  const info = await probe(out);
  ok(info.video?.width === 720 && info.video?.height === 1280, `output is 720×1280 (${info.video?.width}×${info.video?.height})`);
  ok(Math.abs(info.duration - a.plan.duration) <= 0.8, `A/V duration matches plan (${info.duration}s vs ${a.plan.duration}s)`);
  ok(!!info.audio, 'audio stream present');

  const ln = spawnSync(FFMPEG, ['-hide_banner', '-nostdin', '-i', out, '-vn', '-af', 'loudnorm=print_format=json', '-f', 'null', '-'], { encoding: 'utf8' });
  const m = String(ln.stderr || '').match(/"input_i"\s*:\s*"(-?\d+\.?\d*)"/);
  const lufs = m ? Number(m[1]) : null;
  ok(lufs == null || (lufs > -19 && lufs < -10), `loudness within publishable range (${lufs ?? 'n/a'} LUFS)`);

  const man = await (await fetch(`${BASE}/api/manifest/${job.id}`)).json();
  ok(man.sources?.some((s) => s.role === 'plan-sfx'), 'manifest records plan SFX');
  ok(man.sources?.some((s) => s.role === 'source' && s.sha256?.length === 64), 'manifest hashes the source');

  console.log('\nAspect rebuilds');
  for (const [aspect, w, h] of [['16:9', 1280, 720], ['1:1', 720, 720]]) {
    const { res: r, data: p } = await postJson('/api/sports/plan', {
      source: src.id, reference: ref.id,
      options: { targetDuration: 8, aspect, res: '720', replayCount: 0, freeze: false, overlay: 'none' },
    });
    ok(r.ok && p.plan.box.w === w && p.plan.box.h === h && p.plan.aspect === aspect, `${aspect} plan is ${w}×${h}`);
  }

  console.log('\nH.265 preview (1:1)');
  const { data: h265Plan } = await postJson('/api/sports/plan', {
    source: src.id, reference: ref.id,
    options: { targetDuration: 5, aspect: '1:1', res: '720', replayCount: 0, freeze: false, codec: 'h265' },
  });
  const hevcJob = await render(h265Plan.plan, { preview: true });
  if (hevcJob.status === 'done') {
    const hInfo = await probe(hevcJob.result.output);
    ok(hevcJob.result.codec === 'h265', `H.265 codec reported (${hevcJob.result.codec})`);
    ok(hInfo.video?.codec === 'hevc' || hInfo.video?.codec === 'h265', `HEVC stream present (${hInfo.video?.codec})`);
  } else {
    ok(false, `H.265 preview failed: ${hevcJob.error}`);
  }

  console.log('\nH.264 square preview');
  const { data: sqPlan } = await postJson('/api/sports/plan', {
    source: src.id, reference: ref.id,
    options: { targetDuration: 5, aspect: '1:1', res: '720', replayCount: 0, freeze: true },
  });
  const sqJob = await render(sqPlan.plan, { preview: true });
  ok(
    sqJob.status === 'done' && sqJob.result.width === sqJob.result.height,
    `square preview is ${sqJob.result?.width}×${sqJob.result?.height}`
  );

  console.log('\nEdited timeline preview (split · retime · overlay text)');
  const edited = structuredClone(a.plan);
  const clipIdx = edited.segments.findIndex((s) => s.kind === 'clip');
  ok(clipIdx >= 0, 'plan has a clip to edit');
  if (clipIdx >= 0) {
    const clip = edited.segments[clipIdx];
    const half = Math.max(0.6, Math.round((clip.srcDur / 2) * 1000) / 1000);
    const firstDur = Math.max(1, Math.round((half / clip.speed) * 1000) / 1000);
    const restSrc = Math.max(0.6, Math.round((clip.srcDur - half) * 1000) / 1000);
    const secondDur = Math.round((restSrc / 0.5) * 1000) / 1000;
    const first = {
      ...clip, srcDur: half, duration: firstDur, text: 'E2E EDIT',
      overlay: 'box', transition: 'flash',
    };
    if (Array.isArray(first.track)) {
      first.track = first.track.map((p) => ({ ...p, x: Math.min(0.95, p.x + 0.05) }));
    }
    const second = {
      ...clip, id: `${clip.id}-b`, srcStart: clip.srcStart + half,
      srcDur: restSrc, speed: 0.5, duration: secondDur,
      overlay: 'arrow', transition: 'cut',
    };
    edited.segments.splice(clipIdx, 1, first, second);
    const editedJob = await render(edited, { preview: true });
    ok(editedJob.status === 'done', `edited plan rendered (${editedJob.status})`);
    if (editedJob.status === 'done') {
      const eInfo = await probe(editedJob.result.output);
      ok(editedJob.result.segments === edited.segments.length, `edit kept ${editedJob.result.segments} segments`);
      ok(
        Math.abs(eInfo.duration - editedJob.result.duration) <= 0.8,
        `edited A/V duration matches plan (${eInfo.duration}s vs ${editedJob.result.duration}s)`
      );
      ok(eInfo.video?.width === 360 && eInfo.video?.height === 640, `edited preview is ${eInfo.video?.width}×${eInfo.video?.height}`);
    }
  }

  console.log(`\n${failed ? `${failed} check(s) failed` : 'All sports checks passed'}`);
  process.exitCode = failed ? 1 : 0;
}

main().catch((e) => {
  console.error('\nSports e2e failed:', e.message);
  process.exitCode = 1;
});
