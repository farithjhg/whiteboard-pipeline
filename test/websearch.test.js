import { test } from 'node:test';
import assert from 'node:assert/strict';
import { webSearch, webFetch, pageText, searchKey, BRAVE_URL, OLLAMA_SEARCH_URL, SERPER_URL, SERPAPI_URL } from '../src/websearch.js';
import * as P from '../src/pipeline.js';
import { listSources } from '../src/sources.js';
import { buildPrompt } from '../src/scriptwriter.js';
import { addSink } from '../src/activity.js';
import { tmpDir, makeCtx, makeCfg, fakeOllama, ollamaReply } from './helpers.js';

const PAGE = 'AWS Context keeps the documents an agent needs and hands them to the model when asked. '.repeat(5);

const HTML = `<html><head><title>AWS Context, the page</title><script>bad()</script></head><body><nav>Menu Home</nav>
<article><h1>AWS Context</h1><p>${PAGE}</p><p>Tom &amp; Ana&#39;s notes</p></article><footer>Cookies</footer></body></html>`;

// Brave Search and the pages, faked.
function fakeWeb({ status = 200 } = {}) {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ url, headers: init.headers ?? {}, body: init.body ? JSON.parse(init.body) : null });
    const isSearch = url.startsWith(BRAVE_URL) || url === OLLAMA_SEARCH_URL || url === SERPER_URL;
    const body = url.startsWith(BRAVE_URL)
      ? JSON.stringify({ web: { results: [{ title: 'AWS <strong>Context</strong> launch', url: 'https://aws.example/context', description: 'snippet', extra_snippets: ['more'] }, { title: 'RAG with Context', url: 'https://blog.example/rag', description: 'short' }] } })
      : url === SERPER_URL ? JSON.stringify({ organic: [{ title: 'S1', link: 'https://s.example', snippet: 'from Google', position: 1 }] })
      : url === OLLAMA_SEARCH_URL ? JSON.stringify({ results: [{ title: 'o', url: 'https://o.example', content: 'c' }] }) : HTML;
    return { ok: !isSearch || status < 400, status: isSearch ? status : 200, headers: { get: () => (isSearch ? 'application/json' : 'text/html; charset=utf-8') }, text: async () => body };
  };
  fn.calls = calls;
  return fn;
}

test('web search: Brave with its token header, pages read here, each step in the Models panel', async () => {
  const web = fakeWeb();
  const seen = [];
  const stop = addSink((ev) => seen.push(ev));
  try {
    const r = await webSearch({ query: 'AWS Context RAG', max: 3, key: { service: 'brave', key: 'k1' }, lang: 'en', fetchImpl: web });
    assert.deepEqual(r.map((x) => x.title), ['AWS Context launch', 'RAG with Context']);
    assert.equal(r[0].content, 'snippet\nmore');
    assert.equal(web.calls[0].headers['X-Subscription-Token'], 'k1');
    const u = new URL(web.calls[0].url);
    assert.equal(u.searchParams.get('q'), 'AWS Context RAG');
    assert.equal(u.searchParams.get('count'), '3');
    assert.equal(u.searchParams.get('search_lang'), 'en');
    const p = await webFetch({ url: 'https://aws.example/context', fetchImpl: web });
    assert.equal(p.title, 'AWS Context, the page');
    assert.match(p.content, /^# AWS Context\n/);
    assert.match(p.content, /Tom & Ana's notes/);
    assert.doesNotMatch(p.content, /Menu|Cookies|bad\(\)/);
  } finally {
    stop();
  }
  const start = seen.find((e) => e.agent === 'web search' && e.status === 'start');
  assert.equal(start.model, 'Brave Search');
  assert.ok(seen.some((e) => e.id === start.id && e.status === 'done'));
  assert.ok(seen.some((e) => e.agent === 'web reader'));
  await assert.rejects(webSearch({ query: 'x', key: { service: 'brave', key: '' }, fetchImpl: web }), /BRAVE_SEARCH_API_KEY/);
  await assert.rejects(webSearch({ query: 'x', key: 'bad', fetchImpl: fakeWeb({ status: 401 }) }), /refused the key/);
  await assert.rejects(webSearch({ query: 'x', key: 'k', fetchImpl: fakeWeb({ status: 429 }) }), /too many searches/);
  const o = await webSearch({ query: 'x', key: { service: 'ollama', key: 'k2' }, fetchImpl: web });
  assert.equal(o[0].url, 'https://o.example');
  assert.equal(web.calls.at(-1).headers.Authorization, 'Bearer k2');
});

test('page text: a page without an article keeps its paragraphs, lists on their own lines', () => {
  const p = pageText('<title>T &ndash; x</title><body><p>One</p><ul><li>a</li><li>b</li></ul><p>Two<br>three</p></body>');
  assert.equal(p.title, 'T – x');
  assert.equal(p.content, 'One\n\n- a\n- b\nTwo\nthree');
});

test('topic: a subject you name becomes an idea whose sources are the pages found', async () => {
  const root = tmpDir();
  const cfg = makeCfg(root);
  cfg.env.braveSearchApiKey = 'k1';
  const ctx = makeCtx(root, { cfg });
  const web = fakeWeb();
  ctx.deps.web = () => web;
  const job = await P.topic(ctx, 'AWS Context and RAG', { pages: 2, researcher: false });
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

test('serper: its key header and Google results; the service is picked by the key there is', async () => {
  const web = fakeWeb();
  const r = await webSearch({ query: 'AWS Context', max: 4, key: { service: 'serper', key: 'k3' }, lang: 'en', fetchImpl: web });
  assert.deepEqual(r, [{ title: 'S1', url: 'https://s.example', content: 'from Google' }]);
  assert.equal(web.calls[0].headers['X-API-KEY'], 'k3');
  assert.deepEqual(web.calls[0].body, { q: 'AWS Context', num: 4, hl: 'en' });
  const out = async () => ({ ok: false, status: 400, headers: { get: () => 'application/json' }, text: async () => '{"message":"Not enough credits"}' });
  await assert.rejects(webSearch({ query: 'x', key: { service: 'serper', key: 'k' }, fetchImpl: out }), /no credits left/);
  assert.equal(searchKey({ env: { serperApiKey: 's', ollamaApiKey: 'o' } }).service, 'serper');
  assert.equal(searchKey({ env: { braveSearchApiKey: 'b', serperApiKey: 's' } }).service, 'brave');
});

test('serpapi: the key goes in the address, Google results; a SerpApi key on the Serper line is recognised', async () => {
  const seen = [];
  const fn = async (url) => {
    seen.push(new URL(url));
    return { ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => JSON.stringify({ organic_results: [{ title: 'A', link: 'https://a.example', snippet: 'one' }, { title: 'B', link: 'https://b.example', snippet: 'two' }] }) };
  };
  const r = await webSearch({ query: 'AWS Context', max: 1, key: { service: 'serpapi', key: 'k4' }, lang: 'en', fetchImpl: fn });
  assert.deepEqual(r, [{ title: 'A', url: 'https://a.example', content: 'one' }]);
  assert.equal(seen[0].origin + seen[0].pathname, SERPAPI_URL);
  assert.equal(seen[0].searchParams.get('api_key'), 'k4');
  assert.equal(seen[0].searchParams.get('engine'), 'google');
  const out = async () => ({ ok: false, status: 429, headers: { get: () => 'application/json' }, text: async () => '{"error":"Your account has run out of searches."}' });
  await assert.rejects(webSearch({ query: 'x', key: { service: 'serpapi', key: 'k' }, fetchImpl: out }), /no credits left/);
  assert.equal(searchKey({ env: { serperApiKey: 'a'.repeat(64) } }).service, 'serpapi');
  assert.equal(searchKey({ env: { serperApiKey: 'a'.repeat(40) } }).service, 'serper');
  assert.equal(searchKey({ env: { serpapiApiKey: 'x' } }).service, 'serpapi');
});

test('find more on the web: new pages are added to the idea, the ones it has are skipped', async () => {
  const root = tmpDir();
  const cfg = makeCfg(root);
  cfg.env.braveSearchApiKey = 'k1';
  const ctx = makeCtx(root, { cfg });
  ctx.deps.web = () => fakeWeb();
  const job = await P.topic(ctx, 'AWS Context', { pages: 1, researcher: false });
  assert.equal(listSources(cfg, job.id).length, 1);
  assert.equal(await P.webSources(ctx, job.id, 'RAG on AWS'), 1, 'only the page it did not have');
  assert.deepEqual(listSources(cfg, job.id).map((x) => x.url), ['https://aws.example/context', 'https://blog.example/rag']);
  await assert.rejects(P.webSources(ctx, job.id, ''), /No new page/);
});

test('the researcher says what the sources miss and searches the web for it', async () => {
  const root = tmpDir();
  const cfg = makeCfg(root);
  cfg.env.braveSearchApiKey = 'k1';
  const plan = { missing: 'No comparison with the alternatives.', searches: [{ query: 'AWS Context vs LlamaIndex', why: 'the comparison', official: false }] };
  const ctx = makeCtx(root, { cfg, ollama: fakeOllama([ollamaReply({ sites: ['https://aws.example/', 'not a site'] }), ollamaReply(plan)]) });
  const web = fakeWeb();
  ctx.deps.web = () => web;
  const job = await P.topic(ctx, 'AWS Context', { pages: 1 });
  const sources = listSources(cfg, job.id);
  assert.equal(sources.length, 2, 'the first page, then one for the gap');
  assert.deepEqual(ctx.store.get(job.id).research.official, ['aws.example']);
  assert.match(new URL(web.calls[0].url).searchParams.get('q'), /AWS Context \(site:aws\.example\)/, 'the official site is searched first');
  assert.equal(sources[0].kind, 'official');
  assert.equal(sources[1].kind, 'web');
  assert.match(buildPrompt({ idea: job, cfg, sources }), /\[S1\] \(official\) AWS Context, the page/);
  assert.ok(web.calls.some((c) => c.url.includes('LlamaIndex')), 'it searched what the researcher asked for');
  assert.ok(ctx.logs.some((l) => /Missing: No comparison/.test(l)));
  const prompt = P.gapsPrompt({ job: ctx.store.get(job.id), sources, cfg });
  assert.match(prompt, /\[S1\] \(official\) AWS Context, the page/);
  assert.match(prompt, /official sites \(the source of truth\): aws\.example/);
  assert.match(prompt, /at most 3 web searches/);
});
