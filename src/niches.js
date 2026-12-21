// Stage 1: niches. A niche is a kind of story the channel tells (song
// stories, composer biographies, the festival...), with the searches that
// find its ideas and the arc its stories follow.
//
// The channel's niches are a person's choice, made rarely, so they live in
// channel.json ("niches") rather than being worked out on every run:
//   { "name": "song stories", "queries": ["vallenato"], "mode": "untold",
//     "titleMustInclude": ["historia"], "arc": "song" }
// Any setting of wbp.config.json's "niche" can be set per niche; the rest
// come from there.
//
// "wbp niches --explore <seed>" helps make that choice: the local model only
// proposes candidate niches and searches for them; every number in the
// report comes from YouTube.

import fs from 'node:fs';
import path from 'node:path';
import { askOllama } from './scriptwriter.js';
import { score, titleMatches } from './research.js';

const MODES = ['revive', 'untold'];
const DAY = 86_400_000;

// The niches research runs on: channel.json's, or wbp.config.json's
// "niches", or the single "niche" section as one niche called "default".
export function nicheList(cfg) {
  const list = cfg.channel?.niches ?? cfg.niches ?? null;
  const base = cfg.niche;
  if (!list) return base.queries?.length ? [{ ...base, name: 'default' }] : [];
  if (!Array.isArray(list)) throw new Error('"niches" is a list of { "name", "queries", ... }');
  const seen = new Set();
  return list.map((entry, i) => {
    const n = { ...base, ...entry, name: String(entry.name ?? '').trim() };
    const where = `niches[${i}]${n.name ? ` "${n.name}"` : ''}`;
    if (!n.name) throw new Error(`${where} has no name`);
    if (seen.has(n.name.toLowerCase())) throw new Error(`${where}: two niches have this name`);
    seen.add(n.name.toLowerCase());
    if (!Array.isArray(n.queries) || !n.queries.length) throw new Error(`${where} has no queries`);
    if (!MODES.includes(n.mode)) throw new Error(`${where}: mode is "revive" or "untold"`);
    if (n.arc && !cfg.story.arcs[n.arc]) throw new Error(`${where}: no story arc "${n.arc}" (story.arcs has ${Object.keys(cfg.story.arcs).join(', ')})`);
    return n;
  });
}

export function pickNiche(cfg, name) {
  const all = nicheList(cfg);
  if (!all.length) throw new Error('No niches. Add "niches" to channel.json (see wbp niches --explore), or niche.queries to wbp.config.json.');
  if (!name) return all;
  const n = all.find((x) => x.name.toLowerCase() === String(name).toLowerCase());
  if (!n) throw new Error(`No niche "${name}"; the channel has: ${all.map((x) => x.name).join(', ')}`);
  return [n];
}

// ---- how each niche is doing, from the ideas research already found ----

export function nicheReport(cfg, store) {
  const jobs = store.all();
  const median = (xs) => {
    const s = [...xs].sort((a, b) => a - b);
    return s.length ? s[Math.floor(s.length / 2)] : null;
  };
  const names = nicheList(cfg).map((n) => n.name);
  for (const j of jobs) {
    const n = j.research ? j.research.niche ?? 'default' : null;
    if (n && !names.includes(n)) names.push(n);
  }
  return names.map((name) => {
    const mine = jobs.filter((j) => (j.research?.niche ?? 'default') === name);
    const ideas = mine.filter((j) => j.research);
    const by = (stages) => mine.filter((j) => stages.includes(j.stage)).length;
    return {
      name,
      configured: nicheList(cfg).some((n) => n.name === name),
      ideas: ideas.length,
      waiting: by(['idea']),
      inProgress: by(['briefed', 'scripted', 'approved', 'rendered']),
      uploaded: by(['uploaded']),
      rejected: by(['rejected']),
      medianScore: median(ideas.map((j) => j.research.score)),
      untold: ideas.filter((j) => j.research.mode === 'untold' && j.research.recentStrong === 0).length,
    };
  });
}

// ---- explore: candidate niches for a seed, measured on YouTube ----

const EXPLORE_SCHEMA = {
  type: 'object',
  required: ['niches'],
  properties: {
    niches: {
      type: 'array',
      items: {
        type: 'object',
        required: ['name', 'description', 'queries', 'story_words', 'mode'],
        properties: {
          name: { type: 'string' },
          description: { type: 'string', description: 'One sentence: what a video in this niche is about' },
          queries: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 2, description: 'YouTube searches that find popular videos on its subjects' },
          story_words: { type: 'array', items: { type: 'string' }, description: 'Words in the title of a video that tells such a story, e.g. historia, biografía' },
          mode: { type: 'string', enum: MODES, description: 'untold: the subjects are popular songs whose stories may not be told; revive: popular topics, told again' },
        },
      },
    },
  },
};

const EXPLORE_SYSTEM = `You help a storytelling YouTube channel choose what kinds of stories to tell. Given a seed topic, propose distinct niches: kinds of true stories around it that could each fill many videos. Only propose niches whose subjects are real and documented (songs, people, places, events), not opinions or rankings. For each, give one or two YouTube searches in the channel's language that would find popular videos on its subjects. You are proposing hypotheses; the numbers will be measured, so do not guess popularity.`;

export async function exploreNiches(ctx, seed, { count = 6, maxSearches = 20 } = {}) {
  const { cfg, log } = ctx;
  const base = cfg.niche;
  const s = cfg.script;
  const prompt = `Seed: ${seed}\nLanguage: ${s.language}\nRegion: ${base.regionCode}\nAudience: ${s.audience}\nPropose ${count} niches.`;
  const reply = await askOllama({ fetchImpl: ctx.deps.fetch?.() ?? globalThis.fetch, s, prompt, system: EXPLORE_SYSTEM, schema: EXPLORE_SCHEMA, temperature: 0.4, agent: 'niche explorer' });
  let candidates;
  try {
    candidates = JSON.parse(reply.text).niches.slice(0, count);
  } catch {
    throw new Error(`${s.ollamaModel} did not answer with a list of niches; try again`);
  }
  const yt = ctx.deps.research();
  const now = ctx.now();
  const since = new Date(now - base.recentMonths * 30 * DAY).toISOString();
  const out = [];
  for (const c of candidates) {
    const queries = c.queries.slice(0, 2);
    if (yt.searchCalls + queries.length + 1 > maxSearches) {
      log(`Stopped before "${c.name}": --max-searches ${maxSearches} reached`);
      break;
    }
    // Demand: what its subjects drew in the old window.
    const old = [];
    for (const q of queries) {
      const ids = await yt.search({ q, publishedAfter: base.oldWindow.from, publishedBefore: base.oldWindow.to, order: 'viewCount', maxResults: 25, regionCode: base.regionCode, relevanceLanguage: base.relevanceLanguage });
      old.push(...(await yt.details(ids)));
    }
    const unique = [...new Map(old.map((v) => [v.id, v])).values()];
    const top = unique.map((v) => ({ ...v, ...score({ ...v, recentStrong: 0 }, now) })).sort((a, b) => b.viewsPerYear - a.viewsPerYear).slice(0, 10);
    const demand = top.reduce((sum, v) => sum + v.viewsPerYear, 0);
    // Supply: recent videos that already tell such stories.
    const storyQ = `${queries[0]} ${c.story_words[0] ?? ''}`.trim();
    const ids = await yt.search({ q: storyQ, publishedAfter: since, order: 'relevance', maxResults: 25, regionCode: base.regionCode, relevanceLanguage: base.relevanceLanguage });
    const recent = (await yt.details(ids)).filter((v) => titleMatches(v.title, c.story_words));
    const strong = recent.filter((v) => v.views >= base.competitorMinViews);
    const gap = demand > 0 ? Number((Math.log10(demand) / (1 + strong.length)).toFixed(3)) : 0;
    out.push({
      name: c.name, description: c.description, mode: c.mode, queries, titleMustInclude: c.story_words,
      demand: Math.round(demand), storyVideos: recent.length, strongStoryVideos: strong.length, gap,
      examples: top.slice(0, 3).map((v) => ({ title: v.title, views: v.views, year: v.publishedAt.slice(0, 4) })),
      rivals: strong.sort((a, b) => b.views - a.views).slice(0, 3).map((v) => ({ title: v.title, views: v.views })),
    });
  }
  out.sort((a, b) => b.gap - a.gap);
  const report = { seed, at: new Date(now).toISOString(), model: s.ollamaModel, searches: yt.searchCalls, candidates: out };
  fs.mkdirSync(cfg.paths.data, { recursive: true });
  fs.writeFileSync(path.join(cfg.paths.data, 'niches.json'), JSON.stringify(report, null, 2));
  return report;
}

// Copy a candidate from the last explore into channel.json's "niches".
export function adoptNiche(cfg, name) {
  const file = path.join(cfg.paths.data, 'niches.json');
  if (!fs.existsSync(file)) throw new Error('No explore report yet: wbp niches --explore "<seed>"');
  const c = JSON.parse(fs.readFileSync(file, 'utf8')).candidates.find((x) => x.name.toLowerCase() === String(name).toLowerCase());
  if (!c) throw new Error(`No candidate "${name}" in data/niches.json`);
  const chFile = path.join(cfg.paths.root, 'channel.json');
  const channel = fs.existsSync(chFile) ? JSON.parse(fs.readFileSync(chFile, 'utf8')) : {};
  const niches = channel.niches ?? [];
  if (niches.some((n) => n.name.toLowerCase() === c.name.toLowerCase())) throw new Error(`channel.json already has the niche "${c.name}"`);
  const entry = {
    name: c.name, queries: c.queries, mode: c.mode, titleMustInclude: c.titleMustInclude,
    // untold: the competitor search looks for story videos about the song
    ...(c.mode === 'untold' ? { saturationQuery: `${c.titleMustInclude[0] ?? ''} {topic}`.trim(), ...(cfg.story.arcs.song ? { arc: 'song' } : {}) } : {}),
  };
  channel.niches = [...niches, entry];
  fs.writeFileSync(chFile, JSON.stringify(channel, null, 2) + '\n');
  return entry;
}
