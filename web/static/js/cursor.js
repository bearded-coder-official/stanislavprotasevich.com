// The cursor, after protasevich.com, drawn our own way.
//
// A small arrowhead with its tip on the pointer. It leans into horizontal movement (it turns
// around its tip and comes upright when the pointer rests). Over anything that can be pressed it
// becomes a dot, and when that thing carries data-cursor="word" a pill grows beside it with the
// word. Pressing shrinks the shape a little around the pointer.
//
// Two layers. The arrowhead's fill is drawn with mix-blend-mode: difference in a layer of its own
// (a blend only sees the page when no stacking context lies between, so it cannot share a layer with
// anything that fades); its thin dark outline, the dot and the pill are solid, in a second layer,
// so they read over any frame of a film. The pill is only for what has no words of its own: the
// canvas and the index rows.
//
// Precision first. The position is written in the pointer event itself, on an element that only
// moves; everything that changes the shape (the lean, the dot, the press) happens on elements
// inside it whose origin is the pointer, so no part of it can move the hot spot. Fine pointers
// in windows at least 800 px wide only; touch keeps the system's behaviour.

const MAX_LEAN = 30; // degrees
const LEAN_PER_PX_MS = 22; // degrees per pixel per millisecond of horizontal speed
const INTERACTIVE = 'a[href], button, summary, select, label, [role="button"], [data-cursor], input[type="range"]';
const TEXTUAL = 'input:not([type="range"]):not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="submit"]):not([type="button"]), textarea, [contenteditable]';

export function createCursor(env) {
  if (!env.fine) return { tick() {}, refresh() {} };
  const wide = matchMedia('(min-width: 800px)');
  // Forced colours and "more contrast" keep the system's own pointer.
  const plain = matchMedia('(forced-colors: active), (prefers-contrast: more)');

  const root = document.documentElement;
  const el = document.createElement('div'); // dot, pill and the arrowhead's outline: solid
  el.className = 'cursor';
  el.setAttribute('aria-hidden', 'true');
  el.innerHTML =
    '<div class="cursor__pos">' +
    '<div class="cursor__shape">' +
    '<svg class="cursor__arrow cursor__outline" width="18" height="18" viewBox="0 0 18 18"><defs><mask id="cursor-cut" maskUnits="userSpaceOnUse" x="-4" y="-4" width="26" height="26"><rect x="-4" y="-4" width="26" height="26" fill="#fff"/><path d="M9 1.2 L16.2 16 Q9 12.4 1.8 16 Z" fill="#000" stroke="#000" stroke-width="1.6" stroke-linejoin="round"/></mask></defs><path d="M9 1.2 L16.2 16 Q9 12.4 1.8 16 Z" fill="none" stroke="#08080b" stroke-width="3.6" stroke-linejoin="round" mask="url(#cursor-cut)"/></svg>' +
    '<span class="cursor__dot"></span>' +
    '<i class="cursor__tip"></i>' +
    '</div>' +
    '<span class="cursor__pill"><span></span></span>' +
    '</div>';
  const ink = document.createElement('div'); // the arrowhead's fill: difference blend
  ink.className = 'cursor-ink';
  ink.setAttribute('aria-hidden', 'true');
  ink.innerHTML =
    '<div class="cursor__pos"><div class="cursor__shape">' +
    '<svg class="cursor__arrow" width="18" height="18" viewBox="0 0 18 18"><path d="M9 1.2 L16.2 16 Q9 12.4 1.8 16 Z" fill="#fff" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg>' +
    '</div></div>';
  document.body.append(ink, el);
  const layers = [el, ink];
  const mark = (name, on) => layers.forEach((l) => l.classList.toggle(name, on));
  const pos = el.querySelector('.cursor__pos');
  const inkPos = ink.querySelector('.cursor__pos');
  const arrows = [...document.querySelectorAll('.cursor__arrow')];
  const pill = el.querySelector('.cursor__pill');
  const word = pill.firstElementChild;

  let on = false; // the pointer is in the window
  let x = -100;
  let y = -100;
  let lastX = x;
  let angle = 0;
  let text = '';

  const active = () => wide.matches && !plain.matches;
  const sync = () => root.classList.toggle('has-cursor', active());
  sync();
  wide.addEventListener('change', sync);
  plain.addEventListener('change', sync);

  function read(target) {
    const hit = target instanceof Element ? target : null;
    const overText = !!hit?.closest(TEXTUAL);
    const thing = !overText && hit ? hit.closest(INTERACTIVE) : null;
    mark('is-thing', !!thing);
    mark('is-text', overText);
    const next = thing ? thing.closest('[data-cursor]')?.dataset.cursor || '' : '';
    if (next !== text) {
      text = next;
      if (text) {
        word.textContent = text;
        pill.style.width = `${word.offsetWidth}px`; // it grows from nothing to fit the word
      } else pill.style.width = '0px';
      mark('has-word', !!text);
    }
    row = text && thing ? thing.closest('.work') : null;
    seat();
  }

  // Beside the pointer, the pill sits on the canvas as it is. On an index row, whose own words fill it
  // and which the pointer is always over, it sits on the row's rule (the top one or the bottom one,
  // whichever is nearer): the gap between two rows holds no text.
  let row = null;
  function seat() {
    if (!row) {
      pill.style.top = '';
      return;
    }
    const r = row.getBoundingClientRect();
    const edge = y - r.top < r.height / 2 ? r.top : r.bottom;
    pill.style.top = `${(edge - y - 11).toFixed(1)}px`;
  }

  function place(e) {
    x = e.clientX;
    y = e.clientY;
    const t = `translate3d(${x}px, ${y}px, 0)`;
    pos.style.transform = t;
    inkPos.style.transform = t;
    if (!on) {
      on = true;
      lastX = x;
      mark('is-on', true);
    }
    // Over the window's own scrollbar the system draws its arrow: ours steps aside, so there is one.
    mark('is-away', x >= root.clientWidth || y >= root.clientHeight);
    seat();
  }

  function hide() {
    on = false;
    layers.forEach((l) => l.classList.remove('is-on', 'is-down'));
  }

  window.addEventListener(
    'pointermove',
    (e) => {
      if (e.pointerType === 'touch' || !active()) return;
      place(e);
      read(e.target);
    },
    { passive: true },
  );
  window.addEventListener(
    'pointerdown',
    (e) => {
      if (e.pointerType === 'touch' || !active()) return;
      place(e);
      mark('is-down', true);
    },
    { passive: true },
  );
  const up = () => mark('is-down', false);
  window.addEventListener('pointerup', up, { passive: true });
  window.addEventListener('pointercancel', up, { passive: true });
  window.addEventListener('blur', up);
  // The pointer left the window: nothing to point at.
  document.addEventListener('mouseout', (e) => {
    if (!e.relatedTarget) hide();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) hide();
  });

  function tick(dt) {
    if (!on || !dt) return;
    const vx = (x - lastX) / dt;
    lastX = x;
    const goal = env.reduced ? 0 : Math.max(-MAX_LEAN, Math.min(MAX_LEAN, vx * LEAN_PER_PX_MS));
    const next = angle + (goal - angle) * (1 - Math.exp(-dt / (goal === 0 ? 140 : 70)));
    const settled = Math.abs(next) < 0.05 ? 0 : next;
    if (settled !== angle) {
      angle = settled;
      for (const a of arrows) a.style.rotate = `${angle.toFixed(2)}deg`;
    }
  }

  // The page moved under a still pointer, or what is under it changed its word: look again.
  function refresh() {
    if (on) read(document.elementFromPoint(x, y));
  }
  window.addEventListener('cursorrefresh', refresh);
  // The page changed under a still pointer (the form replaced, a state turned over): look again.
  let looking = false;
  new MutationObserver((records) => {
    if (looking || !on || records.every((r) => layers.some((l) => l.contains(r.target)))) return;
    looking = true;
    requestAnimationFrame(() => {
      looking = false;
      refresh();
    });
  }).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['hidden', 'class', 'data-cursor', 'disabled', 'inert'] });

  return { tick, refresh };
}
