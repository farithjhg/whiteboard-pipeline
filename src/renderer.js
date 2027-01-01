// Runs local/render.py, the local renderer, for wbp ui and the director.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const RENDER_PY = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'local', 'render.py');
const expandHome = (p) => (p?.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p);

// The seed a voice's last test was said from (voice/<name>.json, written by
// the Voice page). The same seed says a sentence that did not change exactly
// as before; a new one is another take of every sentence, which sounds like
// the voice changed when only a word did.
export function testSeed(cfg, name) {
  try {
    const { testSeed: seed } = JSON.parse(fs.readFileSync(path.join(cfg.paths.root, 'voice', `${name}.json`), 'utf8'));
    return Number.isInteger(seed) ? seed : null;
  } catch {
    return null;
  }
}

// improveNotes: {scene: note}, scenes the director sends back to the art director.
// The voice a video is narrated in: its own choice (job.voice: {kind:
// "clone", name} for a recording on the Voice page, {kind: "system", name}
// for a Phonon voice), else the channel's (render.clone, else render.voice).
// Returns the clone settings, or null for a system voice. Its seed is the one
// kept on the Voice page, else that of the voice's last test, so the video
// sounds like what was heard there. A kept seed is a take of the channel's
// voice: another voice goes by its own test first.
export function cloneFor(cfg, voice) {
  const r = cfg.render;
  if (voice?.kind === 'system') return null;
  const own = r.clone?.refAudio ? path.basename(r.clone.refAudio, '.wav') : null;
  if (voice?.kind === 'clone' && voice.name) {
    const lang = r.clone?.lang ?? (/spanish|español|espanol/i.test(cfg.script?.language ?? '') ? 'es' : 'en');
    const seed = voice.name === own ? r.clone.seed ?? testSeed(cfg, own) : testSeed(cfg, voice.name);
    return { ...(r.clone ?? {}), seed, lang, refAudio: `voice/${voice.name}.wav`, refText: `voice/${voice.name}.txt` };
  }
  return r.clone ? { ...r.clone, seed: r.clone.seed ?? testSeed(cfg, own) } : null;
}

// In words, for the page and the log.
export function voiceLabel(cfg, voice) {
  const c = cloneFor(cfg, voice);
  if (c) return `your voice (${path.basename(c.refAudio, '.wav')})`;
  const name = voice?.kind === 'system' ? voice.name : cfg.render.voice;
  return name ? `${name} (system voice)` : 'the system voice';
}

export function renderCommand(cfg, id, { redraw = false, improve = null, note = '', improveNotes = null, voice: chosen = null } = {}) {
  const r = cfg.render;
  const python = expandHome(r.python);
  const c = cloneFor(cfg, chosen);
  const system = chosen?.kind === 'system' ? chosen.name : r.voice;
  const voice = c
    ? ['--tts', 'clone', '--ref-audio', c.refAudio, '--ref-text', c.refText, '--lang', c.lang ?? 'es', ...(c.engine ? ['--tts-engine', c.engine] : []), ...(c.takes ? ['--tts-takes', String(c.takes)] : []), ...(Number.isInteger(c.seed) ? ['--tts-seed', String(c.seed)] : []), ...(c.style ? ['--tts-style', c.style] : []), ...(c.mode ? ['--tts-mode', c.mode] : []), ...(Number.isInteger(c.steps) ? ['--tts-steps', String(c.steps)] : []), ...(c.master === false ? ['--no-tts-master'] : []), ...(c.python ? ['--tts-python', expandHome(c.python)] : []), ...(c.model ? ['--tts-model', c.model] : [])]
    : system ? ['--voice', system] : [];
  const look = [...(r.sceneWords ? ['--scene-words', String(r.sceneWords)] : []), ...(r.look && r.look !== 'sketch' ? ['--look', r.look] : []), ...(r.setting ? ['--setting', r.setting] : []), ...(r.motifs ?? []).flatMap((m) => ['--motif', m]), ...(redraw ? ['--redraw-prompts'] : []), ...(improve ? ['--improve', String(improve), ...(note ? ['--note', note] : [])] : []), ...(improveNotes && Object.keys(improveNotes).length ? ['--improve-notes', JSON.stringify(improveNotes)] : [])];
  // render.py finds music/library.json on its own; a library elsewhere is named.
  const library = cfg.sound?.library && cfg.sound.library !== 'music/library.json' ? ['--library', cfg.paths.library] : [];
  const loud = cfg.agents?.check?.loudness;
  const band = r.subtitles === 'track' ? [] : ['--subtitles-band', String(r.subtitlesBand ?? 0.16)];
  const level = typeof loud === 'number' && loud !== -14 ? ['--loudness', String(loud)] : [];
  const args = [RENDER_PY, path.join(cfg.paths.output, id), ...voice, ...look, ...band, ...level, ...library, ...(r.extraArgs ?? [])];
  // caffeinate keeps the Mac awake for a long render.
  return process.platform === 'darwin' && fs.existsSync('/usr/bin/caffeinate') ? ['/usr/bin/caffeinate', ['-i', python, '-u', ...args]] : [python, ['-u', ...args]];
}

// Runs render.py. With append (wbp ui), it runs on its own, apart from the
// App: its output goes to output/<id>/local/render.log, read from there line
// by line, and render.lock says which process it is. Closing or restarting
// the App does not stop it; the App, started again, follows it from the log
// (followRender). Without append, its output goes to the terminal.
export const renderFiles = (cfg, id) => {
  const dir = path.join(cfg.paths.output, id, 'local');
  return { dir, log: path.join(dir, 'render.log'), lock: path.join(dir, 'render.lock'), exit: path.join(dir, 'render.exit') };
};

export const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
};

// The render of this job still running on its own, or null.
export function liveRender(cfg, id) {
  const f = renderFiles(cfg, id);
  let lock;
  try {
    lock = JSON.parse(fs.readFileSync(f.lock, 'utf8'));
  } catch {
    return null;
  }
  if (Number.isInteger(lock.pid) && alive(lock.pid)) return lock;
  fs.rmSync(f.lock, { force: true });
  return null;
}

// Every render running on its own in this channel: [{id, pid, startedAt}].
export function liveRenders(cfg) {
  if (!fs.existsSync(cfg.paths.output)) return [];
  return fs.readdirSync(cfg.paths.output).flatMap((id) => {
    const lock = fs.existsSync(renderFiles(cfg, id).lock) ? liveRender(cfg, id) : null;
    return lock ? [{ id, ...lock }] : [];
  });
}

// Reads what the log gains, from `from` on, into append, until stop() says so.
function tail(file, append, from = 0) {
  let pos = from;
  const read = () => {
    let fd;
    try {
      fd = fs.openSync(file, 'r');
    } catch {
      return;
    }
    try {
      const size = fs.fstatSync(fd).size;
      if (size < pos) pos = 0;
      while (pos < size) {
        const buf = Buffer.alloc(Math.min(1 << 20, size - pos));
        const n = fs.readSync(fd, buf, 0, buf.length, pos);
        if (!n) break;
        pos += n;
        append(buf.subarray(0, n).toString());
      }
    } finally {
      fs.closeSync(fd);
    }
  };
  const timer = setInterval(read, 500);
  return () => {
    clearInterval(timer);
    read();
  };
}

const exitCode = (f) => {
  try {
    return Number(fs.readFileSync(f.exit, 'utf8').trim());
  } catch {
    return null;
  }
};

export function runRender(cfg, id, { append, task = {}, spawnImpl, ...opts } = {}) {
  const python = expandHome(cfg.render.python);
  if (!fs.existsSync(python)) throw new Error(`No Python at ${python}. Create it (docs/mac-mini-local.md, step 6) or set render.python in wbp.config.json.`);
  const [cmd, args] = renderCommand(cfg, id, opts);
  // WBP_ACTIVITY: the models' steps for the activity panel (local/agentlog.py).
  const env = { ...process.env, PYTHONUNBUFFERED: '1', ...(append ? { WBP_ACTIVITY: '1' } : {}) };
  // ffmpeg from Homebrew, even when the UI was started from a bare shell.
  if (fs.existsSync('/opt/homebrew/bin')) env.PATH = `/opt/homebrew/bin:${env.PATH ?? ''}`;
  (append ?? console.log)(`$ ${path.basename(python)} local/render.py output/${id}, narrated by ${voiceLabel(cfg, opts.voice)}`);
  if (!append) {
    return new Promise((resolve, reject) => {
      const child = (spawnImpl ?? spawn)(cmd, args, { cwd: cfg.paths.root, env, stdio: 'inherit' });
      child.on('error', reject);
      child.on('close', (code, signal) => (code === 0 ? resolve() : reject(new Error(signal ? `Render stopped (${signal})` : `render.py exited with code ${code}`))));
    });
  }
  const f = renderFiles(cfg, id);
  const other = liveRender(cfg, id);
  if (other) throw new Error(`${id} is already rendering (process ${other.pid}, started ${new Date(other.startedAt).toLocaleString()})`);
  fs.mkdirSync(f.dir, { recursive: true });
  fs.writeFileSync(f.log, '');
  fs.rmSync(f.exit, { force: true });
  // sh writes render.py's exit code when it ends, so an App started later
  // still learns how it went.
  env.WBP_RENDER_LOG = f.log;
  env.WBP_RENDER_EXIT = f.exit;
  const script = '"$@" >>"$WBP_RENDER_LOG" 2>&1; code=$?; echo $code >"$WBP_RENDER_EXIT"; exit $code';
  return new Promise((resolve, reject) => {
    const child = (spawnImpl ?? spawn)('/bin/sh', ['-c', script, 'sh', cmd, ...args], { cwd: cfg.paths.root, env, stdio: 'ignore', detached: true });
    child.unref?.();
    if (child.pid) fs.writeFileSync(f.lock, JSON.stringify({ pid: child.pid, startedAt: Date.now(), task: task.id ?? null }));
    // A whole process group: sh, caffeinate and python.
    task.kill = () => {
      try {
        process.kill(-child.pid, 'SIGINT');
      } catch {
        child.kill?.('SIGINT');
      }
    };
    const stop = tail(f.log, append);
    // (A test's fake process writes here instead of the log.)
    child.stdout?.on('data', (b) => append(b.toString()));
    child.stderr?.on('data', (b) => append(b.toString()));
    child.on('error', (err) => {
      stop();
      fs.rmSync(f.lock, { force: true });
      reject(err);
    });
    child.on('close', (code, signal) => {
      stop();
      fs.rmSync(f.lock, { force: true });
      code === 0 ? resolve() : reject(new Error(signal ? `Render stopped (${signal})` : `render.py exited with code ${code}`));
    });
  });
}

// Follows a render that was running on its own when the App started: shows
// its log so far, then what it adds, until it ends.
export function followRender(cfg, id, { append, task = {}, pid }) {
  const f = renderFiles(cfg, id);
  task.kill = () => {
    try {
      process.kill(-pid, 'SIGINT');
    } catch { /* gone already */ }
  };
  return new Promise((resolve, reject) => {
    const stop = tail(f.log, append);
    const timer = setInterval(() => {
      if (alive(pid)) return;
      clearInterval(timer);
      stop();
      fs.rmSync(f.lock, { force: true });
      const code = exitCode(f);
      code === 0 ? resolve() : reject(new Error(code == null ? 'The render ended without saying how' : `render.py exited with code ${code}`));
    }, 2000);
  });
}
