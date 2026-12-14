// Analysis cache. Uploads are immutable, so a source/reference pair only needs
// to be analysed once; editing the plan afterwards is instant.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIR = path.join(__dirname, '..', '..', 'data', 'sports');

fs.mkdirSync(DIR, { recursive: true });

function safe(s) {
  return String(s || 'none').replace(/[^a-zA-Z0-9_-]/g, '');
}

export async function loadAnalysis(kind, key) {
  try {
    const file = path.join(DIR, `${kind}_${safe(key)}.json`);
    return JSON.parse(await fsp.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

export async function saveAnalysis(kind, key, data) {
  try {
    const file = path.join(DIR, `${kind}_${safe(key)}.json`);
    await fsp.writeFile(file, JSON.stringify(data));
    return file;
  } catch {
    return null;
  }
}

export function cacheDir() {
  return DIR;
}
