// Synthetic films for testing the page, in the delivery format of production/BRIEF.md section 5:
//
//   media-qa/<work>/film.mp4, film.v.mp4        the whole take, wide and tall, with a tone (AAC)
//   media-qa/<work>/title.mp4, <chapter>.mp4    cut from the film, each beginning on the frame the one before it ends on
//   media-qa/<work>/<name>.jpg, <name>.v.jpg    poster for each: its rest frame (its last frame)
//   media-qa/<work>/chapters.json               [{ id, at, seconds }]
//   media-qa/palette.json                       the ground colour of every clip, for the suite
//
// Each clip is a plain colour of its own with a white bar that travels along the bottom while the clip
// plays (its x says how far the clip has played, 0 at its first frame and 1 at its last). A screenshot
// therefore shows which clip is on screen and roughly which moment of it. Nothing loops: a clip plays
// once and rests on its last frame, as the real films do. The one exception is the file, not the
// picture: performer's chapters.json still carries a "loopFrom" on every other entry, as older deliveries
// did, so that the suite can show the page reads it without error and ignores it.
//
//   node tools/qa/media.mjs [outDir]       (needs ffmpeg; nothing from production/ is used)

import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const out = resolve(process.argv[2] || join(root, 'media-qa'));
const FPS = 24;

// The chapters of every work come from content/en/site.json (their ids are the clips' names), so a new film with new
// chapters needs no change here: `make qa` remakes the synthetic films when the ids differ (tools/qa/run.mjs).
// Lengths are seconds in the film, cycling through a short list so that neighbours differ. trends and effect get no
// film on purpose: a work without a finished film must stay off the page.
const FILMED = ['performer', 'venue', 'search', 'streemim'];
const LENGTHS = [2.5, 3, 2.5, 2, 3, 2.5, 2, 2.5, 3];
export function works() {
  const site = JSON.parse(readFileSync(join(root, 'content/en/site.json'), 'utf8'));
  const out = {};
  for (const p of site.projects) {
    if (!FILMED.includes(p.id)) continue;
    out[p.id] = [['title', 3], ...p.chapters.map((c, i) => [c.id, LENGTHS[i % LENGTHS.length]])];
  }
  return out;
}
export const WORKS = works();

function hsl(h, s, l) {
  const k = (n) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return [f(0), f(8), f(4)].map((v) => Math.round(v * 255));
}

const hex = (rgb) => '0x' + rgb.map((v) => v.toString(16).padStart(2, '0')).join('');

function ffmpeg(args) {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], { stdio: ['ignore', 'inherit', 'inherit'] });
  if (r.status !== 0) throw new Error('ffmpeg failed: ' + args.join(' ').slice(0, 300));
}

// Tagged BT.709, and converted with that matrix: untagged H.264 is decoded by browsers with a
// different matrix than ffmpeg encodes with, and its colours would not match its own posters.
const BT709 = ['-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv'];
const X264 = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-g', String(FPS), ...BT709, '-movflags', '+faststart'];
const TO709 = 'scale=out_color_matrix=bt709:out_range=tv,format=yuv420p';
const KEEP709 = 'scale=in_color_matrix=bt709:in_range=tv:out_color_matrix=bt709:out_range=tv,format=yuv420p';
const TOJPEG = 'scale=in_color_matrix=bt709:in_range=tv:out_color_matrix=bt601:out_range=pc,format=yuvj420p';

/** The film of one work in one cut, built segment by segment with the boundary frame belonging to the clip that ends on it. */
function film(work, list, colours, cut, dir) {
  const [W, H] = cut === 'wide' ? [1920, 1080] : [1080, 1920];
  const suffix = cut === 'wide' ? '' : '.v';
  const bw = 28;
  const bh = Math.round(H * (cut === 'wide' ? 0.12 : 0.06));
  const by = cut === 'wide' ? H - bh - Math.round(H * 0.04) : 1450 - bh; // tall: inside the content zone
  const margin = Math.round(W * 0.04);
  const track = W - 2 * margin - bw;

  // Film frame of each boundary: segment k covers frames (F[k], F[k+1]], the title covers [0, F[1]].
  const F = [0];
  for (const [, s] of list) F.push(F[F.length - 1] + Math.round(s * FPS));
  // Every source lives inside the filter graph: with lavfi inputs, ffmpeg's demuxer threads deadlock on concat.
  const parts = [];
  list.forEach(([id, s], k) => {
    const n = k === 0 ? F[1] + 1 : F[k + 1] - F[k];
    const off = k === 0 ? 0 : 1 / FPS; // clip-local time of the segment's first frame
    const u = `(t+${off})`;
    const barX = `${margin}+${track}*min(${u}\\,${s})/${s}`;
    const d = (n + 2) / FPS;
    parts.push(
      `color=c=${hex(colours[id])}:s=${W}x${H}:r=${FPS}:d=${d}[g${k}];` +
        `color=c=white:s=${bw}x${bh}:r=${FPS}:d=${d}[w${k}];` +
        `[g${k}][w${k}]overlay=x=${barX}:y=${by}:eval=frame,trim=end_frame=${n},setpts=PTS-STARTPTS[s${k}]`,
    );
  });
  const total = F[F.length - 1];
  const fc =
    parts.join(';') +
    ';' +
    list.map((_, k) => `[s${k}]`).join('') +
    `concat=n=${list.length}:v=1:a=0,${TO709}[v];` +
    `sine=frequency=${cut === 'wide' ? 330 : 392}:sample_rate=48000:duration=${(total + 1) / FPS},volume=0.15[a]`;
  const filmPath = join(dir, `film${suffix}.mp4`);
  ffmpeg(['-filter_complex', fc, '-map', '[v]', '-map', '[a]', ...X264, '-c:a', 'aac', '-b:a', '96k', '-frames:v', String(total + 1), filmPath]);

  // Clips: clip k is film frames F[k]..F[k+1] inclusive, so it begins on the frame the one before it ends on.
  list.forEach(([id], k) => {
    const a = F[k];
    const b = F[k + 1];
    ffmpeg(['-i', filmPath, '-vf', `trim=start_frame=${a}:end_frame=${b + 1},setpts=PTS-STARTPTS,${KEEP709}`, '-an', ...X264, join(dir, `${id}${suffix}.mp4`)]);
    ffmpeg(['-i', filmPath, '-vf', `trim=start_frame=${b}:end_frame=${b + 1},setpts=PTS-STARTPTS,${TOJPEG}`, '-frames:v', '1', '-q:v', '3', join(dir, `${id}${suffix}.jpg`)]);
  });
  // The title clip has nothing before it: its first frame is held while the clip loads.
  ffmpeg(['-i', join(dir, `title${suffix}.mp4`), '-vf', `trim=start_frame=0:end_frame=1,setpts=PTS-STARTPTS,${TOJPEG}`, '-frames:v', '1', '-q:v', '3', join(dir, `title${suffix}.first.jpg`)]);
  ffmpeg(['-i', join(dir, `title${suffix}.jpg`), '-q:v', '3', join(dir, `film${suffix}.jpg`)]);
  return F;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (existsSync(out)) rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const palette = {};
  Object.entries(WORKS).forEach(([work, list], w) => {
    const dir = join(out, work);
    mkdirSync(dir, { recursive: true });
    const colours = {};
    list.forEach(([id], k) => {
      colours[id] = hsl((w * 29 + k * 67) % 360, 0.7, k % 2 ? 0.3 : 0.5);
    });
    palette[work] = colours;
    let F;
    for (const cut of ['wide', 'tall']) F = film(work, list, colours, cut, dir);
    const chapters = list.map(([id, s], k) => {
      const e = { id, at: F[k] / FPS, seconds: s };
      // A leftover from older deliveries: read without error and ignored (see the header).
      if (work === 'performer' && k % 2 === 0) e.loopFrom = 2;
      return e;
    });
    writeFileSync(join(dir, 'chapters.json'), JSON.stringify(chapters, null, 1) + '\n');
    console.log(`${work}: ${list.length} clips, ${F[F.length - 1] / FPS} s`);
  });
  writeFileSync(join(out, 'palette.json'), JSON.stringify(palette, null, 1) + '\n');
  console.log(`written to ${out}`);
}
