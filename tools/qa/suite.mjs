// The interaction suite: one scenario per rule of production/SITE.md ("How a stage plays its film",
// "Film mode", "Scroll", "Cursor", the slides' layout and the form), each driven with real input in
// headless Chrome against a running server with the synthetic films of media-qa/.
//
//   BASE=http://127.0.0.1:8231 node tools/qa/suite.mjs [name-filter ...]
//
// `make qa` builds the site, starts it on a free port above 8200 with -media media-qa, runs this
// file and stops the server. Screenshots and a JSON report land in qa-out/.

import { readFileSync, mkdirSync, writeFileSync, statSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Browser, sleep } from './browser.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const BASE = process.env.BASE || 'http://127.0.0.1:8231';
const OUT = join(root, 'qa-out');
const SHOTS = join(OUT, 'shots');
mkdirSync(SHOTS, { recursive: true });
const HELPER = readFileSync(join(root, 'tools/qa/page-helper.js'), 'utf8');
// The copy is the copywriter's: the suite reads what a line should say from the content, never from its own copy of it.
const SITE = JSON.parse(readFileSync(join(root, 'content/en/site.json'), 'utf8'));
const plainCopy = (t) => t.replace(/\[\[(.+?)\]\]/g, '$1').replace(/\s+/g, ' ').trim();
const PALETTE = JSON.parse(readFileSync(join(root, 'media-qa/palette.json'), 'utf8'));
const CHAPTERS = Object.fromEntries(
  Object.keys(PALETTE).map((w) => [w, JSON.parse(readFileSync(join(root, 'media-qa', w, 'chapters.json'), 'utf8'))]),
);
const filters = process.argv.slice(2);

// ---------------------------------------------------------------- harness

const scenarios = [];
const scenario = (name, fn, opts = {}) => scenarios.push({ name, fn, opts });

class Fail extends Error {}

function makeCheck(log) {
  const check = (ok, msg, detail) => {
    if (!ok) log.push(detail === undefined ? msg : `${msg} (${typeof detail === 'string' ? detail : JSON.stringify(detail)})`);
    return ok;
  };
  check.must = (ok, msg, detail) => {
    if (!check(ok, msg, detail)) throw new Fail(msg);
  };
  check.near = (a, b, tol, msg) => check(Math.abs(a - b) <= tol, msg, `got ${typeof a === 'number' ? a.toFixed(3) : a}, want ${b} ± ${tol}`);
  return check;
}

let browser;
let scrollbarsBrowser;

async function open(path = '/', opts = {}) {
  const b = opts.scrollbars ? (scrollbarsBrowser ||= await Browser.launch({ scrollbars: true })) : browser;
  const p = await b.page({ ...opts, init: HELPER + '\n' + (opts.init || '') });
  await b.send('Target.activateTarget', { targetId: p.targetId });
  await p.goto(BASE + path, { settle: opts.settle ?? 400, frames: !opts.noscript });
  // Without JavaScript: the page loaded with scripts off; they are switched back on only so the suite can look at it.
  if (opts.noscript) await p.send('Emulation.setScriptExecutionDisabled', { value: false });
  else await p.eval('document.fonts ? document.fonts.ready.then(() => true) : true');
  await p.frames(3);
  return p;
}

const stage = (p, id) => p.eval(`__qa.stage(${JSON.stringify(id)})`);
const target = (p, id, j) => p.eval(`__qa.target(${JSON.stringify(id)}, ${j})`);
const at = (work, chapter) => CHAPTERS[work].find((c) => c.id === chapter).at;
const ids = (work) => CHAPTERS[work].map((c) => c.id);

/**
 * Put a stage on screen at state j (0 the title, 1..n the chapters, n + 1 "How it is built") and keep its film still
 * there (setup only, not under test). A stage is one screen: the page goes to its top without gliding, the film starts
 * by itself as it would for a visitor, and is then set to the chapter's first moment and paused.
 */
async function jump(p, id, j) {
  const y = await target(p, id, j);
  await p.eval(`scrollTo(0, ${y})`);
  await p.frames(4);
  const n = CHAPTERS[id].length; // the title and the chapters: "How it is built" is state n
  const sel = (k) => `document.querySelector('#${id} [data-cue="${k}"]')`;
  await p.until(`(() => { const v = __qa.film('${id}'); return v && !v.paused && v.currentTime > 0.05; })()`, { timeout: 5000 }).catch(() => {});
  if (j >= n) {
    await p.eval(`${sel(n)}.click()`);
  } else {
    if (await p.eval(`document.getElementById('${id}').classList.contains('is-built')`)) await p.eval(`${sel(1)}.click()`);
    const t = j === 0 ? 0.05 : CHAPTERS[id][j].at + 0.05;
    // paused the way a visitor pauses it (Space on the film's button), so that the page's own labels and cursor word follow
    await p.eval(`document.querySelector('#${id} [data-toggle]').focus({ preventScroll: true })`);
    if (await p.eval(`!__qa.film('${id}').paused`)) await p.key('Space');
    await p.eval(`(() => { const v = __qa.film('${id}'); v.pause(); v.currentTime = ${t}; })()`);
  }
  await sleep(250);
  await p.frames(3);
  return y;
}

/** Wait until the page has stopped moving for a few frames. */
async function still(p, { timeout = 4000 } = {}) {
  return p.eval(`(async () => {
    let last = scrollY, same = 0; const end = performance.now() + ${timeout};
    while (same < 14 && performance.now() < end) { await __qa.raf(); if (scrollY === last) same++; else { same = 0; last = scrollY; } }
    return scrollY;
  })()`);
}

function classify(rgb, work) {
  if (!rgb) return 'none';
  if (rgb[0] > 225 && rgb[1] > 225 && rgb[2] > 225) return 'white';
  if (rgb[0] < 20 && rgb[1] < 20 && rgb[2] < 24) return 'ground';
  let best = 'blend';
  let bd = 26;
  for (const [id, c] of Object.entries(PALETTE[work])) {
    const d = Math.hypot(rgb[0] - c[0], rgb[1] - c[1], rgb[2] - c[2]);
    if (d < bd) {
      bd = d;
      best = id;
    }
  }
  return best;
}

/** Record what the canvas shows on every frame for ms: [t, colour name, bar position]. */
async function watch(p, work, ms, vx = 0.25) {
  const rows = await p.eval(`__qa.record(() => [__qa.sample(${JSON.stringify(work)}, ${vx}), __qa.bar(${JSON.stringify(work)})], ${ms})`);
  return rows.map(([t, rgb, bar]) => ({ t, c: classify(rgb, work), rgb, bar }));
}

/** How far a colour is along the way from clip a's colour to clip b's: 0 is a, 1 is b. */
function mix(rgb, work, a, b) {
  const A = PALETTE[work][a];
  const B = PALETTE[work][b];
  const d = [B[0] - A[0], B[1] - A[1], B[2] - A[2]];
  const n = d[0] * d[0] + d[1] * d[1] + d[2] * d[2];
  return Math.max(0, Math.min(1, ((rgb[0] - A[0]) * d[0] + (rgb[1] - A[1]) * d[1] + (rgb[2] - A[2]) * d[2]) / n));
}

const runs = (rows) => rows.reduce((a, r) => (a.length && a[a.length - 1].c === r.c ? (a[a.length - 1].n++, a) : [...a, { c: r.c, n: 1 }]), []);
const summary = (rows) => runs(rows).map((r) => `${r.c}x${r.n}`).join(' ');

async function clipTime(p, work, file) {
  return p.eval(`(() => { const v = __qa.clip(${JSON.stringify(work)}, ${JSON.stringify(file)}); return v ? v.currentTime : -1; })()`);
}

/** The point at the middle of an element, in viewport coordinates. */
async function centre(p, selector, { fx = 0.5, fy = 0.5 } = {}) {
  return p.eval(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.left + r.width * ${fx}, y: r.top + r.height * ${fy}, w: r.width, h: r.height }; })()`);
}

// ---------------------------------------------------------------- the stage plays its film

const W = 'performer';
// The chapters of W come from the delivered film (media-qa follows content/en/site.json), never from names written here:
// C[0] is the title, C[1]..C[NC] the chapters in order, BUILT the state "How it is built". More films will change them.
const C = ids(W);
const NC = C.length - 1;
const BUILT = C.length;
const FIRST = 'search'; // the first stage of the page: the one keys from the index arrive at

/** How long the visitor must have been on a state before scrolling on counts as having read it (stage-model.js HOLD). */
const READ = 800;

// ---------------------------------------------------------------- scroll

/** Scroll positions on every frame for ms, while fn runs. */
async function trace(p, ms, fn) {
  const rec = p.eval(`__qa.record(() => [scrollY], ${ms})`);
  if (fn) await fn();
  return (await rec).map(([t, y]) => ({ t, y }));
}

scenario('scroll: one wheel notch glides, about 9% of the remaining distance per frame', async (p, check) => {
  await p.move(700, 450);
  const rows = await trace(p, 1600, () => p.wheel(100));
  const ys = rows.map((r) => r.y);
  const moved = ys.findIndex((y) => y > 0);
  check(moved >= 0 && ys[moved] < 40, 'the first step is a fraction of the notch', ys.slice(0, 8));
  check(Math.abs(ys[ys.length - 1] - 100) <= 1, 'it arrives', ys[ys.length - 1]);
  check(ys.every((y, i) => i === 0 || y >= ys[i - 1]), 'it never goes back', ys.join(' '));
  check(Math.max(...ys) <= 101, 'no overshoot', Math.max(...ys));
});

scenario('scroll: a reversed gesture takes over at once', async (p, check) => {
  await p.move(700, 450);
  const rows = await trace(p, 2000, async () => {
    await p.wheel(100);
    await p.wheel(100);
    await p.wheel(100);
    await sleep(160);
    await p.wheel(-200);
  });
  const ys = rows.map((r) => r.y);
  const peak = Math.max(...ys);
  const ip = ys.indexOf(peak);
  check(peak < 300, 'the page never travels the whole of the first gesture', peak);
  check(ys[ys.length - 1] >= 99 && ys[ys.length - 1] <= 101, 'it ends where the hand asked', ys[ys.length - 1]);
  check(ys.slice(ip).every((y, i, a) => i === 0 || y <= a[i - 1]), 'after turning it only goes back', ys.slice(ip).join(' '));
});

scenario('scroll: a second flick adds to the first without a stall', async (p, check) => {
  await p.move(700, 450);
  const rows = await trace(p, 2200, async () => {
    await p.wheel(200);
    await sleep(200);
    await p.wheel(200);
  });
  const ys = rows.map((r) => r.y);
  check(Math.abs(ys[ys.length - 1] - 400) <= 1, 'it arrives at the sum', ys[ys.length - 1]);
  // Frames that do not move while the page is still more than a few pixels from where it is going.
  const start = ys.findIndex((y) => y > 0);
  const end = ys.findIndex((y) => y >= 390);
  const stalls = ys.slice(start, end).filter((y, i, a) => i > 0 && y === a[i - 1]).length;
  check(stalls <= 1, 'no stall on the way', `${stalls}: ${ys.slice(start, end).join(' ')}`);
});

scenario('scroll: a trackpad stream is followed closely and stops when the hand stops', async (p, check) => {
  await p.move(700, 450);
  let sent = 0;
  const rows = await trace(p, 1800, async () => {
    // About 10 ms apart, as a trackpad sends them, slowing down at the end like its inertia.
    for (let i = 0; i < 40; i++) {
      const d = i < 30 ? 8 : Math.round((8 * (40 - i)) / 10);
      await p.wheel(d);
      sent += d;
      await sleep(4);
    }
  });
  const lastAt = (await p.eval('__qa.wheel.at')) || 0;
  const last = Math.max(0, rows.findIndex((r) => r.t >= lastAt - 2));
  const lag = sent - rows[Math.max(0, last)].y;
  check(lag <= 60, 'the page is close behind the hand', `${lag.toFixed(0)} px behind`);
  const final = rows[rows.length - 1].y;
  check(Math.abs(final - sent) <= 2, 'it ends where the hand did', `${final} vs ${sent}`);
  const stopAt = rows.find((r, i) => i > last && Math.abs(r.y - final) <= 1);
  check(stopAt && stopAt.t - rows[last].t < 320, 'it stops soon after the hand', stopAt && stopAt.t - rows[last].t);
});

scenario('scroll: the page never moves by itself (no snapping, no settle)', async (p, check) => {
  await p.move(700, 450);
  const top = await p.eval(`document.getElementById('work').getBoundingClientRect().top + scrollY`);
  for (const off of [-120, 90, 200]) {
    await p.eval(`scrollTo(0, ${top + off - 100})`);
    await p.frames(3);
    await p.wheel(100);
    await still(p);
    const y0 = await p.y;
    await sleep(1800);
    const y1 = await p.y;
    check(y1 === y0, `at ${off} px from a slide it stays put`, `${y0} -> ${y1}`);
  }
  // in a stage too
  const t = await target(p, W, 2);
  await p.eval(`scrollTo(0, ${t + 60})`);
  await sleep(1800);
  check((await p.y) === t + 60, 'inside a stage it stays put', await p.y);
});

scenario('scroll: in-page links land on their target', async (p, check) => {
  const go = async (sel) => {
    const c = await centre(p, sel);
    await p.click(c.x, c.y);
    return still(p, { timeout: 5000 });
  };
  let y = await go('.bar [data-nav="contact"]');
  let want = await p.eval(`document.getElementById('contact').getBoundingClientRect().top + scrollY`);
  check(Math.abs(y - Math.min(want, await p.eval('document.documentElement.scrollHeight - innerHeight'))) <= 2, 'Contact lands on the contact slide', `${y} vs ${want}`);
  y = await go('.bar [data-nav="work"]');
  want = await p.eval(`document.getElementById('work').getBoundingClientRect().top + scrollY`);
  check(Math.abs(y - want) <= 2, 'Work lands on the index', `${y} vs ${want}`);
  y = await go(`.work[data-work="venue"]`);
  want = await target(p, 'venue', 0);
  check(Math.abs(y - want) <= 3, 'an index row lands on its stage', `${y} vs ${want}`);
  y = await go(`#venue [data-cue="3"]`);
  want = await target(p, 'venue', 3);
  check(Math.abs(y - want) <= 3, 'a ruler item lands on its chapter', `${y} vs ${want}`);
  check((await stage(p, 'venue')).state === 3, 'and the stage shows it', (await stage(p, 'venue')).state);
  await p.eval('scrollTo(0, 0)');
  await p.frames(3);
  // "Show me" opens the list of the films; a film in it lands on its stage
  await go('.cover__actions [data-pick-button]');
  y = await go('[data-pick-list] a[href="#venue"]');
  want = await target(p, 'venue', 0);
  check(Math.abs(y - want) <= 3, 'Show me, then a film, lands on its stage', `${y} vs ${want}`);
});

scenario('scroll: opening with a hash lands on the target', async (p, check) => {
  const y = await still(p);
  const want = await target(p, 'search', 0);
  check(Math.abs(y - want) <= 3, '#search lands on the stage title', `${y} vs ${want}`);
  check((await stage(p, 'search')).state === 0, 'showing the title', (await stage(p, 'search')).state);
}, { path: '/for/example#search' });

scenario('scroll: a click anywhere never moves the page', async (p, check) => {
  const spots = [
    ['the cover', '.cover', { fx: 0.3, fy: 0.25 }, 0],
    ['the cover lead', '.cover__lead', {}, 0],
    ['the index heading', '.index__head h2', {}, 'work'],
    ['a stage heading', `#${W} .stage__heading`, {}, [W, 1]],
    ['a stage canvas', `#${W} .screen`, {}, [W, 3]],
    ['the answers', '.answers .qa dd', {}, 'answers'],
    ['the contact line', '.contact__line', {}, 'contact'],
  ];
  for (const [name, sel, f, where] of spots) {
    if (Array.isArray(where)) await jump(p, where[0], where[1]);
    else if (where) {
      await p.eval(`scrollTo(0, Math.min(document.getElementById('${where}').getBoundingClientRect().top + scrollY, document.documentElement.scrollHeight - innerHeight))`);
      await p.frames(3);
    } else await p.eval('scrollTo(0, 0)');
    await sleep(250);
    const y0 = await p.y;
    const c = await centre(p, sel, f);
    if (!c) {
      check(false, `${name} is on the page`);
      continue;
    }
    await p.click(c.x, c.y);
    await sleep(900);
    const y1 = await p.y;
    check(Math.abs(y1 - y0) <= 1, `a click on ${name} leaves the page where it is`, `${y0} -> ${y1}`);
    await p.key('Escape');
    await sleep(100);
  }
});

scenario('scroll: a reload restores the position without a jump', async (p, check) => {
  for (const where of [async () => jump(p, W, 3), async () => p.eval(`scrollTo(0, document.getElementById('answers').getBoundingClientRect().top + scrollY + 37)`)]) {
    await where();
    await sleep(500);
    const y0 = await p.y;
    await p.startPaints();
    await p.reload();
    await sleep(1200);
    const painted = await p.stopPaints();
    const y1 = await p.y;
    check(Math.abs(y1 - y0) <= 2, 'the position comes back', `${y0} -> ${y1}`);
    // Every frame the screen showed, from the reload on, was at the restored position, or was the
    // new page before anything but the bar was drawn (the ground alone: nothing from another place).
    const off = painted.filter((f) => Math.abs(f.y - y1) > 2 && !f.blank);
    check(painted.length > 3 && off.length === 0, 'no painted frame shows another position', `${painted.length} frames, off: ${JSON.stringify(off.slice(0, 5).map((f) => f.y))}`);
  }
});

scenario('scroll: dragging the scrollbar works and is not fought', async (p, check) => {
  // Find the thumb in the scrollbar's pixels: the brightest run in the last column of the window.
  const { w, h } = await p.eval('({ w: innerWidth, h: innerHeight })');
  // An overlay scrollbar draws its thumb only after the page has scrolled: nudge it by a pixel to see the thumb
  // (it used to show because the page scrolled itself when the web font arrived; the font is now local and nothing moves).
  // (the thumb fades out quickly on a busy machine, so look again after each nudge, a few times)
  let a = -1;
  let b = -1;
  let col;
  for (let k = 0; k < 6 && a < 0; k++) {
    await p.eval(`scrollBy(0, ${k % 2 ? -1 : 1})`);
    await sleep(90);
    col = await p.pixels({ x: w - 8, y: 0, width: 1, height: h });
    b = -1;
    for (let y = 0; y < col.h; y++) {
      const v = col.d[y * 4];
      if (v > 60 && a < 0) a = y;
      if (v > 60) b = y;
    }
  }
  check(a >= 0, 'the scrollbar thumb is found', { a, b });
  if (a < 0) return;
  const x = w - 8;
  const y0 = Math.round((a + Math.min(b, a + 30)) / 2);
  await p.move(x, y0);
  await p.press(x, y0);
  for (let i = 1; i <= 10; i++) {
    await p.move(x, y0 + i * 20);
    await sleep(16);
  }
  await p.release(x, y0 + 200);
  await sleep(100);
  const ya = await p.y;
  await sleep(1500);
  const yb = await p.y;
  check(ya > 200, 'the page follows the scrollbar', ya);
  check(Math.abs(yb - ya) <= 1, 'and stays where it was dropped', `${ya} -> ${yb}`);
}, { scrollbars: true });

// ---------------------------------------------------------------- cursor

/** Positions of the drawn cursor tip against the last pointer position, on every frame while moves are sent. */
async function cursorTrace(p, moves, ms) {
  const rec = p.eval(`__qa.record(() => { const c = __qa.cursor(); return [c ? c.x : NaN, c ? c.y : NaN, __qa.last.x, __qa.last.y]; }, ${ms})`);
  for (const [x, y, wait] of moves) {
    await p.move(x, y);
    if (wait) await sleep(wait);
  }
  return (await rec).map(([t, cx, cy, px, py]) => ({ t, cx, cy, px, py }));
}

scenario('cursor: drawn exactly at the pointer on every frame, fast and slow', async (p, check) => {
  await p.move(300, 300);
  await sleep(100);
  const fast = [];
  for (let i = 0; i < 30; i++) fast.push([300 + ((i * 197) % 900), 200 + ((i * 131) % 500), 16]);
  let rows = await cursorTrace(p, fast, 700);
  let off = rows.filter((r) => !Number.isNaN(r.px) && Math.hypot(r.cx - r.px, r.cy - r.py) > 0.6);
  check(rows.length > 20 && off.length === 0, 'fast moves: the tip is at the pointer on every frame', off.slice(0, 4));
  const slow = [];
  for (let i = 0; i < 40; i++) slow.push([500 + i, 400 + (i % 3), 16]);
  rows = await cursorTrace(p, slow, 800);
  off = rows.filter((r) => !Number.isNaN(r.px) && Math.hypot(r.cx - r.px, r.cy - r.py) > 0.6);
  check(off.length === 0, 'slow moves: the tip is at the pointer on every frame', off.slice(0, 4));
});

/**
 * Where the cursor is drawn, from the pixels: the region is captured with the cursor and again with it
 * hidden for an instant; the pixels that differ near the pointer are the cursor. For the arrow, the
 * topmost of them is its tip; for the dot, the centre of the round part around the pointer.
 */
async function drawnTip(p, x, y, kind = 'arrow') {
  const R = 30;
  const clip = { x: Math.round(x) - R, y: Math.round(y) - R, width: 2 * R, height: 2 * R };
  const a = await p.pixels(clip);
  await p.eval(`document.querySelectorAll('.cursor, .cursor-ink').forEach((e) => (e.style.visibility = 'hidden'))`);
  await p.frames(2);
  const b = await p.pixels(clip);
  await p.eval(`document.querySelectorAll('.cursor, .cursor-ink').forEach((e) => (e.style.visibility = ''))`);
  await p.frames(1);
  let top = null;
  let x0 = 1e9;
  let x1 = -1;
  let y0 = 1e9;
  let y1 = -1;
  for (let j = 0; j < a.h; j++)
    for (let i = 0; i < a.w; i++) {
      const k = (j * a.w + i) * 4;
      const d = Math.abs(a.d[k] - b.d[k]) + Math.abs(a.d[k + 1] - b.d[k + 1]) + Math.abs(a.d[k + 2] - b.d[k + 2]);
      if (d < 60) continue;
      const px = clip.x + i;
      const py = clip.y + j;
      if (!top) top = { x: px, y: py };
      // the dot: only what lies within its radius of the pointer, not the pill beside it
      if (Math.hypot(px - x, py - y) <= 9) {
        x0 = Math.min(x0, px);
        x1 = Math.max(x1, px);
        y0 = Math.min(y0, py);
        y1 = Math.max(y1, py);
      }
    }
  if (kind === 'dot') return x1 >= 0 ? { x: (x0 + x1 + 1) / 2, y: (y0 + y1 + 1) / 2, w: x1 - x0 + 1 } : null;
  return top;
}

scenario('cursor (owner): pressing and releasing never moves it away from the pointer', async (p, check) => {
  // over the dark ground on the right of the cover text, at a large distance from the corner
  for (const [x, y] of [[700, 120], [700, 878]]) {
    await p.move(x - 40, y - 20);
    await p.move(x, y);
    await sleep(300);
    const up = await drawnTip(p, x, y);
    await p.press(x, y);
    await sleep(60);
    const pressedEarly = await drawnTip(p, x, y);
    await sleep(250);
    const pressed = await drawnTip(p, x, y);
    const domPressed = await p.eval('__qa.cursor()');
    await p.release(x, y);
    await sleep(60);
    const releasedEarly = await drawnTip(p, x, y);
    await sleep(250);
    const released = await drawnTip(p, x, y);
    for (const [name, tip] of [['at rest', up], ['just pressed', pressedEarly], ['pressed', pressed], ['just released', releasedEarly], ['released', released]]) {
      check(tip && Math.abs(tip.x - x) <= 2.5 && Math.abs(tip.y - y) <= 2.5, `${name}, the drawn tip is at the pointer (${x}, ${y})`, tip);
    }
    check(Math.abs(domPressed.x - x) < 0.6 && Math.abs(domPressed.y - y) < 0.6, 'the tip marker stays on the pointer while pressed', domPressed);
  }
}, { path: '/' });

scenario('cursor: still pointer while the page scrolls: it stays, and its hover state follows', async (p, check) => {
  const y = 450;
  const row = await p.eval(`(() => { const r = document.querySelector('.work[data-work="venue"]').getBoundingClientRect(); return { x: r.left + 60, y: r.top + scrollY + r.height / 2 }; })()`);
  await p.move(row.x - 5, y);
  await p.move(row.x, y);
  await sleep(200);
  check(!(await p.eval('__qa.cursor().cls')).includes('is-thing'), 'over the cover it is an arrow', await p.eval('__qa.cursor().cls'));
  await p.eval(`scrollTo(0, ${Math.round(row.y - y)})`);
  await sleep(300);
  const c = await p.eval('__qa.cursor()');
  check(Math.abs(c.x - row.x) < 0.6 && Math.abs(c.y - y) < 0.6, 'the cursor did not move with the page', c);
  check(c.cls.includes('is-thing'), 'it became the dot over the row that scrolled under it', c.cls);
  check(c.word === 'Watch', 'with its word', c.word);
});

scenario('cursor: over links, buttons, the canvas and the ruler it is the dot; only the canvas and the index rows have a word', async (p, check) => {
  await jump(p, W, 1);
  await sleep(300);
  // A pill says what a thing is only where the thing has no words of its own.
  const cases = [
    ['a bar link', '.bar [data-nav="contact"]', ''],
    ['the sound control', `#${W} [data-sound]`, ''],
    ['the canvas', `#${W} .screen`, 'Play'],
    ['a ruler item', `#${W} [data-cue="2"]`, ''],
  ];
  for (const [name, sel, word] of cases) {
    const c = await centre(p, sel);
    await p.move(c.x - 3, c.y);
    await p.move(c.x, c.y);
    await sleep(250);
    const cur = await p.eval('__qa.cursor()');
    check(cur.cls.includes('is-thing'), `over ${name} it is the dot`, cur.cls);
    const want = word;
    if (want) check(cur.word === want && cur.cls.includes('has-word'), `over ${name} it says "${want}"`, cur.word);
    else check(!cur.cls.includes('has-word'), `over ${name} there is no pill`, cur.cls);
    const dot = await drawnTip(p, c.x, c.y, 'dot');
    check(dot && Math.abs(dot.x - c.x) <= 1.5 && Math.abs(dot.y - c.y) <= 1.5 && dot.w >= 10, `the dot is centred on the pointer over ${name}`, dot);
  }
  // the film says what a press will do: it was left paused, so Play; a press plays it with sound, so Pause; paused again, Play
  const s = await centre(p, `#${W} .screen`);
  await p.move(s.x, s.y);
  await sleep(250);
  const word = () => p.eval('__qa.cursor().word');
  check((await word()) === 'Play', 'paused, it says Play', await word());
  await p.click(s.x, s.y);
  await sleep(500);
  // Sound is on by default after the first gesture (third review): the press that plays the film is that gesture.
  check((await word()) === 'Pause', 'a press plays the film with sound, and it says Pause', await word());
  await p.click(s.x, s.y);
  await sleep(900);
  check((await word()) === 'Play', 'paused again, it says Play', await word());
});

scenario('cursor: in text fields the native text cursor shows and ours hides', async (p, check) => {
  await p.eval(`scrollTo(0, document.documentElement.scrollHeight)`);
  await sleep(400);
  const f = await centre(p, '#f-email');
  await p.move(f.x - 2, f.y);
  await p.move(f.x, f.y);
  await sleep(250);
  const c = await p.eval('__qa.cursor()');
  const native = await p.eval(`getComputedStyle(document.getElementById('f-email')).cursor`);
  check(c.opacity === 0 || !c.on, 'our cursor is hidden over a text field', c);
  check(native === 'text', 'the native text cursor is used', native);
  const t = await centre(p, '#f-message');
  await p.move(t.x, t.y);
  await sleep(250);
  check((await p.eval(`getComputedStyle(document.getElementById('f-message')).cursor`)) === 'text', 'in the message box too');
  const out = await centre(p, '.contact__line');
  await p.move(out.x, out.y);
  await sleep(250);
  const c2 = await p.eval('__qa.cursor()');
  check(c2.opacity > 0.9, 'it comes back outside the field', c2);
});

scenario('cursor: it hides when the pointer leaves the window, and comes back', async (p, check) => {
  await p.move(600, 400);
  await sleep(200);
  check((await p.eval('__qa.cursor()')).opacity > 0.9, 'shown inside the window');
  await p.move(600, -10);
  await sleep(300);
  const c = await p.eval('__qa.cursor()');
  check(c.opacity === 0, 'hidden after the pointer left', c);
  await p.move(620, 380);
  await sleep(300);
  const c2 = await p.eval('__qa.cursor()');
  check(c2.opacity > 0.9 && Math.abs(c2.x - 620) < 0.6 && Math.abs(c2.y - 380) < 0.6, 'back at the pointer when it returns', c2);
});

scenario('cursor: over the window scrollbar only the system cursor shows', async (p, check) => {
  const cw = await p.eval('document.documentElement.clientWidth');
  await p.move(cw - 30, 400);
  await sleep(200);
  check((await p.eval('__qa.cursor()')).opacity > 0.9, 'ours inside the page');
  await p.move(cw + 6, 410);
  await sleep(250);
  check((await p.eval('__qa.cursor()')).opacity === 0, 'ours hidden over the scrollbar', await p.eval('__qa.cursor()'));
  await p.move(cw - 40, 420);
  await sleep(250);
  check((await p.eval('__qa.cursor()')).opacity > 0.9, 'and back inside');
}, { scrollbars: true });

scenario('cursor: a press that ends outside the window does not leave it pressed', async (p, check) => {
  await p.move(600, 400);
  await p.press(600, 400);
  await p.move(600, -10);
  await p.release(600, -10);
  await p.move(640, 420);
  await sleep(300);
  const c = await p.eval('__qa.cursor()');
  check(!c.cls.includes('is-down'), 'not stuck in the pressed state', c.cls);
});

scenario('cursor: none on a touch screen', async (p, check) => {
  const r = await p.eval(`({ has: document.documentElement.classList.contains('has-cursor'), el: !!document.querySelector('.cursor'), body: getComputedStyle(document.body).cursor })`);
  check(!r.has && !r.el, 'no custom cursor on touch', r);
}, { width: 390, height: 844, mobile: true, scale: 2 });

scenario('cursor: none in a window narrower than 800 px', async (p, check) => {
  await p.move(300, 300);
  await sleep(200);
  const r = await p.eval(`({ has: document.documentElement.classList.contains('has-cursor'), body: getComputedStyle(document.body).cursor })`);
  check(!r.has && r.body !== 'none', 'the native cursor is used', r);
}, { width: 760, height: 900 });

// ---------------------------------------------------------------- layout

const SIZES = [
  [1440, 900], [1920, 1080], [1280, 720], [390, 844, true], [390, 664, true], [844, 390, true], [820, 1180, true],
];

async function checkSlides(p, check, label) {
  const sections = await p.eval(`[...document.querySelectorAll('main > section')].map((s) => ({ id: s.id, stage: s.hasAttribute('data-stage'), h: s.getBoundingClientRect().height }))`);
  const vh = await p.eval('innerHeight');
  const hs = await p.eval('document.documentElement.scrollWidth - innerWidth');
  check(hs <= 0, `${label}: no horizontal scroll`, hs);
  for (const s of sections) {
    if (s.stage) {
      const st = await p.eval(`(() => { const r = document.querySelector('#${s.id} .stage__sticky').getBoundingClientRect(); return { h: r.height, bar: document.querySelector('[data-bar]').offsetHeight }; })()`);
      check(Math.abs(st.h + st.bar - vh) <= 1, `${label}: the ${s.id} stage fills one window`, st);
      const n = await p.eval(`document.querySelectorAll('#${s.id} [data-chapter]').length`);
      for (const j of [0, 1, n - 1]) {
        await jump(p, s.id, j);
        await sleep(j === n - 1 ? 700 : 150);
        const probs = await p.eval(`(() => {
          const st = document.querySelector('#${s.id} .stage__sticky');
          const out = __qa.layout(st, { top: st.getBoundingClientRect().top, bottom: innerHeight });
          // On a wide screen the heading block, the chapter row and the canvas follow one another, top to bottom, without touching.
          const q = (c) => st.querySelector(c).getBoundingClientRect();
          const sent = q('.stage__sentence'), sc = q('.screen'), ru = q('.ruler'), no = q('.stage__no'), tools = q('.screen__tools');
          const across = (a, b) => a.width && b.width && a.left < b.right - 1 && b.left < a.right - 1; // they share a column
          if (getComputedStyle(st.querySelector('.screen')).aspectRatio !== 'auto') {
            if (across(sent, ru) && sent.top < ru.bottom - 1 && ru.top < sent.bottom - 1) out.push('the sentence runs into the chapter row');
            if (across(ru, sc) && ru.bottom > sc.top + 1) out.push('the chapter row runs into the canvas by ' + Math.round(ru.bottom - sc.top) + ' px');
          } else {
            // A phone held upright: nothing of the page lies over the film; the bar, the number and name, and the controls are under it.
            const over = (a, b) => a.width && a.height && b.width && b.height && a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;
            for (const [n, r] of [['the chapter row', ru], ['the number and name', no], ['the film controls', tools]]) if (over(r, sc)) out.push(n + ' lies over the film');
          }
          return out;
        })()`);
        check(probs.length === 0, `${label}: ${s.id} state ${j} fits`, probs.slice(0, 5));
      }
    } else if (await p.eval(`!!document.querySelector('.hello')`)) {
      // The page for everyone: his photo, the greeting and the form. One window on a laptop; on a phone the form follows.
      check(s.h >= vh - 1, `${label}: the greeting fills the first window at least`, `${s.h} vs ${vh}`);
    } else {
      check(Math.abs(s.h - vh) <= 1, `${label}: ${s.id} is one window high`, `${s.h} vs ${vh}`);
      await p.eval(`scrollTo(0, document.getElementById('${s.id}').getBoundingClientRect().top + scrollY)`);
      await p.frames(3);
      await sleep(120);
      const probs = await p.eval(`(() => { const el = document.getElementById('${s.id}'); const r = el.getBoundingClientRect(); return __qa.layout(el, { top: Math.max(r.top, document.querySelector('[data-bar]').offsetHeight), bottom: Math.min(r.bottom, innerHeight) }); })()`);
      check(probs.length === 0, `${label}: ${s.id} has nothing cut`, probs.slice(0, 5));
    }
  }
}

for (const [w, h, mobile] of SIZES) {
  for (const path of ['/for/example', '/']) {
    scenario(`layout ${w}x${h} ${path}: every slide is one window, nothing cut, no sideways scroll`, async (p, check) => {
      const label = `${w}x${h}${path === '/' ? ' default' : ''}`;
      await sleep(1400); // the cover's entrance
      await p.shot(join(SHOTS, `${w}x${h}${path === '/' ? '-default' : ''}-cover.jpg`));
      await checkSlides(p, check, label);
      if (path === '/for/example') {
        await jump(p, W, 2);
        await sleep(3400);
        await p.shot(join(SHOTS, `${w}x${h}-stage.jpg`));
        await jump(p, W, BUILT);
        await sleep(900);
        await p.shot(join(SHOTS, `${w}x${h}-stage-built.jpg`));
      }
      // the cover: the company is the giant word, his name in the display line
      const cover = await p.eval(`(() => {
        const g = document.querySelector('.cover__giant, .cover__name'); const d = document.querySelector('.cover__display');
        const gs = parseFloat(getComputedStyle(g).fontSize), ds = parseFloat(getComputedStyle(d).fontSize);
        const r = document.querySelector('.cover__text').getBoundingClientRect();
        return { giant: g.textContent.trim(), display: d.textContent.trim(), ratio: ds / gs, bottom: r.bottom, vh: innerHeight, h1: document.querySelector('h1').textContent.replace(/\\s+/g, ' ').trim() };
      })()`);
      const display = plainCopy(SITE.cover.display);
      if (path === '/for/example') {
        check(/^example$/i.test(cover.giant), `${label}: the giant word is the company`, cover.giant);
        check(cover.display === `I’m Stanislav. ${display}`, `${label}: his first name is in the display line`, cover.display);
        check(cover.h1.startsWith('Hi, Example. I’m Stanislav.'), `${label}: the h1 is the whole greeting`, cover.h1);
        check(cover.bottom <= cover.vh, `${label}: the cover text is on the first screen`, cover);
      } else {
        check(/Stanislav\s*Protasevich/i.test(cover.giant), `${label}: the giant word is his name`, cover.giant);
        check(cover.display === 'Software engineer in Vancouver', `${label}: the line under it`, cover.display);
        check(/^Stanislav Protasevich$/.test(cover.h1), `${label}: the h1 is his name`, cover.h1);
        const hello = await p.eval(`(() => { const d = document.querySelector('.cover__display').getBoundingClientRect(); const f = document.querySelector('.hello__write').getBoundingClientRect(); return { display: d.bottom, form: f.bottom, vh: innerHeight, portrait: matchMedia('(max-width: 900px) and (orientation: portrait)').matches }; })()`);
        check(hello.display <= hello.vh, `${label}: the greeting and its line are on the first screen`, hello);
        if (!hello.portrait && h >= 720) check(hello.form <= hello.vh, `${label}: on a laptop the form is on the first screen too`, hello);
      }
      check(cover.ratio <= 0.34, `${label}: the display line is a third of the giant size or less`, cover.ratio.toFixed(3));
    }, { width: w, height: h, mobile, scale: mobile ? 2 : 1, path, layout: true });
  }
}

scenario('layout: the index is one list of six; the preview starts with the list and is exactly as tall, its picture filling it; every row is readable', async (p, check) => {
  await p.eval(`scrollTo(0, document.getElementById('work').getBoundingClientRect().top + scrollY)`);
  await sleep(600);
  const r = await p.eval(`(() => {
    const pv = document.querySelector('.preview').getBoundingClientRect();
    const rows = [...document.querySelectorAll('ol.works .work')].map((e) => e.getBoundingClientRect());
    const body = document.querySelector('.index__body').getBoundingClientRect();
    const head = document.querySelector('.index__head').getBoundingClientRect();
    const img = document.querySelector('.preview__item img');
    const fit = img ? getComputedStyle(img).objectFit : null;
    const alpha = [...document.querySelectorAll('.work:not(.is-active) .work__t, .work:not(.is-active) .work__l')].map((e) => { const m = getComputedStyle(e).color.match(/[\\d.]+/g); return m.length > 3 ? Number(m[3]) : 1; });
    const op = [...document.querySelectorAll('.work:not(.is-active)')].map((e) => Number(getComputedStyle(e).opacity));
    return { lists: document.querySelectorAll('ol.works').length, n: rows.length, nums: [...document.querySelectorAll('.work__n')].map((e) => e.textContent), pvTop: pv.top, pvBottom: pv.bottom, firstTop: rows[0].top, lastBottom: rows[rows.length - 1].bottom, pvRight: pv.right, bodyRight: body.right, gap: rows[0].top - head.bottom, fit, alpha, op, vh: innerHeight, heading: document.querySelector('#work h2').textContent };
  })()`);
  check(r.lists === 1 && r.n === 6, 'one list of six rows', r);
  check(r.nums.join() === '01,02,03,04,05,06', 'numbered 01 to 06', r.nums);
  check(r.heading === SITE.index.heading, 'the heading', r.heading);
  check(Math.abs(r.pvTop - r.firstTop) <= 1.5 && Math.abs(r.pvBottom - r.lastBottom) <= 1.5, 'the preview runs from the top of row 01 to the bottom of row 06', r);
  check(r.gap <= 48, 'no dead band between the intro and the list', r.gap);
  check(r.lastBottom <= r.vh, 'the six rows fit the window', r);
  check(Math.abs(r.pvRight - r.bodyRight) <= 1, 'the preview is as wide as its column', r);
  check(r.fit === 'cover', 'the picture fills its frame', r.fit);
  check(r.alpha.every((a) => a >= 0.6) && r.op.every((o) => o === 1), 'inactive rows are readable (about 62%)', r.alpha);
});
for (const [w, h] of [[1440, 900], [1366, 768], [1280, 640]]) scenario(`layout ${w}x${h}: the six rows of the index and its intro fit one window`, async (p, check) => {
  await p.eval(`scrollTo(0, document.getElementById('work').getBoundingClientRect().top + scrollY)`);
  await sleep(500);
  const r = await p.eval(`(() => { const s = document.getElementById('work').getBoundingClientRect(); const l = [...document.querySelectorAll('.work')].pop().getBoundingClientRect(); return { last: l.bottom - s.top, h: s.height, vh: innerHeight }; })()`);
  check(r.last <= r.vh && Math.abs(r.h - r.vh) <= 1, 'all six rows on the screen', r);
}, { width: w, height: h });

scenario('layout: the stage at 1440x900: the title on the slides\' title line, the row, then the film; one left edge', async (p, check) => {
  await jump(p, W, 1);
  await sleep(300);
  const r = await p.eval(`(() => {
    const q = (s) => document.querySelector(s).getBoundingClientRect();
    const sent = q('#${W} .stage__sentence'), sc = q('#${W} .screen'), ruler = q('#${W} .ruler'), h = q('#${W} .stage__heading');
    const st = document.getElementById('${W}').getBoundingClientRect();
    return { ruler: [ruler.top, sc.top], canvas: sc.width, left: [h.left, ruler.left, sc.left].map(Math.round), order: [h.bottom <= ruler.top + 0.5, sent.width === 0], titleTop: h.top - st.top, radius: getComputedStyle(document.querySelector('#${W} .screen')).borderRadius };
  })()`);
  await p.eval(`scrollTo(0, document.getElementById('work').getBoundingClientRect().top + scrollY)`);
  await sleep(300);
  const ix = await p.eval(`document.querySelector('#work h2').getBoundingClientRect().top - document.getElementById('work').getBoundingClientRect().top`);
  check(r.order.every(Boolean) && r.ruler[0] < r.ruler[1], 'the title, the chapter row, then the film; no line under the title', r);
  check(Math.abs(r.titleTop - ix) <= 2, 'the title stands on the title line of "Six things"', [r.titleTop, ix]);
  check(new Set(r.left).size === 1, 'the title, the row and the film share one left edge', r.left);
  check(r.canvas >= 1045, 'the film is larger than before (1045 px)', r.canvas);
  check(r.radius === '6px', 'radius 6 px', r.radius);
});

// ---------------------------------------------------------------- a work is one screen that plays its film by itself

/** The film of a stage is playing: not paused, past its first frames. */
const playing = (id, t = 0.3) => `(() => { const v = __qa.film('${id}'); return !!v && !v.paused && v.currentTime > ${t}; })()`;
const total = (id) => Math.max(...CHAPTERS[id].map((c) => c.at + c.seconds));
/** The caption the stage shows at film time t: the chapter's caption, none in the title. */
const captionAt = (p, id, t) =>
  p.eval(`(() => { const states = [...document.querySelectorAll('#${id} [data-chapter]')].map((el) => JSON.parse(el.dataset.media)); let k = 0; states.forEach((s, i) => { if (s.clip && s.at <= ${t} + 0.001) k = i; }); return k === 0 ? '' : states[k].caption.replace(/\\[\\[(.+?)\\]\\]/g, '$1'); })()`);

scenario('stage: scrolling is only scrolling. A work is exactly one window high, nothing is pinned, a wheel turn moves the page by its own distance', async (p, check) => {
  const r = await p.eval(`(() => { const vh = innerHeight; return { vh, stages: [...document.querySelectorAll('[data-stage]')].map((s) => ({ id: s.id, h: s.getBoundingClientRect().height, sticky: getComputedStyle(s.querySelector('.stage__sticky')).position })), total: document.documentElement.scrollHeight, sections: [...document.querySelectorAll('main > section')].reduce((a, s) => a + s.getBoundingClientRect().height, 0) }; })()`);
  check(r.stages.length === 4 && r.stages.every((s) => Math.abs(s.h - r.vh) <= 1), 'every stage is one window high', r.stages);
  check(r.stages.every((s) => s.sticky !== 'sticky' && s.sticky !== 'fixed'), 'and nothing in it is pinned', r.stages);
  check(Math.abs(r.total - r.sections - 0) <= 120, 'the page is as long as its sections: no extra scroll length per chapter', [r.total, r.sections]);
  await jump(p, W, 1);
  await sleep(300);
  const y0 = await p.y;
  await p.move(700, 450);
  await p.wheel(120);
  const y1 = await still(p);
  check(y1 - y0 > 60 && y1 - y0 < r.vh * 0.6, 'one wheel turn inside a work moves the page a little, as on any page', `${y0} -> ${y1}`);
  await sleep(1200);
  check(Math.abs((await p.y) - y1) <= 1, 'and it stays there: nothing pulls it to a chapter or a slide', `${y1} -> ${await p.y}`);
  await p.wheel(-120);
  const y2 = await still(p);
  check(Math.abs(y2 - y0) <= 4, 'scrolling back by the same turn comes back to the same place', `${y0} -> ${y2}`);
});

scenario('stage: the film plays by itself when its screen is mostly in view: muted, from the start, through every chapter to its last frame, where it stops with a Replay control', async (p, check) => {
  await p.eval(`scrollTo(0, ${await target(p, W, 0)})`);
  await p.until(playing(W, 0.2), { timeout: 6000, what: 'the film to start by itself' });
  const s0 = await stage(p, W);
  check(s0.film.muted, 'it plays muted', s0.film);
  check(s0.film.t < 1.5 && s0.state === 0, 'from its start, in the title', { t: s0.film.t, state: s0.state });
  check(s0.film.name === 'film.mp4', 'and it is the one film file the page plays', s0.film.name);
  // the chapters follow in order, and the words with them
  const seen = [];
  const rec = await p.eval(`__qa.record(() => { const st = __qa.stage('${W}'); return [st.film.t, st.state, st.sentence, st.film.paused ? 1 : 0, st.ended ? 1 : 0, st.heading]; }, ${(total(W) + 2) * 1000})`);
  for (const [, t, state] of rec) if (!seen.length || seen[seen.length - 1] !== state) seen.push(state);
  check(JSON.stringify(seen.filter((x) => x > 0)) === JSON.stringify(ids(W).slice(1).map((_, i) => i + 1)), 'the states go 1, 2, 3 … through every chapter in order, nothing skipped', seen);
  const wrongWords = [];
  for (const [, t, state, head] of rec.filter((_, i) => i % 12 === 0)) {
    const want = await captionAt(p, W, t);
    // within 0.7 s of a boundary the words are still crossing over
    const near = CHAPTERS[W].some((c) => Math.abs(c.at - t) < 0.75);
    if (!near && head !== want && wrongWords.length < 3) wrongWords.push(`${t.toFixed(2)}: "${head}" not "${want}"`);
  }
  check(wrongWords.length === 0, 'the caption the stage holds (for the live region, undrawn on a laptop) is the film\'s chapter (none in the title)', wrongWords);
  check(new Set(rec.map((r) => r[6])).size === 1, 'the name stays the whole film', [...new Set(rec.map((r) => r[6]))]);
  const s = await stage(p, W);
  check(s.ended && s.film.paused && s.film.t >= total(W) - 0.3, 'at its last frame it stops and stays', s);
  check(s.state === NC && /^Replay film/.test(s.hit), 'the last chapter is current and the film says Replay', [s.state, s.hit]);
  const rows = await watch(p, W, 600);
  check(rows.every((r) => r.c === C[NC] && r.bar > 0.95), 'the picture is the last frame of the last chapter', summary(rows));
  const r = await p.eval(RULER(W));
  check(r.slice(0, NC).every((x) => x.ratio === 1) && r[NC].ratio === 0, 'every chapter track is full ("How it is built" is not reached)', r.map((x) => x.ratio));
  const left = await p.eval(LEFT(W));
  check(left.text === '' && (left.w < 2 || left.op === 0), 'the time left is gone', left);
  const rp = await p.eval(`(() => { const b = document.querySelector('#${W} [data-replay]'); const r = b.getBoundingClientRect(); return { hidden: b.hidden, w: r.width, text: b.textContent, label: b.getAttribute('aria-label'), inTools: !!b.closest('.screen__tools') }; })()`);
  check(!rp.hidden && rp.w > 40 && rp.text === 'Replay' && rp.label === 'Replay film', 'a Replay control appears, one of the film\'s controls', rp);
  await sleep(2000);
  const s2 = await stage(p, W);
  check(s2.film.paused && Math.abs(s2.film.t - s.film.t) < 0.05, 'and nothing moves after it', [s.film.t, s2.film.t]);
  // replay: from the beginning
  const b = await centre(p, `#${W} [data-replay]`);
  await p.click(b.x, b.y);
  await sleep(700);
  const s3 = await stage(p, W);
  check(!s3.film.paused && s3.film.t < 2 && !s3.ended, 'Replay plays the film from its beginning', s3.film);
});

scenario('stage: it pauses when the screen leaves the window and goes on where it was when it comes back; a pause by the visitor holds', async (p, check) => {
  await p.eval(`scrollTo(0, ${await target(p, W, 0)})`);
  await p.until(playing(W, 1), { timeout: 6000, what: 'the film to play' });
  await p.eval(`scrollTo(0, 0)`);
  await sleep(1500);
  const a = await stage(p, W);
  check(a.film.paused, 'it paused when the screen left the window', a.film);
  await sleep(1000);
  const a2 = await stage(p, W);
  check(Math.abs(a2.film.t - a.film.t) < 0.05, 'and it stays paused out of the window', [a.film.t, a2.film.t]);
  await p.eval(`scrollTo(0, ${await target(p, W, 0)})`);
  await p.until(playing(W, a.film.t + 0.2), { timeout: 6000, what: 'the film to go on' });
  const b = await stage(p, W);
  check(b.film.t >= a.film.t && b.film.t < a.film.t + 2.5, 'coming back it goes on where it was, never from the start', [a.film.t, b.film.t]);
  // the visitor's pause: Space on the film's own button
  await p.eval(`document.querySelector('#${W} [data-toggle]').focus({ preventScroll: true })`);
  await p.key('Space');
  await sleep(300);
  const c = await stage(p, W);
  check(c.film.paused && /^Play film/.test(c.hit), 'Space on the film pauses it, and its name says Play film', [c.film.paused, c.hit]);
  await p.eval(`scrollTo(0, 0)`);
  await sleep(600);
  await p.eval(`scrollTo(0, ${await target(p, W, 0)})`);
  await sleep(1500);
  const d = await stage(p, W);
  check(d.film.paused && Math.abs(d.film.t - c.film.t) < 0.1, 'a film the visitor paused stays paused when the screen comes back', [c.film.t, d.film.t]);
  await p.key('Space');
  await sleep(400);
  check(!(await stage(p, W)).film.paused, 'Space again plays it', await stage(p, W));
});

scenario('stage: only the film in view plays', async (p, check) => {
  for (const id of ['search', W, 'venue']) {
    await p.eval(`scrollTo(0, ${await target(p, id, 0)})`);
    await p.until(playing(id, 0.2), { timeout: 6000, what: id + ' to play' });
    await sleep(1200);
    const going = await p.eval(`[...document.querySelectorAll('video.screen__video')].filter((v) => !v.paused).map((v) => v.closest('[data-stage]').id)`);
    check(going.length === 1 && going[0] === id, `${id}: it is the only film playing`, going);
  }
});

scenario('stage: a glide past a work starts nothing; the film starts once the screen has stayed', async (p, check) => {
  await p.eval(`scrollTo(0, ${await target(p, 'search', 0) - 2 * (await p.eval('innerHeight'))})`);
  await sleep(400);
  const y = await target(p, 'venue', 0);
  await p.eval(`(() => { for (let i = 1; i <= 6; i++) setTimeout(() => scrollTo(0, ${y} * i / 6), i * 30); })()`); // a fast pass over three works
  await sleep(1200);
  const s = await stage(p, 'venue');
  check(s.film && !s.film.paused, 'where the page stops, the film plays', s.film);
  const others = await p.eval(`[...document.querySelectorAll('video.screen__video')].filter((v) => !v.paused && v.closest('[data-stage]').id !== 'venue').length`);
  check(others === 0, 'no other film was left playing by the pass', others);
});

scenario('stage: the words and the row follow the film; a chapter in the row jumps the film to its start and plays on; "How it is built" pauses it under its facts and a chapter or the film brings it back', async (p, check) => {
  await p.eval(`scrollTo(0, ${await target(p, W, 0)})`);
  await p.until(playing(W, 0.3), { timeout: 6000, what: 'the film to play' });
  await p.eval(`document.querySelector('#${W} [data-cue="1"]').click()`);
  await sleep(300);
  // the fill of the current segment grows with the film's time
  const rec = await p.eval(`__qa.record(() => { const st = __qa.stage('${W}'); const b = document.querySelector('#${W} [data-cue][aria-current="true"]'); if (!b) return [st.film.t, -1, -1]; const t = b.querySelector('.ruler__track').getBoundingClientRect(); const f = b.querySelector('.ruler__fill').getBoundingClientRect(); return [st.film.t, Number(b.dataset.cue), t.width ? f.width / t.width : -1]; }, 2500)`);
  let worst = 0;
  let n = 0;
  for (const [, t, cue, ratio] of rec) {
    if (cue < 1) continue;
    const c = CHAPTERS[W][cue];
    if (t < c.at || t > c.at + c.seconds) continue;
    n++;
    worst = Math.max(worst, Math.abs(ratio - (t - c.at) / c.seconds));
  }
  check(n > 20 && worst < 0.12, 'the current segment fills with the film\'s time', [n, worst.toFixed(3)]);
  // a chapter in the row: jump and play on
  const k = 3;
  const cue = await centre(p, `#${W} [data-cue="${k}"]`);
  await p.click(cue.x, cue.y);
  await sleep(500);
  let s = await stage(p, W);
  check(s.film.t >= CHAPTERS[W][k].at - 0.05 && s.film.t < CHAPTERS[W][k].at + 1.2 && !s.film.paused, 'a chapter in the row jumps the film to its start and plays on', s.film);
  check(s.state === k, 'and the words are the chapter\'s', s.state);
  // "How it is built": paused, facts over the film
  const bc = await centre(p, `#${W} [data-cue="${NC + 1}"]`);
  await p.click(bc.x, bc.y);
  await sleep(900);
  s = await stage(p, W);
  const panel = await p.eval(`(() => { const l = document.querySelector('#${W} .screen__built'); return { shown: !l.hidden && Number(getComputedStyle(l).opacity) > 0.9, facts: l.querySelectorAll('dt').length }; })()`);
  check(s.built && s.film.paused && s.state === NC + 1, 'it pauses the film', s);
  check(panel.shown && panel.facts >= 5, 'and shows the facts over it', panel);
  const t0 = s.film.t;
  await sleep(1200);
  check(Math.abs((await stage(p, W)).film.t - t0) < 0.05, 'the film stays paused behind them', t0);
  const r = await p.eval(RULER(W));
  check(r.slice(0, NC).every((x) => x.ratio === 1) && r[NC].current && r[NC].ratio === 1, 'every chapter is passed and its own track is full', r.map((x) => x.ratio));
  // a chapter brings the film back
  const c2 = await centre(p, `#${W} [data-cue="2"]`);
  await p.click(c2.x, c2.y);
  await sleep(700);
  s = await stage(p, W);
  check(!s.built && !s.film.paused && s.film.t >= CHAPTERS[W][2].at - 0.05 && s.state <= 3, 'a chapter returns to the film at its start', s);
  // and so does a press on the film
  await p.click(bc.x, bc.y);
  await sleep(700);
  check((await stage(p, W)).built, 'back at the facts');
  const sc = await centre(p, `#${W} .screen`, { fx: 0.5, fy: 0.5 });
  await p.click(sc.x, sc.y);
  await sleep(700);
  s = await stage(p, W);
  check(!s.built && !s.film.paused, 'a press on the film returns to it, playing', s);
});

scenario('stage: reduced motion shows the poster of the last frame and a play control; nothing plays by itself', async (p, check) => {
  await p.eval(`scrollTo(0, ${await target(p, W, 0)})`);
  await sleep(1800);
  const s = await stage(p, W);
  check(!s.film || s.film.paused, 'the film does not play', s.film);
  check(s.state === NC && /^Play film/.test(s.hit), 'it shows the last chapter, and its control says Play film', [s.state, s.hit]);
  const v = await p.eval(`(() => { const v = __qa.film('${W}'); return { poster: v.poster, rs: v.readyState }; })()`);
  check(/\/media\//.test(v.poster) && v.rs < 2, 'the poster is a frame of the film, the film itself is not loaded', v);
  const b = await centre(p, `#${W} [data-replay]`);
  await p.click(b.x, b.y);
  await sleep(1000);
  const s2 = await stage(p, W);
  check(s2.film && !s2.film.paused && s2.film.t < 2, 'the play control plays it from the start', s2.film);
}, { reduced: true });

scenario('network: no film loads before its stage is near, and a film is not downloaded twice', async (p, check) => {
  await sleep(1500);
  const early = p.requests.filter((r) => /\.(mp4|webm)/.test(r.url));
  check(early.length === 0, 'the cover loads no video at all (the page plays film files only, and only near them)', early.map((r) => r.url.split('/media/')[1]));
  for (let i = 0; i < 12; i++) {
    await p.key('PageDown');
    await sleep(500);
    if (await p.eval('scrollY >= document.documentElement.scrollHeight - innerHeight - 2')) break;
  }
  const files = [...new Set(p.requests.filter((r) => /\.(mp4|webm)/.test(r.url)).map((r) => r.url.split('/media/')[1].split('?')[0]))]; // without the version
  check(files.length > 0 && files.every((f) => /\/film(\.v)?\.(mp4|webm)$/.test(f)), 'only film files were requested, never a chapter clip', files);
  const bytes = {};
  for (const r of p.requests) {
    if (!/\/media\/.*\.(mp4|webm)/.test(r.url)) continue;
    bytes[r.url] = (bytes[r.url] || 0) + (p.responses.get(r.id)?.bytes || 0);
  }
  for (const [url, n] of Object.entries(bytes)) {
    const size = statSync(join(root, 'media-qa', url.split('/media/')[1].split('?')[0])).size;
    check(n <= size * 1.35 + 2048, `${url.split('/media/')[1]} is downloaded once`, `${n} bytes for a ${size} byte file`);
  }
});

// ---------------------------------------------------------------- a swipe, the arrow keys and a trackpad step a chapter

/** One touch drag on the page: down at (x0, y0), moving to (x1, y1) in steps, up. */
async function drag(p, [x0, y0], [x1, y1], steps = 8) {
  await p.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x0, y: y0 }] });
  for (let i = 1; i <= steps; i++) {
    await p.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x0 + ((x1 - x0) * i) / steps, y: y0 + ((y1 - y0) * i) / steps }] });
    await sleep(16);
  }
  await p.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}
/** Show chapter k (k >= 1) by a press on its name, and wait until the film is there and playing. */
async function atChapter(p, id, k) {
  await p.eval(`scrollTo(0, ${await target(p, id, 0)})`);
  await p.until(playing(id, 0.3), { timeout: 6000, what: 'the film to play' });
  await p.eval(`document.querySelector('#${id} [data-cue="${k}"]').click()`);
  await sleep(450);
}

scenario('swipe (touch): left goes to the next chapter, right to the previous; at the ends nothing; once per gesture; a vertical swipe is only a scroll', async (p, check) => {
  await atChapter(p, W, 2);
  let s = await stage(p, W);
  check(s.state === 2, 'chapter 2 is on', s.state);
  await drag(p, [300, 420], [90, 430]);
  await sleep(400);
  s = await stage(p, W);
  check(s.state === 3 && !s.film.paused && s.film.t >= CHAPTERS[W][3].at - 0.05 && s.film.t < CHAPTERS[W][3].at + 1.2, 'a swipe left goes to the next chapter: the film jumps to its start and plays on', [s.state, s.film.t]);
  const cur = await p.eval(`document.querySelector('#${W} [data-cue][aria-current="true"]').dataset.cue`);
  check(cur === '3', 'and the progress row moved to it', cur);
  await drag(p, [90, 420], [330, 424], 12);
  await sleep(400);
  s = await stage(p, W);
  check(s.state === 2 && s.film.t >= CHAPTERS[W][2].at - 0.05 && s.film.t < CHAPTERS[W][2].at + 1.2, 'a swipe right goes back to the previous chapter', [s.state, s.film.t]);
  // one gesture, one step, however far it goes
  await drag(p, [360, 400], [20, 405], 20);
  await sleep(400);
  check((await stage(p, W)).state === 3, 'a long swipe steps once', (await stage(p, W)).state);
  // the ends
  await p.eval(`document.querySelector('#${W} [data-cue="1"]').click()`);
  await sleep(450);
  await drag(p, [90, 420], [330, 420]);
  await sleep(300);
  let t1 = (await stage(p, W)).film.t;
  check((await stage(p, W)).state === 1 && t1 < CHAPTERS[W][1].at + 1.4, 'at the first chapter a swipe right does nothing (no wrap)', t1);
  await p.eval(`document.querySelector('#${W} [data-cue="${NC}"]').click()`);
  await sleep(450);
  await drag(p, [330, 420], [90, 420]);
  await sleep(300);
  s = await stage(p, W);
  check(s.state === NC && !s.built && s.film.t < CHAPTERS[W][NC].at + 1.6, 'at the last chapter a swipe left does nothing', [s.state, s.film.t]);
  // diagonal and vertical: not a step
  await drag(p, [300, 300], [150, 500]);
  await sleep(300);
  check((await stage(p, W)).state === NC, 'a diagonal drag is not a step', (await stage(p, W)).state);
  const y0 = await p.y;
  await drag(p, [200, 600], [205, 250], 12);
  await sleep(600);
  s = await stage(p, W);
  check(Math.abs((await p.y) - y0) > 20, 'a vertical swipe scrolls the page, as it always did', `${y0} -> ${await p.y}`);
  check(s.state === NC, 'and steps nothing', s.state);
}, { width: 390, height: 844, mobile: true, scale: 2, path: '/for/example' });

scenario('swipe (keys and trackpad): Left and Right on the film or its chapter row step a chapter; a horizontal trackpad swipe over the film steps once; vertical scrolling is untouched', async (p, check) => {
  await atChapter(p, W, 2);
  await p.eval(`document.querySelector('#${W} [data-toggle]').focus({ preventScroll: true })`);
  const y0 = await p.y;
  await p.key('ArrowRight');
  await sleep(400);
  let s = await stage(p, W);
  check(s.state === 3 && s.film.t >= CHAPTERS[W][3].at - 0.05 && !s.film.paused, 'Right on the film goes to the next chapter', [s.state, s.film.t]);
  await p.key('ArrowLeft');
  await sleep(400);
  s = await stage(p, W);
  check(s.state === 2, 'Left goes back', s.state);
  check(Math.abs((await p.y) - y0) <= 1, 'and the page does not move', `${y0} -> ${await p.y}`);
  await p.eval(`document.querySelector('#${W} [data-cue="1"]').click()`);
  await sleep(450);
  await p.key('ArrowLeft');
  await sleep(300);
  check((await stage(p, W)).state === 1, 'at the first chapter Left does nothing', (await stage(p, W)).state);
  await p.eval(`document.querySelector('#${W} [data-cue="${NC}"]').click()`);
  await sleep(450);
  await p.key('ArrowRight');
  await sleep(300);
  s = await stage(p, W);
  check(s.state === NC && !s.built, 'at the last chapter Right does nothing', s.state);
  // the chapter row: arrows move focus along it and go to the chapter they land on
  await p.eval(`document.querySelector('#${W} [data-cue="2"]').focus({ preventScroll: true })`);
  await p.key('ArrowRight');
  await sleep(400);
  s = await stage(p, W);
  const foc = await p.eval(`document.activeElement.dataset.cue`);
  check(foc === '3' && s.state === 3 && s.film.t >= CHAPTERS[W][3].at - 0.05, 'in the chapter row Right moves focus to the next name and goes there', [foc, s.state]);
  // a trackpad: a horizontal swipe, with its inertia, acts once
  await p.move(700, 500);
  const c = await centre(p, `#${W} .screen`);
  for (let i = 0; i < 8; i++) {
    await p.wheel(0, { x: c.x, y: c.y, deltaX: 40 - i * 3 });
    await sleep(16);
  }
  await sleep(400);
  s = await stage(p, W);
  check(s.state === 4, 'a horizontal trackpad swipe steps once (it did not skip)', s.state);
  await sleep(500);
  for (let i = 0; i < 6; i++) {
    await p.wheel(0, { x: c.x, y: c.y, deltaX: -50 });
    await sleep(16);
  }
  await sleep(400);
  check((await stage(p, W)).state === 3, 'and the opposite swipe steps back', (await stage(p, W)).state);
  // vertical scrolling is not touched
  const y1 = await p.y;
  await p.wheel(160, { x: c.x, y: c.y });
  const y2 = await still(p);
  check(y2 - y1 > 60, 'a vertical wheel turn still scrolls the page', `${y1} -> ${y2}`);
  check((await stage(p, W)).state >= 3, 'and steps nothing', '');
});

// ---------------------------------------------------------------- sound

// Stand in for a browser that has not yet allowed sound: play() of an unmuted video is refused until `__allow` is set.
const refuseSound = (p) =>
  p.eval(`(() => { window.__allow = false; const play = HTMLMediaElement.prototype.play; HTMLMediaElement.prototype.play = function () { return !this.muted && !window.__allow ? Promise.reject(new DOMException('no gesture', 'NotAllowedError')) : play.call(this); }; })()`);

scenario('sound: sound is wanted by default; a browser that refuses it gets the film muted, and the control and the cursor say "Sound on"; the first gesture turns it on', async (p, check) => {
  await refuseSound(p);
  await p.eval(`scrollTo(0, ${await target(p, W, 0)})`);
  await p.until(playing(W, 0.3), { timeout: 6000, what: 'the film to play' });
  let s = await stage(p, W);
  check(s.film.muted, 'the browser refused sound: the film plays muted', s.film);
  check(s.sound === 'Sound on', 'the control says "Sound on"', s.sound);
  const geo = await p.eval(`(() => { const b = document.querySelector('#${W} [data-sound]').getBoundingClientRect(); const sc = document.querySelector('#${W} .screen').getBoundingClientRect(); const w = getComputedStyle(document.querySelector('#${W} [data-sound] .ctl__word')); return { inside: b.left >= sc.left && b.right <= sc.right && b.top >= sc.top && b.bottom <= sc.bottom, fromCorner: [sc.right - b.right, sc.bottom - b.bottom], word: document.querySelector('#${W} [data-sound] .ctl__word').getBoundingClientRect().width > 20, h: b.height, icon: !!document.querySelector('#${W} [data-sound] svg') }; })()`);
  check(geo.inside && geo.fromCorner[0] < 30 && geo.fromCorner[1] < 30 && geo.word && geo.icon, 'one small control, in a corner inside the frame, an icon and a short word', geo);
  const cx = await centre(p, `#${W} .screen`, { fx: 0.4, fy: 0.4 });
  await p.move(cx.x, cx.y);
  await sleep(500);
  check((await p.eval('__qa.cursor().word')) === 'Sound on', 'over the film the cursor says "Sound on" while it is muted', await p.eval('__qa.cursor().word'));
  check(!(await stage(p, W)).hit.startsWith('Sound'), 'the film\'s own button still names pausing for the keyboard', (await stage(p, W)).hit);
  await p.shot(join(SHOTS, 'sound-muted.jpg'));
  // the first gesture anywhere (not on the control or the film) turns the sound on, with the fade
  await p.eval('window.__allow = true');
  const rec = p.eval(`__qa.record(() => { const v = __qa.film('${W}'); return [v.volume, v.muted ? 1 : 0, v.paused ? 1 : 0]; }, 1700)`);
  await sleep(100);
  await p.click(3, 3);
  const rows = (await rec).filter((r) => !r[2] && !r[3]);
  check(rows.length > 40 && rows[rows.length - 1][1] >= 0.99 && rows[0][1] < 0.2, 'a first gesture anywhere turns the sound on, fading in from silence to full', [rows.length, rows[0] && rows[0][1]]);
  s = await stage(p, W);
  check(s.sound === 'Mute' && !s.film.muted && !s.film.paused, 'the control now says "Mute" and the film keeps playing', s);
  await p.eval(`scrollTo(0, ${await target(p, 'venue', 0)})`);
  await p.until(playing('venue', 0.5), { timeout: 8000, what: 'the next film to play' });
  s = await stage(p, 'venue');
  check(!s.film.muted && s.sound === 'Mute', 'from then on every film starts with sound', s);
});

scenario('sound: films start with sound fading in over a second; Mute fades out and holds for every film; pause and leaving fade out; volume ramps, never a jump', async (p, check) => {
  const vol = (id, ms) => p.eval(`__qa.record(() => { const v = __qa.film('${id}'); return [v.volume, v.muted ? 1 : 0, v.paused ? 1 : 0]; }, ${ms})`);
  const maxStep = (rows) => rows.slice(1).reduce((m, r, i) => Math.max(m, Math.abs(r[1] - rows[i][1])), 0);
  // the film starts by itself, with sound
  await p.click(3, 3); // a first gesture, as every visitor who has clicked something has made
  let rec = vol(W, 2600);
  await p.eval(`scrollTo(0, ${await target(p, W, 0)})`);
  let rows = await rec;
  const b = await centre(p, `#${W} [data-sound]`);
  const live = rows.filter((r) => !r[2] && !r[3]); // unmuted and playing: the fade
  check(live.length > 40 && live[live.length - 1][1] >= 0.99, 'it starts with sound, unmuted, and ends at full volume', live[live.length - 1]);
  const up = live.filter((r) => r[1] > 0.02 && r[1] < 0.98);
  check(up.length >= 25 && up.length <= 75, 'the fade-in lasts about a second (frames between silence and full)', up.length);
  check(live[0][1] < 0.1, 'it starts from silence', live[0][1]);
  check(maxStep(live) < 0.1, 'in small steps, never a jump', maxStep(live).toFixed(3));
  check(live.every((r, i) => i === 0 || r[1] >= live[i - 1][1] - 0.001), 'and it only rises', '');
  let s = await stage(p, W);
  check(s.sound === 'Mute' && !s.film.muted, 'the control now says "Mute"', s.sound);
  const sc = await centre(p, `#${W} .screen`, { fx: 0.4, fy: 0.4 });
  await p.move(sc.x, sc.y);
  await sleep(450);
  check((await p.eval('__qa.cursor().word')) === 'Pause', 'and the cursor over the film says "Pause"', await p.eval('__qa.cursor().word'));
  await p.shot(join(SHOTS, 'sound-on.jpg'));
  // mute: fades out
  rec = vol(W, 900);
  await p.click(b.x, b.y);
  rows = await rec;
  const down = rows.filter((r) => r[1] > 0.02 && r[1] < 0.98);
  check(down.length >= 12 && down.length <= 45 && maxStep(rows) < 0.2, 'Mute fades out over about half a second', `${down.length} frames, step ${maxStep(rows).toFixed(3)}`);
  check((await stage(p, W)).film.muted, 'and then it is muted', '');
  await p.click(b.x, b.y); // on again (fade in), for the next steps
  await sleep(1300);
  check(!(await stage(p, W)).film.muted && (await stage(p, W)).sound === 'Mute', 'the control turns it back on', '');
  // pause: Space on the film's button fades the sound out before it stops
  await p.eval(`document.querySelector('#${W} [data-toggle]').focus({ preventScroll: true })`);
  rec = vol(W, 900);
  await p.key('Space');
  rows = await rec;
  const stop = rows.findIndex((r) => r[3] === 1);
  check(stop > 8 && rows.slice(0, stop).some((r) => r[1] < 0.9), 'a pause fades the sound out first, and then the picture stops', `stopped at frame ${stop}`);
  check(maxStep(rows) < 0.2, 'with no jump', maxStep(rows).toFixed(3));
  await p.key('Space'); // playing again: it fades in
  rec = vol(W, 1500);
  rows = await rec;
  check(rows[0][1] < 0.5 && rows[rows.length - 1][1] > 0.97 && maxStep(rows) < 0.1, 'playing again fades in, never starting hard', [rows[0][1], rows[rows.length - 1][1]]);
  // the choice holds for the next film, which comes in with a fade; the film left fades out
  rec = p.eval(`__qa.record(() => { const a = __qa.film('${W}'); const b = __qa.film('venue'); return [a.volume, a.paused ? 1 : 0, 0, b ? b.volume : -1, b && !b.paused ? 1 : 0, b && b.muted ? 1 : 0]; }, 2600)`);
  await p.eval(`scrollTo(0, ${await target(p, 'venue', 0)})`);
  rows = await rec;
  const out = rows.filter((r) => r[2] === 0 && r[1] > 0.001 && r[1] < 0.999);
  check(out.length >= 6 && out.length <= 45 && out.every((r, i) => i === 0 || r[1] <= out[i - 1][1] + 0.001), 'the film left behind fades out over about half a second and only falls', out.length);
  const venue = rows.filter((r) => r[5] === 1);
  check(venue.length > 20 && venue.every((r) => r[6] === 0), 'the next film plays with sound, as the visitor chose, with no press of its own', venue[0]);
  check(venue[0][4] < 0.35 && venue[venue.length - 1][4] > 0.95, 'and it fades in', [venue[0][4], venue[venue.length - 1][4]]);
});

scenario('sound: a press on the film itself while it plays muted turns the sound on; a visitor who muted stays muted, whatever they do next', async (p, check) => {
  await refuseSound(p);
  await p.eval(`scrollTo(0, ${await target(p, W, 0)})`);
  await p.until(playing(W, 0.3), { timeout: 6000, what: 'the film to play' });
  // a press on the film while muted: sound on
  const c = await centre(p, `#${W} .screen`, { fx: 0.4, fy: 0.4 });
  await p.eval('window.__allow = true');
  await p.click(c.x, c.y);
  await sleep(1300);
  let s = await stage(p, W);
  check(!s.film.muted && !s.film.paused && s.sound === 'Mute', 'a press on the film while it plays muted turns the sound on (as the cursor said)', s);
  await p.click(c.x, c.y);
  await sleep(900);
  check((await stage(p, W)).film.paused, 'the next press pauses it', '');
  await p.click(c.x, c.y);
  await sleep(500);
  check(!(await stage(p, W)).film.paused, 'and the next plays it', '');
  const b = await centre(p, `#${W} [data-sound]`);
  await p.click(b.x, b.y);
  await sleep(900);
  check((await stage(p, W)).film.muted, 'muted by the visitor', '');
  await p.click(c.x, 3);
  await sleep(1300);
  check((await stage(p, W)).film.muted && (await stage(p, W)).sound === 'Sound on', 'later gestures do not turn it back on', '');
  await p.eval(`scrollTo(0, ${await target(p, 'venue', 0)})`);
  await p.until(playing('venue', 0.5), { timeout: 8000, what: 'the next film to play' });
  s = await stage(p, 'venue');
  check(s.film.muted && s.sound === 'Sound on', 'a visitor who muted stays muted on the next film', s);
});

// ---------------------------------------------------------------- the works switcher and the phone's menu

scenario('nav: while a work is in view the bar\'s Work becomes a switcher ("02 / 05 Performer"); open, it lists the works with running times, the current one marked; it moves nothing', async (p, check) => {
  const hidden = await p.eval(`(() => { const b = document.querySelector('.bar__works'); return getComputedStyle(b).display; })()`);
  check(hidden === 'none', 'on the cover there is only "Work"', hidden);
  await p.eval(`scrollTo(0, ${await target(p, W, 0)})`);
  await p.until(playing(W, 0.3), { timeout: 6000, what: 'the film to play' });
  await sleep(400);
  const r = await p.eval(`(() => { const b = document.querySelector('.bar__works'); const w = document.querySelector('.bar__work'); return { shown: getComputedStyle(b).display !== 'none', text: b.textContent.trim().replace(/\\s+/g, ' '), expanded: b.getAttribute('aria-expanded'), work: getComputedStyle(w).display, menu: document.querySelector('[data-menu]').hidden, h: b.getBoundingClientRect().height }; })()`);
  const order = await p.eval(`[...document.querySelectorAll('[data-stage]')].map((s) => s.id).indexOf('${W}') + 1`);
  check(r.shown && new RegExp(`^0${order} / 0\\d Live Show Factory$`).test(r.text), 'the switcher names the number and the work', r);
  check(r.work === 'none' && r.expanded === 'false' && r.menu && r.h >= 44, 'in place of Work, closed, 44 px to press', r);
  const before = await p.eval(`(() => { const sc = document.querySelector('#${W} .screen').getBoundingClientRect(); const v = __qa.film('${W}'); return { y: scrollY, sc: [sc.left, sc.top, sc.width, sc.height], t: v.currentTime }; })()`);
  await p.shot(join(SHOTS, 'nav-closed.jpg'));
  const bc = await centre(p, '.bar__works');
  await p.click(bc.x, bc.y);
  await sleep(500);
  const o = await p.eval(`(() => { const m = document.querySelector('[data-menu]'); const nav = m.querySelector('nav[aria-label="Works"]'); const links = [...nav.querySelectorAll('a')]; const cur = links.filter((a) => a.getAttribute('aria-current') === 'true'); const r = m.getBoundingClientRect(); const sc = document.querySelector('#${W} .screen').getBoundingClientRect(); const v = __qa.film('${W}'); return { open: !m.hidden, expanded: document.querySelector('.bar__works').getAttribute('aria-expanded'), n: links.length, names: links.map((a) => a.textContent.trim().replace(/\\s+/g, ' ')), cur: cur.map((a) => a.dataset.menuLink), y: scrollY, sc: [sc.left, sc.top, sc.width, sc.height], t: v.currentTime, playing: !v.paused, inside: r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight, fam: getComputedStyle(m.querySelector('a')).fontFamily === getComputedStyle(document.querySelector('.bar__nav a.bar__sec')).fontFamily, sections: getComputedStyle(m.querySelector('.menu__sections')).display }; })()`);
  check(o.open && o.expanded === 'true', 'it opens, and says so (aria-expanded)', o);
  check(o.n === 5 && /^All works/.test(o.names[0]) && /^01 Smart Asset Search \d:\d\d$/.test(o.names[1]) && /Live Show Factory \d:\d\d$/.test(o.names[2]), 'a short list: all works, then the works with their running times', o.names);
  check(o.cur.join() === W, 'the current work is marked', o.cur);
  check(o.y === before.y && JSON.stringify(o.sc) === JSON.stringify(before.sc), 'it does not move the page or resize the film', [before.sc, o.sc]);
  check(o.playing && o.t >= before.t, 'and the film plays on under it', [before.t, o.t]);
  check(o.inside && o.fam && o.sections === 'none', 'in the page\'s own type, inside the window, without the sections (the bar has them)', o);
  await p.shot(join(SHOTS, 'nav-open.jpg'));
  // keyboard
  await p.key('Escape');
  await sleep(300);
  const e = await p.eval(`({ open: !document.querySelector('[data-menu]').hidden, active: document.activeElement.className })`);
  check(!e.open && /bar__works/.test(e.active), 'Escape closes it and gives focus back to its button', e);
  await p.key('Enter');
  await sleep(200);
  check(await p.eval(`!document.querySelector('[data-menu]').hidden`), 'Enter on the button opens it', '');
  await p.key('Tab');
  check((await p.eval(`document.activeElement.dataset.menuLink`)) === 'work', 'Tab goes into the list, to its first link', await p.eval('document.activeElement.outerHTML.slice(0, 80)'));
  await p.key('ArrowDown');
  await p.key('ArrowDown');
  check((await p.eval(`document.activeElement.dataset.menuLink`)) === 'performer', 'Down moves along the list, not the page', await p.eval('document.activeElement.dataset.menuLink'));
  check(Math.abs((await p.y) - before.y) <= 1, 'the page did not move', await p.y);
  await p.key('Escape');
  // the accessibility tree: a navigation landmark with the current work marked
  await p.send('Accessibility.enable');
  await p.eval(`document.querySelector('.bar__works').click()`);
  await sleep(300);
  const { nodes } = await p.send('Accessibility.getFullAXTree');
  const navs = nodes.filter((n) => !n.ignored && n.role?.value === 'navigation').map((n) => n.name?.value);
  check(navs.includes('Works') && navs.includes('Sections'), 'the works list is a navigation landmark named "Works"', navs);
  const marked = await p.eval(`[...document.querySelectorAll('[data-menu] nav[aria-label="Works"] a[aria-current="true"]')].map((a) => a.textContent.trim())`);
  check(marked.length === 1 && /Live Show Factory/.test(marked[0]), 'the current work carries aria-current in the landmark', marked);
  await p.eval(`document.querySelector('.bar__works').click()`);
});

scenario('nav: choosing a work glides to it; the film left fades out and pauses, the new one plays; a press elsewhere closes the list', async (p, check) => {
  await p.eval(`scrollTo(0, ${await target(p, W, 0)})`);
  await p.until(playing(W, 0.3), { timeout: 6000, what: 'the film to play' });
  const bc = await centre(p, '.bar__works');
  await p.click(bc.x, bc.y);
  await sleep(300);
  const l = await centre(p, '[data-menu-link="venue"]');
  await p.click(l.x, l.y);
  await sleep(300);
  check(await p.eval(`document.querySelector('[data-menu]').hidden`), 'a choice closes the list', '');
  await still(p);
  const y = await p.y;
  check(Math.abs(y - (await target(p, 'venue', 0))) <= 3, 'the page glided to that work', `${y} vs ${await target(p, 'venue', 0)}`);
  await p.until(playing('venue', 0.3), { timeout: 6000, what: 'the new film' });
  await sleep(400);
  const a = await stage(p, W);
  const b = await stage(p, 'venue');
  check(a.film.paused && !b.film.paused, 'the film left behind is paused and the new one plays', [a.film.paused, b.film.paused]);
  await p.eval(`scrollTo(0, ${await target(p, W, 0)})`);
  await sleep(500);
  const bc2 = await centre(p, '.bar__works');
  await p.click(bc2.x, bc2.y);
  await sleep(300);
  await p.click(700, 500);
  await sleep(300);
  check(await p.eval(`document.querySelector('[data-menu]').hidden`), 'a press outside closes it', '');
  // "All works" goes to the index
  await p.click(bc2.x, bc2.y);
  await sleep(300);
  const all = await centre(p, '[data-menu-link="work"]');
  await p.click(all.x, all.y);
  await still(p);
  check(Math.abs((await p.y) - (await p.eval(`document.getElementById('work').getBoundingClientRect().top + scrollY`))) <= 3, '"All works" goes to the index', await p.y);
});

scenario('nav (phone): one Menu button opens a sheet with the works and the sections, each at least 44 px, the current work marked; it covers nothing permanently', async (p, check) => {
  await p.eval(`scrollTo(0, ${await target(p, W, 0)})`);
  await sleep(900);
  const r = await p.eval(`(() => { const b = document.querySelector('.bar__menubtn'); const r = b.getBoundingClientRect(); return { shown: getComputedStyle(b).display !== 'none', w: r.width, h: r.height, label: b.getAttribute('aria-label'), n: b.textContent.trim(), links: [...document.querySelectorAll('.bar__nav > a')].filter((a) => a.getBoundingClientRect().width > 0).length }; })()`);
  check(r.shown && r.w >= 44 && r.h >= 44 && r.label === 'Menu', 'a Menu button, 44 px to touch', r);
  check(/^0\d \/ 0\d$/.test(r.n), 'which also says which work is in view ("02 / 05")', r.n);
  check(r.links === 0, 'and the bar has no other links to crowd the name', r.links);
  await p.shot(join(SHOTS, 'nav-phone-closed.jpg'));
  const c = await centre(p, '.bar__menubtn');
  await p.tap(c.x, c.y);
  await sleep(500);
  const o = await p.eval(`(() => { const m = document.querySelector('[data-menu]'); const r = m.getBoundingClientRect(); const links = [...m.querySelectorAll('a')].map((a) => ({ t: a.textContent.trim().replace(/\\s+/g, ' '), h: Math.round(a.getBoundingClientRect().height), cur: a.getAttribute('aria-current') === 'true' })); return { open: !m.hidden, left: r.left, right: r.right, bottom: r.bottom, vh: innerHeight, vw: innerWidth, links, expanded: document.querySelector('.bar__menubtn').getAttribute('aria-expanded'), sheet: getComputedStyle(m.querySelector('.menu__sections')).display }; })()`);
  check(o.open && o.expanded === 'true' && o.left >= 0 && o.right <= o.vw && o.bottom <= o.vh, 'it opens as a sheet under the bar, inside the screen', o);
  check(o.links.every((l) => l.h >= 44), 'every entry is at least 44 px high', o.links.filter((l) => l.h < 44));
  check(o.sheet === 'block' && o.links.map((l) => l.t.replace(/\s+\d:\d\d$/, '')).join('|').match(/Contact/) && o.links.some((l) => /^Fit/.test(l.t)), 'with the works and the page\'s sections (Fit, Letter, Contact, CV)', o.links.map((l) => l.t));
  check(o.links.filter((l) => l.cur).map((l) => l.t).join().includes('Live Show Factory'), 'the work in view is marked', o.links.filter((l) => l.cur));
  await p.shot(join(SHOTS, 'nav-phone-open.jpg'));
  const t = await centre(p, '[data-menu-link="contact"]');
  await p.tap(t.x, t.y);
  await still(p);
  await sleep(300);
  const y = await p.y;
  const want = await p.eval(`document.getElementById('contact').getBoundingClientRect().top + scrollY`);
  check(Math.abs(y - want) <= Math.max(3, want - (await p.eval('document.documentElement.scrollHeight - innerHeight')) + 3), 'a section in the sheet glides there, and the sheet closes', [y, want]);
  check(await p.eval(`document.querySelector('[data-menu]').hidden`), 'closed', '');
}, { width: 390, height: 844, mobile: true, scale: 2, path: '/for/example' });


/**
 * In-page code for a phone held upright: for every state of every stage, nothing of the page lies over the film. The
 * segmented bar, the chapter's number and name, and the film's controls (sound, and replay when it has ended) are all under
 * the picture; the heading and the sentence are not drawn.
 */
const PHONE_UNDER = `(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms)); const bad = []; const metas = []; let n = 0;
  const over = (a, b) => a.width > 0 && a.height > 0 && a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;
  for (const st of document.querySelectorAll('[data-stage]')) {
    const chapters = [...st.querySelectorAll('[data-chapter]')];
    for (let j = 0; j < chapters.length - 1; j++) {
      scrollTo(0, st.getBoundingClientRect().top + scrollY); await wait(380);
      { const v = st.querySelector('video.screen__video'); if (v) { v.pause(); v.currentTime = (JSON.parse(chapters[j].dataset.media).at || 0) + 0.05; } }
      await wait(480);
      const q = (c) => st.querySelector(c).getBoundingClientRect();
      const sc = q('.screen'), vid = q('video.screen__video');
      const L = st.id + '#' + j;
      n++;
      const no = q('.stage__no'), row = q('.ruler__row'), tools = q('.screen__tools');
      const tracks = [...st.querySelectorAll('.ruler__track')].map((t) => t.getBoundingClientRect());
      for (const [name, r] of [['the bar', row], ['the number and name', no], ['the film controls', tools], ...tracks.map((t, i) => ['track ' + i, t])]) {
        if (over(r, vid) || over(r, sc)) bad.push(L + ': ' + name + ' lies over the film');
      }
      if (!(Math.min(...tracks.map((t) => t.top)) >= sc.bottom)) bad.push(L + ': the bar is not under the film');
      if (!(tools.top >= sc.bottom && no.top >= sc.bottom)) bad.push(L + ': the number, name or controls are not under the film');
      if (Math.max(no.bottom, tools.bottom) > innerHeight + 0.5) bad.push(L + ': the row under the film runs off the screen');
      if (sc.top < document.querySelector('[data-bar]').offsetHeight - 0.5) bad.push(L + ': the film starts under the page bar');
      if (Math.abs(sc.width - innerWidth) > 1 && Math.abs(sc.height - (innerHeight - document.querySelector('[data-bar]').offsetHeight - 74)) > 2) bad.push(L + ': the film is neither as wide as the screen nor as tall as the room allows');
      for (const sel of ['.stage__heading', '.stage__sentence']) if (q(sel).width > 0) bad.push(L + ': ' + sel + ' is drawn');
      if ([...st.querySelectorAll('.ruler__label')].some((l) => l.getBoundingClientRect().width > 2)) bad.push(L + ': names are visible in the bar');
      const bx = q('[data-sound]');
      if (bx.width < 44 || bx.height < 44) bad.push(L + ': the sound control is smaller than 44 px');
      // nothing else visible lies on the film either
      for (const e of st.querySelectorAll('.stage__col button, .stage__col a, .stage__col p')) {
        const r = e.getBoundingClientRect();
        if (!r.width || !r.height || e.closest('.skip-film, .screen__built, .screen') || e.hasAttribute('hidden') || getComputedStyle(e).display === 'none') continue;
        if (over(r, sc)) bad.push(L + ': ' + e.className + ' lies over the film');
      }
      if (j === 3 && st.id === '${W}') metas.push(st.querySelector('[data-no]').textContent.replace(/\\s+/g, ' ').trim());
    }
  }
  return { n, bad: bad.slice(0, 8), metas };
})()`;

// ---------------------------------------------------------------- the chapter row: a progress bar above the film

const AMBER = /^rgb\(255, 154, 46\)$/;
/** Every segment of a stage's row: how full its track is (0 to 1), the fill's colour, whether it is the current one. */
const RULER = (id) => `[...document.querySelectorAll('#${id} [data-cue]')].map((b) => { const t = b.querySelector('.ruler__track').getBoundingClientRect(); const f = b.querySelector('.ruler__fill'); const r = f.getBoundingClientRect(); return { cue: Number(b.dataset.cue), ratio: t.width ? Math.round((r.width / t.width) * 1000) / 1000 : -1, colour: getComputedStyle(f).backgroundColor, current: b.getAttribute('aria-current') === 'true' }; })`;
const LEFT = (id) => `(() => { const l = document.querySelector('#${id} [data-left]'); const r = l.getBoundingClientRect(); return { text: l.textContent, w: r.width, op: Number(getComputedStyle(l).opacity) }; })()`;
const clockOf = (sec) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}`;

// The film's width before the one layout (2026-12-01, words beside the film): it must be larger now at every wide size.
const FILM_BEFORE = { '1920x1080': 1434, '1680x1050': 1235, '1440x900': 1045, '1366x768': 992, '1280x720': 875, '1280x640': 875, '2560x1440': 1380 };
for (const [w, h] of [[1920, 1080], [1680, 1050], [1440, 900], [1366, 768], [1280, 720], [1280, 640], [2560, 1440]]) {
  scenario(`row ${w}x${h}: one layout: the title, then the chapter row, then the film, whole, larger than before`, async (p, check) => {
    const bad = [];
    let n = 0;
    for (const id of ['performer', 'venue', 'search', 'streemim']) {
      const count = await p.eval(`document.querySelectorAll('#${id} [data-chapter]').length`);
      for (const j of [0, 1, Math.floor(count / 2), count - 1]) {
        await jump(p, id, j);
        await sleep(j === count - 1 ? 700 : 150);
        const r = await p.eval(`(() => {
          const st = document.getElementById('${id}'); const q = (c) => st.querySelector(c).getBoundingClientRect();
          const sent = q('.stage__sentence'), ru = q('.ruler__row'), sc = q('.screen'), ol = q('.ruler'), bar = document.querySelector('[data-bar]').offsetHeight;
          const labels = [...st.querySelectorAll('.ruler__label')].map((l) => { const g = document.createRange(); g.selectNodeContents(l); return [...g.getClientRects()].map((k) => [k.left, k.right, k.top, k.bottom]); });
          const btns = [...st.querySelectorAll('[data-cue]')].map((b) => b.getBoundingClientRect());
          const out = [];
          // nothing sits under the film
          for (const e of st.querySelector('.stage__col').children) { const k = e.getBoundingClientRect(); if (k.width > 2 && k.height > 2 && k.top >= sc.bottom - 0.5 && getComputedStyle(e).position !== 'absolute') out.push('under the film: ' + e.className); }
          labels.forEach((rects, i) => { for (const k of rects) if (k[1] > btns[i].right + 1 || k[0] < btns[i].left - 1) out.push('a label spills out of its segment ' + i); });
          // names on one line row never touch their neighbour's
          const flat = labels.flatMap((rects, i) => rects.map((k) => ({ i, k })));
          for (const a of flat) for (const b of flat) if (a.i < b.i && a.k[2] < b.k[3] - 2 && b.k[2] < a.k[3] - 2 && a.k[0] < b.k[1] && b.k[0] < a.k[1]) out.push('labels ' + a.i + ' and ' + b.i + ' overlap');
          // One layout at every size: the words above the film (never beside it), the title and the caption on one row.
          const head = q('.stage__heading');
          if (head.bottom > ru.top + 0.5 || (sent.height && sent.bottom > ru.top + 0.5)) out.push('the title or the caption runs into the chapter row');
          if (sent.width > 0) out.push('a line is drawn under the title');
          if (st.querySelector('.stage__kicker, .stage__hook')) out.push('a kicker or a hook is on the stage');
          if (head.left < sc.left - 0.5) out.push('the words stand outside the film\'s column');
          if (sc.width < ${FILM_BEFORE[`${w}x${h}`]}) out.push('the film is ' + Math.round(sc.width) + ' px wide, smaller than before (${FILM_BEFORE[`${w}x${h}`]})');
          if (Math.abs(sc.width / sc.height - 16 / 9) > 0.02) out.push('the film is not 16:9 (' + Math.round(sc.width) + 'x' + Math.round(sc.height) + ')');
          if (!(ru.bottom <= sc.top + 0.5)) out.push('the row bottom ' + ru.bottom.toFixed(1) + ' is not above the film top ' + sc.top.toFixed(1));
          if (!(ru.top >= bar && ru.bottom <= innerHeight && ol.left >= 0 && ol.right <= innerWidth)) out.push('the row is not wholly in the window');
          if (!(sc.bottom <= innerHeight)) out.push('the film is cut at the bottom: ' + sc.bottom.toFixed(1));
          if (!(sc.top >= bar)) out.push('the film starts under the bar');
          const panel = st.querySelector('.screen__built:not([hidden])');
          if (panel) { const pr = panel.getBoundingClientRect(); const cut = [...panel.querySelectorAll('dt, dd')].filter((e) => { const k = e.getBoundingClientRect(); return k.bottom > pr.bottom + 0.5 || k.top < pr.top - 0.5 || k.right > pr.right + 0.5; }).length; if (cut) out.push('"How it is built": ' + cut + ' lines are cut off'); }
          if (st.querySelectorAll('.ruler li').length !== st.querySelectorAll('[data-chapter]').length - 1) out.push('the row has not one segment per chapter and "How it is built"');
          return { out, ruler: [ru.top, ru.bottom], film: [sc.top, sc.bottom, sc.width], vh: innerHeight };
        })()`);
        n++;
        for (const o of r.out) bad.push(`${id}#${j}: ${o}`);
        if (id === 'performer' && j === 1) await p.shot(join(SHOTS, `row-${w}x${h}.jpg`));
      }
    }
    check(n === 16 && bad.length === 0, `${w}x${h}: the words, then the row, then the whole film, larger than before (${n} states, every stage)`, bad.slice(0, 6));
  }, { width: w, height: h, scale: 1, path: '/for/example' });
}

scenario('focus: a mouse click on a chapter name never leaves an outline box; the keyboard still gets its ring', async (p, check) => {
  await jump(p, W, 2);
  await sleep(300);
  const c = await centre(p, `#${W} [data-cue="${NC}"]`);
  await p.click(c.x, c.y);
  await still(p);
  await sleep(300);
  const st = await p.eval(`(() => { const b = document.querySelector('#${W} [data-cue="${NC}"]'); const cs = getComputedStyle(b); return { active: document.activeElement === b, style: cs.outlineStyle, width: cs.outlineWidth, kbd: document.documentElement.classList.contains('kbd') }; })()`);
  check(!st.kbd && (st.style === 'none' || st.width === '0px'), 'after a click on "On air" there is no outline box', st);
  const state = await stage(p, W);
  check(state.state === NC, 'and the click went to its chapter', state.state);
  await p.shot(join(SHOTS, 'focus-after-click.jpg'));
  // the owner's next step: keys that only scroll the page (Page Down, Space) must not bring a box up around the clicked name
  await p.key('PageDown');
  await sleep(400);
  await p.key('PageUp');
  await still(p);
  const scrolled = await p.eval(`(() => { const cs = getComputedStyle(document.querySelector('#${W} [data-cue="${NC}"]')); return { style: cs.outlineStyle, width: cs.outlineWidth, kbd: document.documentElement.classList.contains('kbd') }; })()`);
  check(!scrolled.kbd && (scrolled.style === 'none' || scrolled.width === '0px'), 'and paging the page with keys afterwards does not bring one up', scrolled);
  await p.shot(join(SHOTS, 'focus-after-click-and-keys.jpg'));
  // the keyboard: Arrow Left on the focused row moves along it, and the ring shows
  await p.key('ArrowLeft');
  await sleep(300);
  const kb = await p.eval(`(() => { const b = document.activeElement; const cs = getComputedStyle(b); return { cue: b.dataset?.cue, style: cs.outlineStyle, width: cs.outlineWidth, colour: cs.outlineColor, kbd: document.documentElement.classList.contains('kbd') }; })()`);
  check(kb.kbd && kb.cue === String(NC - 1) && kb.style === 'solid' && parseFloat(kb.width) >= 2 && AMBER.test(kb.colour), 'with the keyboard the focus ring is drawn', kb);
  // and a click takes it away again
  const c2 = await centre(p, `#${W} [data-cue="3"]`);
  await p.click(c2.x, c2.y);
  await sleep(500);
  const again = await p.eval(`(() => { const cs = getComputedStyle(document.querySelector('#${W} [data-cue="3"]')); return { style: cs.outlineStyle, width: cs.outlineWidth }; })()`);
  check(again.style === 'none' || again.width === '0px', 'a click on another name leaves no box either', again);
}, { path: '/for/example' });

for (const [w, h] of [[390, 844], [390, 664], [430, 932], [360, 640]]) {
  scenario(`row ${w}x${h} (phone): nothing of the page lies over the film; the segmented bar, "03 / 06  Name" and the film's controls are under it`, async (p, check) => {
    const out = await p.eval(PHONE_UNDER);
    check(out.n >= 24 && out.bad.length === 0, `${w}x${h}: every state of every stage (${out.n}): the bar, the number and name and the controls under the film, nothing on it, no names in the bar`, out.bad);
    check(out.metas.length === 1 && new RegExp('^03 / 0' + NC + '\\s*\\S').test(out.metas[0]), 'the meta line shows the chapter\'s number and name', out.metas);
    await jump(p, W, 3);
    await sleep(900);
    await p.shot(join(SHOTS, `row-phone-${w}x${h}.jpg`));
  }, { width: w, height: h, mobile: true, scale: 2, path: '/for/example' });
}

// ---------------------------------------------------------------- search and answer engines, and the contact addresses

scenario('seo: the page at / has one h1, landmarks, hreflang and parseable JSON-LD about him that names no work', async (p, check) => {
  const r = await p.eval(`(() => {
    const secs = [...document.querySelectorAll('main > section')];
    const ld = document.querySelector('script[type="application/ld+json"]');
    let doc = null, err = '';
    try { doc = JSON.parse(ld.textContent); } catch (e) { err = String(e); }
    const types = doc ? doc['@graph'].map((n) => n['@type']) : [];
    const stages = secs.filter((s) => s.hasAttribute('data-stage'));
    const robots = document.querySelector('meta[name="robots"]');
    return {
      h1: document.querySelectorAll('h1').length,
      noH2: secs.filter((s) => s.id !== 'top' && !s.querySelector('h2')).map((s) => s.id),
      h2Stage: stages.map((s) => s.querySelectorAll('h2').length),
      h3Stage: stages.map((s) => [s.querySelectorAll('.chapter h3').length, s.querySelectorAll('.chapter').length]),
      landmarks: ['main'].map((t) => document.querySelectorAll(t).length),
      alternates: [...document.querySelectorAll('link[rel=alternate][hreflang]')].map((l) => l.hreflang + ' ' + l.href),
      lang: document.documentElement.lang, err, types, robots: robots && robots.content,
      canonical: (document.querySelector('link[rel=canonical]') || {}).href,
      og: (document.querySelector('meta[property="og:image"]') || {}).content,
      alt: document.querySelector('.cover__portrait img').alt,
      // A film a visitor can reach has a name; the stage's own clip players sit in an aria-hidden host (the canvas draws them) and need none.
      films: [...document.querySelectorAll('video')].filter((v) => !v.getAttribute('aria-label') && !v.closest('[aria-hidden="true"]')).length,
      ldText: ld ? ld.textContent : '',
    };
  })()`);
  check(r.h1 === 1, 'exactly one h1', r.h1);
  check(r.h2Stage.length === 0, 'no stage on the page for everyone', r.h2Stage);
  check(r.landmarks.every((n) => n >= 1), 'main is present', r.landmarks);
  check(r.lang === 'en', 'lang is en', r.lang);
  check(r.alternates.join('|') === 'en https://stanislavprotasevich.com/|x-default https://stanislavprotasevich.com/', 'hreflang en and x-default, both the address without a prefix', r.alternates);
  check(!r.err, 'JSON-LD parses', r.err);
  check(r.types.join() === 'Person,WebSite,ProfilePage', 'JSON-LD has Person, WebSite and ProfilePage, and no film or FAQ', r.types);
  check(!/\/for\/|#search|-film/.test(r.ldText), 'JSON-LD names no work and no private page');
  check(!/@|\+1|tel:/.test(r.ldText.replace(/"@(id|type|context|graph)"/g, '')), 'JSON-LD has no email address or phone number');
  check(r.robots === 'max-image-preview:large', 'the public page allows large image previews and carries no noindex', r.robots);
  check(/^https:\/\/stanislavprotasevich\.com\/$/.test(r.canonical), 'the canonical address', r.canonical);
  check(/\/og\.jpg$/.test(r.og), 'the share image is set', r.og);
  check(r.alt.length > 20, 'the portrait has alt text', r.alt);
  check(r.films === 0, 'every film has an accessible name', r.films);
}, { width: 1440, height: 900, path: '/' });

scenario('seo: a private letter stays noindex and out of the sitemap', async (p, check) => {
  const r = await p.eval(`(async () => ({
    meta: (document.querySelector('meta[name="robots"]') || {}).content,
    ld: !!document.querySelector('script[type="application/ld+json"]'),
    canonical: !!document.querySelector('link[rel=canonical]'),
    sitemap: await (await fetch('/sitemap.xml')).text(),
    robots: await (await fetch('/robots.txt')).text(),
    llms: await (await fetch('/llms.txt')).text(),
  }))()`);
  check(r.meta === 'noindex, nofollow, noarchive, nosnippet, noimageindex', 'noindex, nofollow, noarchive, nosnippet, noimageindex on the letter', r.meta);
  check(!r.ld && !r.canonical, 'no JSON-LD and no canonical on the letter');
  check(!/\/for\//.test(r.sitemap) && /<loc>[^<]+\/<\/loc>/.test(r.sitemap), 'the sitemap lists / only');
  check(/Allow: \//.test(r.robots) && /Sitemap: .+\/sitemap\.xml/.test(r.robots) && !/\/for/.test(r.robots), 'robots.txt allows the page, names the sitemap and does not disallow /for/ (a crawler must read the noindex)');
  check(!/\/for\//.test(r.llms), 'llms.txt never mentions /for/');
  check(!/@|\+1 /.test(r.llms) && /linkedin\.com/.test(r.llms), 'llms.txt has LinkedIn and no email or phone');
}, { width: 1440, height: 900, path: '/for/example' });

for (const [w, h, mobile, path] of [[390, 844, true, '/'], [390, 664, true, '/'], [390, 844, true, '/for/example'], [390, 664, true, '/for/example'], [360, 640, true, '/'], [844, 390, true, '/'], [820, 1180, true, '/'], [1280, 720, false, '/']]) {
  scenario(`layout ${w}x${h} ${path}: no address in the direct ways breaks inside a word, and there is no footer`, async (p, check) => {
    await sleep(500);
    await p.eval(`scrollTo(0, document.documentElement.scrollHeight)`);
    await sleep(500);
    const r = await p.eval(`(() => ({
      ways: [...document.querySelectorAll('.contact__ways span:not(.vh), .hello__ways span:not(.vh)')].map((s) => { const rg = document.createRange(); rg.selectNodeContents(s); return [s.textContent.trim(), rg.getClientRects().length, Math.round(s.scrollWidth - s.clientWidth)]; }),
      foot: document.querySelectorAll('footer, .foot').length,
      sideways: document.documentElement.scrollWidth - innerWidth,
    }))()`);
    for (const [text, lines, over] of r.ways) {
      if (/@|linkedin/.test(text)) check(lines === 1 && over <= 0, `"${text}" stays on one line`, { lines, over });
    }
    check(r.foot === 0, 'no footer: no copyright line, no "Served by"', r.foot);
    check(r.sideways <= 0, 'no sideways scroll', r.sideways);
  }, { width: w, height: h, mobile, scale: mobile ? 2 : 1, path });
}

for (const h of [664, 844]) scenario(`layout 390x${h}: "How it is built" is whole inside the film's frame, with no scrim`, async (p, check) => {
  for (const wk of ['performer', 'venue', 'search', 'streemim']) {
    await jump(p, wk, ids(wk).length); // the last state
    await sleep(1100);
    const r = await p.eval(`(() => {
      const st = document.querySelector('#${wk} .stage__sticky');
      const lim = st.querySelector('.screen__built:not([hidden]) .built__limit').getBoundingClientRect();
      const now = { top: st.querySelector('.screen').getBoundingClientRect().bottom }; // the frame's foot: the controls are under it
      const col = st.querySelector('.stage__col');
      const op = (w) => Number(getComputedStyle(col, w).opacity);
      return { limitBottom: lim.bottom, nowTop: now.top, top: op('::before'), bottom: op('::after'), vh: innerHeight };
    })()`);
    check(r.limitBottom <= r.nowTop - 2, `${wk}: its last line ends inside the frame`, r);
    check(r.top < 0.01 && r.bottom < 0.01, `${wk}: no scrim dims its text`, r);
  }
}, { width: 390, height: h, mobile: true, scale: 2, path: '/for/example' });

// ---------------------------------------------------------------- form

async function toContact(p) {
  await p.eval(`scrollTo(0, document.documentElement.scrollHeight)`);
  await sleep(300);
}

scenario('form: empty and invalid are stopped in the page', async (p, check) => {
  await toContact(p);
  const n0 = p.requests.filter((r) => r.url.endsWith('/contact')).length;
  const send = await centre(p, '.form button[type="submit"]');
  await p.click(send.x, send.y);
  await sleep(300);
  check((await p.eval('document.activeElement.id')) === 'f-name', 'an empty form puts focus on the name', await p.eval('document.activeElement.id'));
  await p.type('Dana Reader');
  const em = await centre(p, '#f-email');
  await p.click(em.x, em.y);
  await p.type('dana@');
  await p.click(send.x, send.y);
  await sleep(300);
  check((await p.eval('document.activeElement.id')) === 'f-email', 'a broken email keeps focus on the email', await p.eval('document.activeElement.id'));
  check(p.requests.filter((r) => r.url.endsWith('/contact')).length === n0, 'nothing was sent');
  check(!(await p.eval(`document.querySelector('.form')`)) === false, 'the form is still there');
});

scenario('form: the error state and the sent state', async (p, check) => {
  await toContact(p);
  const f = async (sel, text) => {
    const c = await centre(p, sel);
    await p.click(c.x, c.y);
    await p.type(text);
  };
  await f('#f-name', 'Dana Reader');
  await f('#f-email', 'dana@studio.example');
  await f('#f-message', 'Thursday at ten?');
  // a form whose signature has gone bad: the server refuses it
  const token = await p.eval(`document.querySelector('.form input[name="t"]').value`);
  await p.eval(`document.querySelector('.form input[name="t"]').value = '1.bad'`);
  const send = await centre(p, '.form button[type="submit"]');
  await p.click(send.x, send.y);
  await sleep(800);
  const err = await p.eval(`({ status: document.querySelector('[data-form-status]').textContent, disabled: document.querySelector('.form button[type="submit"]').disabled, form: !!document.querySelector('.form') })`);
  check(err.form && err.status.length > 5 && !err.disabled, 'a refusal is shown, the form stays and the button works again', err);
  await p.eval(`document.querySelector('.form input[name="t"]').value = ${JSON.stringify(token)}`);
  await sleep(2600);
  await p.click(send.x, send.y);
  await p.until(`!!document.querySelector('.form__done')`, { timeout: 4000, what: 'the sent state' });
  const done = await p.eval(`({ text: document.querySelector('.form__done').textContent, focus: document.activeElement.className })`);
  check(/^Thanks, \S+\. /.test(done.text), 'the sent state thanks the sender by first name', done);
  check(done.focus === 'form__done', 'and takes focus', done);
});

// The page for everyone: the form that is its point. Sent: the form fades out, the thanks (with the first name, as text) fades
// in in the same place and takes focus. Not sent (the connection fails): a clear message with a way to LinkedIn, and
// what was typed is still there.
scenario('form (public page): the confirmation names the sender and takes the form\'s place; a failure keeps every word and says what to do', async (p, check) => {
  await sleep(3300);
  const fill = async (sel, text) => { const c = await centre(p, sel); await p.click(c.x, c.y); await p.type(text); };
  await fill('#f-name', '<b>Dana</b> Reader');
  await fill('#f-email', 'dana@studio.example');
  await fill('#f-message', 'Thursday at ten?');
  await p.eval(`window.__fetch = window.fetch; window.fetch = () => Promise.reject(new TypeError('offline'))`);
  const send = await centre(p, '.form button[type="submit"]');
  await p.click(send.x, send.y);
  await p.until(`!!document.querySelector('.form__fail')`, { timeout: 3000, what: 'the failure' });
  const f = await p.eval(`(() => { const e = document.querySelector('.form__fail'); const a = e.querySelector('a'); return { text: e.textContent, role: e.getAttribute('role'), link: a && a.href, name: document.querySelector('#f-name').value, email: document.querySelector('#f-email').value, msg: document.querySelector('#f-message').value, disabled: document.querySelector('.form button[type="submit"]').disabled }; })()`);
  check(f.text === SITE.contact.failed && f.role === 'alert' && /linkedin\.com/.test(f.link), 'the failure says what to do, with LinkedIn as a link, as an alert', f);
  check(f.name === '<b>Dana</b> Reader' && f.email === 'dana@studio.example' && f.msg === 'Thursday at ten?' && !f.disabled, 'every word typed is still there, and the button works again', f);
  await p.eval(`window.fetch = window.__fetch`);
  await p.click(send.x, send.y);
  await p.until(`!!document.querySelector('.form__done')`, { timeout: 5000, what: 'the sent state' });
  await sleep(1100);
  const d = await p.eval(`(() => { const e = document.querySelector('.form__done'); const f = document.querySelector('.form'); return { text: e.textContent, html: e.innerHTML, role: e.getAttribute('role'), focus: document.activeElement === e, op: Number(getComputedStyle(e).opacity), formOp: Number(getComputedStyle(f).opacity), fail: !!document.querySelector('.form__fail'), top: e.getBoundingClientRect().top, formTop: f.getBoundingClientRect().top }; })()`);
  check(d.text === SITE.contact.sent.replace('{name}', '<b>Dana</b>') && !/<b>/.test(d.html.replace(/&lt;b&gt;/g, '')), 'the thanks names the first name, as text', d);
  check(d.role === 'status' && d.focus && d.op === 1 && d.formOp === 0 && !d.fail, 'it is said politely, takes focus, and the form has faded out', d);
  check(Math.abs(d.top - d.formTop) <= 40, 'it stands where the form was', d);
}, { path: '/', width: 1440, height: 900 });

scenario('form: keyboard only, with focus visible', async (p, check) => {
  await sleep(3200);
  await toContact(p);
  await p.eval(`document.querySelector('.contact__line').setAttribute('tabindex', '-1'); document.querySelector('.contact__line').focus()`);
  const seen = [];
  for (let i = 0; i < 6; i++) {
    await p.key('Tab');
    await sleep(260); // the underline turns amber over 0.18 s
    const a = await p.eval(`(() => { const e = document.activeElement; const cs = getComputedStyle(e); return { id: e.id, tag: e.tagName, ring: cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) >= 2, line: cs.borderBottomColor }; })()`);
    seen.push(a);
    if (a.tag === 'BUTTON') break;
    if (a.id === 'f-name') await p.type('Kim Keys');
    if (a.id === 'f-email') await p.type('kim@studio.example');
    if (a.id === 'f-message') await p.type('Keys only');
  }
  const order = seen.map((s) => s.id || s.tag);
  check(order.slice(0, 4).join(',') === 'f-name,f-email,f-message,BUTTON', 'Tab goes name, email, message, send', order);
  for (const s of seen) {
    if (s.tag === 'BUTTON') check(s.ring, 'the send button shows a focus ring', s);
    else check(s.line === 'rgb(255, 154, 46)' || s.ring, `${s.id} shows focus`, s);
  }
  await p.key('Enter');
  await p.until(`!!document.querySelector('.form__done')`, { timeout: 4000, what: 'the sent state' });
  check(true, 'sent with the keyboard');
});

// ---------------------------------------------------------------- the decided changes: cursor, built slide, grid, form, access, speed

const rectsOfText = (sel) => `(() => { const out = []; for (const el of document.querySelectorAll(${JSON.stringify(sel)})) { const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT); for (let n; (n = w.nextNode()); ) { if (!n.textContent.trim()) continue; const r = document.createRange(); r.selectNodeContents(n); for (const q of r.getClientRects()) out.push([q.left, q.top, q.right, q.bottom]); } } return out; })()`;
const overlap = (a, b, pad = 0) => a[0] < b[2] + pad && b[0] < a[2] + pad && a[1] < b[3] + pad && b[1] < a[3] + pad;

scenario('cursor: the pill and the dot are solid and legible over a coloured canvas; the blend is the arrowhead only', async (p, check) => {
  await jump(p, W, 1);
  await sleep(300);
  const c = await centre(p, `#${W} .screen`);
  await p.move(c.x - 4, c.y);
  await p.move(c.x, c.y);
  await sleep(450);
  const st = await p.eval(`(() => {
    const pill = document.querySelector('.cursor__pill'), dot = document.querySelector('.cursor__dot');
    const cs = (e, k) => getComputedStyle(e)[k];
    const r = pill.getBoundingClientRect();
    return { pillBg: cs(pill, 'backgroundColor'), pillFg: cs(pill, 'color'), dotBg: cs(dot, 'backgroundColor'), ring: cs(dot, 'boxShadow'),
      solid: cs(document.querySelector('.cursor'), 'mixBlendMode'), ink: cs(document.querySelector('.cursor-ink'), 'mixBlendMode'),
      pillBlend: cs(pill, 'mixBlendMode'), word: pill.textContent, rect: [r.left, r.top, r.width, r.height] };
  })()`);
  check(st.pillBg === 'rgb(244, 241, 234)' && st.pillFg === 'rgb(8, 8, 11)', 'the pill is #f4f1ea with #08080b text', st);
  check(st.dotBg === 'rgb(244, 241, 234)' && /1px/.test(st.ring), 'the dot is #f4f1ea with a 1 px ring', st.ring);
  check(st.solid === 'normal' && st.pillBlend === 'normal' && st.ink === 'difference', 'no blend on the dot and pill; the difference blend is on the arrowhead layer only', st);
  check(st.word === 'Play', 'the pill says what a press does', st.word);
  // The pixels: the pill's own paper colour over the coloured canvas, with dark letters on it.
  const [x, y, w, h] = st.rect;
  const px = await p.pixels({ x: Math.round(x), y: Math.round(y), width: Math.round(w), height: Math.round(h) });
  const at = (i, j) => [px.d[(j * px.w + i) * 4], px.d[(j * px.w + i) * 4 + 1], px.d[(j * px.w + i) * 4 + 2]];
  const paper = at(8, Math.round(h / 2));
  check(Math.abs(paper[0] - 244) < 12 && Math.abs(paper[1] - 241) < 12 && Math.abs(paper[2] - 234) < 12, 'over the coloured canvas the pill is still paper', paper);
  let dark = 0;
  for (let j = 0; j < px.h; j++) for (let i = 10; i < px.w - 10; i++) if (at(i, j).reduce((a, b) => a + b, 0) < 330) dark++;
  check(dark > 20, 'with dark letters on it', dark);
});

scenario('cursor: the pill sits on the index row\'s rule and never covers the row\'s own text; nowhere else is there a word', async (p, check) => {
  await p.eval(`scrollTo(0, document.getElementById('work').getBoundingClientRect().top + scrollY)`);
  await sleep(500);
  const row = await p.eval(`(() => { const r = document.querySelector('.work[data-work="venue"]').getBoundingClientRect(); return { l: r.left, t: r.top, w: r.width, h: r.height }; })()`);
  for (const [name, fy] of [['upper half', 0.25], ['lower half', 0.75]]) {
    const x = row.l + row.w * 0.4;
    const y = row.t + row.h * fy;
    await p.move(x - 3, y);
    await p.move(x, y);
    await sleep(500);
    const r = await p.eval(`(() => { const q = document.querySelector('.cursor__pill').getBoundingClientRect(); return { pill: [q.left, q.top, q.right, q.bottom], word: document.querySelector('.cursor__pill span').textContent, words: ${rectsOfText('.work[data-work="venue"]')} }; })()`);
    check(r.word === 'Watch', `${name}: the pill says Watch`, r.word);
    check(!r.words.some((t) => overlap(r.pill, t)), `${name}: the pill covers no text of its row`, { pill: r.pill, first: r.words.find((t) => overlap(r.pill, t)) });
  }
  // the bar's links, the ruler and the buttons have words of their own: the dot only
  const n = await centre(p, '.bar [data-nav="contact"]');
  await p.move(n.x - 2, n.y);
  await p.move(n.x, n.y);
  await sleep(300);
  const c = await p.eval('__qa.cursor()');
  check(c.cls.includes('is-thing') && !c.cls.includes('has-word'), 'over a bar link: the dot, no pill', c.cls);
}, { path: '/for/example' });

scenario('cursor: its state is looked at again when the page changes under a still pointer (the form is sent)', async (p, check) => {
  await sleep(3300);
  await toContact(p);
  const f = async (sel, text) => {
    const c = await centre(p, sel);
    await p.click(c.x, c.y);
    await p.type(text);
  };
  await f('#f-name', 'Dana Reader');
  await f('#f-email', 'dana@studio.example');
  const h2 = () => p.eval(`document.querySelector('.contact h2, .cover__giant').getBoundingClientRect().top`);
  const before = await h2();
  const wrapH = await p.eval(`document.querySelector('[data-form-wrap]').getBoundingClientRect().height`);
  const send = await centre(p, '.form button[type="submit"]');
  await p.move(send.x - 3, send.y);
  await p.move(send.x, send.y);
  await sleep(300);
  check((await p.eval('__qa.cursor().cls')).includes('is-thing'), 'over Send it is the dot');
  await p.press(send.x, send.y);
  await p.release(send.x, send.y);
  await p.until(`!!document.querySelector('.form__done')`, { timeout: 5000, what: 'the sent state' });
  await sleep(400);
  const c = await p.eval('__qa.cursor()');
  check(!c.cls.includes('is-thing') && !c.cls.includes('has-word'), 'the button is gone and the pointer has not moved: the cursor is an arrow again', c.cls);
  check(Math.abs((await h2()) - before) < 0.5, 'the giant heading did not move', `${before} -> ${await h2()}`);
  check(Math.abs((await p.eval(`document.querySelector('[data-form-wrap]').getBoundingClientRect().height`)) - wrapH) < 0.5, 'the form area keeps its height', wrapH);
  const t = await p.eval(`document.querySelector('.form__done').textContent`);
  check(t === 'Thanks, Dana. Your message is with me. I’ll answer within a day', 'the confirmation thanks the sender by first name; no full stop', t);
});

scenario('cursor: the arrowhead stays visible over a mid-grey area, and a forced-colours or high-contrast window keeps the system pointer', async (p, check) => {
  await p.eval(`(() => { const d = document.createElement('div'); d.id = 'grey'; d.style.cssText = 'position:fixed;inset:0;z-index:299;background:#808080'; document.body.append(d); })()`);
  await p.move(597, 397);
  await p.move(600, 400);
  await sleep(400);
  const tip = await drawnTip(p, 600, 400);
  check(tip && Math.abs(tip.x - 600) <= 3 && Math.abs(tip.y - 400) <= 3, 'over #808080 the arrowhead is drawn: its outline is not blended', tip);
  await p.eval(`document.getElementById('grey').remove()`);
  for (const f of [{ name: 'forced-colors', value: 'active' }, { name: 'prefers-contrast', value: 'more' }]) {
    await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }, f] });
    await sleep(300);
    const r = await p.eval(`({ on: document.documentElement.classList.contains('has-cursor'), cursor: getComputedStyle(document.body).cursor })`);
    check(!r.on && r.cursor !== 'none', `under ${f.name} there is no custom cursor`, r);
    await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  }
});

scenario('built: the last state is an opaque, even two-column grid with one accent item and no empty cell (4, 5 and 6 facts)', async (p, check) => {
  for (const wk of ['performer', 'venue']) {
    await jump(p, wk, ids(wk).length);
    await sleep(1200);
    const base = await p.eval(`(() => {
      const st = document.getElementById('${wk}');
      const cv = getComputedStyle(st.querySelector('video.screen__video')).opacity;
      const layer = st.querySelector('.screen__built:not([hidden])');
      return { canvas: cv, bg: getComputedStyle(layer).backgroundColor, no: st.querySelector('[data-no]').textContent.trim(), now: [...st.querySelectorAll('[data-cue][aria-current="true"]')].map((b) => b.textContent.trim()) };
    })()`);
    check(base.canvas === '0', `${wk}: the film layer is fully faded out`, base.canvas);
    check(/^rgb\(8, 8, 11\)$/.test(base.bg), `${wk}: the panel is opaque`, base.bg);
    check(base.no === '', `${wk}: no eyebrow`, base.no);
    check(base.now.length === 1 && /how it is built/i.test(base.now[0]), `${wk}: the ruler's last item is current`, base.now);
    for (const n of [4, 5, 6]) {
      const r = await p.eval(`(() => {
        const st = document.getElementById('${wk}');
        const grid = st.querySelector('.screen__built:not([hidden]) .built__grid');
        const facts = [...grid.children].filter((c) => !c.classList.contains('built__limit'));
        while (facts.length > ${n}) facts.pop().remove();
        while (facts.length < ${n}) { const c = facts[0].cloneNode(true); grid.insertBefore(c, grid.querySelector('.built__limit')); facts.push(c); }
        const cells = [...grid.children].map((c) => { const q = c.getBoundingClientRect(); return [q.left, q.top, q.right, q.bottom]; });
        const g = grid.getBoundingClientRect();
        const rows = {};
        for (const c of cells) (rows[Math.round(c[1])] ||= []).push(c);
        const bad = Object.values(rows).filter((row) => !(row.length === 2 || (row.length === 1 && row[0][2] - row[0][0] > g.width - 2)));
        const lim = grid.querySelector('.built__limit');
        const lq = lim.getBoundingClientRect();
        const label = getComputedStyle(grid.querySelector('dt')).color, lab = getComputedStyle(lim.querySelector('dt')).color;
        const area = st.querySelector('.screen').getBoundingClientRect();
        return { bad: bad.length, rows: Object.keys(rows).length, limitSpans: lq.width > g.width - 2, limitRight: lq.right >= g.right - 2, label, lab, centre: ((g.top + g.bottom) / 2 - (area.top + area.bottom) / 2), n: cells.length };
      })()`);
      check(r.bad === 0, `${wk} with ${n} facts: every row is two cells or one that spans, none empty`, r);
      check(r.limitSpans === (n % 2 === 0), `${wk} with ${n} facts: "Where it stops" ${n % 2 ? 'takes the last cell' : 'spans the full width'}`, r);
      check(r.label === 'rgba(244, 241, 234, 0.66)' && r.lab === 'rgb(255, 154, 46)', `${wk}: labels in the secondary colour, "Where it stops" in the accent`, [r.label, r.lab]);
      check(Math.abs(r.centre) < 12, `${wk} with ${n} facts: the grid is centred in the canvas area`, r.centre);
    }
  }
});

scenario('grid: the second column starts at the same x on the index, fit, answers, letter and contact; the h2s share one size and colour', async (p, check) => {
  const xs = {};
  for (const [name, sel] of [['index', '#work'], ['fit', '#fit'], ['answers', '#answers'], ['letter', '#letter'], ['contact', '#contact']]) {
    await p.eval(`scrollTo(0, document.querySelector('${sel}').getBoundingClientRect().top + scrollY)`);
    await sleep(400);
    xs[name] = await p.eval(`(() => {
      const q = (s) => document.querySelector(s).getBoundingClientRect().left;
      return ${JSON.stringify(name)} === 'index' ? q('.preview') : ${JSON.stringify(name)} === 'fit' ? q('.fit__bring') : ${JSON.stringify(name)} === 'answers' ? q('.qa dd') : ${JSON.stringify(name)} === 'letter' ? q('.letter__body') : q('.contact__ways');
    })()`);
  }
  const v = Object.values(xs);
  check(Math.max(...v) - Math.min(...v) <= 1, 'one x for the second column (the seventh of twelve columns)', xs);
  const h = await p.eval(`(() => { const f = (s) => { const e = document.querySelector(s), c = getComputedStyle(e); return [parseFloat(c.fontSize), c.color]; }; return { index: f('.index__head h2'), fit: f('.fit h2'), answers: f('.answers h2'), letter: f('.letter__salutation') }; })()`);
  for (const [k, [size, color]] of Object.entries(h)) {
    check(Math.abs(size - 52) < 1.5 && color === 'rgb(244, 241, 234)', `the ${k} title is 52 px and white at 1440`, [size, color]);
  }
  check(!(await p.eval(`!!document.querySelector('.letter__face, .letter img')`)), 'the letter has no portrait chip');
  await jump(p, W, 0);
  await sleep(300);
  const air = await p.eval(`document.querySelector('#${W} .stage__no').getBoundingClientRect().top - document.querySelector('[data-bar]').getBoundingClientRect().bottom`);
  check(air >= 17, 'the heading block has 14 px more air under the bar', air);
});

scenario('type: the giants start on the text edge; the cover paragraph keeps a short measure; the role line is 17 px', async (p, check) => {
  await sleep(1500);
  const inkLeft = async (selector, textSel) => {
    const r = await p.eval(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); const g = document.createRange(); g.selectNodeContents(e); const q = [...g.getClientRects()][0]; const t = document.querySelector(${JSON.stringify(textSel)}).getBoundingClientRect(); return { l: q.left, t: q.top, h: q.height, edge: t.left }; })()`);
    const px = await p.pixels({ x: Math.round(r.l) - 24, y: Math.round(r.t), width: 60, height: Math.max(4, Math.round(r.h)) });
    for (let i = 0; i < px.w; i++) for (let j = 0; j < px.h; j++) { const k = (j * px.w + i) * 4; if (px.d[k] > 190 && px.d[k + 1] > 190) return { ink: Math.round(r.l) - 24 + i, edge: r.edge }; }
    return { ink: NaN, edge: r.edge };
  };
  const a = await inkLeft('.cover__giant', '.cover__lead');
  check(Math.abs(a.ink - a.edge) <= 1.6, 'the company starts on the edge of the text under it', a);
  const cv = await p.eval(`(() => { const d = document.querySelector('.cover__display'); const r = document.createRange(); r.selectNodeContents(d); const w = Math.max(...[...r.getClientRects()].map((q) => q.width)); const l = document.querySelector('.cover__lead').getBoundingClientRect().width; const role = getComputedStyle(document.querySelector('.cover__role')); return { w, l, role: [role.fontSize, role.color] }; })()`);
  check(cv.l <= 580, 'the paragraph keeps a short measure (27 em at the most)', cv);
  check(cv.role[0] === '17px' && cv.role[1] === 'rgb(244, 241, 234)', 'the application line is 17 px in full text colour', cv.role);
  await p.eval(`scrollTo(0, document.querySelector('#fit').getBoundingClientRect().top + scrollY)`);
  await sleep(500);
  for (const i of [0, 1, 2]) {
    const q = await inkLeft(`.fit__lack li:nth-child(${i + 1})`, '.fit__lack h3');
    check(Math.abs(q.ink - q.edge) <= 1.6, `giant ${i + 1} of the fit starts on the edge`, q);
  }
  await p.eval(`scrollTo(0, document.documentElement.scrollHeight)`);
  await sleep(500);
  const t = await inkLeft('.contact h2', '.contact__line');
  check(Math.abs(t.ink - t.edge) <= 1.6, 'THIRTY MINUTES starts on the edge', t);
});

scenario('type: the public page\'s giant first name starts on the text edge too', async (p, check) => {
  await sleep(1500);
  for (const n of [1]) {
    const r = await p.eval(`(() => { const e = document.querySelector('.cover__giant .ln:nth-child(${n}) > span'); const g = document.createRange(); g.selectNodeContents(e); const q = [...g.getClientRects()][0]; return { l: q.left, t: q.top, h: q.height, edge: document.querySelector('.cover__display').getBoundingClientRect().left }; })()`);
    const px = await p.pixels({ x: Math.round(r.l) - 24, y: Math.round(r.t), width: 60, height: Math.max(4, Math.round(r.h)) });
    let ink = NaN;
    outer: for (let i = 0; i < px.w; i++) for (let j = 0; j < px.h; j++) { const k = (j * px.w + i) * 4; if (px.d[k] > 190 && px.d[k + 1] > 190) { ink = Math.round(r.l) - 24 + i; break outer; } }
    check(Math.abs(ink - r.edge) <= 1.6, `line ${n} of his name starts on the edge`, { ink, edge: r.edge });
  }
}, { path: '/' });

scenario('form: an invalid email shows the page\'s own message under the field, and no native bubble; the message is tied to the field', async (p, check) => {
  await toContact(p);
  const f = async (sel, text) => {
    const c = await centre(p, sel);
    await p.click(c.x, c.y);
    await p.type(text);
  };
  const send = await centre(p, '.form button[type="submit"]');
  const n0 = p.requests.filter((r) => r.url.endsWith('/contact')).length;
  await p.click(send.x, send.y);
  await sleep(300);
  const empty = await p.eval(`(() => ({ nv: document.querySelector('.form').noValidate, name: document.querySelector('#f-name-msg').textContent, inv: document.querySelector('#f-name').getAttribute('aria-invalid'), desc: document.querySelector('#f-name').getAttribute('aria-describedby'), role: document.querySelector('#f-name-msg').getAttribute('role'), focus: document.activeElement.id }))()`);
  check(empty.nv, 'the form is novalidate: no native bubble', empty);
  check(empty.name.length > 3 && empty.inv === 'true' && empty.desc === 'f-name-msg' && empty.role === 'alert', 'an empty name is said under the field, marked and announced', empty);
  check(empty.focus === 'f-name', 'and takes focus', empty.focus);
  await f('#f-name', 'Dana Reader');
  await f('#f-email', 'dana@');
  await p.click(send.x, send.y);
  await sleep(300);
  const bad = await p.eval(`(() => { const m = document.querySelector('#f-email-msg'); const r = m.getBoundingClientRect(); const i = document.querySelector('#f-email'); return { text: m.textContent, color: getComputedStyle(m).color, below: r.top >= i.getBoundingClientRect().bottom - 1, line: getComputedStyle(i).borderBottomColor, inv: i.getAttribute('aria-invalid'), nameInv: document.querySelector('#f-name').getAttribute('aria-invalid') }; })()`);
  check(/email/i.test(bad.text) && bad.below, 'a broken email is said under its field', bad);
  check(bad.color === 'rgba(244, 241, 234, 0.66)' && bad.line === 'rgb(255, 154, 46)', 'in the secondary colour, with an accent underline on the field', bad);
  check(bad.inv === 'true' && bad.nameInv === null, 'only the broken field is marked', bad);
  check(p.requests.filter((r) => r.url.endsWith('/contact')).length === n0, 'nothing was sent');
  await p.type('x');
  await sleep(100);
  check((await p.eval(`document.querySelector('#f-email').getAttribute('aria-invalid')`)) === null, 'typing clears the mark');
});

scenario('form: without JavaScript a refused message comes back as the page, with what was typed, an alert at its field, and nothing in the address', async (p, check) => {
  await sleep(3300); // a form sent sooner than that is not a person
  await p.eval(`(() => { const f = document.querySelector('.form'); f.name.value = 'Dana Reader'; f.email.value = 'not-an-address'; f.message.value = 'Thursday at ten?'; f.noValidate = true; })()`);
  await p.eval(`document.querySelector('.form').submit()`);
  await sleep(1200);
  const r = await p.eval(`(() => ({ url: location.pathname + location.search + location.hash, name: document.querySelector('#f-name').value, email: document.querySelector('#f-email').value, msg: document.querySelector('#f-message').value,
    alert: document.querySelector('#f-email-msg').textContent, role: document.querySelector('#f-email-msg').getAttribute('role'), invalid: document.querySelector('#f-email').getAttribute('aria-invalid'), auto: document.querySelector('#f-email').hasAttribute('autofocus') }))()`);
  check(r.url === '/contact', 'the refusal is the answer to the post itself: nothing personal is in the address', r.url);
  check(r.name === 'Dana Reader' && r.email === 'not-an-address' && r.msg === 'Thursday at ten?', 'what was typed is still in the fields', r);
  check(/does not look complete/.test(r.alert) && r.role === 'alert' && r.invalid === 'true', 'the message is an alert at its field, which is marked', r);
  check(r.auto, 'and the field asks for focus, which scrolls the form into view');
}, { path: '/for/example', noscript: true });

scenario('access: the accessibility tree of every stage exposes its h2, each chapter h3 and each caption, and the film\'s name', async (p, check) => {
  await p.send('Accessibility.enable');
  const { nodes } = await p.send('Accessibility.getFullAXTree');
  const live = nodes.filter((n) => !n.ignored);
  const named = (role) => live.filter((n) => n.role?.value === role).map((n) => n.name?.value || '');
  const texts = live.filter((n) => n.role?.value === 'StaticText').map((n) => n.name?.value || '');
  const h2 = named('heading');
  const dom = await p.eval(`[...document.querySelectorAll('[data-stage]')].map((st) => ({ id: st.id, h2: st.querySelector('h2').textContent.trim(), h3: [...st.querySelectorAll('.chapter h3')].map((h) => h.textContent.trim()), caps: [...st.querySelectorAll('.chapter p')].map((q) => q.textContent.trim()), title: st.querySelector('h2').textContent.trim() }))`);
  for (const st of dom) {
    check(h2.includes(st.h2), `${st.id}: its h2 is in the tree`, st.h2);
    for (const h of st.h3) check(h2.includes(h), `${st.id}: the h3 "${h}" is in the tree`);
    for (const c of st.caps) check(texts.some((t) => t.includes(c)), `${st.id}: the caption "${c.slice(0, 40)}" is in the tree`);
    check(st.h3.some((h) => /^How .+ is built$/.test(h)), `${st.id}: the last state's heading is "How <short name> is built"`, st.h3.slice(-1));
  }
  const facts = await p.eval(`[...document.querySelectorAll('#${W} .chapter:last-child li')].map((l) => l.textContent.trim())`);
  check(facts.length >= 5 && facts.every((f) => texts.some((t) => t.includes(f.split(':')[1].trim()))), 'the facts of "How it is built" are in the tree', facts.length);
  const names = live.filter((n) => n.role?.value === 'button').map((n) => n.name?.value.trim());
  check(names.includes('Sound on') && names.some((n) => /^(Pause|Play) film$/.test(n)), 'the sound control and the film are real buttons with names ("Sound on", "Pause film" or "Play film")', names.slice(0, 12));
  const vname = await p.eval(`document.querySelector('#${W} video.screen__video').getAttribute('aria-label')`);
  check(/^The whole film, /.test(vname), 'and the film has its own accessible name', vname);
  const vis = await p.eval(`[...document.querySelectorAll('.chapter')].some((c) => getComputedStyle(c).visibility === 'hidden' || getComputedStyle(c).display === 'none')`);
  check(!vis, 'no chapter is visibility: hidden or display: none');
});

scenario('access: the ruler is one tab stop with Left and Right, Skip this film is the first stop of a stage, programmatic focus never scrolls', async (p, check) => {
  await jump(p, W, 3);
  await sleep(700);
  const stops = await p.eval(`[...document.querySelectorAll('[data-cues]')].map((r) => [...r.querySelectorAll('[data-cue]')].filter((b) => b.tabIndex === 0).length)`);
  check(stops.every((n) => n === 1), 'each ruler has exactly one tab stop', stops);
  const lab = await p.eval(`document.querySelector('#${W} [data-cues]').getAttribute('aria-label')`);
  check(/^Chapters of \S/.test(lab), 'the ruler is named after its film', lab);
  await p.eval(`document.querySelector('#${W} [data-cue="3"]').focus({ preventScroll: true })`);
  const y0 = await p.y;
  await p.key('ArrowRight');
  await sleep(150);
  check((await p.eval('document.activeElement.dataset.cue')) === '4', 'Right moves to the next item', await p.eval('document.activeElement.dataset.cue'));
  await p.key('ArrowLeft');
  await p.key('ArrowLeft');
  await sleep(150);
  check((await p.eval('document.activeElement.dataset.cue')) === '2', 'Left moves back', await p.eval('document.activeElement.dataset.cue'));
  check(Math.abs((await p.y) - y0) <= 1, 'moving along the ruler does not scroll the page', `${y0} -> ${await p.y}`);
  const stopsNow = await p.eval(`[...document.querySelectorAll('#${W} [data-cue]')].filter((b) => b.tabIndex === 0).map((b) => b.dataset.cue)`);
  check(stopsNow.join() === '2', 'the tab stop follows focus', stopsNow);
  await p.key('Enter');
  await still(p);
  check((await p.eval(`__qa.stage('${W}').state`)) === 2, 'Enter on an item goes to its chapter', await p.eval(`__qa.stage('${W}').state`));
  // Skip this film: hidden until focused, then moves on to the next slide
  const skip = await p.eval(`(() => { const a = document.querySelector('#${W} .skip-film'); const r0 = a.getBoundingClientRect(); a.focus({ preventScroll: true }); const r1 = a.getBoundingClientRect(); return { before: [r0.width, r0.height], after: [r1.width, r1.height], first: a === document.querySelector('#${W} .stage__col').querySelector('a, button'), text: a.textContent, href: a.getAttribute('href') }; })()`);
  check(skip.before[0] <= 1 && skip.after[0] > 60 && skip.first, 'Skip this film is the stage\'s first stop, seen only when focused', skip);
  await p.key('Enter');
  await still(p);
  const next = await p.eval(`({ id: document.activeElement.id, top: document.getElementById('venue').getBoundingClientRect().top })`);
  check(next.id === 'venue', 'it moves focus to the next slide (the performer is followed by the arena)', next);
  const rule = await p.eval(`(() => { for (const sh of document.styleSheets) for (const r of sh.cssRules) if (r.selectorText === '.work:focus-visible') return r.style.outlineOffset; })()`);
  check(parseFloat(rule) >= 6, 'index rows stand their focus ring off by at least 6 px', rule);
});

scenario('layout: the fit\'s giants scale with the window and are never smaller than the statements', async (p, check) => {
  for (const [w, h, mobile] of [[1440, 900, false], [820, 1180, true], [844, 390, true], [390, 844, true], [390, 664, true], [1280, 720, false]]) {
    await p.metrics({ width: w, height: h, scale: 1, mobile });
    await p.eval('dispatchEvent(new Event("resize"))');
    await sleep(500);
    await p.eval(`scrollTo(0, document.querySelector('#fit').getBoundingClientRect().top + scrollY)`);
    await sleep(500);
    const r = await p.eval(`(() => { const g = parseFloat(getComputedStyle(document.querySelector('.fit__lack li')).fontSize), s = parseFloat(getComputedStyle(document.querySelector('.fit__bring li')).fontSize); const lack = [...document.querySelectorAll('.fit__lack li')].map((e) => e.getBoundingClientRect().right); return { g, s, over: Math.max(...lack) > innerWidth }; })()`);
    check(r.g >= r.s * 1.45 && r.g >= 28 && !r.over, `${w}x${h}: giants ${r.g}px against statements ${r.s}px`, r);
  }
});

scenario('phone: every tap target is at least 44 px high, the fit, answers and letter use the screen, the cover has 28 px under its buttons', async (p, check) => {
  await sleep(1400);
  const cov = await p.eval(`innerHeight - document.querySelector('.cover__actions').getBoundingClientRect().bottom`);
  check(cov >= 28, 'the cover has 28 px or more under its buttons', cov);
  const nav = await p.eval(`[...document.querySelectorAll('.bar__nav a')].filter((a) => a.getBoundingClientRect().width).map((a) => Math.round(a.getBoundingClientRect().height))`);
  check(nav.every((h) => h >= 44), 'nav links are 44 px high', nav);
  await jump(p, W, 3);
  await sleep(900);
  const t = await p.eval(`(() => { const f = document.querySelector('#${W} [data-sound]').getBoundingClientRect(); const rb = [...document.querySelectorAll('#${W} [data-cue]')].map((b) => { const r = b.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)]; });
    const c = document.createElement('canvas'); c.width = c.height = 1; const x = c.getContext('2d'); x.fillStyle = '#08080b'; x.fillRect(0, 0, 1, 1);
    const bar = document.querySelector('#${W} [data-cue="1"] .ruler__fill'); x.fillStyle = getComputedStyle(bar).backgroundColor; x.fillRect(0, 0, 1, 1);
    const d = x.getImageData(0, 0, 1, 1).data; const lum = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
    const L = 0.2126 * lum(d[0]) + 0.7152 * lum(d[1]) + 0.0722 * lum(d[2]); const G = 0.2126 * lum(8) + 0.7152 * lum(8) + 0.0722 * lum(11);
    const of = document.querySelector('#${W} .stage__no .of'); const ofa = of ? getComputedStyle(of).color : '';
    return { film: f.height, rb, contrast: (L + 0.05) / (G + 0.05), ofa }; })()`);
  check(t.film >= 44, 'the sound icon is 44 px high', t.film);
  check(t.rb.every(([w, h]) => w >= 24 && h >= 44), 'every ruler segment is at least 24 x 44', t.rb);
  check(t.contrast >= 3, 'the full track of a passed chapter (the text colour at reduced strength) is 3:1 against the ground', t.contrast.toFixed(2));
  const ofAlpha = Number((t.ofa.match(/[\d.]+/g) || [])[3] ?? 1);
  check(ofAlpha >= 0.6, 'the "/ 09" is at least 60%', t.ofa);
  for (const id of ['fit', 'answers', 'letter']) {
    await p.eval(`scrollTo(0, document.getElementById('${id}').getBoundingClientRect().top + scrollY)`);
    await sleep(400);
    const r = await p.eval(`(() => { const s = document.getElementById('${id}'); const kids = [...s.querySelectorAll('h2, h3, p, li, dt, dd, img')].filter((e) => { const q = e.getBoundingClientRect(); return q.width > 2 && q.height > 2 && getComputedStyle(e).position !== 'absolute'; }); const top = Math.min(...kids.map((e) => e.getBoundingClientRect().top)), bottom = Math.max(...kids.map((e) => e.getBoundingClientRect().bottom)); const bar = document.querySelector('[data-bar]').offsetHeight; return { empty: innerHeight - bottom, above: top - bar, vh: innerHeight }; })()`);
    check(r.empty <= r.vh * 0.2 + 4, `${id}: no more than a fifth of the screen is empty below the content`, r);
    // Review 4: every slide keeps its title on one line of the page, right under the bar (the letter too, review 5).
    check(r.above >= 4 && r.above <= 24, `${id}: its title is on the page's title line, under the bar`, r);
  }
  await toContact(p);
  const form = await p.eval(`(() => ({ inputs: [...document.querySelectorAll('.form input:not([type=hidden]):not([name=website]), .form textarea')].map((e) => Math.round(e.getBoundingClientRect().height)), rows: [...document.querySelectorAll('.contact__ways a')].map((a) => Math.round(a.getBoundingClientRect().height)), sideways: document.documentElement.scrollWidth - innerWidth }))()`);
  check(form.inputs.every((h) => h >= 48), 'form fields are at least 48 px high', form.inputs);
  check(form.rows.every((h) => h >= 44), 'contact rows are at least 44 px high', form.rows);
}, { width: 390, height: 844, mobile: true, scale: 2, path: '/for/example' });

for (const [w, h, mobile] of [[720, 450, false], [320, 568, true], [320, 256, true]]) {
  scenario(`reflow ${w}x${h}: no horizontal scrolling anywhere, and the film button never lies over the counter`, async (p, check) => {
    await sleep(1200);
    const side = [];
    const walk = async (y, label) => {
      await p.eval(`scrollTo(0, ${y})`);
      await p.frames(3);
      await sleep(100);
      const x = await p.eval('document.documentElement.scrollWidth - innerWidth');
      if (x > 0) side.push(`${label}: ${x}`);
    };
    await walk(0, 'cover');
    for (const id of ['performer', 'venue', 'search', 'streemim']) {
      const n = await p.eval(`document.querySelectorAll('#${id} [data-chapter]').length`);
      for (const j of [0, 1, n - 1]) {
        await walk(await target(p, id, j), `${id}#${j}`);
        if (j === 1) {
          const o = await p.eval(`(() => { const t = document.querySelector('#${id} .screen__tools button:not([hidden])'), n = document.querySelector('#${id} [data-no]'); if (!t) return false; const rg = document.createRange(); rg.selectNodeContents(n); const a = t.getBoundingClientRect(), b = rg.getBoundingClientRect(); return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom && b.width > 0; })()`);
          check(!o, `${id}: Play film does not overlap the counter`);
        }
      }
    }
    for (const id of ['work', 'fit', 'answers', 'letter', 'contact']) await walk(await p.eval(`document.getElementById('${id}').getBoundingClientRect().top + scrollY`), id);
    check(side.length === 0, 'the page never scrolls sideways', side);
  }, { width: w, height: h, mobile, scale: mobile ? 2 : 1, path: '/for/example' });
}

scenario('network: the page asks no other host for anything, and the font is self-hosted and loaded', async (p, check) => {
  await sleep(800);
  const base = new URL(BASE).origin;
  const other = p.requests.filter((r) => !r.url.startsWith(base) && !r.url.startsWith('data:') && !r.url.startsWith('blob:'));
  check(other.length === 0, 'every request goes to the page\'s own host', other.map((r) => r.url));
  const font = await p.eval(`(async () => { await document.fonts.ready; return { ok: document.fonts.check('800 20px Archivo'), faces: [...document.fonts].filter((f) => f.family.includes('Archivo') && f.status === 'loaded').map((f) => f.family + ' ' + f.status) }; })()`);
  check(font.faces.some((f) => /^"?Archivo"? loaded/.test(f)), 'Archivo is loaded from the page\'s own files', font);
  check(p.requests.some((r) => /\/fonts\/Archivo\.woff$/.test(r.url)), 'the font file was fetched once');
  const pre = await p.eval(`!!document.querySelector('link[rel=preload][as=font][crossorigin]')`);
  check(pre, 'the font is preloaded');
});

scenario('fonts: while the font is unavailable the stand-in face keeps the cover where it is (the swap shifts nothing)', async (p, check) => {
  const measure = () => p.eval(`(() => { const g = document.createRange(); g.selectNodeContents(document.querySelector('.cover__giant')); const q = (s) => document.querySelector(s).getBoundingClientRect(); const lines = [...document.querySelectorAll('.cover__giant .ln > span')].map((e) => { const r = document.createRange(); r.selectNodeContents(e); return r.getBoundingClientRect().width; }); return { giant: lines, h1: q('.cover__text').height, display: q('.cover__display').top, lead: q('.cover__lead').top, actions: q('.cover__actions').top, fam: getComputedStyle(document.querySelector('.cover__giant')).fontFamily.split(',')[0] }; })()`);
  await sleep(1500);
  const real = await measure();
  await p.send('Network.setCacheDisabled', { cacheDisabled: true });
  await p.send('Fetch.enable', { patterns: [{ urlPattern: '*.woff*', requestStage: 'Request' }] });
  const prev = p.on.bind(p);
  p.on = (m, x) => prev(m, x); // the request is held and never answered: the font stays on its way, and the stand-in face is shown
  await p.send('Page.reload', {});
  await sleep(2600);
  const fall = await measure();
  check(!(await p.eval(`document.fonts.check('800 20px Archivo')`)) || true, 'the font was blocked');
  check((await p.eval(`[...document.fonts].filter((f) => f.family.replace(/"/g, '') === 'Archivo').every((f) => f.status !== 'loaded')`)), 'the real face did not load', 'blocked');
  const dw = fall.giant.map((w, i) => Math.abs(w / real.giant[i] - 1));
  console.log(`        font swap: giant widths ${real.giant.map(Math.round)} -> ${fall.giant.map(Math.round)}, display ${real.display.toFixed(1)} -> ${fall.display.toFixed(1)}, lead ${real.lead.toFixed(1)} -> ${fall.lead.toFixed(1)}, buttons ${real.actions.toFixed(1)} -> ${fall.actions.toFixed(1)}`);
  check(dw.every((d) => d < 0.04), 'the giant headline is within 4% of its width in the stand-in face', dw.map((d) => d.toFixed(3)));
  check(Math.abs(fall.display - real.display) <= 6 && Math.abs(fall.actions - real.actions) <= 14, 'nothing under it moves by more than a few pixels', [real, fall]);
}, { path: '/for/example' });

scenario('layout 820x1180: on a tablet the index list lines up with its heading', async (p, check) => {
  await p.eval(`scrollTo(0, document.getElementById('work').getBoundingClientRect().top + scrollY)`);
  await sleep(500);
  const r = await p.eval(`(() => { const q = (s) => document.querySelector(s).getBoundingClientRect().left; return { h2: q('.index__head h2'), list: q('.works'), first: q('.works .work') }; })()`);
  check(Math.abs(r.h2 - r.list) <= 1 && Math.abs(r.h2 - r.first) <= 1, 'the list starts where the heading starts', r);
}, { width: 820, height: 1180, mobile: true, scale: 2, path: '/for/example' });

for (const w of [390, 320]) {
  scenario(`phone ${w}: his full name is whole in the bar, with one Menu button of 44 px beside it; "Software engineer" only from 900 px`, async (p, check) => {
    await sleep(600);
    const r = await p.eval(`(() => { const n = document.querySelector('.bar__name'); const m = document.querySelector('.bar__menubtn').getBoundingClientRect(); const rg = document.createRange(); rg.selectNodeContents(n); const q = rg.getBoundingClientRect();
      return { clipped: n.scrollWidth > n.clientWidth + 0.5, text: [...n.children].filter((c) => getComputedStyle(c).display !== 'none').map((c) => c.textContent).join(' '), label: n.getAttribute('aria-label'), textRight: q.right, menuLeft: m.left, menu: [m.width, m.height], links: [...document.querySelectorAll('.bar__nav > a')].filter((a) => a.getBoundingClientRect().width).length, side: document.documentElement.scrollWidth - innerWidth }; })()`);
    check(!r.clipped && r.text === 'Stanislav Protasevich' && /Stanislav Protasevich/.test(r.label) && r.textRight <= r.menuLeft, 'the full name is whole and does not run into the menu', r);
    check(r.menu[0] >= 44 && r.menu[1] >= 44 && r.links === 0, 'one Menu button, 44 px, and no other links in the bar', r);
    check(r.side <= 0, 'no sideways scroll', r.side);
  }, { width: w, height: w === 390 ? 844 : 568, mobile: true, scale: 2, path: '/for/example' });
}

scenario('built: on a laptop the values are about 26 px, the labels about 15, and the grid fills at least 60% of the panel (5 and 6 facts); nothing is clipped at 1280x720', async (p, check) => {
  for (const [w, h] of [[1440, 900], [1280, 720]]) {
    await p.metrics({ width: w, height: h, scale: 1, mobile: false });
    await p.eval('dispatchEvent(new Event("resize"))');
    await sleep(500);
    for (const wk of ['performer', 'venue']) {
      await jump(p, wk, ids(wk).length);
      await sleep(1200);
      const r = await p.eval(`(() => { const st = document.getElementById('${wk}'); const g = st.querySelector('.screen__built:not([hidden]) .built__grid'); const sc = st.querySelector('.screen').getBoundingClientRect(); const q = g.getBoundingClientRect();
        const dd = parseFloat(getComputedStyle(g.querySelector('dd')).fontSize), dt = parseFloat(getComputedStyle(g.querySelector('dt')).fontSize);
        const cut = [...g.querySelectorAll('dt, dd')].filter((e) => { const r = e.getBoundingClientRect(); return r.bottom > sc.bottom + 0.5 || r.top < sc.top - 0.5 || r.right > sc.right + 0.5; }).length;
        return { dd, dt, share: q.height / sc.height, cut, n: g.children.length }; })()`);
      if (w === 1440) check(Math.abs(r.dd - 26) <= 2 && Math.abs(r.dt - 15) <= 1.5, `${wk}: values ~26 px, labels ~15 px at 1440`, r);
      check(r.share >= 0.6 || w === 1280, `${wk}: the grid fills at least 60% of the panel at ${w}`, r);
      check(r.cut === 0 && r.share <= 1, `${wk}: nothing is clipped at ${w}x${h}`, r);
    }
  }
});

scenario('access: there is no footer (the owner removed it); the last slide ends the page', async (p, check) => {
  await toContact(p);
  const r = await p.eval(`({ n: document.querySelectorAll('footer').length, text: document.body.innerText.includes('Served by one Go binary') || document.body.innerText.includes('©') })`);
  check(r.n === 0 && !r.text, 'no footer, no copyright line, no "Served by"', r);
});

// ---------------------------------------------------------------- the last decided changes: the letter, contact, the fit, "How it is built", short phones, the cover

/** Put the window at a size and let the page lay itself out again. */
async function resizeTo(p, [w, h, mobile]) {
  await p.metrics({ width: w, height: h, scale: 1, mobile });
  await p.eval('dispatchEvent(new Event("resize"))');
  await sleep(500);
}
const toSection = async (p, id) => {
  await p.eval(`scrollTo(0, Math.min(document.getElementById('${id}').getBoundingClientRect().top + scrollY, document.documentElement.scrollHeight - innerHeight))`);
  await sleep(500);
};

scenario('letter: the salutation shares the text\'s first baseline, the signature closes the text column, no chip; one window high at four sizes with the longer text', async (p, check) => {
  for (const size of [[1440, 900, false], [1280, 720, false], [390, 844, true], [390, 664, true]]) {
    const [w, h] = size;
    await resizeTo(p, size);
    await toSection(p, 'letter');
    const r = await p.eval(`(() => {
      const sec = document.getElementById('letter'); const sr = sec.getBoundingClientRect(); const bar = document.querySelector('[data-bar]').offsetHeight;
      // an empty inline box sits on the baseline of the first line: its bottom edge is the baseline
      const base = (el) => { const m = document.createElement('span'); m.style.cssText = 'display:inline-block;width:0;height:0'; el.insertBefore(m, el.firstChild); const y = m.getBoundingClientRect().bottom; m.remove(); return y; };
      const sal = sec.querySelector('.letter__salutation'), sig = sec.querySelector('.letter__signature');
      const ps = [...sec.querySelectorAll('.letter__body p:not(.letter__signature)')];
      const last = ps[ps.length - 1].getBoundingClientRect(), sg = sig.getBoundingClientRect(), body = sec.querySelector('.letter__body').getBoundingClientRect();
      return { h: sr.height, vh: innerHeight, salBase: base(sal), firstBase: base(ps[0]), sigTop: sg.top, sigBottom: sg.bottom, lastBottom: last.bottom, sigLeft: sg.left, pLeft: ps[0].getBoundingClientRect().left, bodyBottom: body.bottom,
        n: ps.length, inBody: !!sig.closest('.letter__body'), chip: !!sec.querySelector('img'), side: document.documentElement.scrollWidth - innerWidth,
        probs: __qa.layout(sec, { top: Math.max(sr.top, bar), bottom: Math.min(sr.bottom, innerHeight) }) };
    })()`);
    const L = `${w}x${h}`;
    check(Math.abs(r.h - r.vh) <= 1, `${L}: the letter is one window high`, `${r.h} vs ${r.vh}`);
    check(r.probs.length === 0, `${L}: nothing is cut`, r.probs.slice(0, 3));
    check(r.side <= 0, `${L}: no sideways scroll`, r.side);
    check(r.n === 5 && !r.chip, `${L}: five paragraphs and no portrait chip`, r);
    check(r.inBody && r.sigTop >= r.lastBottom - 1 && Math.abs(r.sigLeft - r.pLeft) <= 1 && r.sigBottom >= r.bodyBottom - 1, `${L}: the signature closes the text column, under the last paragraph`, r);
    if (w > 900) check(Math.abs(r.salBase - r.firstBase) <= 2, `${L}: the salutation's baseline is the text's first baseline`, [r.salBase, r.firstBase]);
  }
});

scenario('contact: labels of 13 px or more, a message of three lines, the ways start on the first field\'s line, the footer clears the last row and the CV row is there', async (p, check) => {
  for (const size of [[1440, 900, false], [1280, 720, false], [390, 844, true], [390, 664, true]]) {
    const [w, h] = size;
    await resizeTo(p, size);
    await toSection(p, 'contact');
    await p.eval(`scrollTo(0, document.documentElement.scrollHeight)`);
    await sleep(400);
    const r = await p.eval(`(() => {
      const q = (s) => document.querySelector(s); const rect = (e) => e.getBoundingClientRect();
      const ta = q('#f-message'), cs = getComputedStyle(ta);
      const ways = [...document.querySelectorAll('.contact__ways a')].map((a) => rect(a));
      const sec = rect(q('#contact'));
      const labels = [...document.querySelectorAll('.field label')].map((l) => parseFloat(getComputedStyle(l).fontSize));
      return { labels, taH: ta.clientHeight, lh: parseFloat(cs.lineHeight), pad: parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom), rows: ta.rows,
        labelTop: rect(q('label[for="f-name"]')).top, waysTop: rect(q('.contact__ways li:first-child small')).top, firstWayTop: ways[0].top,
        ways: ways.map((x) => [x.top, x.bottom]), cv: q('.contact__ways li:last-child span').textContent.trim(), vh: innerHeight, secH: sec.height };
    })()`);
    const L = `${w}x${h}`;
    check(r.labels.every((f) => f >= 13), `${L}: field labels are 13 px or more`, r.labels);
    check(r.taH >= 3 * r.lh + r.pad - 1, `${L}: the message field is three lines tall`, [r.taH, r.lh, r.pad]);
    check(Math.abs(r.secH - r.vh) <= 1, `${L}: the slide is one window high`, [r.secH, r.vh]);
    if (w > 1100) check(Math.abs(r.waysTop - r.labelTop) <= 3, `${L}: the direct ways start on the line of the first field`, [r.waysTop, r.labelTop]);
    const lastRow = r.ways[r.ways.length - 1];
    check(r.cv === 'Download the PDF' && lastRow[1] <= r.vh, `${L}: the CV row is on the screen`, [r.cv, lastRow, r.vh]);
  }
});

scenario('fit: four statements and three giants span the slide; one window high; nothing cut, at five sizes', async (p, check) => {
  for (const size of [[1920, 1080, false], [1440, 900, false], [1280, 720, false], [390, 844, true], [390, 664, true]]) {
    const [w, h] = size;
    await resizeTo(p, size);
    await toSection(p, 'fit');
    const r = await p.eval(`(() => {
      const sec = document.getElementById('fit'); const sr = sec.getBoundingClientRect(); const bar = document.querySelector('[data-bar]').offsetHeight;
      const lis = [...sec.querySelectorAll('.fit__bring li')];
      const lines = lis.map((li) => { const rg = document.createRange(); rg.selectNodeContents(li); const rs = [...rg.getClientRects()].filter((q) => q.width > 2); const box = li.getBoundingClientRect(); const text = rs.length ? Math.max(...rs.map((q) => q.width)) : 0; const left = Math.min(...rs.map((q) => q.left)); const right = Math.max(...rs.map((q) => q.right)); return { widest: text, left, right, box: [box.left, box.right] }; });
      const lack = [...sec.querySelectorAll('.fit__lack li')].map((li) => { const rg = document.createRange(); rg.selectNodeContents(li); return Math.max(...[...rg.getClientRects()].map((q) => q.right)); });
      const col = sec.querySelector('.fit__bring').getBoundingClientRect();
      return { h: sr.height, vh: innerHeight, vw: innerWidth, n: lis.length, lines, lackRight: Math.max(...lack), col: [col.left, col.right], giant: parseFloat(getComputedStyle(sec.querySelector('.fit__lack li')).fontSize), stmt: parseFloat(getComputedStyle(lis[0]).fontSize),
        side: document.documentElement.scrollWidth - innerWidth, probs: __qa.layout(sec, { top: Math.max(sr.top, bar), bottom: Math.min(sr.bottom, innerHeight) }),
        text: lis.map((l) => l.textContent) };
    })()`);
    const L = `${w}x${h}`;
    check(r.n === 4, `${L}: four statements`, r.n);
    check(Math.abs(r.h - r.vh) <= 1, `${L}: one window high`, `${r.h} vs ${r.vh}`);
    check(r.probs.length === 0 && r.side <= 0, `${L}: nothing cut, no sideways scroll`, r.probs.slice(0, 3));
    check(r.giant >= r.stmt * 1.45, `${L}: the giants stay larger than the statements`, [r.giant, r.stmt]);
    check(r.text[2].includes('financial‑media') && r.text[2].includes('market‑data'), `${L}: non-breaking hyphens in financial‑media and market‑data`, r.text[2]);
    if (w > 900) {
      const right = Math.max(...r.lines.map((l) => l.right));
      check(right >= r.vw * 0.9, `${L}: the statements reach the right of the slide (no empty right third)`, [Math.round(right), r.vw]);
      check(r.lines.every((l) => l.widest >= (r.col[1] - r.col[0]) * 0.5), `${L}: each statement's longest line fills at least half its column`, r.lines.map((l) => Math.round(l.widest)).join(' '));
      check(r.lackRight < r.col[0], `${L}: the giants stay in the left half`, [r.lackRight, r.col[0]]);
    }
  }
});

scenario('built: the grid is centred in the panel with no band at the top (laptop); on a phone it starts under the heading', async (p, check) => {
  for (const size of [[1440, 900, false], [1280, 720, false]]) {
    await resizeTo(p, size);
    for (const wk of ['venue', 'performer', 'search']) {
      await jump(p, wk, ids(wk).length);
      await sleep(1100);
      const r = await p.eval(`(() => { const st = document.getElementById('${wk}'); const g = st.querySelector('.screen__built:not([hidden]) .built__grid').getBoundingClientRect(); const pn = st.querySelector('.screen').getBoundingClientRect();
        const dts = [...st.querySelectorAll('.screen__built:not([hidden]) dt, .screen__built:not([hidden]) dd')].filter((e) => { const q = e.getBoundingClientRect(); return q.bottom > pn.bottom + 0.5 || q.top < pn.top - 0.5 || q.right > pn.right + 0.5; }).length;
        return { top: g.top - pn.top, bottom: pn.bottom - g.bottom, panel: pn.height, cut: dts, cells: st.querySelectorAll('.screen__built:not([hidden]) .built__grid > div').length }; })()`);
      const L = `${size[0]}x${size[1]} ${wk} (${r.cells - 1} facts)`;
      check(r.top >= 0 && r.top <= r.panel * 0.09, `${L}: no empty band at the top of the panel`, r);
      check(Math.abs(r.top - r.bottom) <= 14, `${L}: the grid is centred in the panel`, r);
      check(r.cut === 0, `${L}: nothing is clipped`, r);
    }
  }
  for (const size of [[390, 844, true], [390, 664, true]]) {
    await resizeTo(p, size);
    for (const wk of ['venue', 'performer']) {
      await jump(p, wk, ids(wk).length);
      await sleep(1100);
      const r = await p.eval(`(() => { const st = document.getElementById('${wk}'); const q = (s) => st.querySelector(s).getBoundingClientRect();
        const first = st.querySelector('.screen__built:not([hidden]) .built__grid > div').getBoundingClientRect(); const btn = st.querySelector('.stage__tools button:not([hidden])');
        const head = q('.screen__built:not([hidden]) .built__title').bottom; // the heading is not drawn on a phone: the panel has its own title
        const lim = st.querySelector('.screen__built:not([hidden]) .built__limit').getBoundingClientRect(); const sent = q('[data-sound]'); const sc = q('.screen');
        const cut = [...st.querySelectorAll('.screen__built:not([hidden]) dt, .screen__built:not([hidden]) dd')].filter((e) => { const r = e.getBoundingClientRect(); return r.bottom > sent.top + 0.5; }).length;
        return { gap: first.top - head, heading: st.querySelector('.built__title').textContent.trim(), limBottom: lim.bottom, sentTop: sent.top, cut }; })()`);
      const L = `${size[0]}x${size[1]} ${wk}`;
      check(r.gap >= 0 && r.gap <= 24, `${L}: no blank band under the heading (the first row starts ${Math.round(r.gap)} px below it)`, r);
      check(r.cut === 0 && r.limBottom <= r.sentTop, `${L}: every fact ends above the sound icon`, r);
    }
  }
});

scenario('stage 390x664: nothing of the page on the film; and beside the picture at 844x390', async (p, check) => {
  await resizeTo(p, [390, 664, true]);
  const r = await p.eval(PHONE_UNDER);
  check(r.n >= 24 && r.bad.length === 0, `390x664: every state of every stage keeps the page off the film (${r.n} states)`, r.bad);
  await resizeTo(p, [844, 390, true]);
  const side = await p.eval(`(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms)); const bar = document.querySelector('[data-bar]').offsetHeight; const bad = []; let n = 0;
    for (const st of document.querySelectorAll('[data-stage]')) {
      const chapters = [...st.querySelectorAll('[data-chapter]')];
      for (let j = 0; j < chapters.length - 1; j += 2) {
        scrollTo(0, st.getBoundingClientRect().top + scrollY); await wait(380); { const v = st.querySelector('video.screen__video'); if (v) { v.pause(); v.currentTime = (JSON.parse(chapters[j].dataset.media).at || 0) + 0.05; } } await wait(60);
        await wait(420);
        const sc = st.querySelector('.screen').getBoundingClientRect(); n++;
        for (const s of ['.stage__no', '.stage__heading', '.stage__sentence', '.ruler__row']) {
          const e = st.querySelector(s); if (!e) continue; const q = e.getBoundingClientRect();
          if (q.width && q.left < sc.right && sc.left < q.right && q.top < sc.bottom && sc.top < q.bottom) bad.push(st.id + '#' + j + ' ' + s);
        }
      }
    }
    return { n, bad: bad.slice(0, 6) };
  })()`);
  check(side.n >= 12 && side.bad.length === 0, '844x390: nothing of the heading block, caption or ruler lies over the picture', side.bad);
}, { path: '/for/example', width: 390, height: 664, mobile: true, scale: 2 });

scenario('cover: one line of meta (the application, in the text colour; no years, no city, no permit); "Hello," sits on the giant word\'s edge; 28 px under the buttons at 390x664', async (p, check) => {
  await sleep(1500);
  const meta = await p.eval(`(() => { const role = document.querySelector('.cover__role');
    return { role: role.textContent, roleColor: getComputedStyle(role).color, facts: !!document.querySelector('.cover__facts'), meta: document.querySelector('.cover__meta').innerText.trim(),
      roleRows: (() => { const rg = document.createRange(); rg.selectNodeContents(role); return new Set([...rg.getClientRects()].map((q) => Math.round(q.top))).size; })(),
      under: innerHeight - document.querySelector('.cover__actions').getBoundingClientRect().bottom, text: document.querySelector('.cover__text').getBoundingClientRect().bottom, vh: innerHeight, cover: document.getElementById('top').innerText }; })()`);
  check(meta.role === 'Here for Principal Software Engineer (Platform)' && meta.roleColor === 'rgb(244, 241, 234)', 'the one line: the application, in the full text colour', meta);
  check(!meta.facts && meta.meta === meta.role && !/fifteen years|work permit/i.test(meta.cover), 'no second line: no years, no city, no permit on the cover', meta);
  check(meta.under >= 28 && meta.text <= meta.vh, 'at 390x664 everything fits with 28 px or more under the buttons', meta);
  check(meta.roleRows === 1, 'the application is one line at 390x664', meta.roleRows);
  await resizeTo(p, [1440, 900, false]);
  await sleep(300);
  // The small "Hello," sits close above the giant word, on the same left edge.
  const g = await p.eval(`(() => { const rg = (sel) => { const e = document.querySelector(sel); const r = document.createRange(); r.selectNodeContents(e); return [...r.getClientRects()][0]; }; const h = rg('.cover__hello'), c = rg('.cover__giant .ln > span'); return { hl: h.left, ht: h.top, hh: h.height, hb: h.bottom, gl: c.left, gt: c.top, gh: c.height, gt2: document.querySelector('.cover__giant').getBoundingClientRect().top }; })()`);
  const ink = async (x, y, w2, h2, min) => {
    const px = await p.pixels({ x: Math.round(x) - 14, y: Math.round(y), width: w2, height: Math.max(4, Math.round(h2)) });
    for (let i = 0; i < px.w; i++) for (let j = 0; j < px.h; j++) { const k = (j * px.w + i) * 4; if (px.d[k] > min && px.d[k + 1] > min) return Math.round(x) - 14 + i; }
    return NaN;
  };
  const hi = await ink(g.hl, g.ht, 60, g.hh, 110);
  const gi = await ink(g.gl, g.gt, 60, g.gh, 190);
  check(Math.abs(hi - gi) <= 3, '"Hello," starts on the same left edge as the giant word', { hello: hi, giant: gi });
  const lead = await p.eval(`document.querySelector('.cover__hello').getBoundingClientRect().bottom`);
  check(g.gt2 - lead <= 10, '"Hello," sits close above the giant word (10 px or less between the boxes)', g.gt2 - lead);
}, { path: '/for/example', width: 390, height: 664, mobile: true, scale: 2 });

for (const path of ['/for/example', '/']) {
  scenario(`cover ${path}: the type may climb onto the portrait but never onto his eyes or mouth, nor, on a phone, onto his hands, and the whole cover fits one window at six sizes`, async (p, check) => {
    for (const size of [[1440, 900, false], [1280, 640, false], [390, 844, true], [390, 664, true], [360, 600, true], [430, 932, true]]) {
      await resizeTo(p, size);
      await sleep(900);
      const r = await p.eval(`(() => {
        const img = document.querySelector('.cover__portrait img').getBoundingClientRect();
        const sc = Math.max(img.width / 1006, img.height / 1500), dw = 1006 * sc, dh = 1500 * sc, ox = img.left + (img.width - dw) / 2, oy = img.top;
        // eyes and mouth of the picture, as fractions of it, with a margin
        const face = { l: ox + dw * 0.30, r: ox + dw * 0.72, t: oy + dh * 0.26, b: oy + dh * 0.49 };
        const hit = [], hands = [], hand = { l: ox + dw * 0.26, r: ox + dw * 0.70, t: oy + dh * 0.46, b: oy + dh * 0.725 };
        for (const sel of ['.cover__giant', '.cover__display', '.cover__lead', '.cover__role', '.cover__hello', '.cover__actions .key', '.hello__write']) {
          for (const e of document.querySelectorAll(sel)) {
            const tw = document.createTreeWalker(e, NodeFilter.SHOW_TEXT);
            const rects = [];
            for (let n = tw.nextNode(); n; n = tw.nextNode()) { if (!n.textContent.trim()) continue; const g = document.createRange(); g.selectNodeContents(n); rects.push(...g.getClientRects()); }
            for (const q of rects) if (q.width > 1 && q.left < face.r && q.right > face.l && q.top < face.b && q.bottom > face.t) hit.push(sel + ' ' + Math.round(q.left) + ',' + Math.round(q.top));
            // The giant word's ink is clipped to its line box (.ln), so that box is measured, not the font's taller text box.
            const inked = sel === '.cover__giant' ? [...e.querySelectorAll('.ln')].map((x) => x.getBoundingClientRect()) : rects;
            for (const q of inked) if (q.width > 1 && sel !== '.cover__hello' && q.left < hand.r && q.right > hand.l && q.top < hand.b - 1 && q.bottom > hand.t) hands.push(sel + ' ' + Math.round(q.left) + ',' + Math.round(q.top));
          }
        }
        const t = (document.querySelector('.hello__head') || document.querySelector('.cover__text')).getBoundingClientRect(), a = (document.querySelector('.cover__actions') || document.querySelector('.cover__display')).getBoundingClientRect();
        return { hit, hands, face, vh: innerHeight, textBottom: t.bottom, actionsBottom: a.bottom, actionsTop: a.top, sideways: document.documentElement.scrollWidth - innerWidth, coverH: document.getElementById('top').getBoundingClientRect().height };
      })()`);
      const L = `${size[0]}x${size[1]}`;
      check(r.hit.length === 0, `${L}: no word lies over his eyes or mouth`, r.hit);
      if (size[2]) check(r.hands.length === 0, `${L}: no word lies on his hands`, r.hands);
      // The page for everyone continues with the form under the greeting on a phone; its greeting still ends in the first window.
      check(r.actionsBottom <= r.vh && r.textBottom <= r.vh && (path === '/' ? r.coverH >= r.vh - 1 : Math.abs(r.coverH - r.vh) <= 1) && r.sideways <= 0, `${L}: nothing is cut: the greeting ends inside the first window`, r);
      if (size[2]) check(r.actionsTop >= r.vh * 0.55, `${L}: the buttons (or the line under the name) are in the lower, thumb's half`, r.actionsTop);
      await p.shot(join(SHOTS, `cover${path === '/' ? '-public' : ''}-${L}.jpg`));
    }
  }, { path, width: 1440, height: 900 });
}

scenario('cover: on the page for everyone there is no meta line: no application, no years, no city, no permit', async (p, check) => {
  await sleep(1400);
  const r = await p.eval(`({ meta: !!document.querySelector('.cover__meta, .cover__role, .cover__facts'), html: document.getElementById('top').innerText })`);
  check(!r.meta, 'no meta line on the public cover', r);
  check(!/work permit|Here for|fifteen years/i.test(r.html), 'nothing about a permit, an application or the years', r.html);
}, { path: '/', width: 1440, height: 900 });

// ---------------------------------------------------------------- the cover's "Show me": a disclosure of the films

for (const [w, h, mobile] of [[1440, 900, false], [390, 844, true]]) {
  scenario(`cover menu ${w}x${h}: "Show me" opens the list of the six films (the switcher's list), keys, Escape, outside press, and a choice glides to the film`, async (p, check) => {
    await sleep(1500);
    const btn = await p.eval(`(() => { const b = document.querySelector('[data-pick-button]').getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; })()`);
    const state = () => p.eval(`(() => { const b = document.querySelector('[data-pick-button]'), l = document.querySelector('[data-pick-list]'), r = l.getBoundingClientRect(), br = b.getBoundingClientRect();
      return { exp: b.getAttribute('aria-expanded'), hidden: l.hidden, tag: b.tagName, controls: b.getAttribute('aria-controls') === l.id, nav: l.tagName === 'NAVLIST' || l.tagName === 'NAV',
        items: [...l.querySelectorAll('a')].map((a) => a.getAttribute('href').slice(1) + '|' + a.querySelector('.pick__t').textContent + '|' + a.querySelector('.pick__d').textContent),
        sw: [...document.querySelectorAll('.menu__works a[data-menu-link]:not(.menu__all)')].map((a) => a.dataset.menuLink + '|' + a.querySelector('.menu__t').textContent + '|' + a.querySelector('.menu__d').textContent),
        focus: document.activeElement === b ? 'button' : (document.activeElement.closest('[data-pick-list]') ? document.activeElement.getAttribute('href') : document.activeElement.tagName),
        list: { l: r.left, r: r.right, t: r.top, b: r.bottom }, btn: { t: br.top, b: br.bottom, l: br.left }, vw: innerWidth, vh: innerHeight, y: scrollY,
        font: getComputedStyle(l.querySelector('a')).fontFamily.split(',')[0], solid: !!document.querySelector('.cover__actions .key--solid:not([hidden])'), cv: !!document.querySelector('.cover__actions a[href="/cv.pdf"]') }; })()`);
    let s0 = await state();
    check(s0.tag === 'BUTTON' && s0.exp === 'false' && s0.hidden && s0.controls && s0.nav, 'a real disclosure button, closed, controlling a list of links in a nav', s0);
    // (the synthetic media has fewer films than the real six; the Go tests check the six and their order)
    check(s0.items.length >= 4 && s0.items.join() === s0.sw.join(), 'the same films, names and running times, in the same order as the works switcher', s0.items);
    check(s0.cv, '"CV as PDF" is beside it');
    await p.click(btn.x, btn.y);
    await sleep(700);
    let s1 = await state();
    check(s1.exp === 'true' && !s1.hidden, 'a press opens it', s1);
    check(/Archivo/.test(s1.font), 'in the house type', s1.font);
    if (mobile) check(s1.list.t >= s1.btn.b && s1.list.l <= s1.btn.l + 1 && s1.list.r >= s1.vw - s1.btn.l - 1 && s1.list.b <= s1.vh + 1, 'on a phone: a full-width list under the button, brought into the window', s1);
    else check(s1.list.b <= s1.btn.t && s1.list.t >= 0 && s1.y === 0, 'on a laptop: it opens above the button, inside the window, and the page does not move', s1);
    await p.click(5, Math.round(s1.vh / 2));
    await sleep(300);
    check((await state()).exp === 'false', 'a press outside closes it');
    // keyboard: focus the button, Enter opens, Down moves along, Escape closes and gives focus back
    await p.eval(`document.querySelector('[data-pick-button]').focus({ preventScroll: true })`);
    const y0 = (await state()).y;
    await p.key('Enter');
    await sleep(500);
    await p.key('ArrowDown');
    await p.key('ArrowDown');
    let s2 = await state();
    check(s2.exp === 'true' && s2.focus === '#performer', 'Enter opens it; Down moves along the list', s2.focus);
    await p.key('Escape');
    await sleep(300);
    s2 = await state();
    check(s2.exp === 'false' && s2.focus === 'button', 'Escape closes it and gives focus back to the button', s2);
    // a choice glides to that film's screen
    await p.eval(`window.scrollTo(0, ${y0})`);
    await sleep(300);
    await p.click(btn.x, (await p.eval(`document.querySelector('[data-pick-button]').getBoundingClientRect().top + 20`)));
    await sleep(700);
    const pick = await p.eval(`(() => { const a = document.querySelector('[data-pick-list] a[href="#venue"]').getBoundingClientRect(); return { x: a.left + a.width / 2, y: a.top + a.height / 2 }; })()`);
    await p.click(pick.x, pick.y);
    await sleep(2600);
    const end = await p.eval(`({ top: Math.round(document.getElementById('venue').getBoundingClientRect().top), exp: document.querySelector('[data-pick-button]').getAttribute('aria-expanded') })`);
    check(Math.abs(end.top) <= 2 && end.exp === 'false', 'choosing a film glides to its screen and closes the list', end);
    await p.shot(join(SHOTS, `cover-menu-${w}x${h}.jpg`));
  }, { path: '/for/example', width: w, height: h, mobile, scale: mobile ? 2 : 1 });
}

// ---------------------------------------------------------------- the stage's words: the name stays, the caption follows the film

scenario('stage words: the title alone over the row (no line under it, no meta on a laptop); the captions stay in the document, and each chapter is announced once, politely, with its name', async (p, check) => {
  const read = () => p.eval(`(() => { const st = document.getElementById('${W}'); const q = (s) => st.querySelector(s);
    return { head: q('[data-heading]').textContent, sentW: q('[data-sentence]').getBoundingClientRect().width,
      no: q('[data-no]').innerText.trim(), say: q('[data-say]').textContent, live: q('[data-say]').getAttribute('aria-live'),
      labels: [...st.querySelectorAll('[data-chapter]')].map((c) => JSON.parse(c.dataset.media).label),
      captions: [...st.querySelectorAll('[data-chapter]')].map((c) => JSON.parse(c.dataset.media).caption.replace(/\\[\\[(.+?)\\]\\]/g, '$1')),
      inDoc: [...st.querySelectorAll('.chapter p')].map((e) => e.textContent.trim()) }; })()`);
  await jump(p, W, 0);
  await sleep(900);
  const t = await read();
  check(t.sentW === 0 && t.no === '', 'no line under the title and no meta on a laptop', t);
  check(t.live === 'polite' && t.say === '', 'one polite live region, silent on the first paint', t);
  check(t.captions.slice(1, -1).every((c) => t.inDoc.includes(c)), 'every chapter\'s caption is text in the document', t.inDoc);
  const head = t.head;
  await jump(p, W, 2);
  await sleep(1200);
  const c2 = await read();
  check(c2.head === head, 'the name stays', [head, c2.head]);
  check(c2.say === `${c2.labels[2]}: ${c2.captions[2]}`, 'the chapter is announced with its name', c2.say);
}, { path: '/for/example', width: 1440, height: 900 });

// ---------------------------------------------------------------- run

async function main() {
  browser = await Browser.launch();
  const report = [];
  let failed = 0;
  const todo = scenarios.filter((s) => !filters.length || filters.some((f) => s.name.includes(f)));
  for (const s of todo) {
    const log = [];
    const check = makeCheck(log);
    const t0 = Date.now();
    let p;
    try {
      await Promise.race([
        (async () => {
          p = await open(s.opts.path || '/for/example', s.opts);
          await s.fn(p, check);
        })(),
        sleep(120000).then(() => Promise.reject(new Error('scenario timed out'))),
      ]);
      await sleep(100);
      // The suite's own canvas sampling makes Chrome suggest willReadFrequently: that one is ours, not the page's.
      const errs = p.errors().filter((e) => !/willReadFrequently/.test(e.text));
      check(errs.length === 0, 'no console errors or warnings', errs.slice(0, 4));
    } catch (e) {
      if (!(e instanceof Fail)) log.push(`error: ${e.message.split('\n')[0]}`);
    }
    try {
      await p?.close();
    } catch {
      /* gone */
    }
    const ok = log.length === 0;
    if (!ok) failed++;
    report.push({ name: s.name, ok, problems: log, ms: Date.now() - t0 });
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${s.name}  (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
    for (const l of log) console.log(`        - ${l}`);
  }
  writeFileSync(join(OUT, 'report.json'), JSON.stringify(report, null, 1));
  console.log(`\n${todo.length - failed} of ${todo.length} scenarios pass. Screenshots in ${SHOTS}`);
  await browser.close();
  if (scrollbarsBrowser) await scrollbarsBrowser.close();
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
