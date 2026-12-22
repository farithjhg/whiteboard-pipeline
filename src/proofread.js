// The proofreader: reads a script's narration the way an editor and a voice
// coach would, before it is narrated. It finds spelling, accent and grammar
// mistakes (never the channel's regional speech), and words the cloned voice
// is likely to say wrong, with a respelling that forces the right sound.
//
// Nothing changes unless asked (--apply): fixes go into script.md's ## Script
// section only (never the quoted verse), and respellings into
// voice/pronunciation.json, which every later narration uses.

import fs from 'node:fs';
import path from 'node:path';
import { askOllama } from './scriptwriter.js';
import { fromMarkdown } from './review.js';
import { staleRender } from './pipeline.js';

export const KINDS = ['spelling', 'accent', 'grammar', 'punctuation', 'clarity', 'consistency'];

export const PROOF_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['issues', 'say'],
  properties: {
    issues: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['quote', 'kind', 'problem', 'fix'],
        properties: {
          quote: { type: 'string', description: 'The words as they are in the narration, copied exactly, 2 to 12 words' },
          kind: { type: 'string', enum: KINDS },
          problem: { type: 'string', description: 'What is wrong, in one short sentence' },
          fix: { type: 'string', description: 'The same words, corrected' },
        },
      },
    },
    say: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['word', 'as', 'why'],
        properties: {
          word: { type: 'string', description: 'A word from the narration, exactly as written' },
          as: { type: 'string', description: 'The same word respelled with ordinary letters so a voice reads it right' },
          why: { type: 'string', description: 'How it would be misread' },
        },
      },
    },
  },
};

const SYSTEM = `You are the copy editor and voice coach of a YouTube channel. A cloned voice will read the narration aloud exactly as written, so every written mistake becomes a spoken one.

Find two things.

issues: real mistakes only.
- spelling, including missing or wrong written accents in languages that use them.
- grammar, agreement and punctuation that would make the voice read it wrong (a missing comma that changes the meaning, a question written as a statement).
- consistency: the same name or term written two ways.
- clarity: a sentence a listener cannot follow on one hearing.
Follow the channel's own guide and keep its deliberate words: slang, regional speech and jargon are choices, not mistakes; only correct how they are written, and not even that for the words you are told to keep. Never make the narration more formal, never change facts, names, numbers, dates or meaning, and never rewrite the style. Most scripts have few real mistakes; an empty list is a good answer.

say: words a text-to-speech voice in the narration's language is likely to pronounce wrong: proper names, words from another language (an English product name in Spanish narration, a French name in English), acronyms that are said as a word or letter by letter, and words whose letters the voice could misread. For each, a respelling with ordinary letters of the narration's language that forces the right sound. Do not list words the voice reads correctly.`;

export function proofPrompt({ narration, cfg, known = {} }) {
  const s = cfg.script ?? {};
  const p = cfg.agents?.proofread ?? {};
  return [
    `Language: ${s.language ?? 'English'}${cfg.niche?.regionCode ? `, as spoken in ${cfg.niche.regionCode}` : ''}.`,
    s.audience ? `Audience: ${s.audience}.` : '',
    s.channelVoice ? `How the channel talks: ${s.channelVoice}` : '',
    p.guide ? `The channel's writing guide: ${p.guide}` : '',
    p.keep?.length ? `Deliberate, keep exactly as written: ${p.keep.join(', ')}.` : '',
    p.terms?.length ? `Names and terms are spelled exactly so: ${p.terms.join(', ')}.` : '',
    Object.keys(known).length ? `The voice already knows how to say: ${Object.keys(known).join(', ')}. Do not list these in say.` : '',
    '',
    'Narration:',
    narration,
  ].filter((l, i, a) => l || a[i - 1] !== '').join('\n');
}

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const wordIn = (word, text) => new RegExp(`(?<![\\p{L}\\p{N}])${escape(word)}(?![\\p{L}\\p{N}])`, 'iu').test(text);

// What the model found, minus what it invented: a quote not in the
// narration, a "fix" that changes nothing, a word to respell that the
// narration does not have or the voice already knows.
export function keepFindings(found, narration, known = {}, { keep = [] } = {}) {
  const seen = new Set();
  const kept = keep.map((k) => k.toLowerCase());
  const issues = (found.issues ?? []).filter((i) => {
    const q = i.quote?.trim();
    if (!q || !i.fix?.trim() || i.fix.trim() === q || !narration.includes(q) || seen.has(q)) return false;
    // A fix that touches a word the channel keeps on purpose is not a fix.
    const fixed = i.fix.toLowerCase();
    if (kept.some((k) => q.toLowerCase().includes(k) && !fixed.includes(k))) return false;
    seen.add(q);
    return KINDS.includes(i.kind);
  }).map((i) => ({ ...i, quote: i.quote.trim(), fix: i.fix.trim() }));
  const knownLower = new Set(Object.keys(known).map((k) => k.toLowerCase()));
  const say = (found.say ?? []).filter((w) => {
    const word = w.word?.trim();
    if (!word || !w.as?.trim() || w.as.trim().toLowerCase() === word.toLowerCase()) return false;
    if (knownLower.has(word.toLowerCase()) || !wordIn(word, narration)) return false;
    knownLower.add(word.toLowerCase());
    return true;
  }).map((w) => ({ ...w, word: w.word.trim(), as: w.as.trim() }));
  return { issues, say };
}

// Terms the channel spells one way, written another way in the narration
// ("Github" for "GitHub", "postgresql" for "PostgreSQL"): found without the model.
export function termIssues(narration, terms = []) {
  const out = [];
  for (const t of terms) {
    const re = new RegExp(`(?<![\\p{L}\\p{N}])${escape(t)}(?![\\p{L}\\p{N}])`, 'giu');
    for (const m of new Set(narration.match(re) ?? [])) {
      if (m !== t) out.push({ quote: m, kind: 'consistency', problem: `the channel writes it "${t}"`, fix: t });
    }
  }
  return out;
}

// Fixes go into the ## Script section only, and only where the quote is
// there exactly once: a quote found twice is left for a person to place.
export function applyFixes(md, issues) {
  const start = md.search(/^## Script\s*$/m);
  if (start < 0) return { md, applied: [], skipped: issues };
  const bodyStart = md.indexOf('\n', start) + 1;
  const next = md.slice(bodyStart).search(/^## /m);
  const end = next < 0 ? md.length : bodyStart + next;
  let body = md.slice(bodyStart, end);
  const applied = [];
  const skipped = [];
  for (const i of issues) {
    const count = body.split(i.quote).length - 1;
    if (count !== 1) {
      skipped.push(i);
      continue;
    }
    body = body.replace(i.quote, () => i.fix);
    applied.push(i);
  }
  return { md: md.slice(0, bodyStart) + body + md.slice(end), applied, skipped };
}

export const pronunciationFile = (cfg) => path.join(cfg.paths.root, 'voice', 'pronunciation.json');

export function readPronunciations(cfg) {
  try {
    return JSON.parse(fs.readFileSync(pronunciationFile(cfg), 'utf8'));
  } catch {
    return {};
  }
}

export async function proofread(ctx, id, { apply = false } = {}) {
  const { cfg, store, log } = ctx;
  const job = store.get(id);
  const file = path.join(cfg.paths.output, id, 'script.md');
  if (!fs.existsSync(file)) throw new Error(`${id} has no script yet (output/${id}/script.md)`);
  if (apply && !['scripted', 'approved'].includes(job.stage)) throw new Error(`${id} is ${job.stage}; fixes can go into a script that is scripted or approved`);
  const md = fs.readFileSync(file, 'utf8');
  const narration = fromMarkdown(md).script;
  const known = readPronunciations(cfg);
  const s = cfg.script;
  log(`${id}: proofreading ${narration.split(/\s+/).length} words with ${s.ollamaModel}...`);
  const res = await askOllama({ fetchImpl: ctx.deps?.fetch?.() ?? globalThis.fetch, s, prompt: proofPrompt({ narration, cfg, known }), system: SYSTEM, schema: PROOF_SCHEMA, temperature: 0.2, agent: 'proofreader' });
  let found;
  try {
    found = JSON.parse(res.text);
  } catch {
    throw new Error(`${s.ollamaModel} did not answer with a list of findings; try again`);
  }
  const p = cfg.agents?.proofread ?? {};
  const { issues: modelIssues, say } = keepFindings(found, narration, known, { keep: p.keep ?? [] });
  const terms = termIssues(narration, p.terms ?? []);
  const issues = [...terms, ...modelIssues.filter((i) => !terms.some((t) => t.quote === i.quote))];
  const report = { at: new Date(ctx.now ? ctx.now() : Date.now()).toISOString(), by: s.ollamaModel, issues, say, applied: [], learned: [] };
  if (apply) {
    const r = applyFixes(md, issues);
    if (r.applied.length) fs.writeFileSync(file, r.md);
    report.applied = r.applied.map((i) => i.quote);
    if (say.length) {
      const out = { ...known };
      for (const w of say) out[w.word] = w.as;
      fs.mkdirSync(path.dirname(pronunciationFile(cfg)), { recursive: true });
      fs.writeFileSync(pronunciationFile(cfg), `${JSON.stringify(out, null, 2)}\n`);
      report.learned = say.map((w) => w.word);
    }
    // On an approved script, a change makes its video stale, and a learned
    // pronunciation needs the scenes with that word spoken again.
    if (job.stage === 'approved' && (report.applied.length || report.learned.length)) {
      if (report.applied.length) {
        const { unchecked, ...script } = fromMarkdown(r.md);
        store.update(id, { script, editedAt: new Date(ctx.now ? ctx.now() : Date.now()).toISOString() }, 'proofreading applied');
      } else {
        store.update(id, { editedAt: new Date(ctx.now ? ctx.now() : Date.now()).toISOString() });
      }
      staleRender(cfg, id);
      const redo = revoice(cfg, id, report.learned);
      if (redo.length) log(`  scene(s) ${redo.join(', ')} will be spoken again with the new pronunciation on the next render`);
    }
  }
  fs.writeFileSync(path.join(cfg.paths.output, id, 'proofread.json'), `${JSON.stringify(report, null, 2)}\n`);
  return report;
}

export function describeReport(r, id) {
  const lines = [];
  if (!r.issues.length && !r.say.length) return ['Nothing to correct.'];
  for (const i of r.issues) lines.push(`${r.applied.includes(i.quote) ? 'fixed' : i.kind.padEnd(11)}  "${i.quote}" → "${i.fix}"  (${i.problem})`);
  for (const w of r.say) lines.push(`${r.learned.includes(w.word) ? 'learned' : 'say'.padEnd(11)}  ${w.word} → ${w.as}  (${w.why})`);
  const left = r.issues.length - r.applied.length + (r.say.length - r.learned.length);
  if (left && !r.applied.length && !r.learned.length) lines.push(`Apply them: wbp proofread ${id} --apply (or edit script.md yourself)`);
  else if (r.issues.length > r.applied.length && r.applied.length) lines.push('The rest appear more than once in the script; correct them by hand.');
  return lines;
}

// Deletes the voice of the scenes that say one of these words, so the next
// render speaks them again (with the pronunciation just learned). A recording
// (wbp from-audio) is never spoken again. Returns the scene numbers.
export function revoice(cfg, id, words) {
  const local = path.join(cfg.paths.output, id, 'local');
  const file = path.join(local, 'scenes.json');
  if (!words.length || !fs.existsSync(file) || fs.existsSync(path.join(cfg.paths.output, id, 'narration.json'))) return [];
  const pattern = new RegExp(`(^|[^\\p{L}])(${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?=$|[^\\p{L}])`, 'iu');
  const out = [];
  for (const sc of JSON.parse(fs.readFileSync(file, 'utf8')).scenes ?? []) {
    if (pattern.test(sc.narration ?? '')) {
      fs.rmSync(path.join(local, `scene_${String(sc.n).padStart(2, '0')}.wav`), { force: true });
      out.push(sc.n);
    }
  }
  return out;
}
