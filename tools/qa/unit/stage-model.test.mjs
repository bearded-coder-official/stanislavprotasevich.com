// node --test tools/qa/unit/
import test from 'node:test';
import assert from 'node:assert/strict';
import { filmState, progress, timeLeft, autoplay, press, cursorWord, PLAY_AT, PAUSE_BELOW } from '../../../web/static/js/stage-model.js';

// title, three chapters, "How it is built". A leftover loopFrom in a delivery is not part of the model: nothing loops.
const S = [
  { clip: true, at: 0, seconds: 3 },
  { clip: true, at: 3, seconds: 2.5 },
  { clip: true, at: 5.5, seconds: 3, loopFrom: 2 }, // ignored
  { clip: true, at: 8.5, seconds: 2 },
  { clip: false },
];
const tones = (r) => r.map((x) => x && x.tone).join(' ');
const fills = (r) => r.map((x) => x && Math.round(x.fill * 100) / 100);

test('the film names a state by its time', () => {
  assert.equal(filmState(S, 0), 0);
  assert.equal(filmState(S, 2.99), 0);
  assert.equal(filmState(S, 3), 1);
  assert.equal(filmState(S, 9), 3);
  assert.equal(filmState(S, 99), 3); // "How it is built" has no clip: the film never names it
});

test('a hidden chapter: the state before it holds through its time', () => {
  const T = [S[0], S[1], { clip: false, at: 5.5 }, S[3], S[4]];
  assert.equal(filmState(T, 6), 1);
});

test('progress, title: every track is empty, and the title has no segment', () => {
  const r = progress(S, { t: 1 });
  assert.equal(r[0], null);
  assert.deepEqual(fills(r), [null, 0, 0, 0, 0]);
  assert.equal(tones(r), ' ahead ahead ahead ahead');
});

test('progress: the fill runs on through the segments from the film time', () => {
  assert.deepEqual(fills(progress(S, { t: 3 })), [null, 0, 0, 0, 0]);
  assert.deepEqual(fills(progress(S, { t: 4.25 })), [null, 0.5, 0, 0, 0]);
  assert.deepEqual(fills(progress(S, { t: 7 })), [null, 1, 0.5, 0, 0]);
  assert.equal(tones(progress(S, { t: 7 })), ' passed current ahead ahead');
  assert.deepEqual(fills(progress(S, { t: 9.5 })), [null, 1, 1, 0.5, 0]);
  let last = -1;
  for (let t = 0; t <= 10.5; t += 0.125) {
    const sum = progress(S, { t }).reduce((a, x) => a + (x ? x.fill : 0), 0);
    assert.ok(sum >= last - 1e-9, `t=${t}`);
    last = sum;
  }
});

test('progress, the end of the film: the last chapter is current and full, every chapter track is full, "How it is built" is not reached', () => {
  const r = progress(S, { t: 10.5 });
  assert.deepEqual(fills(r), [null, 1, 1, 1, 0]);
  assert.equal(tones(r), ' passed passed current ahead');
});

test('progress, "How it is built": every chapter passed and full, its own track full as the current one', () => {
  const r = progress(S, { t: 4, built: true });
  assert.deepEqual(fills(r), [null, 1, 1, 1, 1]);
  assert.equal(tones(r), ' passed passed passed current');
});

test('the readout counts whole seconds down with the clock and is never negative', () => {
  assert.equal(timeLeft(34.2, 0), 34);
  assert.equal(timeLeft(34.2, 8.4), 26);
  assert.equal(timeLeft(34.2, 9), 25);
  assert.equal(timeLeft(34.2, 34.2), 0);
  assert.equal(timeLeft(34.2, 99), 0);
  assert.equal(timeLeft(0, 5), 0);
});

test('the film plays when most of its screen is in the window, and pauses when it has left', () => {
  assert.equal(PLAY_AT, 0.5);
  assert.equal(autoplay({ ratio: 0.5 }), 'play');
  assert.equal(autoplay({ ratio: 1 }), 'play');
  assert.equal(autoplay({ ratio: 0.4 }), 'keep'); // between: whatever it was doing
  assert.equal(autoplay({ ratio: PAUSE_BELOW - 0.01 }), 'pause');
  assert.equal(autoplay({ ratio: 0 }), 'pause');
});

test('a film the visitor paused, a finished film and the facts panel are not started by the scroll', () => {
  assert.equal(autoplay({ ratio: 1, held: true }), 'keep');
  assert.equal(autoplay({ ratio: 1, ended: true }), 'keep');
  assert.equal(autoplay({ ratio: 1, built: true }), 'keep');
  assert.equal(autoplay({ ratio: 0.1, held: true }), 'pause');
});

test('reduced motion: nothing plays by itself', () => {
  for (const ratio of [0, 0.3, 0.6, 1]) assert.equal(autoplay({ ratio, reduced: true }), 'pause');
});

test('a press on the film: back from the facts, replay, sound on while it plays muted, then pause and play', () => {
  assert.equal(press({ built: true }), 'back');
  assert.equal(press({ ended: true }), 'replay');
  assert.equal(press({ paused: true }), 'play');
  assert.equal(press({ paused: true, sound: true }), 'play');
  assert.equal(press({}), 'sound');
  assert.equal(press({ sound: true }), 'pause');
});

test('the cursor says what a press will do: "Sound on" while muted, then "Pause" and "Play"', () => {
  assert.equal(cursorWord({}), 'Sound on');
  assert.equal(cursorWord({ sound: true }), 'Pause');
  assert.equal(cursorWord({ sound: true, paused: true }), 'Play');
  assert.equal(cursorWord({ ended: true }), 'Replay');
  assert.equal(cursorWord({ built: true }), 'Play');
});

import { swipe, neighbour } from '../../../web/static/js/stage-model.js';

test('a swipe acts only when it is clearly horizontal: left is the next chapter, right the previous', () => {
  assert.equal(swipe({ dx: -80, dy: 5 }), 1);
  assert.equal(swipe({ dx: 80, dy: -5 }), -1);
  assert.equal(swipe({ dx: -47, dy: 0 }), 0); // too short
  assert.equal(swipe({ dx: -80, dy: 60 }), 0); // diagonal: it is the page's to scroll
  assert.equal(swipe({ dx: -80, dy: 40 }), 1);
  assert.equal(swipe({ dx: 10, dy: 120 }), 0); // vertical
});

test('a step goes to the neighbouring chapter, and at the ends nothing happens', () => {
  assert.equal(neighbour({ cur: 0, last: 5, dir: 1 }), 1);
  assert.equal(neighbour({ cur: 0, last: 5, dir: -1 }), 0);
  assert.equal(neighbour({ cur: 1, last: 5, dir: -1 }), 0);
  assert.equal(neighbour({ cur: 3, last: 5, dir: 1 }), 4);
  assert.equal(neighbour({ cur: 5, last: 5, dir: 1 }), 0);
  assert.equal(neighbour({ cur: 6, built: true, last: 5, dir: -1 }), 5);
  assert.equal(neighbour({ cur: 6, built: true, last: 5, dir: 1 }), 0);
});
