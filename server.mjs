import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';
import { probe, capabilities } from './lib/ffmpeg.mjs';
import { renderJob, describeCapabilities, qcVideo, cuesToSubs, scriptToCues, DURATION_MIN, DURATION_MAX } from './lib/pipeline.mjs';
import { ensureBeds, listBeds, bedPath } from './lib/beds.mjs';
import { analyzeSportsReference } from './lib/sports/profile.mjs';
import { analyzeFootball } from './lib/sports/footage.mjs';
import { buildSportsPlan } from './lib/sports/plan.mjs';
import { loadAnalysis, saveAnalysis } from './lib/sports/cache.mjs';
import { ensureSportsSfx } from './lib/sports/sfx.mjs';
import {
  addAsset, listAssets, updateAsset, removeAsset, getAsset, assetPath,
  CATEGORIES, LICENCES, assetStats,
} from './lib/library.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(__dirname, 'public');
const DATA = path.join(__dirname, 'data');
const UPLOADS = path.join(DATA, 'uploads');
const RENDERS = path.join(DATA, 'renders');
const WORK = path.join(DATA, 'work');
const JOBS_FILE = path.join(DATA, 'jobs.json');
const UPLOADS_FILE = path.join(DATA, 'uploads.json');

for (const d of [DATA, UPLOADS, RENDERS, WORK]) fs.mkdirSync(d, { recursive: true });

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '0.0.0.0';

const MAX_UPLOAD = 2 * 1024 * 1024 * 1024;
const VALID_TYPES = ['standardize', 'text2video', 'image2video', 'toon', 'stylematch', 'thumbnail', 'sports'];
const VALID_LICENSES = ['own', 'cc0', 'cc-by', 'licensed', 'public-domain'];

const VIDEO_EXT = new Set(['.mp4', '.mov', '.m4v', '.webm', '.mkv', '.avi', '.3gp']);
const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp', '.bmp', '.heic']);
const AUDIO_EXT = new Set(['.mp3', '.m4a', '.aac', '.wav', '.ogg', '.opus', '.flac']);

/* ------------------------------------------------------------------ */
/* Persistence                                                         */
/* ------------------------------------------------------------------ */
const uploads = loadJson(UPLOADS_FILE, {});
const jobs = loadJson(JOBS_FILE, {});

function loadJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
let saveTimer = null;
function persist() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    fs.writeFile(JOBS_FILE, JSON.stringify(jobs, null, 2), () => {});
    fs.writeFile(UPLOADS_FILE, JSON.stringify(uploads, null, 2), () => {});
  }, 150);
}

// A restart cannot resume an ffmpeg process that was killed with the server.
// Mark those jobs clearly instead of leaving a permanent "running" spinner.
let recovered = 0;
for (const job of Object.values(jobs)) {
  if (job.status === 'running') {
    job.status = 'error';
    job.error = 'Interrupted by a server restart. Create the render again.';
    job.message = 'Interrupted';
    job.endedAt = job.endedAt || Date.now();
    recovered++;
  }
}
if (recovered) persist();

/* ------------------------------------------------------------------ */
/* HTTP helpers                                                        */
/* ------------------------------------------------------------------ */
function sendJson(res, code, body) {
  const data = JSON.stringify(body);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(data),
    'cache-control': 'no-store',
  });
  res.end(data);
}

function fail(res, code, message, extra = {}) {
  sendJson(res, code, { error: message, ...extra });
}

async function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('Body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req, limit = 2 << 20) {
  const buf = await readBody(req, limit);
  if (!buf.length) return {};
  return JSON.parse(buf.toString('utf8'));
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.flac': 'audio/flac',
  '.ico': 'image/x-icon',
};

function serveFile(req, res, file, { download = null } = {}) {
  let st;
  try { st = fs.statSync(file); } catch { return fail(res, 404, 'Not found'); }
  if (!st.isFile()) return fail(res, 404, 'Not found');

  const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
  const headers = {
    'content-type': type,
    'accept-ranges': 'bytes',
    'cache-control': 'no-cache',
  };
  if (download) headers['content-disposition'] = `attachment; filename="${download.replace(/"/g, '')}"`;

  const range = req.headers.range;
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    if (m) {
      const start = m[1] ? Number(m[1]) : 0;
      const end = m[2] ? Math.min(Number(m[2]), st.size - 1) : st.size - 1;
      if (start >= st.size || start > end) {
        res.writeHead(416, { 'content-range': `bytes */${st.size}` });
        return res.end();
      }
      res.writeHead(206, {
        ...headers,
        'content-range': `bytes ${start}-${end}/${st.size}`,
        'content-length': end - start + 1,
      });
      return fs.createReadStream(file, { start, end }).pipe(res);
    }
  }
  res.writeHead(200, { ...headers, 'content-length': st.size });
  fs.createReadStream(file).pipe(res);
}

function extOf(name) {
  return path.extname(String(name || '').toLowerCase());
}

function kindOf(name) {
  const e = extOf(name);
  if (VIDEO_EXT.has(e)) return 'video';
  if (IMAGE_EXT.has(e)) return 'image';
  if (AUDIO_EXT.has(e)) return 'audio';
  return 'other';
}

function id() {
  return randomUUID().replace(/-/g, '').slice(0, 16);
}

function resolveInput(uid) {
  if (typeof uid !== 'string') return null;
  if (uid.startsWith('bed:')) {
    const p = bedPath(uid.slice(4));
    return fs.existsSync(p) ? p : null;
  }
  if (uid.startsWith('lib:')) {
    const key = uid.slice(4);
    if (key.startsWith('bed:')) {
      const p = bedPath(key.slice(4));
      return fs.existsSync(p) ? p : null;
    }
    return assetPath(key);
  }
  return uploads[uid]?.path || null;
}

function inputName(uid) {
  if (typeof uid !== 'string') return null;
  if (uid.startsWith('lib:')) return getAsset(uid.slice(4))?.name || uid.slice(4);
  if (uid.startsWith('bed:')) return uid.slice(4);
  return uploads[uid]?.name || null;
}

function inputLicence(uid) {
  if (typeof uid !== 'string') return null;
  if (uid.startsWith('lib:')) return getAsset(uid.slice(4))?.licence || null;
  if (uid.startsWith('bed:')) return 'cc0';
  return uploads[uid]?.licence || null;
}

async function sha256(file) {
  return new Promise((resolve) => {
    const h = createHash('sha256');
    const s = fs.createReadStream(file);
    s.on('data', (d) => h.update(d));
    s.on('end', () => resolve(h.digest('hex')));
    s.on('error', () => resolve(null));
  });
}

/* ------------------------------------------------------------------ */
/* Job queue                                                           */
/* ------------------------------------------------------------------ */
let running = false;

function publicJob(job) {
  return {
    id: job.id,
    type: job.type,
    title: job.title,
    status: job.status,
    progress: job.progress,
    message: job.message,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    endedAt: job.endedAt,
    error: job.error,
    options: job.options,
    inputs: job.inputs,
    rights: job.rights,
    result: job.result,
    log: job.log.slice(-12),
  };
}

async function pump() {
  if (running) return;
  running = true;
  try {
    for (;;) {
      const next = Object.values(jobs)
        .filter((j) => j.status === 'queued')
        .sort((a, b) => a.createdAt - b.createdAt)[0];
      if (!next) break;
      await execute(next);
    }
  } finally {
    running = false;
  }
}

async function execute(job) {
  job.status = 'running';
  job.startedAt = Date.now();
  job.progress = 0;
  job.message = 'Starting';
  job.log = [];
  persist();

  // Make sure any referenced music bed exists before the render needs it.
  await ensureBeds().catch(() => {});
  await ensureSportsSfx().catch(() => {});

  const tmp = path.join(WORK, job.id);
  fs.mkdirSync(tmp, { recursive: true });

  const ctx = {
    caps: await capabilities(),
    tmp,
    outDir: RENDERS,
    input: (uid) => {
      const p = resolveInput(uid);
      if (!p) throw new Error(`Unknown input: ${uid}`);
      return p;
    },
    progress: (p, message) => {
      job.progress = Math.max(job.progress, Math.min(0.999, p));
      if (message) job.message = message;
      persist();
    },
    log: (line) => {
      job.log.push(String(line));
      if (job.log.length > 200) job.log.shift();
      persist();
    },
  };

  try {
    const result = await renderJob(job, ctx);
    job.result = result;
    job.progress = 1;
    job.message = 'Writing rights manifest';
    job.endedAt = Date.now();

    // Provenance sidecar: who authorised this render, and hashes of the inputs.
    const sourceRefs = [];
    for (const [role, value] of Object.entries(job.inputs)) {
      for (const uid of (Array.isArray(value) ? value : [value]).filter(Boolean)) {
        sourceRefs.push({ role, uid });
      }
    }
    for (const cue of Array.isArray(job.options?.sfx) ? job.options.sfx : []) {
      if (cue?.id) sourceRefs.push({ role: 'sfx', uid: cue.id });
    }
    for (const cue of Array.isArray(job.options?.plan?.audio?.sfx) ? job.options.plan.audio.sfx : []) {
      if (cue?.id) sourceRefs.push({ role: 'plan-sfx', uid: cue.id });
    }

    const manifest = {
      render: path.basename(result.output),
      createdAt: new Date().toISOString(),
      jobId: job.id,
      type: job.type,
      rights: job.rights,
      sources: await Promise.all(
        sourceRefs.map(async ({ role, uid }) => {
          const p = resolveInput(uid);
          return {
            role,
            name: inputName(uid),
            licence: inputLicence(uid),
            sha256: p ? await sha256(p) : null,
          };
        })
      ),
      note: 'This manifest records the rights declaration supplied by the operator. It is not a legal licence.',
    };
    try {
      await fsp.writeFile(
        path.join(RENDERS, `${job.id}.rights.json`),
        JSON.stringify(manifest, null, 2)
      );
    } catch (e) {
      job.log.push(`Manifest not written: ${e.message}`);
    }
    job.status = 'done';
    job.message = 'Done';
  } catch (err) {
    job.status = 'error';
    job.error = String(err?.message || err).slice(-4000);
    job.endedAt = Date.now();
    job.message = 'Failed';
    console.error(`[job ${job.id}]`, job.error);
  } finally {
    persist();
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

/* ------------------------------------------------------------------ */
/* Sports analysis                                                     */
/* ------------------------------------------------------------------ */
function compactReference(r) {
  if (!r) return null;
  return {
    duration: r.duration,
    width: r.width,
    height: r.height,
    fps: r.fps,
    aspect: r.aspect,
    cuts: r.cuts,
    cutCount: r.cutCount,
    avgShot: r.avgShot,
    shotsPerMinute: r.shotsPerMinute,
    loudness: r.loudness,
    colour: r.colour,
    notes: r.notes,
    sports: r.sports,
    analysedAt: r.analysedAt,
  };
}

function compactFootage(f) {
  if (!f) return null;
  return {
    duration: f.duration,
    width: f.width,
    height: f.height,
    fps: f.fps,
    aspect: f.aspect,
    cuts: f.cuts,
    cutCount: f.cutCount,
    avgShot: f.avgShot,
    loudness: f.loudness,
    colour: f.colour,
    highlights: f.highlights,
    mainTrack: f.mainTrack,
    notes: f.notes,
    sports: f.sports,
    analysedAt: f.analysedAt,
  };
}

async function getSportsPair({ sourceId, referenceId = null, force = false }) {
  const src = uploads[sourceId];
  if (!src) throw Object.assign(new Error('Unknown source video'), { status: 400 });
  if (src.kind !== 'video') throw Object.assign(new Error('source must be a video'), { status: 400 });
  const ref = referenceId ? uploads[referenceId] : null;
  if (referenceId && (!ref || ref.kind !== 'video')) {
    throw Object.assign(new Error('reference must be a video'), { status: 400 });
  }

  const refKey = referenceId || 'none';
  let reference = !force && referenceId ? await loadAnalysis('ref', referenceId) : null;
  let footage = !force ? await loadAnalysis('foot', `${sourceId}_${refKey}`) : null;
  const cached = { reference: !!reference, footage: !!footage };

  if (!reference && ref) {
    console.log(`sports: analysing reference ${referenceId}`);
    reference = await analyzeSportsReference(ref.path);
    await saveAnalysis('ref', referenceId, reference);
  }
  if (!footage) {
    console.log(`sports: analysing footage ${sourceId}`);
    footage = await analyzeFootball(src.path, reference);
    await saveAnalysis('foot', `${sourceId}_${refKey}`, footage);
  }
  return { reference, footage, cached };
}

async function sportsWaveform(file, id) {
  const out = path.join(DATA, 'sports', `waveform_${String(id).replace(/[^a-zA-Z0-9_-]/g, '')}.png`);
  if (fs.existsSync(out) && fs.statSync(out).size > 500) return out;
  await fsp.mkdir(path.dirname(out), { recursive: true });
  const { run, probe } = await import('./lib/ffmpeg.mjs');
  try {
    const info = await probe(file);
    if (!info.audio) throw new Error('no audio stream');
    await run([
      '-i', file,
      '-filter_complex', 'showwavespic=s=1400x260:colors=#7CF7C8|#8B7CF6:split_channels=0',
      '-frames:v', '1', '-y', out,
    ]);
  } catch {
    await run([
      '-f', 'lavfi', '-i', 'color=c=#0b1118:s=1400x260',
      '-vf', 'drawbox=x=0:y=128:w=1400:h=2:color=#3a4a58@0.7:t=fill',
      '-frames:v', '1', '-y', out,
    ]);
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* API                                                                 */
/* ------------------------------------------------------------------ */
async function handleApi(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean); // ['api', ...]

  // --- capabilities ---
  if (parts[1] === 'capabilities' && req.method === 'GET') {
    return sendJson(res, 200, {
      ...(await describeCapabilities()),
      music: listBeds(),
      library: listAssets(),
      libraryStats: assetStats(),
      libraryMeta: { categories: CATEGORIES, licences: LICENCES },
      limits: {
        maxUploadMb: Math.round(MAX_UPLOAD / (1024 * 1024)),
        minDurationSec: DURATION_MIN,
        maxDurationSec: DURATION_MAX,
      },
    });
  }

  /* ---------------- sound bank / library ---------------- */
  if (parts[1] === 'library' && parts.length === 2 && req.method === 'GET') {
    return sendJson(res, 200, {
      assets: listAssets(),
      stats: assetStats(),
      categories: CATEGORIES,
      licences: LICENCES,
    });
  }

  if (parts[1] === 'library' && parts.length === 2 && req.method === 'POST') {
    const type = String(req.headers['content-type'] || '');
    let tmpFile = null;
    let meta = {};

    try {
      if (type.includes('application/json')) {
        const body = await readJson(req);
        const src = uploads[body.uploadId];
        if (!src) return fail(res, 400, 'Unknown uploadId');
        if (src.kind !== 'audio') return fail(res, 400, 'Only audio can be added to the sound bank');
        tmpFile = path.join(UPLOADS, `libtmp-${id()}${extOf(src.name)}`);
        await fsp.copyFile(src.path, tmpFile);
        meta = body;
      } else {
        const q = url.searchParams;
        const name = String(q.get('name') || req.headers['x-filename'] || 'sound.mp3');
        if (!AUDIO_EXT.has(extOf(name))) return fail(res, 415, 'Sound bank accepts audio files only');
        tmpFile = path.join(UPLOADS, `libtmp-${id()}${extOf(name)}`);
        let size = 0;
        const ws = fs.createWriteStream(tmpFile);
        await new Promise((resolve, reject) => {
          req.on('data', (c) => {
            size += c.length;
            if (size > MAX_UPLOAD) { req.destroy(); reject(new Error('File too large')); }
          });
          req.pipe(ws);
          ws.on('finish', resolve);
          ws.on('error', reject);
          req.on('error', reject);
        });
        meta = {
          name,
          category: q.get('category') || 'music',
          licence: q.get('licence') || 'own',
          tags: q.get('tags') || '',
          notes: q.get('notes') || '',
        };
      }

      const asset = await addAsset({
        tmpFile,
        name: meta.name,
        category: meta.category,
        licence: meta.licence,
        tags: meta.tags,
        notes: meta.notes,
      });
      tmpFile = null;
      return sendJson(res, 201, { asset, stats: assetStats() });
    } catch (e) {
      if (tmpFile) fs.rm(tmpFile, { force: true }, () => {});
      return fail(res, 400, e.message);
    }
  }

  if (parts[1] === 'library' && parts[2] && parts[3] === 'audio' && req.method === 'GET') {
    const p = assetPath(parts[2]);
    if (!p) return fail(res, 404, 'No such sound');
    return serveFile(req, res, p);
  }

  if (parts[1] === 'library' && parts[2] && parts.length === 3) {
    if (req.method === 'PATCH' || req.method === 'PUT') {
      let body;
      try { body = await readJson(req); } catch (e) { return fail(res, 400, `Bad JSON: ${e.message}`); }
      try {
        const asset = updateAsset(parts[2], body);
        return sendJson(res, 200, { asset, stats: assetStats() });
      } catch (e) {
        return fail(res, 400, e.message);
      }
    }
    if (req.method === 'DELETE') {
      try {
        removeAsset(parts[2]);
        return sendJson(res, 200, { deleted: true, stats: assetStats() });
      } catch (e) {
        return fail(res, 400, e.message);
      }
    }
  }

  // --- upload (raw body, filename in header/query) ---
  if (parts[1] === 'upload' && req.method === 'POST') {
    const name = String(url.searchParams.get('name') || req.headers['x-filename'] || 'upload.bin');
    const kind = kindOf(name);
    if (kind === 'other') return fail(res, 415, `Unsupported file type: ${extOf(name) || 'unknown'}`);
    const uid = id();
    const file = path.join(UPLOADS, `${uid}${extOf(name)}`);
    const ws = fs.createWriteStream(file);
    let size = 0;
    try {
      await new Promise((resolve, reject) => {
        req.on('data', (c) => { size += c.length; if (size > MAX_UPLOAD) { req.destroy(); reject(new Error('File too large')); } });
        req.pipe(ws);
        ws.on('finish', resolve);
        ws.on('error', reject);
        req.on('error', reject);
      });
    } catch (e) {
      fs.rm(file, { force: true }, () => {});
      return fail(res, 413, e.message);
    }

    const rec = { id: uid, name: path.basename(name), path: file, size, kind, createdAt: Date.now() };
    if (kind === 'video' || kind === 'audio') {
      try { rec.probe = await probe(file); } catch {}
    }
    uploads[uid] = rec;
    persist();
    return sendJson(res, 201, { ...rec, path: undefined });
  }

  // --- jobs ---
  if (parts[1] === 'jobs' && parts.length === 2 && req.method === 'GET') {
    const list = Object.values(jobs).sort((a, b) => b.createdAt - a.createdAt).map(publicJob);
    return sendJson(res, 200, { jobs: list });
  }

  if (parts[1] === 'jobs' && parts.length === 2 && req.method === 'POST') {
    let body;
    // Sports timelines can carry hundreds of tracking keys; give them room.
    try { body = await readJson(req, 8 << 20); } catch (e) { return fail(res, 400, `Bad JSON: ${e.message}`); }
    const { type, options = {}, inputs = {}, title, rights } = body;

    if (!VALID_TYPES.includes(type)) return fail(res, 400, `Unknown job type: ${type}`);

    // Rights gate. No declaration, no render.
    if (!rights || !rights.attested) {
      return fail(res, 403, 'Rights declaration required before rendering.', {
        code: 'RIGHTS_REQUIRED',
        hint: 'Confirm you own or are licensed to use every input file.',
      });
    }
    if (!VALID_LICENSES.includes(rights.license)) {
      return fail(res, 400, `Licence must be one of: ${VALID_LICENSES.join(', ')}`);
    }

    // Validate referenced inputs exist and have the right kind.
    const need = {
      standardize: { source: 'video' },
      toon: { source: 'video' },
      stylematch: { source: 'video', reference: 'video' },
      sports: { source: 'video' },
      thumbnail: { source: 'video' },
      image2video: {},
      text2video: {},
    }[type];

    for (const [role, kind] of Object.entries(need || {})) {
      const uid = inputs[role];
      if (!uid) return fail(res, 400, `Missing required input: ${role}`);
      if (!uploads[uid]) return fail(res, 400, `Unknown upload for ${role}`);
      if (uploads[uid].kind !== kind) return fail(res, 400, `${role} must be a ${kind} file`);
    }

    // Music, voiceover and logo may be an upload, a generated bed or a bank sound.
    for (const role of ['music', 'voiceover', 'logo']) {
      if (inputs[role] && !resolveInput(inputs[role])) {
        return fail(res, 400, `Unknown or missing ${role} file`);
      }
    }
    if (Array.isArray(options.sfx)) {
      for (const cue of options.sfx.slice(0, 8)) {
        if (!cue || !cue.id) continue;
        if (!resolveInput(cue.id)) return fail(res, 400, `Unknown SFX sound: ${cue.id}`);
      }
    }
    if (options.cues != null) {
      if (!Array.isArray(options.cues)) return fail(res, 400, 'cues must be an array');
      const cues = options.cues
        .slice(0, 2000)
        .map((c) => ({
          start: Number(c?.start),
          end: Number(c?.end),
          text: String(c?.text || '').slice(0, 500),
        }))
        .filter((c) => Number.isFinite(c.start) && Number.isFinite(c.end) && c.end > c.start && c.text.trim());
      if (!cues.length) return fail(res, 400, 'No valid caption cues');
      options.cues = cues;
    }

    // Duration guard: 5 seconds to 120 minutes, on every recipe that takes one.
    for (const key of ['duration', 'targetDuration']) {
      const v = options[key];
      if (v == null || v === '') continue;
      const n = Number(v);
      if (!Number.isFinite(n) || n < DURATION_MIN || n > DURATION_MAX) {
        return fail(res, 400, `Length must be between ${DURATION_MIN}s and ${DURATION_MAX}s (120 minutes)`, {
          code: 'DURATION_RANGE',
          min: DURATION_MIN,
          max: DURATION_MAX,
        });
      }
    }
    if (options.trimStart != null && options.trimStart !== '') {
      const n = Number(options.trimStart);
      if (!Number.isFinite(n) || n < 0) return fail(res, 400, 'trimStart must be zero or more seconds');
    }

    if (type === 'sports') {
      if (inputs.reference) {
        if (!uploads[inputs.reference] || uploads[inputs.reference].kind !== 'video') {
          return fail(res, 400, 'reference must be a video file');
        }
      }
      const plan = options.plan;
      if (!plan || typeof plan !== 'object' || !Array.isArray(plan.segments) || !plan.segments.length) {
        return fail(res, 400, 'A sports edit plan is required', { code: 'PLAN_REQUIRED' });
      }
      if (plan.segments.length > 220) return fail(res, 400, 'Timeline is limited to 220 segments');
      const kinds = new Set(['title', 'clip', 'replay', 'freeze', 'outro']);
      for (const s of plan.segments) {
        if (!s || !kinds.has(s.kind)) return fail(res, 400, 'Invalid timeline segment kind');
        const d = Number(s.duration);
        if (!Number.isFinite(d) || d < 0.05 || d > 600) return fail(res, 400, 'Timeline segment duration is out of range');
        if (s.kind === 'clip' || s.kind === 'replay') {
          const st = Number(s.srcStart);
          const sd = Number(s.srcDur);
          if (!Number.isFinite(st) || st < 0 || !Number.isFinite(sd) || sd <= 0) {
            return fail(res, 400, 'Timeline source range is invalid');
          }
        }
        if (s.text != null) s.text = String(s.text).slice(0, 300);
        if (s.subtext != null) s.subtext = String(s.subtext).slice(0, 300);
        if (Array.isArray(s.track)) s.track = s.track.slice(0, 120);
      }
      const planDur = plan.segments.reduce((n, s) => n + (Number(s.duration) || 0), 0);
      if (planDur < DURATION_MIN || planDur > DURATION_MAX) {
        return fail(res, 400, `Timeline length must be between ${DURATION_MIN}s and ${DURATION_MAX}s`, {
          code: 'DURATION_RANGE', min: DURATION_MIN, max: DURATION_MAX,
        });
      }
      plan.duration = Math.round(planDur * 100) / 100;
      options.plan = plan;
      const cues = plan.audio?.sfx;
      if (Array.isArray(cues)) {
        await ensureSportsSfx().catch(() => {});
        for (const cue of cues.slice(0, 24)) {
          if (cue?.id && !resolveInput(cue.id)) return fail(res, 400, `Unknown timeline sound: ${cue.id}`);
        }
        plan.audio.sfx = cues.slice(0, 24);
      }
    }

    if (type === 'image2video') {
      const imgs = Array.isArray(inputs.images) ? inputs.images : [];
      if (!imgs.length) return fail(res, 400, 'Add at least one image');
      if (imgs.length > 600) return fail(res, 400, 'Up to 600 images per render');
      if (imgs.some((u) => !uploads[u] || uploads[u].kind !== 'image')) {
        return fail(res, 400, 'One or more images are missing or invalid');
      }
    }
    if (type === 'text2video' && !String(options.script || '').trim()) {
      return fail(res, 400, 'A script is required for text to video');
    }
    if (type === 'thumbnail' && !String(options.headline || title || '').trim()) {
      return fail(res, 400, 'A thumbnail headline is required');
    }

    const job = {
      id: id(),
      type,
      title: String(title || defaultTitle(type)).slice(0, 120),
      status: 'queued',
      progress: 0,
      message: 'Queued',
      createdAt: Date.now(),
      options,
      inputs,
      rights: {
        attested: true,
        license: rights.license,
        holder: String(rights.holder || '').slice(0, 200),
        notes: String(rights.notes || '').slice(0, 2000),
        attestedAt: new Date().toISOString(),
      },
      log: [],
      result: null,
      error: null,
    };
    jobs[job.id] = job;
    persist();
    pump();
    return sendJson(res, 201, publicJob(job));
  }

  // --- subtitles, QC and publish kit (must precede the generic job route) ---
  if (parts[1] === 'jobs' && parts[2] && parts[3] === 'subs' && req.method === 'GET') {
    const job = jobs[parts[2]];
    if (!job || !job.result) return fail(res, 404, 'No finished render');
    const format = String(url.searchParams.get('format') || 'srt').toLowerCase();
    if (!['srt', 'vtt', 'ass'].includes(format)) {
      return fail(res, 400, 'format must be srt, vtt or ass');
    }
    let cues = Array.isArray(job.result.cues) ? job.result.cues : [];
    if (!cues.length) {
      const script = job.options?.script || job.options?.captions || '';
      const dur = Number(job.result.duration || job.options?.duration || 0);
      if (script && dur > 0) cues = scriptToCues(script, dur);
    }
    if (!cues.length) return fail(res, 404, 'This render has no caption cues');
    const body = cuesToSubs(cues, format);
    const safe = (job.title || job.type).replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-') || 'captions';
    res.writeHead(200, {
      'content-type': 'text/plain; charset=utf-8',
      'content-length': Buffer.byteLength(body),
      'content-disposition': `attachment; filename="${safe}.${format}"`,
      'cache-control': 'no-store',
    });
    return res.end(body);
  }

  if (parts[1] === 'jobs' && parts[2] && parts[3] === 'qc' && req.method === 'GET') {
    const job = jobs[parts[2]];
    if (!job || !job.result) return fail(res, 404, 'No finished render');
    if (job.result.kind === 'thumbnail') return fail(res, 400, 'QC applies to video renders only');
    if (!job.qc) job.qc = await qcVideo(job.result.output);
    return sendJson(res, 200, job.qc);
  }

  if (parts[1] === 'jobs' && parts[2] && parts[3] === 'package' && req.method === 'GET') {
    const job = jobs[parts[2]];
    if (!job || !job.result) return fail(res, 404, 'No finished render');
    return sendJson(res, 200, buildPackage(job));
  }

  if (parts[1] === 'jobs' && parts[2] && parts.length === 3) {
    const job = jobs[parts[2]];
    if (!job) return fail(res, 404, 'No such job');
    if (req.method === 'GET') return sendJson(res, 200, publicJob(job));
    if (req.method === 'DELETE') {
      if (job.status === 'running') return fail(res, 409, 'Cannot delete a running job');
      delete jobs[parts[2]];
      fs.rm(path.join(RENDERS, `${parts[2]}.mp4`), { force: true }, () => {});
      fs.rm(path.join(RENDERS, `${parts[2]}.rights.json`), { force: true }, () => {});
      for (let n = 1; n <= 6; n++) {
        fs.rm(path.join(RENDERS, `${parts[2]}-thumb-${n}.png`), { force: true }, () => {});
      }
      persist();
      return sendJson(res, 200, { deleted: true });
    }
  }

  // --- standalone title / description / hashtag / chapter generator ---
  if (parts[1] === 'metadata' && req.method === 'POST') {
    let body;
    try { body = await readJson(req); } catch (e) { return fail(res, 400, `Bad JSON: ${e.message}`); }
    const script = String(body.script || '').trim();
    const duration = Number(body.duration || 0);
    const cues = Array.isArray(body.cues) ? body.cues : script && duration > 0 ? scriptToCues(script, duration) : [];
    const fake = {
      id: 'metadata',
      type: body.type || 'text2video',
      title: String(body.title || script.split(/\n/)[0] || 'Untitled').slice(0, 120),
      options: { script, aspect: body.aspect || '16:9', duration, tags: body.tags },
      result: { duration, cues },
    };
    return sendJson(res, 200, buildPackage(fake));
  }

  // --- media ---
  if (parts[1] === 'upload' && parts[2] && req.method === 'GET') {
    const u = uploads[parts[2]];
    if (!u) return fail(res, 404, 'No such upload');
    return serveFile(req, res, u.path);
  }

  if (parts[1] === 'render' && parts[2] && req.method === 'GET') {
    const job = jobs[parts[2]];
    if (!job || !job.result) return fail(res, 404, 'No render');
    const file = job.result.output;
    const ext = path.extname(file) || '.mp4';
    const name = `${(job.title || 'render').replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-') || 'render'}${ext}`;
    return serveFile(req, res, file, url.searchParams.has('download') ? { download: name } : {});
  }

  if (parts[1] === 'thumb' && parts[2] && parts[3] && req.method === 'GET') {
    const n = Number(parts[3]);
    if (!Number.isInteger(n) || n < 1 || n > 6) return fail(res, 400, 'Thumbnail index must be 1–6');
    const file = path.join(RENDERS, `${parts[2]}-thumb-${n}.png`);
    const name = `thumbnail-${n}.png`;
    return serveFile(req, res, file, url.searchParams.has('download') ? { download: name } : {});
  }

  if (parts[1] === 'manifest' && parts[2] && req.method === 'GET') {
    return serveFile(req, res, path.join(RENDERS, `${parts[2]}.rights.json`));
  }

  // --- sports reference + footage analysis ---
  if (parts[1] === 'sports' && parts[2] === 'analyze' && req.method === 'POST') {
    let body;
    try { body = await readJson(req); } catch (e) { return fail(res, 400, `Bad JSON: ${e.message}`); }
    const { source, reference = null, options = {}, force = false } = body;
    if (!source) return fail(res, 400, 'source is required');
    try {
      const pair = await getSportsPair({ sourceId: source, referenceId: reference, force: !!force });
      const plan = buildSportsPlan({ reference: pair.reference, footage: pair.footage, options });
      return sendJson(res, 200, {
        reference: compactReference(pair.reference),
        footage: compactFootage(pair.footage),
        plan,
        cached: pair.cached,
      });
    } catch (e) {
      return fail(res, e.status || 500, String(e.message || e));
    }
  }

  if (parts[1] === 'sports' && parts[2] === 'plan' && req.method === 'POST') {
    let body;
    try { body = await readJson(req); } catch (e) { return fail(res, 400, `Bad JSON: ${e.message}`); }
    const { source, reference = null, options = {} } = body;
    if (!source) return fail(res, 400, 'source is required');
    try {
      const pair = await getSportsPair({ sourceId: source, referenceId: reference });
      const plan = buildSportsPlan({ reference: pair.reference, footage: pair.footage, options });
      return sendJson(res, 200, {
        plan,
        reference: compactReference(pair.reference),
        footage: { highlights: pair.footage.highlights, sports: pair.footage.sports, notes: pair.footage.notes },
        cached: pair.cached,
      });
    } catch (e) {
      return fail(res, e.status || 500, String(e.message || e));
    }
  }

  if (parts[1] === 'sports' && parts[2] === 'waveform' && parts[3] && req.method === 'GET') {
    const u = uploads[parts[3]];
    if (!u) return fail(res, 404, 'No such upload');
    if (u.kind !== 'video' && u.kind !== 'audio') return fail(res, 400, 'Waveform needs audio or video');
    try {
      const png = await sportsWaveform(u.path, parts[3]);
      return serveFile(req, res, png);
    } catch (e) {
      return fail(res, 500, `Waveform failed: ${e.message}`);
    }
  }

  // --- analysis of an upload ---
  if (parts[1] === 'analyze' && parts[2] && req.method === 'POST') {
    const u = uploads[parts[2]];
    if (!u) return fail(res, 404, 'No such upload');
    if (u.kind !== 'video') return fail(res, 400, 'Only video can be analysed');
    const { analyzeReference } = await import('./lib/refstyle.mjs');
    return sendJson(res, 200, await analyzeReference(u.path));
  }

  return fail(res, 404, 'Unknown API route');
}

function defaultTitle(type) {
  return {
    standardize: 'Standardised export',
    text2video: 'Text to video',
    image2video: 'Image to video',
    toon: 'Toon restyle',
    stylematch: 'Style match',
    sports: 'Sports edit',
    thumbnail: 'Thumbnail set',
  }[type] || type;
}

/* ------------------------------------------------------------------ */
/* Publish kit (title, description, tags, chapters, subtitle links)    */
/* ------------------------------------------------------------------ */
function fmtTs(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  return h
    ? `${h}:${String(m).padStart(2, '0')}:${String(ss).padStart(2, '0')}`
    : `${m}:${String(ss).padStart(2, '0')}`;
}

const STOPWORDS = new Set(
  'the a an and or but of to in on for with your you my our their is are was were be been it this that these those how what why when where from as at by not no more most very can will just into over under about than then they them we us i'.split(
    ' '
  )
);

function keywordsFrom(text, limit = 18) {
  const counts = new Map();
  for (const w of String(text || '').toLowerCase().match(/[a-z0-9]{3,}/g) || []) {
    if (STOPWORDS.has(w)) continue;
    counts.set(w, (counts.get(w) || 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([w]) => w);
}

function buildChapters(cues, duration) {
  if (!(duration >= 60) || !cues.length) return [];
  const chapters = [];
  for (const c of cues) {
    const at = Math.max(0, Math.floor(c.start));
    const last = chapters.length ? chapters[chapters.length - 1].at : -Infinity;
    if (!chapters.length || at - last >= 10) {
      const label =
        String(c.text || '').replace(/\s+/g, ' ').trim().slice(0, 70) || `Part ${chapters.length + 1}`;
      chapters.push({ at, label });
      if (chapters.length >= 20) break;
    }
  }
  if (!chapters.length) return [];
  if (chapters[0].at > 0) chapters.unshift({ at: 0, label: 'Intro' });
  if (chapters.length < 3) return [];
  return chapters.map((c) => ({
    at: c.at,
    timestamp: fmtTs(c.at),
    label: c.label.replace(/[<>]/g, ''),
  }));
}

function buildPackage(job) {
  const o = job.options || {};
  const r = job.result || {};
  const duration = Math.round(Number(r.duration || o.duration || o.targetDuration || 0) * 100) / 100;
  const script = String(o.script || o.captions || '').trim();
  let cues = Array.isArray(r.cues) ? r.cues : [];
  if (!cues.length && script && duration > 0) cues = scriptToCues(script, duration);

  const chapters = buildChapters(cues, duration);
  const rawTitle = String(job.title || defaultTitle(job.type)).replace(/^[^·]*·\s*/, '').trim();
  const first = (cues[0]?.text || script.split(/\r?\n/)[0] || rawTitle || 'Untitled').trim();
  const title = (rawTitle || first).slice(0, 100);
  const year = new Date().getFullYear();
  const titleOptions = [
    ...new Set(
      [
        title,
        first.replace(/\s+/g, ' ').slice(0, 90),
        `${first.split(/[.!?]/)[0].replace(/\s+/g, ' ').slice(0, 70)} (${year})`,
      ]
        .map((t) => t.trim())
        .filter(Boolean)
    ),
  ].slice(0, 3);

  const keywords = keywordsFrom(`${title} ${script} ${o.tags || ''}`, 18);
  const hashtags = [
    ...new Set([...keywords.slice(0, 6).map((w) => `#${w}`), ...(o.aspect === '9:16' ? ['#shorts'] : [])]),
  ].slice(0, 8);

  const desc = [];
  if (script) desc.push(script.slice(0, 900) + (script.length > 900 ? '…' : ''));
  if (chapters.length) {
    desc.push('', 'Chapters:', ...chapters.map((c) => `${c.timestamp} ${c.label}`));
  }
  desc.push(
    '',
    `Made with Restyle Studio. Rights declaration: ${job.rights?.license || 'not recorded'}.`,
    hashtags.join(' ')
  );

  const id = job.id;
  return {
    jobId: id,
    type: job.type,
    title,
    titleOptions,
    description: desc.join('\n').trim(),
    tags: keywords,
    hashtags,
    chapters,
    duration,
    durationText: fmtTs(duration),
    subtitles:
      id === 'metadata' || !cues.length
        ? null
        : {
            srt: `/api/jobs/${id}/subs?format=srt`,
            vtt: `/api/jobs/${id}/subs?format=vtt`,
            ass: `/api/jobs/${id}/subs?format=ass`,
          },
    thumbnails: (r.thumbs || []).map((t) => ({
      ...t,
      download: `/api/thumb/${id}/${t.n}?download`,
    })),
    qcUrl: id === 'metadata' ? null : `/api/jobs/${id}/qc`,
    kind: r.kind || 'video',
  };
}

/* ------------------------------------------------------------------ */
/* Server                                                              */
/* ------------------------------------------------------------------ */
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  try {
    if (url.pathname.startsWith('/api/')) {
      res.setHeader('access-control-allow-origin', '*');
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { 'access-control-allow-headers': 'content-type,x-filename', 'access-control-allow-methods': 'GET,POST,PATCH,DELETE,OPTIONS' });
        return res.end();
      }
      return await handleApi(req, res, url);
    }

    // static
    let rel = url.pathname === '/' ? '/index.html' : url.pathname;
    const file = path.normalize(path.join(PUBLIC, decodeURIComponent(rel)));
    if (!file.startsWith(PUBLIC)) return fail(res, 403, 'Forbidden');
    return serveFile(req, res, file);
  } catch (err) {
    console.error(err);
    if (!res.headersSent) fail(res, 500, String(err?.message || err));
    else res.end();
  }
});

server.listen(PORT, HOST, async () => {
  const caps = await capabilities();
  const urls = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const n of list || []) {
      if (n.family === 'IPv4' && !n.internal) urls.push({ name: n.address.startsWith('172.16.') ? 'vpn?' : 'lan', url: `http://${n.address}:${PORT}` });
    }
  }

  console.log(`\n  Restyle Studio`);
  console.log(`  local   http://localhost:${PORT}`);
  for (const u of urls) console.log(`  ${u.name.padEnd(7)} ${u.url}`);
  console.log(`  ffmpeg: ${caps.available ? caps.version.split(' ')[2] : 'MISSING'}`);
  if (!caps.available) {
    console.error(`\n  ${caps.error}`);
    console.error('  Renders and sound-bed generation are disabled until ffmpeg is available.\n');
  }
  console.log(`  encoder: ${caps.videoEncoder}   font: ${caps.font || 'default'}`);
  console.log(`  data: ${DATA}\n`);
  if (caps.available) {
    ensureBeds().then(() => console.log(`  music beds: ${listBeds().length}`)).catch(() => {});
    ensureSportsSfx().then(() => console.log('  sports SFX: ready')).catch(() => {});
  }
});
