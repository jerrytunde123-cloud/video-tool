# Restyle Studio

A local-first video studio that standardises, restyles and generates video from
footage, images and text. Runs entirely on your device — Node.js plus ffmpeg, no
cloud, no accounts, no uploads leaving the machine.

---

## Read this first: what this app will *not* do

You asked for something that "beats YouTube copyright infringement policy".
This app does not do that, and no honest tool can.

**Why:** YouTube's Content ID compares audio and video fingerprints against a
database owned by rights holders. Re-encoding, pitch-shifting, mirroring,
cropping, speed changes or adding noise do not change who owns the underlying
work. Those tricks are what people mean by "beating Content ID" — and they are
still infringement. Deliberately engineering around a detection system can
aggravate a claim into a strike, a terminated channel or a DMCA claim, because
it shows intent.

**What actually keeps a channel publishable:**

1. Publish footage you shot, or footage with a written licence.
2. Use music you are licensed to use. The beds in this app are generated locally
   and released CC0.
3. Add genuine transformation — your commentary, analysis, criticism. Whether
   that is fair use is a legal question, not a filter setting.
4. Keep records. Every render here writes a manifest with a hash of each input
   and the rights declaration you gave.
5. Check with the platform's own copyright tools before you publish.

So the app is built the other way around: **it transforms material you are
allowed to use, and it generates original material.** It will not launder
someone else's video.

---

## What it does

| Mode | Input | Output |
| --- | --- | --- |
| **Restyle** | Your video | Standardised MP4: reframe, colour-normalise, denoise, stabilise, loudness-normalised to −14 LUFS, burned-in captions, optional music, voiceover, SFX and watermark |
| **Text → video** | A script | Captioned kinetic-typography video on generated gradient scenes, auto-scored |
| **Images → video** | Stills | Ken Burns motion (zoom/pan), fades, music, optional narration and watermark |
| **Toon / stylise** | Your video | Flat cel-shaded posterised look, two intensities |
| **Style match** | Your footage + a reference | Applies the reference's aspect, frame rate, colour statistics, loudness and cut rhythm to *your* clip |
| **Sports edit** | Your match footage (+ optional reference) | Beat-snapped highlight reel: action detection, slow-mo replays, freeze frame, tracking ring/arrow, grade, music/SFX mix, 9:16 · 16:9 · 1:1 |
| **Thumbnails** | A finished video | 1–6 headline variants as 1280×720 PNGs |

Every mode shares one render engine: deterministic ffmpeg filter graphs, built
from the options you pick, so a render can always be reproduced. Renders queue
and run one at a time, so you can stack a long-form export, a Short and a
thumbnail pass without babysitting the process.

### Length: 5 seconds to 120 minutes

Every recipe accepts a length between **5 seconds and 120 minutes (7,200 s)**.
Restyle, Toon and Style match default to the whole clip; Text and Images accept a
target length; Images lengthens each still automatically when the target needs
more time than 600 frames would cover. The server rejects anything outside the
range with `DURATION_RANGE`, rather than silently truncating.

Format presets on each panel switch between **Shorts (9:16, 30 s)**,
**Long-form (16:9, 10 min)** and **Square (1:1, 60 s)** in one tap.

### Captions and subtitles

Restyle accepts either a pasted script (auto-timed and distributed across the
clip) or an imported **SRT/VTT** file. Imported cues are burned into the video
with their original timings and are exported again from the publish kit as SRT,
VTT and ASS. Parsing happens in the browser; the subtitle file is never uploaded.

### Sound bank

The **Sound bank** tab is a persistent, local audio library:

- upload music, SFX, voice or ambience; each asset gets duration, LUFS, true-peak,
  channel count and sample rate measured on import
- category, licence, tags and notes on every asset
- search and filter, preview in the browser, rename, change licence, delete
- the three generated CC0 beds appear automatically as read-only assets
- bank sounds are selectable in every music picker (`lib:<asset-id>`), in the SFX
  cue builder and as voiceover sources
- every render manifest records the bank asset's name and SHA-256

Uploaded audio is stored under `data/library/` with metadata in
`data/library.json`. Nothing leaves the device.


### Style match — what it copies and what it never touches

It measures the reference with `ffprobe`, scene-change detection,
`signalstats`/frame sampling and `loudnorm`:

- resolution, aspect ratio, frame rate
- timestamps of hard cuts → average shot length and cuts-per-minute
- average colour, palette and saturation
- integrated loudness (LUFS)

(The matched loudness is clamped to −16…−12 LUFS so a quiet reference cannot
make your upload quiet.)

It then applies those numbers to **your** footage: same aspect and fps, a graded
colour balance pulled toward the reference's statistics, audio normalised to the
reference's loudness, and optionally a re-cut of your own clip into shots that
match the reference's rhythm.

It never extracts a single frame, audio sample or clip from the reference. The
reference is only ever measured. Feeding it someone else's video gives you a
style recipe for your own footage — not their footage.

This is a heuristic, not a neural style transfer. It matches *grammar* (pacing,
colour, loudness), not *content*.

---

### Sports edit — highlight reels from your own footage

The **Sports edit** tab turns a full match recording into a short, edited reel:

1. drop your match footage and, optionally, a reference edit
2. pick length, aspect (9:16 / 16:9 / 1:1), resolution (720 / 1080 / 2160),
   overlay, transitions, replays and audio treatment
3. **Analyse & build plan** — the server measures both clips and proposes a timeline
4. review the timeline: every segment can be trimmed, split, duplicated,
   reordered, slowed, relabelled and given its own transition/overlay
5. nudge the tracking ring with X/Y/size controls if the motion blob drifts
6. **Preview (fast)** for a 640-px proxy, then **Render final**

What the analysis actually does:

- **Motion + audio highlight scoring** over the whole recording (frame
  difference, motion-blob centroid/size, global camera shift, audio energy and
  onsets). Up to 36 candidate windows are scored and the strongest ones become
  clips.
- **Beat grid** from the reference (or your own footage if no reference is
  given): autocorrelation BPM, onset peaks and a half-beat grid. Cut durations
  snap toward that grid and the plan records `beat.bpm`.
- **Reference style** from cuts, colour statistics and loudness — exactly like
  Style match, and never copied.
- **Tracking** is a motion-blob path, interpolated and smoothed. It follows the
  dominant moving object, not a shirt number.
- **Replays** repeat the action at 0.5× with the same tracking path; **freezes**
  pull a single frame and hold it; transitions are `fade`, `cut` or `flash`.
  Segments are snapped to whole frames, so the joined reel does not drift out
  of sync over a long timeline.
- **Export** is H.264 by default, H.265/HEVC on request, at 720/1080/2160 and
  9:16, 16:9 or 1:1. 4K and HEVC are CPU-heavy on a phone: run **Preview** first.

Audio options are explicit: **preserve original**, **enhance original**
(default, gentle compression + music bed), **mix with music** or **music only**.
The preset fills three level sliders — original, music and SFX — which you can
then trim independently.
Original commentary/crowd is kept by default; music is side-chain ducked under
it; the mix is loudness-normalised to −14 LUFS (or the reference's measured
loudness, clamped to −20…−9) with a −1.5 dBTP ceiling.
Locally generated CC0 whoosh/impact/riser cues are placed on the intro, replay
and outro.

**Honest limits.** There is no OpenCV, PyTorch, YOLO or OCR in this build, so the
analysis cannot recognise goals, players, ball trajectories, scoreboards or
commentary words. It finds *changes and movement*, not semantics. Review the
selection and the tracking before publishing; the plan is editable precisely
because the assistant gets it wrong sometimes. Reference frames and audio are
never reused — only measured.

---

## Requirements

- Node.js 18+ (tested on 26)
- ffmpeg with `libx264`, `aac`, `drawtext`/`freetype`, `gradients`, `subtitles`
- A font file for captions (Android system fonts are auto-detected)

Install ffmpeg for your platform:

```bash
# Termux / Android
pkg install nodejs ffmpeg

# Debian / Ubuntu
sudo apt install nodejs ffmpeg

# macOS (Homebrew)
brew install node ffmpeg

# Windows (PowerShell)
winget install OpenJS.NodeJS Gyan.FFmpeg
```

On Windows and macOS, reopen the terminal after installing so the new `PATH`
is picked up. The server also looks in common install folders, and you can
always point it at the binary explicitly:

```bash
# macOS / Linux
FFMPEG_BIN=/full/path/to/ffmpeg FFPROBE_BIN=/full/path/to/ffprobe node server.mjs

# Windows PowerShell
$env:FFMPEG_BIN="C:\ffmpeg\bin\ffmpeg.exe"
$env:FFPROBE_BIN="C:\ffmpeg\bin\ffprobe.exe"
node server.mjs
```

Verify:

```bash
ffmpeg -hide_banner -filters | grep -E "drawtext|gradients"
ffmpeg -hide_banner -encoders | grep libx264
```

## Run

```bash
cd restyle-studio
node server.mjs
```

Open <http://localhost:8787>. To use it from another device on the same Wi-Fi,
open `http://<phone-ip>:8787`.

Environment variables:

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8787` | HTTP port |
| `HOST` | `0.0.0.0` | Bind address |
| `FFMPEG_BIN` / `FFPROBE_BIN` | auto | Full path to the binaries (also accepts `FFMPEG_PATH` / `FFPROBE_PATH`) |
| `CAPTION_FONT` | auto | Path to a `.ttf` for captions |

## Privacy and storage

Everything lives under `data/`:

```
data/uploads/     raw inputs
data/renders/     finished MP4s/PNGs + <job>.rights.json manifests
data/music/       generated CC0 music beds
data/library/     sound-bank audio
data/library.json sound-bank metadata
data/jobs.json    job history
```

There are no outbound network calls. Delete `data/` to reset.

## Rights gate and provenance

A render is refused until you make a rights declaration in the app (own footage,
licence, CC0, CC BY, public domain). The declaration is stored with each render
alongside SHA-256 hashes of every input, in `<job>.rights.json`. That file is a
record of what *you* asserted — it is not a licence and has no legal force.

## API

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/capabilities` | ffmpeg version, encoder, filters, fonts, music beds, sound bank, length limits |
| `POST` | `/api/upload?name=<file>` | Raw-body upload, returns `{ id, name, size, kind, probe }` |
| `GET` | `/api/library` | Sound bank: assets, categories, licences, counts |
| `POST` | `/api/library` | Add a sound from an existing audio upload (`{ uploadId, name, category, licence, tags, notes }`) |
| `PATCH` | `/api/library/:id` | Rename, recategorise, change licence/tags/notes |
| `DELETE` | `/api/library/:id` | Remove a sound (generated beds are read-only) |
| `GET` | `/api/library/:id/audio` | Stream a bank sound |
| `POST` | `/api/jobs` | Create a render job (requires `rights.attested`) |
| `GET` | `/api/jobs` | List jobs |
| `GET` | `/api/jobs/:id` | Job status, progress, log |
| `DELETE` | `/api/jobs/:id` | Delete a job, its render(s) and manifest |
| `GET` | `/api/render/:id` | Rendered MP4/PNG (supports Range; `?download` to attach) |
| `GET` | `/api/thumb/:id/:n` | Thumbnail PNG variant 1–6 |
| `GET` | `/api/jobs/:id/subs?format=srt\|vtt\|ass` | Caption export |
| `GET` | `/api/jobs/:id/qc` | Duration, frame size, fps, LUFS, true peak |
| `GET` | `/api/jobs/:id/package` | Publish kit: title options, description, tags, hashtags, chapters, subtitle links, thumbnails |
| `POST` | `/api/metadata` | Standalone title/description/tags/chapters generator from a script |
| `GET` | `/api/manifest/:id` | Rights manifest for a render |
| `POST` | `/api/analyze/:uploadId` | Reference style profile |
| `POST` | `/api/sports/analyze` | Analyse footage + optional reference, return profile, highlights and an editable plan |
| `POST` | `/api/sports/plan` | Rebuild a sports plan from cached analysis with new options |
| `GET` | `/api/sports/waveform/:uploadId` | Cached waveform PNG for the footage/reference |

Job types: `standardize`, `text2video`, `image2video`, `toon`, `stylematch`,
`sports`, `thumbnail`. Audio/overlay inputs may be an upload id, `bed:<file>` or
`lib:<asset-id>`. `options.sfx` is `[{ id, at, gain }]` (up to 8 cues).
`options.cues` is `[{ start, end, text }]` for imported captions (up to 2,000).
Sports jobs take `options.plan` (the JSON timeline), optional `options.preview`,
and can include `inputs.reference`, `inputs.music` and `inputs.logo`.


Example:

```bash
ID=$(curl -s -X POST --data-binary @clip.mp4 \
  "http://localhost:8787/api/upload?name=clip.mp4" | jq -r .id)

curl -s -X POST http://localhost:8787/api/jobs \
  -H 'content-type: application/json' \
  -d "{\"type\":\"standardize\",\"inputs\":{\"source\":\"$ID\"},
       \"options\":{\"aspect\":\"9:16\",\"res\":\"1080\",\"fit\":\"crop\"},
       \"rights\":{\"attested\":true,\"license\":\"own\"}}"
```

## File map

```
server.mjs           HTTP server, uploads, job queue, rights gate, manifests
lib/ffmpeg.mjs       ffmpeg/ffprobe wrappers, capability detection, progress
lib/pipeline.mjs     all six render recipes, captions, QC, subtitle export
lib/refstyle.mjs     reference measurement (cuts, colour, loudness)
lib/sports/          sports analysis + renderer
  audio.mjs          PCM decode, onsets, BPM autocorrelation, beat grid, energy
  scenes.mjs         hard cuts, freezes, luma timeline
  vision.mjs         streaming frame diff, motion blobs, camera shift, tracking
  profile.mjs        reference sports profile (cuts/colour/beats/style)
  footage.mjs        football highlight scoring and tracking
  plan.mjs           editable beat-snapped timeline builder
  sfx.mjs            locally generated CC0 sports cues
  render.mjs         segment renderer, overlays, two-pass audio mix, mux
  cache.mjs          analysis cache keyed by upload id
lib/beds.mjs         locally synthesised CC0 music beds
lib/library.mjs      sound bank: audio analysis, metadata, persistence
lib/providers.mjs    extension point for external generative models
public/              UI (no build step, plain HTML/CSS/JS)
scripts/e2e.mjs      end-to-end test: all modes, bank, subs, QC, kit
scripts/verify.mjs   rights gate, duration bounds, manifests, pacing, streams
scripts/sports-e2e.mjs  synthetic match clip → analysis → plan → renders (H.264/H.265)
scripts/check-ffmpeg.mjs  prints resolved ffmpeg/ffprobe paths, versions, codecs, filters
```

## Testing

With the server running:

```bash
node scripts/e2e.mjs      # renders every mode + sound bank/toolkit checks
node scripts/verify.mjs   # rights gate, duration bounds, manifests, pacing
node scripts/sports-e2e.mjs  # synthetic football clip → plan → 9:16/H.265 renders
```

Both print a pass/fail line per check. `test-assets/` holds small synthetic
clips and stills; nothing copyrighted. Long renders are configurable but the
tests stay short (5–18 seconds) so a full run finishes in a few minutes.

## Generative providers

The built-in text mode is typography — real, deterministic, no model. Neural
text-to-video, image animation and 3D characters need a hosted model.

`lib/providers.mjs` defines the interface and ships disabled. To wire one up,
implement `generateVideo()` there and call it from `renderJob()` in
`lib/pipeline.mjs`. You are responsible for that provider's licence and for the
rights to whatever it produces.

## Troubleshooting

**"ffmpeg missing" / `spawn ffmpeg ENOENT`** — ffmpeg is not installed or not
on `PATH`. Install it (see Requirements) and restart the server. If it is
installed somewhere unusual, set `FFMPEG_BIN` (and usually `FFPROBE_BIN`) to the
full executable path. On macOS Homebrew it is usually `/opt/homebrew/bin/ffmpeg`.

First run this to see exactly what the server found:

```bash
node scripts/check-ffmpeg.mjs
```

On Windows:

```powershell
winget install --id Gyan.FFmpeg -e --accept-source-agreements --accept-package-agreements
# close this PowerShell window, open a new one, then:
where.exe ffmpeg
ffmpeg -version
```

PATH is captured when a terminal starts, so a server started in the old window
still cannot see a fresh install. If `where.exe` finds nothing but winget says
the package is installed, point the app at the binaries directly:

```powershell
$ff = (Get-ChildItem "$env:LOCALAPPDATA\Microsoft\WinGet\Packages" -Directory -Filter "*FFmpeg*" |
  ForEach-Object { Get-ChildItem $_.FullName -Recurse -Filter ffmpeg.exe } |
  Select-Object -First 1).FullName
$env:FFMPEG_BIN = $ff
$env:FFPROBE_BIN = Join-Path (Split-Path $ff) 'ffprobe.exe'
node server.mjs
```

Or, for a manual unzip such as `C:\ffmpeg\bin`:

```powershell
$env:FFMPEG_BIN = "C:\ffmpeg\bin\ffmpeg.exe"
$env:FFPROBE_BIN = "C:\ffmpeg\bin\ffprobe.exe"
node server.mjs
```

The server also searches Winget's `Links` and package folders, Scoop shims,
Chocolatey's `bin`, `C:\ffmpeg\bin` and the usual Program Files locations, so
a normal install is found without editing `PATH`.

**Captions missing** — the font could not be found. Set `CAPTION_FONT` to a real
`.ttf` path. Check `GET /api/capabilities` for the detected font.

**Uploads fail on Android** — files chosen from other apps may be scoped-storage
placeholders. Copy them into `~/` first, then upload.

**Renders are slow** — everything is CPU. 720p is roughly 2–4× faster than 1080p.
Stylise is the heaviest mode (per-frame filters).

**Port already in use** — `PORT=8788 node server.mjs`.
