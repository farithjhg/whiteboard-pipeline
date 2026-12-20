// Each script is written to output/<job>/script.md for a person to read and
// edit. "approve" reads the file back, so edits there are what gets rendered.
// Claims start unticked ("- [ ]"); approve refuses while any are left.

const SECTIONS = ['Angle', 'Description', 'Tags', 'Visual instructions', 'Script', 'Claims to verify'];

// "## Opening" (optional): a song's first lines, recited at the start of the
// video with the song and its composer written on the board. A quote, not a
// performance: at most two lines, always credited.
export const OPENING_MAX_LINES = 2;
export const OPENING_MAX_WORDS = 30;

export function parseOpening(text = '') {
  const field = (k) => (new RegExp(`^[ \\t]*${k}:[ \\t]*(.*)$`, 'im').exec(text)?.[1] ?? '').trim();
  const verse = text.split('\n').map((l) => /^\s*>\s?(.*)$/.exec(l)?.[1].trim()).filter(Boolean);
  return { song: field('Song'), composer: field('Composer'), verse };
}

// Problems that stop an opening from being approved; [] when it's fine or empty.
export function openingProblems(o) {
  if (!o?.verse?.length) return [];
  const out = [];
  if (o.verse.length > OPENING_MAX_LINES) out.push(`the opening quotes ${o.verse.length} lines; keep it to ${OPENING_MAX_LINES}`);
  const words = o.verse.join(' ').split(/\s+/).filter(Boolean).length;
  if (words > OPENING_MAX_WORDS) out.push(`the opening quotes ${words} words; keep it under ${OPENING_MAX_WORDS}`);
  if (!o.song) out.push('the opening needs "Song:" (the song\'s name, shown and said)');
  if (!o.composer) out.push('the opening needs "Composer:" (who wrote it, shown and said)');
  return out;
}

// What the voice says for the opening (same as local/render.py's
// opening_narration): the lines as one passage, then the credit.
export function openingNarration(o, lang = 'es') {
  const lines = o.verse.map((l, i) => (/[.,;:?!…]$/.test(l) ? l : l + (i < o.verse.length - 1 ? ',' : '.')));
  return `${lines.join(' ')} ${o.song}, ${lang === 'en' ? 'by' : 'de'} ${o.composer}.`;
}

// script.md with its "## Opening" replaced by o (added before "## Script" if
// missing). Everything else in the file is kept as it is.
export function setOpening(md, o) {
  const block = ['## Opening', `Song: ${o.song ?? ''}`, `Composer: ${o.composer ?? ''}`, ...(o.verse?.length ? o.verse.map((l) => `> ${l}`) : ['> ']), '', ''].join('\n');
  const at = /^## Opening\s*$/m.exec(md);
  if (at) {
    const next = /^## /m.exec(md.slice(at.index + at[0].length));
    const end = next ? at.index + at[0].length + next.index : md.length;
    return md.slice(0, at.index) + block + md.slice(end);
  }
  const script = /^## Script\s*$/m.exec(md);
  if (!script) throw new Error('script.md has no "## Script" section');
  return md.slice(0, script.index) + block + md.slice(script.index);
}

// The song's name in an upload title: "Song, Artist - Channel" or "Artist - Song (Video)".
function songFromTitle(title = '') {
  const clean = title.replace(/\[[^\]]*\]|\([^)]*\)/g, ' ').trim();
  if (clean.includes(',')) return clean.split(',')[0].trim();
  const dash = clean.split(/\s[-|–]\s/);
  return (dash.length > 1 ? dash[1] : dash[0]).trim();
}

function openingTemplate(job) {
  return [
    '## Opening',
    '<!-- Optional. Up to 2 lines of the song, recited at the start; the song and composer are said and written on the board. Write the lines yourself, exactly as sung, each after "> ". Leave them out for no opening. -->',
    `Song: ${songFromTitle(job.source?.title)}`,
    'Composer: ',
    '> ',
    '',
  ];
}

export function toMarkdown(job) {
  const s = job.script;
  return [
    `# ${s.title}`,
    '',
    `<!-- Job ${job.id}. Edit anything below. Tick each claim once checked ("- [x]"), or delete it with the sentence it supports. Then: wbp approve ${job.id} -->`,
    ...(job.source?.id ? [`<!-- Inspired by: "${job.source.title}" (${job.source.views.toLocaleString()} views) https://youtu.be/${job.source.id} -->`] : []),
    ...(s.beats ? [`<!-- A story in beats. Each "### Beat" has the brief facts it uses, what to draw and what to hear; the lines under them are spoken. Facts come from brief.md. -->`] : []),
    '',
    '## Angle',
    s.angle,
    '',
    '## Description',
    s.description,
    '',
    '## Tags',
    s.tags.join(', '),
    '',
    '## Visual instructions',
    s.visual_instructions,
    '',
    ...(job.research?.mode === 'untold' ? openingTemplate(job) : []),
    '## Script',
    s.beats ? beatsToMarkdown(s.beats) : s.script,
    '',
    '## Claims to verify',
    ...s.claims_to_verify.map((c) => `- [ ] ${c}`),
    '',
  ].join('\n');
}

export function fromMarkdown(md) {
  const lines = md.replace(/<!--[\s\S]*?-->/g, '').split('\n');
  const titleLine = lines.find((l) => l.startsWith('# '));
  if (!titleLine) throw new Error('script.md has no "# Title" line');
  const parts = {};
  let current = null;
  for (const line of lines) {
    const h = /^## (.+?)\s*$/.exec(line);
    if (h) {
      current = h[1];
      parts[current] = [];
    } else if (current) parts[current].push(line);
  }
  for (const name of SECTIONS) {
    if (!(name in parts)) throw new Error(`script.md is missing the "## ${name}" section`);
  }
  const text = (name) => parts[name].join('\n').trim();
  const claims = parts['Claims to verify'].map((l) => /^\s*-\s*\[( |x|X)\]\s*(.*)$/.exec(l)).filter(Boolean);
  return {
    title: titleLine.slice(2).trim(),
    angle: text('Angle'),
    description: text('Description'),
    tags: text('Tags').split(',').map((t) => t.trim()).filter(Boolean),
    visual_instructions: text('Visual instructions'),
    ...scriptAndBeats(text('Script')),
    ...('Opening' in parts ? { opening: parseOpening(parts['Opening'].join('\n')) } : {}),
    claims_to_verify: claims.map((m) => m[2]),
    unchecked: claims.filter((m) => m[1] === ' ').map((m) => m[2]),
  };
}

// ---- beats: "### Beat N · kind" blocks inside "## Script" ----

const BEAT = /^###\s+Beat\s+\d+\s*(?:[·:.\-–—]\s*(.*?))?\s*$/i;
const FIELD = /^(Facts|Picture|Sound):\s*(.*)$/i;

export function beatsToMarkdown(beats) {
  return beats
    .map((b, i) => [
      `### Beat ${i + 1} · ${b.kind}`,
      `Facts: ${b.facts?.length ? b.facts.join(', ') : '-'}`,
      `Picture: ${b.picture ?? ''}`,
      `Sound: ${b.sound || 'none'}`,
      b.narration.trim(),
    ].join('\n'))
    .join('\n\n');
}

// null when the script has no beat headings (an explainer script).
export function parseBeats(text) {
  if (!text.split('\n').some((l) => BEAT.test(l))) return null;
  const beats = [];
  let cur = null;
  for (const line of text.split('\n')) {
    const h = BEAT.exec(line);
    if (h) {
      cur = { kind: (h[1] ?? '').trim(), facts: [], picture: '', sound: '', lines: [] };
      beats.push(cur);
      continue;
    }
    if (!cur) {
      if (line.trim()) throw new Error('Text before the first "### Beat" heading in "## Script"; move it into a beat');
      continue;
    }
    const f = FIELD.exec(line);
    if (f && !cur.lines.some((l) => l.trim())) {
      const key = f[1].toLowerCase();
      if (key === 'facts') cur.facts = f[2].split(/[,\s]+/).map((x) => x.trim().toUpperCase()).filter((x) => /^F\d+$/.test(x));
      else cur[key] = /^(none|-)$/i.test(f[2].trim()) ? '' : f[2].trim();
    } else cur.lines.push(line);
  }
  return beats.map(({ lines, ...b }) => ({ ...b, narration: lines.join('\n').trim() })).filter((b) => b.narration);
}

function scriptAndBeats(text) {
  const beats = parseBeats(text);
  if (!beats) return { script: text };
  return { script: beats.map((b) => b.narration).join('\n\n'), beats };
}
