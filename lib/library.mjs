// Persistent audio library: music beds, SFX, voiceovers and ambience.
// Every asset carries a licence field and measured audio stats so a render can
// cite what it used.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { probe, run } from './ffmpeg.mjs';
import { bedPath, listBeds } from './beds.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.join(__dirname, '..', 'data');
const DIR = path.join(DATA, 'library');
const FILE = path.join(DATA, 'library.json');

fs.mkdirSync(DIR, { recursive: true });

export const CATEGORIES = ['music', 'sfx', 'voice', 'ambience'];
export const LICENCES = ['own', 'cc0', 'cc-by', 'licensed', 'public-domain'];

let assets = load();
let timer = null;

function load() {
  try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { return {}; }
}

function persist() {
  clearTimeout(timer);
  timer = setTimeout(() => fs.writeFile(FILE, JSON.stringify(assets, null, 2), () => {}), 120);
}

export function newAssetId() {
  return 'lib_' + randomUUID().replace(/-/g, '').slice(0, 12);
}

/** Measure duration, loudness, true peak and channel layout. */
export async function analyzeAudio(file) {
  const out = { duration: 0, lufs: null, peak: null, channels: null, sampleRate: null };
  try {
    const info = await probe(file);
    out.duration = Math.round((info.duration || 0) * 100) / 100;
    if (info.audio) {
      out.channels = info.audio.channels;
      out.sampleRate = info.audio.sampleRate;
    }
  } catch {}

  try {
    // Sampling keeps imports fast for long files; duration comes from ffprobe.
    const sample = Math.min(Math.max(out.duration || 1, 1), 300);
    const { stderr } = await run(
      ['-i', file, '-t', String(sample), '-vn', '-af', 'loudnorm=print_format=json', '-f', 'null', '-'],
      {}
    );
    const m = String(stderr).match(/\{[^{}]*"input_i"[^{}]*\}/s);
    if (m) {
      const j = JSON.parse(m[0]);
      const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
      out.lufs = n(j.input_i);
      out.peak = n(j.input_tp);
    }
  } catch {}

  return out;
}

/** Register the locally generated beds as read-only library entries. */
export function syncBeds() {
  let changed = false;
  for (const bed of listBeds()) {
    const id = `bed:${bed.file}`;
    if (!assets[id]) {
      assets[id] = {
        id,
        name: bed.title,
        file: bedPath(bed.file),
        category: 'music',
        licence: 'cc0',
        tags: ['generated', 'bed'],
        notes: 'Synthesised locally by Restyle Studio. CC0 1.0.',
        readOnly: true,
        createdAt: Date.now(),
        analysis: null,
      };
      changed = true;
    }
  }
  if (changed) persist();
  return changed;
}

export function listAssets() {
  syncBeds();
  return Object.values(assets)
    .map((a) => ({ ...a, file: undefined, exists: safeExists(a.file) }))
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

function safeExists(f) {
  try { return fs.existsSync(f); } catch { return false; }
}

export function getAsset(id) {
  return assets[id] || null;
}

export function assetPath(id) {
  const a = assets[id];
  return a && safeExists(a.file) ? a.file : null;
}

/** Move an uploaded temp file into the library and index it. */
export async function addAsset({ tmpFile, name, category = 'music', licence = 'own', tags = [], notes = '' }) {
  const id = newAssetId();
  const ext = path.extname(name || '').toLowerCase() || '.mp3';
  const dest = path.join(DIR, `${id}${ext}`);
  fs.renameSync(tmpFile, dest);
  const analysis = await analyzeAudio(dest);
  const asset = {
    id,
    name: String(name || `sound${ext}`).slice(0, 160),
    file: dest,
    size: fs.statSync(dest).size,
    category: CATEGORIES.includes(category) ? category : 'music',
    licence: LICENCES.includes(licence) ? licence : 'own',
    tags: (Array.isArray(tags) ? tags : String(tags || '').split(','))
      .map((t) => String(t).trim())
      .filter(Boolean)
      .slice(0, 12),
    notes: String(notes || '').slice(0, 500),
    readOnly: false,
    createdAt: Date.now(),
    analysis,
  };
  assets[id] = asset;
  persist();
  return { ...asset, file: undefined };
}

export function updateAsset(id, patch) {
  const a = assets[id];
  if (!a) throw new Error('No such asset');
  if (a.readOnly) throw new Error('Generated beds are read-only');
  if (patch.name != null) a.name = String(patch.name).slice(0, 160);
  if (patch.category != null && CATEGORIES.includes(patch.category)) a.category = patch.category;
  if (patch.licence != null && LICENCES.includes(patch.licence)) a.licence = patch.licence;
  if (patch.tags != null) {
    a.tags = (Array.isArray(patch.tags) ? patch.tags : String(patch.tags).split(','))
      .map((t) => String(t).trim())
      .filter(Boolean)
      .slice(0, 12);
  }
  if (patch.notes != null) a.notes = String(patch.notes).slice(0, 500);
  persist();
  return { ...a, file: undefined };
}

export function removeAsset(id) {
  const a = assets[id];
  if (!a) throw new Error('No such asset');
  if (a.readOnly) throw new Error('Generated beds are read-only');
  try { fs.rmSync(a.file, { force: true }); } catch {}
  delete assets[id];
  persist();
  return true;
}

export function assetStats() {
  const list = listAssets();
  const byCat = {};
  for (const a of list) byCat[a.category] = (byCat[a.category] || 0) + 1;
  return { total: list.length, byCategory: byCat };
}
