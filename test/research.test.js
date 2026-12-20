import { test } from 'node:test';
import assert from 'node:assert/strict';
import { topicQuery, score, titleMatches, songKey, findIdeas, songNames, isStoryOf } from '../src/research.js';
import { DEFAULTS } from '../src/config.js';

test('topicQuery strips hashtags, brackets and punctuation', () => {
  assert.equal(topicQuery('What If You Fell Into a Black Hole? (Animated) #science | Kurzgesagt'), 'What If You Fell Into a Black Hole Kurzgesagt');
});

test('score rewards reach per year and punishes crowded topics', () => {
  const now = Date.parse('2026-01-01T00:00:00Z');
  const a = score({ views: 7_000_000, publishedAt: '2019-01-01T00:00:00Z', recentStrong: 0 }, now);
  assert.equal(a.viewsPerYear, 999_218);
  const crowded = score({ views: 7_000_000, publishedAt: '2019-01-01T00:00:00Z', recentStrong: 3 }, now);
  assert.ok(crowded.score < a.score / 3.9);
});

test('topicQuery drops music-upload words', () => {
  assert.equal(topicQuery('Silvestre Dangond - Las Locuras Mías (Official Video)'), 'Silvestre Dangond Las Locuras Mías');
  assert.equal(topicQuery('Tres Noches, Jesús Manuel, Vídeo Letra - Sentir Vallenato'), 'Tres Noches Jesús Manuel Sentir Vallenato');
});

test('titleMatches keeps story titles, ignoring accents and case', () => {
  const words = ['historia', 'inspiró', 'anécdota'];
  assert.ok(titleMatches('La HISTORIA de Matilde Lina', words));
  assert.ok(titleMatches('Lo que inspiro a Leandro Díaz', words));
  assert.ok(!titleMatches('Silvestre Dangond - Las Locuras Mías (Official Video)', words));
  assert.ok(titleMatches('anything', []));
});

test('untold mode: one entry per song, scored down only by story videos', async () => {
  const vids = {
    a1: { id: 'a1', title: 'Silvestre Dangond - Las Locuras Mías (Official Video)', views: 200_000_000, seconds: 240, publishedAt: '2020-01-01T00:00:00Z' },
    a2: { id: 'a2', title: 'Silvestre Dangond - Las Locuras Mías (Video Letra)', views: 50_000_000, seconds: 240, publishedAt: '2020-02-01T00:00:00Z' },
    b1: { id: 'b1', title: 'Tres Noches, Jesús Manuel, Vídeo Letra', views: 150_000_000, seconds: 260, publishedAt: '2020-01-01T00:00:00Z' },
    s1: { id: 's1', title: 'La historia detrás de Las Locuras Mías', views: 80_000, seconds: 300, publishedAt: '2023-01-01T00:00:00Z' },
    s2: { id: 's2', title: 'Las Locuras Mías - Silvestre (en vivo)', views: 9_000_000, seconds: 250, publishedAt: '2024-01-01T00:00:00Z' },
  };
  const searches = [];
  const yt = {
    async search(p) {
      searches.push(p);
      if (p.q === 'vallenato') return ['a1', 'a2', 'b1'];
      return p.q.includes('Locuras') ? ['s1', 's2', 'a1'] : ['a1'];
    },
    async details(ids) {
      return ids.map((id) => vids[id]);
    },
  };
  const cfg = { niche: { ...structuredClone(DEFAULTS.niche), mode: 'untold', minViews: 1_000_000, maxSourceSeconds: 600, competitorMinViews: 10_000, titleMustInclude: ['historia', 'detrás de'], saturationQuery: 'historia de la canción {topic}' } };
  const ideas = await findIdeas({ yt, cfg, queries: ['vallenato'], now: Date.parse('2026-12-18T00:00:00Z') });
  assert.deepEqual(ideas.map((i) => i.id).sort(), ['a1', 'b1'], 'the lyric video of the same song is merged');
  const locuras = ideas.find((i) => i.id === 'a1');
  assert.equal(locuras.recentStrong, 1, 'the live upload is not a story video; the song itself is skipped');
  assert.deepEqual(locuras.competitors.map((c) => c.title), ['La historia detrás de Las Locuras Mías']);
  assert.equal(ideas.find((i) => i.id === 'b1').recentStrong, 0);
  assert.equal(ideas[0].id, 'b1', 'an untold hit ranks first');
  const sat = searches.filter((p) => p.q.startsWith('historia de la canción'));
  assert.equal(sat.length, 2);
  assert.ok(sat.every((p) => p.publishedAfter === undefined), 'story videos of any age count');
});

test('songKey merges uploads of one song', () => {
  assert.equal(songKey('Silvestre Dangond - Las Locuras Mías (Official Video)'), songKey('Silvestre Dangond - Las Locuras Mías (Video Letra)'));
});

test('songNames reads both title formats', () => {
  assert.deepEqual(songNames('Olvídala, Binomio De Oro De América - Video Oficial'), ['olvidala']);
  assert.deepEqual(songNames('Silvestre Dangond - Las Locuras Mías (Official Video)'), ['silvestre dangond', 'las locuras mias']);
  assert.deepEqual(songNames('A Pesar De Todo, Alex Manga, "Morre" Romero, La Combinación Vallenata - Video Oficial'), ['a pesar de todo']);
});

test('isStoryOf: names the song, tells a story, is not a song upload (real titles)', () => {
  const words = ['historia', 'inspiró', 'detrás de', 'anécdota'];
  const olvidala = { title: 'Olvídala, Binomio De Oro De América - Video Oficial' };
  assert.ok(!isStoryOf({ title: 'La historia detrás del éxito "No pude Olvidarte" #vallenato' }, olvidala, words), 'another song');
  assert.ok(isStoryOf({ title: 'La historia detrás de Olvídala del Binomio de Oro' }, olvidala, words));
  const pesar = { title: 'A Pesar De Todo, Alex Manga, "Morre" Romero, La Combinación Vallenata - Video Oficial' };
  assert.ok(!isStoryOf({ title: 'Omar Geles y Alex Manga Lloran Cantando Historia Reencuentro en Barrancabermeja Los Diablitos' }, pesar, words), 'names the artist only');
  const hoja = { title: 'Una Hoja En Blanco, Omar Geles & Esmeralda Orozco, Video Letra - Sentir Vallenato' };
  assert.ok(!isStoryOf({ title: 'Historia, Los Diablitos, Video Letra - Sentir Vallenato' }, hoja, words), 'a song called Historia');
});
