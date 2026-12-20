import { test } from 'node:test';
import assert from 'node:assert/strict';
import { retiredSettings, DEFAULTS } from '../src/config.js';

test('a config that still asks for Claude or Golpo is called out', () => {
  assert.deepEqual(retiredSettings({ script: { provider: 'ollama' }, render: { engine: 'local' } }), []);
  const notes = retiredSettings({ golpo: { engine: 'golpo_sketch' }, script: { provider: 'claude' }, render: { engine: 'golpo' } });
  assert.equal(notes.length, 3);
  assert.match(notes.join('\n'), /"golpo" section is ignored/);
  assert.match(notes.join('\n'), /script.provider "claude" is no longer supported/);
});

test('defaults name no paid service', () => {
  const text = JSON.stringify(DEFAULTS);
  assert.doesNotMatch(text, /golpo|claude|anthropic/i);
});
