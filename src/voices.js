// The voices a video can be narrated in: the person's own (recordings on
// the Voice page, voice/<name>.wav with its .txt) and the system voices
// (Phonon's, as Ollama lists them). A video keeps its choice as job.voice.
import fs from 'node:fs';
import path from 'node:path';
import { cloneFor, voiceLabel } from './renderer.js';

const NAME = /^[A-Za-z0-9][A-Za-z0-9 ._'-]{0,60}$/;
let cache = { at: 0, url: '', names: [] };

// Recordings that can be cloned: [{name, createdAt}], newest first.
export function cloneVoices(cfg) {
  const dir = path.join(cfg.paths.root, 'voice');
  if (!fs.existsSync(dir)) return [];
  const files = fs.readdirSync(dir);
  return files
    .filter((f) => f.endsWith('.wav') && files.includes(f.replace(/\.wav$/, '.txt')))
    .map((f) => ({ name: f.slice(0, -4), createdAt: fs.statSync(path.join(dir, f)).mtime.toISOString() }))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

// Phonon's voices, from Ollama (kept for 5 minutes); [] when it is not there.
export async function systemVoices(cfg, fetchImpl = globalThis.fetch) {
  const url = cfg.script.ollamaUrl.replace(/\/$/, '');
  if (cache.url === url && Date.now() - cache.at < 300_000 && cache.names.length) return cache.names;
  try {
    const res = await fetchImpl(`${url}/api/show`, { method: 'POST', body: JSON.stringify({ model: 'phonon' }), signal: AbortSignal.timeout(5000) });
    const names = res.ok ? ((await res.json()).voices ?? []).map(String).filter((v) => v && v !== 'default') : [];
    cache = { at: Date.now(), url, names };
    return names;
  } catch {
    return [];
  }
}

// What the page offers: the channel's voice and every other choice.
export async function voiceChoices(cfg, fetchImpl) {
  const own = cloneFor(cfg, null);
  return {
    channel: { label: voiceLabel(cfg, null), kind: own ? 'clone' : 'system', name: own ? path.basename(own.refAudio, '.wav') : cfg.render.voice ?? null },
    clones: cloneVoices(cfg),
    system: await systemVoices(cfg, fetchImpl),
  };
}

// A voice from a request, checked: null (the channel's), or {kind, name}.
export async function checkVoice(cfg, v, fetchImpl) {
  if (v == null || v === '' || v === 'channel') return null;
  if (typeof v !== 'object' || !['clone', 'system'].includes(v.kind) || !NAME.test(String(v.name ?? ''))) {
    throw new Error('A voice is {kind: "clone" or "system", name}');
  }
  const name = String(v.name);
  if (v.kind === 'clone') {
    if (!cloneVoices(cfg).some((x) => x.name === name)) throw new Error(`There is no recording called ${name} on the Voice page`);
  } else {
    const names = await systemVoices(cfg, fetchImpl);
    if (names.length && !names.includes(name)) throw new Error(`Phonon has no voice called ${name}`);
  }
  return { kind: v.kind, name };
}

export const sameVoice = (a, b) => (a?.kind ?? null) === (b?.kind ?? null) && (a?.name ?? null) === (b?.name ?? null);
