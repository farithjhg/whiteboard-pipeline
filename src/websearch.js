// Web search for the assistant and for topics you name (wbp topic "…").
// The search is whichever service has a key in the channel's .env, in this
// order: Brave Search (BRAVE_SEARCH_API_KEY, api-dashboard.search.brave.com,
// free monthly credits), Serper, Google results (SERPER_API_KEY, serper.dev,
// free credits to start), SerpApi, Google results too (SERPAPI_API_KEY,
// serpapi.com, 250 free searches a month), Ollama's web search
// (OLLAMA_API_KEY, needs credits on ollama.com). Serper and SerpApi are easy
// to mix up: a SerpApi key (64 hex characters; Serper's have 40) on the
// SERPER_API_KEY line is used with SerpApi. Pages are read here, on this Mac: no key, no cost.
// Each search and each page read shows in the Models panel.
import { modelStep } from './activity.js';

export const BRAVE_URL = 'https://api.search.brave.com/res/v1/web/search';
export const OLLAMA_SEARCH_URL = 'https://ollama.com/api/web_search';
export const SERPER_URL = 'https://google.serper.dev/search';
export const SERPAPI_URL = 'https://serpapi.com/search.json';
const NO_KEY = 'Web search needs a key in the channel\'s .env: BRAVE_SEARCH_API_KEY (api-dashboard.search.brave.com), SERPER_API_KEY (serper.dev) or SERPAPI_API_KEY (serpapi.com)';
const PAGE_CHARS = 200_000;

// Which service searches, and with what key: Brave, Serper, SerpApi, Ollama.
export function searchKey(cfg) {
  const env = cfg?.env ?? {};
  const brave = env.braveSearchApiKey ?? process.env.BRAVE_SEARCH_API_KEY;
  if (brave) return { service: 'brave', key: brave };
  const serper = (env.serperApiKey ?? process.env.SERPER_API_KEY ?? '').trim();
  if (serper) return { service: /^[0-9a-f]{64}$/i.test(serper) ? 'serpapi' : 'serper', key: serper };
  const serpapi = env.serpapiApiKey ?? process.env.SERPAPI_API_KEY;
  if (serpapi) return { service: 'serpapi', key: serpapi };
  const ollama = env.ollamaApiKey ?? process.env.OLLAMA_API_KEY;
  if (ollama) return { service: 'ollama', key: ollama };
  return { service: 'brave', key: '' };
}

async function call(fetchImpl, url, init, who) {
  try {
    return await fetchImpl(url, { ...init, signal: AbortSignal.timeout(30_000) });
  } catch (err) {
    throw new Error(`Could not reach ${who} (${err.cause?.code ?? err.message})`);
  }
}

function failure(res, text, who) {
  if (res.status === 401 || res.status === 403) return new Error(`${who} refused the key (${res.status}); check it in the channel's .env`);
  if (res.status === 402) return new Error(`${who} took the key, but the account has no credits left for searching`);
  if (res.status === 429) return new Error(`${who} says too many searches (or the month's credits are used up); try again later`);
  return new Error(`${who} answered ${res.status}: ${text.slice(0, 200)}`);
}

const plain = (s) => decode(String(s ?? '').replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();

// [{title, url, content}] for a query; at most 10. `key` is what searchKey
// returns (a bare string is taken as a Brave key).
export async function webSearch({ query, max = 5, key, lang, fetchImpl = globalThis.fetch }) {
  const q = String(query ?? '').trim();
  if (!q) throw new Error('Say what to search for');
  const k = typeof key === 'string' ? { service: 'brave', key } : key ?? { service: 'brave', key: '' };
  if (!k.key) throw new Error(NO_KEY);
  const n = Math.min(10, Math.max(1, max));
  if (k.service === 'ollama') {
    return modelStep({ agent: 'web search', model: 'Ollama Web Search', what: q }, async () => {
      const res = await call(fetchImpl, OLLAMA_SEARCH_URL, { method: 'POST', headers: { Authorization: `Bearer ${k.key}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ query: q, max_results: n }) }, 'ollama.com');
      const text = await res.text();
      if (!res.ok) throw failure(res, text, 'ollama.com');
      return (JSON.parse(text).results ?? []).map((x) => ({ title: x.title ?? '', url: x.url ?? '', content: x.content ?? '' }));
    });
  }
  if (k.service === 'serpapi') {
    return modelStep({ agent: 'web search', model: 'SerpApi (Google)', what: q }, async () => {
      const params = new URLSearchParams({ engine: 'google', q, num: String(n), api_key: k.key, ...(lang ? { hl: lang } : {}) });
      const res = await call(fetchImpl, `${SERPAPI_URL}?${params}`, { headers: { Accept: 'application/json' } }, 'SerpApi');
      const text = await res.text();
      let d = {};
      try {
        d = JSON.parse(text);
      } catch { /* reported below */ }
      // SerpApi says "run out of searches" when the month's are used.
      if (/run out of searches/i.test(d.error ?? '')) throw failure({ status: 402 }, text, 'SerpApi');
      if (!res.ok) throw failure(res, d.error ?? text, 'SerpApi');
      if (d.error && !/hasn't returned any results/i.test(d.error)) throw new Error(`SerpApi: ${d.error}`);
      return (d.organic_results ?? []).slice(0, n).map((x) => ({ title: plain(x.title), url: x.link ?? '', content: plain(x.snippet) }));
    });
  }
  if (k.service === 'serper') {
    return modelStep({ agent: 'web search', model: 'Serper (Google)', what: q }, async () => {
      const res = await call(fetchImpl, SERPER_URL, { method: 'POST', headers: { 'X-API-KEY': k.key, 'Content-Type': 'application/json' }, body: JSON.stringify({ q, num: n, ...(lang ? { hl: lang } : {}) }) }, 'Serper');
      const text = await res.text();
      // Serper answers 400 "Not enough credits" when the account runs out.
      if (res.status === 400 && /credits/i.test(text)) throw failure({ status: 402 }, text, 'Serper');
      if (!res.ok) throw failure(res, text, 'Serper');
      return (JSON.parse(text).organic ?? []).slice(0, n).map((x) => ({ title: plain(x.title), url: x.link ?? '', content: plain(x.snippet) }));
    });
  }
  return modelStep({ agent: 'web search', model: 'Brave Search', what: q }, async () => {
    const params = new URLSearchParams({ q, count: String(n), text_decorations: 'false' });
    if (lang) params.set('search_lang', lang);
    const res = await call(fetchImpl, `${BRAVE_URL}?${params}`, { headers: { Accept: 'application/json', 'X-Subscription-Token': k.key } }, 'Brave Search');
    const text = await res.text();
    if (!res.ok) throw failure(res, text, 'Brave Search');
    return (JSON.parse(text).web?.results ?? []).map((x) => ({
      title: plain(x.title),
      url: x.url ?? '',
      content: [x.description, ...(x.extra_snippets ?? [])].map(plain).filter(Boolean).join('\n'),
    }));
  });
}

// {title, content, links} of one page, read here: its main text, without
// menus, scripts and styles.
export async function webFetch({ url, fetchImpl = globalThis.fetch }) {
  if (!/^https?:\/\/\S+$/.test(url ?? '')) throw new Error('A web address starts with http:// or https://');
  const host = new URL(url).hostname;
  return modelStep({ agent: 'web reader', model: 'page reader', what: url }, async () => {
    const res = await call(fetchImpl, url, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; wbp/1.0)', Accept: 'text/html,text/plain;q=0.9' }, redirect: 'follow' }, host);
    if (!res.ok) throw new Error(`${host} answered ${res.status}`);
    const type = res.headers?.get?.('content-type') ?? 'text/html';
    if (!/text\/|html|xml/.test(type)) throw new Error(`it is not a page (${type.split(';')[0]})`);
    const html = (await res.text()).slice(0, 3_000_000);
    return /html/.test(type) ? pageText(html) : { title: '', content: html.slice(0, PAGE_CHARS), links: [] };
  });
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“' };
export function decode(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1));
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

// The readable text of an HTML page: the <article> or <main> when it has one,
// headings and paragraphs on their own lines.
export function pageText(html) {
  const title = plain(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? '');
  let body = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<head\b[\s\S]*?<\/head>/gi, '')
    .replace(/<title\b[\s\S]*?<\/title>/gi, '')
    .replace(/<(script|style|noscript|svg|template|iframe|form)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<(nav|header|footer|aside)\b[\s\S]*?<\/\1>/gi, '');
  const main = /<article\b[\s\S]*?<\/article>/i.exec(body)?.[0] ?? /<main\b[\s\S]*?<\/main>/i.exec(body)?.[0];
  if (main && main.length > 1500) body = main;
  const links = [...new Set([...body.matchAll(/<a\b[^>]*href="(https?:\/\/[^"#]+)"/gi)].map((m) => m[1]))].slice(0, 50);
  const content = decode(body
    .replace(/<h([1-6])\b[^>]*>/gi, (m, n) => `\n\n${'#'.repeat(Number(n))} `)
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<(br|\/p|\/div|\/h[1-6]|\/ul|\/ol|\/tr|\/section|\/blockquote)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' '))
    .replace(/[ \t\f\v\u00a0]+/g, ' ')
    .replace(/ ([,.;:!?)\]])/g, '$1')
    .replace(/([(\[]) /g, '$1')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, PAGE_CHARS);
  return { title, content, links };
}
