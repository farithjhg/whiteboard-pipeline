// The final reviewer: local/review_video.py hears every scene back with
// Whisper, measures the sound and looks at the characters again, then writes
// output/<id>/local/review.json. It runs in the voice's Python (mlx-whisper).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { agentLanguage } from './config.js';

export const REVIEW_PY = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'local', 'review_video.py');
const expandHome = (p) => (p?.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p);

// only: scene numbers whose characters are looked at again (the director's later
// rounds); an empty list looks at none and keeps the last verdict; null: all.
export function checkCommand(cfg, id, { vision = true, only = null } = {}) {
  const python = expandHome(cfg.render.clone?.python ?? '~/wbp-tts/bin/python');
  const c = cfg.agents?.check ?? {};
  const args = [REVIEW_PY, path.join(cfg.paths.output, id), '--model', cfg.script.ollamaModel, '--ollama-url', cfg.script.ollamaUrl,
    '--lang', agentLanguage(cfg), '--loudness', String(c.loudness ?? -14), ...(c.ignore ?? []).flatMap((w) => ['--ignore', w]),
    ...(vision && c.vision !== false ? [] : ['--no-vision']), ...(only ? (only.length ? only : [0]).flatMap((n) => ['--only', String(n)]) : [])];
  return [python, ['-u', ...args]];
}

export function readReview(cfg, id) {
  try {
    return JSON.parse(fs.readFileSync(path.join(cfg.paths.output, id, 'local', 'review.json'), 'utf8'));
  } catch {
    return null;
  }
}

export function runCheck(cfg, id, { vision = true, only = null, append, task, spawnImpl = spawn } = {}) {
  if (!fs.existsSync(path.join(cfg.paths.output, id, 'local', 'scenes.json'))) throw new Error(`${id} has not been rendered yet`);
  const [python, args] = checkCommand(cfg, id, { vision, only });
  if (!fs.existsSync(python)) throw new Error(`No Python at ${python}. The check uses the voice's Python (docs/mac-mini-local.md, "A voice in another language").`);
  // WBP_ACTIVITY only when the output is read (wbp ui): in a terminal it would be noise.
  const env = { ...process.env, PYTHONUNBUFFERED: '1', ...(append ? { WBP_ACTIVITY: '1' } : {}) };
  if (fs.existsSync('/opt/homebrew/bin')) env.PATH = `/opt/homebrew/bin:${env.PATH ?? ''}`;
  return new Promise((resolve, reject) => {
    const child = spawnImpl(python, args, { cwd: cfg.paths.root, env, stdio: append ? 'pipe' : 'inherit' });
    if (task) task.kill = () => child.kill('SIGINT');
    if (append) {
      child.stdout.on('data', (b) => append(b.toString()));
      // mlx's download bars and warnings are noise here
      child.stderr.on('data', (b) => { const t = b.toString(); if (!/it\/s|%\||Fetching|warn/i.test(t)) append(t); });
    }
    child.on('error', reject);
    child.on('close', (code, signal) => (code === 0 ? resolve(readReview(cfg, id)) : reject(new Error(signal ? `Check stopped (${signal})` : `review_video.py exited with code ${code}`))));
  });
}
