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
