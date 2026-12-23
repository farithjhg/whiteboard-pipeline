// Web search for the assistant and for topics you name (wbp topic "…"):
// Ollama's web search API (https://docs.ollama.com/capabilities/web-search).
// It needs a key from ollama.com/settings/keys, as OLLAMA_API_KEY in the
// channel's .env, on an account with usage credits or a plan (ollama.com/plans). Each search and each page read shows in the Models panel.
import { modelStep } from './activity.js';

export const SEARCH_URL = 'https://ollama.com/api/web_search';
export const FETCH_URL = 'https://ollama.com/api/web_fetch';
const NO_KEY = 'Web search needs OLLAMA_API_KEY in the channel\'s .env: a key from ollama.com/settings/keys (web search needs credits or a plan)';

export const searchKey = (cfg) => cfg?.env?.ollamaApiKey ?? process.env.OLLAMA_API_KEY ?? '';

async function post(fetchImpl, url, key, body) {
  if (!key) throw new Error(NO_KEY);
  let res;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (err) {
    throw new Error(`Could not reach ollama.com (${err.message})`);
  }
  const text = await res.text();
  if (res.status === 401 || res.status === 403) throw new Error(`ollama.com refused the key (${res.status}). ${NO_KEY}`);
  if (res.status === 402) throw new Error('ollama.com took the key, but web search needs usage credits or a plan on that account: ollama.com/plans');
  if (res.status === 429) throw new Error('ollama.com says too many searches for now; try again in a while');
  if (!res.ok) throw new Error(`ollama.com answered ${res.status}: ${text.slice(0, 200)}`);
  return JSON.parse(text);
}

// [{title, url, content}] for a query; at most 10.
export async function webSearch({ query, max = 5, key, fetchImpl = globalThis.fetch }) {
  const q = String(query ?? '').trim();
  if (!q) throw new Error('Say what to search for');
  return modelStep({ agent: 'web search', model: 'Ollama Web Search', what: q }, async () => {
    const r = await post(fetchImpl, SEARCH_URL, key, { query: q, max_results: Math.min(10, Math.max(1, max)) });
    return (r.results ?? []).map((x) => ({ title: x.title ?? '', url: x.url ?? '', content: x.content ?? '' }));
  });
}

// {title, content, links} of one page.
export async function webFetch({ url, key, fetchImpl = globalThis.fetch }) {
  if (!/^https?:\/\/\S+$/.test(url ?? '')) throw new Error('A web address starts with http:// or https://');
  return modelStep({ agent: 'web reader', model: 'Ollama Web Fetch', what: url }, async () => {
    const r = await post(fetchImpl, FETCH_URL, key, { url });
    return { title: r.title ?? '', content: r.content ?? '', links: r.links ?? [] };
  });
}
