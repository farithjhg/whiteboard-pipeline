// "Revive old niches": find short videos that drew big audiences in an older
// window, then check how crowded each topic is now. A proven topic with few
// strong recent videos ranks high. Only titles and numbers are used: the old
// video's content is never fetched or copied.

const DAY = 86_400_000;

export function topicQuery(title) {
  return title
    .replace(/#\S+/g, '')
    .replace(/\[[^\]]*\]|\([^)]*\)/g, '')
    .replace(/[|:!?"“”'’.,]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100);
}

export function score({ views, publishedAt, recentStrong }, now = Date.now()) {
  const years = Math.max(0.5, (now - Date.parse(publishedAt)) / (365 * DAY));
  const viewsPerYear = views / years;
  return { viewsPerYear: Math.round(viewsPerYear), score: Number((Math.log10(viewsPerYear) / (1 + recentStrong)).toFixed(3)) };
}

export async function findIdeas({ yt, cfg, queries, skipSourceIds = new Set(), now = Date.now(), log = () => {} }) {
  const n = cfg.niche;
  const found = new Map();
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
      q: topicQuery(v.title),
      publishedAfter: since,
      order: 'relevance',
      maxResults: 25,
      regionCode: n.regionCode,
      relevanceLanguage: n.relevanceLanguage,
    });
    const recent = await yt.details(ids);
    const strong = recent.filter((r) => r.views >= n.competitorMinViews);
    v.recentStrong = strong.length;
    v.recentTopViews = Math.max(0, ...recent.map((r) => r.views));
    Object.assign(v, score(v, now));
  }
  return ranked.sort((a, b) => b.score - a.score);
}
