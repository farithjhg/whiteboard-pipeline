// Writes an original narration script, returned as JSON that matches
// SCRIPT_SCHEMA, with a local model served by Ollama. The old video supplies
// the topic, never the words.
import { modelStep } from './activity.js';
import { listSources, fitSources, sourceBudget } from './sources.js';

export const SCRIPT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['title', 'angle', 'script', 'visual_instructions', 'description', 'tags', 'claims_to_verify'],
  properties: {
    title: { type: 'string', description: 'YouTube title, under 70 characters, accurate to the content' },
    angle: { type: 'string', description: 'One sentence: what this video adds that the older one did not' },
    script: { type: 'string', description: 'Narration only, exactly as it should be spoken' },
    visual_instructions: { type: 'string', description: 'Guidance for the animator: what to draw, recurring visual motifs' },
    description: { type: 'string', description: 'YouTube description, two or three short paragraphs' },
    tags: { type: 'array', items: { type: 'string' } },
    claims_to_verify: {
      type: 'array',
      items: { type: 'string' },
      description: 'Every specific number, date, name, quote or causal claim in the script, phrased so a person can check it',
    },
  },
};

const SYSTEM = `You write narration for an educational whiteboard-animation YouTube channel. A drawing appears every few seconds while a voice reads your script, so write for the ear: short sentences, concrete images that can be sketched, one idea at a time.

Rules:
- Write an original script. You are given the title of an older popular video only to show that people care about the topic. Do not try to recall or reproduce that video, its structure or its phrasing; find your own angle and go deeper than a short video could.
- Be accurate. Use only facts you are confident are well established. When something is uncertain or debated, say so in the narration. Never invent statistics, studies, quotes or dates. List every specific claim in claims_to_verify so a person can check it before the video is made.
- The first two sentences must make a viewer want to keep watching, without promising anything the video does not deliver.
- The script field is spoken text only: no headings, stage directions, markdown, bracketed notes, emoji or URLs.
- No calls to like, subscribe or comment in the script.
- The title and description must describe the video honestly; no clickbait that the content does not back up.`;

// The target leaves a little room under targetMinutes; a draft over the max
// is sent back once.
export function wordLimits(s) {
  return { target: Math.round(s.targetMinutes * s.wordsPerMinute * 0.92), max: Math.floor(s.targetMinutes * s.wordsPerMinute * s.maxLengthRatio) };
}

export function estimateMinutes(script, wordsPerMinute) {
  return wordCount(script) / wordsPerMinute;
}

export function buildPrompt({ idea, cfg, avoidTitles = [], feedback, sources = [] }) {
  const s = cfg.script;
  const { target: words, max } = wordLimits(s);
  const web = idea.source?.kind === 'web';
  const lines = [
    ...(web
      ? [`Topic: ${idea.source.title}`,
        'It is new, so do not rely on what you remember about it: take every fact from the sources below (pages a web search found), and list each fact you state in claims_to_verify so a person checks it. Sources marked (official) are the maker\'s own documentation and the source of truth: what the subject is, does and costs comes from them, and where another source disagrees, follow the official one. Take from the others only what the official ones do not cover (comparisons, alternatives, opinions), and say whose view it is. Where the sources say little, say so plainly.']
      : [`Topic inspiration: an older video titled "${idea.source.title}" (${idea.source.views.toLocaleString()} views, ${Math.round(idea.source.seconds / 60)} min long, ${idea.source.publishedAt.slice(0, 4)}).`,
        `Niche search term: ${idea.source.query}`]),
    ...(idea.research?.mode === 'untold'
      ? ['The video is a popular song. Your topic is the true story behind that song: who wrote it, for whom or about what, and how it became known. Tell only what is well documented; where accounts differ or you are unsure, say so in the narration and list it in claims_to_verify. Never invent people, places, dates or anecdotes.']
      : []),
    `Audience: ${s.audience}`,
    `Channel voice: ${s.channelVoice}`,
    `Language: ${s.language}`,
    `Length: about ${words} words of narration (${s.targetMinutes} minutes at ${s.wordsPerMinute} words per minute). Never go over ${max} words.`,
  ];
  if (avoidTitles.length) {
    lines.push(`The channel already has these videos; choose an angle that does not repeat them:\n${avoidTitles.map((t) => `- ${t}`).join('\n')}`);
  }
  if (sources.length) {
    lines.push(`Sources:\n\n${sources.map((x) => `[${x.id}]${x.kind === 'official' ? ' (official)' : ''} ${x.label}${x.url ? ` (${x.url})` : ''}${x.cut ? ' (shortened to fit)' : ''}\n${x.text}`).join('\n\n---\n\n')}`);
  }
  if (feedback) lines.push(`A previous draft had this problem; fix it: ${feedback}`);
  return lines.join('\n\n');
}

export function wordCount(text) {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

function validate(out) {
  for (const key of SCRIPT_SCHEMA.required) {
    if (out[key] === undefined) throw new Error(`Script JSON is missing "${key}"`);
  }
  if (!out.script.trim()) throw new Error('Script is empty');
  return out;
}

// Ollama's /api/chat with "format" set to a JSON schema constrains the reply
// to that schema. Runs on your own machine.
// agent and what name the step in wbp ui's activity panel.
export async function askOllama({ fetchImpl, s, prompt, system = SYSTEM, schema = SCRIPT_SCHEMA, temperature = s.ollamaTemperature, agent = 'scriptwriter', what = '' }) {
  return modelStep({ agent, model: s.ollamaModel, what }, () => callOllama({ fetchImpl, s, prompt, system, schema, temperature }));
}

async function callOllama({ fetchImpl, s, prompt, system, schema, temperature }) {
  const url = `${s.ollamaUrl.replace(/\/$/, '')}/api/chat`;
  let res;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: s.ollamaModel,
        stream: false,
        format: schema,
        ...(s.ollamaThink === undefined ? {} : { think: s.ollamaThink }),
        options: { num_ctx: s.ollamaNumCtx, temperature },
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: prompt },
        ],
      }),
    });
  } catch (err) {
    throw new Error(`Could not reach Ollama at ${s.ollamaUrl} (${err.message}). Is the Ollama app running?`);
  }
  const body = await res.text();
  if (!res.ok) {
    const hint = res.status === 404 ? ` Run: ollama pull ${s.ollamaModel}` : '';
    throw new Error(`Ollama answered ${res.status}: ${body.slice(0, 300)}${hint}`);
  }
  const msg = JSON.parse(body);
  if (msg.done_reason === 'length') throw new Error(`${s.ollamaModel} hit the context limit (script.ollamaNumCtx = ${s.ollamaNumCtx}) before finishing`);
  return {
    text: msg.message?.content ?? '',
    model: `ollama/${msg.model ?? s.ollamaModel}`,
    usage: { input_tokens: msg.prompt_eval_count ?? 0, output_tokens: msg.eval_count ?? 0 },
  };
}

// ---- stories: told in beats, from a checked fact brief ----

export const STORY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['title', 'angle', 'beats', 'visual_instructions', 'description', 'tags', 'claims_to_verify'],
  properties: {
    title: { type: 'string', description: 'YouTube title, under 70 characters, accurate to the story' },
    angle: { type: 'string', description: 'One sentence: the story this video tells' },
    beats: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['kind', 'facts', 'picture', 'sound', 'narration'],
        properties: {
          kind: { type: 'string', description: 'The beat of the arc this is, e.g. hook, setting, conflict' },
          facts: { type: 'array', items: { type: 'string' }, description: 'Ids of the brief facts this beat uses, e.g. ["F2", "F5"]' },
          picture: { type: 'string', description: 'In English: what the whiteboard drawing for this beat shows, concrete objects and people' },
          sound: { type: 'string', description: 'In English: what the viewer hears besides the voice, e.g. "music drops out; one slow accordion phrase", or "none"' },
          narration: { type: 'string', description: 'The words spoken in this beat, exactly as they should be said' },
        },
      },
    },
    visual_instructions: { type: 'string', description: 'Recurring characters and motifs across the drawings' },
    description: { type: 'string', description: 'YouTube description, two or three short paragraphs' },
    tags: { type: 'array', items: { type: 'string' } },
    claims_to_verify: {
      type: 'array',
      items: { type: 'string' },
      description: 'Every specific claim in the narration that is NOT one of the brief facts; ideally none',
    },
  },
};

const STORY_SYSTEM = `You are a storyteller (a cuentero) for a whiteboard-animation YouTube channel. A drawing appears for each part of the story while a voice tells it, so you write for the ear: short sentences, concrete images, people with names and places with smells and sounds.

Rules:
- Tell a true story. Use only the facts you are given, by their ids. Do not add names, dates, places, numbers, quotes or anecdotes that are not in them. If something would make the story better but is not a fact, leave it out, or say plainly that it is not known.
- You may describe feelings and scenes only as far as the facts support them, and say "dicen que" / "it is said" for anything disputed.
- Follow the arc you are given, one beat per step, in that order. A beat may be short.
- The hook comes first and must make a viewer stay without promising what the story does not deliver.
- narration is spoken text only: no headings, stage directions, markdown, bracketed notes, emoji or URLs. No calls to like, subscribe or comment.
- Never put a song's lyrics in the narration; the video quotes the song separately.
- The title and description must describe the story honestly.`;

export function arcFor(idea, cfg) {
  const arcs = cfg.story.arcs;
  // The niche's arc, else the song arc for a song idea, else the default.
  const name = arcs[idea.research?.arc] ? idea.research.arc : idea.research?.mode === 'untold' && arcs.song ? 'song' : cfg.story.defaultArc;
  const arc = arcs[name];
  if (!arc?.length) throw new Error(`No story arc "${name}" in story.arcs`);
  return { name, arc };
}

export function storyPrompt({ idea, brief, cfg, avoidTitles = [], feedback }) {
  const s = cfg.script;
  const { target: words, max } = wordLimits(s);
  const { arc } = arcFor(idea, cfg);
  const facts = brief.facts.filter((f) => f.done);
  const lines = [
    `Subject: ${brief.subject}`,
    ...(brief.summary ? [`What is known, in short: ${brief.summary}`] : []),
    `Facts you may use (checked by a person):\n${facts.map((f) => `${f.id}: ${f.text}`).join('\n')}`,
    ...(brief.openQuestions.length ? [`Not known; do not claim any of these:\n${brief.openQuestions.map((q) => `- ${q}`).join('\n')}`] : []),
    ...(brief.notes ? [`Notes from the channel: ${brief.notes}`] : []),
    `Arc, one beat each, in order:\n${arc.map((b, i) => `${i + 1}. ${b.kind}: ${b.purpose}`).join('\n')}`,
    `Audience: ${s.audience}`,
    `Channel voice: ${s.channelVoice}`,
    `Language of the narration, title and description: ${s.language}`,
    `Length: about ${words} words of narration in all beats together (${s.targetMinutes} minutes at ${s.wordsPerMinute} words per minute). Never go over ${max} words.`,
  ];
  if (avoidTitles.length) lines.push(`The channel already has these videos; do not repeat them:\n${avoidTitles.map((t) => `- ${t}`).join('\n')}`);
  if (feedback) lines.push(`A previous draft had this problem; fix it: ${feedback}`);
  return lines.join('\n\n');
}

// The narration of all beats, one paragraph each: what is spoken.
export function beatsNarration(beats) {
  return beats.map((b) => b.narration.trim()).filter(Boolean).join('\n\n');
}

function validateStory(out, brief) {
  for (const key of STORY_SCHEMA.required) {
    if (out[key] === undefined) throw new Error(`Story JSON is missing "${key}"`);
  }
  const beats = (out.beats ?? []).filter((b) => b.narration?.trim());
  if (!beats.length) throw new Error('Story has no narration');
  const known = new Set(brief.facts.filter((f) => f.done).map((f) => f.id));
  for (const b of beats) b.facts = (b.facts ?? []).map((f) => String(f).trim().toUpperCase()).filter((f) => known.has(f));
  return { ...out, beats };
}

export async function writeStory({ idea, brief, cfg, avoidTitles, fetchImpl = globalThis.fetch, log = () => {} }) {
  const s = cfg.script;
  const { max: maxWords, target } = wordLimits(s);
  let feedback;
  const usage = { input_tokens: 0, output_tokens: 0 };
  for (let attempt = 1; attempt <= 2; attempt++) {
    const prompt = storyPrompt({ idea, brief, cfg, avoidTitles, feedback });
    const reply = await askOllama({ fetchImpl, s, prompt, system: STORY_SYSTEM, schema: STORY_SCHEMA, agent: 'storyteller', what: 'the story, beat by beat' });
    usage.input_tokens += reply.usage.input_tokens;
    usage.output_tokens += reply.usage.output_tokens;
    let parsed;
    try {
      parsed = JSON.parse(reply.text);
    } catch {
      throw new Error(`${reply.model} returned text that is not JSON: ${reply.text.slice(0, 200)}`);
    }
    const out = validateStory(parsed, brief);
    const script = { ...out, script: beatsNarration(out.beats) };
    const words = wordCount(script.script);
    if (words <= maxWords) return { script, words, model: reply.model, usage, arc: arcFor(idea, cfg).name };
    feedback = `it was ${words} words; aim for ${target} and never exceed ${maxWords}.`;
    log(`Draft ran long (${words} words); asking for a shorter one`);
  }
  throw new Error(`Story still over ${maxWords} words after a retry`);
}

export async function writeScript({ idea, cfg, avoidTitles, fetchImpl = globalThis.fetch, log = () => {} }) {
  const s = cfg.script;
  const { max: maxWords, target } = wordLimits(s);
  let feedback;
  const usage = { input_tokens: 0, output_tokens: 0 };
  // Pages kept for the idea (a topic researched on the web): the script is written from them.
  const sources = idea.id && cfg.paths?.output ? fitSources(listSources(cfg, idea.id), sourceBudget(s)) : [];

  for (let attempt = 1; attempt <= 2; attempt++) {
    const prompt = buildPrompt({ idea, cfg, avoidTitles, feedback, sources });
    const reply = await askOllama({ fetchImpl, s, prompt, what: 'the script' });
    usage.input_tokens += reply.usage.input_tokens;
    usage.output_tokens += reply.usage.output_tokens;
    let parsed;
    try {
      parsed = JSON.parse(reply.text);
    } catch {
      throw new Error(`${reply.model} returned text that is not JSON: ${reply.text.slice(0, 200)}`);
    }
    const out = validate(parsed);
    const words = wordCount(out.script);
    if (words <= maxWords) return { script: out, words, model: reply.model, usage };
    feedback = `it was ${words} words; aim for ${target} and never exceed ${maxWords}.`;
    log(`Draft ran long (${words} words); asking for a shorter one`);
  }
  throw new Error(`Script still over ${maxWords} words after a retry`);
}
