// Writes an original narration script, returned as JSON that matches
// SCRIPT_SCHEMA, with a local model served by Ollama. The old video supplies
// the topic, never the words.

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

export function buildPrompt({ idea, cfg, avoidTitles = [], feedback }) {
  const s = cfg.script;
  const { target: words, max } = wordLimits(s);
  const lines = [
    `Topic inspiration: an older video titled "${idea.source.title}" (${idea.source.views.toLocaleString()} views, ${Math.round(idea.source.seconds / 60)} min long, ${idea.source.publishedAt.slice(0, 4)}).`,
    `Niche search term: ${idea.source.query}`,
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
async function askOllama({ fetchImpl, s, prompt }) {
  const url = `${s.ollamaUrl.replace(/\/$/, '')}/api/chat`;
  let res;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: s.ollamaModel,
        stream: false,
        format: SCRIPT_SCHEMA,
        ...(s.ollamaThink === undefined ? {} : { think: s.ollamaThink }),
        options: { num_ctx: s.ollamaNumCtx, temperature: s.ollamaTemperature },
        messages: [
          { role: 'system', content: SYSTEM },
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

export async function writeScript({ idea, cfg, avoidTitles, fetchImpl = globalThis.fetch, log = () => {} }) {
  const s = cfg.script;
  const { max: maxWords, target } = wordLimits(s);
  let feedback;
  const usage = { input_tokens: 0, output_tokens: 0 };

  for (let attempt = 1; attempt <= 2; attempt++) {
    const prompt = buildPrompt({ idea, cfg, avoidTitles, feedback });
    const reply = await askOllama({ fetchImpl, s, prompt });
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
