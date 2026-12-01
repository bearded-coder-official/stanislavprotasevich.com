// The rules of a stage (production/SITE.md "A work is one screen"), as pure functions.
//
// A stage is one window high and plays its whole film by itself, muted, from the start to its last frame. Its
// states are the title (0), one per chapter, and last "How it is built" (a panel of facts over the film, with
// the film paused). Which state a moment of the film is in, how full each segment of the progress row is, how
// much time is left and when the film plays or pauses are decided here; stage.js only carries them out.

/** The state the film is in at time t: the last state with a clip whose chapter has begun (the title before the first). */
export function filmState(states, t) {
  let k = 0;
  for (let i = 0; i < states.length; i++) if (states[i].clip && states[i].at <= t + 1e-3) k = i;
  return k;
}

/**
 * The progress row: one segment per state but the title (the chapters, then "How it is built"), each with a `fill`
 * from 0 to 1 and a `tone`:
 *   passed   behind the current one: a full track, at reduced strength
 *   current  fills in the accent with the film's time and is full when the film rests
 *   ahead    not reached: an empty track
 * Index 0, the title, has no segment (null); in the title every track is empty. `built` makes "How it is built"
 * the current one, with every chapter passed; it has nothing to fill, so it is full.
 */
export function progress(states, { t = 0, built = false }) {
  const k = built ? states.length - 1 : filmState(states, t);
  return states.map((s, i) => {
    if (k < 0 || i > k) return { fill: 0, tone: 'ahead' };
    if (i < k) return { fill: 1, tone: 'passed' };
    const fill = !built && s.clip && s.seconds > 0 ? Math.min(1, Math.max(0, (t - s.at) / s.seconds)) : 1;
    return { fill: fill >= 0.999 ? 1 : fill, tone: 'current' };
  });
}

/** The readout at the right end of the row: whole seconds left, from the same clocks the page shows. */
export function timeLeft(seconds, t) {
  return Math.max(0, Math.floor(seconds || 0) - Math.floor(Math.max(0, t || 0)));
}

/** The film plays once at least this much of its screen is in the window, and pauses when less than PAUSE_BELOW is. */
export const PLAY_AT = 0.5;
export const PAUSE_BELOW = 0.25;

/**
 * What a change of how much of the screen is in the window does to the film: 'play', 'pause' or 'keep'.
 * `held`: the visitor paused it (it stays paused until they play it). `built`: the facts panel is up and the film
 * is paused behind it. `ended`: it played to its last frame and stays there. `reduced`: no motion by itself.
 */
export function autoplay({ ratio, held = false, built = false, ended = false, reduced = false }) {
  if (reduced) return 'pause';
  if (ratio < PAUSE_BELOW) return 'pause';
  if (ratio >= PLAY_AT && !held && !built && !ended) return 'play';
  return 'keep';
}

/**
 * What a press on the film does: it leaves "How it is built", replays a finished film, turns the sound on while the
 * film plays muted (the cursor says "Sound on"), or otherwise pauses and plays.
 */
export function press({ built = false, ended = false, paused = false, sound = false }) {
  if (built) return 'back';
  if (ended) return 'replay';
  if (paused) return 'play';
  return sound ? 'pause' : 'sound';
}

/** The word the cursor shows over the film: what a press there will do. */
export function cursorWord(a) {
  return { back: 'Play', replay: 'Replay', play: 'Play', pause: 'Pause', sound: 'Sound on' }[press(a)];
}

/** A swipe is horizontal enough, and long enough, to act: -1 for the previous chapter (to the right), +1 for the next (to the left), 0 for neither. */
export const SWIPE_MIN = 48;
export function swipe({ dx, dy }) {
  if (Math.abs(dx) < SWIPE_MIN || Math.abs(dx) < 2 * Math.abs(dy)) return 0;
  return dx < 0 ? 1 : -1;
}

/**
 * The chapter a step of `dir` (+1 next, -1 previous) goes to from state `cur`, or 0 for nowhere: at the ends nothing happens
 * (no wrap). From the facts panel (`built`) the previous chapter is the last one, the next is nowhere. `last` is the last chapter.
 */
export function neighbour({ cur, built = false, last, dir }) {
  const to = built ? (dir < 0 ? last : 0) : cur + dir;
  return to >= 1 && to <= last ? to : 0;
}
