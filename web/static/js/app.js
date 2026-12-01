import { createScroll } from './scroll.js';
import { createNav, initPick } from './nav.js';
import { createCursor } from './cursor.js';
import { Stage } from './stage.js';
import { initIndex } from './index.js';
import { initForm } from './form.js';
import { measureType } from './type.js';

const root = document.documentElement;
root.classList.replace('no-js', 'js');

const env = {
  fine: matchMedia('(hover: hover) and (pointer: fine)').matches,
  reduced: matchMedia('(prefers-reduced-motion: reduce)').matches,
};
root.classList.toggle('reduced', env.reduced);

// ---- the rest of the stylesheet ----

// The head carries what the first screen needs; the whole stylesheet is linked for print so it does not hold up the
// first paint. Everything below measures the page, so it waits for that sheet and turns it on first.
const sheet = document.querySelector('link[data-css]');
if (sheet) {
  if (!sheet.sheet) {
    await new Promise((done) => {
      sheet.addEventListener('load', done, { once: true });
      sheet.addEventListener('error', done, { once: true });
    });
  }
  sheet.media = 'all';
}

// ---- focus rings are for the keyboard: a mouse click never leaves an outline box on a chapter name or a button ----

// html.kbd is set by the keys that move focus (Tab, and Left and Right along the chapter row) and cleared by any pointer
// press; site.css draws the stage's rings only under it. A click and then a key that only scrolls the page (Page Down,
// Space, the arrows up and down) therefore never brings a box up around the name that was clicked.
addEventListener(
  'keydown',
  (e) => {
    if (e.key === 'Tab' || e.key === 'ArrowLeft' || e.key === 'ArrowRight') root.classList.add('kbd');
  },
  true,
);
addEventListener('pointerdown', () => root.classList.remove('kbd'), true);

// ---- visit log: which page was opened and how far the reader got ----

const profile = document.body.dataset.profile || 'default';
function send(event, section = '') {
  try {
    const body = JSON.stringify({ p: profile, e: event, s: section });
    if (navigator.sendBeacon) navigator.sendBeacon('/b', new Blob([body], { type: 'application/json' }));
    else fetch('/b', { method: 'POST', body, headers: { 'Content-Type': 'application/json' }, keepalive: true });
  } catch {
    /* a lost event is not worth an error on the page */
  }
}

// ---- parts ----

const scroll = createScroll(env);
const nav = createNav(scroll, send);
const cursor = createCursor(env);
const stages = [...document.querySelectorAll('[data-stage]')]
  .filter((el) => el.querySelector('[data-screen]'))
  .map((el) => new Stage(el, { scroll, env }));
// The first stage's poster is fetched once the page has loaded, so it is there when the visitor arrives at it; the
// others come when their screen is near.
addEventListener('load', () => stages[0]?.dress(), { once: true });
initIndex(env);
initForm(send);
initPick(scroll);

// ---- measuring, and keeping the same thing on screen when the layout changes ----
//
// A resize, a font arriving or anything else that changes the height of what lies above the
// window would otherwise carry the page to another place (and a stage to another state). So the
// element at the top of the window, and how far into it the window is, are remembered on every
// move, and put back after the layout changes. This is the browser's scroll anchoring, done here
// because an anchor that is the browser's own is not something it can be asked to keep on a resize.

const barHeight = () => document.querySelector('[data-bar]')?.offsetHeight || 0;
const anchors = () => [...document.querySelectorAll('main > section')];
let anchor = null;
let stale = true;

function remember() {
  const line = window.scrollY + barHeight();
  let best = null;
  for (const el of anchors()) {
    const r = el.getBoundingClientRect();
    const top = r.top + window.scrollY;
    if (top <= line + 0.5 && (!best || top >= best.top)) best = { el, top, h: r.height };
  }
  anchor = best && best.h > 0 ? { ...best, f: (line - best.top) / best.h } : null;
}

/** After a layout change: if the anchored element moved or changed size, put the window back on it. */
// On touch screens the browser's bars come and go while the finger scrolls, and every such resize would move the page
// under the finger: the page jerks up and down. There the browser keeps its own place; only a mouse-driven page is held.
const touchScreen = window.matchMedia('(pointer: coarse)').matches || navigator.maxTouchPoints > 0;

function keepAnchor() {
  if (touchScreen) return;
  if (!anchor || !anchor.el.isConnected) return;
  const r = anchor.el.getBoundingClientRect();
  const top = r.top + window.scrollY;
  if (Math.abs(top - anchor.top) < 0.5 && Math.abs(r.height - anchor.h) < 0.5) return;
  const y = Math.round(top + anchor.f * r.height - barHeight());
  const dy = y - window.scrollY;
  if (Math.abs(dy) < 1) return;
  window.scrollTo(0, y);
  scroll.shift(window.scrollY - (y - dy));
}

window.addEventListener('resize', () => (stale = true), { passive: true });
window.addEventListener('load', () => (stale = true));
new ResizeObserver(() => (stale = true)).observe(document.body);
document.fonts?.ready.then(() => (stale = true));

function measure() {
  scroll.measure();
  keepAnchor();
  nav.measure();
  for (const s of stages) s.measure();
  setStops();
  measureType();
}

// The slides, for the keys: every section is one screen, a stage too.
function setStops() {
  const y = window.scrollY;
  scroll.setStops([...document.querySelectorAll('main > section')].map((el) => el.getBoundingClientRect().top + y));
}

// ---- links inside the page ----

/** Where to scroll so that an element is properly on screen: a page position. Every slide, a stage too, is one screen. */
function landing(el) {
  if (el.id === 'top') return 0;
  const section = el.closest('main > section') || el;
  return section.getBoundingClientRect().top + window.scrollY;
}

document.addEventListener('click', (e) => {
  const a = e.target instanceof Element ? e.target.closest('a[href^="#"]') : null;
  if (!a || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const id = decodeURIComponent(a.getAttribute('href').slice(1));
  const el = id && document.getElementById(id);
  if (!el) return;
  e.preventDefault();
  window.dispatchEvent(new Event('visitorscroll'));
  const to = landing(el);
  scroll.to(to, 500 + Math.abs(to - window.scrollY) * 0.18);
  history.replaceState(null, '', id === 'top' ? location.pathname + location.search : `#${id}`);
  el.setAttribute('tabindex', '-1');
  el.focus({ preventScroll: true });
});

function openAtHash() {
  // On a reload or a step back the browser puts the page where it was; leave that alone.
  const entry = performance.getEntriesByType('navigation')[0];
  if (entry && entry.type !== 'navigate') return;
  let id = '';
  try {
    id = decodeURIComponent(location.hash.slice(1));
  } catch {
    return;
  }
  const el = id && document.getElementById(id);
  if (el) window.scrollTo(0, landing(el));
}

// ---- one loop ----

let last = performance.now();
let first = true;
function frame(now) {
  // Whatever goes wrong in one frame, the next one still runs: this loop moves the wheel and keeps the stages' words and rows.
  try {
    const dt = Math.min(64, now - last);
    last = now;
    if (stale) {
      stale = false;
      measure();
      if (first) {
        first = false;
        openAtHash();
      }
    }
    scroll.tick(dt, now);
    nav.tick();
    for (const s of stages) s.tick();
    if (scroll.state.moved) cursor.refresh();
    cursor.tick(dt);
    if (scroll.state.moved || !anchor) remember();
  } finally {
    requestAnimationFrame(frame);
  }
}
requestAnimationFrame(frame);

send('open');
