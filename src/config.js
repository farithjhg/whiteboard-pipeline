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
    // claude: Claude API (paid per script). ollama: a local model (free).
    provider: 'claude',
    model: 'claude-opus-5-5',
    effort: 'high',
    language: 'English',
    audience: 'curious adults with no background in the topic',
    channelVoice: 'calm, curious, precise; plain words; no hype',
    targetMinutes: 4,
    wordsPerMinute: 150,
    // USD per million tokens, for the spend report.
    priceInputPerMTok: 4,
    priceOutputPerMTok: 20,
    // Used when provider is "ollama". gemma4:31b is a 20 GB download and fits
    // a 48 GB Mac with room for the image model; gemma4:12b suits 16-24 GB.
    ollamaModel: 'gemma4:31b',
    ollamaUrl: 'http://localhost:11434',
    ollamaNumCtx: 16384,
    ollamaTemperature: 0.7,
  },
  render: {
    // golpo: wbp render sends approved scripts to Golpo.
    // local: render with local/render.py on your own machine, then wbp attach.
    engine: 'golpo',
    // Used by "wbp ui" when engine is "local": the Python that has mflux and
    // whiteboard-animator (docs/mac-mini-local.md, step 6), and the voice.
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
    // Where the stories happen, for small lived-in details in the drawings,
    // e.g. "the Colombian Caribbean coast".
    setting: null,
    // Narration words per scene, local engine (30 is about 12 s per drawing;
    // 15 changes the picture about every 5 s).
    sceneWords: null,
    extraArgs: [], // more local/render.py options, e.g. ["--quantize", "4"]
  },
  ui: {
    port: 4777,
  },
  golpo: {
    baseUrl: 'https://api.golpoai.com',
    engine: 'golpo_sketch', // golpo_sketch | golpo_canvas | golpo_studio
    styleVariant: 'improved(beta)',
    narrationVoice: 'male-1',
    narrationLanguage: 'en',
    narrationInstructions: 'Warm, clear, unhurried explainer delivery.',
    backgroundTrack: 'documentary',
    enableColor: true,
    orientation: 'horizontal',
    scenePacing: 'normal',
    penAnimationStyle: null, // canvas/studio only: stylus | marker | pen
    // Longest video your Golpo plan allows (API Only: 10).
    maxMinutes: 10,
    maxConcurrentRenders: 3,
    pollDeadlineMinutes: 60,
    // API Only entry rate: 2 credits per second, 60 credits per USD.
    creditsPerSecond: 2,
    creditsPerUsd: 60,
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
      'Script researched and written with AI assistance and checked by a person. Animation and narration made with Golpo AI.',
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
  const cfg = merge(DEFAULTS, user);
  cfg.paths = {
    root: dir,
    data: path.join(dir, 'data'),
    output: path.join(dir, 'output'),
    configFile: file,
  };
  cfg.env = {
    golpoApiKey: process.env.GOLPO_API_KEY,
    youtubeApiKey: process.env.YOUTUBE_API_KEY,
    youtubeClientId: process.env.YOUTUBE_CLIENT_ID,
    youtubeClientSecret: process.env.YOUTUBE_CLIENT_SECRET,
  };
  return cfg;
}

export function need(value, name, hint) {
  if (!value) throw new Error(`${name} is not set. ${hint}`);
  return value;
}
