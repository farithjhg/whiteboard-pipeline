import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as P from '../src/pipeline.js';
import { nicheList, pickNiche, nicheReport, exploreNiches, adoptNiche } from '../src/niches.js';
import { subjectKey, sameSubject } from '../src/research.js';
import { arcFor } from '../src/scriptwriter.js';
import { tmpDir, makeCtx, makeCfg, fakeOllama, ollamaReply, fakeYouTubeResearch } from './helpers.js';

const NOW = Date.parse('2026-12-20T12:00:00Z');
const vid = (id, title, views, over = {}) => ({ id, title, channelTitle: 'c', views, seconds: 240, publishedAt: '2019-05-01T00:00:00Z', ...over });

test('niches: from channel.json, checked; the old single "niche" still works as "default"', () => {
  const cfg = makeCfg('/x', { niche: { queries: ['vallenato'], mode: 'untold' } });
  assert.deepEqual(nicheList(cfg).map((n) => [n.name, n.mode, n.queries[0]]), [['default', 'untold', 'vallenato']]);
  cfg.channel = { niches: [{ name: 'song stories', queries: ['vallenato'], mode: 'untold', arc: 'song' }, { name: 'composers', queries: ['compositor vallenato'], titleMustInclude: ['biografía'] }] };
  const list = nicheList(cfg);
  assert.equal(list[1].mode, 'untold', 'unset settings come from "niche"');
  assert.equal(list[1].minViews, cfg.niche.minViews);
  assert.equal(pickNiche(cfg, 'COMPOSERS')[0].name, 'composers');
  assert.throws(() => pickNiche(cfg, 'festival'), /No niche "festival"; the channel has: song stories, composers/);
  for (const [bad, msg] of [
    [{ queries: ['x'] }, /has no name/],
    [{ name: 'a', queries: [] }, /has no queries/],
    [{ name: 'a', queries: ['x'], mode: 'popular' }, /mode is "revive" or "untold"/],
    [{ name: 'a', queries: ['x'], arc: 'epic' }, /no story arc "epic"/],
  ]) {
    cfg.channel = { niches: [bad] };
    assert.throws(() => nicheList(cfg), msg);
  }
  cfg.channel = { niches: [{ name: 'a', queries: ['x'] }, { name: 'A', queries: ['y'] }] };
  assert.throws(() => nicheList(cfg), /two niches have this name/);
});

test('the same song is one subject, however its upload is titled; two songs by one artist are two', () => {
  const k = (t) => subjectKey(t, 'untold');
  assert.deepEqual(k('Canción Uno, Artista - Video Letra'), ['cancion uno', 'artista']);
  assert.ok(sameSubject(k('Canción Uno, Artista - Video Letra'), k('Artista - Canción Uno (Audio Oficial)')));
  assert.ok(sameSubject(k('Canción Tres (en vivo)'), k('Canción Tres - Otro')), 'a bare song title matches an upload of it');
  assert.ok(!sameSubject(k('Artista - Canción Uno'), k('Artista - Canción Dos')), 'same artist, different songs');
  assert.ok(!sameSubject(k('Video Oficial'), k('Canción Uno')), 'a title with nothing left after the noise matches nothing');
  assert.deepEqual(subjectKey('How Your Body Shivers | Explained', 'revive'), ['how your body shivers explained']);
});

test('research: every niche, tagged with it; one idea per song, never a subject the channel already had', async () => {
  const root = tmpDir();
  const cfg = makeCfg(root);
  cfg.channel = { niches: [
    { name: 'song stories', queries: ['vallenato'], mode: 'untold', titleMustInclude: ['historia'], saturationQuery: 'historia {topic}', arc: 'song' },
    { name: 'composers', queries: ['compositor vallenato'], titleMustInclude: ['historia', 'biografía'], arc: 'person' },
  ] };
  const songs = [
    vid('s1', 'Canción Uno, Artista - Video Letra', 9_000_000),
    vid('s1b', 'Canción Uno (Audio Oficial) - Artista', 4_000_000),
    vid('s2', 'Canción Dos - Artista (Video Oficial)', 6_000_000),
    vid('s3', 'Canción Tres - Otro', 5_000_000),
  ];
  const research = fakeYouTubeResearch({ old: songs });
  // composers niche: different search, different old videos
  const composers = [vid('c1', 'La historia de un compositor', 2_000_000)];
  const realSearch = research.search.bind(research);
  research.search = async (args) => (args.q === 'compositor vallenato' && args.publishedBefore ? composers.map((v) => v.id) : realSearch(args));
  const realDetails = research.details.bind(research);
  research.details = async (ids) => [...(await realDetails(ids)), ...composers.filter((v) => ids.includes(v.id))];
  const ctx = makeCtx(root, { cfg, research, now: NOW });
  // The channel already rejected a story about "Canción Tres".
  const old = ctx.store.create({ source: { id: 'gone', title: 'Canción Tres (en vivo)', views: 1, seconds: 1, publishedAt: '2019-01-01T00:00:00Z' }, research: { score: 1 } });
  ctx.store.update(old.id, { stage: 'rejected' });

  const ideas = await P.research(ctx);
  assert.deepEqual(ideas.map((j) => [j.source.id, j.research.niche]).sort(), [['c1', 'composers'], ['s1', 'song stories'], ['s2', 'song stories']]);
  assert.deepEqual(ideas.find((j) => j.source.id === 's1').research.key, subjectKey(songs[0].title, 'untold'));
  assert.equal(arcFor(ideas.find((j) => j.source.id === 'c1'), cfg).name, 'person', 'the niche chooses the arc');
  assert.equal(arcFor(ideas.find((j) => j.source.id === 's1'), cfg).name, 'song');
  assert.match(ctx.logs.at(-1), /3 new ideas \(\d+ searches, about \d+ of the 10,000 daily quota units\)/);

  assert.deepEqual(await P.research(ctx, undefined, { niche: 'composers' }), [], 'nothing new the second time');
  await assert.rejects(P.research(ctx, ['x']), /--query searches one niche; say which with --niche/);

  const report = nicheReport(cfg, ctx.store);
  assert.deepEqual(report.map((r) => [r.name, r.ideas, r.waiting]), [['song stories', 2, 2], ['composers', 1, 1], ['default', 1, 0]]);
  assert.equal(report[2].configured, false, 'the old idea predates niches');
});

test('explore: the model names candidates, YouTube measures them; adopt copies one into channel.json', async () => {
  const root = tmpDir();
  const cfg = makeCfg(root, { script: { language: 'Spanish' }, niche: { regionCode: 'CO' } });
  const candidates = { niches: [
    { name: 'Historias de canciones', description: 'De dónde salió cada canción.', queries: ['vallenato clásico'], story_words: ['historia'], mode: 'untold' },
    { name: 'Rankings', description: 'Las mejores.', queries: ['top vallenatos'], story_words: ['top'], mode: 'revive' },
  ] };
  const research = fakeYouTubeResearch({
    old: [vid('a', 'Canción A', 8_000_000), vid('b', 'Canción B', 2_000_000)],
    recent: {
      'vallenato clásico historia': [vid('r1', 'La historia de Canción A', 300_000, { publishedAt: '2026-06-01T00:00:00Z' })],
      'top vallenatos top': [vid('r2', 'Top 10 vallenatos', 900_000, { publishedAt: '2026-06-01T00:00:00Z' }), vid('r3', 'Top 20', 500_000, { publishedAt: '2026-06-01T00:00:00Z' })],
    },
  });
  const ollama = fakeOllama([ollamaReply(candidates)]);
  const ctx = makeCtx(root, { cfg, ollama, research, now: NOW });

  const r = await exploreNiches(ctx, 'vallenato', { maxSearches: 20 });
  assert.match(ollama.calls[0].body.messages[1].content, /Seed: vallenato\nLanguage: Spanish\nRegion: CO/);
  assert.match(ollama.calls[0].body.messages[0].content, /do not guess popularity/);
  assert.deepEqual(r.candidates.map((c) => [c.name, c.strongStoryVideos]), [['Historias de canciones', 1], ['Rankings', 2]], 'the less crowded one ranks first');
  assert.ok(r.candidates[0].demand > 0);
  assert.equal(r.candidates[0].examples[0].title, 'Canción A');
  assert.equal(r.searches, 4);
  assert.ok(fs.existsSync(path.join(root, 'data', 'niches.json')));

  const small = makeCtx(root, { cfg, ollama: fakeOllama([ollamaReply(candidates)]), research: fakeYouTubeResearch({}), now: NOW });
  const capped = await exploreNiches(small, 'vallenato', { maxSearches: 3 });
  assert.equal(capped.candidates.length, 1, 'stops before going over the search budget');
  assert.match(small.logs.at(-1), /Stopped before "Rankings"/);

  fs.writeFileSync(path.join(root, 'data', 'niches.json'), JSON.stringify(r));
  fs.writeFileSync(path.join(root, 'channel.json'), JSON.stringify({ name: 'Mi canal', language: 'Spanish' }));
  const entry = adoptNiche(cfg, 'historias de canciones');
  assert.deepEqual(entry, { name: 'Historias de canciones', queries: ['vallenato clásico'], mode: 'untold', titleMustInclude: ['historia'], saturationQuery: 'historia {topic}', arc: 'song' });
  const ch = JSON.parse(fs.readFileSync(path.join(root, 'channel.json'), 'utf8'));
  assert.equal(ch.name, 'Mi canal', 'the rest of channel.json is kept');
  assert.equal(ch.niches.length, 1);
  assert.throws(() => adoptNiche(cfg, 'Historias de canciones'), /already has the niche/);
  assert.throws(() => adoptNiche(cfg, 'Festival'), /No candidate "Festival"/);
});
