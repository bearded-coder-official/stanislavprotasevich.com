// A stage is one work: one screen that plays the work's whole film by itself.
//
// Scrolling is only scrolling. When most of the screen is in the window the film plays from the start, muted, through
// all its chapters to its last frame, and stops there; when the screen leaves the window it pauses, and when it comes
// back it goes on where it was. The chapter row above the film is its progress and its seek bar; "How it is built"
// pauses the film under a panel of facts. Sound is wanted by default: a film tries to start with sound, fading in over a
// second, and plays muted only where the browser refuses; the first gesture on the page then turns it on. One small
// control on the film shows the true state; a visitor who turns sound off keeps it off for the visit.
// The rules (which state a moment is in, how full each segment is, when to play) are in stage-model.js.

import { filmState, progress, timeLeft, autoplay, press, cursorWord, swipe, neighbour } from './stage-model.js';

const XF = 600; // ms: the words changing
const FADE_IN = 1000; // ms: sound comes in over about a second
const FADE_OUT = 500; // ms: and goes out over half a second
const START_AFTER = 250; // ms the screen must stay in the window before its film starts (a glide past does not start it)
const WEBM = !!document.createElement('video').canPlayType('video/webm; codecs="vp9, opus"');
// Must match site.css: a phone held upright uses the tall cut.
export const TALL = '(max-width: 900px) and (orientation: portrait)';

const clock = (sec) => {
  const s = Math.max(0, Math.floor(sec || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

/** Stop a fade that is running on a video's volume. */
function cancelFade(v) {
  const f = v._fade;
  if (!f) return;
  f.done = true;
  cancelAnimationFrame(f.raf);
  clearTimeout(f.timer);
  v._fade = null;
}

/**
 * Ramp a video's volume to `to` over `ms` (a smooth S curve, one step per frame), then call `then`. A timer finishes it
 * even when frames stop (a hidden tab). A new fade replaces the one running, starting from where the volume is now.
 */
// Phones and tablets: no fades. Mobile browsers ignore or throttle volume changes, and a fade that ends after the film has
// come back would pause it (a frozen film) or leave it silent. There the change is immediate.
const TOUCH = window.matchMedia('(pointer: coarse)').matches || navigator.maxTouchPoints > 0;

function fadeVolume(v, to, ms, then) {
  cancelFade(v);
  if (TOUCH) {
    v.volume = to;
    if (then) then();
    return;
  }
  const from = v.volume;
  const t0 = performance.now();
  const f = { done: false, raf: 0, timer: 0 };
  v._fade = f;
  const finish = () => {
    if (f.done) return;
    cancelFade(v);
    v.volume = to;
    if (then) then();
  };
  const step = () => {
    if (f.done) return;
    const k = Math.min(1, (performance.now() - t0) / ms);
    v.volume = from + (to - from) * k * k * (3 - 2 * k);
    if (k >= 1) finish();
    else f.raf = requestAnimationFrame(step);
  };
  f.timer = setTimeout(finish, ms + 150);
  step();
}

/** Sound goes out over half a second, then the video stops. A video that is already still, or muted, stops at once. */
function silence(v) {
  if (v.paused || v.muted || v.volume === 0) {
    cancelFade(v);
    v.pause();
    return;
  }
  fadeVolume(v, 0, FADE_OUT, () => v.pause());
}

const ICON_ON = '<svg viewBox="0 0 20 20" width="20" height="20" focusable="false"><path d="M3 7.5h3.2L11 3.5v13l-4.8-4H3z" fill="currentColor"/><path d="M13.4 7a4.2 4.2 0 0 1 0 6M15.8 4.6a7.6 7.6 0 0 1 0 10.8" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';
const ICON_PLAY = '<svg viewBox="0 0 20 20" width="20" height="20" focusable="false"><path d="M6 4l10 6-10 6z" fill="currentColor"/></svg>';
const ICON_REPLAY = '<svg viewBox="0 0 20 20" width="20" height="20" focusable="false"><path d="M4.6 10a5.6 5.6 0 1 0 1.7-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><path d="M5.2 2.8v3.6h3.6" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const ICON_OFF = '<svg viewBox="0 0 20 20" width="20" height="20" focusable="false"><path d="M3 7.5h3.2L11 3.5v13l-4.8-4H3z" fill="currentColor"/><path d="M13.6 7.6l4.4 4.8M18 7.6l-4.4 4.8" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';

export class Stage {
  constructor(root, { scroll, env }) {
    this.root = root;
    this.scroll = scroll;
    this.env = env;
    this.reduced = env.reduced;

    this.sticky = root.querySelector('.stage__sticky');
    this.col = root.querySelector('.stage__col');
    this.screen = root.querySelector('[data-screen]');
    this.video = this.screen.querySelector('video.screen__video');
    this.hit = this.screen.querySelector('[data-toggle]');
    this.soundBtn = root.querySelector('[data-sound]');
    this.replayBtn = root.querySelector('[data-replay]');
    this.tallQuery = matchMedia(TALL);
    this.tall = this.tallQuery.matches;

    this.states = [...root.querySelectorAll('[data-chapter]')].map((el, i) => {
      const d = JSON.parse(el.dataset.media);
      return { ...d, el, i, clip: !!d.clip, layer: this.screen.querySelector(`[data-layer="${i}"]`) };
    });
    this.builtIndex = this.states.length - 1;
    this.count = this.states.filter((s) => s.number > 0).length;
    try {
      this.filmData = JSON.parse(root.dataset.film || 'null');
    } catch {
      this.filmData = null;
    }

    this.noEl = root.querySelector('[data-no]');
    this.headEl = root.querySelector('[data-heading]');
    this.sentEl = root.querySelector('[data-sentence]');
    this.sayEl = root.querySelector('[data-say]');
    this.leftEl = root.querySelector('[data-left]');
    this.cues = [...root.querySelectorAll('[data-cue]')];
    this.fills = this.cues.map((b) => b.querySelector('.ruler__fill'));
    this.ruler = root.querySelector('[data-cues]');
    this.rove(this.cues[0]);

    this.state = -1; // the state the film (or the facts panel) is in
    this.painted = [];
    this.leftText = null;
    this.ratio = 0; // how much of the screen is in the window
    this.near = false;
    this.built = false; // the facts panel is up
    this.held = false; // the visitor paused the film: the scroll does not start it again
    this.ended = false; // it played to its last frame
    this.fresh = this.reduced; // reduced motion: the poster of the last frame, and a play control
    this.wasPlaying = false;
    this.startTimer = 0;
    this.dirty = true;
    this.src = null;

    if (this.fresh) this.ended = true;
    Stage.all.push(this);
    this.bind();
  }

  // ---- wiring ----

  bind() {
    new IntersectionObserver(
      ([e]) => {
        this.near = e.isIntersecting;
        if (this.near) this.load();
      },
      { rootMargin: '50% 0px' },
    ).observe(this.root);
    new IntersectionObserver(
      ([e]) => {
        this.ratio = e.isIntersecting ? e.intersectionRatio : 0;
        this.decide();
      },
      { threshold: [0, 0.1, 0.25, 0.4, 0.5, 0.6, 0.75, 1] },
    ).observe(this.screen);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) this.pause(true); // frames stop in a hidden tab: stop now
      else this.decide();
    });

    this.cues.forEach((b) => b.addEventListener('click', () => this.seek(Number(b.dataset.cue))));
    // The row is one tab stop: Left and Right move along it and go to the chapter they land on (the film jumps to its
    // start and plays on); at the ends nothing happens. "How it is built" is only focused: Enter or a press opens it.
    this.ruler?.addEventListener('keydown', (e) => {
      const i = this.cues.indexOf(e.target.closest('[data-cue]'));
      if (i < 0 || e.ctrlKey || e.metaKey || e.altKey) return;
      const to = { ArrowRight: i + 1, ArrowLeft: i - 1 }[e.key];
      if (to === undefined) return;
      e.preventDefault();
      e.stopPropagation();
      if (to < 0 || to >= this.cues.length) return;
      const b = this.cues[to];
      this.rove(b);
      b.focus({ preventScroll: true });
      const j = Number(b.dataset.cue);
      if (j < this.builtIndex && this.filmData && this.video) this.seek(j);
    });
    this.bindGestures();
    this.ruler?.addEventListener('focusin', (e) => this.rove(e.target.closest('[data-cue]')));

    if (!this.filmData || !this.video) {
      for (const el of [this.hit, this.soundBtn, this.replayBtn]) if (el) el.hidden = true;
      return;
    }
    this.hit.hidden = false;
    this.soundBtn.hidden = false;
    this.hit.addEventListener('click', (e) => this.pressFilm(e.detail === 0)); // detail 0: the keyboard
    this.hit.addEventListener('keydown', (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
      e.preventDefault();
      e.stopPropagation(); // the arrows do not also move the page
      this.step(e.key === 'ArrowRight' ? 1 : -1);
    });
    this.replayBtn?.addEventListener('click', () => this.replay());
    this.soundBtn.addEventListener('click', () => Stage.setSound(!this.audible()));
    this.video.addEventListener('ended', () => this.finish());
    this.video.addEventListener('error', () => {
      this.video.removeAttribute('src');
    });
    this.refresh();
  }

  /** The previous or next chapter (dir -1, +1): the film jumps to its start and plays on. At the ends nothing happens. */
  step(dir) {
    if (!this.filmData || !this.video) return false;
    const to = neighbour({ cur: this.state, built: this.built, last: this.builtIndex - 1, dir });
    if (!to) return false;
    this.seek(to);
    return true;
  }

  /**
   * A horizontal swipe on the film (touch), or a horizontal trackpad swipe over it, steps a chapter: left is the next,
   * right the previous. It must be clearly horizontal first (stage-model.js swipe) and acts once per gesture; a vertical
   * or diagonal one is the page's own and is never touched (touch-action leaves vertical panning to the browser).
   */
  bindGestures() {
    let g = null;
    const inside = (t) => {
      const r = this.screen.getBoundingClientRect();
      return t.clientX >= r.left && t.clientX <= r.right && t.clientY >= r.top && t.clientY <= r.bottom;
    };
    this.col.addEventListener(
      'touchstart',
      (e) => {
        g = e.touches.length === 1 && inside(e.touches[0]) ? { x: e.touches[0].clientX, y: e.touches[0].clientY, done: false } : null;
      },
      { passive: true },
    );
    this.col.addEventListener(
      'touchmove',
      (e) => {
        if (!g || g.done) return;
        const t = e.touches[0];
        const dx = t.clientX - g.x;
        const dy = t.clientY - g.y;
        const dir = swipe({ dx, dy });
        if (dir) {
          g.done = true;
          this.step(dir);
        } else if (Math.abs(dy) > 24 && Math.abs(dy) > Math.abs(dx)) g = null; // a vertical gesture: the page's
      },
      { passive: true },
    );
    const end = () => (g = null);
    this.col.addEventListener('touchend', end, { passive: true });
    this.col.addEventListener('touchcancel', end, { passive: true });
    let acc = 0;
    let acted = false;
    let timer = 0;
    this.col.addEventListener(
      'wheel',
      (e) => {
        if (e.ctrlKey || !inside(e) || Math.abs(e.deltaX) < 2 * Math.abs(e.deltaY) || !e.deltaX) return;
        e.preventDefault(); // a horizontal swipe over the film is not the browser's history gesture
        clearTimeout(timer);
        timer = setTimeout(() => ((acc = 0), (acted = false)), 240); // the gesture, and its inertia, is over
        if (acted) return;
        acc += e.deltaX;
        const dir = swipe({ dx: -acc, dy: 0 });
        if (dir) {
          acted = true;
          this.step(dir);
        }
      },
      { passive: false },
    );
  }

  /** Roving tabindex: the row has one tab stop. */
  rove(btn) {
    if (!btn) return;
    for (const b of this.cues) b.tabIndex = b === btn ? 0 : -1;
  }

  // ---- the film ----

  /** The film's cut for this screen, and where to put it. Only its head is fetched until it plays. */
  cut() {
    const s = this.filmData?.src;
    return s && (this.tall ? s.tall || s.wide : s.wide || s.tall);
  }

  poster() {
    const first = this.states[0]?.src;
    const pick = (src) => src && (this.tall ? src.tall || src.wide : src.wide || src.tall);
    const last = this.states[this.builtIndex - 1]?.src;
    const c = pick(this.fresh ? last || first : first);
    if (!c) return '';
    // WebP where it was made, at half size when the screen holds no more pixels than that.
    const px = (this.screen?.clientWidth || innerWidth) * (devicePixelRatio || 1);
    const half = this.tall ? 540 : 960;
    return (px <= half * 1.15 && c.posterHalf) || c.posterWebp || c.poster || c.still || '';
  }

  /** The poster alone, without the film: the first stage shows it ready, the others get it when near. */
  dress() {
    const p = this.poster();
    if (this.video && p && !this.video.getAttribute('poster')) this.video.poster = p;
  }

  load() {
    const v = this.video;
    const c = this.cut();
    if (!v || !c || !(c.mp4 || c.webm)) return;
    // VP9 in WebM where the browser plays it (smaller at the same picture), H.264 otherwise (older Safari).
    const src = TOUCH ? c.mp4 || c.webm : (c.webm && WEBM && c.webm) || c.mp4 || c.webm; // phones: H.264, decoded in hardware
    if (this.src === src) return;
    const t = this.src ? v.currentTime : 0;
    const playing = !v.paused;
    this.src = src;
    v.preload = this.fresh ? 'none' : 'metadata';
    v.src = src;
    const p = this.poster();
    if (p) v.poster = p;
    if (t > 0) {
      v.addEventListener(
        'loadedmetadata',
        () => {
          v.currentTime = t;
          if (playing) this.play();
        },
        { once: true },
      );
    }
  }

  /** Start, stop or leave the film alone, as the window and the visitor's own choices say (stage-model.js autoplay). */
  decide() {
    if (!this.filmData || !this.video) return;
    const a = autoplay({ ratio: this.ratio, held: this.held, built: this.built, ended: this.ended, reduced: this.reduced });
    clearTimeout(this.startTimer);
    if (a === 'play' && !document.hidden) {
      // Gliding past a stage starts nothing: the screen must stay in the window for a moment.
      this.startTimer = setTimeout(() => {
        if (this.ratio >= 0.5 && !this.held && !this.built && !this.ended) this.play();
      }, START_AFTER);
    } else if (a === 'pause') this.pause();
  }

  /** Play from where it is (from the start the first time), with the sound the visitor chose, fading in. */
  play() {
    const v = this.video;
    if (!v || !this.filmData) return;
    this.load();
    cancelFade(v);
    // A fade-out that was cut short (the film came back before it ended) must not leave the sound turned down.
    if (!v.paused && !v.muted && v.volume < 1) v.volume = 1;
    // A film already playing keeps its sound state: unmuting a playing film without a gesture makes the browser pause it.
    if (v.paused) {
      // Sound is tried whenever the browser may allow it; before any gesture it surely will not, so the film starts muted at once.
      v.muted = !Stage.want || (!!navigator.userActivation && !navigator.userActivation.hasBeenActive);
      if (v.muted) v.volume = 1;
      else {
        v.volume = 0;
        fadeVolume(v, 1, FADE_IN);
      }
    }
    const p = v.play();
    if (p)
      p.then(() => this.refresh()).catch((err) => {
        if (err && err.name === 'NotAllowedError' && !v.muted) {
          // The browser would not start sound by itself: the film plays muted (the want stays) until a gesture.
          cancelFade(v);
          v.volume = 1;
          v.muted = true;
          Stage.refreshAll();
          v.play().catch(() => this.refresh());
        } else this.refresh();
      });
    this.refresh();
  }

  /** Whether sound is really coming out now: wanted, and the film not muted. */
  audible() {
    return Stage.want && !!this.video && !this.video.muted;
  }

  /** Pause with the sound fading out (stopping at once in a hidden tab). */
  pause(now = false) {
    const v = this.video;
    clearTimeout(this.startTimer);
    if (!v || !this.src) return;
    if (now) {
      cancelFade(v);
      v.pause();
    } else silence(v);
    this.refresh();
  }

  finish() {
    this.ended = true;
    this.root.classList.add('is-ended');
    this.refresh();
  }

  replay() {
    this.fresh = false;
    this.ended = false;
    this.held = false;
    this.root.classList.remove('is-ended');
    this.leaveBuilt();
    this.seekTime(0);
    this.play();
  }

  seekTime(t) {
    const v = this.video;
    this.load();
    if (v.readyState >= 1) v.currentTime = t;
    else v.addEventListener('loadedmetadata', () => (v.currentTime = t), { once: true });
  }

  /** A press on the film (or Space on it). A press while it plays muted turns the sound on, as the cursor says. */
  pressFilm(keyboard) {
    const v = this.video;
    const what = press({ built: this.built, ended: this.ended, paused: v.paused || this.held, sound: this.audible() || keyboard });
    if (what === 'back') {
      this.leaveBuilt();
      this.held = false;
      this.play();
    } else if (what === 'replay') this.replay();
    else if (what === 'play') {
      this.held = false;
      this.fresh = false;
      this.play();
    } else if (what === 'sound') Stage.setSound(true);
    else {
      this.held = true;
      this.pause();
    }
    this.refresh();
  }

  /** A chapter in the row: the film jumps to its start and plays on. "How it is built" shows its facts, film paused. */
  seek(j) {
    const s = this.states[j];
    if (!s) return;
    if (j === this.builtIndex) {
      this.enterBuilt();
      return;
    }
    if (!s.clip || !this.video || !this.filmData) return;
    this.leaveBuilt();
    this.held = false;
    this.fresh = false;
    this.ended = false;
    this.root.classList.remove('is-ended');
    this.seekTime(s.at);
    this.play();
  }

  enterBuilt() {
    if (this.built) return;
    this.built = true;
    this.pause();
    this.showState(this.builtIndex);
    this.refresh();
  }

  leaveBuilt() {
    if (!this.built) return;
    this.built = false;
    this.state = -1; // the words follow the film again
    this.refresh();
  }

  // ---- what is shown ----

  /** The meta line, the caption, the row and the layers follow the state. */
  showState(k, immediate = false) {
    if (k === this.state) return;
    const first = this.state < 0;
    this.state = k;
    const s = this.states[k];
    this.root.dataset.state = String(k);
    this.root.classList.toggle('is-title', k === 0);
    this.root.classList.toggle('is-built', k === this.builtIndex && this.built);
    this.cues.forEach((b) => {
      if (Number(b.dataset.cue) === k) {
        b.setAttribute('aria-current', 'true');
        if (!this.ruler?.contains(document.activeElement)) this.rove(b);
      } else b.removeAttribute('aria-current');
    });
    for (const t of this.states) {
      if (!t.layer) continue;
      const on = t.i === k;
      clearTimeout(t.layerTimer);
      if (on) {
        t.layer.hidden = false;
        requestAnimationFrame(() => t.layer.classList.add('is-on'));
      } else if (!t.layer.hidden) {
        t.layer.classList.remove('is-on');
        t.layerTimer = setTimeout(() => (t.layer.hidden = true), this.reduced ? 0 : XF + 50);
      }
    }
    this.setText(s, immediate || first);
  }

  /**
   * The work's name stays; the line under it is the chapter's caption (none in the title, whose film carries its own),
   * and on a phone the meta line names the chapter ("04 / 09  Costumes"). A screen reader hears the caption once, when the
   * chapter changes, never on the first paint.
   */
  setText(s, immediate) {
    const caption = s.number === 0 ? '' : s.caption;
    const write = () => {
      const n = s.number;
      this.noEl.textContent = '';
      if (n > 0) {
        const nums = document.createElement('span');
        nums.className = 'stage__nums';
        nums.innerHTML = `${String(n).padStart(2, '0')} <span class="of">/ ${String(this.count).padStart(2, '0')}</span>`;
        const name = document.createElement('span');
        name.className = 'stage__name';
        name.textContent = s.label;
        this.noEl.append(nums, name);
      }
      writeMarked(this.sentEl, caption);
      this.col.classList.remove('is-changing');
    };
    clearTimeout(this.textTimer);
    // The live region says the chapter, once, as it changes: its name, then its caption (the caption is not drawn on a laptop).
    if (this.sayEl && !immediate && caption) this.sayEl.textContent = `${s.label}: ${plainText(caption)}`;
    if (immediate || this.reduced) {
      write();
      this.fitHeading();
      return;
    }
    this.col.classList.add('is-changing');
    this.textTimer = setTimeout(write, XF / 2);
  }

  /** A heading longer than the column is set smaller, never wrapped. */
  fitHeading() {
    const h = this.headEl;
    h.style.fontSize = '';
    let size = parseFloat(getComputedStyle(h).fontSize);
    for (let n = 0; n < 12 && h.scrollWidth > h.clientWidth + 1 && size > 20; n++) {
      size *= 0.94;
      h.style.fontSize = `${size.toFixed(1)}px`;
    }
  }

  /** The buttons, the labels and the cursor's word say what a press will do now. */
  refresh() {
    const v = this.video;
    if (!this.filmData || !v) return;
    const paused = v.paused || this.held;
    const a = { built: this.built, ended: this.ended, paused, sound: this.audible() };
    const word = cursorWord(a);
    if (this.screen.dataset.cursor !== word) {
      this.screen.dataset.cursor = word;
      window.dispatchEvent(new Event('cursorrefresh'));
    }
    const label = this.built ? 'Back to the film' : this.ended ? (this.fresh ? 'Play film' : 'Replay film') : paused ? 'Play film' : 'Pause film';
    this.hit.setAttribute('aria-label', label);
    this.hit.classList.toggle('is-paused', paused && !this.ended);
    if (this.replayBtn) {
      this.replayBtn.hidden = !(this.ended && !this.built);
      // A control of the film, beside the sound: an icon and a word on a laptop, the icon alone on a phone.
      const word = this.fresh ? 'Play' : 'Replay';
      if (this.replayBtn.dataset.word !== word) {
        this.replayBtn.dataset.word = word;
        this.replayBtn.setAttribute('aria-label', `${word} film`);
        this.replayBtn.innerHTML = `<span class="ctl__icon" aria-hidden="true">${this.fresh ? ICON_PLAY : ICON_REPLAY}</span><span class="ctl__word">${word}</span>`;
      }
    }
    this.root.classList.toggle('is-ended', this.ended);
    this.paintSound();
  }

  paintSound() {
    const b = this.soundBtn;
    if (!b || b.hidden) return;
    // It names what pressing it does: "Sound on" while muted, "Mute" while the music plays.
    const on = this.audible();
    const word = on ? 'Mute' : 'Sound on';
    b.innerHTML = `<span class="ctl__icon" aria-hidden="true">${on ? ICON_ON : ICON_OFF}</span><span class="ctl__word">${word}</span>`;
    b.classList.toggle('is-on', on);
  }

  // ---- every frame ----

  measure() {
    const tall = this.tallQuery.matches;
    if (tall !== this.tall) {
      this.tall = tall;
      this.load();
    }
    this.fitHeading();
  }

  tick() {
    if (!this.filmData || !this.video) {
      if (this.state < 0) this.showState(0, true);
      return;
    }
    const v = this.video;
    let t = v.currentTime || 0;
    if (this.ended && !this.built) t = this.filmData.seconds || v.duration || t;
    if (this.fresh && !this.built) t = this.filmData.seconds || t; // the poster of the last frame
    const k = this.built ? this.builtIndex : filmState(this.states, t);
    this.showState(k);
    const rows = progress(this.states, { t, built: this.built });
    this.cues.forEach((b, n) => {
      const r = rows[Number(b.dataset.cue)];
      if (!r) return;
      const f = Math.round(r.fill * 1000) / 1000;
      if (this.painted[n] !== f) {
        this.painted[n] = f;
        this.fills[n].style.setProperty('--f', String(f));
      }
    });
    const left = this.ended ? '' : `${clock(timeLeft(this.filmData.seconds || v.duration, t))} left`;
    if (left !== this.leftText && this.leftEl) {
      this.leftText = left;
      this.leftEl.textContent = left;
    }
    if (!v.paused && !this.ended && v.ended) this.finish();
  }
}

Stage.all = [];

/**
 * Whether the visitor wants the music: yes by default, for every film of the visit, until they turn it off with the sound
 * control. A film tries to start with sound; where the browser refuses it plays muted, and the first gesture on the page
 * turns the sound on.
 */
Stage.want = true;

/** Turn the sound on or off, with the fade: the film in view comes in over a second, or goes out over half a second. */
Stage.setSound = (on) => {
  Stage.want = on;
  for (const st of Stage.all) {
    const v = st.video;
    if (!v || !st.src || v.paused) continue;
    if (on) {
      if (!v.muted) continue;
      cancelFade(v);
      v.muted = false;
      v.volume = 0;
      fadeVolume(v, 1, FADE_IN);
    } else {
      fadeVolume(v, 0, FADE_OUT, () => {
        v.muted = true; // silent already: the volume stays down, so nothing jumps
      });
    }
  }
  Stage.refreshAll();
};

// The first real gesture anywhere (one the browser counts as activation: not a scroll, not a bare Shift) lets the browser allow sound: a film playing muted only for that reason turns it on. A
// press on the sound control or on the film does its own work (it would otherwise be undone by its own click).
for (const type of ['pointerdown', 'click', 'keydown', 'touchend'])
  addEventListener(
    type,
    (e) => {
      if (!Stage.want || !e.isTrusted || (navigator.userActivation && !navigator.userActivation.hasBeenActive) || (e.target.closest && e.target.closest('[data-sound], [data-toggle]'))) return;
      if (Stage.all.some((st) => st.video && !st.video.paused && st.video.muted)) Stage.setSound(true);
    },
    { capture: true, passive: true },
  );

Stage.refreshAll = () => {
  for (const st of Stage.all) st.refresh();
};

/** A content text's stressed phrases ("[[like this]]") as <em class="mark">, built as nodes (never as HTML). */
function writeMarked(el, text) {
  el.textContent = '';
  String(text || '').split(/(\[\[.+?\]\])/).forEach((part) => {
    if (!part) return;
    const m = /^\[\[(.+)\]\]$/.exec(part);
    if (m) {
      const em = document.createElement('em');
      em.className = 'mark';
      em.textContent = m[1];
      el.append(em);
    } else el.append(part);
  });
}

/** The same text without the markers, for what is read out. */
function plainText(text) {
  return String(text || '').replace(/\[\[(.+?)\]\]/g, '$1');
}
