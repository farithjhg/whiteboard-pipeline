// The Voice page: record or upload a voice, turn it into a cloning reference
// (local/voice_prep.py), hear a test sentence in it (local/tts_clone.py), and
// make it the channel's narration voice (render.clone in wbp.config.json).
//
// Files live in <channel>/voice/:
//   <name>.wav, <name>.txt   the reference and its exact words
//   <name>.json              where it came from and the full transcript
//   originales/<name>.<ext>  the recording as it arrived
//   pruebas/<name>.wav       the last test sentence
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const LOCAL = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'local');
export const VOICE_PREP = path.join(LOCAL, 'voice_prep.py');
export const TTS_CLONE = path.join(LOCAL, 'tts_clone.py');
const NAME = /^[A-Za-z0-9_-]{1,48}$/;
const MAX_UPLOAD = 60 * 1024 * 1024;

const PARAGRAPHS = {
  es: 'Ajá, compadre, siéntese que le voy a echar el cuento. Yo me crie oyendo vallenato en la terraza de mi casa, con la radio prendida desde temprano. Y le digo una cosa: detrás de cada canción hay una historia de verdad, un amor, una pelea, un viaje. ¡Eso es lo bonito!',
  en: 'Pull up a chair, because this one is a good story. I grew up with music playing on the porch from early morning. And here is the thing: behind every song there is a real story, a love, a fight, a journey. That is what makes it worth telling!',
};
const TESTS = {
  es: 'Ajá, compadre, póngale cuidado a esta. Casi todo el mundo cree que esa canción la compuso Omar Geles. Pues no, señor. Esa canción tiene otro dueño, y una historia que duele.',
  en: 'Here is a story almost nobody tells. Everyone thinks they know who wrote this song. They are wrong, and the real story is better.',
};

const expandHome = (p) => (p?.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p);

export function voiceLang(cfg) {
  if (cfg.render.clone?.lang) return cfg.render.clone.lang;
  return /spanish|español|espanol/i.test(cfg.script?.language ?? '') ? 'es' : 'en';
}

export const cloneEngine = (cfg) => cfg.render.clone?.engine ?? 'voxcpm2';

// What every clone job takes from render.clone (the Voice page sets them).
// A test then sounds like the render will.
export function cloneSettings(cfg) {
  const c = cfg.render.clone ?? {};
  return {
    engine: cloneEngine(cfg), model: c.model ?? null, takes: c.takes ?? 1, lang: voiceLang(cfg),
    seed: Number.isInteger(c.seed) ? c.seed : null, style: c.style || null,
    mode: c.mode ?? 'hifi', steps: Number.isInteger(c.steps) ? c.steps : null, master: c.master !== false,
  };
}

// The seed a voice's last test was said from. The same seed says a sentence
// that did not change exactly as before; a new one is another take of every
// sentence, which sounds like the voice changed when only a word did.
export function testSeed(cfg, name) {
  try {
    const { testSeed: seed } = JSON.parse(fs.readFileSync(path.join(cfg.paths.root, 'voice', `${name}.json`), 'utf8'));
    return Number.isInteger(seed) ? seed : null;
  } catch {
    return null;
  }
}

// Merge keys into render.clone in wbp.config.json (null deletes one).
export function setClone(cfg, patch) {
  const file = cfg.paths.configFile;
  const json = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const clone = { ...(json.render?.clone ?? cfg.render.clone ?? {}) };
  for (const [k, v] of Object.entries(patch)) {
    if (v == null || v === '') delete clone[k];
    else clone[k] = v;
  }
  json.render = { ...(json.render ?? {}), clone };
  fs.writeFileSync(file, `${JSON.stringify(json, null, 2)}\n`);
  cfg.render.clone = clone;
  return clone;
}

export const ttsPython = (cfg) => expandHome(cfg.render.clone?.python ?? '~/wbp-tts/bin/python');

// Seconds of audio in a PCM WAV, from its header.
export function wavSeconds(file) {
  try {
    const fd = fs.openSync(file, 'r');
    const head = Buffer.alloc(44);
    fs.readSync(fd, head, 0, 44, 0);
    fs.closeSync(fd);
    const rate = head.readUInt32LE(24);
    const channels = head.readUInt16LE(22);
    const bits = head.readUInt16LE(34);
    if (!rate || !channels || !bits) return null;
    return Math.round(((fs.statSync(file).size - 44) / (rate * channels * (bits / 8))) * 10) / 10;
  } catch {
    return null;
  }
}

// A new, unused file name: the label cleaned up, or voz-<date>-<time>.
export function newName(dir, label) {
  const d = new Date();
  const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`;
  let base = String(label ?? '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || `voz-${stamp}`;
  let name = base;
  for (let n = 2; fs.existsSync(path.join(dir, `${name}.wav`)) || fs.existsSync(path.join(dir, `${name}.txt`)); n++) name = `${base}-${n}`;
  return name;
}

// Set render.clone in wbp.config.json, keeping every other setting as it is.
// A voice's files, relative to voice/: the recording, its words, its notes
// and its test.
function voiceFiles(d, name) {
  return [`${name}.wav`, `${name}.txt`, `${name}.json`, path.join('pruebas', `${name}.wav`)].filter((f) => fs.existsSync(path.join(d, f)));
}

export function useVoice(cfg, name) {
  const file = cfg.paths.configFile;
  const json = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const old = json.render?.clone ?? {};
  const clone = { ...old, refAudio: `voice/${name}.wav`, refText: `voice/${name}.txt`, lang: voiceLang(cfg) };
  json.render = { ...(json.render ?? {}), clone };
  fs.writeFileSync(file, `${JSON.stringify(json, null, 2)}\n`);
  cfg.render.clone = clone;
  return clone;
}

export function runPython(app, python, args, { stdin, append, task, cwd }) {
  const env = { ...process.env, PYTHONUNBUFFERED: '1', WBP_ACTIVITY: '1' };
  if (fs.existsSync('/opt/homebrew/bin')) env.PATH = `/opt/homebrew/bin:${env.PATH ?? ''}`;
  return new Promise((resolve, reject) => {
    const child = (app.spawn ?? spawn)(python, args, { cwd, env });
    const results = [];
    let err = '';
    let buf = '';
    task.kill = () => child.kill('SIGINT');
    child.stdout.on('data', (b) => {
      buf += b.toString();
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const l of lines) {
        if (l.startsWith('{')) {
          try {
            results.push(JSON.parse(l));
            continue;
          } catch {}
        }
        append(l);
      }
    });
    child.stderr.on('data', (b) => {
      err += b.toString();
      if (err.length > 20000) err = err.slice(-10000);
    });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (buf.startsWith('{')) {
        try {
          results.push(JSON.parse(buf));
        } catch {}
      }
      if (code === 0) return resolve(results);
      const tail = err.trim().split('\n').filter((l) => !l.includes('%|')).slice(-6).join('\n');
      reject(new Error(signal ? `Stopped (${signal})` : `${path.basename(args[0])} failed: ${tail || `exit code ${code}`}`));
    });
    if (stdin != null) child.stdin.end(stdin);
  });
}

async function readRaw(req, limit, HttpError) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new HttpError(413, `The file is over ${Math.round(limit / 1024 / 1024)} MB`);
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

export function voiceRoutes({ app, HttpError, send, serveFile, inside, readJson }) {
  const { cfg } = app;
  const dir = () => path.join(cfg.paths.root, 'voice');
  const busy = () => {
    const t = app.tasks.running('voice');
    if (t) throw new HttpError(409, `${t.label} is still running`);
  };
  const needPython = () => {
    const py = ttsPython(cfg);
    if (!fs.existsSync(py)) throw new HttpError(400, `No Python at ${py}. Set it up first (docs/mac-mini-local.md, "A voice in another language").`);
    return py;
  };
  const needVoice = (name) => {
    if (!NAME.test(name ?? '')) throw new HttpError(404, 'No such voice');
    const wav = path.join(dir(), `${name}.wav`);
    if (!fs.existsSync(wav)) throw new HttpError(404, `No voice called ${name}`);
    return wav;
  };

  function list() {
    const d = dir();
    const active = cfg.render.clone ? path.basename(cfg.render.clone.refAudio ?? '', '.wav') : null;
    const files = fs.existsSync(d) ? fs.readdirSync(d) : [];
    const voices = files
      .filter((f) => f.endsWith('.wav') && files.includes(f.replace(/\.wav$/, '.txt')))
      .map((f) => {
        const name = f.slice(0, -4);
        const metaFile = path.join(d, `${name}.json`);
        const meta = fs.existsSync(metaFile) ? JSON.parse(fs.readFileSync(metaFile, 'utf8')) : {};
        const test = path.join(d, 'pruebas', `${name}.wav`);
        return {
          name,
          text: fs.readFileSync(path.join(d, `${name}.txt`), 'utf8').trim(),
          seconds: wavSeconds(path.join(d, f)),
          source: meta.source ?? null,
          fullText: meta.full_text ?? null,
          createdAt: meta.createdAt ?? fs.statSync(path.join(d, f)).mtime.toISOString(),
          test: fs.existsSync(test) ? { url: `/voice-files/pruebas/${name}.wav?v=${fs.statSync(test).mtimeMs}`, text: meta.testText ?? null, seed: meta.testSeed ?? null, style: meta.testStyle ?? null } : null,
          active: name === active,
        };
      })
      .sort((a, b) => (b.active - a.active) || b.createdAt.localeCompare(a.createdAt));
    const lang = voiceLang(cfg);
    const pf = path.join(d, 'pronunciation.json');
    let pronunciations = {};
    try { pronunciations = fs.existsSync(pf) ? JSON.parse(fs.readFileSync(pf, 'utf8')) : {}; } catch {}
    const c = cfg.render.clone ?? {};
    return { lang, python: ttsPython(cfg), ready: fs.existsSync(ttsPython(cfg)), active, voices,
      engine: cloneEngine(cfg), master: c.master !== false, seed: Number.isInteger(c.seed) ? c.seed : null, style: c.style ?? null, pronunciations, paragraph: PARAGRAPHS[lang] ?? PARAGRAPHS.en, testText: TESTS[lang] ?? TESTS.en };
  }

  return async function route(req, res, pathname, url) {
    let g;
    if (req.method === 'GET' && pathname === '/api/voice') return send(res, 200, list()), true;

    if (req.method === 'POST' && pathname === '/api/voice/recordings') {
      // Raw audio in the body. JSON, forms and text are refused, so another
      // site's page can't post here without a CORS preflight we never answer.
      const type = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
      if (!/^(audio|video)\/[a-z0-9.+-]+$/.test(type) && type !== 'application/octet-stream') throw new HttpError(415, 'Send the recording as audio');
      busy();
      const python = needPython();
      const body = await readRaw(req, MAX_UPLOAD, HttpError);
      if (body.length < 2000) throw new HttpError(400, 'The recording is empty or too short');
      const d = dir();
      fs.mkdirSync(path.join(d, 'originales'), { recursive: true });
      const name = newName(d, url.searchParams.get('name'));
      const ext = /^[a-z0-9]{1,5}$/.test(url.searchParams.get('ext') ?? '') ? url.searchParams.get('ext') : 'audio';
      const original = path.join(d, 'originales', `${name}.${ext}`);
      fs.writeFileSync(original, body);
      const source = url.searchParams.get('source') === 'upload' ? 'upload' : 'browser';
      const lang = voiceLang(cfg);
      const task = app.tasks.start({ action: 'voice', label: `Prepare voice ${name}` }, async (append, t) => {
        append(`Got ${(body.length / 1024 / 1024).toFixed(1)} MB (${type}), saved as voice/originales/${name}.${ext}`);
        const out = path.join(d, `${name}.wav`);
        // VoxCPM2 continues the recording and does better with a longer one
        // (its authors suggest 5-30 s). render.clone.clean: false keeps the
        // room noise in.
        const max = cloneEngine(cfg) === 'voxcpm2' ? '25' : '14';
        const clean = cfg.render.clone?.clean === false ? ['--no-clean'] : [];
        const [r] = await runPython(app, python, [VOICE_PREP, original, out, '--lang', lang, '--max-seconds', max, ...clean], { append, task: t, cwd: cfg.paths.root });
        if (!r?.text) throw new Error('voice_prep.py gave no transcript');
        fs.writeFileSync(path.join(d, `${name}.txt`), `${r.text}\n`);
        fs.writeFileSync(path.join(d, `${name}.json`), `${JSON.stringify({ source, original: `originales/${name}.${ext}`, full_text: r.full_text, start: r.start, end: r.end, cleaned: r.cleaned ?? null, createdAt: new Date().toISOString() }, null, 2)}\n`);
        append(`Kept ${r.seconds} s: "${r.text}"`);
      });
      task.voice = name;
      return send(res, 202, { ...app.tasks.summary(task), voice: name }), true;
    }

    if (req.method === 'PUT' && (g = /^\/api\/voice\/([^/]+)\/text$/.exec(pathname))) {
      needVoice(g[1]);
      const { text } = await readJson(req);
      if (typeof text !== 'string' || !text.trim()) throw new HttpError(400, 'The text is empty');
      fs.writeFileSync(path.join(dir(), `${g[1]}.txt`), `${text.trim()}\n`);
      return send(res, 200, list()), true;
    }

    if (req.method === 'POST' && (g = /^\/api\/voice\/([^/]+)\/test$/.exec(pathname))) {
      const wav = needVoice(g[1]);
      const body = await readJson(req);
      const { text } = body;
      const say = typeof text === 'string' && text.trim() ? text.trim().slice(0, 600) : list().testText;
      busy();
      const python = needPython();
      const name = g[1];
      const d = dir();
      fs.mkdirSync(path.join(d, 'pruebas'), { recursive: true });
      // "Try a new seed" draws one; otherwise the take heard last goes on,
      // with the same words or others, and for a voice never tested the
      // channel's kept seed.
      const settings = cloneSettings(cfg);
      settings.seed = body.newSeed ? null : testSeed(cfg, name) ?? settings.seed;
      if (typeof body.style === 'string') settings.style = body.style.trim().slice(0, 200) || null;
      const job = {
        ...settings,
        ref_audio: wav,
        ref_text: fs.readFileSync(path.join(d, `${name}.txt`), 'utf8').trim(),
        items: [{ text: say, out: path.join(d, 'pruebas', `${name}.wav`) }],
      };
      const task = app.tasks.start({ action: 'voice', label: `Test voice ${name}` }, async (append, t) => {
        append(`Loading ${job.engine === 'voxcpm2' ? 'VoxCPM2' : 'Qwen3-TTS'} and speaking the test sentence (about a minute the first time)...`);
        const [r] = await runPython(app, python, [TTS_CLONE], { stdin: JSON.stringify(job), append, task: t, cwd: cfg.paths.root });
        const metaFile = path.join(d, `${name}.json`);
        const meta = fs.existsSync(metaFile) ? JSON.parse(fs.readFileSync(metaFile, 'utf8')) : {};
        fs.writeFileSync(metaFile, `${JSON.stringify({ ...meta, testText: say, testSeed: r?.base_seed ?? r?.seed ?? null, testStyle: job.style }, null, 2)}\n`);
        append(`Test ready: ${r?.seconds ?? '?'} s${r?.note ?? ''}`);
      });
      return send(res, 202, { ...app.tasks.summary(task), voice: name }), true;
    }

    // Seed, delivery hint and polish for every narration:
    // {seed: int|null, style: str|null, master: bool}
    if (req.method === 'PUT' && pathname === '/api/voice/settings') {
      const body = await readJson(req);
      if (!cfg.render.clone) throw new HttpError(400, 'Pick a voice first ("Use this voice")');
      const patch = {};
      if ('seed' in body) {
        if (body.seed !== null && !(Number.isInteger(body.seed) && body.seed >= 0 && body.seed < 2 ** 31)) throw new HttpError(400, 'The seed is a whole number');
        patch.seed = body.seed;
      }
      if ('style' in body) {
        if (body.style !== null && typeof body.style !== 'string') throw new HttpError(400, 'The style is text');
        patch.style = body.style?.trim().slice(0, 200) || null;
      }
      if ('master' in body) {
        if (typeof body.master !== 'boolean') throw new HttpError(400, 'master is true or false');
        patch.master = body.master ? null : false; // on is the default, so it isn't written
      }
      setClone(cfg, patch);
      return send(res, 200, list()), true;
    }

    // How to say names: voice/pronunciation.json, {"Oñate": "Oñáte"}
    if (req.method === 'PUT' && pathname === '/api/voice/pronunciations') {
      const { words } = await readJson(req);
      if (!Array.isArray(words) || words.length > 300) throw new HttpError(400, 'words is a list of {word, say}');
      const out = {};
      for (const w of words) {
        const k = String(w?.word ?? '').trim().slice(0, 60), v = String(w?.say ?? '').trim().slice(0, 120);
        if (k && v) out[k] = v;
      }
      fs.mkdirSync(dir(), { recursive: true });
      fs.writeFileSync(path.join(dir(), 'pronunciation.json'), `${JSON.stringify(out, null, 2)}\n`);
      return send(res, 200, list()), true;
    }

    if (req.method === 'POST' && (g = /^\/api\/voice\/([^/]+)\/use$/.exec(pathname))) {
      needVoice(g[1]);
      await readJson(req);
      useVoice(cfg, g[1]);
      return send(res, 200, list()), true;
    }

    // Rename a voice: its files, the channel's setting if it narrates, and
    // the videos that chose it.
    if (req.method === 'POST' && (g = /^\/api\/voice\/([^/]+)\/rename$/.exec(pathname))) {
      busy();
      needVoice(g[1]);
      const from = g[1];
      const to = String((await readJson(req)).to ?? '').trim().replace(/\s+/g, '_');
      if (!NAME.test(to)) throw new HttpError(400, 'A name is 1 to 48 letters, digits, - or _');
      if (to === from) return send(res, 200, list()), true;
      if (voiceFiles(dir(), to).length) throw new HttpError(409, `There is already a voice called ${to}`);
      for (const f of voiceFiles(dir(), from)) fs.renameSync(path.join(dir(), f), path.join(dir(), f.replace(from, to)));
      if (path.basename(cfg.render.clone?.refAudio ?? '', '.wav') === from) useVoice(cfg, to);
      const store = app.ctx().store;
      for (const job of store.all()) {
        if (job.voice?.kind === 'clone' && job.voice.name === from) store.update(job.id, { voice: { kind: 'clone', name: to } });
      }
      return send(res, 200, list()), true;
    }

    // Delete a voice: it goes to voice/deleted/, from where it can be put
    // back by hand. Not the one narrating new videos, nor one a video waiting
    // to be rendered has chosen.
    if (req.method === 'DELETE' && (g = /^\/api\/voice\/([^/]+)$/.exec(pathname))) {
      busy();
      needVoice(g[1]);
      const name = g[1];
      if (path.basename(cfg.render.clone?.refAudio ?? '', '.wav') === name) {
        throw new HttpError(409, `${name} narrates new videos. Use another voice for narration first.`);
      }
      const users = app.ctx().store.all().filter((j) => j.voice?.kind === 'clone' && j.voice.name === name && !['rendered', 'uploaded', 'rejected'].includes(j.stage));
      if (users.length) throw new HttpError(409, `${users.map((j) => j.script?.title ?? j.source?.title ?? j.id).join(', ')} ${users.length > 1 ? 'are' : 'is'} narrated by ${name}. Change ${users.length > 1 ? 'their' : 'its'} voice first.`);
      const bin = path.join(dir(), 'deleted', `${name}-${new Date().toISOString().replace(/[:.]/g, '-')}`);
      fs.mkdirSync(bin, { recursive: true });
      // The test keeps its folder: it has the recording's own file name, and
      // moved next to it, took its place.
      for (const f of voiceFiles(dir(), name)) {
        fs.mkdirSync(path.dirname(path.join(bin, f)), { recursive: true });
        fs.renameSync(path.join(dir(), f), path.join(bin, f));
      }
      return send(res, 200, { ...list(), deleted: path.relative(cfg.paths.root, bin) }), true;
    }

    if (req.method === 'GET' && (g = /^\/voice-files\/(.+)$/.exec(pathname))) {
      const rel = decodeURIComponent(g[1]);
      if (!rel.endsWith('.wav')) throw new HttpError(404, 'Not found');
      return serveFile(req, res, inside(path.resolve(dir()), rel)), true;
    }
    return false;
  };
}
