// Runs the interaction suite against a fresh server: `make qa`.
//
// Makes media-qa/ if it is missing, starts bin/site on the first free port above 8200 with
// -media media-qa and a throwaway data directory (the form's test messages go there), runs
// tools/qa/suite.mjs and the stage's unit tests, and stops the server.
//
//   node tools/qa/run.mjs [scenario-name-filter ...]

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, mkdirSync, mkdtempSync, openSync, readdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

const free = (port) =>
  new Promise((res) => {
    const s = createServer();
    s.once('error', () => res(false));
    s.listen(port, '127.0.0.1', () => s.close(() => res(true)));
  });

// The synthetic films follow content/en/site.json: remade when a work's chapter ids no longer match theirs.
function stale() {
  if (!existsSync(join(root, 'media-qa/palette.json'))) return true;
  const site = JSON.parse(readFileSync(join(root, 'content/en/site.json'), 'utf8'));
  for (const p of site.projects) {
    const f = join(root, 'media-qa', p.id, 'chapters.json');
    if (!existsSync(f)) continue;
    const have = JSON.parse(readFileSync(f, 'utf8')).map((c) => c.id).filter((i) => i !== 'title').join();
    if (have !== p.chapters.map((c) => c.id).join()) return true;
  }
  return false;
}
if (stale()) {
  console.log('making media-qa/ ...');
  const r = spawnSync(process.execPath, [join(root, 'tools/qa/media.mjs')], { stdio: 'inherit' });
  if (r.status) process.exit(r.status);
}

let port = 8201;
while (!(await free(port))) port++;
const data = mkdtempSync(join(tmpdir(), 'sprime-qa-data-'));
mkdirSync(join(root, 'qa-out'), { recursive: true });
const log = openSync(join(root, 'qa-out/server.log'), 'w');
const server = spawn(join(root, 'bin/site'), ['-addr', `127.0.0.1:${port}`, '-media', join(root, 'media-qa'), '-content', join(root, 'content'), '-data', data], {
  cwd: root,
  stdio: ['ignore', log, log],
});
const base = `http://127.0.0.1:${port}`;
let up = false;
for (let i = 0; i < 50 && !up; i++) {
  try {
    up = (await fetch(base + '/healthz')).ok;
  } catch {
    await sleep(100);
  }
}
if (!up) {
  server.kill();
  console.error('the server did not start');
  process.exit(2);
}
console.log(`server on ${base} (media-qa, data in ${data})\n`);

const unitFiles = readdirSync(join(root, 'tools/qa/unit')).filter((f) => f.endsWith('.test.mjs')).map((f) => join(root, 'tools/qa/unit', f));
const unit = spawnSync(process.execPath, ['--test', ...unitFiles], { stdio: 'inherit' });
const suite = spawnSync(process.execPath, [join(root, 'tools/qa/suite.mjs'), ...process.argv.slice(2)], {
  stdio: 'inherit',
  env: { ...process.env, BASE: base },
});
server.kill();
rmSync(data, { recursive: true, force: true });
process.exit(unit.status || suite.status || 0);
