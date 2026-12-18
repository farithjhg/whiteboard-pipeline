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
  cfg.paths = { root, data: path.join(root, 'data'), output: path.join(root, 'output') };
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

// Stands in for new Anthropic(): returns the queued messages in order.
export function fakeAnthropic(messages) {
  const calls = [];
  return {
    calls,
    beta: {
      messages: {
        stream(params) {
          calls.push(params);
          const msg = messages.shift();
          if (!msg) throw new Error('fake Anthropic: no more messages');
          return { finalMessage: async () => msg };
        },
      },
    },
  };
}

export function claudeMessage(json, over = {}) {
  return {
    model: 'claude-opus-5-5',
    stop_reason: 'end_turn',
    content: [{ type: 'text', text: JSON.stringify(json) }],
    usage: { input_tokens: 1000, output_tokens: 2000 },
    ...over,
  };
}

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

export function fakeGolpo({ statuses = ['processing', 'completed'], generate } = {}) {
  const g = {
    submitted: [],
    polls: 0,
    async credits() {
      return { plan: 'api_only', credits: 100_000, status: 'active' };
    },
    async generate(payload) {
      if (generate) return generate(payload);
      g.submitted.push(payload);
      return { jobId: `golpo-${g.submitted.length}` };
    },
    async waitFor(jobId, { onStatus }) {
      for (const s of statuses) {
        g.polls++;
        if (s === 'failed') {
          onStatus({ status: s });
          throw Object.assign(new Error(`Golpo job ${jobId} failed: boom`), { golpoFailed: true });
        }
        if (s === 'timeout') throw new Error(`Golpo job ${jobId} still not done`);
        onStatus({ status: s, video_url: s === 'completed' ? `https://cdn.example/${jobId}.mp4` : null });
      }
      return { status: 'completed', video_url: `https://cdn.example/${jobId}.mp4` };
    },
    async download(url, dest) {
      fs.writeFileSync(dest, 'fake mp4 bytes');
      return 14;
    },
  };
  return g;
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

export function makeCtx(root, { cfg = makeCfg(root), anthropic, research, golpo, uploader, now = Date.parse('2026-12-18T12:00:00Z') } = {}) {
  const logs = [];
  return {
    cfg,
    store: new Store(cfg.paths.data),
    logs,
    log: (m) => logs.push(m),
    now: () => now,
    deps: {
      anthropic: () => anthropic,
      research: () => research,
      golpo: () => golpo,
      uploader: async () => uploader,
    },
  };
}
