// Wikipedia as a source (sources.wikipedia in config, or "wikipedia" in
// channel.json): when research finds an idea, look for an article about its
// subject and keep it as the idea's first source, so the brief is drawn from
// it and the idea shows it is documented.
//
// Uses the MediaWiki API (plain-text extracts, no scraping, no key). The
// risk is the wrong article: song titles are often common phrases. An
// article is taken only when its title matches a part of the idea's title
// AND its text mentions another part (the artist) or a word of the niche
// (e.g. "vallenato"). Anything else is left for a person:
// wbp source <id> --wikipedia "<exact article title>".

import { subjectKey } from './research.js';

const UA = 'wbp-whiteboard-pipeline/1.0 (local video tool)';
const fold = (s) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9ñ ]/g, ' ').replace(/\s+/g, ' ').trim();

async function api(fetchImpl, lang, params) {
  if (!/^[a-z]{2,3}(-[a-z]{2,8})?$/.test(lang ?? '')) throw new Error(`"${lang}" is not a Wikipedia language code (e.g. "es")`);
  const url = `https://${lang}.wikipedia.org/w/api.php?${new URLSearchParams({ format: 'json', formatversion: '2', ...params })}`;
  let res;
  try {
    res = await fetchImpl(url, { headers: { 'User-Agent': UA, 'Api-User-Agent': UA } });
  } catch (err) {
    throw new Error(`Could not reach ${lang}.wikipedia.org (${err.message})`);
  }
  if (!res.ok) throw new Error(`${lang}.wikipedia.org answered ${res.status}`);
  return JSON.parse(await res.text());
}

// One article by its exact title (redirects followed), or null.
export async function getArticle({ fetchImpl = globalThis.fetch, lang, title }) {
  const body = await api(fetchImpl, lang, { action: 'query', prop: 'extracts|info', explaintext: '1', inprop: 'url', redirects: '1', titles: title });
  const page = body.query?.pages?.[0];
  if (!page || page.missing || !page.extract?.trim()) return null;
  return { title: page.title, url: page.fullurl ?? `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(page.title.replace(/ /g, '_'))}`, text: page.extract.trim() };
}

// Does this article fit the idea? Its title (without a "(canción)"-style
// note) must be one of the idea's parts or contain one; its text must
// mention another part or a niche word.
export function fits(article, parts, contextWords) {
  const title = fold(article.title.replace(/\s*\([^)]*\)\s*$/, ''));
  const text = ` ${fold(article.text)} `;
  // A one-word article title ("Historia") only counts when it is the whole part.
  const many = title.split(' ').length >= 2;
  const hit = parts.findIndex((p) => p.length >= 4 && (title === p || title.includes(p) || (many && p.includes(title))));
  if (hit < 0) return false;
  const others = parts.filter((_, i) => i !== hit);
  return others.some((p) => text.includes(` ${p} `)) || contextWords.some((w) => text.includes(` ${w} `));
}

// Words of the niche's searches that say what world the idea is in.
export function contextWords(niche) {
  return [...new Set((niche?.queries ?? []).flatMap((q) => fold(q).split(' ')).filter((w) => w.length >= 5))];
}

// The best fitting article for an idea, or null. Looks at the top results.
export async function findArticle({ fetchImpl = globalThis.fetch, lang, title, mode, niche, tries = 3 }) {
  const parts = subjectKey(title, mode);
  if (!parts.length) return null;
  const words = contextWords(niche);
  const body = await api(fetchImpl, lang, { action: 'query', list: 'search', srsearch: parts.join(' '), srlimit: String(tries) });
  for (const hit of body.query?.search ?? []) {
    const article = await getArticle({ fetchImpl, lang, title: hit.title });
    if (article && fits(article, parts, words)) return article;
  }
  return null;
}
