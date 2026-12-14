'use strict';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const val = (sel) => $(sel)?.value ?? '';
const num = (sel) => Number($(sel)?.value ?? 0);
const on = (sel) => !!$(sel)?.checked;

const LICENCE_LABEL = {
  own: 'I own it',
  licensed: 'Licensed',
  cc0: 'CC0',
  'cc-by': 'CC BY',
  'public-domain': 'Public domain',
};

const CATEGORY_LABEL = {
  music: 'Music',
  sfx: 'SFX',
  voice: 'Voice',
  ambience: 'Ambience',
};

const S = {
  caps: null,
  beds: [],
  library: [],
  uploads: {},
  images: [],
  jobs: [],
  selected: null,
  analysis: null,
  pendingRender: null,
  sfx: [],
  cues: null,
  audio: null,
  playingId: null,
  kit: null,
  kitQc: null,
  metaKit: null,
  rights: loadRights(),
  sports: null,
};

const TITLES = {
  restyle: ['Restyle', 'One-pass standardisation: frame, grade, denoise, loudness, captions.'],
  text: ['Text → video', 'Turn a script into a captioned, scored vertical video.'],
  images: ['Images → video', 'Ken Burns motion, transitions and a music bed from stills.'],
  toon: ['Toon / stylize', 'Ink-line stylisation rendered frame by frame.'],
  match: ['Style match', 'Measure a reference edit, apply its look and rhythm to your own footage.'],
  sports: ['Sports edit', 'Find the action, cut a highlight reel and render vertical, square or landscape.'],
  thumbs: ['Thumbnails & kit', 'Thumbnail variants, titles, chapters, subtitles and QC.'],
  sounds: ['Sound bank', 'Your own music, SFX, voice and ambience library with licences.'],
  library: ['Library & rights', 'Licences, music beds and what keeps a channel publishable.'],
};

/* ------------------------------------------------------------------ */
/* boot                                                                */
/* ------------------------------------------------------------------ */
init();

async function init() {
  bindNav();
  bindDrops();
  bindRanges();
  bindButtons();
  bindDuration();
  bindFormatPresets();
  bindSubtitleImport();
  bindSports();
  renderRightsPill();

  try {
    const caps = await api('/api/capabilities');
    S.caps = caps;
    S.beds = caps.music || [];
    fillMusicSelectors();
    renderBedsList();

    const el = $('#caps');
    if (caps.available) {
      el.innerHTML = `<span class="dot ok"></span> ${escapeHtml(caps.videoEncoder)} · ${escapeHtml(caps.version.split(' ')[2] || 'ready')}`;
      el.title = caps.binary ? `ffmpeg: ${caps.binary}` : '';
    } else {
      el.innerHTML = `<span class="dot err"></span> ffmpeg missing`;
      el.title = caps.error || 'ffmpeg was not found. Install it and restart the server.';
      toast('ffmpeg is not installed — see the terminal for install instructions', true);
    }
    const lim = caps.limits || {};
    const line = $('#limits-line');
    if (line && lim.minDurationSec) {
      line.textContent = `Length: ${fmtLen(lim.minDurationSec)} – ${fmtLen(lim.maxDurationSec)}. Uploads: up to ${lim.maxUploadMb} MB per file.`;
    }
    await loadLibrary();
    scheduleBedSync();
  } catch (e) {
    $('#caps').innerHTML = `<span class="dot err"></span> server offline`;
    toast('Could not reach the render server', true);
  }

  refreshJobs();
  setInterval(refreshJobs, 1200);
}

/* ------------------------------------------------------------------ */
/* api                                                                 */
/* ------------------------------------------------------------------ */
async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: opts.body ? { 'content-type': 'application/json' } : undefined,
    ...opts,
  });
  let data = null;
  try { data = await res.json(); } catch {}
  if (!res.ok) {
    const err = new Error(data?.error || `Request failed (${res.status})`);
    err.code = data?.code;
    err.data = data;
    throw err;
  }
  return data;
}

/* ------------------------------------------------------------------ */
/* navigation                                                          */
/* ------------------------------------------------------------------ */
function bindNav() {
  $$('.nav-item').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });
  $$('[data-goto]').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.goto));
  });
}

function switchTab(tab) {
  if (!TITLES[tab]) return;
  $$('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  $$('.panel').forEach((p) => p.classList.toggle('active', p.dataset.panel === tab));
  $('#tab-title').textContent = TITLES[tab][0];
  $('#tab-sub').textContent = TITLES[tab][1];
  if (tab === 'sounds') loadLibrary().catch(() => {});
  if (tab === 'library') renderBedsList();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

/* ------------------------------------------------------------------ */
/* uploads                                                             */
/* ------------------------------------------------------------------ */
function bindDrops() {
  $$('[data-drop]').forEach((el) => {
    const key = el.dataset.drop;
    const input = el.querySelector('input[type=file]');
    if (!input) return;

    el.addEventListener('dragover', (e) => { e.preventDefault(); el.classList.add('hover'); });
    el.addEventListener('dragleave', () => el.classList.remove('hover'));
    el.addEventListener('drop', async (e) => {
      e.preventDefault();
      el.classList.remove('hover');
      const files = [...e.dataTransfer.files];
      if (files.length) await handleFiles(key, files, input.multiple);
    });
    input.addEventListener('change', async () => {
      const files = [...input.files];
      input.value = '';
      if (files.length) await handleFiles(key, files, input.multiple);
    });
  });
}

async function handleFiles(key, files, multiple) {
  const bar = $(`[data-progress="${key}"]`);
  const label = $(`[data-file="${key}"]`);
  const drop = $(`[data-drop="${key}"]`);

  try {
    if (key === 'images-source') {
      bar?.classList.remove('hidden');
      let done = 0;
      for (const f of files) {
        const res = await uploadFile(f, bar, done / files.length);
        done++;
        S.images.push(res);
        if (bar) bar.querySelector('i').style.width = `${(done / files.length) * 100}%`;
      }
      bar?.classList.add('hidden');
      if (label) label.textContent = `${S.images.length} image${S.images.length === 1 ? '' : 's'} ready`;
      drop?.classList.add('has');
      renderThumbs();
      return;
    }

    const file = files[0];
    bar?.classList.remove('hidden');
    const res = await uploadFile(file, bar, 0);
    S.uploads[key] = res;
    bar?.classList.add('hidden');
    if (label) {
      const size = res.size ? ` · ${fmtSize(res.size)}` : '';
      label.textContent = res.name + size;
    }
    drop?.classList.add('has');

    if (key === 'sound-file' && !val('#snd-name')) {
      $('#snd-name').value = String(res.name || '').replace(/\.[^.]+$/, '');
    }
    if (key === 'thumb-source' && !val('#thumb-headline')) {
      $('#thumb-headline').value = String(res.name || '').replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' ');
    }

    if (key === 'match-ref') await analyzeReference(res.id);
    if (key === 'match-source' && S.uploads['match-ref']) await analyzeReference(S.uploads['match-ref'].id);
  } catch (e) {
    bar?.classList.add('hidden');
    toast(e.message || 'Upload failed', true);
  }
}

function uploadFile(file, bar, base) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/upload?name=' + encodeURIComponent(file.name));
    xhr.upload.onprogress = (e) => {
      if (!e.lengthComputable || !bar) return;
      const p = (base + (e.loaded / e.total) * (1 / Math.max(1, bar.dataset.count || 1))) * 100;
      bar.querySelector('i').style.width = `${Math.min(100, p)}%`;
    };
    xhr.onload = () => {
      try {
        const data = JSON.parse(xhr.responseText || '{}');
        if (xhr.status >= 200 && xhr.status < 300) resolve(data);
        else reject(new Error(data.error || `Upload failed (${xhr.status})`));
      } catch {
        reject(new Error('Upload failed'));
      }
    };
    xhr.onerror = () => reject(new Error('Upload failed — check the server'));
    xhr.send(file);
  });
}

function renderThumbs() {
  const wrap = $('#image-thumbs');
  if (!wrap) return;
  wrap.innerHTML = '';
  S.images.forEach((img, i) => {
    const el = document.createElement('div');
    el.style.position = 'relative';
    el.innerHTML = `<img src="/api/upload/${img.id}" alt="" />
      <button class="btn sm" style="position:absolute;top:-6px;right:-6px;padding:0 7px;height:20px;line-height:18px;border-radius:999px;font-size:11px" title="Remove">×</button>`;
    el.querySelector('button').addEventListener('click', () => {
      S.images.splice(i, 1);
      renderThumbs();
      const label = $('[data-file="images-source"]');
      if (label) label.textContent = S.images.length ? `${S.images.length} image${S.images.length === 1 ? '' : 's'} ready` : '';
      if (!S.images.length) $('[data-drop="images-source"]')?.classList.remove('has');
    });
    wrap.appendChild(el);
  });
}

/* ------------------------------------------------------------------ */
/* range labels                                                        */
/* ------------------------------------------------------------------ */
function bindRanges() {
  $$('[data-out-range]').forEach((input) => {
    const sync = () => {
      const out = $(`[data-out="${input.id}"]`);
      if (out) out.textContent = fmtOut(input.id, input.value);
    };
    input.addEventListener('input', sync);
    sync();
  });
}

function fmtOut(id, v) {
  if (id.endsWith('loudness')) return `${String(v).replace('-', '−')} LUFS`;
  if (id.endsWith('grade') || id.endsWith('scale') || id === 'sp-zoom') return `${v}%`;
  return `${v}s`;
}

/* ------------------------------------------------------------------ */
/* duration controls                                                   */
/* ------------------------------------------------------------------ */
function bindDuration() {
  $$('[data-len]').forEach((input) => {
    const sync = () => {
      const out = $(`[data-len-out="${input.id}"]`);
      if (!out) return;
      const v = Number(input.value);
      if (!v) out.textContent = input.id === 'i-target' ? 'auto from frames' : 'full clip';
      else out.textContent = fmtLen(v);
    };
    input.addEventListener('input', sync);
    sync();
  });

  $$('[data-presets]').forEach((row) => {
    const input = $('#' + row.dataset.presets);
    if (!input) return;
    row.querySelectorAll('.chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        input.value = chip.dataset.sec === '0' ? '' : chip.dataset.sec;
        input.dispatchEvent(new Event('input'));
        row.querySelectorAll('.chip').forEach((c) => c.classList.toggle('on', c === chip));
      });
    });
  });
}

function checkLength(seconds, label = 'Length') {
  if (!Number.isFinite(seconds) || seconds < 5 || seconds > 7200) {
    throw new Error(`${label} must be between 5 seconds and 120 minutes`);
  }
  return seconds;
}

/* ------------------------------------------------------------------ */
/* format presets                                                      */
/* ------------------------------------------------------------------ */
const FORMATS = {
  short: { aspect: '9:16', seconds: 30 },
  long: { aspect: '16:9', seconds: 600 },
  square: { aspect: '1:1', seconds: 60 },
};

function bindFormatPresets() {
  $$('[data-format]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const f = FORMATS[btn.dataset.format];
      const panel = btn.closest('.panel');
      if (!f || !panel) return;

      const aspect = panel.querySelector('select[id$="-aspect"]');
      if (aspect && [...aspect.options].some((o) => o.value === f.aspect)) aspect.value = f.aspect;

      const dur = panel.querySelector('input[data-len]');
      if (dur) {
        dur.value = f.seconds;
        dur.dispatchEvent(new Event('input'));
      }
      panel.querySelectorAll('[data-format]').forEach((b) => b.classList.toggle('on', b === btn));
    });
  });
}

/* ------------------------------------------------------------------ */
/* subtitle import (SRT / VTT, parsed in the browser)                  */
/* ------------------------------------------------------------------ */
function parseSubTime(value) {
  const parts = String(value).replace(',', '.').split(':').map(Number);
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return parts[0] || 0;
}

function parseSubs(text) {
  const clean = String(text || '').replace(/^\uFEFF/, '').replace(/\r/g, '');
  const cues = [];
  for (const block of clean.split(/\n{2,}/)) {
    const lines = block.split('\n').filter((l) => l.trim().length);
    const ti = lines.findIndex((l) => l.includes('-->'));
    if (ti < 0) continue;
    const m = lines[ti].match(
      /(\d{1,2}:\d{2}:\d{2}[.,]\d{1,3}|\d{1,2}:\d{2}[.,]\d{1,3})\s*-->\s*(\d{1,2}:\d{2}:\d{2}[.,]\d{1,3}|\d{1,2}:\d{2}[.,]\d{1,3})/
    );
    if (!m) continue;
    const start = parseSubTime(m[1]);
    const end = parseSubTime(m[2]);
    const body = lines
      .slice(ti + 1)
      .join('\n')
      .replace(/<[^>]+>/g, '')
      .trim();
    if (body && end > start) cues.push({ start, end, text: body });
    if (cues.length >= 2000) break;
  }
  return cues;
}

function bindSubtitleImport() {
  const input = $('[data-subfile]');
  if (!input) return;
  input.addEventListener('change', async () => {
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    try {
      const cues = parseSubs(await file.text());
      if (!cues.length) throw new Error('No timed cues found in that file');
      S.cues = cues;
      const total = cues[cues.length - 1].end;
      $('#r-sub-status').textContent = `${cues.length} cues · ${fmtLen(total)} · ${file.name}`;
      $('#r-sub-clear').classList.remove('hidden');
      toast(`Imported ${cues.length} caption cues`);
    } catch (e) {
      toast(e.message || 'Could not read subtitles', true);
    }
  });

  $('#r-sub-clear').addEventListener('click', () => {
    S.cues = null;
    $('#r-sub-status').textContent = '';
    $('#r-sub-clear').classList.add('hidden');
    toast('Cleared imported cues');
  });
}

/* ------------------------------------------------------------------ */
/* sound bank                                                          */
/* ------------------------------------------------------------------ */
async function loadLibrary() {
  const data = await api('/api/library');
  S.library = data.assets || [];
  fillMusicSelectors();
  renderBedsList();
  renderSounds();
  renderSfxRows();
}

function musicAssets() {
  return S.library.filter((a) => a.exists && (a.category === 'music' || a.category === 'ambience'));
}

function sfxAssets() {
  return S.library.filter((a) => a.exists && (a.category === 'sfx' || a.category === 'ambience'));
}

function fillMusicSelectors() {
  const music = musicAssets();
  $$('[data-beds]').forEach((sel) => {
    const prev = sel.value;
    const options = music
      .map((a) => {
        const kind = a.readOnly ? 'generated bed' : CATEGORY_LABEL[a.category] || a.category;
        return `<option value="lib:${escapeHtml(a.id)}">${escapeHtml(a.name)} — ${escapeHtml(kind)} (${escapeHtml(LICENCE_LABEL[a.licence] || a.licence)})</option>`;
      })
      .join('');
    sel.innerHTML = `<option value="">None</option>${options}`;
    if (prev && [...sel.options].some((o) => o.value === prev)) sel.value = prev;
  });
}

function renderBedsList() {
  const wrap = $('#beds-list');
  if (!wrap) return;
  const beds = S.beds.length
    ? S.beds.map((b) => ({ title: b.title, sub: b.mood, licence: 'CC0', readOnly: true }))
    : musicAssets()
        .filter((a) => a.readOnly)
        .map((a) => ({ title: a.name, sub: `generated bed · ${fmtLen(a.analysis?.duration || 0)}`, licence: 'CC0', readOnly: true }));

  if (!beds.length) {
    wrap.innerHTML = `<p class="muted">Still generating on first run…</p>`;
    return;
  }
  wrap.innerHTML = beds
    .map(
      (b) => `<div class="bed"><div><b>${escapeHtml(b.title)}</b><br><span>${escapeHtml(b.sub || '')}</span></div>
        <span class="badge done">${escapeHtml(b.licence || 'CC0')}</span></div>`
    )
    .join('');
}

function renderSounds() {
  const wrap = $('#sounds-list');
  if (!wrap) return;

  const q = String(val('#snd-search')).trim().toLowerCase();
  const cat = val('#snd-filter');
  const all = S.library.filter((a) => a.exists);
  let list = all;
  if (cat) list = list.filter((a) => a.category === cat);
  if (q) {
    list = list.filter((a) =>
      `${a.name} ${(a.tags || []).join(' ')} ${a.notes || ''} ${a.licence}`.toLowerCase().includes(q)
    );
  }

  const count = $('#snd-count');
  if (count) {
    const by = {};
    for (const a of all) by[a.category] = (by[a.category] || 0) + 1;
    count.textContent = `${all.length} sound${all.length === 1 ? '' : 's'} · ` +
      Object.entries(by).map(([k, v]) => `${v} ${CATEGORY_LABEL[k] || k}`).join(' · ');
  }

  if (!list.length) {
    wrap.innerHTML = `<p class="muted">${all.length ? 'No sounds match that filter.' : 'The bank is empty. Add your first sound above.'}</p>`;
    return;
  }

  wrap.innerHTML = list
    .map((a) => {
      const licences = Object.entries(LICENCE_LABEL)
        .map(([k, v]) => `<option value="${k}" ${a.licence === k ? 'selected' : ''}>${v}</option>`)
        .join('');
      const tags = (a.tags || []).length ? ` · ${a.tags.map((t) => '#' + t).join(' ')}` : '';
      return `<div class="sound" data-id="${escapeHtml(a.id)}">
        <button class="iconbtn" data-play title="Preview">${S.playingId === a.id ? '❚❚' : '▶'}</button>
        <div class="sound-main">
          <div class="sound-name">${escapeHtml(a.name)}${a.readOnly ? ' <span class="badge">generated</span>' : ''}</div>
          <div class="sound-meta">${escapeHtml(CATEGORY_LABEL[a.category] || a.category)} · ${escapeHtml(
            LICENCE_LABEL[a.licence] || a.licence
          )} · ${fmtLen(a.analysis?.duration || 0)}${escapeHtml(tags)}</div>
          ${a.notes ? `<div class="sound-notes">${escapeHtml(a.notes)}</div>` : ''}
        </div>
        <select class="mini-select" data-lic ${a.readOnly ? 'disabled' : ''}>${licences}</select>
        <button class="btn ghost sm" data-rename ${a.readOnly ? 'disabled' : ''}>Rename</button>
        <button class="btn ghost sm danger" data-del ${a.readOnly ? 'disabled' : ''}>✕</button>
      </div>`;
    })
    .join('');

  $$('.sound', wrap).forEach((row) => {
    const asset = S.library.find((a) => a.id === row.dataset.id);
    if (!asset) return;
    row.querySelector('[data-play]')?.addEventListener('click', () => togglePlay(asset));
    row.querySelector('[data-lic]')?.addEventListener('change', async (e) => {
      try {
        await api(`/api/library/${asset.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ licence: e.target.value }),
        });
        await loadLibrary();
        toast('Licence updated');
      } catch (err) {
        toast(err.message, true);
      }
    });
    row.querySelector('[data-rename]')?.addEventListener('click', async () => {
      const name = prompt('Sound name', asset.name);
      if (!name || name === asset.name) return;
      try {
        await api(`/api/library/${asset.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ name }),
        });
        await loadLibrary();
      } catch (err) {
        toast(err.message, true);
      }
    });
    row.querySelector('[data-del]')?.addEventListener('click', async () => {
      if (!confirm(`Remove “${asset.name}” from the sound bank?`)) return;
      try {
        await api(`/api/library/${asset.id}`, { method: 'DELETE' });
        if (S.playingId === asset.id) { S.audio?.pause(); S.playingId = null; S.audio = null; }
        await loadLibrary();
        toast('Sound removed');
      } catch (err) {
        toast(err.message, true);
      }
    });
  });
}

function togglePlay(asset) {
  if (S.playingId === asset.id) {
    S.audio?.pause();
    S.audio = null;
    S.playingId = null;
    renderSounds();
    return;
  }
  if (S.audio) S.audio.pause();
  const el = new Audio(`/api/library/${asset.id}/audio`);
  S.audio = el;
  S.playingId = asset.id;
  el.onended = () => { S.playingId = null; S.audio = null; renderSounds(); };
  el.play().catch((e) => {
    toast('Cannot preview: ' + e.message, true);
    S.playingId = null;
    renderSounds();
  });
  renderSounds();
}

async function addSound() {
  const up = S.uploads['sound-file'];
  if (!up) throw new Error('Choose an audio file first');
  const name = val('#snd-name').trim() || up.name;
  await api('/api/library', {
    method: 'POST',
    body: JSON.stringify({
      uploadId: up.id,
      name,
      category: val('#snd-cat'),
      licence: val('#snd-lic'),
      tags: val('#snd-tags'),
      notes: val('#snd-notes'),
    }),
  });

  delete S.uploads['sound-file'];
  $('#snd-name').value = '';
  $('#snd-tags').value = '';
  $('#snd-notes').value = '';
  const label = $('[data-file="sound-file"]');
  if (label) label.textContent = '';
  $('[data-drop="sound-file"]')?.classList.remove('has');
  $('#snd-status').textContent = 'Added.';
  await loadLibrary();
  toast('Added to sound bank');
}

/* ------------------------------------------------------------------ */
/* SFX cue builder                                                     */
/* ------------------------------------------------------------------ */
function renderSfxRows() {
  const wrap = $('#r-sfx-rows');
  if (!wrap) return;
  const sounds = sfxAssets();
  if (!sounds.length) {
    wrap.innerHTML = `<p class="muted sm">No SFX yet — add one in the Sound bank, then place it here.</p>`;
    S.sfx = [];
    return;
  }

  if (!S.sfx.length) {
    wrap.innerHTML = `<p class="muted sm">Add a cue to place a bank sound on the timeline.</p>`;
    return;
  }

  const options = sounds
    .map((a) => `<option value="lib:${escapeHtml(a.id)}">${escapeHtml(a.name)}</option>`)
    .join('');

  wrap.innerHTML = S.sfx
    .map(
      (cue, i) => `<div class="sfx-row" data-i="${i}">
        <select data-k="id">${options}</select>
        <label class="tiny">at <input type="number" data-k="at" min="0" step="0.1" value="${Number(cue.at) || 0}" /></label>
        <label class="tiny">gain <input type="number" data-k="gain" min="0" max="2" step="0.05" value="${Number(cue.gain ?? 0.9)}" /></label>
        <button type="button" class="iconbtn" data-remove title="Remove cue">×</button>
      </div>`
    )
    .join('');

  wrap.querySelectorAll('.sfx-row').forEach((row) => {
    const i = Number(row.dataset.i);
    row.querySelector('[data-k="id"]').value = S.sfx[i].id || `lib:${sounds[0].id}`;
    S.sfx[i].id = row.querySelector('[data-k="id"]').value;
    row.querySelectorAll('select, input').forEach((el) => {
      el.addEventListener('input', () => {
        const k = el.dataset.k;
        S.sfx[i][k] = k === 'id' ? el.value : Number(el.value);
      });
      el.addEventListener('change', () => {
        const k = el.dataset.k;
        S.sfx[i][k] = k === 'id' ? el.value : Number(el.value);
      });
    });
    row.querySelector('[data-remove]').addEventListener('click', () => {
      S.sfx.splice(i, 1);
      renderSfxRows();
    });
  });
}

function addSfxRow() {
  const sounds = sfxAssets();
  if (!sounds.length) {
    toast('Add an SFX to the sound bank first', true);
    switchTab('sounds');
    return;
  }
  S.sfx.push({ id: `lib:${sounds[0].id}`, at: 0, gain: 0.9 });
  renderSfxRows();
}

function collectSfx() {
  return S.sfx
    .filter((c) => c.id)
    .slice(0, 8)
    .map((c) => ({ id: c.id, at: Math.max(0, Number(c.at) || 0), gain: Math.max(0, Number(c.gain ?? 0.9)) }));
}

/* ------------------------------------------------------------------ */
/* rights                                                              */
/* ------------------------------------------------------------------ */
function loadRights() {
  try { return JSON.parse(localStorage.getItem('restyle.rights') || 'null'); } catch { return null; }
}

function renderRightsPill() {
  const pill = $('#rights-pill');
  if (!pill) return;
  if (S.rights?.attested) {
    const map = {
      own: 'rights: own footage',
      licensed: 'rights: licensed',
      cc0: 'rights: CC0',
      'cc-by': 'rights: CC BY',
      'public-domain': 'rights: public domain',
    };
    pill.textContent = map[S.rights.license] || 'rights declared';
    pill.classList.add('ok');
  } else {
    pill.textContent = 'no rights declared';
    pill.classList.remove('ok');
  }
  const summary = $('#rights-summary');
  if (summary) {
    summary.textContent = S.rights?.attested
      ? `${S.rights.license} · ${S.rights.holder || 'no holder given'} · declared ${new Date(S.rights.at).toLocaleString()}`
      : 'No declaration yet. You will be asked before the first render.';
  }
}

function openRights() {
  const modal = $('#rights-modal');
  if (S.rights) {
    $('#rt-license').value = S.rights.license;
    $('#rt-holder').value = S.rights.holder || '';
    $('#rt-notes').value = S.rights.notes || '';
    $('#rt-attest').checked = !!S.rights.attested;
  }
  modal.classList.remove('hidden');
}

function closeRights() {
  $('#rights-modal').classList.add('hidden');
}

/* ------------------------------------------------------------------ */
/* buttons                                                             */
/* ------------------------------------------------------------------ */
function bindButtons() {
  $('#open-rights').addEventListener('click', openRights);
  $('#edit-rights').addEventListener('click', openRights);
  $('#rt-cancel').addEventListener('click', closeRights);
  $('#refresh').addEventListener('click', refreshJobs);
  $('#r-sfx-add').addEventListener('click', addSfxRow);
  $('#snd-add').addEventListener('click', () => {
    addSound().catch((e) => toast(e.message, true));
  });
  $('#snd-refresh').addEventListener('click', () => loadLibrary().catch((e) => toast(e.message, true)));
  $('#snd-search').addEventListener('input', renderSounds);
  $('#snd-filter').addEventListener('change', renderSounds);
  $('#meta-gen').addEventListener('click', () => generateMeta().catch((e) => toast(e.message, true)));
  $('#preview-kit').addEventListener('click', () => openKit().catch((e) => toast(e.message, true)));
  $('#kit-close').addEventListener('click', () => $('#kit-modal').classList.add('hidden'));
  $('#kit-copy-all').addEventListener('click', () => {
    if (S.kit) copyText(buildKitText(S.kit, S.kitQc));
  });
  $('#kit-modal').addEventListener('click', (e) => {
    if (e.target.id === 'kit-modal') $('#kit-modal').classList.add('hidden');
  });

  $('#kit-body').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-copy-field]');
    if (!btn) return;
    const scope = btn.closest('.copy-row') || btn.closest('.kit-section');
    const field = scope?.querySelector('input, textarea');
    if (field) copyText(field.value);
  });

  $$('[data-copy]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = document.getElementById(btn.dataset.copy);
      if (target) copyText(target.value ?? target.textContent ?? '');
    });
  });

  $('#preview-del').addEventListener('click', async () => {
    if (!S.selected) return;
    if (!confirm('Delete this render and its rights manifest?')) return;
    try {
      await api(`/api/jobs/${S.selected}`, { method: 'DELETE' });
      S.selected = null;
      $('#preview-wrap').classList.add('hidden');
      const v = $('#preview');
      v.removeAttribute('src');
      v.dataset.src = '';
      await refreshJobs();
      toast('Render deleted');
    } catch (e) {
      toast(e.message, true);
    }
  });

  $('#rt-save').addEventListener('click', () => {
    if (!$('#rt-attest').checked) {
      toast('Tick the confirmation to continue', true);
      return;
    }
    S.rights = {
      attested: true,
      license: $('#rt-license').value,
      holder: $('#rt-holder').value.trim(),
      notes: $('#rt-notes').value.trim(),
      at: Date.now(),
    };
    localStorage.setItem('restyle.rights', JSON.stringify(S.rights));
    renderRightsPill();
    closeRights();
    toast('Rights declaration saved');
    if (S.pendingRender) {
      const btn = S.pendingRender;
      S.pendingRender = null;
      startRender(btn.dataset.render || S.pendingRenderType, btn);
    }
  });

  $$('[data-render]').forEach((btn) => {
    btn.addEventListener('click', () => startRender(btn.dataset.render, btn));
  });
}

/* ------------------------------------------------------------------ */
/* sports editor                                                       */
/* ------------------------------------------------------------------ */
const SP_KINDS = { title: 'Title', clip: 'Clip', replay: 'Replay', freeze: 'Freeze', outro: 'Outro' };

function spClamp(n, lo, hi) {
  return Math.max(lo, Math.min(hi, n));
}

function spRound(n, p = 2) {
  const k = Math.pow(10, p);
  return Math.round((Number(n) || 0) * k) / k;
}

function sportsState() {
  if (!S.sports) {
    S.sports = {
      plan: null, reference: null, footage: null, options: null,
      base: {}, adjust: {}, history: [], future: [], selected: null, previewOnce: false,
    };
  }
  return S.sports;
}

const SP_AUDIO_MODES = {
  preserve: { originalGain: 1, musicGain: 0, sfxGain: 0.7, duck: false },
  enhance: { originalGain: 1.05, musicGain: 0.14, sfxGain: 0.8, duck: true },
  mix: { originalGain: 0.9, musicGain: 0.38, sfxGain: 0.85, duck: true },
  replace: { originalGain: 0, musicGain: 0.6, sfxGain: 0.9, duck: false },
};

function spAudioOptions() {
  const mode = val('#sp-audio') || 'enhance';
  const base = SP_AUDIO_MODES[mode] || SP_AUDIO_MODES.enhance;
  const gain = (sel, fallback) => {
    const el = $(sel);
    if (!el) return fallback;
    return spClamp((Number(el.value) || 0) / 100, 0, 1.5);
  };
  return {
    audioMode: mode,
    originalGain: gain('#sp-original', base.originalGain),
    musicGain: gain('#sp-music-gain', base.musicGain),
    sfxGain: gain('#sp-sfx-gain', base.sfxGain),
    duck: base.duck,
    targetLufs: -14,
  };
}

/** Load the preset gains for the selected audio treatment into the sliders. */
function spSyncAudioControls() {
  const mode = val('#sp-audio') || 'enhance';
  const base = SP_AUDIO_MODES[mode] || SP_AUDIO_MODES.enhance;
  const set = (sel, v) => { const el = $(sel); if (el) el.value = String(Math.round(v * 100)); };
  set('#sp-original', base.originalGain);
  set('#sp-music-gain', base.musicGain);
  set('#sp-sfx-gain', base.sfxGain);
}

function spOptions() {
  const audio = spAudioOptions();
  const o = {
    targetDuration: spClamp(num('#sp-duration') || 30, 5, 600),
    aspect: val('#sp-aspect') || '9:16',
    res: val('#sp-res') || '1080',
    fps: num('#sp-fps') || 30,
    overlay: val('#sp-overlay') || 'circle',
    overlayScale: (num('#sp-overlay-scale') || 100) / 100,
    transition: val('#sp-transition') || 'fade',
    replayCount: num('#sp-replays') || 0,
    freeze: on('#sp-freeze'),
    gradeStrength: (num('#sp-grade') || 0) / 100,
    zoom: (num('#sp-zoom') || 0) / 100,
    title: val('#sp-title') || 'MATCH HIGHLIGHTS',
    subtitle: val('#sp-subtitle') || 'AI-assisted sports edit',
    outroText: val('#sp-outro') || 'FOLLOW FOR MORE',
    replayText: val('#sp-replay-text') || 'REPLAY',
    freezeText: val('#sp-freeze-text') || 'MOMENT',
    codec: val('#sp-codec') || 'h264',
    bitrate: val('#sp-bitrate') || '',
    ...audio,
  };
  if (!on('#sp-duck')) o.duck = false;
  return o;
}

function spValidateAudio(options) {
  const music = val('#sp-music');
  if ((options.audioMode === 'mix' || options.audioMode === 'replace') && !music) {
    throw new Error('Pick a music bed for that audio mode');
  }
  return music || undefined;
}

async function spAnalyze(force) {
  const src = S.uploads['sports-source'];
  if (!src) throw new Error('Add your match footage first');
  const options = spOptions();
  spValidateAudio(options);
  const st = sportsState();
  const btn = $('#sp-analyze');
  const status = $('#sp-status');
  btn.disabled = true;
  status.textContent = force ? 'Analysing footage and reference… this can take a minute' : 'Building plan…';
  try {
    const data = await api('/api/sports/analyze', {
      method: 'POST',
      body: JSON.stringify({
        source: src.id,
        reference: S.uploads['sports-ref']?.id || null,
        options,
        force: !!force,
      }),
    });
    st.reference = data.reference;
    st.footage = data.footage;
    st.plan = data.plan;
    st.options = options;
    st.history = [];
    st.future = [];
    st.selected = null;
    spRebase();
    renderSportsAnalysis(data);
    renderSportsTimeline();
    $('#sp-rebuild').disabled = false;
    status.textContent = data.cached?.footage ? 'Plan ready (cached analysis)' : 'Plan ready';
    toast('Sports plan ready — review the timeline before rendering');
  } finally {
    btn.disabled = false;
  }
}

async function spRebuild() {
  const src = S.uploads['sports-source'];
  if (!src) throw new Error('Add your match footage first');
  const options = spOptions();
  spValidateAudio(options);
  const st = sportsState();
  const btn = $('#sp-rebuild');
  btn.disabled = true;
  $('#sp-status').textContent = 'Rebuilding plan…';
  try {
    const data = await api('/api/sports/plan', {
      method: 'POST',
      body: JSON.stringify({
        source: src.id,
        reference: S.uploads['sports-ref']?.id || null,
        options,
      }),
    });
    st.plan = data.plan;
    st.options = options;
    st.history = [];
    st.future = [];
    st.selected = null;
    spRebase();
    renderSportsTimeline();
    $('#sp-status').textContent = 'Plan rebuilt — manual edits were reset';
  } finally {
    btn.disabled = false;
  }
}

function renderSportsAnalysis(data) {
  const st = sportsState();
  const ref = data.reference || st.reference;
  const foot = data.footage || st.footage;
  if (!ref && !foot) return;
  $('#sp-analysis').classList.remove('hidden');

  const stats = [];
  if (ref) {
    stats.push(['ref length', `${Math.round(ref.duration || 0)}s`]);
    stats.push(['ref cuts', ref.cutCount ?? 0]);
    stats.push(['avg shot', `${(ref.avgShot ?? 0).toFixed(1)}s`]);
    const rs = ref.sports || {};
    stats.push(['ref bpm', rs.bpm ? Math.round(rs.bpm) : '—']);
    stats.push(['beat sync', `${Math.round((rs.beatSync || 0) * 100)}%`]);
  }
  if (foot) {
    stats.push(['footage', `${Math.round(foot.duration || 0)}s`]);
    stats.push(['highlights', (foot.highlights || []).length]);
    const top = (foot.highlights || [])[0];
    if (top) stats.push(['top score', Math.round(top.score)]);
    const fs = foot.sports || {};
    stats.push(['foot bpm', fs.bpm ? Math.round(fs.bpm) : '—']);
    if (foot.loudness) stats.push(['loudness', `${foot.loudness.integratedLufs} LUFS`]);
  }
  $('#sp-stats').innerHTML = stats
    .map(([k, v]) => `<div class="stat"><b>${escapeHtml(String(v))}</b><span>${escapeHtml(k)}</span></div>`)
    .join('');

  const palette = ref?.colour?.palette?.length ? ref.colour.palette : foot?.colour?.palette;
  $('#sp-palette').innerHTML = (palette || []).map((c) => `<i style="background:${escapeHtml(c)}" title="${escapeHtml(c)}"></i>`).join('');

  const notes = [...(foot?.notes || []), ...(ref?.notes || [])].slice(0, 8);
  $('#sp-notes').innerHTML = notes.map((n) => `<li>${escapeHtml(n)}</li>`).join('');

  const src = S.uploads['sports-source'];
  const refUp = S.uploads['sports-ref'];
  const srcFig = $('#sp-wave-src')?.closest('figure');
  const refFig = $('#sp-wave-ref')?.closest('figure');
  if (src && srcFig) {
    $('#sp-wave-src').src = `/api/sports/waveform/${encodeURIComponent(src.id)}`;
    srcFig.classList.remove('hidden');
  }
  if (refUp && refFig) {
    $('#sp-wave-ref').src = `/api/sports/waveform/${encodeURIComponent(refUp.id)}`;
    refFig.classList.remove('hidden');
  } else if (refFig) {
    refFig.classList.add('hidden');
  }
}

/* ---- timeline state ---- */
function spPlanDuration(plan) {
  return (plan?.segments || []).reduce((n, s) => n + (Number(s.duration) || 0), 0);
}

function spRebase() {
  const st = sportsState();
  st.base = {};
  st.adjust = {};
  for (const seg of st.plan?.segments || []) {
    if (Array.isArray(seg.track) && seg.track.length) {
      st.base[seg.id] = seg.track.map((p) => ({ ...p }));
      st.adjust[seg.id] = { dx: 0, dy: 0, dr: 100 };
    }
  }
}

function spApplyTrack(seg) {
  const st = sportsState();
  const base = st.base[seg.id];
  const adj = st.adjust[seg.id];
  if (!base || !adj) return;
  seg.track = base.map((p) => ({
    ...p,
    x: spRound(spClamp(p.x + adj.dx / 100, 0, 1), 3),
    y: spRound(spClamp(p.y + adj.dy / 100, 0, 1), 3),
    r: spClamp(p.r * (adj.dr / 100), 0.02, 0.3),
  }));
}

function spSnapshot() {
  const st = sportsState();
  if (!st.plan) return;
  st.history.push(JSON.stringify(st.plan));
  if (st.history.length > 60) st.history.shift();
  st.future = [];
}

function spUndo() {
  const st = sportsState();
  if (!st.history.length) return;
  st.future.push(JSON.stringify(st.plan));
  st.plan = JSON.parse(st.history.pop());
  st.selected = null;
  spRebase();
  renderSportsTimeline();
}

function spRedo() {
  const st = sportsState();
  if (!st.future.length) return;
  st.history.push(JSON.stringify(st.plan));
  st.plan = JSON.parse(st.future.pop());
  st.selected = null;
  spRebase();
  renderSportsTimeline();
}

function spSegSourceFields(seg, i) {
  if (!['clip', 'replay', 'freeze'].includes(seg.kind)) return '';
  const speedField = seg.kind === 'freeze'
    ? ''
    : `<label>Speed<input type="number" min="0.5" max="4" step="0.05" value="${seg.speed}" data-f="speed" data-i="${i}" /></label>`;
  const durField = seg.kind === 'freeze'
    ? ''
    : `<label>Source length<input type="number" min="0.1" step="0.1" value="${seg.srcDur}" data-f="srcDur" data-i="${i}" /></label>`;
  return (
    `<label>Source start<input type="number" min="0" step="0.1" value="${spRound(seg.srcStart, 2)}" data-f="srcStart" data-i="${i}" /></label>` +
    durField + speedField
  );
}

function spSegTrackFields(seg, i) {
  if (!Array.isArray(seg.track) || !seg.track.length) return '';
  const st = sportsState();
  const adj = st.adjust[seg.id] || { dx: 0, dy: 0, dr: 100 };
  return (
    `<label>Track X %<input type="number" min="-30" max="30" step="1" value="${adj.dx}" data-f="dx" data-i="${i}" /></label>` +
    `<label>Track Y %<input type="number" min="-30" max="30" step="1" value="${adj.dy}" data-f="dy" data-i="${i}" /></label>` +
    `<label>Ring size %<input type="number" min="40" max="220" step="5" value="${adj.dr}" data-f="dr" data-i="${i}" /></label>`
  );
}

function renderSportsTimeline() {
  const st = sportsState();
  const plan = st.plan;
  $('#sp-timeline-card').classList.toggle('hidden', !plan);
  if (!plan) return;

  plan.duration = spRound(spPlanDuration(plan), 2);
  $('#sp-total').textContent =
    `${plan.duration.toFixed(2)}s · ${plan.segments.length} segments · ${plan.aspect} · ` +
    `${plan.box.w}×${plan.box.h}${plan.beat?.bpm ? ` · ${Math.round(plan.beat.bpm)} BPM` : ''}`;

  const maxDur = Math.max(0.1, ...plan.segments.map((s) => Number(s.duration) || 0));
  const wrap = $('#sp-timeline');
  wrap.innerHTML = plan.segments
    .map((seg, i) => {
      const open = st.selected === seg.id ? 1 : 0;
      const dur = Number(seg.duration) || 0;
      const canSplit = (seg.kind === 'clip' || seg.kind === 'replay') && dur >= 0.8;
      const trans = ['cut', 'fade', 'flash']
        .map((t) => `<option value="${t}"${seg.transition === t ? ' selected' : ''}>${t}</option>`)
        .join('');
      const overlay = ['none', 'circle', 'arrow', 'box']
        .map((t) => `<option value="${t}"${seg.overlay === t ? ' selected' : ''}>${t}</option>`)
        .join('');
      return `
        <div class="sp-seg kind-${seg.kind}" data-index="${i}" data-open="${open}" data-selected="${st.selected === seg.id ? 1 : 0}">
          <div class="sp-seg-head" data-sp-toggle="${i}">
            <span class="sp-kind kind-${seg.kind}">${SP_KINDS[seg.kind] || seg.kind}</span>
            <span class="sp-seg-title">${escapeHtml(seg.label || seg.kind)}${seg.repeat ? ' · repeat' : ''}</span>
            <span class="sp-seg-dur">${dur.toFixed(2)}s</span>
          </div>
          <div class="sp-seg-bar"><i style="width:${Math.max(3, (dur / maxDur) * 100).toFixed(1)}%"></i></div>
          <div class="sp-seg-body">
            <label>Duration<input type="number" min="0.2" max="600" step="0.1" value="${dur}" data-f="duration" data-i="${i}" /></label>
            ${spSegSourceFields(seg, i)}
            <label>Transition<select data-f="transition" data-i="${i}">${trans}</select></label>
            <label>Overlay<select data-f="overlay" data-i="${i}">${overlay}</select></label>
            <label>On-screen text<input value="${escapeHtml(seg.text || '')}" maxlength="60" data-f="text" data-i="${i}" /></label>
            ${spSegTrackFields(seg, i)}
          </div>
          <div class="sp-seg-actions">
            <button class="btn ghost sm" data-sp-act="split" data-i="${i}"${canSplit ? '' : ' disabled'}>Split</button>
            <button class="btn ghost sm" data-sp-act="up" data-i="${i}"${i === 0 ? ' disabled' : ''}>Move up</button>
            <button class="btn ghost sm" data-sp-act="down" data-i="${i}"${i === plan.segments.length - 1 ? ' disabled' : ''}>Move down</button>
            <button class="btn ghost sm" data-sp-act="dup" data-i="${i}">Duplicate</button>
            <button class="btn ghost sm" data-sp-act="del" data-i="${i}"${plan.segments.length <= 1 ? ' disabled' : ''}>Delete</button>
          </div>
        </div>`;
    })
    .join('');

  $('#sp-undo').disabled = !st.history.length;
  $('#sp-redo').disabled = !st.future.length;
  $('#sp-history').textContent = st.history.length ? `${st.history.length} edit(s) in history` : '';
}

function spTimelineClick(e) {
  const st = sportsState();
  const plan = st.plan;
  if (!plan) return;

  const toggle = e.target.closest('[data-sp-toggle]');
  if (toggle) {
    const i = Number(toggle.dataset.spToggle);
    const seg = plan.segments[i];
    if (!seg) return;
    st.selected = st.selected === seg.id ? null : seg.id;
    renderSportsTimeline();
    return;
  }

  const act = e.target.closest('[data-sp-act]');
  if (!act) return;
  const i = Number(act.dataset.i);
  const seg = plan.segments[i];
  if (!seg) return;

  if (act.dataset.spAct === 'split') {
    if (seg.kind !== 'clip' && seg.kind !== 'replay') return;
    if ((Number(seg.duration) || 0) < 0.8) return;
    spSnapshot();
    const half = spRound(seg.duration / 2, 3);
    const copy = JSON.parse(JSON.stringify(seg));
    copy.id = `${seg.kind}-${Math.random().toString(36).slice(2, 8)}`;
    seg.duration = half;
    if (seg.kind !== 'freeze') seg.srcDur = spRound(half * seg.speed, 3);
    copy.srcStart = spRound((seg.srcStart || 0) + (seg.srcDur || 0), 3);
    copy.duration = half;
    if (copy.kind !== 'freeze') copy.srcDur = spRound(copy.duration * copy.speed, 3);
    copy.track = (copy.track || [])
      .map((p) => ({ ...p, t: spRound(p.t - half, 3) }))
      .filter((p) => p.t >= -0.05)
      .map((p) => ({ ...p, t: Math.max(0, p.t) }));
    seg.track = (seg.track || []).filter((p) => p.t <= half + 0.05);
    plan.segments.splice(i + 1, 0, copy);
    spRebase();
    renderSportsTimeline();
    return;
  }

  if (act.dataset.spAct === 'del') {
    if (plan.segments.length <= 1) return;
    spSnapshot();
    plan.segments.splice(i, 1);
    if (st.selected === seg.id) st.selected = null;
    spRebase();
    renderSportsTimeline();
    return;
  }

  if (act.dataset.spAct === 'dup') {
    spSnapshot();
    const copy = JSON.parse(JSON.stringify(seg));
    copy.id = `${seg.kind}-${Math.random().toString(36).slice(2, 8)}`;
    copy.label = `${seg.label || seg.kind} (copy)`;
    plan.segments.splice(i + 1, 0, copy);
    spRebase();
    renderSportsTimeline();
    return;
  }

  if (act.dataset.spAct === 'up' || act.dataset.spAct === 'down') {
    const j = act.dataset.spAct === 'up' ? i - 1 : i + 1;
    if (j < 0 || j >= plan.segments.length) return;
    spSnapshot();
    [plan.segments[i], plan.segments[j]] = [plan.segments[j], plan.segments[i]];
    renderSportsTimeline();
  }
}

function spTimelineChange(e) {
  const el = e.target.closest('[data-f]');
  if (!el) return;
  const st = sportsState();
  const plan = st.plan;
  if (!plan) return;
  const i = Number(el.dataset.i);
  const seg = plan.segments[i];
  if (!seg) return;
  const key = el.dataset.f;
  const value = el.value;

  spSnapshot();
  if (key === 'duration') {
    const maxSrc = Math.max(0.2, (Number(plan.source?.duration) || 1e9) - (Number(seg.srcStart) || 0));
    const d = spClamp(Number(value) || seg.duration, 0.2, 600);
    seg.duration = spRound(d, 3);
    if (seg.kind === 'clip' || seg.kind === 'replay') {
      seg.srcDur = spRound(Math.min(d * seg.speed, maxSrc), 3);
      seg.duration = spRound(seg.srcDur / seg.speed, 3);
    }
  } else if (key === 'srcStart') {
    seg.srcStart = Math.max(0, spRound(Number(value) || 0, 3));
    if (seg.kind === 'clip' || seg.kind === 'replay') {
      const maxSrc = Math.max(0.1, (Number(plan.source?.duration) || 1e9) - seg.srcStart);
      seg.srcDur = Math.min(seg.srcDur, spRound(maxSrc, 3));
      seg.duration = spRound(seg.srcDur / seg.speed, 3);
    }
  } else if (key === 'srcDur') {
    const maxSrc = Math.max(0.1, (Number(plan.source?.duration) || 1e9) - (Number(seg.srcStart) || 0));
    seg.srcDur = spClamp(spRound(Number(value) || seg.srcDur, 3), 0.1, maxSrc);
    if (seg.kind === 'clip' || seg.kind === 'replay') seg.duration = spRound(seg.srcDur / seg.speed, 3);
  } else if (key === 'speed') {
    seg.speed = spClamp(Number(value) || 1, 0.5, 4);
    if (seg.kind === 'clip' || seg.kind === 'replay') seg.duration = spRound(seg.srcDur / seg.speed, 3);
  } else if (key === 'dx' || key === 'dy' || key === 'dr') {
    const adj = st.adjust[seg.id] || { dx: 0, dy: 0, dr: 100 };
    adj[key] = spClamp(Number(value) || 0, key === 'dr' ? 40 : -30, key === 'dr' ? 220 : 30);
    st.adjust[seg.id] = adj;
    spApplyTrack(seg);
  } else if (key === 'text') {
    seg.text = String(value).slice(0, 60);
  } else if (key === 'transition') {
    seg.transition = ['cut', 'fade', 'flash'].includes(value) ? value : 'fade';
  } else if (key === 'overlay') {
    seg.overlay = ['none', 'circle', 'arrow', 'box'].includes(value) ? value : 'none';
  }
  renderSportsTimeline();
}

function bindSports() {
  const analyze = $('#sp-analyze');
  if (!analyze) return;
  analyze.addEventListener('click', () => spAnalyze(false).catch((err) => toast(err.message, true)));
  $('#sp-audio').addEventListener('change', spSyncAudioControls);
  $('#sp-rebuild').addEventListener('click', () => spRebuild().catch((err) => toast(err.message, true)));
  $('#sp-undo').addEventListener('click', spUndo);
  $('#sp-redo').addEventListener('click', spRedo);
  $('#sp-track-clear').addEventListener('click', () => {
    const st = sportsState();
    const plan = st.plan;
    if (!plan) return;
    const seg = plan.segments.find((s) => s.id === st.selected);
    if (!seg) {
      toast('Open a segment first', true);
      return;
    }
    spSnapshot();
    for (const s of plan.segments) {
      const adj = st.adjust[s.id];
      if (!adj) continue;
      st.adjust[s.id] = { dx: 0, dy: 0, dr: 100 };
      spApplyTrack(s);
    }
    renderSportsTimeline();
    toast('Tracking offsets reset');
  });
  $('#sp-timeline').addEventListener('click', spTimelineClick);
  $('#sp-timeline').addEventListener('change', spTimelineChange);
  $('#sp-preview').addEventListener('click', () => {
    sportsState().previewOnce = true;
    startRender('sports', $('#sp-preview'));
  });
}

function spPayload() {
  const st = sportsState();
  if (!st.plan) throw new Error('Analyse your footage and build a plan first');
  const src = S.uploads['sports-source'];
  if (!src) throw new Error('Add your match footage first');
  const options = spOptions();
  const music = spValidateAudio(options);

  // Keep the plan's audio/codec in sync with the current controls without
  // forcing the user to rebuild the whole timeline.
  st.plan.audio = {
    ...(st.plan.audio || {}),
    originalGain: options.originalGain,
    musicGain: options.musicGain,
    sfxGain: options.sfxGain,
    duck: options.duck,
    targetLufs: options.targetLufs,
  };
  st.plan.options = {
    ...(st.plan.options || {}),
    codec: options.codec,
    bitrate: options.bitrate,
  };
  st.plan.duration = spRound(spPlanDuration(st.plan), 2);

  const preview = !!st.previewOnce;
  st.previewOnce = false;

  return {
    type: 'sports',
    title: `Sports edit · ${src.name || 'match'}`,
    inputs: {
      source: src.id,
      ...(S.uploads['sports-ref'] ? { reference: S.uploads['sports-ref'].id } : {}),
      ...(music ? { music } : {}),
    },
    options: { ...options, plan: st.plan, preview },
  };
}

/* ------------------------------------------------------------------ */
/* render                                                              */
/* ------------------------------------------------------------------ */
function buildPayload(type, extra = {}) {
  const music = (sel) => val(sel) || undefined;
  const voice = (key) => S.uploads[key]?.id || undefined;
  const logo = (key) => S.uploads[key]?.id || undefined;

  if (type === 'sports') return spPayload(extra);

  if (type === 'standardize') {
    if (!S.uploads['restyle-source']) throw new Error('Add a video first');
    if (val('#r-audio') === 'music-only' && !val('#r-music')) throw new Error('Pick a music bed or bank sound');
    const duration = num('#r-length') ? checkLength(num('#r-length')) : undefined;
    const trimStart = num('#r-start') > 0 ? num('#r-start') : undefined;
    const sfx = collectSfx();
    const cues = Array.isArray(S.cues) && S.cues.length ? S.cues : undefined;
    return {
      type,
      title: 'Restyle · ' + S.uploads['restyle-source'].name,
      inputs: {
        source: S.uploads['restyle-source'].id,
        music: music('#r-music'),
        voiceover: voice('restyle-voice'),
        logo: logo('restyle-logo'),
      },
      options: {
        aspect: val('#r-aspect'),
        res: val('#r-res'),
        fit: val('#r-fit'),
        fps: num('#r-fps'),
        loudness: num('#r-loudness'),
        captions: cues ? undefined : val('#r-captions'),
        cues,
        audio: val('#r-audio'),
        denoise: on('#r-denoise'),
        stabilize: on('#r-stabilize'),
        grade: on('#r-grade'),
        duration,
        trimStart,
        logoPosition: val('#r-logo-pos'),
        logoScale: num('#r-logo-scale') / 100,
        sfx: sfx.length ? sfx : undefined,
      },
    };
  }

  if (type === 'text2video') {
    if (!val('#t-script').trim()) throw new Error('Write a script first');
    const duration = checkLength(num('#t-duration'));
    return {
      type,
      title: 'Text video · ' + val('#t-script').trim().slice(0, 30),
      inputs: {
        music: music('#t-music'),
        voiceover: voice('text-voice'),
        logo: logo('text-logo'),
      },
      options: {
        script: val('#t-script'),
        aspect: val('#t-aspect'),
        res: val('#t-res'),
        duration,
        loudness: num('#t-loudness'),
      },
    };
  }

  if (type === 'image2video') {
    if (!S.images.length) throw new Error('Add at least one image');
    const target = num('#i-target') ? checkLength(num('#i-target'), 'Target length') : undefined;
    return {
      type,
      title: `Image video · ${S.images.length} frames`,
      inputs: {
        images: S.images.map((i) => i.id),
        music: music('#i-music'),
        voiceover: voice('images-voice'),
        logo: logo('images-logo'),
      },
      options: {
        perImage: num('#i-per'),
        aspect: val('#i-aspect'),
        res: val('#i-res'),
        targetDuration: target,
      },
    };
  }

  if (type === 'toon') {
    if (!S.uploads['toon-source']) throw new Error('Add a video first');
    if (val('#k-audio') === 'music-only' && !val('#k-music')) throw new Error('Pick a music bed or bank sound');
    const duration = num('#k-length') ? checkLength(num('#k-length')) : undefined;
    return {
      type,
      title: 'Toon · ' + S.uploads['toon-source'].name,
      inputs: {
        source: S.uploads['toon-source'].id,
        music: music('#k-music'),
        logo: logo('toon-logo'),
      },
      options: {
        look: val('#k-look'),
        aspect: val('#k-aspect'),
        res: val('#k-res'),
        audio: val('#k-audio'),
        duration,
        trimStart: num('#k-start') > 0 ? num('#k-start') : undefined,
      },
    };
  }

  if (type === 'stylematch') {
    if (!S.uploads['match-source']) throw new Error('Add your footage');
    if (!S.uploads['match-ref']) throw new Error('Add a reference video');
    const duration = num('#m-length') ? checkLength(num('#m-length')) : undefined;
    return {
      type,
      title: 'Style match · ' + S.uploads['match-source'].name,
      inputs: {
        source: S.uploads['match-source'].id,
        reference: S.uploads['match-ref'].id,
        music: music('#m-music'),
      },
      options: {
        aspect: val('#m-aspect'),
        gradeStrength: num('#m-grade') / 100,
        matchPacing: val('#m-pacing') === 'match',
        fit: 'crop',
        duration,
        trimStart: num('#m-start') > 0 ? num('#m-start') : undefined,
      },
    };
  }

  if (type === 'thumbnail') {
    if (!S.uploads['thumb-source']) throw new Error('Add a video first');
    const headline = val('#thumb-headline').trim();
    if (!headline) throw new Error('Write a thumbnail headline');
    return {
      type,
      title: 'Thumbnails · ' + headline.slice(0, 40),
      inputs: { source: S.uploads['thumb-source'].id },
      options: {
        headline,
        count: num('#thumb-count'),
        trimStart: num('#thumb-start') > 0 ? num('#thumb-start') : 0,
      },
    };
  }

  throw new Error('Unknown render type');
}

async function startRender(type, btn, extra = {}) {
  if (!S.rights?.attested) {
    S.pendingRender = btn;
    S.pendingRenderType = type;
    openRights();
    return;
  }

  let payload;
  try {
    payload = buildPayload(type, extra);
  } catch (e) {
    toast(e.message, true);
    return;
  }
  payload.rights = {
    attested: true,
    license: S.rights.license,
    holder: S.rights.holder,
    notes: S.rights.notes,
  };

  btn.disabled = true;
  const note = btn.parentElement.querySelector('[data-note]');
  if (note) note.textContent = 'Queued…';
  try {
    const job = await api('/api/jobs', { method: 'POST', body: JSON.stringify(payload) });
    toast('Render queued');
    S.selected = job.id;
    await refreshJobs();
    showPreview(job);
  } catch (e) {
    if (e.code === 'RIGHTS_REQUIRED') {
      S.pendingRender = btn;
      openRights();
    } else {
      toast(e.message, true);
    }
  } finally {
    btn.disabled = false;
    if (note) note.textContent = '';
  }
}

/* ------------------------------------------------------------------ */
/* jobs                                                                */
/* ------------------------------------------------------------------ */
async function refreshJobs() {
  try {
    const { jobs } = await api('/api/jobs');
    S.jobs = jobs;
    renderJobs();
    const sel = jobs.find((j) => j.id === S.selected);
    if (sel && sel.status === 'done') showPreview(sel);
  } catch {}
}

function renderJobs() {
  const wrap = $('#jobs');
  if (!wrap) return;

  const sig =
    (S.selected || '') +
    '|' +
    S.jobs.map((j) => `${j.id}:${j.status}:${Math.round((j.progress || 0) * 100)}:${j.message || ''}`).join(';');
  if (sig === renderJobs._sig) return;
  renderJobs._sig = sig;

  if (!S.jobs.length) {
    wrap.innerHTML = `<p class="empty">Nothing rendered yet.</p>`;
    return;
  }

  wrap.innerHTML = S.jobs
    .map((j) => {
      const pct = Math.round((j.progress || 0) * 100);
      const badge = j.status === 'done' ? 'done' : j.status === 'error' ? 'error' : j.status === 'running' ? 'running' : 'queued';
      return `<div class="job ${j.id === S.selected ? 'sel' : ''}" data-job="${j.id}">
        <div class="job-top">
          <div style="min-width:0">
            <div class="job-title">${escapeHtml(j.title || j.type)}</div>
            <div class="job-type">${escapeHtml(j.type)}${j.result?.duration ? ` · ${fmtTime(j.result.duration)}` : ''}</div>
          </div>
          <span class="badge ${badge}">${badge}</span>
        </div>
        ${j.status === 'running' || j.status === 'queued' ? `<div class="job-bar"><i style="width:${pct}%"></i></div>
          <div class="job-msg"><span>${escapeHtml(j.message || '')}</span><span>${pct}%</span></div>` : ''}
        ${j.status === 'error' ? `<div class="job-err">${escapeHtml(j.error || 'Failed')}</div>` : ''}
      </div>`;
    })
    .join('');

  $$('.job').forEach((el) => {
    el.addEventListener('click', () => {
      S.selected = el.dataset.job;
      const job = S.jobs.find((j) => j.id === S.selected);
      renderJobs();
      if (job) showPreview(job);
    });
  });
}

function showPreview(job) {
  const wrap = $('#preview-wrap');
  const video = $('#preview');
  const grid = $('#preview-thumbs');
  if (!job || job.status !== 'done' || !job.result) {
    wrap.classList.add('hidden');
    return;
  }
  wrap.classList.remove('hidden');

  const r = job.result;
  const isThumb = r.kind === 'thumbnail' || job.type === 'thumbnail';

  if (isThumb) {
    video.classList.add('hidden');
    video.removeAttribute('src');
    video.dataset.src = '';
    grid.classList.remove('hidden');
    const thumbs = r.thumbs || [];
    grid.innerHTML = thumbs
      .map(
        (t) => `<a href="/api/thumb/${job.id}/${t.n}?download" title="Download thumbnail ${t.n}">
          <img src="/api/thumb/${job.id}/${t.n}?v=${encodeURIComponent(job.endedAt || '')}" alt="Thumbnail ${t.n}" />
        </a>`
      )
      .join('');
    $('#preview-dl').href = thumbs.length ? `/api/thumb/${job.id}/1?download` : '#';
  } else {
    grid.classList.add('hidden');
    grid.innerHTML = '';
    video.classList.remove('hidden');
    const src = `/api/render/${job.id}`;
    if (video.dataset.src !== src) {
      video.dataset.src = src;
      video.src = src;
      video.load();
    }
    $('#preview-dl').href = `${src}?download`;
  }

  $('#preview-meta').innerHTML =
    `${escapeHtml(job.title || job.type)}<br>` +
    (isThumb
      ? `${(r.thumbs || []).length} thumbnail variants · 1280×720`
      : `${r.width}×${r.height} · ${r.fps || 30}fps · ${fmtTime(r.duration)}` +
        (r.scenes ? ` · ${r.scenes} scenes` : '') +
        (r.style ? `<br>ref rhythm ${r.style.avgShot}s · ${r.style.cuts} cuts` : ''));
  $('#preview-manifest').href = `/api/manifest/${job.id}`;
}

/* ------------------------------------------------------------------ */
/* publish kit                                                         */
/* ------------------------------------------------------------------ */
async function openKit() {
  if (!S.selected) return;
  S.kit = null;
  S.kitQc = null;
  $('#kit-body').innerHTML = '<p class="muted">Loading…</p>';
  $('#kit-modal').classList.remove('hidden');
  try {
    const kit = await api(`/api/jobs/${S.selected}/package`);
    let qc = null;
    if (kit.qcUrl) {
      try { qc = await api(kit.qcUrl); } catch {}
    }
    S.kit = kit;
    S.kitQc = qc;
    renderKit(kit, qc);
  } catch (e) {
    $('#kit-body').innerHTML = `<p class="muted">${escapeHtml(e.message)}</p>`;
  }
}

function kitCopyRow(value) {
  return `<div class="copy-row"><input readonly value="${escapeHtml(value)}" /><button class="btn ghost sm" data-copy-field>Copy</button></div>`;
}

function kitSection(title, inner, hint = '') {
  return `<div class="kit-section">
    <div class="kit-label">${escapeHtml(title)}${hint ? ` <span class="hint">${escapeHtml(hint)}</span>` : ''}</div>
    ${inner}
  </div>`;
}

function kitText(value, rows = 4) {
  return `<textarea class="kit-text" rows="${rows}" readonly>${escapeHtml(value || '')}</textarea>
    <div class="kit-actions"><button class="btn ghost sm" data-copy-field>Copy</button></div>`;
}

function renderKit(kit, qc) {
  const parts = [];
  parts.push(
    kitSection(
      'Title options',
      kit.titleOptions.map((t) => kitCopyRow(t)).join('') || '<p class="muted">No title</p>'
    )
  );
  parts.push(kitSection('Description', kitText(kit.description, 7)));
  parts.push(kitSection('Tags', kitText(kit.tags.join(', '), 2), 'comma separated'));
  parts.push(kitSection('Hashtags', kitText(kit.hashtags.join(' '), 2)));

  if (kit.chapters.length) {
    const list = kit.chapters.map((c) => `${c.timestamp}  ${c.label}`).join('\n');
    parts.push(kitSection('Chapters', kitText(list, Math.min(12, kit.chapters.length + 1))));
  } else {
    parts.push(kitSection('Chapters', '<p class="muted">Chapters need at least 60 seconds and three marks ten seconds apart.</p>'));
  }

  if (kit.subtitles) {
    parts.push(
      kitSection(
        'Subtitles',
        `<div class="kit-links">
          <a class="btn ghost sm" href="${kit.subtitles.srt}" download>SRT</a>
          <a class="btn ghost sm" href="${kit.subtitles.vtt}" download>VTT</a>
          <a class="btn ghost sm" href="${kit.subtitles.ass}" download>ASS</a>
        </div>`
      )
    );
  }

  if (qc) {
    const bits = [
      ['length', fmtLen(qc.duration)],
      ['frame', `${qc.width}×${qc.height}`],
      ['fps', String(qc.fps || '—')],
      ['audio', qc.hasAudio ? 'yes' : 'no'],
      ['loudness', qc.lufs != null ? `${qc.lufs} LUFS` : '—'],
      ['true peak', qc.truePeak != null ? `${qc.truePeak} dBTP` : '—'],
    ];
    parts.push(
      kitSection(
        'Quality control',
        `<div class="stats">${bits
          .map(([k, v]) => `<div class="stat"><b>${escapeHtml(String(v))}</b><span>${k}</span></div>`)
          .join('')}</div>`,
        `sampled first ${qc.sampled}s`
      )
    );
  }

  if (kit.thumbnails?.length) {
    parts.push(
      kitSection(
        'Thumbnails',
        `<div class="thumb-grid">${kit.thumbnails
          .map(
            (t) => `<a href="${t.download}" title="Download">
              <img src="/api/thumb/${kit.jobId}/${t.n}" alt="Thumbnail ${t.n}" />
            </a>`
          )
          .join('')}</div>`
      )
    );
  }

  const csv = [
    kit.title,
    kit.description.split('\n')[0],
    kit.tags.join(' '),
    kit.durationText,
    kit.type,
    new Date().toISOString().slice(0, 10),
  ]
    .map(csvCell)
    .join(',');
  parts.push(kitSection('Schedule / CSV row', kitText(csv, 2), 'title, hook, tags, length, type, date'));

  $('#kit-body').innerHTML = parts.join('');
}

function csvCell(value) {
  return `"${String(value ?? '').replace(/"/g, '""')}"`;
}

function buildKitText(kit, qc) {
  const lines = [];
  lines.push(`Title: ${kit.title}`);
  if (kit.titleOptions?.length > 1) {
    lines.push('', 'Alternative titles:');
    kit.titleOptions.slice(1).forEach((t) => lines.push(`- ${t}`));
  }
  lines.push('', 'Description:', kit.description || '');
  lines.push('', `Tags: ${kit.tags.join(', ')}`);
  lines.push('', `Hashtags: ${kit.hashtags.join(' ')}`);
  if (kit.chapters?.length) {
    lines.push('', 'Chapters:');
    kit.chapters.forEach((c) => lines.push(`${c.timestamp} ${c.label}`));
  }
  if (qc) {
    lines.push(
      '',
      'Quality control:',
      `Length: ${fmtLen(qc.duration)} · ${qc.width}×${qc.height} · ${qc.fps || '—'}fps`,
      `Loudness: ${qc.lufs != null ? qc.lufs + ' LUFS' : '—'} · True peak: ${qc.truePeak != null ? qc.truePeak + ' dBTP' : '—'}`
    );
  }
  if (kit.subtitles) {
    lines.push('', `Subtitles: ${kit.subtitles.srt}`);
  }
  return lines.join('\n');
}

async function generateMeta() {
  const script = val('#meta-script').trim();
  if (!script) throw new Error('Paste a script first');
  const duration = checkLength(num('#meta-duration'));
  const kit = await api('/api/metadata', {
    method: 'POST',
    body: JSON.stringify({
      script,
      title: val('#meta-title'),
      duration,
      aspect: val('#meta-aspect'),
      tags: val('#meta-tags'),
    }),
  });
  S.metaKit = kit;
  const out = $('#meta-out');
  out.textContent = buildKitText(kit, null);
  out.classList.remove('hidden');
  $('#meta-copy').classList.remove('hidden');
}

/* ------------------------------------------------------------------ */
/* reference analysis                                                  */
/* ------------------------------------------------------------------ */
async function analyzeReference(uploadId) {
  try {
    const a = await api(`/api/analyze/${uploadId}`, { method: 'POST' });
    S.analysis = a;
    $('#analysis').classList.remove('hidden');
    $('#analysis-stats').innerHTML = [
      ['shots', a.cutCount],
      ['avg shot', `${a.avgShot}s`],
      ['fps', a.fps ? Math.round(a.fps) : '—'],
      ['aspect', a.aspect ? a.aspect.toFixed(2) : '—'],
      ['loudness', a.loudness ? `${a.loudness.integratedLufs} LUFS` : '—'],
      ['cuts/min', a.shotsPerMinute],
    ]
      .map(([k, v]) => `<div class="stat"><b>${escapeHtml(String(v))}</b><span>${k}</span></div>`)
      .join('');
    if (a.colour?.palette?.length) {
      $('#analysis-palette').innerHTML = a.colour.palette.map((c) => `<i style="background:${c}" title="${c}"></i>`).join('');
    }
    $('#analysis-notes').innerHTML = (a.notes || []).map((n) => `<li>${escapeHtml(n)}</li>`).join('');
  } catch (e) {
    toast('Could not analyse the reference: ' + e.message, true);
  }
}

/* ------------------------------------------------------------------ */
/* music beds sync                                                     */
/* ------------------------------------------------------------------ */
function scheduleBedSync(attempt = 0) {
  if (S.beds.length >= 3 || attempt > 10) return;
  setTimeout(async () => {
    try {
      const caps = await api('/api/capabilities');
      if ((caps.music || []).length !== S.beds.length) {
        S.beds = caps.music || [];
        renderBedsList();
        await loadLibrary();
      }
    } catch {}
    scheduleBedSync(attempt + 1);
  }, 6000);
}

/* ------------------------------------------------------------------ */
/* utils                                                               */
/* ------------------------------------------------------------------ */
function fmtSize(bytes) {
  if (!bytes) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let n = bytes;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(n >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
}

function fmtTime(sec) {
  if (!sec || !Number.isFinite(sec)) return '0:00';
  const s = Math.round(sec);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function fmtLen(sec) {
  const s = Math.round(Number(sec) || 0);
  if (s < 60) return `${s}s`;
  if (s < 3600) {
    const m = Math.floor(s / 60);
    const r = s % 60;
    return r ? `${m}m ${r}s` : `${m}m`;
  }
  const h = Math.floor(s / 3600);
  const m = Math.round((s % 3600) / 60);
  return m ? `${h}h ${m}m` : `${h}h`;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch {}
    ta.remove();
  }
  toast('Copied');
}

let toastTimer = null;
function toast(msg, isErr = false) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.toggle('err', isErr);
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3600);
}
