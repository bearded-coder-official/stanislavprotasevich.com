// An impatient visitor: clicks everything twice, flings the wheel through every stage and back,
// opens links with a hash, tabs through the whole page. Not a pass/fail suite: it prints what it
// saw (console messages, requests made twice, focus that lands off screen, stages left in a bad
// state) so a person can judge.
//
//   BASE=http://127.0.0.1:8233 node tools/qa/explore.mjs

import { readFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Browser, sleep } from './browser.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const BASE = process.env.BASE || 'http://127.0.0.1:8233';
const HELPER = readFileSync(join(root, 'tools/qa/page-helper.js'), 'utf8');
const WORKS = ['performer', 'venue', 'search', 'streemim'];
const notes = [];
const note = (s) => {
  notes.push(s);
  console.log('  ' + s);
};

const b = await Browser.launch();

async function open(path, opts = {}) {
  const p = await b.page({ width: 1440, height: 900, ...opts, init: HELPER });
  await b.send('Target.activateTarget', { targetId: p.targetId });
  await p.goto(BASE + path, { settle: 600 });
  return p;
}

/** Every stage that is on screen: its state, whether its picture matches it, and what plays. */
async function stages(p) {
  return p.eval(`[${WORKS.map((w) => `'${w}'`).join(',')}].map((id) => {
      const s = __qa.stage(id); const r = document.getElementById(id).querySelector('.screen').getBoundingClientRect();
      return { id, state: s.state, filming: s.filming, inView: r.bottom > 0 && r.top < innerHeight, playing: s.vids.filter((v) => !v.paused).map((v) => v.name) };
    })`);
}

function report(p, label) {
  const errs = p.errors().filter((e) => !/willReadFrequently/.test(e.text));
  if (errs.length) note(`${label}: console: ${JSON.stringify(errs.slice(0, 5))}`);
  const seen = {};
  for (const r of p.requests) {
    if (!/\/media\//.test(r.url) || r.range) continue;
    seen[r.url] = (seen[r.url] || 0) + 1;
  }
  for (const [u, n] of Object.entries(seen)) if (n > 1) note(`${label}: ${u.split('/media/')[1]} requested ${n} times without a range`);
}

// 1. Click everything twice
{
  console.log('click everything twice');
  const p = await open('/for/eyeline');
  for (const sel of ['.bar [data-nav="work"]', '.bar [data-nav="fit"]', '.bar [data-nav="letter"]', '.bar [data-nav="contact"]', '.bar__name']) {
    const c = await p.eval(`(() => { const r = document.querySelector('${sel}').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    await p.click(c.x, c.y);
    await sleep(80);
    await p.click(c.x, c.y);
    await sleep(1600);
    const y = await p.y;
    const id = sel.includes('data-nav') ? sel.match(/"(\w+)"/)[1] : 'top';
    const want = await p.eval(`Math.min(document.getElementById('${id}').getBoundingClientRect().top + scrollY, document.documentElement.scrollHeight - innerHeight)`);
    if (Math.abs(y - want) > 3) note(`double click on ${sel} ends at ${y}, the target is at ${want}`);
  }
  for (const w of WORKS) {
    const y = await p.eval(`__qa.target('${w}', 2)`);
    await p.eval(`scrollTo(0, ${y})`);
    await sleep(800);
    const c = await p.eval(`(() => { const r = document.querySelector('#${w} .screen').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    const t0 = await p.eval(`__qa.stage('${w}')`);
    await p.click(c.x, c.y);
    await sleep(60);
    await p.click(c.x, c.y); // a double click: play, then pause
    await sleep(800);
    const s = await p.eval(`__qa.stage('${w}')`);
    if (s.state !== t0.state) note(`${w}: a double click on the picture moved the stage from ${t0.state} to ${s.state}`);
    if (s.filming && !s.film.paused) note(`${w}: after a double click the film plays (expected: paused)`);
    // the ruler, twice
    const cue = await p.eval(`(() => { const r = document.querySelector('#${w} [data-cue="4"]').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    await p.click(cue.x, cue.y);
    await sleep(100);
    await p.click(cue.x, cue.y);
    await sleep(1500);
    const s2 = await p.eval(`__qa.stage('${w}')`);
    if (s2.state !== 4) note(`${w}: a double click on ruler item 4 left the stage at ${s2.state}`);
    await p.key('Escape');
  }
  report(p, 'click twice');
  await p.close();
}

// 2. Fling the wheel through every stage and back
{
  console.log('fling the wheel down and up');
  const p = await open('/for/eyeline');
  await p.move(700, 450);
  for (let i = 0; i < 300; i++) {
    await p.wheel(i % 7 === 0 ? 400 : 60);
    if (i % 10 === 0) await sleep(30);
  }
  await sleep(1500);
  for (let i = 0; i < 300; i++) {
    await p.wheel(i % 9 === 0 ? -500 : -70);
    if (i % 10 === 0) await sleep(30);
  }
  await sleep(1500);
  // and stop in the middle of a stage, quickly back and forth
  const y = await p.eval(`__qa.target('venue', 3)`);
  await p.eval(`scrollTo(0, ${y})`);
  await sleep(300);
  for (let i = 0; i < 12; i++) {
    await p.wheel(i % 2 ? -900 : 900);
    await sleep(120);
  }
  await sleep(2500);
  const st = await stages(p);
  for (const s of st) if (!s.inView && s.playing.length) note(`after the fling, ${s.id} is out of view but plays ${s.playing}`);
  const v = st.find((s) => s.id === 'venue');
  const layers = await p.eval(`document.querySelectorAll('#venue .screen__media video').length`);
  note(`after the fling: venue state ${v.state}, ${layers} video elements in venue, playing ${v.playing}`);
  report(p, 'fling');
  await p.close();
}

// 3. Open with a hash
{
  console.log('open with a hash');
  for (const h of ['venue', 'venue-crew', 'search-built', 'fit', 'contact', 'answers', 'nothing-here']) {
    const p = await open(`/for/eyeline#${h}`);
    await sleep(500);
    const r = await p.eval(`(() => { const el = document.getElementById('${h}'); return { y: scrollY, el: !!el }; })()`);
    const st = await stages(p);
    const inView = st.filter((s) => s.inView).map((s) => `${s.id}:${s.state}`);
    note(`#${h}: page at ${r.y}${inView.length ? ', stage ' + inView.join(' ') : ''}`);
    report(p, `#${h}`);
    await p.close();
  }
}

// 4. Tab through the whole page
{
  console.log('tab through the page');
  const p = await open('/for/eyeline');
  const seen = [];
  for (let i = 0; i < 80; i++) {
    await p.key('Tab');
    await sleep(380);
    const f = await p.eval(`(() => {
      const e = document.activeElement; if (!e || e === document.body) return null;
      const r = e.getBoundingClientRect(); const cs = getComputedStyle(e);
      return { tag: e.tagName, text: (e.textContent || e.id || '').trim().slice(0, 24), top: Math.round(r.top), bottom: Math.round(r.bottom), h: innerHeight, ring: cs.outlineStyle !== 'none' || e.matches('input, textarea'), y: scrollY };
    })()`);
    if (!f) break;
    seen.push(f);
    if (f.bottom < 0 || f.top > f.h) note(`focus on "${f.text}" (${f.tag}) is off screen (${f.top}..${f.bottom})`);
    if (!f.ring) note(`focus on "${f.text}" (${f.tag}) shows no ring`);
    if (seen.length > 3 && seen[seen.length - 1].text === seen[0].text) break;
  }
  note(`tab order (${seen.length}): ${seen.map((f) => f.text).join(' | ')}`);
  report(p, 'tab');
  await p.close();
}

await b.close();
console.log(`\n${notes.length} notes`);
