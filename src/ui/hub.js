// One App for every channel. Each channel is a folder of its own (its
// wbp.config.json, channel.json, .env, data/, output/, voice/) and gets its
// own App, served under /c/<id>/: the Board, Voice, Assistant and Activity of
// that channel, and nothing of another. The page in each tab stays on its
// channel, so two tabs can show two channels at once.
//
// The list of channels is kept in ~/.wbp/channels.json (WBP_HOME to move it):
//   {"channels": [{"id": "my-channel", "dir": "/Users/x/my-channel"}], "last": "my-channel"}
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../config.js';
import { createApp, foreignRequest, rendering } from './server.js';

const ID = /^[a-z0-9][a-z0-9-]{0,47}$/;
// What the Channels page edits in channel.json (the channel profile).
const PROFILE = ['name', 'language', 'languageCode', 'region', 'audience', 'voice', 'format', 'look', 'subtitles', 'motifs'];
const FORMATS = ['story', 'explainer'];
const LOOKS = ['sketch', 'color'];

export const hubHome = () => process.env.WBP_HOME ?? path.join(os.homedir(), '.wbp');

const isChannel = (dir) => ['wbp.config.json', 'channel.json'].some((f) => fs.existsSync(path.join(dir, f)));
const slug = (s) => String(s).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'channel';
const readJson = (f, fallback) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return fallback; } };

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function body(req, limit = 200_000) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new HttpError(413, 'Too large')); req.destroy(); } else chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new HttpError(400, 'Not JSON')); }
    });
    req.on('error', reject);
  });
}

const send = (res, status, data) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
};

export function createHub({ home = hubHome(), open = [], fetchImpl, spawnImpl, webFetchImpl } = {}) {
  const file = path.join(home, 'channels.json');
  const saved = readJson(file, { channels: [] });
  const list = [];
  const apps = new Map();
  let last = saved.last ?? null;

  const save = () => {
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify({ channels: list.map(({ id, dir }) => ({ id, dir })), last }, null, 2)}\n`);
  };
  const freeId = (want) => {
    const base = slug(want);
    let id = base;
    for (let n = 2; list.some((c) => c.id === id); n++) id = `${base}-${n}`;
    return id;
  };
  // A channel whose settings can't be read stays in the list with its
  // problem; the other channels work as usual.
  const start = (c) => {
    delete c.error;
    try {
      const app = createApp({ cfg: loadConfig(c.dir), fetchImpl, spawnImpl, webFetchImpl });
      // Every channel shares this Mac's memory: one render at a time in all.
      app.renderingElsewhere = () => {
        for (const [id, other] of apps) {
          const t = other !== app && rendering(other);
          if (t) return { channel: id, jobId: t.jobId };
        }
        return null;
      };
      apps.set(c.id, app);
    } catch (err) {
      c.error = `Its settings can't be read: ${err.message}`;
      console.warn(`wbp: channel ${c.id} (${c.dir}): ${c.error}`);
    }
  };
  const stop = (id) => {
    apps.get(id)?.stopActivity?.();
    apps.delete(id);
  };
  const need = (id) => {
    const c = list.find((x) => x.id === id);
    if (!c) throw new HttpError(404, `No channel ${id}`);
    return c;
  };
  const busy = (id) => {
    const t = [...(apps.get(id)?.tasks.items.values() ?? [])].find((x) => x.status === 'running');
    if (t) throw new HttpError(409, `${t.label} is running on this channel; wait for it to finish`);
  };
  function add(dir, id) {
    dir = path.resolve(dir);
    const had = list.find((c) => c.dir === dir);
    if (had) return had;
    const c = { id: id && ID.test(id) && !list.some((x) => x.id === id) ? id : freeId(path.basename(dir)), dir };
    list.push(c);
    start(c);
    return c;
  }

  // The channels kept from before, then the ones named when starting.
  for (const c of saved.channels ?? []) {
    if (isChannel(c.dir)) add(c.dir, c.id);
    else console.warn(`wbp: ${c.dir} is no channel any more (no wbp.config.json or channel.json); left out`);
  }
  for (const dir of open) {
    if (isChannel(dir)) last = add(dir).id;
  }
  if (!list.some((c) => c.id === last)) last = list[0]?.id ?? null;
  save();

  function describe(c) {
    const app = apps.get(c.id);
    const cfg = app?.cfg;
    const profile = readJson(path.join(c.dir, 'channel.json'), {});
    const jobs = app ? app.ctx().store.all() : [];
    return {
      id: c.id,
      dir: c.dir,
      name: profile.name ?? c.id,
      profile: Object.fromEntries(PROFILE.filter((k) => profile[k] != null).map((k) => [k, profile[k]])),
      hasProfile: fs.existsSync(path.join(c.dir, 'channel.json')),
      language: profile.language ?? cfg?.script?.language ?? null,
      voice: cfg?.render?.clone ? `cloned: ${path.basename(cfg.render.clone.refAudio, '.wav')}` : cfg?.render?.voice ?? null,
      videos: jobs.filter((j) => j.stage !== 'rejected').length,
      uploaded: jobs.filter((j) => j.stage === 'uploaded').length,
      running: [...(app?.tasks.items.values() ?? [])].filter((t) => t.status === 'running').map((t) => t.label),
      youtube: Boolean(cfg?.env?.youtubeClientId && cfg?.env?.youtubeClientSecret),
      last: c.id === last,
      error: c.error ?? null,
    };
  }

  // channel.json from the Channels page: only the profile's fields, checked.
  function profileFrom(input, before = {}) {
    const p = { ...before };
    for (const k of PROFILE) {
      if (!(k in input)) continue;
      let v = input[k];
      if (v === '' || v == null) { delete p[k]; continue; }
      if (k === 'motifs') {
        v = (Array.isArray(v) ? v : String(v).split('\n')).map((x) => String(x).trim()).filter(Boolean).slice(0, 40);
        if (!v.length) { delete p[k]; continue; }
      } else {
        v = String(v).trim().slice(0, k === 'audience' || k === 'voice' ? 600 : 80);
      }
      if (k === 'format' && !FORMATS.includes(v)) throw new HttpError(400, `format is ${FORMATS.join(' or ')}`);
      if (k === 'look' && !LOOKS.includes(v)) throw new HttpError(400, `look is ${LOOKS.join(' or ')}`);
      if (k === 'languageCode' && !/^[a-z]{2}$/.test(v)) throw new HttpError(400, 'languageCode is two letters, like es or en');
      if (k === 'region' && !/^[A-Z]{2}$/.test(v)) throw new HttpError(400, 'region is two capital letters, like CO or US');
      p[k] = v;
    }
    if (!String(p.name ?? '').trim()) throw new HttpError(400, 'A channel needs a name');
    return p;
  }

  async function channelsApi(req, res, pathname) {
    let g;
    if (req.method === 'GET' && pathname === '/api/channels') return send(res, 200, { channels: list.map(describe) });

    // Create a channel: a new folder with its channel.json, or a folder
    // that already is a channel, added to the App.
    if (req.method === 'POST' && pathname === '/api/channels') {
      const b = await body(req);
      if (b.existing) {
        const dir = path.resolve(String(b.existing).replace(/^~(?=\/|$)/, os.homedir()));
        if (!isChannel(dir)) throw new HttpError(400, `${dir} has no wbp.config.json or channel.json`);
        const c = add(dir);
        last = c.id;
        save();
        return send(res, 201, describe(c));
      }
      const profile = profileFrom(b);
      const dir = path.resolve(String(b.dir || path.join(os.homedir(), `${slug(profile.name)}-channel`)).replace(/^~(?=\/|$)/, os.homedir()));
      if (fs.existsSync(dir) && fs.readdirSync(dir).length) throw new HttpError(409, `${dir} is not empty: pick another folder, or add it as an existing channel`);
      for (const d of ['data', 'output', 'voice']) fs.mkdirSync(path.join(dir, d), { recursive: true });
      fs.writeFileSync(path.join(dir, 'channel.json'), `${JSON.stringify(profile, null, 2)}\n`);
      fs.writeFileSync(path.join(dir, 'wbp.config.json'), '{}\n');
      const c = add(dir);
      last = c.id;
      save();
      return send(res, 201, describe(c));
    }

    // Edit a channel's profile; its App starts again with it.
    if (req.method === 'PUT' && (g = /^\/api\/channels\/([^/]+)$/.exec(pathname))) {
      const c = need(g[1]);
      busy(c.id);
      const f = path.join(c.dir, 'channel.json');
      const profile = profileFrom(await body(req), readJson(f, {}));
      fs.writeFileSync(f, `${JSON.stringify(profile, null, 2)}\n`);
      stop(c.id);
      start(c);
      return send(res, 200, describe(c));
    }

    // Take a channel out of the App. Its folder, videos and voices stay
    // where they are, and it can be added again.
    if (req.method === 'DELETE' && (g = /^\/api\/channels\/([^/]+)$/.exec(pathname))) {
      const c = need(g[1]);
      busy(c.id);
      stop(c.id);
      list.splice(list.indexOf(c), 1);
      if (last === c.id) last = list[0]?.id ?? null;
      save();
      return send(res, 200, { removed: c.id, dir: c.dir, channels: list.map(describe) });
    }
    return false;
  }

  async function handler(req, res) {
    try {
      const refused = foreignRequest(req);
      if (refused) throw new HttpError(403, refused);
      const url = new URL(req.url, 'http://127.0.0.1');
      const inside = /^\/c\/([^/]+)(\/.*)?$/.exec(url.pathname);
      const pathname = inside ? inside[2] ?? '/' : url.pathname;
      if (pathname.startsWith('/api/channels') && (await channelsApi(req, res, pathname)) !== false) return;
      if (inside && !inside[2]) {
        res.writeHead(302, { Location: `/c/${inside[1]}/` });
        return res.end();
      }
      if (!inside && (url.pathname === '/' || url.pathname === '/index.html')) {
        res.writeHead(302, { Location: last ? `/c/${last}/` : '/c/_/#/channels' });
        return res.end();
      }
      const id = inside?.[1] ?? last;
      const app = apps.get(id);
      if (!app) {
        // No channel yet, or a link to one taken out: the page still loads,
        // and its Channels page adds one.
        if (!pathname.startsWith('/api/')) return serveStatic(res, pathname);
        if (pathname.endsWith('/stream')) { res.writeHead(204); return res.end(); } // an event stream stops asking
        if (pathname === '/api/state' && (!list.length || id === '_')) {
          return send(res, 200, { channel: null, channelId: null, config: {}, jobs: [], tasks: [], noChannel: true });
        }
        const c = list.find((x) => x.id === id);
        throw new HttpError(c?.error ? 500 : 404, c?.error ?? `No channel ${id}`);
      }
      if (inside && id !== last && (pathname === '/' || pathname === '/index.html')) {
        last = id;
        save();
      }
      req.url = pathname + url.search;
      return app.handler(req, res);
    } catch (err) {
      if (!res.headersSent) send(res, err.status ?? 500, { error: err.message });
      else res.end();
    }
  }

  // The page's files, when there is no channel App to serve them.
  function serveStatic(res, pathname) {
    const pub = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
    const name = pathname === '/' || pathname === '/index.html' ? 'index.html' : path.basename(pathname);
    const f = path.join(pub, name);
    if (!fs.existsSync(f)) return send(res, 404, { error: 'Not found' });
    const type = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }[path.extname(f)] ?? 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8` });
    res.end(fs.readFileSync(f));
  }

  return { handler, apps, list, describe, stopAll: () => [...apps.keys()].forEach(stop), get last() { return last; } };
}

export function startHub({ port = 4777, ...opts } = {}) {
  const hub = createHub(opts);
  const server = http.createServer(hub.handler);
  server.on('close', hub.stopAll);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve({ server, hub, port: server.address().port }));
  });
}
