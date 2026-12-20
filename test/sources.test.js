import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as P from '../src/pipeline.js';
import { listSources, addSource, removeSource, fitSources, sourceBudget } from '../src/sources.js';
import { briefSchema, briefPrompt, briefToMarkdown, briefFromMarkdown } from '../src/brief.js';
import { fits, findArticle, getArticle, contextWords } from '../src/wikipedia.js';
import { channelSettings } from '../src/config.js';
import { tmpDir, makeCtx, makeCfg, fakeOllama, ollamaReply, fakeYouTubeResearch } from './helpers.js';

// Everything here is made up: no real song, artist or article.
const PASSAGE = 'Entrevista inventada para la prueba. El compositor cuenta que escribió la canción una noche de lluvia, en el patio de su casa.';

test('sources: add, list, refuse bad input, remove; ids keep counting', () => {
  const cfg = makeCfg(tmpDir());
  assert.deepEqual(listSources(cfg, 'v1'), []);
  const s1 = addSource(cfg, 'v1', { label: 'Entrevista, 1998', url: 'https://example.org/a', text: PASSAGE, now: Date.parse('2026-12-20T00:00:00Z') });
  assert.equal(s1.id, 'S1');
  addSource(cfg, 'v1', { label: 'Notas del disco', text: `${PASSAGE} Segunda parte.` });
  const list = listSources(cfg, 'v1');
  assert.deepEqual(list.map((s) => [s.id, s.label, s.url, s.kind]), [['S1', 'Entrevista, 1998', 'https://example.org/a', 'pasted'], ['S2', 'Notas del disco', '', 'pasted']]);
  assert.equal(list[0].text, PASSAGE);
  assert.equal(list[0].added, '2026-12-20T00:00:00.000Z');
  assert.throws(() => addSource(cfg, 'v1', { label: 'x', text: 'corto' }), /too short/);
  assert.throws(() => addSource(cfg, 'v1', { label: ' ', text: PASSAGE }), /Say what the source is/);
  assert.throws(() => addSource(cfg, 'v1', { label: 'x', url: 'ftp://a', text: PASSAGE }), /http/);
  assert.throws(() => addSource(cfg, 'v1', { label: 'x', url: 'https://example.org/a', text: PASSAGE }), /a source already \(S1\)/);
  removeSource(cfg, 'v1', 'S1');
  assert.throws(() => removeSource(cfg, 'v1', 'S1'), /no source S1/);
  assert.throws(() => removeSource(cfg, 'v1', '../x'), /looks like S1/);
  assert.equal(addSource(cfg, 'v1', { label: 'Otra', text: PASSAGE }).id, 'S3', 'a removed id is not given again');
});

test('sources are fitted to the model context: short ones whole, long ones cut and marked', () => {
  const short = { id: 'S1', text: 'a'.repeat(1000) };
  const long = { id: 'S2', text: 'palabra '.repeat(2000) };
  const out = fitSources([long, short], 4000);
  assert.equal(out.find((s) => s.id === 'S1').text.length, 1000);
  const cut = out.find((s) => s.id === 'S2');
  assert.ok(cut.cut && cut.text.endsWith(' […]') && cut.text.length <= 3010);
  assert.equal(sourceBudget({ ollamaNumCtx: 16384 }), (16384 - 6000) * 3);
  assert.equal(sourceBudget({ ollamaNumCtx: 4096 }), 4000);
});

test('a brief from sources: the model cites them, unknown ids become memory, brief.md says which is which', async () => {
  const sources = [{ id: 'S1', label: 'Entrevista, 1998', url: 'https://example.org/a', text: PASSAGE }];
  assert.deepEqual(briefSchema(sources).properties.facts.items.properties.source.enum, ['S1', 'memory']);
  assert.ok(!briefSchema([]).properties.facts.items.properties.source, 'no sources, no source field');
  const cfg = makeCfg('/x', { script: { format: 'story', language: 'Spanish' } });
  assert.match(briefPrompt({ idea: { source: { title: 'T' } }, cfg, sources }), /\[S1\] Entrevista, 1998 \(https:\/\/example.org\/a\)\nEntrevista inventada/);

  const b = {
    subject: 'Una canción', summary: 's', open_questions: [],
    facts: [
      { text: 'La escribió una noche de lluvia', confidence: 'high', disputed: false, source: 'S1' },
      { text: 'Se grabó en un año dado', confidence: 'medium', disputed: false, source: 'memory', where_to_check: 'créditos' },
    ],
  };
  const md = briefToMarkdown({ id: 'v1' }, b, sources);
  assert.match(md, /F1 · La escribió una noche de lluvia — source: S1 · Entrevista, 1998/);
  assert.match(md, /F2 · Se grabó en un año dado \(medium confidence; from the model's memory; check: créditos\) — source: \s*$/m);
  assert.match(md, /## Sources\n- S1 · Entrevista, 1998 — https:\/\/example.org\/a \(output\/v1\/sources\/S1.md\)/);
  const parsed = briefFromMarkdown(md);
  assert.equal(parsed.facts.length, 2, 'the sources list is not read as facts');
  assert.equal(parsed.facts[0].source, 'S1 · Entrevista, 1998');
});

function storyCtx(root, replies) {
  const cfg = makeCfg(root, { script: { format: 'story', language: 'Spanish' } });
  const ollama = fakeOllama(replies);
  const ctx = makeCtx(root, { cfg, ollama });
  const idea = ctx.store.create({
    source: { id: 'song1', title: 'Canción Inventada, Artista Inventado - Video Letra', views: 9_000_000, seconds: 240, publishedAt: '2015-01-01T00:00:00Z', query: 'vallenato' },
    research: { score: 2, mode: 'untold', niche: 'default' },
  });
  return { ctx, idea, ollama };
}

const fact = (text, source) => ({ text, confidence: 'high', disputed: false, source });

test('wbp brief: from the idea\'s sources; --again keeps the old brief and its ticks', async () => {
  const root = tmpDir();
  const { ctx, idea, ollama } = storyCtx(root, [
    ollamaReply({ subject: 'S', summary: '', open_questions: [], facts: [fact('Uno', 'S1'), fact('Dos', 'S7')] }),
    ollamaReply({ subject: 'S', summary: '', open_questions: [], facts: [fact('Uno otra vez', 'S1')] }),
  ]);
  addSource(ctx.cfg, idea.id, { label: 'Entrevista', text: PASSAGE });
  const [job] = await P.brief(ctx, { ids: [idea.id] });
  assert.equal(job.briefMeta.fromSources, 1, 'S7 does not exist, so that fact counts as memory');
  assert.equal(ollama.calls[0].body.format.properties.facts.items.properties.source.enum.join(), 'S1,memory');
  assert.match(ollama.calls[0].body.messages.at(-1).content, /\[S1\] Entrevista\nEntrevista inventada/);
  const file = path.join(root, 'output', idea.id, 'brief.md');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('- [ ] F1', '- [x] F1'));

  await assert.rejects(P.brief(ctx, { ids: [idea.id] }), /has a brief already.*--again/);
  await P.brief(ctx, { ids: [idea.id], again: true });
  assert.match(fs.readFileSync(file.replace('.md', '.prev.md'), 'utf8'), /- \[x\] F1 · Uno/);
  assert.match(fs.readFileSync(file, 'utf8'), /F1 · Uno otra vez/);
  assert.equal(ctx.store.get(idea.id).stage, 'briefed');
});

// A stand-in for the MediaWiki API with made-up articles.
function fakeWiki(articles) {
  const calls = [];
  const fn = async (url) => {
    const u = new URL(url);
    calls.push(u);
    const p = Object.fromEntries(u.searchParams);
    let body;
    if (p.list === 'search') {
      const words = p.srsearch.toLowerCase().split(' ');
      body = { query: { search: articles.filter((a) => words.some((w) => a.title.toLowerCase().includes(w))).map((a) => ({ title: a.title })) } };
    } else {
      const a = articles.find((x) => x.title === p.titles || x.redirect === p.titles);
      body = { query: { pages: [a ? { title: a.title, fullurl: `https://${u.hostname}/wiki/${a.title.replace(/ /g, '_')}`, extract: a.text } : { title: p.titles, missing: true }] } };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  fn.calls = calls;
  return fn;
}

const RIGHT = { title: 'Canción Inventada (canción)', text: `Canción Inventada es un tema de vallenato compuesto por Artista Inventado. ${PASSAGE}` };
const WRONG = { title: 'Canción Inventada (película)', text: 'Una película de drama sobre una familia que viaja a la costa.' };
const NICHE = { name: 'song stories', queries: ['vallenato clásico'] };

test('Wikipedia: the article about the song is taken; one that only shares its name is not', async () => {
  const parts = ['cancion inventada', 'artista inventado'];
  assert.ok(fits(RIGHT, parts, []), 'the title is the song and the text names the artist');
  assert.ok(!fits(WRONG, parts, contextWords(NICHE)), 'same name, nothing about the artist or vallenato');
  assert.ok(fits({ title: 'Canción Inventada', text: 'Un clásico del vallenato.' }, parts, contextWords(NICHE)), 'a niche word is enough');
  assert.ok(!fits({ title: 'Inventada', text: 'Artista Inventado y el vallenato' }, parts, ['vallenato']), 'a one-word title is not the song');

  const wiki = fakeWiki([WRONG, RIGHT]);
  const a = await findArticle({ fetchImpl: wiki, lang: 'es', title: 'Canción Inventada, Artista Inventado - Video Letra', mode: 'untold', niche: NICHE });
  assert.equal(a.title, RIGHT.title);
  assert.equal(a.url, 'https://es.wikipedia.org/wiki/Canción_Inventada_(canción)');
  assert.equal(wiki.calls[0].hostname, 'es.wikipedia.org');
  assert.equal(await findArticle({ fetchImpl: fakeWiki([WRONG]), lang: 'es', title: 'Canción Inventada, Artista Inventado', mode: 'untold', niche: NICHE }), null);
  assert.equal(await getArticle({ fetchImpl: wiki, lang: 'es', title: 'No existe' }), null);
  await assert.rejects(getArticle({ fetchImpl: wiki, lang: 'evil.com/x', title: 'a' }), /not a Wikipedia language code/);
});

test('research with Wikipedia on: each new idea gets its article as S1, or is left undocumented', async () => {
  const root = tmpDir();
  const cfg = makeCfg(root, { niche: { queries: ['vallenato clásico'], mode: 'untold', minViews: 1000 } });
  cfg.sources.wikipedia = 'es';
  const research = fakeYouTubeResearch({ old: [
    { id: 'a', title: 'Canción Inventada, Artista Inventado - Video Letra', channelTitle: 'c', views: 9_000_000, seconds: 240, publishedAt: '2015-01-01T00:00:00Z' },
    { id: 'b', title: 'Otra Canción Sin Artículo, Nadie', channelTitle: 'c', views: 8_000_000, seconds: 240, publishedAt: '2015-01-01T00:00:00Z' },
  ] });
  const ctx = makeCtx(root, { cfg, research, now: Date.parse('2026-12-20T00:00:00Z') });
  ctx.deps.wikiFetch = () => fakeWiki([RIGHT]);
  const jobs = await P.research(ctx, undefined);
  const doc = jobs.find((j) => j.source.id === 'a');
  assert.equal(doc.research.documented.title, RIGHT.title);
  assert.deepEqual(listSources(cfg, doc.id).map((s) => [s.id, s.kind, s.label]), [['S1', 'wikipedia', 'Wikipedia (es): Canción Inventada (canción)']]);
  const bare = jobs.find((j) => j.source.id === 'b');
  assert.equal(bare.research.documented, undefined);
  assert.deepEqual(listSources(cfg, bare.id), []);
  assert.ok(ctx.logs.some((l) => /Wikipedia \(es\): an article for 1 of 2/.test(l)));

  // Wikipedia down: the ideas are still kept.
  const root2 = tmpDir();
  const cfg2 = makeCfg(root2, { niche: cfg.niche });
  cfg2.sources.wikipedia = 'es';
  const ctx2 = makeCtx(root2, { cfg: cfg2, research: fakeYouTubeResearch({ old: [{ id: 'c', title: 'Canción Inventada, Artista Inventado', channelTitle: 'c', views: 9_000_000, seconds: 240, publishedAt: '2015-01-01T00:00:00Z' }] }) });
  ctx2.deps.wikiFetch = () => async () => { throw new Error('offline'); };
  const kept = await P.research(ctx2, undefined);
  assert.equal(kept.length, 1);
  assert.ok(ctx2.logs.some((l) => /Could not reach es.wikipedia.org \(offline\); the ideas are kept/.test(l)));
});

test('a person names the article when the lookup cannot be sure', async () => {
  const root = tmpDir();
  const { ctx, idea } = storyCtx(root, []);
  ctx.cfg.sources.wikipedia = 'es';
  ctx.deps.wikiFetch = () => fakeWiki([{ ...WRONG, title: 'Un Título Exacto', text: 'Un artículo cualquiera, lo bastante largo para ser fuente.' }]);
  const r = await P.wikipediaSource(ctx, idea, { title: 'Un Título Exacto' });
  assert.equal(r.source.id, 'S1');
  assert.equal(ctx.store.get(idea.id).research.documented.source, 'S1');
  await assert.rejects(P.wikipediaSource(ctx, idea, { title: 'No existe' }), /No article "No existe" on es.wikipedia.org/);
});

test('channel.json "wikipedia": true uses the channel language', () => {
  assert.equal(channelSettings({ languageCode: 'es', wikipedia: true }).sources.wikipedia, 'es');
  assert.equal(channelSettings({ wikipedia: 'pt' }).sources.wikipedia, 'pt');
  assert.equal(channelSettings({ languageCode: 'es' }).sources.wikipedia, undefined);
});
