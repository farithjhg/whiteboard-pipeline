// Sources for a story: text a person trusts (an interview, a book passage,
// a liner note, a Wikipedia article), kept with the idea so the fact brief
// is drawn from them instead of from the model's memory.
//
// output/<id>/sources/S1.md, S2.md ...
//   Source: <what it is, e.g. "Interview with the composer, El Heraldo, 1998">
//   URL: <where to find it, if anywhere>
//   Kind: pasted | wikipedia
//   Added: <iso time>
//
//   <the text>
//
// Text is pasted, not fetched from a link: web pages come with menus and
// paywalls, and you know which passage matters. Wikipedia is the exception
// (src/wikipedia.js): its API returns the article as plain text.

import fs from 'node:fs';
import path from 'node:path';

const dirOf = (cfg, id) => path.join(cfg.paths.output, id, 'sources');
const ID = /^S(\d+)$/;
export const MIN_CHARS = 40;
export const MAX_CHARS = 200_000;

export function listSources(cfg, id) {
  const dir = dirOf(cfg, id);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .map((f) => /^(S\d+)\.md$/.exec(f)?.[1])
    .filter(Boolean)
    .sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))
    .map((sid) => {
      const raw = fs.readFileSync(path.join(dir, `${sid}.md`), 'utf8');
      const [head, ...rest] = raw.split(/\r?\n\r?\n/);
      const field = (k) => new RegExp(`^${k}:[ \\t]*(.*)$`, 'mi').exec(head)?.[1].trim() ?? '';
      return { id: sid, label: field('Source') || sid, url: field('URL'), kind: field('Kind') || 'pasted', added: field('Added'), text: rest.join('\n\n').trim() };
    });
}

export function addSource(cfg, id, { label, url = '', text, kind = 'pasted', now = Date.now() }) {
  const body = String(text ?? '').replace(/\r\n/g, '\n').trim();
  if (body.length < MIN_CHARS) throw new Error(`The source text is too short (${body.length} characters); paste the passage itself`);
  if (body.length > MAX_CHARS) throw new Error(`The source text is over ${MAX_CHARS.toLocaleString()} characters; paste the part about this story`);
  const name = String(label ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
  if (!name) throw new Error('Say what the source is, e.g. "Interview with the composer, 1998"');
  const link = String(url ?? '').trim();
  if (link && !/^https?:\/\/\S+$/.test(link)) throw new Error('The URL should start with http:// or https://');
  const existing = listSources(cfg, id);
  if (link && existing.some((s) => s.url === link)) throw new Error(`${link} is a source already (${existing.find((s) => s.url === link).id})`);
  const n = Math.max(0, ...existing.map((s) => Number(ID.exec(s.id)[1]))) + 1;
  const dir = dirOf(cfg, id);
  fs.mkdirSync(dir, { recursive: true });
  const sid = `S${n}`;
  const head = [`Source: ${name}`, ...(link ? [`URL: ${link}`] : []), `Kind: ${kind}`, `Added: ${new Date(now).toISOString()}`];
  fs.writeFileSync(path.join(dir, `${sid}.md`), `${head.join('\n')}\n\n${body}\n`);
  return { id: sid, label: name, url: link, kind, text: body };
}

export function removeSource(cfg, id, sid) {
  if (!ID.test(sid ?? '')) throw new Error('A source id looks like S1');
  const f = path.join(dirOf(cfg, id), `${sid}.md`);
  if (!fs.existsSync(f)) throw new Error(`${id} has no source ${sid}`);
  fs.rmSync(f);
}

// How much source text fits the model's context, in characters: the context
// window less room for the instructions and the answer, at about 3
// characters a token (Spanish runs a little over).
export function sourceBudget(s) {
  return Math.max(4000, (s.ollamaNumCtx - 6000) * 3);
}

// Shares the budget out, short sources whole first; says which were cut.
export function fitSources(sources, budget) {
  const out = new Map();
  let left = budget;
  const order = [...sources].sort((a, b) => a.text.length - b.text.length);
  order.forEach((s, i) => {
    const share = Math.floor(left / (order.length - i));
    const text = s.text.length > share ? `${s.text.slice(0, share).replace(/\s+\S*$/, '')} […]` : s.text;
    out.set(s.id, { ...s, text, cut: s.text.length > share });
    left -= Math.min(s.text.length, share);
  });
  return sources.map((s) => out.get(s.id));
}
