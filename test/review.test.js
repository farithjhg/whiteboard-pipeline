import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toMarkdown, fromMarkdown } from '../src/review.js';
import { scriptJson } from './helpers.js';

const job = { id: 'v1', source: { title: 'Old hit', views: 2_000_000, id: 'abc' }, script: scriptJson() };

test('script.md round-trips, with every claim unticked', () => {
  const back = fromMarkdown(toMarkdown(job));
  const { unchecked, ...script } = back;
  assert.deepEqual(script, job.script);
  assert.deepEqual(unchecked, job.script.claims_to_verify);
});

test('edits and ticks are read back; comments are ignored', () => {
  const md = toMarkdown(job)
    .replace('# Why Your Body Shivers in the Cold', '# Why We Shiver')
    .replace('- [ ] Shivering', '- [x] Shivering')
    .replace('## Tags\ncold, shivering, thermoregulation', '## Tags\ncold,  body heat ,');
  const back = fromMarkdown(md);
  assert.equal(back.title, 'Why We Shiver');
  assert.deepEqual(back.tags, ['cold', 'body heat']);
  assert.deepEqual(back.unchecked, ['The hypothalamus sets the body temperature target']);
});

test('a missing section is an error, not an empty field', () => {
  assert.throws(() => fromMarkdown(toMarkdown(job).replace('## Script', '## Scrpt')), /missing the "## Script"/);
});

// ---- "## Opening": a short, credited quote of the song ----
import fs from 'node:fs';
import path from 'node:path';
import { parseOpening, openingProblems } from '../src/review.js';
import * as P from '../src/pipeline.js';
import { Store } from '../src/store.js';
import { tmpDir, makeCfg } from './helpers.js';

const song = { ...job, source: { ...job.source, title: 'Una Hoja En Blanco, Omar Geles & Esmeralda Orozco, Video Letra - Sentir Vallenato' }, research: { mode: 'untold' } };

test('an untold-song script gets an Opening template with the song filled in and no verse', () => {
  const md = toMarkdown(song);
  assert.match(md, /## Opening\n<!--[^]*?-->\nSong: Una Hoja En Blanco\nComposer: \n> \n\n## Script/);
  assert.deepEqual(fromMarkdown(md).opening, { song: 'Una Hoja En Blanco', composer: '', verse: [] });
  assert.ok(!toMarkdown(job).includes('## Opening'), 'other scripts have none');
  assert.equal(fromMarkdown(toMarkdown(job)).opening, undefined);
});

test('the opening is read from "> " lines and checked as a short credited quote', () => {
  const o = parseOpening('Song: Una hoja en blanco\nComposer: Wilfran Castillo\n> primera línea\n>segunda línea\n');
  assert.deepEqual(o, { song: 'Una hoja en blanco', composer: 'Wilfran Castillo', verse: ['primera línea', 'segunda línea'] });
  assert.deepEqual(openingProblems(o), []);
  assert.deepEqual(openingProblems({ ...o, verse: [] }), [], 'no verse, no opening, nothing to check');
  assert.match(openingProblems({ ...o, verse: ['a', 'b', 'c'] }).join(), /3 lines/);
  assert.match(openingProblems({ ...o, verse: [Array(31).fill('w').join(' ')] }).join(), /31 words/);
  assert.match(openingProblems({ ...o, composer: '' }).join(), /Composer/);
});

test('approve refuses an opening that quotes too much or has no composer', () => {
  const root = tmpDir();
  const cfg = makeCfg(root);
  const store = new Store(cfg.paths.data);
  let j = store.create({ source: song.source, research: song.research });
  j = store.update(j.id, { stage: 'scripted', script: scriptJson({ claims_to_verify: [] }) });
  const file = path.join(cfg.paths.output, j.id, 'script.md');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const ctx = { cfg, store, now: () => Date.now(), log: () => {} };
  const write = (opening) => fs.writeFileSync(file, toMarkdown({ ...j, script: j.script }).replace(/## Opening[^]*?\n\n## Script/, `## Opening\n${opening}\n\n## Script`));
  write('Song: Una hoja en blanco\nComposer:\n> una\n> dos');
  assert.throws(() => P.approve(ctx, j.id), /needs "Composer:"/);
  write('Song: Una hoja en blanco\nComposer: Wilfran Castillo\n> una\n> dos\n> tres');
  assert.throws(() => P.approve(ctx, j.id), /3 lines/);
  write('Song: Una hoja en blanco\nComposer: Wilfran Castillo\n> una\n> dos');
  assert.deepEqual(P.approve(ctx, j.id).script.opening, { song: 'Una hoja en blanco', composer: 'Wilfran Castillo', verse: ['una', 'dos'] });
});
