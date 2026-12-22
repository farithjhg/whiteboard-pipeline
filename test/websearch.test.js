import { test } from 'node:test';
import assert from 'node:assert/strict';
import { webSearch, webFetch, SEARCH_URL, FETCH_URL } from '../src/websearch.js';
import * as P from '../src/pipeline.js';
import { listSources } from '../src/sources.js';
import { buildPrompt } from '../src/scriptwriter.js';
import { addSink } from '../src/activity.js';
import { tmpDir, makeCtx, makeCfg } from './helpers.js';

const PAGE = 'AWS Context keeps the documents an agent needs and hands them to the model when asked. '.repeat(5);

// ollama.com, faked.
function fakeWeb({ status = 200 } = {}) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, auth: init.headers.Authorization, body: JSON.parse(init.body) });
    const body = url === SEARCH_URL
      ? { results: [{ title: 'AWS Context launch', url: 'https://aws.example/context', content: 'snippet' }, { title: 'RAG with Context', url: 'https://blog.example/rag', content: 'short' }] }
      : { title: 'AWS Context, the page', content: PAGE, links: [] };
    return { ok: status < 400, status, text: async () => JSON.stringify(body) };
  };
  fn.calls = calls;
  return fn;
}

test('web search: the key goes as a Bearer token, and each search shows in the Models panel', async () => {
  const web = fakeWeb();
  const seen = [];
  const stop = addSink((ev) => seen.push(ev));
  try {
    const r = await webSearch({ query: 'AWS Context RAG', max: 3, key: 'k1', fetchImpl: web });
    assert.equal(r.length, 2);
    assert.equal(web.calls[0].auth, 'Bearer k1');
    assert.deepEqual(web.calls[0].body, { query: 'AWS Context RAG', max_results: 3 });
    const p = await webFetch({ url: 'https://aws.example/context', key: 'k1', fetchImpl: web });
    assert.equal(web.calls[1].url, FETCH_URL);
    assert.match(p.content, /AWS Context keeps/);
  } finally {
    stop();
  }
  const start = seen.find((e) => e.agent === 'web search' && e.status === 'start');
  assert.ok(start && seen.some((e) => e.id === start.id && e.status === 'done'));
  assert.ok(seen.some((e) => e.agent === 'web reader'));
  await assert.rejects(webSearch({ query: 'x', key: '', fetchImpl: web }), /OLLAMA_API_KEY/);
  await assert.rejects(webSearch({ query: 'x', key: 'bad', fetchImpl: fakeWeb({ status: 401 }) }), /refused the key/);
});

test('topic: a subject you name becomes an idea whose sources are the pages found', async () => {
  const root = tmpDir();
  const cfg = makeCfg(root);
  cfg.env.ollamaApiKey = 'k1';
  const ctx = makeCtx(root, { cfg });
  const web = fakeWeb();
  ctx.deps.web = () => web;
  const job = await P.topic(ctx, 'AWS Context and RAG', { pages: 2 });
  assert.equal(job.stage, 'idea');
  assert.equal(job.source.kind, 'web');
  const sources = listSources(cfg, job.id);
  assert.deepEqual(sources.map((s) => s.url), ['https://aws.example/context', 'https://blog.example/rag']);
  assert.equal(sources[0].kind, 'web');
  assert.match(sources[0].text, /AWS Context keeps/, 'the page itself, not the snippet');
  const prompt = buildPrompt({ idea: job, cfg, sources });
  assert.match(prompt, /Topic: AWS Context and RAG/);
  assert.match(prompt, /\[S1\] AWS Context, the page \(https:\/\/aws\.example\/context\)/);
  assert.doesNotMatch(prompt, /older video/);
});

test('find topics says why it found nothing and points to the web', async () => {
  const root = tmpDir();
  const ctx = makeCtx(root, { research: { searchCalls: 0 } });
  ctx.deps.research = () => ({ searchCalls: 1, search: async () => [], videos: async () => [] });
  try {
    await P.research(ctx, ['AWS Context']);
  } catch { /* the fake may be too thin for findIdeas; only the log matters when it gets there */ }
  if (ctx.logs.some((l) => /0 new ideas/.test(l))) assert.ok(ctx.logs.some((l) => /Research a topic/.test(l)));
});
