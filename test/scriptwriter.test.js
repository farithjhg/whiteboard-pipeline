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

function fakeFetch(replies) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    const r = replies.shift();
    if (!r) throw new Error('fake fetch: no more replies');
    return { ok: (r.status ?? 200) < 400, status: r.status ?? 200, text: async () => (typeof r.body === 'string' ? r.body : JSON.stringify(r.body)) };
  };
  fn.calls = calls;
  return fn;
}

const ollamaReply = (json, over = {}) => ({
  body: { model: 'gemma4:31b', message: { role: 'assistant', content: JSON.stringify(json) }, done: true, done_reason: 'stop', prompt_eval_count: 900, eval_count: 1500, ...over },
});
const ollamaCfg = () => makeCfg('/x', { script: { provider: 'ollama' } });

test('ollama: schema-constrained request to the local server, costs nothing', async () => {
  const fetchImpl = fakeFetch([ollamaReply(scriptJson())]);
  const res = await writeScript({ idea, cfg: ollamaCfg(), avoidTitles: ['Desert Survival 101'], fetchImpl });
  assert.equal(res.usd, 0);
  assert.equal(res.model, 'ollama/gemma4:31b');
  assert.deepEqual(res.usage, { input_tokens: 900, output_tokens: 1500 });
  const { url, body } = fetchImpl.calls[0];
  assert.equal(url, 'http://localhost:11434/api/chat');
  assert.equal(body.model, 'gemma4:31b');
  assert.equal(body.stream, false);
  assert.deepEqual(body.format.required, ['title', 'angle', 'script', 'visual_instructions', 'description', 'tags', 'claims_to_verify']);
  assert.equal(body.options.num_ctx, 16384);
  assert.match(body.messages[0].content, /Do not try to recall or reproduce that video/);
  assert.match(body.messages[1].content, /- Desert Survival 101/);
});

test('ollama: a long draft is sent back once', async () => {
  const fetchImpl = fakeFetch([ollamaReply(scriptJson({ script: words(700) })), ollamaReply(scriptJson({ script: words(540) }))]);
  const res = await writeScript({ idea, cfg: ollamaCfg(), fetchImpl });
  assert.equal(res.words, 540);
  assert.match(fetchImpl.calls[1].body.messages[1].content, /it was 700 words/);
});

test('ollama: missing model and cut-off replies say what to do', async () => {
  await assert.rejects(
    writeScript({ idea, cfg: ollamaCfg(), fetchImpl: fakeFetch([{ status: 404, body: '{"error":"model \\"gemma4:31b\\" not found"}' }]) }),
    /Run: ollama pull gemma4:31b/,
  );
  await assert.rejects(writeScript({ idea, cfg: ollamaCfg(), fetchImpl: fakeFetch([ollamaReply(scriptJson(), { done_reason: 'length' })]) }), /context limit/);
  const down = async () => {
    throw new Error('ECONNREFUSED');
  };
  await assert.rejects(writeScript({ idea, cfg: ollamaCfg(), fetchImpl: down }), /Is the Ollama app running/);
  await assert.rejects(writeScript({ idea, cfg: ollamaCfg(), fetchImpl: fakeFetch([{ body: { message: { content: 'not json' }, done_reason: 'stop' } }]) }), /not JSON/);
});

test('an untold-song idea asks for the true story and no invented details', () => {
  const song = { ...idea, research: { mode: 'untold' } };
  assert.match(buildPrompt({ idea: song, cfg: makeCfg('/x') }), /true story behind that song[\s\S]*Never invent/);
  assert.doesNotMatch(buildPrompt({ idea, cfg: makeCfg('/x') }), /true story behind that song/);
});
