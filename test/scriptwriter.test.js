import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeScript, wordLimits, buildPrompt } from '../src/scriptwriter.js';
import { makeCfg, fakeAnthropic, claudeMessage, scriptJson, words } from './helpers.js';

const idea = { source: { title: 'How to survive in the desert', views: 4_000_000, seconds: 300, publishedAt: '2019-05-01T00:00:00Z', query: 'survival' } };

test('word limit fits the Golpo length slot, so it never bills the next one', () => {
  assert.deepEqual(wordLimits({ targetMinutes: 4, wordsPerMinute: 150 }), { target: 552, max: 588, slot: 4 });
  assert.equal(wordLimits({ targetMinutes: 5, wordsPerMinute: 150 }).slot, 8);
});

test('a long draft is sent back once with the numbers', async () => {
  const client = fakeAnthropic([claudeMessage(scriptJson({ script: words(700) })), claudeMessage(scriptJson({ script: words(540) }))]);
  const res = await writeScript({ idea, cfg: makeCfg('/x'), avoidTitles: [], client });
  assert.equal(res.words, 540);
  assert.equal(client.calls.length, 2);
  assert.match(client.calls[1].messages[0].content, /it was 700 words; aim for 552 and never exceed 588/);
  assert.deepEqual(res.usage, { input_tokens: 2000, output_tokens: 4000 });
  assert.equal(res.usd, 0.088);
});

test('two long drafts fail rather than bill a longer render', async () => {
  const client = fakeAnthropic([claudeMessage(scriptJson({ script: words(700) })), claudeMessage(scriptJson({ script: words(650) }))]);
  await assert.rejects(writeScript({ idea, cfg: makeCfg('/x'), client }), /still over 588 words/);
});

test('a refusal is reported, not parsed', async () => {
  const client = fakeAnthropic([claudeMessage({}, { stop_reason: 'refusal', content: [], stop_details: { category: 'cyber' } })]);
  await assert.rejects(writeScript({ idea, cfg: makeCfg('/x'), client }), /declined this topic \(cyber\)/);
});

test('request asks for schema output, the safety fallback, and avoids repeats', () => {
  const client = fakeAnthropic([claudeMessage(scriptJson())]);
  return writeScript({ idea, cfg: makeCfg('/x'), avoidTitles: ['Desert Survival 101'], client }).then(() => {
    const r = client.calls[0];
    assert.equal(r.fallbacks, 'default');
    assert.ok(r.betas.includes('server-side-fallback-2026-07-01'));
    assert.equal(r.output_config.effort, 'high');
    assert.match(r.messages[0].content, /- Desert Survival 101/);
    assert.match(r.system, /Do not try to recall or reproduce that video/);
    assert.equal(r.temperature, undefined);
    assert.doesNotMatch(buildPrompt({ idea, cfg: makeCfg('/x') }), /already has these videos/);
  });
});
