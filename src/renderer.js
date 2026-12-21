// Runs local/render.py, the local renderer, for wbp ui and the director.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const RENDER_PY = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'local', 'render.py');
const expandHome = (p) => (p?.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p);

// improveNotes: {scene: note}, scenes the director sends back to the art director.
export function renderCommand(cfg, id, { redraw = false, improve = null, note = '', improveNotes = null } = {}) {
  const r = cfg.render;
  const python = expandHome(r.python);
  const c = r.clone;
  const voice = c
    ? ['--tts', 'clone', '--ref-audio', c.refAudio, '--ref-text', c.refText, '--lang', c.lang ?? 'es', ...(c.engine ? ['--tts-engine', c.engine] : []), ...(c.takes ? ['--tts-takes', String(c.takes)] : []), ...(Number.isInteger(c.seed) ? ['--tts-seed', String(c.seed)] : []), ...(c.style ? ['--tts-style', c.style] : []), ...(c.python ? ['--tts-python', expandHome(c.python)] : []), ...(c.model ? ['--tts-model', c.model] : [])]
    : r.voice ? ['--voice', r.voice] : [];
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

// Runs render.py. With append, its output goes there line by line (wbp ui),
// with the models' steps for the activity panel; without, to the terminal.
export function runRender(cfg, id, { append, task = {}, spawnImpl, ...opts } = {}) {
  const python = expandHome(cfg.render.python);
  if (!fs.existsSync(python)) throw new Error(`No Python at ${python}. Create it (docs/mac-mini-local.md, step 6) or set render.python in wbp.config.json.`);
  const [cmd, args] = renderCommand(cfg, id, opts);
  // WBP_ACTIVITY: the models' steps for the activity panel (local/agentlog.py).
  const env = { ...process.env, PYTHONUNBUFFERED: '1', ...(append ? { WBP_ACTIVITY: '1' } : {}) };
  // ffmpeg from Homebrew, even when the UI was started from a bare shell.
  if (fs.existsSync('/opt/homebrew/bin')) env.PATH = `/opt/homebrew/bin:${env.PATH ?? ''}`;
  (append ?? console.log)(`$ ${path.basename(python)} local/render.py output/${id}${cfg.render.clone ? ` --tts clone --ref-audio ${cfg.render.clone.refAudio}` : cfg.render.voice ? ` --voice ${cfg.render.voice}` : ''}`);
  return new Promise((resolve, reject) => {
    const child = (spawnImpl ?? spawn)(cmd, args, { cwd: cfg.paths.root, env, stdio: append ? 'pipe' : 'inherit' });
    task.kill = () => child.kill('SIGINT');
    if (append) {
      child.stdout.on('data', (b) => append(b.toString()));
      child.stderr.on('data', (b) => append(b.toString()));
    }
    child.on('error', reject);
    child.on('close', (code, signal) => (code === 0 ? resolve() : reject(new Error(signal ? `Render stopped (${signal})` : `render.py exited with code ${code}`))));
  });
}
