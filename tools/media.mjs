// Copies finished clips from production/out/<work>/ into media/<work>/.
// Only the works named in content/en/site.json, and only .mp4, .jpg and chapters.json:
// the old `line` and `proof` folders are never touched.
//
//   node tools/media.mjs

import { readFileSync, readdirSync, mkdirSync, copyFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const site = JSON.parse(readFileSync(join(root, 'content/en/site.json'), 'utf8'));
let n = 0;
for (const p of site.projects) {
  const from = join(root, 'production/out', p.id);
  if (!existsSync(from)) {
    console.log(`${p.id}: nothing in production/out yet`);
    continue;
  }
  const to = join(root, 'media', p.id);
  mkdirSync(to, { recursive: true });
  for (const f of readdirSync(from)) {
    if (!/\.(mp4|jpg)$/.test(f) && f !== 'chapters.json') continue;
    copyFileSync(join(from, f), join(to, f));
    n++;
  }
}
console.log(`${n} files copied to media/`);
