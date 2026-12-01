// Injected into every page the suite opens (before the page's own scripts).
// It only reads: the stage's state from the DOM, the film's clock, its picture's
// pixels, and the last pointer position the browser reported.
window.__qa = (() => {
  const last = { x: NaN, y: NaN, n: 0 };
  addEventListener('pointermove', (e) => {
    last.x = e.clientX;
    last.y = e.clientY;
    last.n++;
  }, true);
  // Whether the page took over the last wheel turn (eased scrolling) or let the browser scroll.
  const wheel = { prevented: null, at: 0, t0: 0 };
  addEventListener('wheel', (e) => {
    wheel.at = performance.now() - wheel.t0;
    setTimeout(() => { wheel.prevented = e.defaultPrevented; });
  }, { passive: true, capture: true });
  const raf = () => new Promise((r) => requestAnimationFrame(r));
  const name = (v) => (v.currentSrc || v.src || '').split('/').pop().split('?')[0]; // without the file's version

  /** The film of a stage: its one video element. */
  const filmOf = (id) => document.getElementById(id)?.querySelector('video.screen__video') || null;

  function stage(id) {
    const root = document.getElementById(id);
    if (!root) return null;
    const chapters = root.querySelectorAll('[data-chapter]').length;
    const v = filmOf(id);
    const state = root.dataset.state !== undefined ? Number(root.dataset.state) : -1;
    return {
      state,
      chapters,
      built: root.classList.contains('is-built'),
      ended: root.classList.contains('is-ended'),
      film: v && {
        name: name(v),
        t: v.currentTime,
        paused: v.paused,
        ended: v.ended,
        muted: v.muted,
        volume: v.volume,
        rs: v.readyState,
        d: v.duration,
      },
      heading: root.querySelector('[data-heading]')?.textContent || '',
      sentence: root.querySelector('[data-sentence]')?.textContent || '',
      no: root.querySelector('[data-no]')?.textContent || '',
      hit: root.querySelector('[data-toggle]')?.getAttribute('aria-label') || '',
      sound: root.querySelector('[data-sound]')?.textContent.trim() || '',
      word: root.querySelector('[data-screen]')?.dataset.cursor || '',
    };
  }

  /** The colour of the film's picture at a point given as a fraction of the frame (drawn from the video itself). */
  function sample(id, vx = 0.25, vy) {
    const v = filmOf(id);
    const tall = v.videoHeight > v.videoWidth;
    if (vy === undefined) vy = tall ? 0.3 : 0.25;
    const c = document.createElement('canvas');
    c.width = c.height = 1;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(v, Math.round(vx * (v.videoWidth - 1)), Math.round(vy * (v.videoHeight - 1)), 1, 1, 0, 0, 1, 1);
    const d = ctx.getImageData(0, 0, 1, 1).data;
    return [d[0], d[1], d[2]];
  }

  /** Where the white progress bar is, as a fraction of its track (0 at the start of a clip, 1 at its rest), or -1. */
  function bar(id) {
    const v = filmOf(id);
    const tall = v.videoHeight > v.videoWidth;
    const c = document.createElement('canvas');
    c.width = v.videoWidth;
    c.height = 1;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    const y = Math.round((tall ? (1450 - 58) / 1920 : 0.9) * (v.videoHeight - 1));
    ctx.drawImage(v, 0, y, v.videoWidth, 1, 0, 0, v.videoWidth, 1);
    const row = ctx.getImageData(0, 0, c.width, 1).data;
    let sum = 0;
    let n = 0;
    for (let i = 0; i < row.length / 4; i++) {
      if (row[i * 4] > 225 && row[i * 4 + 1] > 225 && row[i * 4 + 2] > 225) {
        sum += i;
        n++;
      }
    }
    if (!n) return -1;
    const W = tall ? 1080 : 1920;
    const x = (sum / n / c.width) * W;
    const margin = Math.round(W * 0.04);
    return (x - 14 - margin) / (W - 2 * margin - 28);
  }

  /** Call fn on every frame for ms milliseconds; returns [[t, ...fn()], ...]. */
  async function record(fn, ms) {
    const out = [];
    const t0 = performance.now();
    wheel.t0 = t0;
    while (performance.now() - t0 < ms) {
      await raf();
      out.push([Math.round(performance.now() - t0), ...[].concat(fn())]);
    }
    return out;
  }

  /** Where the drawn cursor's hot spot is, from the 0x0 marker at its tip, or null. */
  function cursor() {
    const el = document.querySelector('.cursor');
    if (!el) return null;
    const tip = el.querySelector('.cursor__tip');
    const r = (tip || el.querySelector('.cursor__pos')).getBoundingClientRect();
    const cs = getComputedStyle(el.querySelector('.cursor__pos'));
    return {
      x: r.left,
      y: r.top,
      cls: el.className,
      opacity: Number(cs.opacity),
      word: el.querySelector('.cursor__pill span')?.textContent || '',
      on: el.classList.contains('is-on'),
      shown: getComputedStyle(el).display !== 'none' && document.documentElement.classList.contains('has-cursor'),
    };
  }

  /** Where a stage lands: it is one screen, so the top of its section (j is kept for the callers' sake and ignored). */
  function target(id) {
    return Math.round(document.getElementById(id).getBoundingClientRect().top + scrollY);
  }

  /** Everything visible inside box that sticks out of area, scrolls inside, or is cut. */
  function layout(box, area) {
    const vw = innerWidth;
    const problems = [];
    const hidden = (el) => {
      for (let a = el; a && a !== document.documentElement; a = a.parentElement) {
        const s = getComputedStyle(a);
        if (s.display === 'none' || Number(s.opacity) === 0 || a.hidden) return true;
      }
      return getComputedStyle(el).visibility === 'hidden';
    };
    const skip = '.ctl__word, .chapters, .stage__filmplain, .cursor, .cursor-ink, .skip-film, .form__trap, .vh, .skip, .screen__media';
    for (const el of box.querySelectorAll('h1, h2, h3, p, li, dt, dd, a, button, label, input, textarea, canvas, img')) {
      if (el.closest(skip) || el.closest('.cover__portrait') || hidden(el)) continue;
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      if (r.top < area.top - 1 || r.bottom > area.bottom + 1 || r.left < -1 || r.right > vw + 1)
        problems.push(`${el.className || el.tagName} ${Math.round(r.top)}..${Math.round(r.bottom)} x ${Math.round(r.left)}..${Math.round(r.right)} "${(el.textContent || '').trim().slice(0, 30)}"`);
    }
    for (const el of box.querySelectorAll('*')) {
      if (el.closest(skip) || el.closest('.cover__portrait') || hidden(el)) continue;
      const cs = getComputedStyle(el);
      if ((cs.overflowY === 'auto' || cs.overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 1 && el.tagName !== 'TEXTAREA') problems.push(`scrolls inside: ${el.className}`);
      if (cs.overflowX === 'hidden' && el.scrollWidth > el.clientWidth + 2 && !el.closest('.screen, .ruler, .cover__name, .cover__giant') && el.tagName !== 'CANVAS') problems.push(`cut: ${el.className || el.tagName} ${el.scrollWidth}>${el.clientWidth}`);
    }
    return problems;
  }

  return { last, wheel, raf, stage, film: filmOf, sample, bar, record, cursor, target, layout };
})();
