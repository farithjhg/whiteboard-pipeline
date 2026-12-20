import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULTS } from '../src/config.js';
import { Store } from '../src/store.js';

export function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wbp-'));
}

export function makeCfg(root, over = {}) {
  const cfg = structuredClone(DEFAULTS);
  for (const [k, v] of Object.entries(over)) Object.assign(cfg[k], v);
  cfg.paths = { root, data: path.join(root, 'data'), output: path.join(root, 'output'), library: path.join(root, 'music', 'library.json') };
  cfg.env = {};
  return cfg;
}

export const words = (n) => Array.from({ length: n }, (_, i) => `word${i}`).join(' ');

export function scriptJson(over = {}) {
  return {
    title: 'Why Your Body Shivers in the Cold',
    angle: 'Follows one shiver from skin sensor to muscle.',
    script: words(500),
    visual_instructions: 'A stick figure in snow; a thermometer motif.',
    description: 'What a shiver is for.\n\nAnd what it costs.',
    tags: ['cold', 'shivering', 'thermoregulation'],
    claims_to_verify: ['Shivering can raise heat production several-fold', 'The hypothalamus sets the body temperature target'],
    ...over,
  };
}

// Stands in for fetch against Ollama's /api/chat: answers with the queued
// replies in order and records every request body.
export function fakeOllama(replies) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    const r = replies.shift();
    if (!r) throw new Error('fake Ollama: no more replies');
    return { ok: (r.status ?? 200) < 400, status: r.status ?? 200, text: async () => (typeof r.body === 'string' ? r.body : JSON.stringify(r.body)) };
  };
  fn.calls = calls;
  return fn;
}

export const ollamaReply = (json, over = {}) => ({
  body: { model: 'gemma4:31b', message: { role: 'assistant', content: JSON.stringify(json) }, done: true, done_reason: 'stop', prompt_eval_count: 900, eval_count: 1500, ...over },
});

export function fakeYouTubeResearch({ old = [], recent = {} } = {}) {
  const byId = new Map([...old, ...Object.values(recent).flat()].map((v) => [v.id, v]));
  return {
    searchCalls: 0,
    async search({ q, publishedBefore }) {
      this.searchCalls++;
      if (publishedBefore) return old.map((v) => v.id);
      return (recent[q] ?? []).map((v) => v.id);
    },
    async details(ids) {
      return ids.map((id) => byId.get(id)).filter(Boolean);
    },
  };
}

export function fakeUploader() {
  const u = {
    uploads: [],
    thumbs: [],
    async upload({ file, resource, onSession }) {
      onSession('https://upload.example/session/1');
      u.uploads.push({ file, resource });
      return { id: `yt${u.uploads.length}` };
    },
    async setThumbnail(id, file) {
      u.thumbs.push({ id, file });
    },
  };
  return u;
}

export function makeCtx(root, { cfg = makeCfg(root), ollama, research, uploader, now = Date.parse('2026-12-18T12:00:00Z') } = {}) {
  const logs = [];
  return {
    cfg,
    store: new Store(cfg.paths.data),
    logs,
    log: (m) => logs.push(m),
    now: () => now,
    deps: {
      fetch: () => ollama,
      research: () => research,
      uploader: async () => uploader,
    },
  };
}
