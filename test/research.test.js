import { test } from 'node:test';
import assert from 'node:assert/strict';
import { topicQuery, score } from '../src/research.js';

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
