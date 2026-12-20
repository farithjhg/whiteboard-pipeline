import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeScript, wordLimits, buildPrompt, estimateMinutes } from '../src/scriptwriter.js';
import { makeCfg, fakeOllama, ollamaReply, scriptJson, words } from './helpers.js';

const idea = { source: { title: 'How to survive in the desert', views: 4_000_000, seconds: 300, publishedAt: '2019-05-01T00:00:00Z', query: 'survival' } };
const cfg = () => makeCfg('/x');

test('word limits follow targetMinutes and maxLengthRatio', () => {
  assert.deepEqual(wordLimits({ targetMinutes: 4, wordsPerMinute: 150, maxLengthRatio: 1.15 }), { target: 552, max: 690 });
  assert.deepEqual(wordLimits({ targetMinutes: 1, wordsPerMinute: 150, maxLengthRatio: 1.2 }), { target: 138, max: 180 });
  assert.equal(estimateMinutes(words(300), 150), 2);
});

test('schema-constrained request to the local server', async () => {
  const fetchImpl = fakeOllama([ollamaReply(scriptJson())]);
  const res = await writeScript({ idea, cfg: cfg(), avoidTitles: ['Desert Survival 101'], fetchImpl });
  assert.equal(res.model, 'ollama/gemma4:31b');
  assert.equal(res.usd, undefined);
  assert.deepEqual(res.usage, { input_tokens: 900, output_tokens: 1500 });
  const { url, body } = fetchImpl.calls[0];
  assert.equal(url, 'http://localhost:11434/api/chat');
  assert.equal(body.model, 'gemma4:31b');
  assert.equal(body.stream, false);
  assert.deepEqual(body.format.required, ['title', 'angle', 'script', 'visual_instructions', 'description', 'tags', 'claims_to_verify']);
  assert.equal(body.options.num_ctx, 16384);
  assert.match(body.messages[0].content, /Do not try to recall or reproduce that video/);
  assert.match(body.messages[1].content, /- Desert Survival 101/);
  assert.doesNotMatch(buildPrompt({ idea, cfg: cfg() }), /already has these videos/);
});

test('a long draft is sent back once with the numbers', async () => {
  const fetchImpl = fakeOllama([ollamaReply(scriptJson({ script: words(800) })), ollamaReply(scriptJson({ script: words(540) }))]);
  const res = await writeScript({ idea, cfg: cfg(), fetchImpl });
  assert.equal(res.words, 540);
  assert.match(fetchImpl.calls[1].body.messages[1].content, /it was 800 words; aim for 552 and never exceed 690/);
  assert.deepEqual(res.usage, { input_tokens: 1800, output_tokens: 3000 });
});

test('two long drafts fail', async () => {
  const fetchImpl = fakeOllama([ollamaReply(scriptJson({ script: words(800) })), ollamaReply(scriptJson({ script: words(750) }))]);
  await assert.rejects(writeScript({ idea, cfg: cfg(), fetchImpl }), /still over 690 words/);
});

test('missing model, cut-off replies and a stopped server say what to do', async () => {
  await assert.rejects(
    writeScript({ idea, cfg: cfg(), fetchImpl: fakeOllama([{ status: 404, body: '{"error":"model \\"gemma4:31b\\" not found"}' }]) }),
    /Run: ollama pull gemma4:31b/,
  );
  await assert.rejects(writeScript({ idea, cfg: cfg(), fetchImpl: fakeOllama([ollamaReply(scriptJson(), { done_reason: 'length' })]) }), /context limit/);
  const down = async () => {
    throw new Error('ECONNREFUSED');
  };
  await assert.rejects(writeScript({ idea, cfg: cfg(), fetchImpl: down }), /Is the Ollama app running/);
  await assert.rejects(writeScript({ idea, cfg: cfg(), fetchImpl: fakeOllama([{ body: { message: { content: 'not json' }, done_reason: 'stop' } }]) }), /not JSON/);
});

test('an untold-song idea asks for the true story and no invented details', () => {
  const song = { ...idea, research: { mode: 'untold' } };
  assert.match(buildPrompt({ idea: song, cfg: makeCfg('/x') }), /true story behind that song[\s\S]*Never invent/);
  assert.doesNotMatch(buildPrompt({ idea, cfg: makeCfg('/x') }), /true story behind that song/);
});
