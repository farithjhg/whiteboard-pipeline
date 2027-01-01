// "wbp ui": a local web page for the whole pipeline, plus an assistant that
// runs on the local Ollama model. Listens on 127.0.0.1 only. It calls the same
// pipeline functions as the CLI, so the review gate is the same: approve still
// refuses unticked claims, and nothing is attached or uploaded without a click.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { context } from '../context.js';
import { fromMarkdown, setOpening, openingProblems, openingNarration } from '../review.js';
import { ACTIONS, jobDetail } from './shared.js';
import { briefFromMarkdown } from '../brief.js';
import * as P from '../pipeline.js';
import { addSource, removeSource } from '../sources.js';
import { assistantTurn } from './assistant.js';
import { mediaRoutes } from './media.js';
import { planSound, describeSheet, soundProblems, storyBeats, writeSound, readSound } from '../sound.js';
import { loadLibrary } from '../music.js';
import { proofread, describeReport } from '../proofread.js';
import { runCheck } from '../check.js';
import { renderCommand, runRender, RENDER_PY, liveRender, liveRenders, followRender } from '../renderer.js';
import { produce, directorSteps } from '../director.js';
import { voiceChoices, checkVoice, sameVoice } from '../voices.js';
import { fromAudio, AUDIO } from '../fromAudio.js';

export { renderCommand, RENDER_PY };
import { Activity, PREFIX as AGENT_PREFIX, addSink, inTask } from '../activity.js';
import { voiceRoutes, runPython, ttsPython, voiceLang, cloneSettings, testSeed, TTS_CLONE } from './voice.js';

export { ACTIONS, jobDetail };

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(HERE, 'public');
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.mp4': 'video/mp4', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.mp3': 'audio/mpeg', '.json': 'application/json', '.md': 'text/markdown; charset=utf-8' };

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const expandHome = (p) => (p?.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p);

// ---- tasks: every action runs as one, so the page can follow its log ----

export class Tasks {
  // activity: where the "@@agent" lines of a task's output go (the panel).
  // file: where the list is kept (data/tasks.json), so it outlives the App.
  // A task that was running when the App stopped comes back "interrupted".
  constructor({ activity = null, file = null } = {}) {
    this.items = new Map();
    this.seq = 0;
    this.activity = activity;
    this.file = file;
    this.timer = null;
    if (file && fs.existsSync(file)) {
      try {
        for (const t of JSON.parse(fs.readFileSync(file, 'utf8')).tasks ?? []) {
          if (t.status === 'running') Object.assign(t, { status: 'interrupted', endedAt: t.endedAt ?? Date.now(), error: 'The App stopped while this ran' });
          this.items.set(t.id, { ...t, log: t.log ?? [], listeners: new Set() });
          this.seq = Math.max(this.seq, Number(String(t.id).slice(1)) || 0);
        }
      } catch { /* a torn file: start a new list */ }
      this.save(true);
    }
  }

  // The newest 100 tasks with the end of their logs; at most once a second
  // while logs grow, at once when a task starts or ends.
  save(now = false) {
    if (!this.file) return;
    if (!now) {
      this.timer ??= setTimeout(() => this.save(true), 1000);
      return;
    }
    clearTimeout(this.timer);
    this.timer = null;
    const tasks = [...this.items.values()].slice(-100).map(({ listeners, kill, ...t }) => ({ ...t, log: t.log.slice(-300) }));
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(`${this.file}.tmp`, JSON.stringify({ tasks }));
      fs.renameSync(`${this.file}.tmp`, this.file);
    } catch { /* the list is a convenience; the work goes on */ }
  }

  start({ action, jobId, label, params = null }, fn) {
    const id = `t${++this.seq}`;
    const task = { id, action, jobId: jobId ?? null, label, params, status: 'running', log: [], startedAt: Date.now(), endedAt: null, error: null, listeners: new Set() };
    this.items.set(id, task);
    const scope = { taskId: id, jobId: jobId ?? null };
    let torn = ''; // an "@@agent" line cut between two reads of a pipe
    const append = (line) => {
      const parts = String(line).split(/\r|\n/);
      if (torn) parts[0] = torn + parts[0];
      torn = '';
      for (const [i, l] of parts.entries()) {
        if (l.startsWith(AGENT_PREFIX)) {
          if (!this.activity?.recordLine(l, scope) && i === parts.length - 1) torn = l;
          continue; // the panel shows these, not the log
        }
        if (!l.trim() || l.includes('%|')) continue; // tqdm progress bars
        task.log.push(l);
        if (task.log.length > 2000) task.log.splice(0, task.log.length - 2000);
        for (const fn of task.listeners) fn({ type: 'log', line: l });
      }
      this.save();
    };
    this.save(true);
    inTask(scope, () => Promise.resolve().then(() => fn(append, task)))
      .then(
        () => (task.status = 'done'),
        (err) => {
          task.status = 'failed';
          task.error = err.message;
          append(err.message);
        },
      )
      .finally(() => {
        task.endedAt = Date.now();
        this.save(true);
        this.activity?.endTask(id, task.status);
        for (const fn of task.listeners) fn({ type: 'end', status: task.status, error: task.error });
      });
    return task;
  }

  running(action) {
    return [...this.items.values()].find((t) => t.status === 'running' && (!action || t.action === action));
  }

  summary(t) {
    return { id: t.id, action: t.action, jobId: t.jobId, label: t.label, params: t.params ?? null, status: t.status, startedAt: t.startedAt, endedAt: t.endedAt, error: t.error, lastLine: t.log.at(-1) ?? '' };
  }

  list() {
    return [...this.items.values()].reverse().map((t) => this.summary(t));
  }
}

// Why a request is not from this machine's own page, or null.
export function foreignRequest(req) {
  const port = req.socket.localPort;
  const allowedHosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  if (!allowedHosts.includes(req.headers.host ?? '')) return 'Open this page at http://127.0.0.1 on this Mac';
  const origin = req.headers.origin;
  if (req.method !== 'GET' && origin && !allowedHosts.map((h) => `http://${h}`).includes(origin)) return 'Cross-site request refused';
  return null;
}

// The task rendering now: a render, or the director (which renders too).
export function rendering(app) {
  return app.tasks.running('render') ?? app.tasks.running('produce');
}

const fetchImplOf = (app) => app.fetch ?? globalThis.fetch;

function startAction(app, body) {
  const { action, id, query, reason, force, redraw } = body ?? {};
  const improve = body?.improve == null ? null : Number(body.improve);
  if (improve !== null && !(Number.isInteger(improve) && improve >= 1 && improve <= 999)) throw new HttpError(400, 'improve is a scene number');
  const note = typeof body?.note === 'string' ? body.note.replace(/\s+/g, ' ').trim().slice(0, 400) : '';
  // Several scenes in one render, each with its own note: {"3": "...", "6": ""}.
  let improveNotes = null;
  if (body?.improveNotes != null) {
    const n = body.improveNotes;
    if (typeof n !== 'object' || Array.isArray(n) || !Object.keys(n).length || Object.keys(n).length > 60) throw new HttpError(400, 'improveNotes is {"scene number": "note"}');
    improveNotes = {};
    for (const [k, v] of Object.entries(n)) {
      if (!/^\d{1,3}$/.test(k) || Number(k) < 1) throw new HttpError(400, `${k} is not a scene number`);
      improveNotes[Number(k)] = String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, 400);
    }
  }
  const spec = ACTIONS[action];
  if (!spec) throw new HttpError(400, `Unknown action "${action}"`);
  if (spec.needsId && !ID.test(id ?? '')) throw new HttpError(400, `${action} needs a job id`);
  const { cfg } = app;
  if (action === 'topic' && !String([].concat(query ?? '')[0] ?? '').trim()) throw new HttpError(400, 'Say what the video is about');
  const many = improveNotes ? Object.keys(improveNotes) : [];
  const label = many.length ? `Improve scene${many.length > 1 ? 's' : ''} ${many.join(', ').replace(/, (\d+)$/, ' and $1')} of ${id}` : improve ? `Improve scene ${improve} of ${id}` : action === 'topic' ? `Research "${String([].concat(query)[0]).trim().slice(0, 60)}"` : `${spec.label}${id ? ` ${id}` : ''}`;
  if (action === 'render' || action === 'produce') {
    const busy = rendering(app);
    if (busy) throw new HttpError(409, `A render is already running (${busy.jobId}). One at a time keeps memory free.`);
    const elsewhere = app.renderingElsewhere?.();
    if (elsewhere) throw new HttpError(409, `The channel ${elsewhere.channel} is rendering ${elsewhere.jobId}. One at a time keeps memory free.`);
    const job = app.ctx().store.get(id);
    if (job.stage !== 'approved') throw new HttpError(400, `${id} is ${job.stage}; approve the script first`);
    if (liveRender(cfg, id)) throw new HttpError(409, `${id} is already rendering`);
  }
  if (action === 'check' && rendering(app)?.jobId === id) throw new HttpError(409, 'This video is rendering; check it when it is done');
  if (action === 'sound' && rendering(app)?.jobId === id) throw new HttpError(409, 'This video is rendering; stop it first');
  if (action === 'upload' && body.confirm !== true) throw new HttpError(400, 'Uploading needs confirm: true');
  // What it was asked, so an interrupted task can be run again.
  // What Run again sends back: plain values, plus the scenes' notes and the voice.
  const params = Object.fromEntries(Object.entries(body ?? {}).filter(([k, v]) => k !== 'confirm' && v != null && (typeof v !== 'object' || ['improveNotes', 'voice'].includes(k))));
  return app.tasks.start({ action, jobId: id, label, params }, async (append, task) => {
    const ctx = app.ctx(append);
    switch (action) {
      case 'research': {
        const created = await P.research(ctx, query ? [].concat(query) : undefined);
        for (const j of created) append(`${j.id}  score ${j.research.score}  "${j.source.title}"`);
        return;
      }
      case 'topic': {
        const voice = await checkVoice(cfg, body?.voice, fetchImplOf(app));
        const job = await P.topic(ctx, [].concat(query ?? '')[0], { voice });
        task.jobId = job.id;
        return;
      }
      case 'brief':
        return void (await P.brief(ctx, { ids: [id] }));
      case 'rebrief':
        return void (await P.brief(ctx, { ids: [id], again: true }));
      case 'gaps':
        return void (await P.fillGaps(ctx, id));
      case 'websources':
        return void (await P.webSources(ctx, id, [].concat(query ?? '')[0]));
      case 'wikipedia': {
        const job = ctx.store.get(id);
        if (job.source?.kind === 'web' && !(typeof body.title === 'string' && body.title.trim())) {
          throw new Error('This idea comes from the web: type the exact title of a Wikipedia article (e.g. "Retrieval-augmented generation"), or use "Find more on the web"');
        }
        const r = await P.wikipediaSource(ctx, job, { title: typeof body.title === 'string' && body.title.trim() ? body.title.trim() : undefined });
        if (!r) throw new Error(`No Wikipedia article is clearly about "${job.source?.title}". If there is one, type its exact title.`);
        return append(`${id}: ${r.source.id} ${r.source.label} (${r.source.text.length.toLocaleString()} characters)`);
      }
      case 'draft':
        return void (await P.draft(ctx, { ids: [id] }));
      case 'approve':
        return void P.approve(ctx, id, { force: false });
      case 'sound': {
        const sheet = await planSound(ctx, id, { again: true });
        for (const l of describeSheet(sheet)) append(l);
        return;
      }
      case 'proofread': {
        const r = await proofread(ctx, id, { apply: body.apply === true });
        for (const l of describeReport(r, id)) append(l);
        return;
      }
      case 'check': {
        const r = await runCheck(cfg, id, { vision: body.vision !== false, append, task, spawnImpl: app.spawn });
        if (r && !r.passed) throw new Error(`${r.problems.filter((p) => p.severity === 'fix').length} thing(s) to fix before this video goes out`);
        return;
      }
      case 'reject':
        P.reject(ctx, id, reason ?? '');
        return append(`${id} rejected`);
      case 'produce': {
        const rounds = Number.isInteger(body.rounds) && body.rounds >= 1 && body.rounds <= 6 ? body.rounds : 3;
        const r = await produce({ cfg, id, rounds, log: append, ...directorSteps(cfg, id, { append, task, spawnImpl: app.spawn, voice: ctx.store.get(id).voice ?? null }) });
        if (!r.passed) throw new Error(`The director stopped after ${r.rounds} round(s); ${r.review.problems.filter((p) => p.severity === 'fix').length} thing(s) still need you (see the log and the check)`);
        return;
      }
      case 'render':
        return runRender(cfg, id, { append, task, spawnImpl: app.spawn, redraw: redraw === true, improve, note, improveNotes, voice: ctx.store.get(id).voice ?? null });
      case 'attach': {
        const video = path.join(cfg.paths.output, id, 'local', 'video.mp4');
        P.attach(ctx, id, video);
        return append(`${id}: video attached; ready to upload`);
      }
      case 'unattach':
        P.unattach(ctx, id);
        return append(`${id} is back in approved; change it and render again`);
      case 'upload': {
        const release = ctx.store.lock();
        try {
          const done = await P.upload(ctx, { ids: [id], limit: 1 });
          if (!done.length) throw new Error(`${id} was not uploaded; see the job's error`);
        } finally {
          release();
        }
        return;
      }
      case 'retry':
        P.retry(ctx, id);
        return append(`${id} is back in ${ctx.store.get(id).stage}`);
    }
  });
}

// What Ollama holds in memory now (its /api/ps): name, size, until when.
// Empty when Ollama does not answer within a second.
async function loadedModels(cfg, fetchImpl) {
  try {
    const res = await fetchImpl(`${cfg.script.ollamaUrl.replace(/\/$/, '')}/api/ps`, { signal: AbortSignal.timeout(1000) });
    if (!res.ok) return [];
    const body = await res.json();
    return (body.models ?? []).map((m) => ({ name: m.name ?? m.model, gb: Math.round(((m.size_vram ?? m.size ?? 0) / 1e9) * 10) / 10, until: m.expires_at ?? null }));
  } catch {
    return [];
  }
}

// ---- HTTP ----

async function readJson(req, limit = 2_000_000) {
  if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) throw new HttpError(415, 'Send JSON');
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new HttpError(413, 'Request too large');
    chunks.push(c);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    throw new HttpError(400, 'Body is not valid JSON');
  }
}

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function serveFile(req, res, file) {
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    throw new HttpError(404, 'Not found');
  }
  if (!st.isFile()) throw new HttpError(404, 'Not found');
  const type = TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
  if (range && (range[1] || range[2])) {
    let start = range[1] ? Number(range[1]) : st.size - Number(range[2]);
    let end = range[1] && range[2] ? Number(range[2]) : st.size - 1;
    start = Math.max(0, start);
    end = Math.min(end, st.size - 1);
    if (start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
      return res.end();
    }
    res.writeHead(206, { 'Content-Type': type, 'Content-Length': end - start + 1, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache' });
    return fs.createReadStream(file, { start, end }).pipe(res);
  }
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': st.size, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache' });
  fs.createReadStream(file).pipe(res);
}

// Resolve a path under base, refusing anything that climbs out of it.
function inside(base, rel) {
  const full = path.resolve(base, rel);
  if (full !== base && !full.startsWith(base + path.sep)) throw new HttpError(404, 'Not found');
  return full;
}

export function createApp({ cfg, fetchImpl = globalThis.fetch, spawnImpl, webFetchImpl } = {}) {
  const activity = new Activity();
  const app = {
    cfg,
    activity,
    tasks: new Tasks({ activity, file: path.join(cfg.paths.data, 'tasks.json') }),
    // Node's own calls to Ollama (script, proofreader, assistant) show up too.
    stopActivity: addSink((ev) => activity.record(ev)),
    spawn: spawnImpl,
    webFetch: webFetchImpl, // ollama.com web search (tests pass a fake)
    fetch: fetchImpl,
    ctx: (log = () => {}) => {
      const c = context(cfg, { log });
      c.deps.fetch = () => fetchImpl;
      if (webFetchImpl) c.deps.web = () => webFetchImpl;
      return c;
    },
  };

  // Renders still running on their own from before the App started: follow
  // them again, so the page shows them and knows when they end.
  for (const r of liveRenders(cfg)) {
    const was = [...app.tasks.items.values()].reverse().find((t) => t.jobId === r.id && (t.action === 'render' || t.action === 'produce') && t.status === 'interrupted');
    if (was) was.error = 'The App restarted; the render went on and is followed again below';
    app.tasks.start({ action: 'render', jobId: r.id, label: `Render video ${r.id} (followed again after the App restarted)`, params: was?.params ?? { action: 'render', id: r.id } },
      (append, task) => followRender(cfg, r.id, { append, task, pid: r.pid }));
  }

  const voice = voiceRoutes({ app, HttpError, send, serveFile, inside, readJson });
  const media = mediaRoutes({ app, HttpError, send, jobDetail, readJson });

  async function route(req, res, url) {
    const { pathname } = url;
    const m = (re) => re.exec(pathname);
    let g;
    if (await voice(req, res, pathname, url)) return;
    if (await media(req, res, pathname, url)) return;

    if (req.method === 'GET' && pathname === '/api/state') {
      const store = app.ctx().store;
      return send(res, 200, {
        channel: path.basename(cfg.paths.root),
        config: {
          scriptModel: cfg.script.ollamaModel,
          format: cfg.script.format,
          voice: cfg.render.clone ? `cloned from ${path.basename(cfg.render.clone.refAudio)}` : cfg.render.voice,
          reviewRequired: cfg.review.required,
          privacy: cfg.youtube.privacyStatus,
          youtubeResearch: Boolean(cfg.env.youtubeApiKey),
          youtubeUpload: Boolean(cfg.env.youtubeClientId && cfg.env.youtubeClientSecret),
        },
        jobs: store.all().map((j) => ({ id: j.id, stage: j.stage, title: j.script?.title ?? j.source?.title ?? '', source: j.source?.title ?? '', score: j.research?.score ?? null, niche: j.research?.niche ?? null, documented: Boolean(j.research?.documented), words: j.scriptMeta?.words ?? null, facts: j.briefMeta?.facts ?? null, failedStage: j.failedStage ?? null, lastError: j.lastError ?? null, url: j.youtube?.url ?? null, updatedAt: j.updatedAt })),
        tasks: app.tasks.list(),
        actions: ACTIONS,
      });
    }

    if (req.method === 'GET' && (g = m(/^\/api\/jobs\/([^/]+)$/))) {
      if (!ID.test(g[1])) throw new HttpError(404, 'Not found');
      return send(res, 200, jobDetail(cfg, app.ctx().store.get(g[1])));
    }

    if (req.method === 'PUT' && (g = m(/^\/api\/jobs\/([^/]+)\/brief$/))) {
      if (!ID.test(g[1])) throw new HttpError(404, 'Not found');
      const job = app.ctx().store.get(g[1]);
      if (job.stage !== 'briefed') throw new HttpError(409, `${job.id} is ${job.stage}; only briefs waiting to be checked can be edited here`);
      const { markdown } = await readJson(req);
      if (typeof markdown !== 'string' || !markdown.trim()) throw new HttpError(400, 'markdown is empty');
      briefFromMarkdown(markdown); // refuse a file draft could not read
      fs.writeFileSync(path.join(cfg.paths.output, job.id, 'brief.md'), markdown);
      return send(res, 200, jobDetail(cfg, job));
    }

    if (req.method === 'POST' && (g = m(/^\/api\/jobs\/([^/]+)\/sources$/))) {
      if (!ID.test(g[1])) throw new HttpError(404, 'Not found');
      const job = app.ctx().store.get(g[1]);
      if (!['idea', 'briefed'].includes(job.stage)) throw new HttpError(409, `${job.id} is ${job.stage}; sources feed the brief, before the script`);
      const { label, url, text } = await readJson(req);
      addSource(cfg, job.id, { label, url, text, now: Date.now() });
      return send(res, 200, jobDetail(cfg, job));
    }

    if (req.method === 'DELETE' && (g = m(/^\/api\/jobs\/([^/]+)\/sources\/(S\d+)$/))) {
      if (!ID.test(g[1])) throw new HttpError(404, 'Not found');
      const job = app.ctx().store.get(g[1]);
      removeSource(cfg, job.id, g[2]);
      return send(res, 200, jobDetail(cfg, job));
    }

    if (req.method === 'PUT' && (g = m(/^\/api\/jobs\/([^/]+)\/script$/))) {
      if (!ID.test(g[1])) throw new HttpError(404, 'Not found');
      const job = app.ctx().store.get(g[1]);
      if (!['scripted', 'approved'].includes(job.stage)) throw new HttpError(409, `${job.id} is ${job.stage}; the script can only change before the video is used`);
      const { markdown } = await readJson(req);
      if (typeof markdown !== 'string' || !markdown.trim()) throw new HttpError(400, 'markdown is empty');
      if (job.stage === 'approved') {
        if (rendering(app)?.jobId === job.id) throw new HttpError(409, 'This video is rendering; stop it first');
        try {
          P.editApproved(app.ctx(), job.id, markdown);
        } catch (err) {
          throw new HttpError(400, err.message);
        }
        return send(res, 200, jobDetail(cfg, app.ctx().store.get(job.id)));
      }
      fromMarkdown(markdown); // refuse a file approve could not read
      fs.writeFileSync(path.join(cfg.paths.output, job.id, 'script.md'), markdown);
      return send(res, 200, jobDetail(cfg, job));
    }

    // The cue sheet, as edited by ear on the job page.
    if (req.method === 'PUT' && (g = m(/^\/api\/jobs\/([^/]+)\/sound$/))) {
      if (!ID.test(g[1])) throw new HttpError(404, 'Not found');
      const job = app.ctx().store.get(g[1]);
      if (job.stage !== 'approved') throw new HttpError(409, `${job.id} is ${job.stage}; the music can only change before the video is made`);
      if (rendering(app)?.jobId === job.id) throw new HttpError(409, 'This video is rendering; stop it first');
      const body = await readJson(req);
      const beats = storyBeats(cfg, job.id);
      if (!beats) throw new HttpError(400, 'Only a story in beats has a cue sheet');
      const vol = (v, d) => (typeof v === 'number' ? Math.round(v * 100) / 100 : d);
      const track = (t) => (typeof t === 'string' && t ? t : null);
      const given = new Map((Array.isArray(body.beats) ? body.beats : []).map((b) => [Number(b?.beat), b]));
      const sheet = {
        bed: track(body.bed?.track) ? { track: body.bed.track, volume: vol(body.bed.volume, cfg.sound.bedVolume) } : null,
        opening: { bed: Boolean(body.opening?.bed) },
        beats: beats.map((bt, i) => {
          const b = given.get(i + 1) ?? {};
          const cue = track(b.cue?.track) ? { track: b.cue.track, at: b.cue.at === 'after' ? 'after' : 'under', volume: vol(b.cue.volume, cfg.sound.cueVolume) } : null;
          return { beat: i + 1, kind: bt.kind, sound: bt.sound, bed: b.bed !== false, cue };
        }),
        planned: readSound(cfg, job.id)?.planned ?? null,
        edited: new Date().toISOString(),
      };
      const problems = soundProblems(cfg, job.id, sheet, beats);
      if (problems.length) throw new HttpError(400, problems.join('; '));
      writeSound(cfg, job.id, sheet);
      return send(res, 200, jobDetail(cfg, job));
    }

    // A library track, to listen to while choosing.
    if (req.method === 'GET' && (g = m(/^\/music\/(.+)$/))) {
      const rel = decodeURIComponent(g[1]);
      if (!loadLibrary(cfg).tracks.some((t) => t.file === rel)) throw new HttpError(404, 'Not in the music library');
      return serveFile(req, res, inside(cfg.paths.root, rel));
    }

    // The opening quote can still be written after approval: it's a short,
    // separate part, and render.py reads script.md when it runs.
    if (req.method === 'PUT' && (g = m(/^\/api\/jobs\/([^/]+)\/opening$/))) {
      if (!ID.test(g[1])) throw new HttpError(404, 'Not found');
      const store = app.ctx().store;
      const job = store.get(g[1]);
      if (!['scripted', 'approved'].includes(job.stage)) throw new HttpError(409, `${job.id} is ${job.stage}; the opening can only change before the video is made`);
      const busy = rendering(app);
      if (busy?.jobId === job.id) throw new HttpError(409, 'A render of this video is running; stop it first');
      const body = await readJson(req);
      const clean = (x) => (typeof x === 'string' ? x.replace(/\s+/g, ' ').trim() : '');
      const o = { song: clean(body.song), composer: clean(body.composer), verse: (Array.isArray(body.verse) ? body.verse : []).map(clean).filter(Boolean) };
      const problems = openingProblems(o);
      if (problems.length) throw new HttpError(400, problems.join('; '));
      const file = path.join(cfg.paths.output, job.id, 'script.md');
      fs.writeFileSync(file, setOpening(fs.readFileSync(file, 'utf8'), o));
      if (job.stage === 'approved') store.update(job.id, { script: { ...job.script, opening: o } });
      return send(res, 200, jobDetail(cfg, store.get(job.id)));
    }

    // Hear the opening in the channel's cloned voice before rendering.
    if (req.method === 'POST' && (g = m(/^\/api\/jobs\/([^/]+)\/opening\/preview$/))) {
      if (!ID.test(g[1])) throw new HttpError(404, 'Not found');
      await readJson(req);
      const job = app.ctx().store.get(g[1]);
      const c = cfg.render.clone;
      if (!c) throw new HttpError(400, 'Previews use the cloned voice; set one on the Voice page');
      const file = path.join(cfg.paths.output, job.id, 'script.md');
      const o = fromMarkdown(fs.readFileSync(file, 'utf8')).opening;
      if (!o?.verse.length) throw new HttpError(400, 'The opening has no lines yet. Type them and save first.');
      const problems = openingProblems(o);
      if (problems.length) throw new HttpError(400, problems.join('; '));
      const busy = app.tasks.running('voice');
      if (busy) throw new HttpError(409, `${busy.label} is still running`);
      const python = ttsPython(cfg);
      if (!fs.existsSync(python)) throw new HttpError(400, `No Python at ${python}`);
      const root = cfg.paths.root;
      const out = path.join(cfg.paths.output, job.id, 'local', 'opening_preview.wav');
      fs.mkdirSync(path.dirname(out), { recursive: true });
      const text = openingNarration(o, voiceLang(cfg));
      // No seed kept: the take heard last on the Voice page, not a new one each time.
      const settings = cloneSettings(cfg);
      settings.seed ??= testSeed(cfg, path.basename(c.refAudio, '.wav'));
      const spec = {
        ...settings,
        ref_audio: path.resolve(root, c.refAudio),
        ref_text: fs.readFileSync(path.resolve(root, c.refText), 'utf8').trim(),
        items: [{ text, out }],
      };
      const task = app.tasks.start({ action: 'voice', jobId: job.id, label: `Opening preview ${job.id}` }, async (append, t) => {
        append(`Speaking: ${text}`);
        await runPython(app, python, [TTS_CLONE], { stdin: JSON.stringify(spec), append, task: t, cwd: root });
        append('Preview ready');
      });
      return send(res, 202, { ...app.tasks.summary(task), url: `/files/${job.id}/local/opening_preview.wav` });
    }

    // The recurring characters of a rendered job (scenes.json "cast"). A
    // changed description redraws the scenes they appear in.
    if (req.method === 'PUT' && (g = m(/^\/api\/jobs\/([^/]+)\/cast$/))) {
      if (!ID.test(g[1])) throw new HttpError(404, 'Not found');
      const { cast } = await readJson(req);
      const job = app.ctx().store.get(g[1]);
      if (job.stage !== 'approved') throw new HttpError(409, `${job.id} is ${job.stage}`);
      if (rendering(app)?.jobId === job.id) throw new HttpError(409, 'This video is rendering; stop it first');
      if (!Array.isArray(cast) || cast.length > 8) throw new HttpError(400, 'cast is a list of {name, look}');
      const dir = path.join(cfg.paths.output, job.id, 'local');
      const file = path.join(dir, 'scenes.json');
      if (!fs.existsSync(file)) throw new HttpError(400, 'Render once first');
      const man = JSON.parse(fs.readFileSync(file, 'utf8'));
      const before = new Map((man.cast ?? []).map((c) => [c.name, c.look]));
      const next = cast.map((c) => ({ name: String(c?.name ?? '').trim().slice(0, 60), look: String(c?.look ?? '').trim().slice(0, 600) })).filter((c) => c.name && c.look);
      const changed = new Set(next.filter((c) => before.get(c.name) !== c.look).map((c) => c.name));
      let redrawn = 0;
      for (const sc of man.scenes) {
        if ((sc.cast ?? []).some((n) => changed.has(n))) {
          fs.rmSync(path.join(dir, `scene_${String(sc.n).padStart(2, '0')}.png`), { force: true });
          sc.check = null;
          redrawn++;
        }
      }
      man.cast = next;
      fs.writeFileSync(file, JSON.stringify(man, null, 2));
      if (redrawn) {
        P.staleRender(cfg, job.id);
        app.ctx().store.update(job.id, { editedAt: new Date().toISOString() });
      }
      return send(res, 200, { ...jobDetail(cfg, app.ctx().store.get(job.id)), redrawn });
    }

    // A scene's drawing description (what the image model is asked for),
    // written by the person. Its picture is set aside as scene_NN.before.png
    // and the next render draws the new words; the art director leaves them.
    if (req.method === 'GET' && pathname === '/api/voices') {
      return send(res, 200, await voiceChoices(cfg, fetchImpl));
    }

    // The voice one video is narrated in. Changing it after a render clears
    // the scenes' voices (the drawings stay), so the next render speaks them
    // again; the video made with the old voice is set aside.
    if (req.method === 'PUT' && (g = m(/^\/api\/jobs\/([^/]+)\/voice$/))) {
      const store = app.ctx().store;
      const job = store.get(g[1]);
      if (['rendered', 'uploaded'].includes(job.stage)) throw new HttpError(409, `${job.id} is ${job.stage}; unattach it first ("Change and render again")`);
      if (rendering(app)?.jobId === job.id || liveRender(cfg, job.id)) throw new HttpError(409, 'This video is rendering; change the voice when it is done');
      const local = path.join(cfg.paths.output, job.id, 'local');
      if (fs.existsSync(path.join(cfg.paths.output, job.id, 'narration.json'))) throw new HttpError(400, 'This video is your recording; it has no narrator to choose');
      let voice;
      try {
        voice = await checkVoice(cfg, (await readJson(req)).voice, fetchImpl);
      } catch (err) {
        throw new HttpError(400, err.message);
      }
      if (!sameVoice(voice, job.voice ?? null) && fs.existsSync(local)) {
        for (const f of fs.readdirSync(local)) if (/^scene_\d+\.wav$/.test(f)) fs.rmSync(path.join(local, f));
        P.staleRender(cfg, job.id);
      }
      const updated = store.update(job.id, { voice }, `narrator: ${voice ? `${voice.kind} ${voice.name}` : 'the channel\'s voice'}`);
      return send(res, 200, jobDetail(cfg, updated));
    }

    if (req.method === 'PUT' && (g = m(/^\/api\/jobs\/([^/]+)\/scenes\/(\d{1,3})\/drawing$/))) {
      if (!ID.test(g[1])) throw new HttpError(404, 'Not found');
      const { drawing } = await readJson(req);
      const text = typeof drawing === 'string' ? drawing.replace(/\s+/g, ' ').trim() : '';
      if (!text || text.length > 800) throw new HttpError(400, 'Write what to draw, in up to 800 characters');
      const job = app.ctx().store.get(g[1]);
      if (job.stage !== 'approved') throw new HttpError(409, `${job.id} is ${job.stage}`);
      if (rendering(app)?.jobId === job.id) throw new HttpError(409, 'This video is rendering; stop it first');
      const dir = path.join(cfg.paths.output, job.id, 'local');
      const file = path.join(dir, 'scenes.json');
      if (!fs.existsSync(file)) throw new HttpError(400, 'Render once first');
      const man = JSON.parse(fs.readFileSync(file, 'utf8'));
      const sc = man.scenes.find((x) => x.n === Number(g[2]));
      if (!sc) throw new HttpError(404, `There is no scene ${g[2]}`);
      if (sc.check?.source === 'upload') throw new HttpError(409, `Scene ${sc.n} uses your image; press "Draw it instead" first`);
      if (text === sc.drawing) return send(res, 200, { ...jobDetail(cfg, job), redraw: false });
      (sc.rewrites ??= []).push({ from: sc.drawing, note: 'written by the person' });
      sc.drawing = text;
      sc.hand = true;
      sc.check = null;
      const png = path.join(dir, `scene_${String(sc.n).padStart(2, '0')}.png`);
      if (fs.existsSync(png)) fs.renameSync(png, png.replace(/\.png$/, '.before.png'));
      fs.writeFileSync(file, JSON.stringify(man, null, 2));
      // The video still shows the old drawing: set aside until the next render.
      P.staleRender(cfg, job.id);
      const edited = app.ctx().store.update(job.id, { editedAt: new Date().toISOString() });
      return send(res, 200, { ...jobDetail(cfg, edited), redraw: true });
    }

    // The person decides about a drawing: {file} puts another of the scene's
    // tries in its place, no file accepts the one that is there although the
    // check failed it. Nothing is drawn again.
    if (req.method === 'PUT' && (g = m(/^\/api\/jobs\/([^/]+)\/scenes\/(\d{1,3})\/pick$/))) {
      if (!ID.test(g[1])) throw new HttpError(404, 'Not found');
      const { file: want } = await readJson(req);
      const job = app.ctx().store.get(g[1]);
      if (job.stage !== 'approved') throw new HttpError(409, `${job.id} is ${job.stage}`);
      if (rendering(app)?.jobId === job.id || liveRender(cfg, job.id)) throw new HttpError(409, 'This video is rendering; stop it first');
      const dir = path.join(cfg.paths.output, job.id, 'local');
      const file = path.join(dir, 'scenes.json');
      if (!fs.existsSync(file)) throw new HttpError(400, 'Render once first');
      const man = JSON.parse(fs.readFileSync(file, 'utf8'));
      const sc = man.scenes.find((x) => x.n === Number(g[2]));
      if (!sc) throw new HttpError(404, `There is no scene ${g[2]}`);
      if (sc.check?.source === 'upload') throw new HttpError(409, `Scene ${sc.n} uses your image; press "Draw it instead" first`);
      const png = path.join(dir, `scene_${String(sc.n).padStart(2, '0')}.png`);
      let job2 = job;
      if (want == null) {
        if (!fs.existsSync(png)) throw new HttpError(400, `Scene ${sc.n} has no drawing yet`);
        sc.check = { ...sc.check, passed: true, source: 'person' };
      } else {
        // Only a file listed with the scene, never a path from the request.
        const t = (sc.tries ?? []).find((x) => x.file === want);
        if (!t || path.basename(t.file) !== t.file || !fs.existsSync(path.join(dir, t.file))) throw new HttpError(404, 'That try is not there any more');
        fs.copyFileSync(path.join(dir, t.file), png);
        if (t.drawing) sc.drawing = t.drawing;
        sc.check = { seed: t.seed, passed: true, source: 'person' };
        P.staleRender(cfg, job.id);
        job2 = app.ctx().store.update(job.id, { editedAt: new Date().toISOString() });
      }
      fs.writeFileSync(file, JSON.stringify(man, null, 2));
      return send(res, 200, jobDetail(cfg, job2));
    }

    // A video from a recording (wbp from-audio): the file is the body. It is
    // kept in data/uploads, written down by Whisper and titled by the editor
    // in a task; the script then waits for a person, like any other.
    if (req.method === 'POST' && pathname === '/api/from-audio') {
      const name = String(url.searchParams.get('name') ?? '').replace(/[^\p{L}\p{N} ._()-]/gu, '').slice(0, 120);
      if (!AUDIO.test(name)) throw new HttpError(415, 'Send a recording: mp3, m4a, wav, ogg, flac or webm');
      const busy = app.tasks.running('from-audio');
      if (busy) throw new HttpError(409, `${busy.label} is still running`);
      const chunks = [];
      let size = 0;
      for await (const c of req) {
        size += c.length;
        if (size > 400 * 1024 * 1024) throw new HttpError(413, 'The recording is over 400 MB');
        chunks.push(c);
      }
      if (size < 1000) throw new HttpError(400, 'The file is empty');
      const uploads = path.join(cfg.paths.data, 'uploads');
      fs.mkdirSync(uploads, { recursive: true });
      const file = path.join(uploads, `${Date.now()}-${name.replace(/\s+/g, '_')}`);
      fs.writeFileSync(file, Buffer.concat(chunks));
      const title = String(url.searchParams.get('title') ?? '').replace(/\s+/g, ' ').trim().slice(0, 100);
      const task = app.tasks.start({ action: 'from-audio', jobId: null, label: `Video from ${name}` }, async (append) => {
        const job = await fromAudio(app.ctx(append), file, { title, name, append, spawnImpl: app.spawn });
        task.jobId = job.id;
        append(`${job.id}: read the script, then approve it to render`);
      });
      return send(res, 202, app.tasks.summary(task));
    }

    if (req.method === 'POST' && pathname === '/api/run') {
      const task = startAction(app, await readJson(req));
      return send(res, 202, app.tasks.summary(task));
    }

    if (req.method === 'POST' && (g = m(/^\/api\/tasks\/([^/]+)\/stop$/))) {
      const t = app.tasks.items.get(g[1]);
      if (!t) throw new HttpError(404, 'No such task');
      if (t.status !== 'running' || !t.kill) throw new HttpError(409, 'This task cannot be stopped');
      t.kill();
      return send(res, 202, app.tasks.summary(t));
    }

    if (req.method === 'GET' && (g = m(/^\/api\/tasks\/([^/]+)\/stream$/))) {
      const t = app.tasks.items.get(g[1]);
      if (!t) throw new HttpError(404, 'No such task');
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      const emit = (ev) => res.write(`data: ${JSON.stringify(ev)}\n\n`);
      for (const line of t.log) emit({ type: 'log', line });
      if (t.status !== 'running') {
        emit({ type: 'end', status: t.status, error: t.error });
        return res.end();
      }
      const listener = (ev) => {
        emit(ev);
        if (ev.type === 'end') res.end();
      };
      t.listeners.add(listener);
      req.on('close', () => t.listeners.delete(listener));
      return;
    }

    if (req.method === 'GET' && pathname === '/api/activity') {
      return send(res, 200, { steps: activity.list(), loaded: await loadedModels(cfg, fetchImpl) });
    }

    if (req.method === 'GET' && pathname === '/api/activity/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      const listener = (step) => res.write(`data: ${JSON.stringify(step)}\n\n`);
      activity.listeners.add(listener);
      const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
      req.on('close', () => {
        clearInterval(ping);
        activity.listeners.delete(listener);
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/assistant') {
      const { messages, focusJob } = await readJson(req);
      if (!Array.isArray(messages)) throw new HttpError(400, 'messages must be a list');
      const out = await assistantTurn({ app, messages, focusJob, fetchImpl });
      return send(res, 200, out);
    }

    if (req.method === 'GET' && (g = m(/^\/files\/([^/]+)\/(.+)$/))) {
      if (!ID.test(g[1])) throw new HttpError(404, 'Not found');
      const base = path.resolve(cfg.paths.output, g[1]);
      return serveFile(req, res, inside(base, decodeURIComponent(g[2])));
    }

    if (req.method === 'GET' && !pathname.startsWith('/api/')) {
      const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname.slice(1));
      return serveFile(req, res, inside(PUBLIC, rel));
    }

    throw new HttpError(404, 'Not found');
  }

  app.handler = (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    // Only this machine's own page may use the API: a wrong Host means DNS
    // rebinding; a foreign Origin means another site's page posting here.
    const refused = foreignRequest(req);
    if (refused) return send(res, 403, { error: refused });
    route(req, res, url).catch((err) => {
      const status = err.status ?? (/^No job /.test(err.message) ? 404 : 400);
      if (!res.headersSent) send(res, status, { error: err.message });
      else res.end();
    });
  };
  return app;
}

export function startServer({ cfg, port, fetchImpl, spawnImpl } = {}) {
  const app = createApp({ cfg, fetchImpl, spawnImpl });
  const server = http.createServer(app.handler);
  server.on('close', app.stopActivity);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port ?? cfg.ui?.port ?? 4777, '127.0.0.1', () => resolve({ server, app, port: server.address().port }));
  });
}
