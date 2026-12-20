// Settings live in wbp.config.json (no secrets); keys come from the environment
// or a .env file next to it.
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULTS = {
  niche: {
    // Search terms for the niche. Research looks for videos on these that did
    // well in the "old" window and checks how crowded the topic is now.
    queries: [],
    oldWindow: { from: '2018-01-01', to: '2020-12-31' },
    minViews: 1_000_000,
    // Old videos shorter than this are the ones worth "expanding".
    maxSourceSeconds: 600,
    recentMonths: 12,
    // A recent video above this many views counts as a strong competitor.
    competitorMinViews: 100_000,
    resultsPerQuery: 50,
    saturationChecksPerRun: 10,
    // Keep only old videos whose title has one of these words, e.g.
    // ["historia", "anécdota"] in a music niche. Empty keeps everything.
    titleMustInclude: [],
    // What the "how crowded is it now" search looks for; {topic} is the old
    // title cleaned up. E.g. "historia de la canción {topic}".
    saturationQuery: '{topic}',
    // "revive" (default) or "untold": see findIdeas in src/research.js.
    mode: 'revive',
    regionCode: 'US',
    relevanceLanguage: 'en',
  },
  script: {
    // Scripts come from a local model served by Ollama, so they cost nothing.
    // gemma4:31b is a 20 GB download and fits a 48 GB Mac with room for the
    // image model; gemma4:12b suits 16-24 GB.
    ollamaModel: 'gemma4:31b',
    ollamaUrl: 'http://localhost:11434',
    ollamaNumCtx: 16384,
    ollamaTemperature: 0.7,
    language: 'English',
    audience: 'curious adults with no background in the topic',
    channelVoice: 'calm, curious, precise; plain words; no hype',
    targetMinutes: 4,
    wordsPerMinute: 150,
    // A draft longer than targetMinutes x this is sent back once to be cut.
    maxLengthRatio: 1.15,
  },
  render: {
    // local/render.py draws, voices and animates on this Mac. "wbp ui" runs
    // it with this Python, the one that has mflux and whiteboard-animator
    // (docs/mac-mini-local.md, step 6), and this voice.
    python: '~/wbp-local/bin/python',
    voice: null, // a name from `ollama show phonon`, e.g. "Hugh"
    // Or narrate in the voice of a short recording (docs/mac-mini-local.md,
    // "A voice in another language"; or the Voice page in wbp ui):
    // { "refAudio": "voice/mi_voz.wav", "refText": "voice/mi_voz.txt", "lang": "es",
    //   "engine": "voxcpm2", "takes": 2 }
    // engine: "voxcpm2" keeps more of the speaker's accent; "qwen3" (default)
    // clones the timbre only. takes: tries per scene; Whisper picks the best.
    clone: null,
    // local engine: "sketch" (black marker line art) or "color" (ink outlines
    // with flat marker colour, the editorial-marker look).
    look: 'sketch',
    // How to draw recurring objects, so the image model gets them right, e.g.
    // "sombrero vueltiao: cream woven hat with black stripe bands".
    motifs: [],
    extraArgs: [], // more local/render.py options, e.g. ["--quantize", "4"]
  },
  ui: {
    port: 4777,
  },
  youtube: {
    categoryId: '27', // Education
    defaultLanguage: 'en',
    privacyStatus: 'private', // private | unlisted | public
    // When enabled, uploads go up private and YouTube publishes them at these
    // times (UTC), one slot per video, starting tomorrow.
    schedule: { enabled: false, timesUtc: ['15:00'], minDaysFromNow: 1 },
    maxUploadsPerRun: 1,
    notifySubscribers: true,
    // YouTube asks for this only for realistic content; whiteboard animation
    // is not. Set true if your videos depict realistic people or events.
    containsSyntheticMedia: false,
    disclosureLine:
      'Script researched and written with AI assistance and checked by a person. Drawings, narration and animation generated with AI.',
    defaultTags: [],
  },
  review: {
    // Every script waits for a person to read it, fix it and tick off its
    // claims. See README: YouTube treats unreviewed mass-produced AI video as spam.
    required: true,
  },
};

function merge(base, over) {
  if (over === undefined) return base;
  if (base === null || typeof base !== 'object' || Array.isArray(base)) return over;
  const out = { ...base };
  for (const [k, v] of Object.entries(over ?? {})) out[k] = merge(base[k], v);
  return out;
}

export function loadConfig(dir = process.cwd()) {
  const envFile = path.join(dir, '.env');
  if (fs.existsSync(envFile)) process.loadEnvFile(envFile);
  const file = process.env.WBP_CONFIG ?? path.join(dir, 'wbp.config.json');
  const user = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  for (const note of retiredSettings(user)) console.warn(`${path.basename(file)}: ${note}`);
  const cfg = merge(DEFAULTS, user);
  cfg.paths = {
    root: dir,
    data: path.join(dir, 'data'),
    output: path.join(dir, 'output'),
    configFile: file,
  };
  cfg.env = {
    youtubeApiKey: process.env.YOUTUBE_API_KEY,
    youtubeClientId: process.env.YOUTUBE_CLIENT_ID,
    youtubeClientSecret: process.env.YOUTUBE_CLIENT_SECRET,
  };
  return cfg;
}

// Claude and Golpo were removed: everything runs on local models now. Say so
// rather than ignore a config that still asks for them.
export function retiredSettings(user) {
  const notes = [];
  if (user.golpo) notes.push('the "golpo" section is ignored; videos are rendered locally with local/render.py.');
  if (user.script?.provider && user.script.provider !== 'ollama') notes.push(`script.provider "${user.script.provider}" is no longer supported; scripts come from Ollama (script.ollamaModel).`);
  if (user.render?.engine && user.render.engine !== 'local') notes.push(`render.engine "${user.render.engine}" is no longer supported; videos are rendered locally.`);
  return notes;
}

export function need(value, name, hint) {
  if (!value) throw new Error(`${name} is not set. ${hint}`);
  return value;
}
