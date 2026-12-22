// A video from a recording: a podcast, a talk or a narration of your own.
//
// wbp from-audio <file> keeps the recording as output/<id>/narration.<ext>,
// writes it down word by word with Whisper (local/transcribe.py), and asks
// the editor for the title, description, tags and how to draw it. The words
// become the script, which waits for a person to read and approve, as any
// other. render.py then cuts the recording into one piece per scene instead
// of speaking the words, and draws each scene as usual.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { askOllama } from './scriptwriter.js';
import { toMarkdown } from './review.js';

export const TRANSCRIBE_PY = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'local', 'transcribe.py');
export const AUDIO = /\.(mp3|mpeg|mpga|m4a|aac|wav|ogg|oga|opus|flac|webm|mp4)$/i;
const expandHome = (p) => (p?.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p);

const META_SCHEMA = {
  type: 'object',
  properties: {
    title: { type: 'string' },
    angle: { type: 'string' },
    description: { type: 'string' },
    tags: { type: 'array', items: { type: 'string' } },
    visual_instructions: { type: 'string' },
  },
  required: ['title', 'angle', 'description', 'tags', 'visual_instructions'],
};

const META_SYSTEM = `You are the editor of a whiteboard-animation YouTube channel. You get the transcript of a recording (a podcast, a talk or a narration) that will be played as it is while drawings appear. You do not change the words; you write what goes around them.`;

export function metaPrompt({ text, language, cfg, name }) {
  const words = text.split(/\s+/);
  const excerpt = words.length > 2400 ? `${words.slice(0, 1600).join(' ')}\n[…]\n${words.slice(-600).join(' ')}` : text;
  return `The recording "${name}", in ${language || 'its own language'}. Transcript:

${excerpt}

Write, in the language of the recording:
- title: a YouTube title, under 70 characters, that says what the viewer learns; no clickbait, no emojis.
- angle: one sentence on the main idea.
- description: 2 to 4 short paragraphs for YouTube, then 3 to 6 key points as "- " lines. Only what the recording says.
- tags: 5 to 12 search terms.
- visual_instructions: how to draw it, in English, 2 to 4 sentences: the recurring objects and metaphors that fit (for software: laptops, servers, chat windows, robots for agents, notebooks for memory), and that there are no on-screen hosts. ${cfg.render?.look === 'color' ? 'Flat marker colour.' : 'Black marker line art.'}
Audience: ${cfg.script.audience}.`;
}

// Runs local/transcribe.py in the voice's Python, which has mlx-whisper.
export function runTranscribe(cfg, audio, out, { lang, append, spawnImpl = spawn } = {}) {
  const python = expandHome(cfg.render?.clone?.python ?? '~/wbp-tts/bin/python');
  if (!fs.existsSync(python)) throw new Error(`No Python at ${python}. Writing down a recording uses the voice's Python with mlx-whisper (docs/mac-mini-local.md, "A voice in another language").`);
  const env = { ...process.env, PYTHONUNBUFFERED: '1', ...(append ? { WBP_ACTIVITY: '1' } : {}) };
  if (fs.existsSync('/opt/homebrew/bin')) env.PATH = `/opt/homebrew/bin:${env.PATH ?? ''}`;
  const args = ['-u', TRANSCRIBE_PY, audio, out, ...(lang ? ['--lang', lang] : [])];
  return new Promise((resolve, reject) => {
    const child = spawnImpl(python, args, { cwd: cfg.paths.root, env, stdio: append ? 'pipe' : 'inherit' });
    if (append) {
      child.stdout.on('data', (b) => append(b.toString()));
      child.stderr.on('data', (b) => { const t = b.toString(); if (!/it\/s|%\||Fetching|warn/i.test(t)) append(t); });
    }
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(JSON.parse(fs.readFileSync(out, 'utf8'))) : reject(new Error(`transcribe.py exited with code ${code}`))));
  });
}

// file: the recording. title: yours, or the editor's. Returns the job, scripted.
export async function fromAudio(ctx, file, { title = '', lang = '', append, spawnImpl, name } = {}) {
  const { cfg, store, log } = ctx;
  if (!fs.existsSync(file)) throw new Error(`No file ${file}`);
  const shown = name || path.basename(file);
  if (!AUDIO.test(shown) && !AUDIO.test(file)) throw new Error(`${shown} is not a recording wbp knows (mp3, m4a, wav, ogg, flac, webm)`);
  const ext = (/\.(\w+)$/.exec(shown)?.[1] ?? 'mp3').toLowerCase().replace(/^(mpeg|mpga)$/, 'mp3');
  let job = store.create({
    source: { kind: 'audio', title: shown.replace(/\.[^.]+$/, ''), file: shown },
  });
  const dir = path.join(cfg.paths.output, job.id);
  fs.mkdirSync(dir, { recursive: true });
  const audio = path.join(dir, `narration.${ext}`);
  try {
    fs.copyFileSync(file, audio);
    log(`${job.id}: writing down ${shown} with Whisper...`);
    const n = await runTranscribe(cfg, audio, path.join(dir, 'narration.json'), { lang, append, spawnImpl });
    const minutes = n.duration / 60;
    log(`  ${n.words.length} words, ${minutes.toFixed(1)} min, language ${n.language}`);
    log('Asking the editor for the title, description, tags and how to draw it...');
    const res = await askOllama({
      fetchImpl: ctx.deps.fetch?.() ?? globalThis.fetch,
      s: cfg.script,
      system: META_SYSTEM,
      schema: META_SCHEMA,
      prompt: metaPrompt({ text: n.text, language: n.language, cfg, name: shown }),
      agent: 'editor',
      what: `title and description for ${shown}`,
    });
    const meta = JSON.parse(res.text);
    const script = {
      title: (title || meta.title || shown).trim(),
      angle: meta.angle?.trim() ?? '',
      description: meta.description?.trim() ?? '',
      tags: (meta.tags ?? []).map((t) => String(t).trim()).filter(Boolean).slice(0, 15),
      visual_instructions: meta.visual_instructions?.trim() ?? '',
      script: n.paragraphs.join('\n\n'),
      // The words are the recording's own: nothing here was written by a model to check.
      claims_to_verify: [],
    };
    job = store.update(job.id, {
      stage: 'scripted',
      script,
      scriptMeta: { words: n.words.length, model: res.model, recording: path.basename(audio), minutes: Number(minutes.toFixed(2)), language: n.language },
    }, `from the recording ${shown}`);
    fs.writeFileSync(path.join(dir, 'script.md'), toMarkdown(job).replace(
      /<!-- Job [^>]*-->/,
      `<!-- Job ${job.id}, from the recording ${shown}. The Script is what is said in it, as Whisper wrote it down: fix a misheard word if you like, but the recording is what is heard. Edit the title, description and visual instructions freely. Then: wbp approve ${job.id} -->`,
    ));
    log(`  "${script.title}" -> output/${job.id}/script.md. Read it, then approve it to render.`);
    return job;
  } catch (err) {
    store.fail(job.id, 'script', err);
    throw err;
  }
}
