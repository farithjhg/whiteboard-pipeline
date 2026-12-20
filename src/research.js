// "Revive old niches": find short videos that drew big audiences in an older
// window, then check how crowded each topic is now. A proven topic with few
// strong recent videos ranks high. Only titles and numbers are used: the old
// video's content is never fetched or copied.

const DAY = 86_400_000;

// Words that mark a music upload rather than its topic.
const MUSIC_NOISE = /\b(official|oficial|video|v[ií]deo|lyrics?|letra|audio|en vivo|live|hd|4k|ft|feat)\b\.?/gi;

export function topicQuery(title) {
  return title
    .replace(/#\S+/g, '')
    .replace(/\[[^\]]*\]|\([^)]*\)/g, '')
    .replace(/[|:!?"“”'’.,]+/g, ' ')
    .replace(MUSIC_NOISE, ' ')
    .replace(/\s+-\s+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100);
}

export function score({ views, publishedAt, recentStrong }, now = Date.now()) {
  const years = Math.max(0.5, (now - Date.parse(publishedAt)) / (365 * DAY));
  const viewsPerYear = views / years;
  return { viewsPerYear: Math.round(viewsPerYear), score: Number((Math.log10(viewsPerYear) / (1 + recentStrong)).toFixed(3)) };
}

const fold = (s) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

// niche.titleMustInclude: keep only titles with one of these words (accents and
// case ignored), e.g. story words, so a music niche doesn't return the songs.
export function titleMatches(title, words = []) {
  if (!words.length) return true;
  const t = fold(title);
  return words.some((w) => t.includes(fold(w)));
}

// Repeat uploads of one song (official video, lyric video, audio) share
// their first few cleaned-up words.
export function songKey(title) {
  return fold(topicQuery(title)).split(' ').filter(Boolean).slice(0, 3).join(' ');
}

// The likely song name(s) in an upload title: "Song, Artist, Video Letra - Channel"
// or "Artist - Song (Official Video)". Both candidates are kept.
export function songNames(title) {
  const clean = title.replace(/\[[^\]]*\]|\([^)]*\)/g, ' ').replace(/["“”]/g, ' ');
  const names = [clean.split(/,|\s[-|–]\s/)[0]];
  const dash = clean.split(/\s[-|–]\s/);
  if (dash.length > 1 && !dash[0].includes(',')) names.push(dash[1].split(',')[0]);
  return [...new Set(names.map((x) => fold(x).replace(MUSIC_NOISE, ' ').replace(/[^a-z0-9ñ ]/g, ' ').replace(/\s+/g, ' ').trim()))].filter((x) => x.length >= 5);
}

const UPLOAD = /video letra|v[ií]deo oficial|official (music )?video|lyric|audio oficial|\(audio\)/i;

// A video telling this song's story: story words in the title, names the song,
// and is not itself an upload of a song.
export function isStoryOf(rival, song, storyWords) {
  if (UPLOAD.test(rival.title) || !titleMatches(rival.title, storyWords)) return false;
  const t = ` ${fold(rival.title).replace(/[^a-z0-9ñ ]/g, ' ').replace(/\s+/g, ' ')} `;
  return songNames(song.title).some((name) => t.includes(` ${name} `));
}

// niche.mode:
//   "revive" (default): old videos that drew big audiences on a topic, scored
//     down by how many strong recent videos cover it.
//   "untold": popular songs (or any popular video), scored down by how many
//     videos already tell their story: saturationQuery results, any date, whose
//     titles have one of titleMustInclude's words.
export async function findIdeas({ yt, cfg, queries, skipSourceIds = new Set(), now = Date.now(), log = () => {} }) {
  const n = cfg.niche;
  const untold = n.mode === 'untold';
  const found = new Map();
  const songs = new Set();
  for (const q of queries) {
    const ids = await yt.search({
      q,
      publishedAfter: n.oldWindow.from,
      publishedBefore: n.oldWindow.to,
      order: 'viewCount',
      maxResults: n.resultsPerQuery,
      regionCode: n.regionCode,
      relevanceLanguage: n.relevanceLanguage,
    });
    const videos = await yt.details(ids.filter((id) => !skipSourceIds.has(id)));
    let kept = 0;
    for (const v of videos) {
      if (v.views < n.minViews || !v.seconds || v.seconds > n.maxSourceSeconds) continue;
      if (untold) {
        const key = songKey(v.title);
        if (songs.has(key)) continue;
        songs.add(key);
      } else if (!titleMatches(v.title, n.titleMustInclude)) continue;
      if (!found.has(v.id)) found.set(v.id, { ...v, query: q });
      kept++;
    }
    log(`"${q}": ${ids.length} old videos, ${kept} with ${n.minViews.toLocaleString()}+ views and under ${n.maxSourceSeconds}s`);
  }

  // Sort by raw reach first, then spend search quota only on the best ones.
  const ranked = [...found.values()]
    .map((v) => ({ ...v, ...score({ ...v, recentStrong: 0 }, now) }))
    .sort((a, b) => b.viewsPerYear - a.viewsPerYear)
    .slice(0, n.saturationChecksPerRun);

  const since = new Date(now - n.recentMonths * 30 * DAY).toISOString();
  for (const v of ranked) {
    const ids = await yt.search({
      q: (n.saturationQuery ?? '{topic}').replace('{topic}', topicQuery(v.title)),
      publishedAfter: untold ? undefined : since,
      order: 'relevance',
      maxResults: 25,
      regionCode: n.regionCode,
      relevanceLanguage: n.relevanceLanguage,
    });
    const recent = (await yt.details(ids)).filter((r) => r.id !== v.id);
    const rivals = untold ? recent.filter((r) => isStoryOf(r, v, n.titleMustInclude)) : recent;
    const strong = rivals.filter((r) => r.views >= n.competitorMinViews);
    v.recentStrong = strong.length;
    v.recentTopViews = Math.max(0, ...rivals.map((r) => r.views));
    if (untold) {
      v.mode = 'untold';
      v.competitors = strong.sort((a, b) => b.views - a.views).slice(0, 3).map((r) => ({ title: r.title, views: r.views }));
    }
    Object.assign(v, score(v, now));
  }
  return ranked.sort((a, b) => b.score - a.score);
}
