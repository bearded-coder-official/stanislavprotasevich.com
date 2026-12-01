// The page's scrolling.
//
// The page always scrolls natively, so sticky positioning, anchors, the scrollbar and find in
// page all behave. With a mouse or trackpad the wheel is eased toward where the hand sent it:
// the page covers about 9% of the remaining distance per frame at 60 Hz, at any frame rate. A
// new turn of the wheel simply moves the goal, so the page never fights the hand. A continuous
// stream of small deltas (a trackpad, or a wheel spun fast) already carries its own inertia, so
// it is followed closely instead of being smoothed a second time.
//
// The page never moves by itself: there is no snapping and no settling onto slides. Page Down,
// Space and the arrow keys move one slide (one state inside a stage); links glide to their
// target. Touch scrolls natively, and so does everything with reduced motion.

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// Time constants of the easing: a notch of the wheel, and a stream that follows the hand.
const NOTCH_MS = -1000 / 60 / Math.log(1 - 0.09); // 9% per 60 Hz frame
const STREAM_MS = -1000 / 60 / Math.log(1 - 0.4);
// A stream: wheel events this close together and this small. A trackpad (and a mouse with
// free-spinning or smooth scrolling) sends many small deltas; a notched wheel sends fewer, larger ones.
const STREAM_GAP = 80; // ms
const STREAM_DELTA = 40; // px

/** True when the wheel is over something that can scroll its own content in that direction. */
function scrollsItself(target, deltaY) {
  for (let el = target instanceof Element ? target : null; el && el !== document.body; el = el.parentElement) {
    if (el.scrollHeight <= el.clientHeight + 1) continue;
    const overflow = getComputedStyle(el).overflowY;
    if (overflow !== 'auto' && overflow !== 'scroll' && el.tagName !== 'TEXTAREA') continue;
    if (deltaY < 0 ? el.scrollTop > 0 : el.scrollTop + el.clientHeight < el.scrollHeight - 1) return true;
  }
  return false;
}

/** Keys that type or press something keep their meaning there. */
const typing = (t) => t instanceof Element && !!t.closest('input, textarea, select, [contenteditable]');
const pressing = (t) => t instanceof Element && !!t.closest('button, a[href], summary, [role="button"]');

export function createScroll(env) {
  const state = {
    y: window.scrollY,
    vh: window.innerHeight,
    vw: window.innerWidth,
    max: 0,
    moved: true, // true on frames where y or the viewport changed
    jumping: false, // true while a link carries the page somewhere
    jumps: 0, // how many journeys (a link, a ruler item, a focus glide) have been started: a stage that sees it change knows the page was carried, not read
  };

  let target = state.y; // where the hand sent the page
  let pos = state.y; // where the easing is, as a fraction: browsers round what they report
  let easing = false;
  let tau = NOTCH_MS;
  let tween = null; // { from, to, start, ms }: a link's journey
  let lastSet = state.y; // what this module last put the page at
  let lastWheel = -1e9;
  let resized = true;
  let stops = []; // page positions where a slide, or a state of a stage, starts

  const measure = () => {
    state.vh = window.innerHeight;
    state.vw = window.innerWidth;
    state.max = Math.max(0, document.documentElement.scrollHeight - state.vh);
    resized = true;
  };
  measure();
  window.addEventListener('resize', measure, { passive: true });
  new ResizeObserver(measure).observe(document.body);

  const visitor = () => window.dispatchEvent(new Event('visitorscroll'));
  const eased = env.fine && !env.reduced;

  if (eased) {
    window.addEventListener(
      'wheel',
      (e) => {
        if (e.ctrlKey || e.metaKey || e.defaultPrevented) return; // pinch zoom and friends
        if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
        if (scrollsItself(e.target, e.deltaY)) return; // a text box with more text than it shows
        let d = e.deltaY;
        if (e.deltaMode === 1) d *= 40; // lines
        else if (e.deltaMode === 2) d *= state.vh; // pages
        e.preventDefault();
        visitor(); // a film that has the page lets go of it first
        const now = performance.now();
        tau = now - lastWheel < STREAM_GAP && Math.abs(d) < STREAM_DELTA ? STREAM_MS : NOTCH_MS;
        lastWheel = now;
        if (!easing) {
          // Keep the fraction the last glide ended on, unless something else has moved the page since.
          const y = window.scrollY;
          if (Math.abs(y - pos) >= 1) pos = y;
          target = pos;
          lastSet = y;
        }
        tween = null;
        target = clamp(target + d, 0, state.max);
        easing = true;
      },
      { passive: false },
    );
  } else {
    window.addEventListener('wheel', visitor, { passive: true });
  }
  window.addEventListener('touchmove', visitor, { passive: true });

  // Page Down, Space and the arrows move one slide; Home and End go to the ends.
  window.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || typing(e.target)) return;
    const k = e.key;
    let dir = 0;
    if (k === 'PageDown' || k === 'ArrowDown' || (k === ' ' && !e.shiftKey)) dir = 1;
    else if (k === 'PageUp' || k === 'ArrowUp' || (k === ' ' && e.shiftKey)) dir = -1;
    else if (k !== 'Home' && k !== 'End') return;
    // Space and Enter press a focused button or link; the arrows and Page keys still move the page.
    if (k === ' ' && pressing(e.target)) return;
    e.preventDefault();
    visitor();
    if (k === 'Home' || k === 'End') {
      glide(k === 'Home' ? 0 : state.max);
      return;
    }
    const from = easing ? target : tween ? tween.to : window.scrollY;
    const next = dir > 0 ? stops.find((y) => y > from + 4) : [...stops].reverse().find((y) => y < from - 4);
    glide(next ?? (dir > 0 ? state.max : 0));
  });

  /** Ease the page to y the way the wheel does. */
  function glide(y) {
    y = clamp(Math.round(y), 0, state.max);
    if (!eased) {
      window.scrollTo(0, y);
      return;
    }
    if (!easing) pos = lastSet = window.scrollY;
    tween = null;
    tau = NOTCH_MS;
    target = y;
    easing = true;
  }

  /** Stop whatever easing or journey is in flight: a film is about to hold the page. */
  function cancel() {
    easing = false;
    tween = null;
    target = pos = lastSet = window.scrollY;
  }

  /** The layout moved everything by dy (app.js put the window back on what it showed): a glide in flight moves with it. */
  function shift(dy) {
    if (!dy) return;
    target = clamp(target + dy, 0, state.max);
    pos += dy;
    if (tween) {
      tween.from += dy;
      tween.to = clamp(tween.to + dy, 0, state.max);
    }
    lastSet = window.scrollY;
  }

  /** Where each slide, and each state of a stage, starts. */
  function setStops(list) {
    stops = [...list].sort((a, b) => a - b).filter((y, i, a) => i === 0 || y - a[i - 1] > 8);
  }

  /** A link's journey: eased in and out over ms. */
  function to(y, ms = 900) {
    y = clamp(Math.round(y), 0, state.max);
    state.jumps++;
    if (!eased) {
      window.scrollTo(0, y);
      return;
    }
    easing = false;
    lastSet = window.scrollY;
    tween = { from: lastSet, to: y, start: performance.now(), ms: Math.min(1400, Math.max(450, ms)) };
  }

  function tick(dt, now) {
    const actual = window.scrollY;
    // Something other than this module moved the page (the scrollbar, a key the browser
    // handled, find in page, a film): that wins, at once.
    if ((easing || tween) && Math.abs(actual - lastSet) > 2) {
      easing = false;
      tween = null;
    }
    if (tween) {
      const p = clamp((now - tween.start) / tween.ms, 0, 1);
      const e = p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2;
      window.scrollTo(0, tween.from + (tween.to - tween.from) * e);
      if (p >= 1) tween = null;
    } else if (easing) {
      pos += (target - pos) * (1 - Math.exp(-dt / tau));
      // The last pixel is not crawled through a frame at a time: it is simply arrived at.
      if (Math.abs(target - pos) < 1) {
        pos = target;
        easing = false;
      }
      window.scrollTo(0, pos);
    }
    const next = window.scrollY;
    lastSet = next;
    state.moved = resized || next !== state.y;
    state.y = next;
    state.jumping = !!tween;
    resized = false;
  }

  return { state, tick, to, glide, measure, setStops, cancel, shift };
}
