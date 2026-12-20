// The fact brief: before a story is written, the local model lists what it
// believes is documented about the idea, as checkboxes in
// output/<id>/brief.md. A person ticks each fact once checked (adding a
// source), fixes or deletes the rest. Only ticked facts reach the story.
import { askOllama } from './scriptwriter.js';

export const BRIEF_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['subject', 'summary', 'facts', 'open_questions'],
  properties: {
    subject: { type: 'string', description: 'What the story is about: the song and its composer, the person, or the event' },
    summary: { type: 'string', description: 'Two or three sentences: the story as far as it is documented' },
    facts: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['text', 'confidence', 'disputed'],
        properties: {
          text: { type: 'string', description: 'One checkable fact: a name, date, place, event or relation' },
          confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
          disputed: { type: 'boolean', description: 'true when accounts differ' },
          where_to_check: { type: 'string', description: 'What kind of source would confirm it, e.g. an interview with the composer, a record label credit' },
        },
      },
    },
    open_questions: {
      type: 'array',
      items: { type: 'string' },
      description: 'Things a viewer would want to know that you do not know; the story must not assert them',
    },
  },
};

const SYSTEM = `You are the researcher for a storytelling YouTube channel. Before anyone writes a story, you list what is actually known about its subject, so a person can check each fact.

Rules:
- List only what you believe is documented. Never invent people, dates, places, quotes, anecdotes or numbers.
- One fact per item, short and checkable on its own.
- Say how sure you are. Mark a fact disputed when accounts differ, and say what the versions are in its text.
- What you do not know goes into open_questions, not into facts.
- Write in the language you are asked for.`;

export function briefPrompt({ idea, cfg }) {
  const r = idea.research ?? {};
  const lines = [
    `Idea: ${idea.idea?.subject ?? idea.source?.title ?? ''}`,
    ...(idea.idea?.angle ? [`Angle: ${idea.idea.angle}`] : []),
    ...(idea.source ? [`It comes from a popular video titled "${idea.source.title}" (${idea.source.views?.toLocaleString()} views, ${idea.source.publishedAt?.slice(0, 4)}).`] : []),
    r.mode === 'untold'
      ? 'That video is a song. The story is the true story behind it: who wrote it, for whom or about what, and how it became known.'
      : 'The story is the true story of this topic.',
    `Write the brief in ${cfg.script.language}.`,
    'List between 6 and 20 facts.',
  ];
  return lines.join('\n\n');
}

export async function writeBrief({ idea, cfg, fetchImpl = globalThis.fetch }) {
  const reply = await askOllama({ fetchImpl, s: cfg.script, prompt: briefPrompt({ idea, cfg }), system: SYSTEM, schema: BRIEF_SCHEMA, temperature: 0.2 });
  let out;
  try {
    out = JSON.parse(reply.text);
  } catch {
    throw new Error(`${reply.model} returned text that is not JSON: ${reply.text.slice(0, 200)}`);
  }
  if (!Array.isArray(out.facts) || !out.facts.length) throw new Error(`${reply.model} listed no facts; the idea may be too vague, or reject it`);
  return { brief: out, model: reply.model, usage: reply.usage };
}

// ---- brief.md ----

const FACT = /^\s*-\s*\[( |x|X)\]\s*(?:(F\d+)\s*[·:.-]\s*)?(.*)$/;
const SOURCE = /\s+—\s*source:\s*(.*)$/i;

function factLine(f, id) {
  const notes = [f.disputed && 'disputed', f.confidence && f.confidence !== 'high' && `${f.confidence} confidence`, f.where_to_check && `check: ${f.where_to_check}`].filter(Boolean);
  return `- [ ] ${id} · ${f.text}${notes.length ? ` (${notes.join('; ')})` : ''} — source: `;
}

export function briefToMarkdown(job, b) {
  return [
    `# Brief: ${b.subject}`,
    '',
    `<!-- Job ${job.id}. Check every fact. Tick it ("- [x]") and put where you checked it after "source:", fix it, or delete the line. Add facts you know as new "- [x]" lines. Only ticked facts reach the story. Then: wbp draft ${job.id} -->`,
    '',
    '## Summary',
    b.summary,
    '',
    '## Facts',
    ...b.facts.map((f, i) => factLine(f, `F${i + 1}`)),
    '',
    '## Open questions',
    '<!-- The story will not claim any of these. Answer one by turning it into a fact above. -->',
    ...(b.open_questions.length ? b.open_questions.map((q) => `- ${q}`) : ['- (none)']),
    '',
    '## Notes for the story',
    '<!-- Optional: anything the writer should know, such as an angle, or what to leave out. -->',
    '',
  ].join('\n');
}

function sections(md) {
  const parts = {};
  let current = null;
  for (const line of md.replace(/<!--[\s\S]*?-->/g, '').split('\n')) {
    const h = /^## (.+?)\s*$/.exec(line);
    if (h) parts[(current = h[1])] = [];
    else if (current) parts[current].push(line);
  }
  return parts;
}

// Facts get ids (F1, F2...) when written; a line a person adds without one
// gets the next free id.
export function briefFromMarkdown(md) {
  const parts = sections(md);
  if (!parts.Facts) throw new Error('brief.md has no "## Facts" section');
  const subject = /^# Brief:\s*(.*)$/m.exec(md)?.[1].trim() ?? '';
  const facts = [];
  for (const line of parts.Facts) {
    const m = FACT.exec(line);
    if (!m) continue;
    let text = m[3].trim();
    const src = SOURCE.exec(text);
    if (src) text = text.slice(0, src.index).trim();
    if (!text) continue;
    facts.push({ id: m[2] ?? null, done: m[1] !== ' ', text, source: src?.[1].trim() ?? '' });
  }
  let next = Math.max(0, ...facts.map((f) => Number(f.id?.slice(1) ?? 0))) + 1;
  for (const f of facts) if (!f.id) f.id = `F${next++}`;
  const list = (name) => (parts[name] ?? []).map((l) => /^\s*-\s+(.*)$/.exec(l)?.[1].trim()).filter((q) => q && q !== '(none)');
  return {
    subject,
    summary: (parts.Summary ?? []).join('\n').trim(),
    facts,
    openQuestions: list('Open questions'),
    notes: (parts['Notes for the story'] ?? []).join('\n').trim(),
  };
}

// Writes ids into fact lines that have none, so they stay the same from now on.
export function numberFacts(md) {
  const ids = briefFromMarkdown(md).facts.map((f) => f.id);
  let i = 0;
  let inFacts = false;
  return md
    .split('\n')
    .map((line) => {
      if (/^## /.test(line)) inFacts = /^## Facts\s*$/.test(line);
      const m = inFacts && FACT.exec(line);
      if (!m || !m[3].replace(SOURCE, '').trim()) return line;
      const id = ids[i++];
      return m[2] ? line : line.replace(/\[( |x|X)\]\s*/, (box) => `${box.trimEnd()} ${id} · `);
    })
    .join('\n');
}

// What stops a brief from being written into a story; [] when it is ready.
export function briefProblems(b, { requireSources = false } = {}) {
  const out = [];
  const open = b.facts.filter((f) => !f.done);
  if (open.length) out.push(`${open.length} fact(s) not ticked:\n${open.map((f) => `  - ${f.id} ${f.text}`).join('\n')}\nTick each after checking it, or delete it.`);
  if (!b.facts.some((f) => f.done)) out.push('no ticked facts: a story needs at least one');
  if (requireSources) {
    const bare = b.facts.filter((f) => f.done && !f.source);
    if (bare.length) out.push(`${bare.length} ticked fact(s) have no source (story.requireSources is on): ${bare.map((f) => f.id).join(', ')}`);
  }
  return out;
}
