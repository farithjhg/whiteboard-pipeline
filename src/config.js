// Settings live in wbp.config.json (no secrets); keys come from the environment
// or a .env file next to it.
import fs from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';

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
    // "explainer": idea -> script, claims ticked at the end (the original flow).
    // "story": idea -> fact brief (you tick every fact) -> a story told in
    // beats that uses only the ticked facts. See docs/pipeline-design.md.
    format: 'explainer',
  },
  story: {
    // The arc a story follows, by name. Song ideas (niche.mode "untold") use
    // "song"; everything else uses defaultArc.
    defaultArc: 'story',
    arcs: {
      song: [
        { kind: 'hook', purpose: 'a moment or a question from the story that makes the viewer stay; no answer yet' },
        { kind: 'setting', purpose: 'the place and the time, in concrete images' },
        { kind: 'people', purpose: 'who wrote the song and who or what it was about' },
        { kind: 'conflict', purpose: 'what went wrong or what was at stake' },
        { kind: 'turn', purpose: 'how and when the song was written, the decision or the change' },
        { kind: 'the song’s life', purpose: 'how it was recorded, who sang it, how it became known' },
        { kind: 'legacy', purpose: 'why it still matters, to whom' },
        { kind: 'close', purpose: 'a last image or line that answers the hook' },
      ],
      person: [
        { kind: 'hook', purpose: 'a defining moment of this person, without the answer yet' },
        { kind: 'origins', purpose: 'where and how they started' },
        { kind: 'struggle', purpose: 'what stood in their way' },
        { kind: 'breakthrough', purpose: 'what changed and why' },
        { kind: 'peak', purpose: 'their best-known work or moment' },
        { kind: 'legacy', purpose: 'what remains of them' },
        { kind: 'close', purpose: 'a last image that answers the hook' },
      ],
      story: [
        { kind: 'hook', purpose: 'a moment or a question that makes the viewer stay' },
        { kind: 'setting', purpose: 'where and when, in concrete images' },
        { kind: 'conflict', purpose: 'what was at stake' },
        { kind: 'turn', purpose: 'what changed' },
        { kind: 'outcome', purpose: 'what happened in the end' },
        { kind: 'close', purpose: 'a last image or line that answers the hook' },
      ],
    },
    // Ask for a source on every ticked fact before a story is written.
    requireSources: false,
  },
  sources: {
    // Look up each new idea on Wikipedia in this language ("es"), keep the
    // article as its first source, and draw the brief from it. null: off.
    // channel.json: "wikipedia": true uses its languageCode.
    wikipedia: null,
  },
  sound: {
    // The music the channel may use, each with its licence: music/library.json
    // ("wbp music add"). "wbp sound <id>" plans which of it plays under each
    // beat (output/<id>/sound.json); render mixes from that plan.
    library: 'music/library.json',
    bedVolume: 0.25, // music under the narration, before it dips for the voice
    cueVolume: 0.6, // a melody or sting for one beat
    interludeMax: 12, // seconds of melody, at most, in a pause after a beat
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
    // engine: "voxcpm2" (default) keeps more of the speaker's accent; "qwen3"
    // clones the timbre only. takes: tries per scene; Whisper picks the best.
    // mode: "hifi" (default) or "continue" (VoxCPM2). steps: 4-30 (16).
    // master: false skips the EQ and compressor. clean: false keeps the room
    // noise in new recordings (the Voice page).
    clone: null,
    // local engine: "sketch" (black marker line art) or "color" (ink outlines
    // with flat marker colour, the editorial-marker look).
    look: 'sketch',
    // How to draw recurring objects, so the image model gets them right, e.g.
    // "sombrero vueltiao: cream woven hat with black stripe bands". A motif is
    // found by its name, the name's last word ("accordion" for "vallenato
    // accordion") and more names after "|": "sombrero vueltiao|hat: ...".
    motifs: [],
    // Where the stories happen, for small lived-in details in the drawings,
    // e.g. "the Colombian Caribbean coast".
    setting: null,
    // Narration words per scene, local engine (30 is about 12 s per drawing;
    // 15 changes the picture about every 5 s).
    sceneWords: null,
    // "burn": the subtitles are written under each drawing, in a white band
    // the drawing makes room for (subtitlesBand of the frame's height); the
    // .srt still goes to YouTube as a track. "track": only the .srt.
    subtitles: 'burn',
    subtitlesBand: 0.16,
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
  // The agents are the same for every channel; these make them this one's.
  agents: {
    // Language of the narration ("es", "en"); default: the cloned voice's
    // language, else the channel's languageCode, else "en".
    language: null,
    proofread: {
      // How this channel writes, in plain words: what to keep, what to fix.
      guide: '',
      // Words and phrases that are deliberate (slang, regional speech, jargon):
      // never "corrected".
      keep: [],
      // Names and terms spelled exactly so (people, places, products).
      terms: [],
    },
    check: {
      // LUFS of the finished video; YouTube plays at -14.
      loudness: -14,
      // Words the reviewer should not flag (ones Whisper mishears).
      ignore: [],
      // Look at the recurring characters again with the vision model.
      vision: true,
    },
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
  // The channel's own .env, read for this channel only: one App can serve
  // several channels, and one channel's keys must never reach another. A key
  // set in the shell still counts when the .env does not have it.
  const envFile = path.join(dir, '.env');
  const own = fs.existsSync(envFile) ? parseEnv(fs.readFileSync(envFile, 'utf8')) : {};
  const key = (name) => own[name] ?? process.env[name];
  const file = process.env.WBP_CONFIG ?? path.join(dir, 'wbp.config.json');
  const user = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  for (const note of retiredSettings(user)) console.warn(`${path.basename(file)}: ${note}`);
  const channelFile = path.join(dir, 'channel.json');
  const channel = fs.existsSync(channelFile) ? JSON.parse(fs.readFileSync(channelFile, 'utf8')) : null;
  const cfg = merge(DEFAULTS, channel ? merge(user, channelSettings(channel)) : user);
  cfg.channel = channel;
  cfg.paths = {
    root: dir,
    data: path.join(dir, 'data'),
    output: path.join(dir, 'output'),
    library: null,
    configFile: file,
  };
  cfg.paths.library = path.resolve(dir, cfg.sound.library);
  cfg.env = {
    youtubeApiKey: key('YOUTUBE_API_KEY'),
    youtubeClientId: key('YOUTUBE_CLIENT_ID'),
    youtubeClientSecret: key('YOUTUBE_CLIENT_SECRET'),
    braveSearchApiKey: key('BRAVE_SEARCH_API_KEY'), // web search (src/websearch.js)
    serperApiKey: key('SERPER_API_KEY'), // web search, if no Brave key
    serpapiApiKey: key('SERPAPI_API_KEY'), // web search (serpapi.com)
    ollamaApiKey: key('OLLAMA_API_KEY'), // web search, if neither
  };
  return cfg;
}

// channel.json, the channel profile: who the channel is, in one place. Its
// fields win over the same settings in wbp.config.json.
//   name, language ("Spanish"), languageCode ("es"), region ("CO"), audience,
//   voice (how the narration sounds), format ("story" | "explainer"),
//   arc (default story arc), arcs (more or replaced arcs), look, motifs,
//   subtitles ("burn" under the drawings, or "track" only),
//   wikipedia (true: look ideas up in languageCode's Wikipedia; or "es"),
//   agents (how the proofreader and the final reviewer judge this channel)
// The narration's language, for the agents.
export function agentLanguage(cfg) {
  return cfg.agents?.language ?? cfg.render?.clone?.lang ?? cfg.youtube?.defaultLanguage ?? cfg.niche?.relevanceLanguage ?? 'en';
}

export function channelSettings(c) {
  const out = { niche: {}, script: {}, story: {}, render: {}, youtube: {}, sources: {} };
  if (c.language) out.script.language = c.language;
  if (c.languageCode) {
    out.niche.relevanceLanguage = c.languageCode;
    out.youtube.defaultLanguage = c.languageCode;
  }
  if (c.region) out.niche.regionCode = c.region;
  if (c.audience) out.script.audience = c.audience;
  if (c.voice) out.script.channelVoice = c.voice;
  if (c.format) out.script.format = c.format;
  if (c.arc) out.story.defaultArc = c.arc;
  if (c.arcs) out.story.arcs = c.arcs;
  if (c.wikipedia) out.sources.wikipedia = c.wikipedia === true ? c.languageCode ?? 'en' : String(c.wikipedia);
  if (c.look) out.render.look = c.look;
  if (c.motifs) out.render.motifs = c.motifs;
  if (c.subtitles) out.render.subtitles = c.subtitles;
  if (c.agents) out.agents = c.agents;
  return out;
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
