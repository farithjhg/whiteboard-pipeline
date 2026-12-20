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

test('channel.json is read next to wbp.config.json and wins over it', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { loadConfig } = await import('../src/config.js');
  const { tmpDir } = await import('./helpers.js');
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'wbp.config.json'), JSON.stringify({ script: { language: 'English', targetMinutes: 6 }, render: { look: 'sketch' } }));
  fs.writeFileSync(path.join(dir, 'channel.json'), JSON.stringify({ name: 'Mi canal', language: 'Spanish', format: 'story', look: 'color', arcs: { song: [{ kind: 'hook', purpose: 'p' }] } }));
  const cfg = loadConfig(dir);
  assert.equal(cfg.script.language, 'Spanish');
  assert.equal(cfg.script.targetMinutes, 6, 'settings the profile does not name are kept');
  assert.equal(cfg.script.format, 'story');
  assert.equal(cfg.render.look, 'color');
  assert.equal(cfg.story.arcs.song.length, 1, 'an arc in channel.json replaces the default one');
  assert.equal(cfg.story.arcs.person.length, 7, 'other arcs stay');
  assert.equal(cfg.channel.name, 'Mi canal');
});
